import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import type { SwitchEconomics } from "../core/economics.js";
import type { EngineSignals, EngineSuggestion } from "../core/engines/interface.js";
import { modelById } from "../core/policy.js";
import { priceUsage } from "../core/economics.js";
import type { CacheState, DecisionRecord, PolicyConfig, RoutingLevel, UsageSnapshot } from "../core/types.js";

export const PLUGIN_VERSION = "0.0.0";
export const PI_VERSION = "1.8.0" as const;

export interface SessionHeader {
  record_type: "session_header";
  ts: number;
  plugin_version: string;
  pi_version: typeof PI_VERSION;
  policy_version: string;
  engine_id: string;
  routing_enabled: boolean;
  session_reason: string;
}

export interface EngineInputTrace {
  routing_level: RoutingLevel;
  subtask_kind?: string;
  current_tier: number;
  current_effort: string;
  current_model_id: string;
  cache_state: CacheState;
  turn_index: number;
  signals: EngineSignals;
  touched_paths: string[];
  last_message_snippet: string;
}

export interface EngineOutputTrace {
  recommended_tier: number;
  recommended_effort: string;
  confidence: number;
  rationale: string;
}

export interface EstimateTrace {
  stay_next_usd: number;
  switch_next_usd: number;
  stay_horizon_usd: number;
  switch_horizon_usd: number;
}

export interface ActualUsageTrace {
  cacheRead: number;
  cacheWrite: number;
  uncached_input: number;
  output: number;
  actual_cost_usd: number;
  latency_ms: number;
  cache_hit_rate: number;
  unexpected_cache_miss: boolean;
}

/** One flat JSONL decision line, including the estimate and the measured usage. */
export interface DecisionTrace {
  record_type: "decision";
  ts: number;
  routing_level: RoutingLevel;
  turn_index: number | null;
  engine_id: string | null;
  engine_input: EngineInputTrace;
  engine_output: EngineOutputTrace | null;
  policy_rule_fired: string;
  floor_tier: number;
  from_model: string;
  to_model: string;
  from_effort: string;
  to_effort: string;
  switched: boolean;
  model_apply_failed: boolean;
  provider_error: boolean;
  context_loss: string[];
  cache_state: CacheState;
  cold_reason: string | null;
  estimates: EstimateTrace | null;
  actual_usage: ActualUsageTrace | null;
  observed_request_model: string | null;
  /** Tracker after this turn was recorded. A provider error leaves the previous anchor here. */
  state_model_id: string | null;
  state_total_tokens: number | null;
}

export interface TaskCostSplit {
  cached_usd: number;
  uncached_and_write_usd: number;
  output_usd: number;
  total_usd: number;
}

export type TaskOutcome = "completed" | "aborted" | "error" | "in_progress";

export interface TaskSummary {
  record_type: "task_summary";
  ts: number;
  model_mix: Record<string, number>;
  total_switches: number;
  total_cost: TaskCostSplit;
  cache_hit_rate: number;
  estimated_pinned_config_a_usd: number;
  pinned_model: string;
  task_outcome: TaskOutcome;
}

export interface DecisionTraceInput {
  ts: number;
  decision: DecisionRecord;
  suggestion: EngineSuggestion | null;
  economics: SwitchEconomics | null;
  fromModel: string;
  fromEffort: string;
  fromTier: number;
  toModel: string;
  toEffort: string;
  switched: boolean;
  modelApplyFailed: boolean;
  providerError?: boolean;
  cacheState: CacheState;
  coldReason: string | null;
  signals: EngineSignals;
  touchedPaths: string[];
  snippet: string;
  turnIndex: number | null;
  observedRequestModel: string | null;
  actual: ActualUsageTrace | null;
  stateModelId?: string | null;
  stateTotalTokens?: number | null;
  subtaskKind?: string;
}

