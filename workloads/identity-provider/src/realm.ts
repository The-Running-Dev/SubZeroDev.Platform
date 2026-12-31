/**
 * The realms as code: load `realm/<name>.json` (`members` for players, `operators` for the people who
 * run the platform), fill its placeholders, make a Keycloak match it (`configure`), and report every
 * way a Keycloak differs from it (`check`). `configure` ends by running `check` and fails when any
 * problem remains, so a configured realm is a checked realm.
 */
import { readFileSync } from "node:fs";

import { KeycloakAdmin } from "./admin.ts";
import { LINK_LIFESPAN_SECONDS } from "./members.ts";

export type Requirement = "REQUIRED" | "ALTERNATIVE" | "CONDITIONAL" | "DISABLED";
export type FlowNode =
  | { provider: string; requirement: Requirement }
  | { sub: string; requirement: Requirement; children: FlowNode[] };

interface Mapper { name: string; protocolMapper: string; config: Record<string, string>; [field: string]: unknown }
export interface ClientDefinition {
  clientId: string;
  protocolMappers?: Mapper[];
  defaultClientScopes?: string[];
  optionalClientScopes?: string[];
  /**
   * For a service-account client: the client roles its account holds, by client, and no other role of
   * those clients. Empty (`{}`) is the stricter rule: the account holds no role of any kind, not even
   * the realm's default ones, and its client has none in scope.
   */
  serviceAccountRoles?: Record<string, string[]>;
  [field: string]: unknown;
}

/** What Keycloak stores about sign-ins and admin changes; the lists are complete sets, not minimums. */
export interface EventsDefinition {
  eventsEnabled: boolean;
  eventsExpiration: number;
  eventsListeners: string[];
  enabledEventTypes: string[];
  adminEventsEnabled: boolean;
  adminEventsDetailsEnabled: boolean;
  /** Seconds. Keycloak keeps it as the realm attribute of the same name, not in /events/config. */
  adminEventsExpiration: number;
}

export interface ProfileDefinition {
  /** The only user attributes the realm declares. */
  attributes: string[];
  /** Attributes a member may see and edit; the rest are admin-only. */
  memberEditable: string[];
  /** Attributes that must be present. */
  required: string[];
}

/**
 * A client scope the realm defines: a client that holds it gets its mappers when it asks for it (an
 * optional scope) or always (a default one). The clients holding it are exactly those that list it.
 */
export interface ClientScopeDefinition {
  name: string;
  protocol: string;
  attributes: Record<string, string>;
  protocolMappers?: Mapper[];
  [field: string]: unknown;
}

export interface RealmDefinition {
  realm: Record<string, unknown> & { realm: string };
  userProfile: ProfileDefinition;
  requiredActions: string[];
  events: EventsDefinition;
  browserFlow: { alias: string; description: string; nodes: FlowNode[] };
  /** The realm's own client scopes. Neither is a realm default, so a new client never gets one by accident. */
  clientScopes?: ClientScopeDefinition[];
  /** Client scopes the realm must not have at all, built-in or not (operators: `offline_access`). */
  absentClientScopes?: string[];
  clients: ClientDefinition[];
  /**
   * Realm-level message overrides by locale, over the realm's themes (Keycloak's realm localization).
   * Exactly these keys are kept for each locale named; a locale not named is left alone. The members
   * realm sets its email's brand here, so the name a deployment shows is a deployment value.
   */
  localization?: Record<string, Record<string, string>>;
  /**
   * The game audience the edge accepts; only clients whose mappers name it may receive it. Both
   * realms name it: members for game-cli, operators for the owner's game-owner client alone.
   */
  gameAudience?: string;
  /** What only a realm with a closed client list asks of `check` (the academy realm). */
  strict?: StrictDefinition;
}

/**
 * The stricter boundary of a realm whose clients are a closed list: no client but the definition's and
 * Keycloak's built-in ones, each definition client's scopes and mappers exactly as listed, no grant or
 * post-logout redirect it does not give, the named built-in scopes' mappers unchanged, and a service
 * account that holds nothing beyond its listed roles and the realm's default role.
 */
export interface StrictDefinition {
  builtInClients: string[];
  /** Client scopes, built-in ones included, whose mapper set must be exactly this. */
  scopeMappers: Record<string, Mapper[]>;
}

/** Every realm this workload owns, in the order `configure` and `check` take them. */
export const REALMS = ["members", "operators", "academy"] as const;
export type RealmName = (typeof REALMS)[number];
export const isRealmName = (name: string): name is RealmName => (REALMS as readonly string[]).includes(name);

const PLACEHOLDER = /\$\{([A-Z0-9_]+)\}/g;
const WHOLE_PLACEHOLDER = /^\$\{([A-Z0-9_]+)\}$/;

/** The placeholders that are numbers. Every other value stays the text it was given, a password included. */
const NUMERIC = new Set(["EVENTS_EXPIRATION", "ADMIN_EVENTS_EXPIRATION"]);

/** The one host the academy's sign-in code may be sent to in production. */
const ACADEMY_HOST = "academy.subzerodev.com";

/**
 * An exact HTTPS URL written the way it parses, with no wildcard, fragment or userinfo. Keycloak reads
 * `*` in a redirect as a wildcard, and `check` compares a realm with the definition made from the
 * same value, so nothing later would question it.
 */
function exactHttps(value: string): URL | undefined {
  if (/[*#\s\\]/.test(value)) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  return url.protocol === "https:" && url.href === value && !url.username && !url.password ? url : undefined;
}

const HOSTNAME = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i;

/** Why a production value cannot be used, or undefined. The answer never repeats the value. */
export function productionProblem(key: string, value: string): string | undefined {
  if (!value.trim()) return "is blank";
  if (key === "SMTP_PASSWORD" || key === "SMTP_USER") return undefined; // literal credentials
  if (value !== value.trim()) return "has leading or trailing space";
  if (key === "SMTP_SSL" || key === "SMTP_STARTTLS" || key === "SMTP_AUTH") return value === "true" || value === "false" ? undefined : "must be true or false";
  if (key === "SMTP_PORT") return /^[1-9]\d{0,4}$/.test(value) && Number(value) <= 65535 ? undefined : "must be a port number";
  if (NUMERIC.has(key)) return /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)) ? undefined : "must be a whole number of seconds";
  if (key === "SMTP_HOST" || key === "WEBAUTHN_RP_ID") return HOSTNAME.test(value) ? undefined : "must be a host name, without scheme, port or path";
  if (key === "SMTP_FROM") return /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(value) ? undefined : "must be an email address";
  if (key === "ACADEMY_REDIRECT") return exactHttps(value)?.host === ACADEMY_HOST ? undefined : `must be an exact https URL on ${ACADEMY_HOST}, with no wildcard, fragment or userinfo`;
  // The native client's loopback redirect is http by design.
  if (key === "GAME_CLI_REDIRECT") return value === "http://127.0.0.1/callback" || exactHttps(value) ? undefined : "must be the loopback callback or an exact https URL";
  if (key.endsWith("_REDIRECT") || key.endsWith("_HOME") || key.endsWith("_HOME_URL") || key.endsWith("_AUDIENCE"))
    return exactHttps(value) ? undefined : "must be an exact https URL, with no wildcard, fragment or userinfo";
  return undefined;
}

