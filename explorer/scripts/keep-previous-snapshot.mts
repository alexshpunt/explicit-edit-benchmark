import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { isRecord } from "../modules/primitives.mts";

const SNAPSHOT_FILE = /^snapshots\/snapshot\.([a-f0-9]{64})\.json\.gz$/u;

type KeepResult = { kept: string; reason?: undefined } | { kept: null; reason: string };

/**
 * Copy the snapshot that the live Space serves into the staged Space.
 *
 * A deploy publishes the staged folder as the whole Space, so the files it leaves out are removed.
 * A browser that read the old manifest just before the switch, or a cached copy of it, may still
 * request the old snapshot; keeping exactly that one file stops that request from failing. The next
 * deploy keeps this deploy's snapshot instead, so the Space never holds more than two.
 */
export async function keepPreviousSnapshot(options: {
  output: string;
  space: string;
  fetcher?: typeof fetch;
}) {
  try {
    return await copyLiveSnapshot(options);
  } catch (error) {
    // The live Space is only a courtesy copy: an unreachable one must not block a deploy.
    return skip(error instanceof Error ? error.message : String(error));
  }
}

async function copyLiveSnapshot({
  output,
  space,
  fetcher = fetch,
}: {
  output: string;
  space: string;
  fetcher?: typeof fetch;
}) {
  const base = space.replace(/\/?$/u, "/");
  const manifestResponse = await fetcher(`${base}snapshot-manifest.json`, { cache: "no-store" });
  if (!manifestResponse.ok) return skip(`manifest HTTP ${manifestResponse.status}`);
  const live: unknown = await manifestResponse.json().catch(() => null);
  const match =
    isRecord(live) && typeof live.file === "string" ? SNAPSHOT_FILE.exec(live.file) : null;
  const file = match?.[0];
  if (!file || !match[1]) return skip("the live manifest names no snapshot");
  const staged: unknown = JSON.parse(
    await readFile(resolve(output, "snapshot-manifest.json"), "utf8"),
  );
  if (isRecord(staged) && staged.file === file) return skip("the snapshot is unchanged");
  const response = await fetcher(`${base}${file}`);
  if (!response.ok) return skip(`snapshot HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (createHash("sha256").update(bytes).digest("hex") !== match[1])
    return skip("the live snapshot does not match its name");
  const destination = resolve(output, file);
  await mkdir(dirname(destination), { recursive: true });
  await writeFile(destination, bytes);
  return { kept: file };
}

function skip(reason: string): KeepResult {
  return { kept: null, reason };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [output, space] = process.argv.slice(2);
  if (!output || !space)
    throw Error("Usage: keep-previous-snapshot.mts <staged-space> <space-url>");
  void keepPreviousSnapshot({ output, space })
    .then((result) =>
      console.log(
        result.kept
          ? `Keeping the previous snapshot ${result.kept}.`
          : `No previous snapshot kept: ${result.reason}.`,
      ),
    )
    .catch((error: unknown) => {
      console.error(error);
      process.exitCode = 1;
    });
}