export function buildDecisionTrace(input: DecisionTraceInput): DecisionTrace {
  const engineInput: EngineInputTrace = {
    routing_level: input.decision.routing_level,
    current_tier: input.fromTier,
    current_effort: input.fromEffort,
    current_model_id: input.fromModel,
    cache_state: input.cacheState,
    turn_index: input.turnIndex ?? 0,
    signals: input.signals,
    touched_paths: input.touchedPaths,
    last_message_snippet: input.snippet,
  };
  if (input.subtaskKind !== undefined) engineInput.subtask_kind = input.subtaskKind;

  const suggestion = input.suggestion;
  const engineOutput: EngineOutputTrace | null = suggestion
    ? {
        recommended_tier: suggestion.recommended_tier,
        recommended_effort: suggestion.recommended_effort,
        confidence: suggestion.confidence,
        rationale: suggestion.rationale,
      }
    : null;

  return {
    record_type: "decision",
    ts: input.ts,
    routing_level: input.decision.routing_level,
    turn_index: input.turnIndex,
    engine_id: input.decision.engine_id,
    engine_input: engineInput,
    engine_output: engineOutput,
    policy_rule_fired: input.decision.rule_id,
    floor_tier: input.decision.floor_tier,
    from_model: input.fromModel,
    to_model: input.toModel,
    from_effort: input.fromEffort,
    to_effort: input.toEffort,
    switched: input.switched,
    model_apply_failed: input.modelApplyFailed,
    provider_error: input.providerError === true,
    context_loss: input.economics?.context_loss ?? [],
    cache_state: input.cacheState,
    cold_reason: input.coldReason,
    estimates: input.economics
      ? {
          stay_next_usd: input.economics.stay_next_usd,
          switch_next_usd: input.economics.switch_next_usd,
          stay_horizon_usd: input.economics.stay_horizon_usd,
          switch_horizon_usd: input.economics.switch_horizon_usd,
        }
      : null,
    actual_usage: input.actual,
    observed_request_model: input.observedRequestModel,
    state_model_id: input.stateModelId ?? null,
    state_total_tokens: input.stateTotalTokens ?? null,
  };
}

export function actualUsageFrom(
  usage: UsageSnapshot,
  actualCostUsd: number,
  latencyMs: number,
  cacheHitRate: number,
  unexpectedCacheMiss: boolean,
): ActualUsageTrace {
  return {
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    uncached_input: usage.input,
    output: usage.output,
    actual_cost_usd: actualCostUsd,
    latency_ms: latencyMs,
    cache_hit_rate: cacheHitRate,
    unexpected_cache_miss: unexpectedCacheMiss,
  };
}

/** Replay measured tokens at the pinned model's catalog prices. This is not a second run. */
export function summarizeTask(
  decisions: readonly DecisionTrace[],
  policy: PolicyConfig,
  outcome: TaskOutcome,
  ts: number,
): TaskSummary {
  const pinned = modelById(policy, policy.defaults.pinned_model);
  const modelMix: Record<string, number> = {};
  let switches = 0;
  let cached = 0;
  let uncachedAndWrite = 0;
  let output = 0;
  let cacheRead = 0;
  let totalInput = 0;
  let configA = 0;

  for (const decision of decisions) {
    modelMix[decision.to_model] = (modelMix[decision.to_model] ?? 0) + 1;
    if (decision.switched) switches += 1;
    const usage = decision.actual_usage;
    if (!usage) continue;
    const model = modelById(policy, decision.to_model);
    const price = model.pricing;
    const million = 1_000_000;
    cached += (usage.cacheRead * price.cacheRead) / million;
    uncachedAndWrite += (usage.uncached_input * price.input + usage.cacheWrite * price.cacheWrite) / million;
    output += (usage.output * price.output) / million;
    cacheRead += usage.cacheRead;
    totalInput += usage.uncached_input + usage.cacheRead + usage.cacheWrite;
    configA += priceUsage(pinned, {
      input: usage.uncached_input,
      output: usage.output,
      cacheRead: usage.cacheRead,
      cacheWrite: usage.cacheWrite,
    });
  }

  return {
    record_type: "task_summary",
    ts,
    model_mix: modelMix,
    total_switches: switches,
    total_cost: {
      cached_usd: cached,
      uncached_and_write_usd: uncachedAndWrite,
      output_usd: output,
      total_usd: cached + uncachedAndWrite + output,
    },
    cache_hit_rate: totalInput === 0 ? 0 : cacheRead / totalInput,
    estimated_pinned_config_a_usd: configA,
    pinned_model: pinned.id,
    task_outcome: outcome,
  };
}

function safeTaskId(taskId: string): string {
  const cleaned = taskId.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+/, "");
  return cleaned.length > 0 ? cleaned.slice(0, 120) : "session";
}

/** Appends one JSON object per line. The directory is created on construction. */
export class TraceWriter {
  readonly filePath: string;

  constructor(dir: string, taskId: string) {
    this.filePath = path.join(dir, `${safeTaskId(taskId)}.jsonl`);
  }

  async write(record: SessionHeader | DecisionTrace | TaskSummary): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    await appendFile(this.filePath, `${JSON.stringify(record)}\n`, "utf8");
  }
}