/**
 * Reads `realm/<name>.json` and fills `${NAME}` from `IDP_NAME` in `env`, else from the file's
 * `values` (all test-only defaults). A string that is exactly one numeric placeholder becomes a
 * number. The realms share their placeholder names where they share a value (the relying-party ID,
 * the mail server, the event expiries), so one setting covers them all.
 *
 * In `production` the test-only defaults are not used: every placeholder the realm uses must come from
 * a non-blank `IDP_NAME`, except those the file lists in `productionDefaults`, and every value given
 * must be well formed (`productionProblem`). All that are missing or malformed are named in one error.
 * `comparing` is for `check`, which never compares the mail password and so does not ask for it.
 */
export function loadDefinition(env: NodeJS.ProcessEnv = process.env, name: RealmName = "members", options: { production?: boolean; comparing?: boolean } = {}): RealmDefinition {
  const source = `realm/${name}.json`;
  const file = JSON.parse(readFileSync(new URL(`../${source}`, import.meta.url), "utf8")) as Record<string, unknown> & { values: Record<string, string>; productionDefaults?: string[] };
  const problems = new Set<string>();
  const value = (key: string): string => {
    if (options.production) {
      const given = env[`IDP_${key}`];
      const optional = file.productionDefaults?.includes(key) || (options.comparing && key === "SMTP_PASSWORD");
      const problem = given ? productionProblem(key, given) : optional && given === undefined ? undefined : "is not set";
      if (problem) problems.add(`IDP_${key} ${problem}`);
      if (!optional) return given ?? "";
    }
    const v = env[`IDP_${key}`] ?? file.values[key];
    if (v === undefined) throw new Error(`${source} uses \${${key}} but neither IDP_${key} nor values.${key} is set`);
    return v;
  };
  const fill = (node: unknown): unknown => {
    if (typeof node === "string") {
      const whole = node.match(WHOLE_PLACEHOLDER);
      if (whole) {
        const v = value(whole[1]!);
        return NUMERIC.has(whole[1]!) && /^\d+$/.test(v) ? Number(v) : v;
      }
      return node.replace(PLACEHOLDER, (_, name: string) => value(name));
    }
    if (Array.isArray(node)) return node.map(fill);
    if (node && typeof node === "object") {
      return Object.fromEntries(Object.entries(node).filter(([k]) => k !== "$comment").map(([k, v]) => [k, fill(v)]));
    }
    return node;
  };
  const { values: _values, productionDefaults: _productionDefaults, ...rest } = file;
  const filled = fill(rest) as Omit<RealmDefinition, "gameAudience">;
  // Keycloak keeps the mail settings as strings; a filled port is a number until it is put back.
  const smtp = filled.realm["smtpServer"] as Record<string, unknown> | undefined;
  if (smtp) filled.realm["smtpServer"] = Object.fromEntries(Object.entries(smtp).map(([k, v]) => [k, String(v)]));
  if (filled.realm.realm !== name) throw new Error(`${source} defines realm ${filled.realm.realm}, not ${name}`);
  // The link lifetime has one owner, the CLI that sends the links (S19); the realm's own lifetime for
  // admin-sent links follows it, so `configure` writes it and `check` compares it like any setting.
  if ("actionTokenGeneratedByAdminLifespan" in filled.realm) throw new Error(`${source} sets actionTokenGeneratedByAdminLifespan; it is LINK_LIFESPAN_SECONDS in src/members.ts`);
  filled.realm["actionTokenGeneratedByAdminLifespan"] = LINK_LIFESPAN_SECONDS;
  const def = "GAME_AUDIENCE" in file.values ? { ...filled, gameAudience: value("GAME_AUDIENCE") } : filled;
  if (problems.size) throw new Error(`${source} cannot be used on a production Keycloak, which gets no test default: ${[...problems].sort().join("; ")}. Nothing was changed`);
  return def;
}

/** Realm keys `check` does not compare value by value: the name, the keys (checked as published) and mail (below). */
const UNCOMPARED = new Set(["realm", "components", "smtpServer"]);
/** Mail settings `check` compares. The password is never compared: Keycloak answers it masked. */
const SMTP_COMPARED = ["host", "port", "from", "fromDisplayName", "ssl", "starttls", "auth", "user"] as const;

/** Every way the realm's own settings differ from the definition: lifetimes, lockout, passkey policy, mail. */
function settingProblems(have: Record<string, unknown>, want: Record<string, unknown>): string[] {
  const problems: string[] = [];
  const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  for (const [k, v] of Object.entries(want)) {
    if (UNCOMPARED.has(k)) continue;
    if (!same(have[k], v)) problems.push(`realm setting ${k} is ${JSON.stringify(have[k] ?? null)}, not ${JSON.stringify(v)}`);
  }
  const wantSmtp = want["smtpServer"] as Record<string, string> | undefined;
  if (wantSmtp) {
    const haveSmtp = (have["smtpServer"] ?? {}) as Record<string, string>;
    for (const k of SMTP_COMPARED) {
      // Keycloak drops an empty mail setting rather than storing "".
      if ((haveSmtp[k] ?? "") !== (wantSmtp[k] ?? "")) problems.push(`mail setting ${k} is ${JSON.stringify(haveSmtp[k] ?? "")}, not ${JSON.stringify(wantSmtp[k] ?? "")}`);
    }
  }
  return problems;
}

// ---------------------------------------------------------------- reading a realm

interface Execution {
  id: string;
  requirement: string;
  level: number;
  index: number;
  providerId?: string;
  displayName: string;
  authenticationFlow?: boolean;
  flowId?: string;
}
interface Flow { id: string; alias: string }
interface ProfileAttribute {
  name: string;
  required?: unknown;
  permissions?: { view?: string[]; edit?: string[] };
  [field: string]: unknown;
}
interface Profile { attributes: ProfileAttribute[]; unmanagedAttributePolicy?: string; [field: string]: unknown }
const profileOf = (kc: KeycloakAdmin, realm: string) => kc.get<Profile>(`/realms/${enc(realm)}/users/profile`);

