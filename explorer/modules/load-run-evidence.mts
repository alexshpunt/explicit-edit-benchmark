import type { ExplorerState, RunEvidence } from "../types.mts";
import { DATASET_PAGE, pinnedDatasetRoot, verifyPublishedBytes } from "./dataset.mts";
import { isRecord } from "./primitives.mts";

export function createRunEvidenceLoader(state: Pick<ExplorerState, "index" | "revision">) {
  const runEvidenceCache = new Map<string, Promise<RunEvidence>>();

  /** Load and verify the immutable detail package for one opened run. */
  return async function loadRunEvidence(runId: string): Promise<RunEvidence> {
    const cached = runEvidenceCache.get(runId);
    if (cached) return cached;
    const pending = (async () => {
      const file = state.index?.explorerDetails?.[runId];
      if (!file || !state.revision) throw Error(`Unknown run ${runId}`);
      const url = pinnedDatasetRoot(DATASET_PAGE, state.revision) + file.path;
      const response = await fetch(url);
      if (!response.ok) throw Error(`${file.path}: HTTP ${response.status}`);
      const bytes = new Uint8Array(await response.arrayBuffer());
      await verifyPublishedBytes(bytes, file.sha256);
      const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
      const evidence: unknown = JSON.parse(await new Response(stream).text());
      if (
        !isRecord(evidence) ||
        evidence.schemaVersion !== 1 ||
        evidence.runId !== runId ||
        !Array.isArray(evidence.profiles) ||
        !Array.isArray(evidence.trials) ||
        !Array.isArray(evidence.rounds) ||
        !Array.isArray(evidence.toolCalls)
      ) {
        throw Error(`Invalid run detail ${runId}`);
      }
      // The pinned, checksum-verified file supplies the row schemas.
      return { ...evidence, runId } as RunEvidence;
    })();
    runEvidenceCache.set(runId, pending);
    try {
      return await pending;
    } catch (error) {
      runEvidenceCache.delete(runId);
      throw error;
    }
  };
}
