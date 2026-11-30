import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(
  new URL("../../scripts/export-subscription-credentials.mjs", import.meta.url),
);

async function piHome(t, expires) {
  const root = await mkdtemp(path.join(os.tmpdir(), "export-subscription-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    path.join(root, "auth.json"),
    JSON.stringify({
      "openai-codex": {
        type: "oauth",
        access: "access-example",
        refresh: "refresh-example",
        expires,
        accountId: "account-example",
      },
    }),
  );
  return root;
}

test("access-only snapshots for Codex, OpenCode and Dirac carry no refresh token", async (t) => {
  const root = await piHome(t, Date.now() + 5 * 3_600_000);
  const directory = path.join(root, "out");
  const output = execFileSync(
    process.execPath,
    [script, "--pi-home", root, "--directory", directory, "--opencode", "--dirac"],
    { encoding: "utf8" },
  );
  assert.ok(!output.includes("access-example"), "no secret is printed");
  const codex = JSON.parse(await readFile(path.join(directory, "codex/auth.json"), "utf8"));
  assert.equal(codex.tokens.access_token, "access-example");
  assert.equal(codex.tokens.refresh_token, "");
  const opencode = JSON.parse(await readFile(path.join(directory, "opencode/auth.json"), "utf8"));
  assert.deepEqual(Object.keys(opencode), ["openai"]);
  assert.equal(opencode.openai.type, "oauth");
  assert.equal(opencode.openai.access, "access-example");
  assert.equal(opencode.openai.refresh, "disabled-access-only-snapshot");
  const dirac = JSON.parse(await readFile(path.join(directory, "dirac/secrets.json"), "utf8"));
  const stored = JSON.parse(dirac["openai-codex-oauth-credentials"]);
  assert.equal(stored.type, "openai-codex");
  assert.equal(stored.access_token, "access-example");
  assert.equal(stored.refresh_token, "disabled-access-only-snapshot");
  assert.equal(stored.accountId, "account-example");
  for (const file of ["codex/auth.json", "opencode/auth.json", "dirac/secrets.json"]) {
    assert.equal((await stat(path.join(directory, file))).mode & 0o777, 0o600, file);
    assert.equal((await stat(path.dirname(path.join(directory, file)))).mode & 0o777, 0o700);
  }
  assert.ok(!JSON.stringify([codex, opencode, dirac]).includes("refresh-example"));
});

test("a credential that expires within the hour writes nothing", async (t) => {
  const root = await piHome(t, Date.now() + 10 * 60_000);
  assert.throws(
    () =>
      execFileSync(process.execPath, [script, "--pi-home", root, "--directory", root + "/out"], {
        stdio: "pipe",
      }),
    /expires in/,
  );
  await assert.rejects(stat(path.join(root, "out")), { code: "ENOENT" });
});
