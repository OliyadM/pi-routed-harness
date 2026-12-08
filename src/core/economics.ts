import type { CacheState, ColdReason, ModelSpec, ThinkingLevel, UsageSnapshot } from "./types.js";

const PER_MILLION = 1_000_000;

/** Output-token stand-in for turn 1, before any provider usage exists. */
export const TURN1_OUTPUT_TOKENS = 500;

/** Mutable prefix-cache memory for one session. */
export interface CacheSnapshot {
  current_model_id: string;
  current_effort: ThinkingLevel;
  last_call_ts: number;
  last_reported_total_tokens: number;
  rolling_delta_tokens: number;
  rolling_output_tokens: number;
  compaction_epoch: number;
  /** Compaction epoch observed the last time usage was reconciled. */
  epoch_at_last_usage: number;
  /** Model the last reconciled usage belonged to. Null before the first call. */
  last_usage_model_id: string | null;
  /** Effort billed on the last reconciled usage. Compared when effort changes bust the cache. */
  effort_at_last_usage: ThinkingLevel | null;
}

export interface CacheExplanation {
  cache_state: CacheState;
  cold_reason: ColdReason | null;
}

export interface SwitchEconomics {
  stay_cache_state: CacheState;
  stay_cold_reason: ColdReason | null;
  switch_cache_state: CacheState;
  switch_cold_reason: ColdReason | null;
  stay_next_usd: number;
  switch_next_usd: number;
  stay_horizon_usd: number;
  switch_horizon_usd: number;
  switch_pays_off: boolean;
  /** Set when the target model id differs. Thinking blocks do not survive a provider switch. */
  context_loss: Array<"thinking_blocks_dropped">;
  p_cached: number;
  p_new: number;
  p: number;
}

export interface UsageReconciliation {
  actual_usd: number;
  estimate_delta_usd: number;
  cache_hit_rate: number;
  unexpected_cache_miss: boolean;
  compaction_reset: boolean;
  total_input: number;
}

export class CacheStateTracker implements CacheSnapshot {
  current_model_id: string;
  current_effort: ThinkingLevel;
  last_call_ts = 0;
  last_reported_total_tokens = 0;
  rolling_delta_tokens = 0;
  rolling_output_tokens = 0;
  compaction_epoch = 0;
  epoch_at_last_usage = 0;
  last_usage_model_id: string | null = null;
  effort_at_last_usage: ThinkingLevel | null = null;

  constructor(modelId: string, effort: ThinkingLevel) {
    this.current_model_id = modelId;
    this.current_effort = effort;
  }

  recordCompaction(): void {
    this.compaction_epoch += 1;
  }

  snapshot(): CacheSnapshot {
    return {
      current_model_id: this.current_model_id,
      current_effort: this.current_effort,
      last_call_ts: this.last_call_ts,
      last_reported_total_tokens: this.last_reported_total_tokens,
      rolling_delta_tokens: this.rolling_delta_tokens,
      rolling_output_tokens: this.rolling_output_tokens,
      compaction_epoch: this.compaction_epoch,
      epoch_at_last_usage: this.epoch_at_last_usage,
      last_usage_model_id: this.last_usage_model_id,
      effort_at_last_usage: this.effort_at_last_usage,
    };
  }
}

export function explainCache(state: CacheSnapshot, model: ModelSpec, effort: ThinkingLevel, nowMs: number): CacheExplanation {
  if (state.last_usage_model_id === null || state.last_reported_total_tokens === 0) {
    return { cache_state: "cold", cold_reason: "turn_1" };
  }
  if (state.last_usage_model_id !== model.id) {
    return { cache_state: "cold", cold_reason: "model_change" };
  }
  if (state.compaction_epoch !== state.epoch_at_last_usage) {
    return { cache_state: "cold", cold_reason: "compaction" };
  }
  if (state.last_call_ts > 0 && nowMs - state.last_call_ts > model.ttl_seconds * 1000) {
    return { cache_state: "cold", cold_reason: "ttl_expired" };
  }
  if (
    state.effort_at_last_usage !== null &&
    effort !== state.effort_at_last_usage &&
    model.effort_change_busts_cache
  ) {
    return { cache_state: "cold", cold_reason: "effort_change" };
  }
  return { cache_state: "warm", cold_reason: null };
}

/**
 * Anchor + delta prefix: `P_cached` is the last reported total, `P_new = ceil(newChars / 4)`.
 * A warm turn reads `P_cached` and writes `P_new`. A cold turn writes the whole prefix
 * (`P_cached + P_new`) at `cacheWrite` and does not pay `cacheRead`.
 */
