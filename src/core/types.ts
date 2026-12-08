/** Thinking levels, matching Pi 1.8.0 (`@earendil-works/pi-agent-core`). */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export type RoutingLevel = "call" | "subtask";

export type CacheState = "warm" | "cold";

/** Why a prefix cannot be billed as a cache read. */
export type ColdReason = "turn_1" | "ttl_expired" | "compaction" | "effort_change" | "model_change";

/**
 * Provider usage counts. Field names match Pi 1.8.0 `Usage`
 * (`input`, `output`, `cacheRead`, `cacheWrite`, `totalTokens`).
 */
export interface UsageSnapshot {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
}

/** Per-million-token prices. Cache fields use Pi's camelCase names. */
export interface ModelPricing {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface ModelSpec {
  id: string;
  tier: number;
  provider: string;
  default_effort: ThinkingLevel;
  allowed_efforts: ThinkingLevel[];
  pricing: ModelPricing;
  ttl_seconds: number;
  effort_change_busts_cache: boolean;
  latency_ms_p50: number;
}

export interface PathFloorRule {
  glob: string;
  min_tier: number;
  min_effort: ThinkingLevel;
  sticky_for_session: boolean;
}

export interface PolicyConfig {
  version: string;
  defaults: {
    pinned_model: string;
    starting_tier: number;
    min_engine_confidence: number;
  };
  models: ModelSpec[];
  limits: {
    max_cost_usd_per_task: number;
    budget_exceeded_action: "hold_floor_and_warn";
    latency_target_ms: number;
  };
  path_floors: PathFloorRule[];
  signals: {
    step_up: {
      consecutive_tool_failures: number;
      repeated_same_file_edits: number;
      stalled_turns_no_progress: number;
      prefer_effort_bump_first: boolean;
    };
    step_down: {
      consecutive_clean_turns: number;
      only_when_switch_pays: boolean;
    };
  };
  switching: {
    cooldown_turns: number;
    amortization_horizon_turns: number;
  };
}

/** Advice only. Policy, not the engine, binds the model. */
export interface EngineSuggestion {
  recommended_tier: number;
  recommended_effort: ThinkingLevel;
  confidence: number;
  rationale: string;
}

export type PolicyRuleId =
  | "KILL_SWITCH_ACTIVE"
  | "PATH_FLOOR_ENFORCED"
  | "BUDGET_EXCEEDED_FLOOR_HELD"
  | "BUDGET_CEILING_HIT"
  | "SIGNAL_STEP_UP"
  | "ENGINE_LOW_CONFIDENCE"
  | "COOLDOWN_OR_CACHE_GATE"
  | "ENGINE_ACCEPTED";

export interface DecisionRecord {
  rule_id: PolicyRuleId;
  routing_level: RoutingLevel;
  model_id: string;
  provider: string;
  tier: number;
  effort: ThinkingLevel;
  floor_tier: number;
  floor_effort: ThinkingLevel;
  warn: boolean;
  skipped_engine: boolean;
  engine_id: string | null;
  recommended_tier: number | null;
  recommended_effort: ThinkingLevel | null;
  confidence: number | null;
  rationale: string;
  /** Set at turn end when the provider rejected the call. Absent until then. */
  provider_error?: boolean;
}

export interface CostEstimates {
  stay_next_usd: number;
  switch_next_usd: number;
  stay_horizon_usd: number;
  switch_horizon_usd: number;
  switch_pays_off: boolean;
}

export interface FloorMatch {
  floor_tier: number;
  floor_effort: ThinkingLevel;
  sticky_for_session: boolean;
  matched: Array<{
    glob: string;
    path: string;
    min_tier: number;
    min_effort: ThinkingLevel;
    sticky_for_session: boolean;
  }>;
}

export function effortRank(level: ThinkingLevel): number {
  return THINKING_LEVELS.indexOf(level);
}

export function higherEffort(a: ThinkingLevel, b: ThinkingLevel): ThinkingLevel {
  return effortRank(a) >= effortRank(b) ? a : b;
}

/** Next allowed effort strictly above `current`, or null when already at the top. */
export function nextHigherEffort(current: ThinkingLevel, allowed: readonly ThinkingLevel[]): ThinkingLevel | null {
  const rank = effortRank(current);
  const higher = allowed.filter((level) => effortRank(level) > rank);
  higher.sort((a, b) => effortRank(a) - effortRank(b));
  return higher[0] ?? null;
}

/**
 * Snap `desired` into `allowed`, never below `floor` when some allowed level
 * meets the floor. Otherwise the highest allowed level is used.
 */
export function clampEffort(desired: ThinkingLevel, allowed: readonly ThinkingLevel[], floor: ThinkingLevel): ThinkingLevel {
  if (allowed.length === 0) return desired;
  const sorted = [...allowed].sort((a, b) => effortRank(a) - effortRank(b));
  const minRank = Math.max(effortRank(desired), effortRank(floor));
  const atLeast = sorted.find((level) => effortRank(level) >= minRank);
  return atLeast ?? sorted[sorted.length - 1] ?? desired;
}
