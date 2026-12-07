import assert from "node:assert/strict";
import test from "node:test";
import { closeHuggingFaceCandidate } from "../../scripts/huggingface-contributions.mjs";

test("closing a candidate posts the receipt with the discussion token", async () => {
  const requests = [];
  await closeHuggingFaceCandidate(
    "owner/dataset",
    7,
    "discussion-token",
    "Accepted.",
    async (url, init) => {
      requests.push({ url, init });
      return new Response("{}", { status: 200 });
    },
  );

  assert.equal(requests.length, 1);
  assert.equal(
    requests[0].url,
    "https://huggingface.co/api/datasets/owner/dataset/discussions/7/status",
  );
  assert.equal(requests[0].init.headers.authorization, "Bearer discussion-token");
  assert.deepEqual(JSON.parse(requests[0].init.body), { status: "closed", comment: "Accepted." });
});

for (const status of [401, 403])
  test(`a ${status} on close names the discussion token that is missing`, async () => {
    await assert.rejects(
      closeHuggingFaceCandidate("owner/dataset", 7, "content-token", "Accepted.", async () =>
        Response.json({ error: "Invalid username or password." }, { status }),
      ),
      (error) =>
        error.message.includes(`(${status})`) &&
        error.message.includes("HF_DISCUSSION_TOKEN") &&
        !error.message.includes("content-token"),
    );
  });

test("other close failures do not blame the token", async () => {
  await assert.rejects(
    closeHuggingFaceCandidate(
      "owner/dataset",
      7,
      "discussion-token",
      "Accepted.",
      async () => new Response("busy", { status: 503 }),
    ),
    (error) => error.message.includes("(503)") && !error.message.includes("HF_DISCUSSION_TOKEN"),
  );
});
