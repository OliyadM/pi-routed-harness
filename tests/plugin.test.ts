import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import plugin, { installPiRouter, PACKAGE_NAME } from "../src/index.js";
import { HeuristicFeatureEngine } from "../src/core/engines/heuristic.js";
import type { ChildRequest, ChildResult, ChildRunner } from "../src/subtask/delegate.js";
import type { InstallOptions } from "../src/plugin/session.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const policyPath = path.join(root, "policy.yaml");
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Note {
  message: string;
  type?: string;
}

interface Harness {
  pi: ExtensionAPI;
  ctx: {
    cwd: string;
    ui: { notify: (message: string, type?: string) => void };
    modelRegistry: { find: (provider: string, id: string) => { provider: string; id: string } };
  };
  order: string[];
  notes: Note[];
  usageRecords: Array<{ kind: string; usage: { input: number } }>;
  handlers: Map<string, (event: never, ctx: never) => unknown>;
  command: { handler: (args: string, ctx: Harness["ctx"]) => Promise<void> };
  tool: {
    name: string;
    execute: (
      toolCallId: string,
      params: Record<string, unknown>,
      signal: AbortSignal | undefined,
      onUpdate: undefined,
      ctx: Harness["ctx"],
    ) => Promise<{ content: Array<{ text: string }>; details: { floor_tier: number }; isError?: boolean }>;
  };
}

function createHarness(): Harness {
  const order: string[] = [];
  const notes: Note[] = [];
  const usageRecords: Array<{ kind: string; usage: { input: number } }> = [];
  const handlers = new Map<string, (event: never, ctx: never) => unknown>();
  let command: Harness["command"] | undefined;
  let tool: Harness["tool"] | undefined;
  const pi = {
    on(event: string, handler: (event: never, ctx: never) => unknown) {
      handlers.set(event, handler);
      return () => undefined;
    },
    registerCommand(_name: string, options: Harness["command"]) {
      command = options;
    },
    registerTool(definition: Harness["tool"]) {
      tool = definition;
    },
    async setModel(model: { provider: string; id: string }) {
      order.push(`setModel:${model.provider}/${model.id}`);
      return true;
    },
    setThinkingLevel(level: string) {
      order.push(`setThinkingLevel:${level}`);
    },
    appendUsage(record: { kind: string; usage: { input: number } }) {
      usageRecords.push(record);
    },
  };
  const ctx = {
    cwd: root,
    ui: {
      notify(message: string, type?: string) {
        notes.push({ message, ...(type !== undefined ? { type } : {}) });
      },
    },
    modelRegistry: {
      find(provider: string, id: string) {
        return { provider, id };
      },
    },
  };
  return {
    pi: pi as unknown as ExtensionAPI,
    ctx,
    order,
    notes,
    usageRecords,
    handlers,
    get command() {
      if (!command) throw new Error("route command was not registered");
      return command;
    },
    get tool() {
      if (!tool) throw new Error("delegate_subtask was not registered");
      return tool;
    },
  };
}

function tempTrace(): { dir: string; env: NodeJS.ProcessEnv } {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-router-"));
  dirs.push(dir);
  return {
    dir,
    env: {
      PI_ROUTER_POLICY: policyPath,
      PI_ROUTER_TRACE_DIR: dir,
      PI_ROUTER_TASK_ID: "task-1",
      PI_ROUTER_ENGINE: "heuristic",
    },
  };
}

function install(options: InstallOptions = {}): Harness {
  const harness = createHarness();
  installPiRouter(harness.pi, options);
  return harness;
}

async function emit(harness: Harness, name: string, event: unknown): Promise<unknown> {
  const handler = harness.handlers.get(name);
  if (!handler) throw new Error(`missing hook ${name}`);
  return handler(event as never, harness.ctx as never);
}

