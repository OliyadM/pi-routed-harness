import path from "node:path";
import type { Usage } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  BeforeAgentStartEvent,
  SessionStartEvent,
  ToolCallEvent,
  ToolResultEvent,
  TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import {
  isEditToolResult,
  isFindToolResult,
  isGrepToolResult,
  isLsToolResult,
  isReadToolResult,
  isToolCallEventType,
  isWriteToolResult,
} from "@earendil-works/pi-coding-agent";
import type { UsageReconciliation } from "../core/economics.js";
import type { DecisionEngine } from "../core/engines/interface.js";
import { HeuristicFeatureEngine } from "../core/engines/heuristic.js";
import { HostedRouterEngine } from "../core/engines/hosted.js";
import { loadPolicy, modelById } from "../core/policy.js";
import { RouteCoordinator, type TurnReceipt } from "../core/router.js";
import type { DecisionRecord, PolicyConfig, ThinkingLevel, UsageSnapshot } from "../core/types.js";
import {
  createPiChildRunner,
  type ChildRunner,
  type ResolvedSubtask,
  type SubtaskDecision,
  type SubtaskHost,
} from "../subtask/delegate.js";
import {
  actualUsageFrom,
  buildDecisionTrace,
  PI_VERSION,
  PLUGIN_VERSION,
  summarizeTask,
  TraceWriter,
  type DecisionTrace,
  type SessionHeader,
  type TaskOutcome,
} from "../trace/writer.js";
import { formatReceipt, formatRouteHistory, formatTurnStatus } from "../ux/formatter.js";

export type EngineKind = "heuristic" | "hosted";

export interface InstallOptions {
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  runChild?: ChildRunner;
  createEngine?: (kind: EngineKind, env: NodeJS.ProcessEnv) => DecisionEngine;
}

interface OpenTurn {
  startedAt: number;
  fromModel: string;
  fromEffort: ThinkingLevel;
  fromTier: number;
  shownModel: string;
  shownEffort: ThinkingLevel;
  switched: boolean;
  applyFailed: boolean;
  decision: DecisionRecord;
  receipt: TurnReceipt;
  paths: string[];
  turnsSinceSwitch: number;
  observedRequestModel: string | null;
}

function envOf(options: InstallOptions): NodeJS.ProcessEnv {
  return options.env ?? process.env;
}

function envString(env: NodeJS.ProcessEnv, key: string, fallback: string): string {
  const value = env[key];
  return value === undefined || value.length === 0 ? fallback : value;
}

function defaultCreateEngine(kind: EngineKind, env: NodeJS.ProcessEnv): DecisionEngine {
  if (kind === "hosted") {
    return new HostedRouterEngine({
      endpoint: envString(env, "PI_ROUTER_HOSTED_URL", "http://127.0.0.1:9/route"),
      mode: env.PI_ROUTER_HOSTED_MODE === "fast-llm" ? "fast-llm" : "jev",
      timeoutMs: 1500,
    });
  }
  return new HeuristicFeatureEngine();
}

function splitModelId(modelId: string): { provider: string; id: string } | null {
  const slash = modelId.indexOf("/");
  if (slash <= 0 || slash === modelId.length - 1) return null;
  return { provider: modelId.slice(0, slash), id: modelId.slice(slash + 1) };
}

function textLength(content: unknown): number {
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  let total = 0;
  for (const part of content) {
    if (typeof part === "string") {
      total += part.length;
      continue;
    }
    if (part && typeof part === "object" && "text" in part && typeof part.text === "string") total += part.text.length;
  }
  return total;
}

