/**
 * The owner-only restore (R1, decided 2026-11-30): `restore` takes only a dump that matches its
 * sidecar, sends nothing while Keycloak runs, and streams the dump unchanged to the restore command.
 * These run anywhere: the restore command is a stand-in that records what it was sent. The real
 * pg_restore against the compose stack is the README's rehearsal, which needs Keycloak stopped and
 * so cannot run beside the other suites.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { backup, metaPath } from "../src/backup.ts";
import { composeRestoreCommand, restore, verifiedDump } from "../src/restore.ts";

const dir = mkdtempSync(join(tmpdir(), "idp-restore-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const node = (script: string) => [process.execPath, "-e", script];
/** A restore command that writes the sha256 and length of what it reads to `out`. */
const recorder = (out: string) =>
  node(`const h=require('crypto').createHash('sha256');let n=0;process.stdin.on('data',c=>{h.update(c);n+=c.length});process.stdin.on('end',()=>require('fs').writeFileSync(${JSON.stringify(out)},h.digest('hex')+' '+n))`);

let seq = 0;
async function dumped(content: Buffer = randomBytes(200_000)): Promise<{ dump: string; content: Buffer }> {
  const dump = join(dir, `m${seq++}.dump`);
  const source = `${dump}.src`;
  writeFileSync(source, content);
  await backup(dump, node(`require('fs').createReadStream(${JSON.stringify(source)}).pipe(process.stdout)`));
  return { dump, content };
}

describe("restore", () => {
  it("streams the dump unchanged to the restore command and answers its sidecar", async () => {
    const { dump, content } = await dumped();
    const out = join(dir, "received");
    const meta = await restore(dump, recorder(out), () => false);
    expect(meta.sha256).toBe(createHash("sha256").update(content).digest("hex"));
    expect(readFileSync(out, "utf8")).toBe(`${meta.sha256} ${content.length}`);
  });

  it("sends nothing while Keycloak runs", async () => {
    const { dump } = await dumped();
    const out = join(dir, "never");
    await expect(restore(dump, recorder(out), () => true)).rejects.toThrow(/Keycloak is running/);
    expect(existsSync(out)).toBe(false);
  });

  it("refuses a dump without a sidecar, or one that does not match it, before asking about Keycloak", async () => {
    const asked = () => { throw new Error("asked about Keycloak"); };
    const bare = join(dir, "bare.dump");
    writeFileSync(bare, "x");
    await expect(restore(bare, recorder(join(dir, "n1")), asked)).rejects.toThrow(/meta\.json does not exist/);

    const { dump: shorter } = await dumped();
    writeFileSync(shorter, readFileSync(shorter).subarray(1));
    await expect(verifiedDump(shorter)).rejects.toThrow(/its sidecar says/);

    const { dump: changed, content } = await dumped();
    const flipped = Buffer.from(content);
    flipped[0] = flipped[0]! ^ 1;
    writeFileSync(changed, flipped);
    await expect(restore(changed, recorder(join(dir, "n2")), asked)).rejects.toThrow(/has sha256 .* its sidecar says/);

    const { dump: noMeta } = await dumped();
    writeFileSync(metaPath(noMeta), "{}");
    await expect(verifiedDump(noMeta)).rejects.toThrow(/not a backup sidecar/);
  });

  it("reports a failed restore command", async () => {
    const { dump } = await dumped();
    await expect(restore(dump, node("process.stdin.resume();process.stdin.on('end',()=>{console.error('relation is locked');process.exit(1)})"), () => false))
      .rejects.toThrow(/exited with 1: relation is locked/);
  });

  it("runs pg_restore in one transaction in the db container, on the named engine", () => {
    expect(composeRestoreCommand("c0", { host: "ssh://op@vps" })).toEqual([
      "docker", "-H", "ssh://op@vps", "exec", "-i", "c0",
      "pg_restore", "--clean", "--if-exists", "--single-transaction", "--username=keycloak", "--dbname=keycloak",
    ]);
    expect(composeRestoreCommand("c0", {})).not.toContain("-H");
  });
});