/** Every way a user profile differs from the definition. */
function profileProblems(have: Profile, want: ProfileDefinition): string[] {
  const problems: string[] = [];
  const names = have.attributes.map((a) => a.name);
  for (const n of names) if (!want.attributes.includes(n)) problems.push(`user profile declares attribute ${n}`);
  for (const n of want.attributes) if (!names.includes(n)) problems.push(`user profile lacks attribute ${n}`);
  for (const a of have.attributes) {
    if (a.required && !want.required.includes(a.name)) problems.push(`user profile requires ${a.name}`);
    const member = [...(a.permissions?.view ?? []), ...(a.permissions?.edit ?? [])].includes("user");
    if (member && !want.memberEditable.includes(a.name)) problems.push(`members can see or edit ${a.name}`);
  }
  if (have.unmanagedAttributePolicy) problems.push(`user profile allows unmanaged attributes (${have.unmanagedAttributePolicy})`);
  return problems;
}
interface Client { id: string; clientId: string; authenticationFlowBindingOverrides?: Record<string, string>; protocolMappers?: Mapper[]; [field: string]: unknown }
interface Scope { id: string; name: string; protocol?: string; attributes?: Record<string, string>; protocolMappers?: Mapper[] }
export interface Jwk { kty: string; alg?: string; crv?: string; use?: string; kid: string }

const enc = encodeURIComponent;
const flowsOf = (kc: KeycloakAdmin, realm: string) => kc.get<Flow[]>(`/realms/${enc(realm)}/authentication/flows`);
const executionsOf = (kc: KeycloakAdmin, realm: string, alias: string) =>
  kc.get<Execution[]>(`/realms/${enc(realm)}/authentication/flows/${enc(alias)}/executions`);

/** The flow tree flattened in Keycloak's execution order: one line per execution. */
export function flatten(nodes: FlowNode[], level = 0): string[] {
  return nodes.flatMap((n) => "sub" in n
    ? [`${level} flow:${n.sub} ${n.requirement}`, ...flatten(n.children, level + 1)]
    : [`${level} ${n.provider} ${n.requirement}`]);
}
const describeExecutions = (executions: Execution[]) =>
  executions.map((e) => `${e.level} ${e.authenticationFlow ? `flow:${e.displayName}` : e.providerId} ${e.requirement}`);

/** The published signing keys of a realm. */
export async function publishedKeys(baseUrl: string, realm: string): Promise<Jwk[]> {
  const r = await fetch(`${baseUrl}/realms/${enc(realm)}/protocol/openid-connect/certs`);
  if (r.status !== 200) throw new Error(`JWKS answered ${r.status}`);
  return ((await r.json()) as { keys: Jwk[] }).keys;
}

// ---------------------------------------------------------------- check

/**
 * Every way the realm differs from the definition in what matters for sign-in safety: the browser
 * flow's shape and binding, any client overriding the browser flow (OD-12 F1: every client in the
 * realm, not only those defined here), who receives the game audience, the published key set, and
 * the required actions enrolment depends on, the stored-event settings the identity-restore recorder
 * relies on, what each service account may do, any brokered identity provider (there must be none),
 * and the realm's own settings (D9's session lifetimes, the lockout numbers, the passkey policy and its
 * relying-party ID, and the mail server the invite and reset links go through), and the message
 * overrides the definition names. A realm with `strict` is also held to its closed client list (see
 * `StrictDefinition`). An empty list is a pass.
 */
export async function check(kc: KeycloakAdmin, def: RealmDefinition): Promise<string[]> {
  const realm = def.realm.realm;
  const problems: string[] = [];
  const info = await kc.raw("GET", `/realms/${enc(realm)}`);
  if (info.status === 404) return [`realm ${realm} does not exist`];
  const rep = JSON.parse(info.body) as Record<string, unknown> & { browserFlow?: string };

  problems.push(...settingProblems(rep, def.realm));
  for (const [locale, want] of Object.entries(def.localization ?? {})) problems.push(...localizationProblems(locale, await localizationOf(kc, realm, locale), want));
  if (rep.browserFlow !== def.browserFlow.alias) problems.push(`realm browser flow is ${rep.browserFlow}, not ${def.browserFlow.alias}`);
  const flows = await flowsOf(kc, realm);
  const flow = flows.find((f) => f.alias === def.browserFlow.alias);
  if (!flow) problems.push(`flow ${def.browserFlow.alias} does not exist`);
  else {
    const want = flatten(def.browserFlow.nodes);
    const have = describeExecutions(await executionsOf(kc, realm, flow.alias));
    if (want.join("|") !== have.join("|")) problems.push(`flow ${flow.alias} is [${have.join(", ")}], not [${want.join(", ")}]`);
  }

  const clients = await kc.get<Client[]>(`/realms/${enc(realm)}/clients`);
  const namesGame = (mappers: Mapper[] | undefined) => def.gameAudience !== undefined &&
    (mappers ?? []).some((m) => m.protocolMapper === "oidc-audience-mapper" && m.config["included.custom.audience"] === def.gameAudience);
  const gameClients = new Set(def.clients.filter((c) => namesGame(c.protocolMappers)).map((c) => c.clientId));
  for (const c of clients) {
    const override = c.authenticationFlowBindingOverrides?.["browser"];
    if (override && override !== flow?.id) {
      const alias = flows.find((f) => f.id === override)?.alias ?? override;
      problems.push(`client ${c.clientId} overrides the browser flow with ${alias}`);
    }
    const audience = namesGame(c.protocolMappers);
    if (audience && !gameClients.has(c.clientId)) problems.push(`client ${c.clientId} receives the game audience but is not a game client in the definition`);
    if (!audience && gameClients.has(c.clientId)) problems.push(`game client ${c.clientId} has no game-audience mapper`);
  }
  for (const c of def.clients) {
    const found = clients.find((x) => x.clientId === c.clientId);
    if (!found) problems.push(`client ${c.clientId} does not exist`);
    else problems.push(...clientProblems(found, c));
  }
  problems.push(...(await scopeProblems(kc, def, clients)));
  if (def.strict) problems.push(...(await strictProblems(kc, def, def.strict, clients)));

  // No realm signs anyone in through another provider: an account is enrolled by invitation and
  // holds only a passkey and recovery codes, so a brokered provider (GitHub, say) is a second door.
  for (const p of await kc.get<{ alias: string; providerId: string }[]>(`/realms/${enc(realm)}/identity-provider/instances`)) {
    problems.push(`realm brokers identity provider ${p.alias} (${p.providerId})`);
  }

  const keys = await publishedKeys(kc.baseUrl, realm);
  if (keys.length === 0) problems.push("the realm publishes no signing keys");
  for (const k of keys) {
    if (k.kty !== "EC" || k.crv !== "P-256" || k.alg !== "ES256") problems.push(`published key ${k.kid} is ${k.kty}/${k.crv ?? "-"}/${k.alg ?? "-"}, not EC/P-256/ES256`);
  }

  problems.push(...profileProblems(await profileOf(kc, realm), def.userProfile));

  const actions = await kc.get<{ alias: string; enabled: boolean }[]>(`/realms/${enc(realm)}/authentication/required-actions`);
  for (const alias of def.requiredActions) {
    const ra = actions.find((a) => a.alias === alias);
    if (!ra) problems.push(`required action ${alias} is not registered`);
    else if (!ra.enabled) problems.push(`required action ${alias} is disabled`);
  }
  // Any enabled action is reachable by a signed-in member through kc_action (UPDATE_PASSWORD adds a
  // password credential), so the definition's list is the whole set, not a minimum.
  for (const a of actions) if (a.enabled && !def.requiredActions.includes(a.alias)) problems.push(`required action ${a.alias} is enabled but not in the definition`);

  problems.push(...eventProblems(await eventsOf(kc, realm), def.events));
  for (const c of def.clients) {
    const found = clients.find((x) => x.clientId === c.clientId);
    if (c.serviceAccountRoles && found) problems.push(...(await serviceAccountProblems(kc, realm, found, c.serviceAccountRoles)));
  }
  return problems;
}

