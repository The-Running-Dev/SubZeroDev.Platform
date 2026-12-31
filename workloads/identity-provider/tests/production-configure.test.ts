/**
 * `configure` against anything but the compose Keycloak fails closed (design/academy-realm-plan.md,
 * F1): the realm is named, every value comes from the environment, and every definition is validated
 * before the first request. No Keycloak needed: a listener that counts requests stands where one would.
 */
import { spawn } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { checkDefinitions, configureDefinitions, isTestTarget } from "../src/cli.ts";
import { REALMS, loadDefinition, productionProblem } from "../src/realm.ts";

const workload = fileURLToPath(new URL("..", import.meta.url));
const deployment = fileURLToPath(new URL("../../../deploy/identity-provider", import.meta.url));

interface Session { Environment: Record<string, string>; Steps: { Run?: string[] }[] }
const sessions = readdirSync(deployment)
  .filter((n) => n.endsWith("-session.json"))
  .map((name) => [name, JSON.parse(readFileSync(`${deployment}/${name}`, "utf8")) as Session] as const);

/** A session's environment with every `{variable}` it fills in replaced by a stand-in value. */
const environmentOf = (s: Session): Record<string, string> =>
  Object.fromEntries(Object.entries(s.Environment).map(([k, v]) => [k, v.replaceAll("{baseUrl}", "https://id-admin-test.subzerodev.com").replace(/\{[A-Za-z]+\}/g, "filled")]));

/** A complete production environment for the academy realm. */
const academy: Record<string, string> = {
  KC_BASE_URL: "http://127.0.0.1:18080",
  IDP_WEBAUTHN_RP_ID: "id.example.test",
  IDP_SMTP_HOST: "smtp.example.test",
  IDP_SMTP_PORT: "465",
  IDP_SMTP_SSL: "true",
  IDP_SMTP_STARTTLS: "false",
  IDP_SMTP_AUTH: "true",
  IDP_SMTP_USER: "user",
  IDP_SMTP_PASSWORD: "password",
  IDP_SMTP_FROM: "no-reply@example.test",
  IDP_ACADEMY_REDIRECT: "https://academy.subzerodev.com/test-only-callback",
  IDP_ACADEMY_EMAIL_BRAND: "An Academy",
  IDP_ACADEMY_EMAIL_HOME_URL: "https://academy.example.test/",
};

const without = (name: string): Record<string, string> => Object.fromEntries(Object.entries(academy).filter(([k]) => k !== name));

describe("which Keycloak is a test target", () => {
  it.each([undefined, "http://localhost:8180", "http://127.0.0.1:8180/", "http://[::1]:8180"])("%s is", (url) => {
    expect(isTestTarget({ KC_BASE_URL: url })).toBe(true);
  });

  it.each(["http://127.0.0.1:18080", "http://localhost:8080", "https://id.subzerodev.com", "http://keycloak:8180", "http://127.example.test:8180", "", "nonsense"])("%s is production", (url) => {
    expect(isTestTarget({ KC_BASE_URL: url })).toBe(false);
  });
});

