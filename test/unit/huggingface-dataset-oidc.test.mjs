import assert from "node:assert/strict";
import test from "node:test";
import { datasetPublisher } from "../../scripts/huggingface-dataset-oidc.mjs";

const hub = "https://huggingface.co";
const dataset = `${hub}/api/datasets/alexshpunt/explicit-edit-benchmark`;
const token = "hf_example";
const revision = "a".repeat(40);
const invalidParent = "0".repeat(40);
const environment = {
  ACTIONS_ID_TOKEN_REQUEST_URL: "https://actions.example/oidc?api-version=2.0",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "runner-token",
};

function json(body, status = 200) {
  return Response.json(body, { status });
}

function fixture(fetchHub) {
  return {
    environment,
    fetchImpl: async (target, options) => {
      const url = new URL(target);
      assert.equal(options.redirect, "error");
      if (url.hostname === "actions.example") {
        assert.equal(url.searchParams.get("api-version"), "2.0");
        assert.equal(url.searchParams.get("audience"), hub);
        assert.equal(options.headers.Authorization, "Bearer runner-token");
        return json({ value: "github-identity" });
      }
      if (url.href === `${hub}/oauth/token`) {
        assert.equal(options.method, "POST");
        const body = JSON.parse(options.body);
        assert.deepEqual(body, {
          grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
          subject_token_type: "urn:ietf:params:oauth:token-type:id_token",
          subject_token: "github-identity",
          resource: body.resource,
        });
        return fetchHub(body.resource);
      }
      return fetchHub(url.href, options);
    },
  };
}

const exchange = { access_token: token, token_type: "bearer", expires_in: 3600 };

test("Dataset publisher requests only the canonical resource in ordinary runs", async () => {
  const destinations = [];
  const result = await datasetPublisher(
    fixture((destination) => {
      destinations.push(destination);
      return json(exchange);
    }),
  );
  assert.deepEqual(destinations, ["datasets/alexshpunt/explicit-edit-benchmark"]);
  assert.deepEqual(result, { token });
});

test("the scope check verifies commit authorization without a possible publication", async () => {
  const calls = [];
  const result = await datasetPublisher({
    ...fixture((target, options) => {
      calls.push(target);
      if (target === "datasets/huggingface/documentation-images")
        return json({ error: "invalid_grant" }, 400);
      if (target === "datasets/alexshpunt/explicit-edit-benchmark") return json(exchange);
      if (target === `${dataset}/revision/main`) return json({ sha: revision });
      assert.equal(target, `${dataset}/commit/main`);
      assert.equal(options.headers.Authorization, `Bearer ${token}`);
      assert.equal(options.headers["Content-Type"], "application/x-ndjson");
      assert.equal(options.method, "POST");
      const [header, end] = options.body.split("\n");
      assert.equal(end, "");
      assert.equal(JSON.parse(header).key, "header");
      assert.equal(JSON.parse(header).value.parentCommit, invalidParent);
      return json({ error: `Invalid rev id: ${invalidParent}` }, 404);
    }),
    checkOnly: true,
  });
  assert.deepEqual(calls, [
    "datasets/huggingface/documentation-images",
    "datasets/alexshpunt/explicit-edit-benchmark",
    `${dataset}/revision/main`,
    `${dataset}/commit/main`,
    `${dataset}/revision/main`,
  ]);
  assert.deepEqual(result, { revision });
});

test("a check rejects unrelated token grants and cannot fall back to a static token", async () => {
  await assert.rejects(
    datasetPublisher({ ...fixture(() => json(exchange)), checkOnly: true }),
    /unrelated Dataset/,
  );
  await assert.rejects(
    datasetPublisher({ environment: { HF_TOKEN: token }, fetchImpl: assert.fail }),
    /GitHub OIDC/,
  );
});

test("an exchange rejects invalid token metadata and does not report response bodies", async () => {
  for (const body of [
    { ...exchange, expires_in: 86400 },
    { ...exchange, token_type: "refresh" },
    { ...exchange, access_token: `${token}\nextra_output=secret` },
  ]) {
    await assert.rejects(datasetPublisher(fixture(() => json(body))), /invalid short-lived token/);
  }
  await assert.rejects(datasetPublisher(fixture(() => json({ error: token }, 400))), {
    message: "Hugging Face Dataset token exchange failed (400)",
  });
});

test("a check fails on write denial or a changed Dataset revision", async () => {
  for (const { status, error, expected } of [
    { status: 401, error: "Unauthorized", expected: /commit authorization check failed \(401\)/ },
    { status: 404, error: `Invalid rev id: ${invalidParent}`, expected: /Dataset main changed/ },
  ]) {
    let heads = 0;
    await assert.rejects(
      datasetPublisher({
        ...fixture((target) => {
          if (target === "datasets/huggingface/documentation-images")
            return json({ error: "invalid_grant" }, 400);
          if (target === "datasets/alexshpunt/explicit-edit-benchmark") return json(exchange);
          if (target === `${dataset}/revision/main`)
            return json({ sha: heads++ === 0 ? revision : "b".repeat(40) });
          return json({ error }, status);
        }),
        checkOnly: true,
      }),
      expected,
    );
  }
});