interface EventsConfig {
  eventsEnabled?: boolean;
  eventsExpiration?: number | null;
  eventsListeners?: string[];
  enabledEventTypes?: string[];
  adminEventsEnabled?: boolean;
  adminEventsDetailsEnabled?: boolean;
}
type StoredEvents = EventsConfig & { adminEventsExpiration: string | undefined };

async function eventsOf(kc: KeycloakAdmin, realm: string): Promise<StoredEvents> {
  const config = await kc.get<EventsConfig>(`/realms/${enc(realm)}/events/config`);
  const rep = await kc.get<{ attributes?: Record<string, string> }>(`/realms/${enc(realm)}`);
  return { ...config, adminEventsExpiration: rep.attributes?.["adminEventsExpiration"] };
}
const sorted = (a: readonly string[] = []) => [...a].sort().join(", ");

/** Every way the stored-event settings differ from the definition. */
function eventProblems(have: StoredEvents, want: EventsDefinition): string[] {
  const problems: string[] = [];
  for (const k of ["eventsEnabled", "adminEventsEnabled", "adminEventsDetailsEnabled"] as const) {
    if (have[k] !== want[k]) problems.push(`events: ${k} is ${String(have[k])}, not ${String(want[k])}`);
  }
  if (have.eventsExpiration !== want.eventsExpiration) problems.push(`events: eventsExpiration is ${String(have.eventsExpiration)}, not ${want.eventsExpiration}`);
  if (have.adminEventsExpiration !== String(want.adminEventsExpiration)) problems.push(`events: adminEventsExpiration is ${String(have.adminEventsExpiration)}, not ${want.adminEventsExpiration}`);
  const types = have.enabledEventTypes ?? [];
  // An empty list makes Keycloak store every type; the definition always names its types.
  if (types.length === 0) problems.push("events: enabledEventTypes is empty");
  for (const t of want.enabledEventTypes) if (types.length && !types.includes(t)) problems.push(`events: ${t} is not stored`);
  for (const t of types) if (!want.enabledEventTypes.includes(t)) problems.push(`events: ${t} is stored but not in the definition`);
  if (sorted(have.eventsListeners) !== sorted(want.eventsListeners)) problems.push(`events: listeners are [${sorted(have.eventsListeners)}], not [${sorted(want.eventsListeners)}]`);
  return problems;
}

/** Fields `clientProblems` leaves to the checks that own them: mappers, scopes, the flow override, the service account. */
const CLIENT_UNCOMPARED = new Set(["clientId", "protocolMappers", "defaultClientScopes", "optionalClientScopes", "serviceAccountRoles", "authenticationFlowBindingOverrides", "attributes"]);

/**
 * Every way a client's own settings differ from its definition: what kind of client it is, which
 * grants it allows, whether it asks consent, where its codes may go, and each attribute the definition
 * names (PKCE among them). An attribute the definition does not name is not compared.
 */
function clientProblems(have: Client, want: ClientDefinition): string[] {
  const problems: string[] = [];
  const show = (v: unknown) => JSON.stringify(Array.isArray(v) ? [...v].sort() : v ?? null);
  for (const [k, v] of Object.entries(want)) {
    if (CLIENT_UNCOMPARED.has(k)) continue;
    if (show(have[k]) !== show(v)) problems.push(`client ${want.clientId} ${k} is ${show(have[k])}, not ${show(v)}`);
  }
  const attributes = (have["attributes"] ?? {}) as Record<string, string>;
  for (const [k, v] of Object.entries((want["attributes"] ?? {}) as Record<string, string>)) {
    if ((attributes[k] ?? "") !== v) problems.push(`client ${want.clientId} attribute ${k} is ${JSON.stringify(attributes[k] ?? "")}, not ${JSON.stringify(v)}`);
  }
  return problems;
}

/** Every way a set of mappers differs from the definition's: the same names, each of the same kind and configuration. */
function mapperProblems(owner: string, have: Mapper[], want: Mapper[]): string[] {
  const problems: string[] = [];
  for (const m of have) if (!want.some((w) => w.name === m.name)) problems.push(`${owner} has mapper ${m.name}, which is not in the definition`);
  for (const w of want) {
    const m = have.find((x) => x.name === w.name);
    if (!m) problems.push(`${owner} lacks mapper ${w.name}`);
    else if (m.protocolMapper !== w.protocolMapper) problems.push(`${owner} mapper ${w.name} is ${m.protocolMapper}, not ${w.protocolMapper}`);
    else for (const [k, v] of Object.entries(w.config)) if ((m.config[k] ?? "") !== v) problems.push(`${owner} mapper ${w.name} ${k} is ${JSON.stringify(m.config[k] ?? "")}, not ${JSON.stringify(v)}`);
  }
  return problems;
}

/**
 * `mapperProblems` for a closed list: the same mappers, and nothing about one differs, an added
 * configuration key included. Keycloak 26.8.1 adds none of its own to the mappers these realms define.
 */
function exactMapperProblems(owner: string, have: Mapper[], want: Mapper[]): string[] {
  const problems = mapperProblems(owner, have, want);
  for (const w of want) {
    const m = have.find((x) => x.name === w.name);
    if (!m) continue;
    for (const k of ["protocol", "consentRequired"]) if (m[k] !== w[k]) problems.push(`${owner} mapper ${w.name} ${k} is ${JSON.stringify(m[k] ?? null)}, not ${JSON.stringify(w[k] ?? null)}`);
    for (const k of Object.keys(m.config)) if (!(k in w.config)) problems.push(`${owner} mapper ${w.name} has ${k} set to ${JSON.stringify(m.config[k])}, which is not in the definition`);
  }
  return problems;
}

