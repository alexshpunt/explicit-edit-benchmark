# Official run releases

An official run has two separate identities:

- `configurationHash` identifies the measured agent, harness, model, reasoning, tools, extensions, rules, runtime flags, and named environment inputs. It does not contain a contributor, GitHub run, timestamp, display label, or credential.
- `executionId` identifies one producer invocation. It covers the caller repository, GitHub run ID, producer attempt, invocation name, and the sorted configuration hashes.

Retrying delivery or verification keeps the original execution identity. Re-running the producer creates a new identity. The accepted content digest is stored separately; two different bundles claiming one execution ID are a conflict.

## Release order

The three revisions are deliberately different:

1. Commit the runner and identity code. This is the immutable runner revision.
2. Commit the reusable workflow with that runner revision pinned in `actions/checkout`.
3. Commit a policy under `policies/official-runs/` that allows the workflow commit and maps it to the runner commit.

A caller pins step 2 by full commit SHA. Acceptance uses step 3 from its own trusted checkout. Candidate files cannot add a signer, runner, task, verifier, schema, or policy.

To revoke future acceptance, change an approved workflow entry from `active` to `revoked` in a reviewed policy commit. This does not rewrite accepted observations. Removing historical observations from generated comparisons is a separate exclusion decision.

## Multi-Agent release evidence

`policies/official-runs/multi-agent-v1.json` is a reviewed reference-proof record,
not a contributor observation. It records the tested source commit, exact fixture
and suite identities, the canonical 71 tasks, graph and 15-agent schedule, and
hashes of the completed model-free proof. It contains no raw source, prompts,
credentials or machine paths.

The release command checks the current fixture and suite against that record
before adding Multi-Agent to the trusted policy. A changed fixture or suite needs
a new reviewed full reference proof; a release never approves new hashes merely
because a submitted result is self-consistent. Original task identities, schemas
and time limits stay unchanged.

The same command upgrades each caller's run and recovery workflows. The run
workflow forwards a suite selector to the reusable producer. Empty concurrency
uses the suite default: 10 for Explicit Edit and exactly 15 for Multi-Agent.
Recovery forwards the original result's signer SHA, defaulting to the new release;
select the original signer when resending an older result. The trusted policy
still decides which signers are allowed.

Both layouts in every caller are checked before the first policy commit. All final
producer, submit and policy pins come from committed revisions.

Release branches and PRs do not activate the route. Activation happens only when
the approved policy and caller releases merge. Preparing these changes requires
no model calls or Dataset writes.

## Claims and lifecycle

`verified` means that the exact archive was attested by an active workflow in the release policy and its manifest matches the policy and normalized bytes. It does not prove the provider's internal model implementation.

Task failures are measurements, not infrastructure failures. A selected subset is a valid `partial-measurement`. Failure before any task observation is an `infrastructure-failure`. Low score never changes admission.

Ordinary reviewed Dataset contributions remain `unverified`. Both paths may contain partial runs and remain visible and filterable in the same Dataset.

## Hugging Face publication authority

Canonical publication uses [Hugging Face Trusted Publishers](https://huggingface.co/docs/hub/trusted-publishers), not a stored write token. In the Dataset settings, grant `repo.content.write` to a separate GitHub Actions publisher for each workflow:

- `auto-accept-official.yml` for scheduled acceptance and rebuilds;
- `accept-huggingface-observation.yml` for manual community acceptance;
- `correct-huggingface-usage.yml` for owner-dispatched corrections.

Match the canonical repository `alexshpunt/explicit-edit-benchmark`, its repository ID, and the ref `refs/heads/main`. Match each workflow's path under `.github/workflows/` in `workflow_ref`, pinned to `@refs/heads/main` (the existing auto-accept publisher also matches the workflow path by prefix and requires the exact main ref separately).

Each writer requests a GitHub identity with audience `https://huggingface.co` after checkout and dependency installation. It exchanges that identity for a one-hour token scoped to `datasets/alexshpunt/explicit-edit-benchmark`, masks it, and passes it only to the steps that need Dataset access. Contributors, including callers of `official-submit.yml`, still use their own Hub credentials to open candidate PRs; they do not get the Dataset publisher's token.

To check the scheduled acceptance publisher, dispatch `auto-accept-official.yml` from `main` with `oidc_check_only=true`. The same identity must be denied an exchange for an unrelated Dataset. The canonical token must pass authorization at the Dataset commit endpoint: the check sends no file operations and uses an invalid parent, expects the parent rejection, and confirms that Dataset `main` did not move. The check neither accepts candidates nor deploys the Explorer. It does not exercise the separate publisher entries for manual acceptance and corrections.

The Hub rejects discussion actions, including closing a candidate PR, with a Trusted Publisher token: that token only carries `repo.content.read` or `repo.content.write`. Candidate PRs are therefore closed with a separate fine-grained token stored as the Actions secret `HF_DISCUSSION_TOKEN`. It holds only the repository permission to interact with discussions and pull requests on the canonical Dataset, and it is passed only to the acceptance steps of `auto-accept-official.yml` and `accept-huggingface-observation.yml`.

Publication success is independent of receipt delivery or candidate closure: the Dataset commit is never repeated to send a receipt. A failed close is reported as `candidateClosed: false` with the Hugging Face error, and the job then fails so the problem is visible. The next scheduled poll retries every accepted candidate that is still open. Correction receipts (`correct-huggingface-usage.yml`) do not receive the secret; reconcile those discussions with a maintainer.

## Delivery recovery

Inference, signing, and delivery are separate lifecycle stages. The attestation job uploads the original result archive, its digest, and its attestation as a retained GitHub Artifact before any Hugging Face request starts. A delivery failure therefore changes only delivery state; it never invalidates or repeats the measurement.

Hugging Face delivery may retry a bounded number of HTTP 429 and 5xx responses with backoff. After that it records `delivery-failed` and leaves the original artifact available. A submit-only `workflow_dispatch` identifies the original GitHub run, downloads that exact artifact, verifies its digest and attestation again, and resends the same bytes. It cannot accept replacement normalized files and has no model credential.

Repeated delivery keeps the original `executionId` and archive digest. The receiver treats the same pair as a no-op and different bytes for one execution as a conflict. Artifact retention defines the recovery window before acceptance. After acceptance, Hugging Face stores the archive, attestation, and receipt so recovery no longer depends on GitHub retention.
