import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  CLAUDE_CODE_HARNESS,
  adapterCommand,
  adapterNormalizer,
  claudeCodeAdapter,
  isAdapterParticipant,
  resolveAdapterParticipant,
} from "../../src/suites/explicit-edit-multi-agent/execution/adapter-participant.mjs";
import { participantIdentity } from "../../src/suites/explicit-edit-multi-agent/execution/chunk-model-drivers.mjs";
import { finalizedUsage } from "../../src/suites/explicit-edit-multi-agent/execution/pi-baseline.mjs";
import { totalUsage } from "../../src/suites/explicit-edit-multi-agent/checksum-run.mjs";

const run = (kind, records, code = 0) => {
  const { normalize, finish } = adapterNormalizer(kind);
  return [...records.flatMap(normalize), ...finish({ code })];
};
const types = (events) => events.map((event) => event.type);

test("Codex output becomes Pi-shaped tool calls, usage without cached input, and an end", () => {
  const events = run("codex-cli-default", [
    { type: "thread.started", thread_id: "t1" },
    { type: "item.started", item: { id: "i1", type: "command_execution", command: "ls" } },
    {
      type: "item.completed",
      item: { id: "i1", type: "command_execution", aggregated_output: "a\n", exit_code: 0 },
    },
    { type: "item.completed", item: { id: "i2", type: "file_change", status: "failed" } },
    { type: "error", message: "Reconnecting... 1/5" },
    { type: "item.completed", item: { id: "i3", type: "agent_message", text: "Done." } },
    {
      type: "turn.completed",
      usage: { input_tokens: 100, cached_input_tokens: 60, output_tokens: 7 },
    },
  ]);
  assert.deepEqual(types(events), [
    "session",
    "tool_execution_start",
    "tool_execution_end",
    "tool_execution_start",
    "tool_execution_end",
    "codex_error",
    "assistant_text",
    "message_end",
    "agent_end",
  ]);
  assert.deepEqual(
    events.filter((e) => e.type === "tool_execution_end").map((e) => e.isError),
    [false, true],
  );
  assert.deepEqual(finalizedUsage(events), {
    input: 40,
    output: 7,
    cacheRead: 60,
    cacheWrite: 0,
    totalTokens: 107,
    cost: null,
  });
  const failed = run("codex-cli-default", [{ type: "turn.failed", error: { message: "limit" } }]);
  assert.equal(failed.at(-1).message.stopReason, "error");
  assert.ok(!types(failed).includes("agent_end"));
});

test("Copilot output ends with its result and reports no token usage it does not have", () => {
  const events = run("github-copilot-cli-default", [
    { type: "tool.execution_start", data: { toolCallId: "c1", toolName: "bash", arguments: {} } },
    {
      type: "tool.execution_complete",
      data: { toolCallId: "c1", success: false, result: { content: "exit 1" } },
    },
    { type: "assistant.message", data: { content: "bye" } },
    { type: "result", sessionId: "s1", exitCode: 0 },
  ]);
  assert.deepEqual(types(events), [
    "tool_execution_start",
    "tool_execution_end",
    "assistant_text",
    "session",
    "agent_end",
  ]);
  assert.equal(events[1].toolName, "bash");
  assert.equal(events[1].isError, true);
  assert.equal(finalizedUsage(events), null);
});

test("OpenCode steps carry usage, and a finished process ends the run", () => {
  const step = (reason, input, read) => ({
    type: "step_finish",
    sessionID: "s1",
    part: { reason, tokens: { input, output: 3, reasoning: 2, cache: { read, write: 0 } } },
  });
  const events = run("opencode-default", [
    { type: "step_start", sessionID: "s1", part: {} },
    {
      type: "tool_use",
      sessionID: "s1",
      part: { callID: "k1", tool: "patch", state: { status: "error", error: "no match" } },
    },
    step("tool-calls", 50, 0),
    { type: "text", sessionID: "s1", part: { text: "bye" } },
    step("stop", 10, 40),
  ]);
  assert.deepEqual(types(events), [
    "session",
    "tool_execution_start",
    "tool_execution_end",
    "message_end",
    "assistant_text",
    "message_end",
    "agent_end",
  ]);
  assert.equal(events[2].isError, true);
  assert.deepEqual(finalizedUsage(events), {
    input: 60,
    output: 10,
    cacheRead: 40,
    cacheWrite: 0,
    totalTokens: 110,
    cost: null,
  });
  assert.ok(!types(run("opencode-default", [step("stop", 1, 0)], 1)).includes("agent_end"));
});

test("Claude Code tool blocks pair by id, and its result carries the delivery's usage", () => {
  const events = run(CLAUDE_CODE_HARNESS, [
    { type: "system", subtype: "init", session_id: "s1" },
    {
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "u1", name: "Edit", input: { a: 1 } }] },
    },
    {
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "u1", content: "updated" }] },
    },
    {
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "u2", name: "Bash", input: {} }] },
    },
    { type: "assistant", message: { content: [{ type: "text", text: "Done." }] } },
    {
      type: "result",
      is_error: false,
      usage: {
        input_tokens: 20,
        output_tokens: 4,
        cache_read_input_tokens: 80,
        cache_creation_input_tokens: 0,
      },
    },
  ]);
  assert.deepEqual(types(events), [
    "session",
    "tool_execution_start",
    "tool_execution_end",
    "tool_execution_start",
    "assistant_text",
    "message_end",
    "agent_end",
    "tool_execution_end",
  ]);
  assert.equal(events[2].toolName, "Edit");
  assert.equal(events.at(-1).isError, true, "an unanswered call ends as an error");
  assert.equal(finalizedUsage(events).totalTokens, 104);
  const failed = run(CLAUDE_CODE_HARNESS, [{ type: "result", is_error: true, result: "limit" }]);
  assert.equal(failed[0].message.errorMessage, "limit");
  assert.ok(!types(failed).includes("agent_end"));
});

