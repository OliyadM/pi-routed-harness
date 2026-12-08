import {
  CacheStateTracker,
  estimateSwitchEconomics,
  explainCache,
  priceUsage,
  reconcileActualUsage,
  type SwitchEconomics,
  type UsageReconciliation,
} from "./economics.js";
import type { DecisionEngine, EngineInput, EngineSignals, EngineSuggestion, SubtaskKind } from "./engines/interface.js";
import { evaluatePolicy, mergeFloors, matchPathFloors, modelById, modelByTier, type PolicyEvaluationInput } from "./policy.js";
import type { CacheState, DecisionRecord, FloorMatch, PolicyConfig, RoutingLevel, ThinkingLevel, UsageSnapshot } from "./types.js";

export interface TurnRequest {
  touched_paths?: readonly string[];
  new_chars?: number;
  last_message_snippet?: string;
}

export interface SubtaskRequest extends TurnRequest {
  kind: SubtaskKind;
}

export interface ToolCallRecord {
  tool_name: string;
  path?: string;
}

export interface ToolResultRecord {
  tool_name: string;
  is_error: boolean;
  path?: string;
}

export interface TurnReceipt {
  turn_index: number;
  routing_level: RoutingLevel;
  decision: DecisionRecord;
  /** Model and effort before this turn's `decide` moved the tracker. */
  previous_model_id: string;
  previous_effort: ThinkingLevel;
  previous_turns_since_switch: number;
  provider_error: boolean;
  /** Stay-vs-chosen-model estimate. The cooldown gate uses its own pre-policy estimate. */
  economics: SwitchEconomics | null;
  /** Raw engine advice for this decision, when the engine ran. */
  suggestion: EngineSuggestion | null;
  usage: UsageReconciliation | null;
  cache_state: CacheState;
  signals: EngineSignals;
  estimated_usd: number;
  predicted_warm: boolean;
}

export interface RouteCoordinatorOptions {
  policy: PolicyConfig;
  engine: DecisionEngine;
  now?: () => number;
}

const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);
const EDIT_TOOLS = new Set(["edit", "write"]);

/**
 * Pure session coordinator. It calls one injected engine, then lets policy bind
 * the model. No Pi hooks live here.
 */
export class RouteCoordinator {
  readonly policy: PolicyConfig;
  engine: DecisionEngine;
  readonly tracker: CacheStateTracker;
  private readonly nowFn: () => number;
  private routingEnabled = true;
  private tier: number;
  private effort: ThinkingLevel;
  private taskSpendUsd = 0;
  private turnIndex = 0;
  /** Turns since the last model-id change. Infinity until the first change. */
  private turnsSinceSwitch = Number.POSITIVE_INFINITY;
  private consecutiveToolFailures = 0;
  private repeatedSameFileEdits = 0;
  private stalledTurns = 0;
  private consecutiveCleanTurns = 0;
  private lastEditPath: string | null = null;
  private started = false;
  private intervalHadFailure = false;
  private intervalHadSuccess = false;
  private intervalHadTool = false;
  private intervalReadOnly = true;
  private readOnlyStreak = false;
  private pendingCall: ToolCallRecord | null = null;
  private stickyFloor: FloorMatch | null = null;
  private receipts: TurnReceipt[] = [];

  constructor(options: RouteCoordinatorOptions) {
    this.policy = options.policy;
    this.engine = options.engine;
    this.nowFn = options.now ?? (() => Date.now());
    const start = modelByTier(options.policy, options.policy.defaults.starting_tier);
    this.tier = start.tier;
    this.effort = start.default_effort;
    this.tracker = new CacheStateTracker(start.id, start.default_effort);
  }

  setRoutingEnabled(enabled: boolean): void {
    this.routingEnabled = enabled;
  }

  get routing_enabled(): boolean {
    return this.routingEnabled;
  }

  /** Turns since the last model-id change. Infinity until the first change. */
  get turns_since_switch(): number {
    return this.turnsSinceSwitch;
  }

  setEngine(engine: DecisionEngine): void {
    this.engine = engine;
  }

  /**
   * Put the coordinator back on the model Pi actually kept when `setModel` fails.
   * `decide` has already moved the selection; a missing API key must not leave them apart.
   */
  restoreSelection(modelId: string, effort: ThinkingLevel, turnsSinceSwitch: number): void {
    const model = modelById(this.policy, modelId);
    this.tier = model.tier;
    this.effort = effort;
    this.tracker.current_model_id = modelId;
    this.tracker.current_effort = effort;
    this.turnsSinceSwitch = turnsSinceSwitch;
  }

  get task_spend_usd(): number {
    return this.taskSpendUsd;
  }

  async decideTurn(request: TurnRequest = {}): Promise<DecisionRecord> {
    return this.decide("call", request, undefined);
  }

  async decideSubtask(request: SubtaskRequest): Promise<DecisionRecord> {
    return this.decide("subtask", request, request.kind);
  }

  recordCompaction(): void {
    this.tracker.recordCompaction();
  }

  recordToolCall(call: ToolCallRecord): void {
    this.pendingCall = call;
  }

