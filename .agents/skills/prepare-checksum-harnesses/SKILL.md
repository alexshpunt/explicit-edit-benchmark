---
name: prepare-checksum-harnesses
description: Rebuild the set of harness participants for Multi-Agent checksum runs on one subscription model. Use when the credential snapshots have expired, after a new login, on a new machine, or when a harness version changes.
compatibility: Linux, Node.js 24+, systemd user services or another way to keep two local bridges running, and this repository's installed dependencies.
---

# Rebuild the checksum harness set

A checksum run takes one participant config per harness (`--config PRIVATE_JSON`). This skill
rebuilds every config so that all harnesses reach the same subscription model under the same
conditions. Everything it writes is private: keep it in ignored or private folders, never in the
repository. Machine-specific paths, units and ports belong in a private operator skill; the values
here are examples.

Placeholders: `$RUNTIMES` holds the installed CLIs, `$PRIVATE` the private files, `$PI_HOME` the Pi
home with a logged-in `auth.json`, and `MODEL` the model id, such as `gpt-6.1-terra`.

## When to rebuild

- The snapshots expire with the Pi session they were taken from. A run fails with authentication
  errors in the middle; rebuild before a long run if fewer than a few hours remain.
- After a new login or refresh in Pi: only the credentials and the prepared adapters change.
- On a new machine or after a harness version change: do every step.

## 1. Install the runtimes

Install each CLI at an exact version into its own folder, so a run records what it used:

| Harness                  | Install                                                                      |
| ------------------------ | ---------------------------------------------------------------------------- |
| Codex                    | `npm install --prefix $RUNTIMES/codex-VERSION @openai/codex@VERSION`         |
| Copilot                  | `npm install --prefix $RUNTIMES/copilot-VERSION @github/copilot@VERSION`     |
| Oh My Pi                 | `@oh-my-pi/pi-coding-agent@VERSION` with `@oven/bun-linux-x64` beside it     |
| Dirac                    | `npm install --prefix $RUNTIMES/dirac-VERSION dirac-cli@VERSION`             |
| Claude Code              | `@anthropic-ai/claude-code@VERSION` (its native binary comes with it)        |
| Pi with hashline-pro     | `@earendil-works/pi-coding-agent` with `pi-hashline-edit-pro@VERSION`        |
| OpenCode 2               | the release binary from GitHub, as `$RUNTIMES/opencode-VERSION/bin/opencode` |
| Pi Bash and Pi Agent IDE | the Pi runtimes described in `docs/module-extraction.md`                     |

Copilot and Claude Code also need the OAuth bridge `vekil` (a release binary) and
`scripts/wire-bridge.mjs` from this repository.

## 2. Export the credentials

Every snapshot comes from the one Pi login, so no harness needs a login of its own:

```sh
node scripts/export-subscription-credentials.mjs --pi-home "$PI_HOME" \
  --directory "$PRIVATE/subscription" --omp "$RUNTIMES/omp-VERSION/node_modules/.bin/omp" \
  --opencode --dirac
```

It writes `codex/auth.json` (a Codex home, also used by `vekil`), `omp/agent.db`,
`opencode/auth.json` and `dirac/secrets.json`, each 0600 with an access token and no refresh token.
`--omp` runs the Oh My Pi binary to import the credential, so Bun must be installed beside it. Pi
harnesses use `$PI_HOME/auth.json` itself.

## 3. Start the bridges

Copilot and Claude Code cannot use the subscription directly. Two chains reach it through
`vekil`, which holds the Codex home from step 2:

- Copilot: Copilot → `wire-bridge.mjs --system-instructions` → `vekil` with the `openai-codex`
  provider.
- Claude Code: Claude Code (Anthropic API) → a second `vekil` → `wire-bridge.mjs
--system-instructions --drop-event response.metadata` → the first `vekil`.

Example: the first `vekil` on port 18337 with `CODEX_HOME=$PRIVATE/subscription/codex` and this
providers file:

```yaml
providers:
  - id: openai-codex
    type: openai-codex
    default: true
    include_models: [MODEL]
```

The Copilot wire bridge on 18339 and the Claude Code wire bridge on 18341, both with
`--upstream http://127.0.0.1:18337`. The second `vekil` on 18338 with:

```yaml
providers:
  - id: wire-bridge
    type: openai-compatible
    default: true
    base_url: http://127.0.0.1:18341/v1
    auth_type: none
    models:
      - public_id: MODEL
        deployment: MODEL
        endpoints: [/responses]
```

