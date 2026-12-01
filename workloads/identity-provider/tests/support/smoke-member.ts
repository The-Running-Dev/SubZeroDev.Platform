/**
 * A synthetic member that keeps its software passkey between runs: the identity half of game-service's
 * live smoke check (`workloads/game-service/scripts/live-smoke.ts`, S14.2–S14.4).
 *
 *   node tests/support/smoke-member.ts enrol --link URL --username NAME --store FILE
 *       follows an enrolment link the owner received for a member they invited, registers a software
 *       passkey, signs in once through game-cli, and writes the passkey to FILE
 *   node tests/support/smoke-member.ts token --store FILE
 *       signs that member in through game-cli and prints {"issuer","subject","access_token"} as JSON
 *
 * Unlike `mint.ts` this needs no admin access and no mail catcher, so it can run against the live
 * realm: it uses only Keycloak's public sign-in pages, as a member's browser does. The owner invites
 * each synthetic member with `npm run cli -- invite` to an address they hold, and pastes the link
 * here. Keycloak shows the member recovery codes during enrolment; they are not kept, so a synthetic
 * member's only way back is an owner reset.
 *
 * FILE holds the passkey's private key: whoever reads it can sign in as that member. It is written
 * only outside this repository, never over an existing file, and updated after every sign-in so the
 * passkey's signature count keeps growing. Nothing printed here is the key; `token` prints a member
 * access token, which lives as long as the realm's access tokens (5 minutes, D9).
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { insideRepository } from "../../src/backup.ts";
import { Authenticator } from "./authenticator.ts";
import type { AuthenticatorState } from "./authenticator.ts";
import { decode, describeWalk, followLink, walk } from "./members.ts";
import type { Endpoint } from "./members.ts";

const KIND = "subzerodev-smoke-member";
const CLIENT = "game-cli";

export interface Stored {
  kind: typeof KIND;
  issuer: string;
  username: string;
  passkey: AuthenticatorState;
}

export interface Issued {
  issuer: string;
  subject: string;
  access_token: string;
}

/** Keycloak's public origin and the realm's issuer, read from an enrolment link. */
export function endpointOf(link: string): Endpoint {
  const url = new URL(link);
  const realm = url.pathname.match(/^\/realms\/([^/]+)\/login-actions\/action-token$/)?.[1];
  if (!realm || !url.searchParams.get("key")) throw new Error("not a Keycloak enrolment link: expected <origin>/realms/<realm>/login-actions/action-token?key=…");
  return { base: url.origin, issuer: `${url.origin}/realms/${realm}` };
}

function endpointOfIssuer(issuer: string): Endpoint {
  return { base: new URL(issuer).origin, issuer };
}

function refuseInside(store: string): void {
  if (insideRepository(store)) throw new Error(`refusing to keep a passkey inside the repository (${store}): it signs in as the member`);
}

export function load(store: string): Stored {
  refuseInside(store);
  const s = JSON.parse(readFileSync(store, "utf8")) as Stored;
  if (s.kind !== KIND) throw new Error(`${store} is not a smoke member's store`);
  return s;
}

/** Writes the store whole or not at all, so an interrupted run never leaves half a key. */
function write(store: string, s: Stored, fresh: boolean): void {
  refuseInside(store);
  const body = `${JSON.stringify(s)}\n`;
  if (fresh) {
    writeFileSync(store, body, { flag: "wx", mode: 0o600 });
    return;
  }
  const next = `${store}.next`;
  writeFileSync(next, body, { mode: 0o600 });
  renameSync(next, store);
}

async function signIn(s: Stored, store: string, fresh: boolean): Promise<Issued> {
  const passkey = Authenticator.restore(s.passkey);
  try {
    const w = await walk(endpointOfIssuer(s.issuer), CLIENT, s.username, { passkey });
    if (!w.tokens) throw new Error(`${CLIENT} sign-in for ${s.username} failed: ${describeWalk(w)}`);
    const subject = decode(w.tokens.access_token).payload["sub"];
    if (typeof subject !== "string") throw new Error(`${CLIENT} issued a token with no subject`);
    return { issuer: s.issuer, subject, access_token: w.tokens.access_token };
  } finally {
    // The count went up whether or not the sign-in finished; the next one must present a higher one.
    write(store, { ...s, passkey: passkey.save() }, fresh);
  }
}

export async function enrol(link: string, username: string, store: string): Promise<Issued> {
  refuseInside(store);
  if (existsSync(store)) throw new Error(`${store} exists; a store is never overwritten`);
  const e = endpointOf(link);
  const passkey = new Authenticator(e.base);
  const w = await followLink(e, link, passkey);
  if (!w.enrolled) throw new Error(`enrolment stopped at ${describeWalk(w)}`);
  return signIn({ kind: KIND, issuer: e.issuer, username, passkey: passkey.save() }, store, true);
}

export const token = (store: string): Promise<Issued> => signIn(load(store), store, false);

const USAGE = "usage: node tests/support/smoke-member.ts enrol --link URL --username NAME --store FILE | token --store FILE";

async function main(args: readonly string[]): Promise<number> {
  const value = (flag: string): string | undefined => {
    const at = args.indexOf(flag);
    const v = at >= 0 ? args[at + 1] : undefined;
    return v && !v.startsWith("--") ? v : undefined;
  };
  const store = value("--store");
  if (!store) throw new Error(USAGE);
  if (args[0] === "enrol") {
    const link = value("--link");
    const username = value("--username");
    if (!link || !username) throw new Error(USAGE);
    const issued = await enrol(link, username, store);
    console.log(`enrolled ${username} at ${issued.issuer} (subject ${issued.subject}); its passkey is in ${store}`);
    return 0;
  }
  if (args[0] === "token") {
    process.stdout.write(`${JSON.stringify(await token(store))}\n`);
    return 0;
  }
  throw new Error(USAGE);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.error(err instanceof Error ? err.message : err);
      process.exit(1);
    },
  );
}
