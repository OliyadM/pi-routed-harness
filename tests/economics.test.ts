import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  CacheStateTracker,
  TURN1_OUTPUT_TOKENS,
  estimateSwitchEconomics,
  explainCache,
  reconcileActualUsage,
} from "../src/core/economics.js";
import { loadPolicy, modelById } from "../src/core/policy.js";

const policyPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../policy.yaml");
const policy = loadPolicy(policyPath);
const sonnet = modelById(policy, "anthropic/claude-sonnet-4-5");
const mini = modelById(policy, "openai/gpt-5-mini");
const flash = modelById(policy, "google/gemini-2.5-flash");

function warm(modelId: string, effort: "low" | "medium" | "high", tokens: number, nowMs: number): CacheStateTracker {
  const state = new CacheStateTracker(modelId, effort);
  state.last_reported_total_tokens = tokens;
  state.last_call_ts = nowMs;
  state.last_usage_model_id = modelId;
  state.effort_at_last_usage = effort;
  state.epoch_at_last_usage = 0;
  return state;
}

describe("switch economics", () => {
  const now = 1_000_000;

  it("charges more to switch off a 60k warm prefix than to stay for the next turn", () => {
    const state = warm(sonnet.id, "medium", 60_000, now);
    const economics = estimateSwitchEconomics(state, sonnet, mini, "medium", 400, 3, now + 1_000);
    expect(economics.p_cached).toBe(60_000);
    expect(economics.p_new).toBe(100);
    expect(economics.p).toBe(60_100);
    expect(economics.stay_cache_state).toBe("warm");
    expect(economics.switch_cache_state).toBe("cold");
    expect(economics.switch_cold_reason).toBe("model_change");
    expect(economics.switch_next_usd).toBeGreaterThan(economics.stay_next_usd);
    expect(economics.switch_horizon_usd).toBeGreaterThan(economics.stay_horizon_usd);
    expect(economics.switch_pays_off).toBe(false);
    expect(economics.context_loss).toEqual(["thinking_blocks_dropped"]);
  });

  it("treats an expired TTL as a cold window where the cheaper model pays off", () => {
    const state = warm(sonnet.id, "medium", 60_000, now);
    const later = now + (sonnet.ttl_seconds + 1) * 1000;
    const economics = estimateSwitchEconomics(state, sonnet, flash, "low", 400, 3, later);
    expect(economics.stay_cold_reason).toBe("ttl_expired");
    expect(economics.stay_cache_state).toBe("cold");
    expect(economics.switch_cache_state).toBe("cold");
    expect(economics.switch_next_usd).toBeLessThan(economics.stay_next_usd);
    expect(economics.switch_pays_off).toBe(true);
  });

  it("treats compaction as a cold window", () => {
    const state = warm(sonnet.id, "medium", 60_000, now);
    state.recordCompaction();
    const economics = estimateSwitchEconomics(state, sonnet, flash, "low", 400, 1, now + 1_000);
    expect(economics.stay_cold_reason).toBe("compaction");
    expect(economics.switch_next_usd).toBeLessThan(economics.stay_next_usd);
    expect(economics.switch_pays_off).toBe(true);
  });

  it("keeps the cache warm for an effort bump that does not bust, and cold when it does", () => {
    const safe = warm(sonnet.id, "medium", 60_000, now);
    const safeSwitch = estimateSwitchEconomics(safe, sonnet, sonnet, "high", 400, 3, now + 1_000);
    expect(sonnet.effort_change_busts_cache).toBe(false);
    expect(safeSwitch.stay_cache_state).toBe("warm");
    expect(safeSwitch.switch_cache_state).toBe("warm");
    expect(safeSwitch.switch_next_usd).toBeCloseTo(safeSwitch.stay_next_usd, 8);
    expect(safeSwitch.context_loss).toEqual([]);

    const bustingFlash = { ...flash, effort_change_busts_cache: true };
    const bust = warm(bustingFlash.id, "medium", 60_000, now);
    const bustSwitch = estimateSwitchEconomics(bust, bustingFlash, bustingFlash, "low", 400, 3, now + 1_000);
    expect(flash.effort_change_busts_cache).toBe(false);
    expect(bustSwitch.stay_cache_state).toBe("warm");
    expect(bustSwitch.switch_cache_state).toBe("cold");
    expect(bustSwitch.switch_cold_reason).toBe("effort_change");
    expect(bustSwitch.switch_next_usd).toBeGreaterThan(bustSwitch.stay_next_usd);
  });

  it("prices a non-empty turn 1 above zero from prompt characters and the output default", () => {
    const state = new CacheStateTracker(mini.id, "medium");
    expect(state.last_reported_total_tokens).toBe(0);
    const prompt = "summarize the invoice in one sentence";
    const economics = estimateSwitchEconomics(state, mini, mini, "medium", prompt.length, 3, now);
    const pNew = Math.ceil(prompt.length / 4);
    const expected =
      (pNew * mini.pricing.cacheWrite + TURN1_OUTPUT_TOKENS * mini.pricing.output) / 1_000_000;
    expect(economics.p_new).toBe(pNew);
    expect(economics.stay_cache_state).toBe("cold");
    expect(economics.stay_cold_reason).toBe("turn_1");
    expect(economics.stay_next_usd).toBeCloseTo(expected, 10);
    expect(economics.stay_next_usd).toBeGreaterThan(0);
  });

  it("prices an effort change on the same model as cold for the new effort and warm for the old one", () => {
    const bustingFlash = { ...flash, effort_change_busts_cache: true };
    const state = warm(bustingFlash.id, "low", 60_000, now);
    expect(flash.effort_change_busts_cache).toBe(false);
    const economics = estimateSwitchEconomics(state, bustingFlash, bustingFlash, "high", 400, 3, now + 1_000);
    expect(state.current_model_id).toBe(bustingFlash.id);
    expect(economics.stay_cache_state).toBe("warm");
    expect(economics.switch_cache_state).toBe("cold");
    expect(economics.switch_cold_reason).toBe("effort_change");
    expect(economics.switch_next_usd).toBeGreaterThan(economics.stay_next_usd);
  });

  it("bills a cold prefix at the input price when the catalog cache-write price is zero", () => {
    const gemini = {
      ...flash,
      pricing: { ...flash.pricing, input: 0.1, cacheRead: 0.01, cacheWrite: 0 },
      effort_change_busts_cache: true,
    };
    const prompt = "x".repeat(56_000);
    const fresh = new CacheStateTracker(gemini.id, "low");
    const turn1 = estimateSwitchEconomics(fresh, gemini, gemini, "low", prompt.length, 1, now);
    const pNew = Math.ceil(prompt.length / 4);
    expect(turn1.p_new).toBe(pNew);
    expect(turn1.stay_next_usd).toBeCloseTo((pNew * 0.1 + TURN1_OUTPUT_TOKENS * gemini.pricing.output) / 1_000_000, 10);
    expect(turn1.stay_next_usd).toBeGreaterThan(0.001);

    const warmLite = warm(gemini.id, "low", 14_000, now);
    warmLite.rolling_output_tokens = 100;
    const bumped = estimateSwitchEconomics(warmLite, gemini, gemini, "high", 400, 1, now + 1_000);
    expect(bumped.switch_cache_state).toBe("cold");
    expect(bumped.stay_cache_state).toBe("warm");
    expect(bumped.switch_next_usd).toBeGreaterThan(bumped.stay_next_usd);
  });
});

