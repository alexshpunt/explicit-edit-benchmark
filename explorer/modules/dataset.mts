import type { DatasetIndex, Views } from "../types.mts";

/** Public home of the accepted data, and the base for every provenance link. */
export const DATASET_PAGE = "https://huggingface.co/datasets/alexshpunt/explicit-edit-benchmark";
const COMMIT = /^[a-f0-9]{40}$/u;
const SHA256 = /^[a-f0-9]{64}$/u;

/** Return the immutable Dataset commit exposed by the Hugging Face resolver. */
export function datasetRevision(headers: Pick<Headers, "get">) {
  const revision = headers.get("x-repo-commit");
  if (!revision || !COMMIT.test(revision))
    throw Error("Dataset response has no valid commit header");
  return revision;
}

/** Build the only root used after resolving the current Dataset commit. */
export function pinnedDatasetRoot(datasetPage: string, revision: string) {
  if (!COMMIT.test(revision)) throw Error("Invalid Dataset commit");
  return datasetPage.replace(/\/$/u, "") + "/resolve/" + revision + "/";
}

/** Reject views whose public contract is newer or different from this Explorer. */
export function validateDatasetSnapshot(
  index: DatasetIndex | null | undefined,
  views: Views | null | undefined,
) {
  if (index?.schemaVersion !== 1 || !Array.isArray(index.runs))
    throw Error("Unsupported Dataset index schema");
  if (views?.schemaVersion !== 1 || !Array.isArray(views.leaderboard))
    throw Error("Unsupported Dataset views schema");
  if (views.scoring?.id !== "explicit-edit-score" || ![1, 2].includes(views.scoring.version))
    throw Error("Unsupported scoring version");
  if (views.exclusions) {
    if (
      !/^benchmark-exclusions-v[1-9][0-9]*$/u.test(views.exclusions.policyId) ||
      !SHA256.test(views.exclusions.policyRevision)
    )
      throw Error("Unsupported exclusion policy");
  }
  return true;
}

/** Verify exact published bytes before parsing or decompressing them. */
export async function verifyPublishedBytes(bytes: BufferSource, expectedSha256: string) {
  if (!SHA256.test(expectedSha256)) throw Error("Missing published checksum");
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const actual = [...new Uint8Array(digest)]
    .map((value) => value.toString(16).padStart(2, "0"))
    .join("");
  if (actual !== expectedSha256)
    throw Error("Downloaded file did not match its published checksum");
  return true;
}