describe("configure in production", () => {
  it("is refused without a realm named", () => {
    expect(() => configureDefinitions([], academy)).toThrow(/--realm NAME, or give --all-realms/);
  });

  it("takes the realm named, filled from the environment", () => {
    const [def, ...rest] = configureDefinitions(["--realm", "academy"], academy);
    expect(rest).toEqual([]);
    expect(def!.realm.realm).toBe("academy");
    expect(def!.clients.find((c) => c.clientId === "academy")!["redirectUris"]).toEqual([academy["IDP_ACADEMY_REDIRECT"]]);
  });

  it.each(Object.keys(academy).filter((k) => k.startsWith("IDP_")))("refuses the academy realm without %s, or with it empty", (name) => {
    expect(() => configureDefinitions(["--realm", "academy"], without(name))).toThrow(name);
    expect(() => configureDefinitions(["--realm", "academy"], { ...academy, [name]: "" })).toThrow(name);
  });

  it("names every missing value at once", () => {
    expect(() => configureDefinitions(["--realm", "academy"], { KC_BASE_URL: academy["KC_BASE_URL"]! })).toThrow(/IDP_ACADEMY_EMAIL_BRAND.*IDP_ACADEMY_REDIRECT.*IDP_SMTP_PASSWORD/);
  });

  it("validates every selected realm before answering any: --all-realms with only the academy's values is refused", () => {
    expect(() => configureDefinitions(["--all-realms"], academy)).toThrow(/members\.json cannot be used/);
  });

  it("refuses both --realm and --all-realms, and anything else", () => {
    expect(() => configureDefinitions(["--realm", "academy", "--all-realms"], academy)).toThrow(/not both/);
    expect(() => configureDefinitions(["academy"], academy)).toThrow(/not academy/);
  });

  it("leaves a test target configuring every realm with its test values", () => {
    expect(configureDefinitions([], {}).map((d) => d.realm.realm)).toEqual([...REALMS]);
  });

  it.each(sessions)("%s supplies every value the realm it configures requires", (_name, session) => {
    const runs = session.Steps.flatMap((s) => (s.Run?.includes("configure") ? [s.Run] : []));
    expect(runs.length).toBeGreaterThan(0);
    for (const run of runs) expect(() => configureDefinitions(run.slice(run.indexOf("configure") + 1), environmentOf(session))).not.toThrow();
  });

  it.each([
    "https://academy.subzerodev.com/*",
    "https://*.subzerodev.com/callback",
    "https://academy.subzerodev.com/callback*",
    "http://academy.subzerodev.com/callback",
    "https://academy.example.test/callback",
    "https://academy.subzerodev.com.example.test/callback",
    "https://academy.subzerodev.com:8443/callback",
    "https://academy.subzerodev.com/callback#done",
    "https://academy.subzerodev.com/callback#",
    "https://user:password@academy.subzerodev.com/callback",
    "https://academy.subzerodev.com\\@example.test/callback",
    "https://academy.subzerodev.com/a/../callback",
    "https://academy.subzerodev.com",
    " https://academy.subzerodev.com/callback",
    "//academy.subzerodev.com/callback",
    "callback",
  ])("refuses the academy redirect %j", (url) => {
    expect(() => configureDefinitions(["--realm", "academy"], { ...academy, IDP_ACADEMY_REDIRECT: url })).toThrow(/IDP_ACADEMY_REDIRECT/);
  });

  it.each(Object.keys(academy).filter((k) => k.startsWith("IDP_")))("refuses a whitespace-only %s", (name) => {
    expect(() => configureDefinitions(["--realm", "academy"], { ...academy, [name]: " \t " })).toThrow(`${name} is blank`);
  });

  it.each([
    ["IDP_SMTP_PORT", "0"],
    ["IDP_SMTP_PORT", "70000"],
    ["IDP_SMTP_PORT", "465x"],
    ["IDP_SMTP_SSL", "yes"],
    ["IDP_SMTP_STARTTLS", "False"],
    ["IDP_SMTP_AUTH", "1"],
    ["IDP_EVENTS_EXPIRATION", "30d"],
    ["IDP_ADMIN_EVENTS_EXPIRATION", "-1"],
    ["IDP_SMTP_HOST", "smtp://example.test"],
    ["IDP_WEBAUTHN_RP_ID", "https://id.example.test"],
    ["IDP_SMTP_FROM", "nobody"],
    ["IDP_ACADEMY_EMAIL_HOME_URL", "https://academy.subzerodev.com/*"],
  ])("refuses %s of %j", (name, value) => {
    expect(() => configureDefinitions(["--realm", "academy"], { ...academy, [name]: value })).toThrow(name);
  });

  it("never repeats a refused value", () => {
    expect(() => configureDefinitions(["--realm", "academy"], { ...academy, IDP_ACADEMY_REDIRECT: "https://leaked.example.test/*" })).toThrow(/^(?!.*leaked)/s);
    expect(productionProblem("SMTP_PASSWORD", "  ")).toBe("is blank");
  });

  it.each(["007", "1e3", "0000", "12345678901234567890", " spaced "])("keeps the credential %j as given", (password) => {
    const [def] = configureDefinitions(["--realm", "academy"], { ...academy, IDP_SMTP_PASSWORD: password, IDP_SMTP_USER: password });
    expect(def!.realm["smtpServer"]).toMatchObject({ password, user: password, port: "465" });
    expect(loadDefinition({ IDP_SMTP_PASSWORD: password }, "academy").realm["smtpServer"]).toMatchObject({ password });
  });

  it("holds check to the same values, the mail password apart", () => {
    expect(() => checkDefinitions(["--realm", "academy"], { KC_BASE_URL: academy["KC_BASE_URL"]! })).toThrow(/IDP_ACADEMY_REDIRECT is not set/);
    expect(() => checkDefinitions([], academy)).toThrow(/members\.json cannot be used/);
    expect(() => checkDefinitions(["--realm", "academy"], without("IDP_SMTP_FROM"))).toThrow(/IDP_SMTP_FROM/);
    expect(checkDefinitions(["--realm", "academy"], without("IDP_SMTP_PASSWORD"))).toHaveLength(1);
    expect(checkDefinitions([], {})).toHaveLength(REALMS.length);
  });

  it.each([
    ["a wildcard redirect", ["--realm", "academy"], { ...academy, IDP_ACADEMY_REDIRECT: "https://academy.subzerodev.com/*" }],
    ["no realm named", [], academy],
    ["a value missing", ["--realm", "academy"], without("IDP_ACADEMY_REDIRECT")],
    ["a later realm's value missing", ["--all-realms"], academy],
    ["only a later realm's value malformed", ["--all-realms"], { ...Object.assign({}, ...sessions.map(([, s]) => environmentOf(s))), ...academy, IDP_ACADEMY_REDIRECT: "https://example.test/cb" }],
  ])("sends no request with %s", async (_label, args, env) => {
    let requests = 0;
    const server = createServer((_req, res) => {
      requests++;
      res.writeHead(500).end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const child = spawn(process.execPath, ["src/cli.ts", "configure", ...args], {
      cwd: workload,
      env: { PATH: process.env["PATH"], ...env, KC_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, KC_BOOTSTRAP_ADMIN_PASSWORD: "test-only" },
      stdio: "ignore",
    });
    const code = await new Promise<number | null>((r) => child.on("exit", r));
    server.close();
    expect(code).toBe(1);
    expect(requests).toBe(0);
  });
});