Run them as services that outlive your shell, and restart them after step 2: `vekil` reads the
Codex home when it starts.

## 4. Write the participant configs

Codex, Copilot and OpenCode run through a prepared adapter. Prepare each with
`scripts/prepare-benchmark.mjs` and point the participant config at the result,
`{ "adapter": "PREPARED_JSON" }`:

```sh
node scripts/prepare-benchmark.mjs --harness codex-cli-default \
  --command "$RUNTIMES/codex-VERSION/node_modules/.bin/codex" --runtime "$RUNTIMES/codex-VERSION" \
  --model MODEL --thinking low --auth-file "$PRIVATE/subscription/codex/auth.json" \
  --output "$PRIVATE/configs/codex.prepared.json"
node scripts/prepare-benchmark.mjs --harness github-copilot-cli-default \
  --command "$RUNTIMES/copilot-VERSION/node_modules/.bin/copilot" --runtime "$RUNTIMES/copilot-VERSION" \
  --model MODEL --thinking low --provider-file "$PRIVATE/configs/copilot-provider.json" \
  --env-file "$PRIVATE/configs/bridge-env.json" --output "$PRIVATE/configs/copilot.prepared.json"
node scripts/prepare-benchmark.mjs --harness opencode-default \
  --command "$RUNTIMES/opencode-VERSION/bin/opencode" --runtime "$RUNTIMES/opencode-VERSION" \
  --model openai/MODEL --thinking low --auth-file "$PRIVATE/subscription/opencode/auth.json" \
  --output "$PRIVATE/configs/opencode.prepared.json"
```

The Copilot provider file names the bridge and the key variable:

```json
{
  "id": "codex-oauth",
  "displayName": "OpenAI subscription through a local wire bridge",
  "apiKeyEnv": "BRIDGE_API_KEY",
  "endpoints": { "responses": "http://127.0.0.1:18339/v1" },
  "copilotWireApi": "responses",
  "copilotModelId": "MODEL",
  "copilotReasoningEffort": true
}
```

`bridge-env.json` sets `BRIDGE_API_KEY` to any non-empty value of several characters. The bridge
ignores it, but Copilot masks the key's value wherever it appears in its output, so a value such as
`x` corrupts every word that contains that letter.

The other harnesses take a direct config with `harness`, `runtime`, `model` (`openai-codex/MODEL`),
`thinking` and one credential field:

| Harness              | `harness`                       | Credential                                    |
| -------------------- | ------------------------------- | --------------------------------------------- |
| Claude Code          | `claude-code-default`           | `envFile`, see below                          |
| Oh My Pi             | `oh-my-pi-default`              | `authFile`: `subscription/omp/agent.db`       |
| Dirac                | `dirac-default`                 | `authFile`: `subscription/dirac/secrets.json` |
| Pi with hashline-pro | `pi-hashline-edit-pro`          | `authFile`: `$PI_HOME/auth.json`              |
| Pi Bash              | `baseline-agent`                | `authFile`: `$PI_HOME/auth.json`              |
| Pi Agent IDE         | `pi-agent-ide-codemode-no-bash` | `authFile`: `$PI_HOME/auth.json`              |

The Claude Code env file sets `ANTHROPIC_BASE_URL` to the second `vekil`, such as
`http://127.0.0.1:18338`, and `ANTHROPIC_API_KEY` to any non-empty value. Keep every file in
`$PRIVATE/configs` at mode 0600.

## 5. Check every harness

Run a small isolated run and a small shared run for each config, in new output folders; both
spend model calls, so they need the user's approval as any run does:

```sh
node scripts/multi-agent/checksum.mjs isolated-run 7 NEW_RUN --config CONFIG \
  --clusters B --per-variant 1 --allow-model-calls
node scripts/multi-agent/checksum.mjs shared-run 7 NEW_RUN --config CONFIG \
  --clusters B --per-variant 3 --agents 2 --allow-model-calls
```

A harness is ready when every task passes, `summary.json` has a non-null `usage`, and no task ends
as `provider-failure`. A shared run gives every task a new agent by default
(`identity.schedule` is `fresh-agent-per-task`, `pool.sessions` equals the task count). Add
`--agent-lifecycle persistent` only to test session continuation. If a CLI fails, read the failed
task's error text in the run folder before you change a config: an expired snapshot, a stopped
bridge and a changed CLI flag look alike from the summary.