const scopesOf = (kc: KeycloakAdmin, realm: string) => kc.get<Scope[]>(`/realms/${enc(realm)}/client-scopes`);
const audienceOf = (m: Mapper): string | undefined => (m.protocolMapper === "oidc-audience-mapper" ? m.config["included.custom.audience"] : undefined);

/**
 * Every way the realm's client scopes differ from the definition: a scope that must be absent exists;
 * a defined scope is missing, differs in an attribute or a mapper, is a realm default, or is held by
 * any client other than those that list it. An audience a defined scope adds reaches a token only
 * through that scope: a client or another scope naming it in a mapper of its own is a problem.
 */
async function scopeProblems(kc: KeycloakAdmin, def: RealmDefinition, clients: Client[]): Promise<string[]> {
  const realm = def.realm.realm;
  const problems: string[] = [];
  const scopes = await scopesOf(kc, realm);
  for (const name of def.absentClientScopes ?? []) if (scopes.some((s) => s.name === name)) problems.push(`client scope ${name} exists`);
  const defined = def.clientScopes ?? [];
  if (defined.length === 0) return problems;
  const realmDefaults = [
    ...(await kc.get<Scope[]>(`/realms/${enc(realm)}/default-default-client-scopes`)),
    ...(await kc.get<Scope[]>(`/realms/${enc(realm)}/default-optional-client-scopes`)),
  ].map((s) => s.name);
  const held = new Map<string, string[]>();
  for (const c of clients) {
    for (const kind of ["default", "optional"] as const) {
      for (const s of await kc.get<Scope[]>(`/realms/${enc(realm)}/clients/${c.id}/${kind}-client-scopes`)) held.set(s.name, [...(held.get(s.name) ?? []), `${c.clientId} (${kind})`]);
    }
  }
  for (const want of defined) {
    const have = scopes.find((s) => s.name === want.name);
    if (!have) {
      problems.push(`client scope ${want.name} does not exist`);
      continue;
    }
    if (have.protocol !== want.protocol) problems.push(`client scope ${want.name} protocol is ${have.protocol}, not ${want.protocol}`);
    for (const [k, v] of Object.entries(want.attributes)) {
      if ((have.attributes?.[k] ?? "") !== v) problems.push(`client scope ${want.name} attribute ${k} is ${JSON.stringify(have.attributes?.[k] ?? "")}, not ${JSON.stringify(v)}`);
    }
    problems.push(...mapperProblems(`client scope ${want.name}`, have.protocolMappers ?? [], want.protocolMappers ?? []));
    if (realmDefaults.includes(want.name)) problems.push(`client scope ${want.name} is a realm default`);
    const wanted = def.clients.flatMap((c) => [
      ...((c.defaultClientScopes ?? []).includes(want.name) ? [`${c.clientId} (default)`] : []),
      ...((c.optionalClientScopes ?? []).includes(want.name) ? [`${c.clientId} (optional)`] : []),
    ]);
    if (sorted(held.get(want.name)) !== sorted(wanted)) problems.push(`client scope ${want.name} is held by [${sorted(held.get(want.name))}], not [${sorted(wanted)}]`);
    for (const audience of (want.protocolMappers ?? []).map(audienceOf).filter((a): a is string => a !== undefined)) {
      for (const c of clients) if ((c.protocolMappers ?? []).some((m) => audienceOf(m) === audience)) problems.push(`client ${c.clientId} adds ${audience} without the client scope ${want.name}`);
      for (const s of scopes) if (s.name !== want.name && (s.protocolMappers ?? []).some((m) => audienceOf(m) === audience)) problems.push(`client scope ${s.name} adds ${audience}, which only ${want.name} may add`);
    }
  }
  return problems;
}

interface Role { id: string; name: string }
interface RoleMappings { realmMappings?: Role[]; clientMappings?: Record<string, { id: string; client: string; mappings: Role[] }> }

/** Every role in a set of mappings: the path under the mappings that removes it, and a label naming it. */
const heldRoles = (m: RoleMappings): { path: string; role: Role; label: string }[] => [
  ...(m.realmMappings ?? []).map((role) => ({ path: "realm", role, label: role.name })),
  ...Object.values(m.clientMappings ?? {}).flatMap((c) => c.mappings.map((role) => ({ path: `clients/${c.id}`, role, label: `${c.client}/${role.name}` }))),
];

async function clientUuid(kc: KeycloakAdmin, realm: string, clientId: string): Promise<string> {
  const found = (await kc.get<Client[]>(`/realms/${enc(realm)}/clients?clientId=${enc(clientId)}`)).find((c) => c.clientId === clientId);
  if (!found) throw new Error(`client ${clientId} does not exist in realm ${realm}`);
  return found.id;
}

/** A service account's effective roles of each named client must be exactly the definition's, and its
 *  client must have exactly those in scope (the client's fullScopeAllowed is false). A definition that
 *  names no client allows no role at all. */
async function serviceAccountProblems(kc: KeycloakAdmin, realm: string, client: Client, want: Record<string, string[]>): Promise<string[]> {
  const account = await kc.raw("GET", `/realms/${enc(realm)}/clients/${client.id}/service-account-user`);
  if (account.status !== 200) return [`client ${client.clientId} has no service account`];
  const user = (JSON.parse(account.body) as { id: string }).id;
  const problems: string[] = [];
  if (Object.keys(want).length === 0) {
    const held = heldRoles(await kc.get<RoleMappings>(`/realms/${enc(realm)}/users/${user}/role-mappings`));
    if (held.length) problems.push(`client ${client.clientId} service account holds roles [${sorted(held.map((h) => h.label))}], not none`);
    const scoped = heldRoles(await kc.get<RoleMappings>(`/realms/${enc(realm)}/clients/${client.id}/scope-mappings`));
    if (scoped.length) problems.push(`client ${client.clientId} has roles [${sorted(scoped.map((h) => h.label))}] in scope, not none`);
  }
  for (const [owner, roles] of Object.entries(want)) {
    const ownerId = await clientUuid(kc, realm, owner);
    const held = (await kc.get<Role[]>(`/realms/${enc(realm)}/users/${user}/role-mappings/clients/${ownerId}/composite`)).map((r) => r.name);
    if (sorted(held) !== sorted(roles)) problems.push(`client ${client.clientId} service account holds ${owner} roles [${sorted(held)}], not [${sorted(roles)}]`);
    const scoped = (await kc.get<Role[]>(`/realms/${enc(realm)}/clients/${client.id}/scope-mappings/clients/${ownerId}`)).map((r) => r.name);
    if (sorted(scoped) !== sorted(roles)) problems.push(`client ${client.clientId} has ${owner} roles [${sorted(scoped)}] in scope, not [${sorted(roles)}]`);
  }
  return problems;
}

