/**
 * The enrolment email speaks to a person (themes/subzerodev, selected by `emailTheme`): a welcome, the
 * member's username, each step the link asks for in plain words, a button, and the same link in the
 * plain-text part. No required-action key reaches the reader, which the stock email let through
 * ("requiredAction.webauthn-register-passwordless"). Synthetic members only; test secrets only.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { Journal } from "../src/journal.ts";
import { invite } from "../src/reset.ts";
import { addressOf, environment, removeMembers } from "./support/members.ts";
import type { Environment } from "./support/members.ts";

const e = environment();
const PREFIX = `t-mail-${Date.now().toString(36)}`;
const mailApi = (process.env["IDP_MAIL_API"] ?? "http://localhost:8025").replace(/\/+$/, "");

interface Message { Subject: string; Text: string; HTML: string }

/** The one message the catcher holds for this address, read and then deleted. */
async function message(address: string): Promise<Message> {
  for (let i = 0; i < 50; i++) {
    const found = (await (await fetch(`${mailApi}/api/v1/search?query=${encodeURIComponent(`to:"${address}"`)}`)).json()) as { messages: { ID: string }[] };
    const [first] = found.messages;
    if (first) {
      const m = (await (await fetch(`${mailApi}/api/v1/message/${first.ID}`)).json()) as Message;
      await fetch(`${mailApi}/api/v1/messages`, { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ IDs: [first.ID] }) });
      return m;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`no message reached ${address}`);
}

describe.skipIf(!e)("the enrolment email", () => {
  const env = e as Environment;

  afterAll(async () => {
    await removeMembers(env, PREFIX);
  });

  it("welcomes the member by username, names each step plainly, and carries one link in both parts", async () => {
    const username = `${PREFIX}-new`;
    await invite(env.kc, new Journal(mkdtempSync(join(tmpdir(), "idp-email-"))), env.def, username, addressOf(username));
    const m = await message(addressOf(username));

    expect(m.Subject).toBe("Set up your SubZeroDev sign-in");
    for (const part of [m.Text, m.HTML]) {
      expect(part).toContain("Welcome to SubZeroDev");
      expect(part).toContain(`Your username is ${username}.`);
      expect(part).toContain("Create a passkey");
      expect(part).toContain("Save your recovery codes");
      expect(part).toContain("expires in 1 day");
      expect(part).not.toMatch(/requiredAction|webauthn-register|CONFIGURE_RECOVERY/);
    }

    const textLink = m.Text.match(/https?:\/\/\S*\/login-actions\/action-token\?\S+/)?.[0];
    const button = m.HTML.match(/<a href="([^"]*\/login-actions\/action-token\?[^"]*)"[^>]*>Set up my sign-in<\/a>/)?.[1];
    expect(textLink).toBeDefined();
    expect(button?.replaceAll("&amp;", "&")).toBe(textLink);
  });
});
