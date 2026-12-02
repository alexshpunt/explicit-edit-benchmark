import type { Snapshot, SnapshotManifest } from "../types.mts";
import { validateDatasetSnapshot, verifyPublishedBytes } from "./dataset.mts";
import { readPreference, writePreference } from "./preferences.mts";
import { isRecord } from "./primitives.mts";

const SNAPSHOT_CACHE = "benchmark-explorer:snapshots:v1";
const SNAPSHOT_MANIFEST_KEY = "benchmark-explorer:snapshot-manifest:v1";

function validSnapshotManifest(manifest: unknown): manifest is SnapshotManifest {
  return (
    isRecord(manifest) &&
    manifest.schemaVersion === 1 &&
    typeof manifest.revision === "string" &&
    typeof manifest.file === "string" &&
    typeof manifest.sha256 === "string" &&
    /^[a-f0-9]{40}$/.test(manifest.revision) &&
    /^snapshots\/snapshot\.[a-f0-9]{64}\.json\.gz$/.test(manifest.file) &&
    manifest.file === `snapshots/snapshot.${manifest.sha256}.json.gz`
  );
}

async function parseSnapshot(manifest: SnapshotManifest, bytes: ArrayBuffer): Promise<Snapshot> {
  await verifyPublishedBytes(bytes, manifest.sha256);
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  const value: unknown = JSON.parse(await new Response(stream).text());
  if (
    !isRecord(value) ||
    value.schemaVersion !== 1 ||
    value.revision !== manifest.revision ||
    !isRecord(value.runRows) ||
    !Array.isArray(value.runRows.all) ||
    !Array.isArray(value.acceptedRuns) ||
    !Array.isArray(value.recentRuns) ||
    !Array.isArray(value.trials) ||
    value.trials.length !== manifest.trials ||
    !Array.isArray(value.toolCounts)
  )
    throw Error("Snapshot contents do not match the manifest");
  // The manifest checksum binds the complete published row schemas.
  const snapshot = { ...value, schemaVersion: 1, revision: manifest.revision } as Snapshot;
  validateDatasetSnapshot(snapshot.index, snapshot.views);
  return snapshot;
}

async function cachedSnapshot() {
  if (!("caches" in globalThis)) return null;
  const manifest = readPreference(SNAPSHOT_MANIFEST_KEY);
  if (!validSnapshotManifest(manifest)) return null;
  const response = await (await caches.open(SNAPSHOT_CACHE)).match(`./${manifest.file}`);
  if (!response) return null;
  return { manifest, snapshot: await parseSnapshot(manifest, await response.arrayBuffer()) };
}

export async function loadSnapshot(
  installSnapshot: (snapshot: Snapshot, freshness: string) => void,
  setLoader: (title: string, percent: number, detail: string) => void,
  reportCurrent: (revision: string) => void,
) {
  if (typeof DecompressionStream === "undefined")
    throw new Error("This browser does not support gzip streams. Use a current browser.");
  setLoader("Loading benchmark results…", 5, "Checking the saved snapshot");
  const saved = await cachedSnapshot().catch(() => null);
  if (saved) installSnapshot(saved.snapshot, "Saved snapshot; checking freshness");

  const manifestResponse = await fetch("./snapshot-manifest.json", { cache: "no-store" });
  if (!manifestResponse.ok) throw Error(`Snapshot manifest: HTTP ${manifestResponse.status}`);
  const manifest: unknown = await manifestResponse.json();
  if (!validSnapshotManifest(manifest)) throw Error("Unsupported snapshot manifest");
  if (saved?.manifest.sha256 === manifest.sha256) {
    reportCurrent(manifest.revision);
    return;
  }

  setLoader("Loading benchmark results…", 35, "Downloading the current snapshot");
  const response = await fetch(`./${manifest.file}`);
  if (!response.ok) throw Error(`Snapshot: HTTP ${response.status}`);
  const bytes = await response.arrayBuffer();
  const snapshot = await parseSnapshot(manifest, bytes);
  if ("caches" in globalThis) {
    const cache = await caches.open(SNAPSHOT_CACHE);
    await cache.put(`./${manifest.file}`, new Response(bytes));
    writePreference(SNAPSHOT_MANIFEST_KEY, manifest);
  }
  installSnapshot(snapshot, "Published snapshot");
}