  recordToolResult(result: ToolResultRecord): void {
    const path = result.path ?? this.pendingCall?.path;
    const toolName = result.tool_name || this.pendingCall?.tool_name || "tool";
    this.pendingCall = null;
    this.noteTool(toolName, result.is_error, path);
  }

  recordActualUsage(usage: UsageSnapshot, nowMs?: number, providerError = false): UsageReconciliation {
    const receipt = this.openReceipt("call");
    if (!receipt) {
      throw new Error("recordActualUsage requires a prior decideTurn or decideSubtask");
    }
    if (providerError || usage.totalTokens === 0) {
      return this.recordProviderFailure(receipt, usage);
    }
    const model = modelById(this.policy, receipt.decision.model_id);
    const reconciliation = reconcileActualUsage(
      this.tracker,
      model,
      usage,
      receipt.estimated_usd,
      receipt.predicted_warm,
      nowMs ?? this.nowFn(),
    );
    this.tracker.current_effort = receipt.decision.effort;
    receipt.usage = reconciliation;
    this.taskSpendUsd += reconciliation.actual_usd;
    return reconciliation;
  }

  /**
   * Bill a child process against the open sub-task receipt.
   * The child has its own prefix, so this does not rewrite the parent cache tracker.
   */
  recordSubtaskUsage(usage: UsageSnapshot): UsageReconciliation {
    const receipt = this.openReceipt("subtask");
    if (!receipt) {
      throw new Error("recordSubtaskUsage requires a prior decideSubtask");
    }
    const model = modelById(this.policy, receipt.decision.model_id);
    const actual_usd = priceUsage(model, usage);
    const total_input = usage.input + usage.cacheRead + usage.cacheWrite;
    const reconciliation: UsageReconciliation = {
      actual_usd,
      estimate_delta_usd: actual_usd - receipt.estimated_usd,
      cache_hit_rate: total_input === 0 ? 0 : usage.cacheRead / total_input,
      unexpected_cache_miss: false,
      compaction_reset: false,
      total_input,
    };
    receipt.usage = reconciliation;
    this.taskSpendUsd += actual_usd;
    return reconciliation;
  }

  /**
   * A 404/429 (or any zero-token assistant turn) must not become the new prefix
   * anchor or the model the next turn thinks it is running.
   */
  private recordProviderFailure(receipt: TurnReceipt, usage: UsageSnapshot): UsageReconciliation {
    const attempted = modelById(this.policy, receipt.decision.model_id);
    const actual_usd = priceUsage(attempted, usage);
    this.restoreSelection(receipt.previous_model_id, receipt.previous_effort, receipt.previous_turns_since_switch);
    receipt.decision = { ...receipt.decision, provider_error: true };
    receipt.provider_error = true;
    const total_input = usage.input + usage.cacheRead + usage.cacheWrite;
    const reconciliation: UsageReconciliation = {
      actual_usd,
      estimate_delta_usd: actual_usd - receipt.estimated_usd,
      cache_hit_rate: 0,
      unexpected_cache_miss: false,
      compaction_reset: false,
      total_input,
    };
    receipt.usage = reconciliation;
    this.taskSpendUsd += actual_usd;
    return reconciliation;
  }

  private openReceipt(level: RoutingLevel): TurnReceipt | undefined {
    return [...this.receipts].reverse().find((item) => item.usage === null && item.routing_level === level);
  }

  getReceipt(turnIndex?: number): TurnReceipt | undefined {
    if (turnIndex === undefined) return this.receipts[this.receipts.length - 1];
    return this.receipts.find((receipt) => receipt.turn_index === turnIndex);
  }

  receiptsSnapshot(): readonly TurnReceipt[] {
    return this.receipts;
  }