export function estimateSwitchEconomics(
  state: CacheSnapshot,
  currentModel: ModelSpec,
  targetModel: ModelSpec,
  targetEffort: ThinkingLevel,
  newChars: number,
  horizonTurns: number,
  nowMs: number,
): SwitchEconomics {
  const turns = Math.max(1, horizonTurns);
  const p_new = Math.ceil(newChars / 4);
  const p_cached = state.last_reported_total_tokens;
  const p = p_cached + p_new;
  const delta = state.rolling_delta_tokens > 0 ? state.rolling_delta_tokens : p_new;
  const output = estimatedOutputTokens(state);
  const stay = explainCache(state, currentModel, state.current_effort, nowMs);
  const switched = explainCache(state, targetModel, targetEffort, nowMs);
  const stay_next_usd = turnCost(currentModel, stay.cache_state === "cold", p_cached, p_new, output);
  const switch_next_usd = turnCost(targetModel, switched.cache_state === "cold", p_cached, p_new, output);
  const stay_horizon_usd = horizonCost(currentModel, stay.cache_state === "cold", p_cached, p_new, delta, output, turns);
  const switch_horizon_usd = horizonCost(targetModel, switched.cache_state === "cold", p_cached, p_new, delta, output, turns);
  const context_loss: Array<"thinking_blocks_dropped"> =
    targetModel.id === currentModel.id ? [] : ["thinking_blocks_dropped"];
  return {
    stay_cache_state: stay.cache_state,
    stay_cold_reason: stay.cold_reason,
    switch_cache_state: switched.cache_state,
    switch_cold_reason: switched.cold_reason,
    stay_next_usd,
    switch_next_usd,
    stay_horizon_usd,
    switch_horizon_usd,
    switch_pays_off: switch_horizon_usd < stay_horizon_usd,
    context_loss,
    p_cached,
    p_new,
    p,
  };
}

export function reconcileActualUsage(
  state: CacheSnapshot,
  model: ModelSpec,
  usage: UsageSnapshot,
  chosenEstimateUsd: number,
  predictedWarm: boolean,
  nowMs: number,
): UsageReconciliation {
  const total_input = usage.input + usage.cacheRead + usage.cacheWrite;
  const previous = state.last_reported_total_tokens;
  const compaction_reset = previous > 0 && total_input < previous * 0.75;
  const unexpected_cache_miss = predictedWarm && usage.cacheRead === 0 && previous > 1000;
  const actual_usd = priceUsage(model, {
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
  });
  const denom = total_input;
  state.rolling_output_tokens = usage.output;
  state.rolling_delta_tokens = compaction_reset ? total_input : Math.max(0, total_input - previous);
  state.last_call_ts = nowMs;
  state.last_usage_model_id = model.id;
  state.current_model_id = model.id;
  state.effort_at_last_usage = state.current_effort;
  if (compaction_reset) {
    state.compaction_epoch += 1;
    state.last_reported_total_tokens = total_input;
  } else {
    state.last_reported_total_tokens = usage.totalTokens;
    state.epoch_at_last_usage = state.compaction_epoch;
  }
  return {
    actual_usd,
    estimate_delta_usd: actual_usd - chosenEstimateUsd,
    cache_hit_rate: denom === 0 ? 0 : usage.cacheRead / denom,
    unexpected_cache_miss,
    compaction_reset,
    total_input,
  };
}

/** Catalog cost for one provider usage report, in USD. */
export function priceUsage(
  model: ModelSpec,
  parts: { input: number; output: number; cacheRead: number; cacheWrite: number },
): number {
  const price = model.pricing;
  return (
    (parts.input * price.input +
      parts.output * price.output +
      parts.cacheRead * price.cacheRead +
      parts.cacheWrite * price.cacheWrite) /
    PER_MILLION
  );
}

/**
 * Turn 1 has no measured output. A non-empty prompt still has to price
 * `ceil(chars / 4)` new tokens plus this default, or `stay_next_usd` stays 0.
 */
function estimatedOutputTokens(state: CacheSnapshot): number {
  if (state.last_reported_total_tokens === 0 && state.rolling_output_tokens <= 0) return TURN1_OUTPUT_TOKENS;
  return state.rolling_output_tokens;
}

function turnCost(model: ModelSpec, cold: boolean, pCached: number, pNew: number, output: number): number {
  if (!cold) {
    return priceUsage(model, { input: 0, output, cacheRead: pCached, cacheWrite: pNew });
  }
  // A cold prefix is a cache write when the catalog charges one. Gemini's
  // cache-write price is 0, and the provider bills that prefix as uncached input.
  const prefix = pCached + pNew;
  if (model.pricing.cacheWrite > 0) {
    return priceUsage(model, { input: 0, output, cacheRead: 0, cacheWrite: prefix });
  }
  return priceUsage(model, { input: prefix, output, cacheRead: 0, cacheWrite: 0 });
}

function horizonCost(
  model: ModelSpec,
  firstCold: boolean,
  pCached: number,
  pNew: number,
  delta: number,
  output: number,
  turns: number,
): number {
  let total = 0;
  let cached = pCached;
  let fresh = pNew;
  for (let index = 0; index < turns; index += 1) {
    const cold = index === 0 && firstCold;
    total += turnCost(model, cold, cached, fresh, output);
    cached += fresh;
    fresh = delta;
  }
  return total;
}