/** Client attributes that each open a way to a token beside the standard flow and client credentials. */
const GRANT_ATTRIBUTES = ["oauth2.device.authorization.grant.enabled", "oidc.ciba.grant.enabled", "standard.token.exchange.enabled"] as const;
const POST_LOGOUT = "post.logout.redirect.uris";

/** Every way a realm with `strict` differs from its closed list of clients, scopes, mappers and roles. */
async function strictProblems(kc: KeycloakAdmin, def: RealmDefinition, strict: StrictDefinition, clients: Client[]): Promise<string[]> {
  const realm = def.realm.realm;
  const problems: string[] = [];
  const allowed = new Set([...strict.builtInClients, ...def.clients.map((c) => c.clientId)]);
  for (const c of clients) if (!allowed.has(c.clientId)) problems.push(`client ${c.clientId} is neither in the definition nor built in`);
  for (const want of def.clients) {
    const found = clients.find((c) => c.clientId === want.clientId);
    if (!found) continue;
    for (const [kind, names] of [["default", want.defaultClientScopes ?? []], ["optional", want.optionalClientScopes ?? []]] as const) {
      const have = (await kc.get<Scope[]>(`/realms/${enc(realm)}/clients/${found.id}/${kind}-client-scopes`)).map((s) => s.name);
      if (sorted(have) !== sorted(names)) problems.push(`client ${want.clientId} ${kind} scopes are [${sorted(have)}], not [${sorted(names)}]`);
    }
    problems.push(...exactMapperProblems(`client ${want.clientId}`, found.protocolMappers ?? [], want.protocolMappers ?? []));
    const attributes = (found["attributes"] ?? {}) as Record<string, string>;
    for (const k of GRANT_ATTRIBUTES) if (attributes[k] === "true") problems.push(`client ${want.clientId} has ${k} on`);
    const logout = ((want["attributes"] ?? {}) as Record<string, string>)[POST_LOGOUT] ?? "";
    if ((attributes[POST_LOGOUT] ?? "") !== logout) problems.push(`client ${want.clientId} attribute ${POST_LOGOUT} is ${JSON.stringify(attributes[POST_LOGOUT] ?? "")}, not ${JSON.stringify(logout)}`);
    if (found["authorizationServicesEnabled"] === true) problems.push(`client ${want.clientId} has authorization services on`);
    if (want.serviceAccountRoles) problems.push(...(await extraRoleProblems(kc, realm, found, want.serviceAccountRoles)));
  }
  const scopes = await scopesOf(kc, realm);
  for (const [name, mappers] of Object.entries(strict.scopeMappers)) {
    const scope = scopes.find((s) => s.name === name);
    if (!scope) problems.push(`client scope ${name} does not exist`);
    else problems.push(...exactMapperProblems(`client scope ${name}`, scope.protocolMappers ?? [], mappers));
  }
  problems.push(...(await defaultRoleProblems(kc, realm)));
  return problems;
}

type NamedRole = Role & { clientRole?: boolean; containerId?: string };

/** Every role these roles reach through composites, themselves excluded. */
async function composedBy(kc: KeycloakAdmin, realm: string, roles: Role[]): Promise<NamedRole[]> {
  const reached: NamedRole[] = [];
  const seen = new Set(roles.map((r) => r.id));
  const queue = [...roles];
  for (let role = queue.shift(); role; role = queue.shift()) {
    for (const child of await kc.get<NamedRole[]>(`/realms/${enc(realm)}/roles-by-id/${role.id}/composites`)) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      reached.push(child);
      queue.push(child);
    }
  }
  return reached;
}

/**
 * What a service account or its client was given beyond the listed client roles and the realm's
 * default role: directly, through a group, or as a role in the client's scope. A listed role cannot be
 * widened by a composite: Keycloak refuses that on `realm-management` (`tests/academy.test.ts`).
 */
async function extraRoleProblems(kc: KeycloakAdmin, realm: string, client: Client, want: Record<string, string[]>): Promise<string[]> {
  const account = await kc.raw("GET", `/realms/${enc(realm)}/clients/${client.id}/service-account-user`);
  if (account.status !== 200) return []; // `serviceAccountProblems` says so
  const user = `/realms/${enc(realm)}/users/${(JSON.parse(account.body) as { id: string }).id}`;
  const listed = new Set(Object.entries(want).flatMap(([owner, roles]) => roles.map((r) => `${owner}/${r}`)));
  const allowed = new Set([`default-roles-${realm}`, ...listed]);
  const direct = heldRoles(await kc.get<RoleMappings>(`${user}/role-mappings`));
  const extra = direct.map((h) => h.label).filter((l) => !allowed.has(l));
  const problems = extra.length ? [`client ${client.clientId} service account also holds [${sorted(extra)}]`] : [];

  const groups = await kc.get<{ name: string }[]>(`${user}/groups`);
  if (groups.length) problems.push(`client ${client.clientId} service account is in groups [${sorted(groups.map((g) => g.name))}]`);

  const scoped = heldRoles(await kc.get<RoleMappings>(`/realms/${enc(realm)}/clients/${client.id}/scope-mappings`)).map((h) => h.label).filter((l) => !listed.has(l));
  if (scoped.length) problems.push(`client ${client.clientId} also has [${sorted(scoped)}] in scope`);
  return problems;
}

/** Every `realm-management` role the realm's default role reaches: every account would hold it. */
async function defaultRoleProblems(kc: KeycloakAdmin, realm: string): Promise<string[]> {
  const root = (await kc.get<{ defaultRole?: Role }>(`/realms/${enc(realm)}`)).defaultRole;
  if (!root) return [];
  const management = await clientUuid(kc, realm, "realm-management");
  const reached = (await composedBy(kc, realm, [root])).filter((r) => r.containerId === management).map((r) => r.name);
  return reached.length ? [`the default role ${root.name} reaches realm-management roles [${sorted(reached)}]`] : [];
}

// ---------------------------------------------------------------- configure

