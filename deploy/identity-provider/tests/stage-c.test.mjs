// Stage C's deploy-time contract, exercised without a Docker engine, provider, remote state or real credentials.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const deployment = fileURLToPath(new URL("../", import.meta.url));
const environment = Object.fromEntries(Object.entries(process.env)
  .filter(([name]) => !/^(?:TF_|TOFU_|COMPOSE_)/i.test(name)));
const execute = (command, args, cwd, env = environment) =>
  spawnSync(command, args, { cwd, env, encoding: "utf8", timeout: 60_000 });
const succeeded = (result) => {
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr + result.stdout);
};
const temporary = (t) => {
  const root = mkdtempSync(join(tmpdir(), "platform-stage-c-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};

test("Stage C rejects absent, null, blank and reused client secrets before touching a provider", async (t) => {
  const root = temporary(t);
  copyFileSync(join(deployment, "variables.tf"), join(root, "variables.tf"));
  // The actual variable declarations only: there are no resources, providers or backend here.
  succeeded(execute("tofu", ["init", "-backend=false", "-input=false", "-no-color"], root));
  const fixture = {
    state_passphrase: "test-only", portainer_api_key: "test-only",
    cf_access_client_id: "test-only", cf_access_client_secret: "test-only",
    backup: { bucket: "test-backup", endpoint: "https://abc.r2.cloudflarestorage.com", public_key: "A".repeat(100) },
    backup_access_key_id: "test-only", backup_secret_access_key: "test-only",
    invite_client_secret: "synthetic-members-secret",
  };
  const plan = (variables) => {
    writeFileSync(join(root, "test.tfvars.json"), JSON.stringify(variables));
    return execute("tofu", ["plan", "-input=false", "-no-color", "-var-file=test.tfvars.json"], root);
  };
  for (const [label, value] of [
    ["absent", undefined], ["null", null], ["empty", ""],
    ["whitespace", " \t "], ["members credential", fixture.invite_client_secret],
  ]) {
    await t.test(label, () => {
      const result = plan({ ...fixture, academy_invite_client_secret: value });
      assert.ifError(result.error);
      assert.notEqual(result.status, 0, "an invalid academy credential was accepted");
      assert.match(result.stderr + result.stdout, /academy_invite_client_secret/);
    });
  }
  await t.test("distinct nonblank secret", () =>
    succeeded(plan({ ...fixture, academy_invite_client_secret: "synthetic-academy-secret" })));
});

test("production Compose gives the invitation services separate credentials, journals and networks", (t) => {
  const root = temporary(t);
  const empty = join(root, "empty.env");
  writeFileSync(empty, "");
  const env = {
    ...environment,
    POSTGRES_PASSWORD: "test-only", KC_BOOTSTRAP_ADMIN_PASSWORD: "test-only",
    INVITE_CLIENT_SECRET: "members-client", INVITE_API_SECRET: "members-caller",
    ACADEMY_INVITE_CLIENT_SECRET: "academy-client", ACADEMY_INVITE_API_SECRET: "academy-caller",
    BACKUP_PUBLIC_KEY: "test-only", BACKUP_BUCKET: "test-backup", BACKUP_ENDPOINT: "test-only",
    BACKUP_ACCESS_KEY_ID: "test-only", BACKUP_SECRET_ACCESS_KEY: "test-only", TUNNEL_TOKEN: "test-only",
  };
  const config = (values) => execute("docker", [
    "compose", "--env-file", empty, "-f", join(deployment, "compose.yaml"),
    "-f", join(deployment, "compose.tunnel.yaml"), "config", "--format", "json",
  ], root, values);
  for (const name of ["ACADEMY_INVITE_CLIENT_SECRET", "ACADEMY_INVITE_API_SECRET"]) {
    const result = config({ ...env, [name]: "" });
    assert.ifError(result.error);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, new RegExp(name));
  }
  const result = config(env);
  succeeded(result);
  const { services, networks } = JSON.parse(result.stdout);
  const members = services.invites;
  const academy = services["invites-academy"];
  assert.equal(members.environment.INVITE_CLIENT_SECRET, "members-client");
  assert.equal(members.environment.INVITE_API_SECRET, "members-caller");
  assert.equal(academy.environment.INVITE_CLIENT_SECRET, "academy-client");
  assert.equal(academy.environment.INVITE_API_SECRET, "academy-caller");
  assert.equal(academy.environment.INVITE_REALM, "academy");
  assert.equal(academy.environment.INVITE_DAILY_LIMIT, "20");
  assert.deepEqual(Object.keys(members.networks).sort(), ["admin", "invites"]);
  assert.deepEqual(Object.keys(academy.networks).sort(), ["admin-academy", "invites-academy"]);
  assert.equal(networks["invites-academy"].name, "identity-invites-academy");
  assert.equal(networks["invites-academy"].internal, true);
  assert.equal(networks["admin-academy"].internal, true);
  assert.deepEqual(Object.entries(services).filter(([, service]) =>
    Object.hasOwn(service.networks ?? {}, "admin-academy")).map(([name]) => name).sort(),
  ["invites-academy", "keycloak"]);
  assert.equal(members.volumes.find((v) => v.target === "/var/lib/invites").source, "invites");
  assert.equal(academy.volumes.find((v) => v.target === "/var/lib/invites").source, "invites-academy");
  assert.equal((academy.ports ?? []).length, 0);
  assert.match(academy.healthcheck.test.join(" "), /\/readyz/);
  assert.match(members.healthcheck.test.join(" "), /\/livez/);
  for (const [name, service] of Object.entries(services)) {
    if (name !== "invites-academy") assert(!Object.hasOwn(service.depends_on ?? {}, "invites-academy"), name);
  }
  assert.match(services.proxy.environment.PROXY_CONF, /location \^~ \/realms\/academy\//);
  assert.doesNotMatch(services.proxy.environment.PROXY_CONF, /location \^~ \/realms\/master\//);
});