function readPath(input: object): string | undefined {
  if (!("path" in input)) return undefined;
  const value = (input as { path?: unknown }).path;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

const COMMAND_PATH = /(?:^|[\s"'`=])((?:[A-Za-z0-9_.@+-]+\/)+[A-Za-z0-9_.@+-]+)/g;

function pathsInCommand(command: string): string[] {
  const found: string[] = [];
  for (const match of command.matchAll(COMMAND_PATH)) {
    const token = match[1];
    if (token && !found.includes(token)) found.push(token);
  }
  return found;
}

export function extractToolPaths(event: ToolCallEvent): string[] {
  if (isToolCallEventType("read", event) || isToolCallEventType("write", event) || isToolCallEventType("edit", event)) {
    return event.input.path ? [event.input.path] : [];
  }
  if (isToolCallEventType("grep", event) || isToolCallEventType("find", event) || isToolCallEventType("ls", event)) {
    return event.input.path ? [event.input.path] : [];
  }
  if (isToolCallEventType("bash", event) || isToolCallEventType("powershell", event)) {
    return pathsInCommand(event.input.command);
  }
  if (isToolCallEventType<"delegate_subtask", { target_paths?: unknown }>("delegate_subtask", event)) {
    const targetPaths = event.input.target_paths;
    if (Array.isArray(targetPaths)) {
      return targetPaths.filter((item): item is string => typeof item === "string" && item.length > 0);
    }
  }
  const pathValue = readPath(event.input);
  return pathValue ? [pathValue] : [];
}

function asPath(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function resultPath(event: ToolResultEvent): string | undefined {
  if (isReadToolResult(event)) return asPath(event.input.path);
  if (isWriteToolResult(event)) return asPath(event.input.path);
  if (isEditToolResult(event)) return asPath(event.input.path);
  if (isGrepToolResult(event)) return asPath(event.input.path);
  if (isFindToolResult(event)) return asPath(event.input.path);
  if (isLsToolResult(event)) return asPath(event.input.path);
  return readPath(event.input);
}

/** Reads a model string off the outgoing provider payload. Does not modify it. */
export function readObservedRequestModel(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const record = payload as Record<string, unknown>;
  if (typeof record.model === "string") return record.model;
  if (typeof record.model === "object" && record.model !== null) {
    const model = record.model as Record<string, unknown>;
    if (typeof model.provider === "string" && typeof model.id === "string") return `${model.provider}/${model.id}`;
    if (typeof model.id === "string") return model.id;
  }
  return null;
}

/**
 * Session state for one Pi process. Hook registration lives in `src/index.ts`.
 * `setModel` is always awaited before `setThinkingLevel`, because Pi resets
 * thinking to the model default inside `setModel`.
 */
export class RouterRuntime implements SubtaskHost {
  readonly childRunner: ChildRunner;
  private readonly env: NodeJS.ProcessEnv;
  private readonly nowFn: () => number;
  private readonly createEngine: (kind: EngineKind, env: NodeJS.ProcessEnv) => DecisionEngine;
  private coordinator: RouteCoordinator | null = null;
  private policy: PolicyConfig | null = null;
  private writer: TraceWriter | null = null;
  private readonly decisions: DecisionTrace[] = [];
  private pendingPaths: string[] = [];
  private open: OpenTurn | null = null;
  private sawProviderError = false;
  private sessionCwd = process.cwd();
  /** Character length of the prompt from `before_agent_start`, until turn 1 consumes it. */
  private pendingPromptChars: number | null = null;

  constructor(
    private readonly pi: ExtensionAPI,
    options: InstallOptions = {},
  ) {
    this.env = envOf(options);
    this.nowFn = options.now ?? (() => Date.now());
    this.createEngine = options.createEngine ?? defaultCreateEngine;
    this.childRunner = options.runChild ?? createPiChildRunner();
  }

  get cwd(): string {
    return this.sessionCwd;
  }

  now(): number {
    return this.nowFn();
  }

  onBeforeAgentStart(event: BeforeAgentStartEvent): void {
    this.pendingPromptChars =
      event.messageType === "user" ? event.prompt.length : textLength(event.message.content);
  }

  async onSessionStart(event: SessionStartEvent, ctx: ExtensionContext): Promise<void> {
    this.sessionCwd = ctx.cwd;
    try {
      const policyPath = path.resolve(ctx.cwd, envString(this.env, "PI_ROUTER_POLICY", "./policy.yaml"));
      const policy = loadPolicy(policyPath);
      const requested = envString(this.env, "PI_ROUTER_ENGINE", "heuristic");
      const kind: EngineKind = requested === "hosted" ? "hosted" : "heuristic";
      if (requested !== "heuristic" && requested !== "hosted") {
        ctx.ui.notify(`PI_ROUTER_ENGINE=${requested} is not heuristic or hosted; using heuristic`, "warning");
      }
      const coordinator = new RouteCoordinator({
        policy,
        engine: this.createEngine(kind, this.env),
        now: () => this.nowFn(),
      });
      if (this.env.PI_ROUTER_DISABLED === "1") coordinator.setRoutingEnabled(false);
      const traceDir = path.resolve(ctx.cwd, envString(this.env, "PI_ROUTER_TRACE_DIR", "./traces"));
      const taskId = envString(this.env, "PI_ROUTER_TASK_ID", `session-${this.nowFn()}`);
      const writer = new TraceWriter(traceDir, taskId);
      const header: SessionHeader = {
        record_type: "session_header",
        ts: this.nowFn(),
        plugin_version: PLUGIN_VERSION,
        pi_version: PI_VERSION,
        policy_version: policy.version,
        engine_id: coordinator.engine.id,
        routing_enabled: coordinator.routing_enabled,
        session_reason: event.reason,
      };
      await writer.write(header);
      this.policy = policy;
      this.coordinator = coordinator;
      this.writer = writer;
      this.decisions.length = 0;
      this.pendingPaths = [];
      this.open = null;
      this.sawProviderError = false;
    } catch (error) {
      this.coordinator = null;
      this.policy = null;
      this.writer = null;
      const message = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(`Router failed to start: ${message}`, "error");
      console.error(`pi-router: failed to start: ${message}`);
    }
  }

  onToolCall(event: ToolCallEvent): void {
    const coordinator = this.coordinator;
    if (!coordinator) return;
    const paths = extractToolPaths(event);
    this.remember(paths);
    const pathValue = paths[0];
    coordinator.recordToolCall({
      tool_name: event.toolName,
      ...(pathValue !== undefined ? { path: pathValue } : {}),
    });
  }

  onToolResult(event: ToolResultEvent): void {
    const coordinator = this.coordinator;
    if (!coordinator) return;
    const filePath = resultPath(event);
    if (filePath) this.remember([filePath]);
    coordinator.recordToolResult({
      tool_name: event.toolName,
      is_error: event.isError,
      ...(filePath !== undefined ? { path: filePath } : {}),
    });
  }

  onCompact(): void {
    this.coordinator?.recordCompaction();
  }

  /**
   * Read-only. Records the model string Pi is about to send and returns nothing,
   * so the provider payload, tools, and history stay untouched.
   */
  onBeforeProviderRequest(payload: unknown): void {
    const observed = readObservedRequestModel(payload);
    if (!this.open || observed === null || this.open.observedRequestModel !== null) return;
    this.open.observedRequestModel = observed;
  }

  async onTurnStart(_event: { turnIndex: number }, ctx: ExtensionContext): Promise<void> {
    const coordinator = this.coordinator;
    if (!coordinator || !this.policy) {
      ctx.ui.notify("Router is not active for this session", "warning");
      return;
    }
    const paths = this.pendingPaths.splice(0);
    const newChars = coordinator.tracker.last_reported_total_tokens === 0 ? this.consumePromptChars(ctx) : 0;
    const fromModel = coordinator.tracker.current_model_id;
    const fromEffort = coordinator.tracker.current_effort;
    const fromTier = modelById(this.policy, fromModel).tier;
    const turnsSinceSwitch = coordinator.turns_since_switch;
    const decision = await coordinator.decideTurn({
      touched_paths: paths,
      last_message_snippet: "",
      new_chars: newChars,
    });
    const receipt = coordinator.getReceipt();
    if (!receipt) return;
    const applied = await this.applyModel(ctx, decision.model_id, decision.effort);
    if (!applied) coordinator.restoreSelection(fromModel, fromEffort, turnsSinceSwitch);
    const shownModel = applied ? decision.model_id : fromModel;
    const shownEffort = applied ? decision.effort : fromEffort;
    this.open = {
      startedAt: this.nowFn(),
      fromModel,
      fromEffort,
      fromTier,
      shownModel,
      shownEffort,
      switched: applied && decision.model_id !== fromModel,
      applyFailed: !applied,
      decision,
      receipt,
      paths,
      turnsSinceSwitch,
      observedRequestModel: null,
    };
    const economics = receipt.economics;
    ctx.ui.notify(
      formatTurnStatus({
        turnIndex: receipt.turn_index,
        switched: applied && decision.model_id !== fromModel,
        modelId: shownModel,
        effort: shownEffort,
        rule: decision.rule_id,
        cacheState: economics?.stay_cache_state ?? receipt.cache_state,
        cachedTokens: economics?.p_cached ?? 0,
        stayNextUsd: economics?.stay_next_usd ?? 0,
        switchNextUsd: economics?.switch_next_usd ?? 0,
      }),
      "info",
    );
  }

  async onTurnEnd(event: TurnEndEvent): Promise<void> {
    const open = this.open;
    const coordinator = this.coordinator;
    if (!open || !coordinator || !this.policy || !this.writer) return;
    const message = event.message;
    const providerError =
      message.role === "assistant" && (message.stopReason === "error" || message.usage.totalTokens === 0);
    if (providerError) this.sawProviderError = true;

    let actual = null;
    if (message.role === "assistant") {
      const snapshot: UsageSnapshot = {
        input: message.usage.input,
        output: message.usage.output,
        cacheRead: message.usage.cacheRead,
        cacheWrite: message.usage.cacheWrite,
        totalTokens: message.usage.totalTokens,
      };
      if (open.applyFailed) {
        const stayed = modelById(this.policy, open.fromModel);
        open.receipt.decision = {
          ...open.receipt.decision,
          model_id: stayed.id,
          provider: stayed.provider,
          tier: stayed.tier,
          effort: open.fromEffort,
        };
      }
      const reconciliation = coordinator.recordActualUsage(snapshot, this.nowFn(), providerError);
      const latency =
        typeof message.durationMs === "number" ? message.durationMs : Math.max(0, this.nowFn() - open.startedAt);
      actual = actualUsageFrom(
        snapshot,
        reconciliation.actual_usd,
        latency,
        reconciliation.cache_hit_rate,
        reconciliation.unexpected_cache_miss,
      );
    } else {
      open.receipt.usage = {
        actual_usd: 0,
        estimate_delta_usd: -open.receipt.estimated_usd,
        cache_hit_rate: 0,
        unexpected_cache_miss: false,
        compaction_reset: false,
        total_input: 0,
      };
    }

    const trace = buildDecisionTrace({
      ts: this.nowFn(),
      decision: open.decision,
      suggestion: open.receipt.suggestion,
      economics: open.receipt.economics,
      fromModel: open.fromModel,
      fromEffort: open.fromEffort,
      fromTier: open.fromTier,
      toModel: open.shownModel,
      toEffort: open.shownEffort,
      switched: open.switched,
      modelApplyFailed: open.applyFailed,
      providerError,
      cacheState: open.receipt.cache_state,
      coldReason: open.receipt.economics?.stay_cold_reason ?? null,
      signals: open.receipt.signals,
      touchedPaths: open.paths,
      snippet: "",
      turnIndex: open.receipt.turn_index,
      observedRequestModel: open.observedRequestModel,
      actual,
      stateModelId: coordinator.tracker.current_model_id,
      stateTotalTokens: coordinator.tracker.last_reported_total_tokens,
    });
    await this.writeDecision(trace);
    this.open = null;
  }

  async onAgentSettled(event: { aborted: boolean }, ctx: ExtensionContext): Promise<void> {
    if (!this.policy || !this.writer) return;
    const outcome: TaskOutcome = event.aborted ? "aborted" : this.sawProviderError ? "error" : "completed";
    const summary = summarizeTask(this.decisions, this.policy, outcome, this.nowFn());
    ctx.ui.notify(formatReceipt(summary), "info");
    await this.writer.write(summary);
  }

  async onRouteCommand(args: string, ctx: ExtensionCommandContext): Promise<void> {
    const coordinator = this.coordinator;
    const policy = this.policy;
    if (!coordinator || !policy) {
      ctx.ui.notify("Router is not active for this session", "warning");
      return;
    }
    const parts = args.trim().split(/\s+/).filter((part) => part.length > 0);
    const head = parts[0];
    if (head === undefined || /^\d+$/.test(head)) {
      const count = head === undefined ? 5 : Number(head);
      ctx.ui.notify(formatRouteHistory(this.decisions, count), "info");
      return;
    }
    if (head === "off") {
      coordinator.setRoutingEnabled(false);
      const pinned = modelById(policy, policy.defaults.pinned_model);
      await this.applyModel(ctx, pinned.id, pinned.default_effort);
      ctx.ui.notify("KILL_SWITCH_ACTIVE", "warning");
      return;
    }
    if (head === "on") {
      coordinator.setRoutingEnabled(true);
      ctx.ui.notify("Routing enabled", "info");
      return;
    }
    if (head === "engine") {
      const kind = parts[1];
      if (kind !== "heuristic" && kind !== "hosted") {
        ctx.ui.notify("Usage: /route engine <heuristic|hosted>", "warning");
        return;
      }
      const engine = this.createEngine(kind, this.env);
      coordinator.setEngine(engine);
      ctx.ui.notify(`Routing engine is now ${engine.id}`, "info");
      return;
    }
    if (head === "receipt") {
      ctx.ui.notify(formatReceipt(summarizeTask(this.decisions, policy, "in_progress", this.nowFn())), "info");
      return;
    }
    ctx.ui.notify("Usage: /route [N] | /route off | /route on | /route engine <heuristic|hosted> | /route receipt", "warning");
  }

  async decide(spec: ResolvedSubtask): Promise<SubtaskDecision> {
    const coordinator = this.coordinator;
    const policy = this.policy;
    if (!coordinator || !policy) throw new Error("Router session has not started");
    const fromModel = coordinator.tracker.current_model_id;
    const fromEffort = coordinator.tracker.current_effort;
    const fromTier = modelById(policy, fromModel).tier;
    const decision = await coordinator.decideSubtask({
      kind: spec.subtask_type,
      touched_paths: spec.target_paths,
      last_message_snippet: spec.goal,
    });
    const receipt = coordinator.getReceipt();
    if (!receipt || receipt.routing_level !== "subtask") throw new Error("Sub-task decision was not recorded");
    return {
      decision,
      receipt,
      suggestion: receipt.suggestion,
      fromModel,
      fromEffort,
      fromTier,
    };
  }

  recordUsage(usage: UsageSnapshot): UsageReconciliation {
    if (!this.coordinator) throw new Error("Router session has not started");
    return this.coordinator.recordSubtaskUsage(usage);
  }

  async writeDecision(trace: DecisionTrace): Promise<void> {
    this.decisions.push(trace);
    await this.writer?.write(trace);
  }

  appendUsage(usage: UsageSnapshot, provider: string, modelId: string): void {
    const policy = this.policy;
    if (!policy) return;
    const model = modelById(policy, modelId);
    const piUsage = toPiUsage(usage, model);
    const slash = modelId.indexOf("/");
    this.pi.appendUsage({
      kind: "subtask",
      provider,
      model: slash === -1 ? modelId : modelId.slice(slash + 1),
      usage: piUsage,
      note: "delegate_subtask",
    });
  }

  /**
   * `setModel` resets thinking to the model default. The routed effort is
   * applied only after `setModel` resolves true.
   */
  private async applyModel(ctx: ExtensionContext, modelId: string, effort: ThinkingLevel): Promise<boolean> {
    const parsed = splitModelId(modelId);
    if (!parsed) {
      ctx.ui.notify(`Router could not parse model id ${modelId}; staying on the current model`, "warning");
      return false;
    }
    const model = ctx.modelRegistry.find(parsed.provider, parsed.id);
    if (!model) {
      ctx.ui.notify(`Router model ${modelId} is not in the Pi registry; staying on the current model`, "warning");
      return false;
    }
    let ok = false;
    try {
      ok = await this.pi.setModel(model);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(`Router setModel failed (${message}); staying on the current model`, "warning");
      return false;
    }
    if (!ok) {
      ctx.ui.notify(`Router could not switch to ${modelId} (missing auth); staying on the current model`, "warning");
      return false;
    }
    this.pi.setThinkingLevel(effort);
    return true;
  }

  private consumePromptChars(ctx: ExtensionContext): number {
    if (this.pendingPromptChars !== null) {
      const chars = this.pendingPromptChars;
      this.pendingPromptChars = null;
      return chars;
    }
    const sessionManager = ctx.sessionManager;
    if (!sessionManager || typeof sessionManager.getBranch !== "function") return 0;
    const branch = sessionManager.getBranch();
    for (let index = branch.length - 1; index >= 0; index -= 1) {
      const entry = branch[index];
      if (entry?.type === "message" && entry.message.role === "user") return textLength(entry.message.content);
    }
    return 0;
  }

  private remember(paths: readonly string[]): void {
    for (const filePath of paths) {
      if (!this.pendingPaths.includes(filePath)) this.pendingPaths.push(filePath);
    }
  }
}

function toPiUsage(usage: UsageSnapshot, model: ReturnType<typeof modelById>): Usage {
  const million = 1_000_000;
  const cost = {
    input: (usage.input * model.pricing.input) / million,
    output: (usage.output * model.pricing.output) / million,
    cacheRead: (usage.cacheRead * model.pricing.cacheRead) / million,
    cacheWrite: (usage.cacheWrite * model.pricing.cacheWrite) / million,
    total: 0,
  };
  cost.total = cost.input + cost.output + cost.cacheRead + cost.cacheWrite;
  return {
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    totalTokens: usage.totalTokens,
    cost,
  };
}
