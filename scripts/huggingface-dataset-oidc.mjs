import { appendFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const hub = "https://huggingface.co";
const resource = "datasets/alexshpunt/explicit-edit-benchmark";
const unrelatedResource = "datasets/huggingface/documentation-images";
const dataset = `${hub}/api/${resource}`;
const invalidParent = "0".repeat(40);

/** Exchange GitHub's job identity for the canonical Dataset token, or verify its scope. */
export async function datasetPublisher({
  environment = process.env,
  fetchImpl = fetch,
  checkOnly = false,
} = {}) {
  const requestUrl = environment.ACTIONS_ID_TOKEN_REQUEST_URL;
  const requestToken = environment.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!requestUrl || !requestToken) throw Error("GitHub OIDC request credentials are required");
  const identityUrl = new URL(requestUrl);
  if (identityUrl.protocol !== "https:") throw Error("GitHub OIDC request must use HTTPS");
  identityUrl.searchParams.set("audience", hub);

  const request = (url, options) =>
    fetchImpl(url, { ...options, redirect: "error", signal: AbortSignal.timeout(30_000) });
  const identity = await request(identityUrl, {
    headers: { Authorization: `Bearer ${requestToken}` },
  });
  if (!identity.ok) throw Error(`GitHub OIDC request failed (${identity.status})`);
  const subjectToken = (await responseJson(identity, "GitHub OIDC request"))?.value;
  if (typeof subjectToken !== "string" || !subjectToken)
    throw Error("GitHub OIDC response did not contain an identity token");

  const exchange = (target) =>
    request(`${hub}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
        subject_token_type: "urn:ietf:params:oauth:token-type:id_token",
        subject_token: subjectToken,
        resource: target,
      }),
    });
  if (checkOnly) {
    const denied = await exchange(unrelatedResource);
    if (
      denied.status !== 400 ||
      (await responseJson(denied, "Dataset scope check"))?.error !== "invalid_grant"
    )
      throw Error(`Expected invalid_grant for the unrelated Dataset (${denied.status})`);
  }
  const issued = await exchange(resource);
  if (!issued.ok) throw Error(`Hugging Face Dataset token exchange failed (${issued.status})`);
  const body = await responseJson(issued, "Hugging Face Dataset token exchange");
  const token = body?.access_token;
  if (
    typeof token !== "string" ||
    !/^[A-Za-z0-9._~+/-]+=*$/.test(token) ||
    body.token_type !== "bearer" ||
    body.expires_in !== 3600
  )
    throw Error("Hugging Face returned an invalid short-lived token");
  if (!checkOnly) return { token };

  const head = async () => {
    const response = await request(`${dataset}/revision/main`, { cache: "no-store" });
    if (!response.ok) throw Error(`Dataset revision check failed (${response.status})`);
    const sha = (await responseJson(response, "Dataset revision check"))?.sha;
    if (typeof sha !== "string" || !/^[a-f0-9]{40}$/.test(sha))
      throw Error("Dataset revision check returned an invalid commit SHA");
    return sha;
  };
  const revision = await head();
  // The write endpoint checks authorization before resolving the parent. There
  // are no file operations and the null Git object ID cannot be a valid parent.
  const commit = await request(`${dataset}/commit/main`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/x-ndjson" },
    body:
      JSON.stringify({
        key: "header",
        value: { summary: "Check Dataset write authorization", parentCommit: invalidParent },
      }) + "\n",
  });
  if (
    commit.status !== 404 ||
    (await responseJson(commit, "Dataset commit authorization check"))?.error !==
      `Invalid rev id: ${invalidParent}`
  )
    throw Error(`Dataset commit authorization check failed (${commit.status})`);
  if ((await head()) !== revision)
    throw Error("Dataset main changed during the authorization check");
  return { revision };
}

async function responseJson(response, operation) {
  try {
    return await response.json();
  } catch {
    // Do not surface the raw response of any credential endpoint in logs.
    throw Error(`${operation} returned invalid JSON`);
  }
}

async function main() {
  const checkOnly = process.env.OIDC_CHECK_ONLY === "true";
  const { token, revision } = await datasetPublisher({ checkOnly });
  if (checkOnly) {
    console.log(
      `Unrelated Dataset denied; canonical commit endpoint authorized; main unchanged at ${revision}.`,
    );
    return;
  }
  console.log(`::add-mask::${token}`);
  await appendFile(process.env.GITHUB_OUTPUT, `token=${token}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
  await main();