  private async decide(level: RoutingLevel, request: TurnRequest, kind: SubtaskKind | undefined): Promise<DecisionRecord> {
    if (level === "call") this.rollSignals();
    const now = this.nowFn();
    const paths = [...(request.touched_paths ?? [])];
    this.latchSticky(paths);
    const before = this.tracker.snapshot();
    const cache = explainCache(before, modelByTier(this.policy, this.tier), this.effort, now);
    const signals = this.signalSnapshot();
    let suggestion: EngineSuggestion | null = null;
    let engineId: string | null = null;
    if (this.routingEnabled) {
      const engineInput: EngineInput = {
        routing_level: level,
        current_tier: this.tier,
        current_effort: this.effort,
        current_model_id: this.tracker.current_model_id,
        cache_state: cache.cache_state,
        turn_index: level === "call" ? this.turnIndex : this.turnIndex,
        last_message_snippet: request.last_message_snippet ?? "",
        signals,
        touched_paths: paths,
      };
      if (kind !== undefined) engineInput.subtask_kind = kind;
      suggestion = await this.engine.suggest(engineInput);
      engineId = this.engine.id;
    }

    const targetTier = suggestion?.recommended_tier ?? this.tier;
    const targetEffort = suggestion?.recommended_effort ?? this.effort;
    const boundedTier = clampTier(this.policy, targetTier);
    const economics = estimateSwitchEconomics(
      before,
      modelByTier(this.policy, this.tier),
      modelByTier(this.policy, boundedTier),
      targetEffort,
      request.new_chars ?? 0,
      this.policy.switching.amortization_horizon_turns,
      now,
    );

    const evaluation: PolicyEvaluationInput = {
      routing_level: level,
      routing_enabled: this.routingEnabled,
      touched_paths: paths,
      sticky_floor: this.stickyFloor,
      task_spend_usd: this.taskSpendUsd,
      current_tier: this.tier,
      current_effort: this.effort,
      current_model_id: this.tracker.current_model_id,
      turns_since_switch: this.turnsSinceSwitch,
      cache_state: cache.cache_state,
      signals,
      suggestion,
      engine_id: engineId,
      economics,
    };
    const decision = evaluatePolicy(this.policy, evaluation);
    const previousModel = before.current_model_id;
    const previousEffort = before.current_effort;
    const previousTurns = this.turnsSinceSwitch;
    const chosenModel = modelById(this.policy, decision.model_id);
    const chosenEconomics = estimateSwitchEconomics(
      before,
      modelByTier(this.policy, this.tier),
      chosenModel,
      decision.effort,
      request.new_chars ?? 0,
      this.policy.switching.amortization_horizon_turns,
      now,
    );
    const chosenCache = explainCache(before, chosenModel, decision.effort, now);
    this.tier = decision.tier;
    this.effort = decision.effort;
    this.tracker.current_model_id = decision.model_id;
    this.tracker.current_effort = decision.effort;
    if (decision.model_id !== previousModel) this.turnsSinceSwitch = 0;
    else if (Number.isFinite(this.turnsSinceSwitch)) this.turnsSinceSwitch += 1;

    const sameSelection = decision.model_id === previousModel && decision.effort === previousEffort;
    this.receipts.push({
      turn_index: this.turnIndex,
      routing_level: level,
      decision,
      previous_model_id: previousModel,
      previous_effort: previousEffort,
      previous_turns_since_switch: previousTurns,
      provider_error: false,
      economics: chosenEconomics,
      suggestion,
      usage: null,
      cache_state: cache.cache_state,
      signals,
      estimated_usd: sameSelection ? chosenEconomics.stay_next_usd : chosenEconomics.switch_next_usd,
      predicted_warm: chosenCache.cache_state === "warm",
    });
    return decision;
  }

  private rollSignals(): void {
    this.turnIndex += 1;
    if (!this.started) {
      this.started = true;
      this.readOnlyStreak = false;
      this.resetInterval();
      return;
    }
    this.readOnlyStreak = this.intervalHadTool && this.intervalReadOnly && !this.intervalHadFailure;
    if (this.intervalHadFailure || this.consecutiveToolFailures > 0) this.consecutiveCleanTurns = 0;
    else this.consecutiveCleanTurns += 1;
    if (this.intervalHadTool && !this.intervalHadSuccess) this.stalledTurns += 1;
    else if (this.intervalHadSuccess) this.stalledTurns = 0;
    this.resetInterval();
  }

  private resetInterval(): void {
    this.intervalHadFailure = false;
    this.intervalHadSuccess = false;
    this.intervalHadTool = false;
    this.intervalReadOnly = true;
  }

  private noteTool(toolName: string, isError: boolean, path: string | undefined): void {
    this.intervalHadTool = true;
    if (!READ_ONLY_TOOLS.has(toolName)) this.intervalReadOnly = false;
    if (isError) {
      this.intervalHadFailure = true;
      this.consecutiveToolFailures += 1;
      return;
    }
    this.intervalHadSuccess = true;
    this.consecutiveToolFailures = 0;
    if (EDIT_TOOLS.has(toolName) && path !== undefined) {
      if (path === this.lastEditPath) this.repeatedSameFileEdits += 1;
      else {
        this.lastEditPath = path;
        this.repeatedSameFileEdits = 1;
      }
    }
  }

  private signalSnapshot(): EngineSignals {
    return {
      consecutive_tool_failures: this.consecutiveToolFailures,
      repeated_same_file_edits: this.repeatedSameFileEdits,
      stalled_turns_no_progress: this.stalledTurns,
      consecutive_clean_turns: this.consecutiveCleanTurns,
      read_only_streak: this.readOnlyStreak,
    };
  }

  private latchSticky(paths: readonly string[]): void {
    const matched = matchPathFloors(paths, this.policy);
    const stickyHits = matched.matched.filter((hit) => hit.sticky_for_session);
    if (stickyHits.length === 0) return;
    const stickyOnly: FloorMatch = {
      floor_tier: matched.floor_tier,
      floor_effort: matched.floor_effort,
      sticky_for_session: true,
      matched: stickyHits,
    };
    this.stickyFloor = mergeFloors(this.policy, [this.stickyFloor, stickyOnly]);
  }
}

function clampTier(policy: PolicyConfig, tier: number): number {
  const tiers = policy.models.map((model) => model.tier);
  const min = Math.min(...tiers);
  const max = Math.max(...tiers);
  if (!Number.isFinite(tier)) return min;
  return Math.min(max, Math.max(min, Math.round(tier)));
}