async function addChildren(kc: KeycloakAdmin, realm: string, parent: string, nodes: FlowNode[], description: string): Promise<void> {
  const base = `/realms/${enc(realm)}/authentication/flows/${enc(parent)}/executions`;
  for (const n of nodes) {
    if ("sub" in n) await kc.call("POST", `${base}/flow`, { alias: n.sub, type: "basic-flow", provider: "registration-page-form", description });
    else await kc.call("POST", `${base}/execution`, { provider: n.provider });
    // the new execution is the parent's last direct child
    const direct = (await executionsOf(kc, realm, parent)).filter((e) => e.level === 0);
    const added = direct.reduce((a, b) => (b.index > a.index ? b : a));
    await kc.call("PUT", base, { ...added, requirement: n.requirement });
    if ("sub" in n) await addChildren(kc, realm, n.sub, n.children, description);
  }
}

async function ensureFlow(kc: KeycloakAdmin, def: RealmDefinition): Promise<string[]> {
  const realm = def.realm.realm;
  const { alias, description, nodes } = def.browserFlow;
  const flow = (await flowsOf(kc, realm)).find((f) => f.alias === alias);
  if (!flow) {
    await kc.call("POST", `/realms/${enc(realm)}/authentication/flows`, { alias, providerId: "basic-flow", topLevel: true, builtIn: false, description });
    await addChildren(kc, realm, alias, nodes, description);
    return [`built flow ${alias}`];
  }
  const have = describeExecutions(await executionsOf(kc, realm, alias));
  // A live browser flow is never rebuilt in place: members would meet a half-built flow meanwhile.
  if (have.join("|") !== flatten(nodes).join("|")) {
    throw new Error(`flow ${alias} exists with a different shape [${have.join(", ")}]; configure does not rebuild a live flow in place`);
  }
  return [];
}

async function reconcileClient(kc: KeycloakAdmin, realm: string, want: ClientDefinition, scopeIds: Map<string, string>): Promise<string> {
  const base = `/realms/${enc(realm)}/clients`;
  const { serviceAccountRoles, ...rep } = want;
  const found = (await kc.get<Client[]>(`${base}?clientId=${enc(want.clientId)}`))[0];
  if (!found) {
    await kc.call("POST", base, rep);
    const created = (await kc.get<Client[]>(`${base}?clientId=${enc(want.clientId)}`))[0]!;
    // Keycloak adds its service_account scope to a new service-account client, beside those it is given.
    await reconcileClientScopes(kc, realm, created, want, scopeIds);
    if (serviceAccountRoles) await grantServiceAccount(kc, realm, created, serviceAccountRoles);
    return `created client ${want.clientId}`;
  }
  const { protocolMappers = [], defaultClientScopes: _defaults, optionalClientScopes: _optionals, ...fields } = rep;
  await kc.call("PUT", `${base}/${found.id}`, { ...fields, id: found.id });
  // A client PUT does not update mappers or client scopes; reconcile them by name.
  await reconcileMappers(kc, `${base}/${found.id}/protocol-mappers/models`, protocolMappers);
  await reconcileClientScopes(kc, realm, found, want, scopeIds);
  if (serviceAccountRoles) await grantServiceAccount(kc, realm, found, serviceAccountRoles);
  return `reconciled client ${want.clientId}`;
}

/** Makes a client's default and optional client scopes exactly the definition's. */
async function reconcileClientScopes(kc: KeycloakAdmin, realm: string, client: Client, want: ClientDefinition, scopeIds: Map<string, string>): Promise<void> {
  const base = `/realms/${enc(realm)}/clients/${client.id}`;
  for (const [kind, names] of [["default-client-scopes", want.defaultClientScopes ?? []], ["optional-client-scopes", want.optionalClientScopes ?? []]] as const) {
    const have = await kc.get<{ id: string; name: string }[]>(`${base}/${kind}`);
    for (const name of names) {
      const id = scopeIds.get(name);
      if (!id) throw new Error(`client scope ${name} does not exist in realm ${realm}`);
      if (!have.some((s) => s.name === name)) await kc.call("PUT", `${base}/${kind}/${id}`);
    }
    for (const s of have) if (!names.includes(s.name)) await kc.call("DELETE", `${base}/${kind}/${s.id}`);
  }
}

/** Makes the mappers at `path` (a client's or a client scope's) exactly the definition's, by name. */
async function reconcileMappers(kc: KeycloakAdmin, path: string, want: Mapper[]): Promise<void> {
  const mappers = await kc.get<(Mapper & { id: string })[]>(path);
  for (const m of want) {
    const have = mappers.find((x) => x.name === m.name);
    if (have) await kc.call("PUT", `${path}/${have.id}`, { ...m, id: have.id });
    else await kc.call("POST", path, m);
  }
  for (const m of mappers) if (!want.some((x) => x.name === m.name)) await kc.call("DELETE", `${path}/${m.id}`);
}

/**
 * Removes every client scope the definition says must be absent, then creates or reconciles the
 * definition's own scopes. Deleting a scope takes it off the realm's defaults and off every client
 * with it (Keycloak 26.8.1 refuses an admin's attempt to take one off `realm-management` directly).
 */
async function configureScopes(kc: KeycloakAdmin, def: RealmDefinition): Promise<string[]> {
  const realm = def.realm.realm;
  const base = `/realms/${enc(realm)}/client-scopes`;
  const done: string[] = [];
  for (const name of def.absentClientScopes ?? []) {
    const scope = (await scopesOf(kc, realm)).find((s) => s.name === name);
    if (!scope) continue;
    await kc.call("DELETE", `${base}/${scope.id}`);
    done.push(`removed client scope ${name}`);
  }
  for (const want of def.clientScopes ?? []) {
    const { protocolMappers = [], ...fields } = want;
    const have = (await scopesOf(kc, realm)).find((s) => s.name === want.name);
    if (!have) {
      await kc.call("POST", base, want);
      done.push(`created client scope ${want.name}`);
      continue;
    }
    await kc.call("PUT", `${base}/${have.id}`, { ...fields, id: have.id });
    await reconcileMappers(kc, `${base}/${have.id}/protocol-mappers/models`, protocolMappers);
    done.push(`reconciled client scope ${want.name}`);
  }
  return done;
}

/** Grants a service account exactly the listed client roles and puts exactly those in its client's
 *  scope, removing any other direct grant or scope mapping of the same clients' roles. When none is
 *  listed it removes every role, the realm's default ones included (Keycloak grants them at creation). */