test("a later delivery resumes the CLI's own session", () => {
  const prompt = "Rename oldName.";
  const codex = {
    kind: "codex-cli-default",
    command: "/runtime/codex.js",
    args: ["exec", "--json", "-m", "m", "{prompt}"],
  };
  assert.deepEqual(adapterCommand(codex, prompt), [
    "/runtime/codex.js",
    "exec",
    "--json",
    "-m",
    "m",
    prompt,
  ]);
  assert.deepEqual(adapterCommand(codex, prompt, { continuation: true }).slice(1, 4), [
    "exec",
    "resume",
    "--last",
  ]);
  const copilot = { kind: "github-copilot-cli-default", command: "/c", args: ["-p", "{prompt}"] };
  assert.deepEqual(adapterCommand(copilot, prompt, { continuation: true }), [
    "/c",
    "--continue",
    "-p",
    prompt,
  ]);
  const claude = claudeCodeAdapter(
    { model: "bridge/model-example", thinking: "low" },
    { ANTHROPIC_BASE_URL: "http://127.0.0.1:1" },
  );
  const first = adapterCommand(claude, prompt);
  assert.deepEqual(first.slice(1, 5), ["--model", "model-example", "--effort", "low"]);
  assert.equal(first.at(-1), prompt);
  assert.ok(first.includes("--strict-mcp-config"));
  assert.equal(adapterCommand(claude, prompt, { continuation: true })[1], "--continue");
  assert.equal(claude.env.DISABLE_AUTOUPDATER, "1");
});

test("a run's usage is unknown wherever one agent's count is", () => {
  const known = { input: 1, output: 2, cacheRead: 3, cost: 0 };
  assert.deepEqual(totalUsage([known, known]), { input: 2, output: 4, cacheRead: 6, cost: 0 });
  assert.deepEqual(totalUsage([known, { ...known, cost: null }, null]), {
    input: null,
    output: null,
    cacheRead: null,
    cost: null,
  });
  assert.equal(totalUsage([known, { ...known, cost: null }]).cost, null);
  assert.equal(totalUsage([known, { ...known, cost: null }]).input, 2);
});

async function preparedAdapter(t, adapter) {
  const root = await mkdtemp(path.join(os.tmpdir(), "renderer-adapter-participant-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = path.join(root, "runtime");
  await mkdir(path.join(runtime, "bin"), { recursive: true });
  const file = path.join(root, "prepared.json");
  await writeFile(
    file,
    JSON.stringify({
      harnesses: {
        "codex-cli-default": {
          kind: "codex-cli-default",
          command: path.join(runtime, "bin/codex.js"),
          version: "codex-cli 0.1.0",
          agentVersion: "codex-cli 0.1.0",
          model: "model-example",
          thinking: "low",
          readOnly: [runtime],
          args: ["exec", "--json", "{prompt}"],
          env: { CODEX_HOME: "/state/codex", TOOL: path.join(runtime, "bin/tool") },
          seedFiles: {},
          ...adapter,
        },
      },
    }),
  );
  return { file, runtime };
}

test("a prepared adapter runs from /runtime with its paths rewritten", async (t) => {
  const { file } = await preparedAdapter(t, {});
  assert.equal(isAdapterParticipant({ adapter: file }), true);
  assert.equal(isAdapterParticipant({ harness: CLAUDE_CODE_HARNESS }), true);
  assert.equal(isAdapterParticipant({ harness: "baseline-agent" }), false);
  const resolved = await resolveAdapterParticipant({ adapter: file });
  assert.equal(resolved.adapter.command, "/runtime/bin/codex.js");
  assert.equal(resolved.adapter.env.TOOL, "/runtime/bin/tool");
  assert.equal(resolved.version, "codex-cli 0.1.0");
  assert.deepEqual(await participantIdentity({ adapter: file }), {
    harness: "codex-cli-default",
    model: "model-example",
    thinking: "low",
    harnessVersion: "codex-cli 0.1.0",
    transport: null,
  });
  await assert.rejects(resolveAdapterParticipant({ adapter: file, model: "x" }), {
    code: "ERR_ASSERTION",
  });
  await assert.rejects(resolveAdapterParticipant({ adapter: file, profile: "other" }), {
    code: "ERR_ASSERTION",
  });
});

test("a prepared adapter of another kind or outside its runtime is refused", async (t) => {
  const other = await preparedAdapter(t, { kind: "dsh-standard" });
  await assert.rejects(resolveAdapterParticipant({ adapter: other.file }), /Unsupported/);
  const outside = await preparedAdapter(t, { command: "/usr/bin/codex" });
  await assert.rejects(resolveAdapterParticipant({ adapter: outside.file }), /outside/);
});
