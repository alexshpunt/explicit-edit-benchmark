import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { keepPreviousSnapshot } from "../scripts/keep-previous-snapshot.mts";

const space = "https://space.example/";
const previousBytes = Buffer.from("previous snapshot");
const previousHash = createHash("sha256").update(previousBytes).digest("hex");
const previousFile = `snapshots/snapshot.${previousHash}.json.gz`;
const currentFile = `snapshots/snapshot.${"c".repeat(64)}.json.gz`;

async function stage(file = currentFile) {
  const output = await mkdtemp(join(tmpdir(), "explorer-keep-"));
  await mkdir(join(output, "snapshots"));
  await writeFile(join(output, "snapshot-manifest.json"), JSON.stringify({ file }));
  await writeFile(join(output, file), "current snapshot");
  return output;
}

function live(manifest: unknown, files: Record<string, Buffer> = {}): typeof fetch {
  return async (input) => {
    const url = input instanceof Request ? input.url : input.toString();
    if (url === `${space}snapshot-manifest.json`) return Response.json(manifest);
    const body = files[url.slice(space.length)];
    return body ? new Response(new Uint8Array(body)) : new Response("missing", { status: 404 });
  };
}

void test("keeps the snapshot the live Space serves next to the new one", async () => {
  const output = await stage();
  const result = await keepPreviousSnapshot({
    output,
    space,
    fetcher: live({ file: previousFile }, { [previousFile]: previousBytes }),
  });
  assert.deepEqual(result, { kept: previousFile });
  assert.deepEqual(await readFile(join(output, previousFile)), previousBytes);
  assert.equal((await readdir(join(output, "snapshots"))).length, 2);
});

void test("keeps nothing when the snapshot is unchanged or cannot be trusted", async () => {
  const unchanged = await stage(previousFile);
  const files = { [previousFile]: previousBytes };
  assert.equal(
    (
      await keepPreviousSnapshot({
        output: unchanged,
        space,
        fetcher: live({ file: previousFile }, files),
      })
    ).kept,
    null,
  );
  const cases = [
    live({ file: "../../etc/passwd" }, files),
    live({ file: previousFile }),
    live({ file: previousFile }, { [previousFile]: Buffer.from("tampered") }),
    async () => {
      throw Error("offline");
    },
  ];
  for (const fetcher of cases) {
    const output = await stage();
    assert.equal((await keepPreviousSnapshot({ output, space, fetcher })).kept, null);
    assert.deepEqual(await readdir(join(output, "snapshots")), [currentFile.slice(10)]);
  }
});