function readJsonl(file: string): Array<Record<string, unknown>> {
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function assertModelBeforeThinking(order: string[]): void {
  expect(order.some((entry) => entry.startsWith("setModel:"))).toBe(true);
  for (let index = 0; index < order.length; index += 1) {
    const entry = order[index];
    if (entry?.startsWith("setThinkingLevel")) {
      expect(order[index - 1]?.startsWith("setModel:")).toBe(true);
    }
  }
}

const assistantUsage = {
  input: 100,
  output: 20,
  cacheRead: 42_000,
  cacheWrite: 50,
  totalTokens: 42_170,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistantMessage(usage: typeof assistantUsage) {
  return {
    role: "assistant",
    stopReason: "stop",
    durationMs: 120,
    usage,
  };
}

describe("pi extension", () => {
  it("keeps the package name and default export", () => {
    expect(PACKAGE_NAME).toBe("pi-routed-harness");
    expect(typeof plugin).toBe("function");
  });

  it("registers hooks and keeps before_provider_request read-only", async () => {
    const harness = createHarness();
    plugin(harness.pi);
    expect(harness.handlers.has("session_start")).toBe(true);
    expect(harness.handlers.has("turn_start")).toBe(true);
    expect(harness.handlers.has("tool_call")).toBe(true);
    expect(harness.handlers.has("tool_result")).toBe(true);
    expect(harness.handlers.has("session_compact")).toBe(true);
    expect(harness.handlers.has("turn_end")).toBe(true);
    expect(harness.handlers.has("agent_settled")).toBe(true);
    expect(harness.tool.name).toBe("delegate_subtask");
    const payload = { model: "openai/gpt-5-mini", messages: [{ role: "user", content: "PARENT_CHAT_HISTORY" }] };
    const before = JSON.stringify(payload);
    const result = await emit(harness, "before_provider_request", { type: "before_provider_request", payload });
    expect(result).toBeUndefined();
    expect(result).not.toBeInstanceOf(Promise);
    expect(JSON.stringify(payload)).toBe(before);
  });

  it("traces a multi-turn session with floors, compaction, and call order", async () => {
    const { dir, env } = tempTrace();
    const harness = install({ env });
    await emit(harness, "session_start", { type: "session_start", reason: "startup" });
    await emit(harness, "turn_start", { type: "turn_start", turnIndex: 0, timestamp: 1 });

    const payload = { model: "openai/gpt-5-mini" };
    const before = JSON.stringify(payload);
    const observed = await emit(harness, "before_provider_request", { type: "before_provider_request", payload });
    expect(observed).toBeUndefined();
    expect(JSON.stringify(payload)).toBe(before);

    await emit(harness, "tool_call", {
      type: "tool_call",
      toolName: "edit",
      toolCallId: "edit-1",
      input: { path: "payments/charge.ts", edits: [] },
    });
    const errorResult = {
      type: "tool_result",
      toolName: "edit",
      toolCallId: "edit-1",
      isError: true,
      content: [],
      input: { path: "payments/charge.ts", edits: [] },
    };
    await emit(harness, "tool_result", errorResult);
    await emit(harness, "tool_result", errorResult);
    await emit(harness, "turn_end", {
      type: "turn_end",
      turnIndex: 0,
      message: assistantMessage(assistantUsage),
      toolResults: [],
    });
    await emit(harness, "session_compact", { type: "session_compact", fromExtension: false });
    await emit(harness, "turn_start", { type: "turn_start", turnIndex: 1, timestamp: 2 });
    await emit(harness, "turn_end", {
      type: "turn_end",
      turnIndex: 1,
      message: assistantMessage({ ...assistantUsage, cacheRead: 0, input: 200, totalTokens: 270 }),
      toolResults: [],
    });
    await emit(harness, "agent_settled", { type: "agent_settled", aborted: false });

    assertModelBeforeThinking(harness.order);
    expect(harness.order[0]).toBe("setModel:openai/gpt-5-mini");
    expect(harness.order[1]).toBe("setThinkingLevel:medium");
    expect(harness.order.some((entry) => entry === "setModel:anthropic/claude-sonnet-4-5")).toBe(true);

    const lines = readJsonl(path.join(dir, "task-1.jsonl"));
    expect(lines.map((line) => line.record_type)).toEqual(["session_header", "decision", "decision", "task_summary"]);
    const header = lines[0];
    expect(header).toMatchObject({
      plugin_version: "0.0.0",
      pi_version: "1.8.0",
      policy_version: "1.0.0",
      engine_id: "heuristic-v1",
      routing_enabled: true,
    });

    const first = lines[1] as {
      floor_tier: number;
      cold_reason: string;
      observed_request_model: string;
      estimates: { stay_next_usd: number; switch_next_usd: number; stay_horizon_usd: number; switch_horizon_usd: number };
      actual_usage: { cacheRead: number; uncached_input: number; actual_cost_usd: number; cache_hit_rate: number; unexpected_cache_miss: boolean };
    };
    const second = lines[2] as {
      floor_tier: number;
      cache_state: string;
      cold_reason: string;
      to_model: string;
      estimates: { stay_next_usd: number };
      actual_usage: { uncached_input: number };
    };
    expect(first.floor_tier).toBe(1);
    expect(first.cold_reason).toBe("turn_1");
    expect(first.observed_request_model).toBe("openai/gpt-5-mini");
    expect(first.estimates.stay_next_usd).toEqual(expect.any(Number));
    expect(first.estimates.switch_next_usd).toEqual(expect.any(Number));
    expect(first.estimates.stay_horizon_usd).toEqual(expect.any(Number));
    expect(first.estimates.switch_horizon_usd).toEqual(expect.any(Number));
    expect(first.actual_usage.cacheRead).toBe(42_000);
    expect(first.actual_usage.uncached_input).toBe(100);
    expect(first.actual_usage.actual_cost_usd).toEqual(expect.any(Number));
    expect(first.actual_usage.unexpected_cache_miss).toBe(false);

    expect(second.floor_tier).toBe(3);
    expect(second.cache_state).toBe("cold");
    expect(second.cold_reason).toBe("compaction");
    expect(second.to_model).toBe("anthropic/claude-sonnet-4-5");
    expect(second.estimates.stay_next_usd).toEqual(expect.any(Number));
    expect(second.actual_usage.uncached_input).toBe(200);

    const summary = lines[3] as {
      model_mix: Record<string, number>;
      total_switches: number;
      total_cost: { cached_usd: number; uncached_and_write_usd: number; output_usd: number; total_usd: number };
      cache_hit_rate: number;
      estimated_pinned_config_a_usd: number;
      task_outcome: string;
    };
    expect(summary.total_switches).toBe(1);
    expect(summary.model_mix["anthropic/claude-sonnet-4-5"]).toBeGreaterThan(0);
    expect(summary.total_cost.total_usd).toBeGreaterThan(0);
    expect(summary.cache_hit_rate).toBeGreaterThan(0);
    expect(summary.estimated_pinned_config_a_usd).toEqual(expect.any(Number));
    expect(summary.task_outcome).toBe("completed");
    expect(harness.notes.some((note) => note.message.startsWith("[route t1]"))).toBe(true);
    expect(harness.notes.some((note) => note.message.includes("(estimate)"))).toBe(true);
  });

  it("starts with the kill switch when PI_ROUTER_DISABLED=1", async () => {
    const { dir, env } = tempTrace();
    env.PI_ROUTER_DISABLED = "1";
    env.PI_ROUTER_TASK_ID = "disabled";
    const harness = install({ env });
    await emit(harness, "session_start", { type: "session_start", reason: "startup" });
    await emit(harness, "turn_start", { type: "turn_start", turnIndex: 0, timestamp: 1 });
    await emit(harness, "turn_end", {
      type: "turn_end",
      turnIndex: 0,
      message: assistantMessage(assistantUsage),
      toolResults: [],
    });
    assertModelBeforeThinking(harness.order);
    expect(harness.order[0]).toBe("setModel:anthropic/claude-sonnet-4-5");
    expect(harness.order[1]).toBe("setThinkingLevel:medium");
    const lines = readJsonl(path.join(dir, "disabled.jsonl"));
    expect(lines[0]).toMatchObject({ record_type: "session_header", routing_enabled: false });
    expect(lines[1]).toMatchObject({
      record_type: "decision",
      policy_rule_fired: "KILL_SWITCH_ACTIVE",
      to_model: "anthropic/claude-sonnet-4-5",
    });
  });

  it("handles /route controls", async () => {
    const { dir, env } = tempTrace();
    env.PI_ROUTER_TASK_ID = "commands";
    const harness = install({
      env,
      createEngine(kind) {
        if (kind === "hosted") {
          return {
            id: "hosted-v1",
            suggest: async () => ({
              recommended_tier: 1,
              recommended_effort: "low" as const,
              confidence: 0.95,
              rationale: "hosted_test",
            }),
          };
        }
        return new HeuristicFeatureEngine();
      },
    });
    await emit(harness, "session_start", { type: "session_start", reason: "startup" });
    await harness.command.handler("", harness.ctx);
    expect(harness.notes.at(-1)?.message).toBe("No routing decisions yet.");

    await emit(harness, "turn_start", { type: "turn_start", turnIndex: 0, timestamp: 1 });
    await emit(harness, "turn_end", {
      type: "turn_end",
      turnIndex: 0,
      message: assistantMessage(assistantUsage),
      toolResults: [],
    });
    await harness.command.handler("1", harness.ctx);
    expect(harness.notes.at(-1)?.message).toContain("openai/gpt-5-mini");
    expect(harness.notes.at(-1)?.message).toContain("Floor tier");

    const mark = harness.order.length;
    await harness.command.handler("off", harness.ctx);
    expect(harness.order[mark]).toBe("setModel:anthropic/claude-sonnet-4-5");
    expect(harness.order[mark + 1]).toBe("setThinkingLevel:medium");
    expect(harness.notes.some((note) => note.message === "KILL_SWITCH_ACTIVE")).toBe(true);

    await emit(harness, "turn_start", { type: "turn_start", turnIndex: 1, timestamp: 2 });
    await emit(harness, "turn_end", {
      type: "turn_end",
      turnIndex: 1,
      message: assistantMessage(assistantUsage),
      toolResults: [],
    });
    await harness.command.handler("on", harness.ctx);
    expect(harness.notes.at(-1)?.message).toBe("Routing enabled");
    await harness.command.handler("engine hosted", harness.ctx);
    expect(harness.notes.at(-1)?.message).toBe("Routing engine is now hosted-v1");

    await emit(harness, "turn_start", { type: "turn_start", turnIndex: 2, timestamp: 3 });
    await emit(harness, "turn_end", {
      type: "turn_end",
      turnIndex: 2,
      message: assistantMessage(assistantUsage),
      toolResults: [],
    });
    await harness.command.handler("receipt", harness.ctx);

    const lines = readJsonl(path.join(dir, "commands.jsonl"));
    const decisions = lines.filter((line) => line.record_type === "decision");
    expect(decisions[1]).toMatchObject({ policy_rule_fired: "KILL_SWITCH_ACTIVE" });
    expect(decisions[2]).toMatchObject({ engine_id: "hosted-v1" });
    expect(harness.notes.at(-1)?.message).toContain("(estimate)");
    assertModelBeforeThinking(harness.order);
  });

  it("delegates a sub-task with path floors and a subtask trace", async () => {
    const { dir, env } = tempTrace();
    env.PI_ROUTER_TASK_ID = "subtask";
    const calls: ChildRequest[] = [];
    const runner: ChildRunner = async (request) => {
      calls.push(request);
      const result: ChildResult = {
        summary: "x".repeat(8000),
        usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 30, totalTokens: 60 },
        model: "anthropic/claude-sonnet-4-5",
        exitCode: 0,
        stoppedForTurnCap: false,
      };
      return result;
    };
    const harness = install({ env, runChild: runner });
    harness.ctx.cwd = dir;
    await emit(harness, "session_start", { type: "session_start", reason: "startup" });

    const result = await harness.tool.execute(
      "call-1",
      {
        subtask_type: "search",
        goal: "Find the charge path",
        target_paths: ["payments/charge.ts"],
        known_facts: ["The handler lives in payments"],
        constraints: ["Do not change files"],
        max_turns: 2,
      },
      undefined,
      undefined,
      harness.ctx,
    );

    expect(calls).toHaveLength(1);
    const request = calls[0];
    expect(request?.maxTurns).toBe(2);
    expect(request?.args).toEqual([
      "--mode",
      "json",
      "-p",
      "--no-session",
      "-ne",
      "--model",
      "anthropic/claude-sonnet-4-5",
      "--thinking",
      "medium",
      "--tools",
      "read,grep,find,ls",
      expect.stringContaining("Find the charge path"),
    ]);
    const prompt = request?.args.at(-1) ?? "";
    expect(prompt).toContain("payments/charge.ts");
    expect(prompt).toContain("The handler lives in payments");
    expect(prompt).not.toContain("PARENT_CHAT_HISTORY");
    expect(result.content[0]?.text.length).toBeLessThanOrEqual(6000);
    expect(result.details.floor_tier).toBe(3);
    expect(harness.usageRecords).toEqual([expect.objectContaining({ kind: "subtask", usage: expect.objectContaining({ input: 10 }) })]);

    await harness.tool.execute(
      "call-2",
      {
        subtask_type: "edit",
        goal: "Rename a local helper",
        target_paths: ["src/note.ts"],
        known_facts: [],
        constraints: [],
      },
      undefined,
      undefined,
      harness.ctx,
    );
    expect(calls[1]?.args).toContain("read,grep,find,ls,edit,write");
    expect(calls[1]?.maxTurns).toBe(6);

    const lines = readJsonl(path.join(dir, "subtask.jsonl"));
    const subtasks = lines.filter((line) => line.routing_level === "subtask");
    expect(subtasks[0]).toMatchObject({
      record_type: "decision",
      routing_level: "subtask",
      floor_tier: 3,
      to_model: "anthropic/claude-sonnet-4-5",
      policy_rule_fired: "PATH_FLOOR_ENFORCED",
    });
    const actual = subtasks[0]?.actual_usage as { uncached_input: number; output: number };
    expect(actual.uncached_input).toBe(10);
    expect(actual.output).toBe(20);
  });
});