async function grantServiceAccount(kc: KeycloakAdmin, realm: string, client: Client, want: Record<string, string[]>): Promise<void> {
  const user = (await kc.get<{ id: string }>(`/realms/${enc(realm)}/clients/${client.id}/service-account-user`)).id;
  if (Object.keys(want).length === 0) {
    for (const base of [`/realms/${enc(realm)}/users/${user}/role-mappings`, `/realms/${enc(realm)}/clients/${client.id}/scope-mappings`]) {
      for (const { path, role } of heldRoles(await kc.get<RoleMappings>(base))) await kc.call("DELETE", `${base}/${path}`, [role]);
    }
  }
  for (const [owner, names] of Object.entries(want)) {
    const ownerId = await clientUuid(kc, realm, owner);
    const roles = await Promise.all(names.map((n) => kc.get<Role>(`/realms/${enc(realm)}/clients/${ownerId}/roles/${enc(n)}`)));
    for (const path of [`/realms/${enc(realm)}/users/${user}/role-mappings/clients/${ownerId}`, `/realms/${enc(realm)}/clients/${client.id}/scope-mappings/clients/${ownerId}`]) {
      const have = await kc.get<Role[]>(path);
      const extra = have.filter((r) => !names.includes(r.name));
      const missing = roles.filter((r) => !have.some((h) => h.id === r.id));
      if (extra.length) await kc.call("DELETE", path, extra);
      if (missing.length) await kc.call("POST", path, missing);
    }
  }
}

/** Makes the stored-event settings match the definition. */
async function configureEvents(kc: KeycloakAdmin, realm: string, want: EventsDefinition): Promise<string[]> {
  if (eventProblems(await eventsOf(kc, realm), want).length === 0) return [];
  const { adminEventsExpiration, ...config } = want;
  await kc.call("PUT", `/realms/${enc(realm)}/events/config`, config);
  const rep = await kc.get<{ attributes?: Record<string, string> }>(`/realms/${enc(realm)}`);
  await kc.call("PUT", `/realms/${enc(realm)}`, { realm, attributes: { ...rep.attributes, adminEventsExpiration: String(adminEventsExpiration) } });
  return ["reconciled the stored-event settings"];
}

/** The realm's own message overrides for one locale. */
const localizationOf = (kc: KeycloakAdmin, realm: string, locale: string): Promise<Record<string, string>> =>
  kc.get<Record<string, string>>(`/realms/${enc(realm)}/localization/${enc(locale)}`);

/** Every way a locale's overrides differ from the definition: a key missing, different or extra. */
function localizationProblems(locale: string, have: Record<string, string>, want: Record<string, string>): string[] {
  const problems: string[] = [];
  for (const [k, v] of Object.entries(want)) {
    if (have[k] !== v) problems.push(`message ${k} (${locale}) is ${JSON.stringify(have[k] ?? null)}, not ${JSON.stringify(v)}`);
  }
  for (const k of Object.keys(have)) if (!(k in want)) problems.push(`message ${k} (${locale}) is overridden, and the definition does not name it`);
  return problems;
}

/** Puts each named locale's overrides to exactly the definition's. */
async function configureLocalization(kc: KeycloakAdmin, def: RealmDefinition): Promise<string[]> {
  const realm = def.realm.realm;
  const done: string[] = [];
  for (const [locale, want] of Object.entries(def.localization ?? {})) {
    const have = await localizationOf(kc, realm, locale);
    if (!localizationProblems(locale, have, want).length) continue;
    await kc.call("POST", `/realms/${enc(realm)}/localization/${enc(locale)}`, want);
    for (const k of Object.keys(have)) if (!(k in want)) await kc.call("DELETE", `/realms/${enc(realm)}/localization/${enc(locale)}/${enc(k)}`);
    done.push(`reconciled the ${locale} messages`);
  }
  return done;
}

/** Refuses a definition that would erase the mail password: every `configure` run writes the mail settings. */
export function requireMailPassword(def: RealmDefinition): void {
  const smtp = def.realm["smtpServer"] as Record<string, string> | undefined;
  if (smtp?.["auth"] === "true" && !smtp["password"]) throw new Error("the mail server needs a password (smtpServer.auth is true): set IDP_SMTP_PASSWORD");
}

/** Makes the Keycloak match the definition, then checks it. Answers what it did; throws on any remaining problem. */
export async function configure(kc: KeycloakAdmin, def: RealmDefinition): Promise<string[]> {
  const realm = def.realm.realm;
  requireMailPassword(def);
  const done: string[] = [];
  const existing = await kc.raw("GET", `/realms/${enc(realm)}`);
  if (existing.status === 404) {
    await kc.call("POST", "/realms", def.realm);
    done.push(`created realm ${realm}`);
  } else {
    // Keys are created with the realm and never replaced here: replacing them invalidates every token.
    const { components: _keys, ...settings } = def.realm;
    await kc.call("PUT", `/realms/${enc(realm)}`, settings);
    done.push(`reconciled realm ${realm} settings`);
  }
  for (const ra of await kc.get<(Record<string, unknown> & { alias: string; enabled: boolean })[]>(`/realms/${enc(realm)}/authentication/required-actions`)) {
    const wanted = def.requiredActions.includes(ra.alias);
    if (ra.enabled !== wanted) {
      await kc.call("PUT", `/realms/${enc(realm)}/authentication/required-actions/${enc(ra.alias)}`, { ...ra, enabled: wanted });
      done.push(`${wanted ? "enabled" : "disabled"} required action ${ra.alias}`);
    }
  }
  const profile = await profileOf(kc, realm);
  if (profileProblems(profile, def.userProfile).length) {
    const { unmanagedAttributePolicy: _policy, ...rest } = profile;
    const attributes = profile.attributes
      .filter((a) => def.userProfile.attributes.includes(a.name))
      .map((a) => {
        const { required, ...attribute } = a;
        const member = def.userProfile.memberEditable.includes(a.name);
        return {
          ...attribute,
          ...(def.userProfile.required.includes(a.name) && required ? { required } : {}),
          permissions: member ? a.permissions : { view: ["admin"], edit: ["admin"] },
        };
      });
    await kc.call("PUT", `/realms/${enc(realm)}/users/profile`, { ...rest, attributes });
    done.push("reconciled the user profile");
  }
  done.push(...(await ensureFlow(kc, def)));
  const rep = await kc.get<{ browserFlow?: string }>(`/realms/${enc(realm)}`);
  if (rep.browserFlow !== def.browserFlow.alias) {
    await kc.call("PUT", `/realms/${enc(realm)}`, { realm, browserFlow: def.browserFlow.alias });
    done.push(`bound ${def.browserFlow.alias} as the browser flow`);
  }
  done.push(...(await configureEvents(kc, realm, def.events)));
  done.push(...(await configureLocalization(kc, def)));
  done.push(...(await configureScopes(kc, def)));
  const scopes = await kc.get<{ id: string; name: string }[]>(`/realms/${enc(realm)}/client-scopes`);
  const scopeIds = new Map(scopes.map((s) => [s.name, s.id]));
  for (const c of def.clients) done.push(await reconcileClient(kc, realm, c, scopeIds));
  const problems = await check(kc, def);
  if (problems.length) throw new Error(`configured, but the realm still fails its check:\n- ${problems.join("\n- ")}`);
  return done;
}