describe("usage reconciliation", () => {
  const now = 5_000_000;

  it("flags UNEXPECTED_CACHE_MISS when a warm prediction reads no cache above 1000 tokens", () => {
    const state = warm(sonnet.id, "medium", 60_000, now);
    const result = reconcileActualUsage(
      state,
      sonnet,
      { input: 5_000, output: 100, cacheRead: 0, cacheWrite: 56_000, totalTokens: 61_100 },
      0.02,
      true,
      now + 1_000,
    );
    expect(result.unexpected_cache_miss).toBe(true);
    expect(result.compaction_reset).toBe(false);
    expect(result.cache_hit_rate).toBe(0);
    expect(result.estimate_delta_usd).toBeCloseTo(result.actual_usd - 0.02, 8);
    expect(result.actual_usd).toBeGreaterThan(0);
  });

  it("resets on a >25% drop in total input versus the previous anchor", () => {
    const state = warm(mini.id, "medium", 60_000, now);
    const result = reconcileActualUsage(
      state,
      mini,
      { input: 10_000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 10_100 },
      0.01,
      false,
      now + 2_000,
    );
    expect(result.total_input).toBe(10_000);
    expect(result.compaction_reset).toBe(true);
    expect(result.unexpected_cache_miss).toBe(false);
    const next = explainCache(state, mini, "medium", now + 3_000);
    expect(next.cache_state).toBe("cold");
    expect(next.cold_reason).toBe("compaction");
  });
});
