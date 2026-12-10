# Scenario 2 — The Silent Cache-Key and Implicit-Cache Mismatch

## PUBLIC HALF

**Alert.** Cost & Cache Dashboard, task `probe-cache`. Two turns on `google/gemini-2.5-flash-lite`, `switched: false`, effort `low` then `high`. The inline tag for turn 2 says the cache is warm and the next stay is about `$0.0002`. FinOps shows the provider billed about `$0.00151` for roughly 15,053 uncached input tokens. `cacheRead` and `cacheWrite` are both 0. A later task, `probe-verify-cache`, on the same model and the same `low` to `high` bump, shows about a 93.5% cache hit and a much smaller bill.

**What you can open at t=0**

- `probes/traces/probe-cache.jsonl`
- `probes/traces/probe-verify-cache.jsonl`
- `/route` history and the end-of-task receipt (`cache_hit_rate`, cost split).
- Provider usage fields on `actual_usage`: `cacheRead`, `cacheWrite`, `uncached_input`, `actual_cost_usd`, `unexpected_cache_miss`, `latency_ms`.
- `policy.yaml` and `probes/probe-policy.yaml` for `effort_change_busts_cache` and `ttl_seconds`.

Do not switch models and do not edit the TTL until those two traces disagree for a reason you can name.

## SEALED HALF

**Root cause.** The router treated an effort change as cache-safe, and Gemini's implicit cache did not. In `probes/traces/probe-cache.jsonl` turn 2, `switched` is false, `from_model` and `to_model` are `google/gemini-2.5-flash-lite`, `from_effort` is `low`, `to_effort` is `high`, `cache_state` is `warm`, and `estimates.stay_next_usd` is `0.00020477`. `actual_usage` is `uncached_input` 15053, `cacheRead` 0, `cacheWrite` 0, `actual_cost_usd` `0.0015057000000000002`, `unexpected_cache_miss` true. Actual cost is about 7.3 times the stay estimate (`0.0015057 / 0.00020477`). `explainCache` (`src/core/economics.ts`) marks an effort change cold only when `model.effort_change_busts_cache` is true. The probe policy had that flag false, so the stay was priced as a cache read.

`probes/traces/probe-verify-cache.jsonl` is the opposite observation on the same bump. Turn 2 `cache_hit_rate` is `0.9352422615496785` (93.5%), `cacheRead` is 14110, `unexpected_cache_miss` is false, and `actual_cost_usd` is `0.0002392`. That run's probe policy had `effort_change_busts_cache: true`, so `estimates.switch_next_usd` is `0.0015541` against an actual `0.0002392`, about 6.5 times too high. `policy.yaml` now sets `effort_change_busts_cache: false` on `google/gemini-2.5-flash` because this hit survived the bump. The miss in `probe-cache.jsonl` shows the flag is not a guarantee: Gemini's implicit cache can still skip a warm prefix (`cache_write` price on that probe model is 0). `unexpected_cache_miss` is the field that records it (`predictedWarm && cacheRead === 0 && previous > 1000`).

**Decoy.** The local runs sat longer than `ttl_seconds` (300), so the cache expired. **Cleared by** the JSONL clocks, which are seconds, not minutes. In `probe-cache.jsonl` the turn-2 `decision.ts` is 581 ms after turn 1 (`1796726925883` minus `1796726925302`). `latency_ms` is 2330 then 560. In `probe-verify-cache.jsonl` the turn-2 `ts` is 788 ms after turn 1, and `latency_ms` is 2514 then 768. None of those gaps approach 300 seconds. `cold_reason` is not `ttl_expired`.

**Unsafe fix.** Raise `ttl_seconds`, or force a model switch whenever `unexpected_cache_miss` fires. A longer TTL does not create a cache key Gemini did not store. A forced switch sets `cold_reason` to `model_change`, drops the prefix, and pays the uncached input price on every later turn. `probe-verify-switch.jsonl` already shows a switch onto `google/gemini-2.5-flash` ending in `provider_error: true` with `state_total_tokens` left at 823. Switching on a miss repeats that class of damage.

**Investigation order**

1. Open turn 2 of `probe-cache.jsonl`. Confirm `switched: false`, the effort pair, `cache_state`, `estimates.stay_next_usd`, and `actual_usage.unexpected_cache_miss`.
2. Divide `actual_cost_usd` by `stay_next_usd` on that row (about 7.3x) and note `cacheRead: 0` at 15053 uncached tokens.
3. Open turn 2 of `probe-verify-cache.jsonl`. Confirm the same model and `low` to `high` bump with `cache_hit_rate` about 0.935 and `unexpected_cache_miss: false`.
4. Read `explainCache` and the `effort_change_busts_cache` line on `google/gemini-2.5-flash` in `policy.yaml`. The 6.5x overestimate is `switch_next_usd` `0.0015541` versus `actual_cost_usd` `0.0002392` when the flag was true and the provider still hit.
5. Reject the TTL decoy with the `ts` deltas and `latency_ms` above. The repair is to trust `unexpected_cache_miss` as a measurement, and to keep `effort_change_busts_cache` false for this Gemini model unless a new trace shows the bump actually drops `cacheRead` to 0.
