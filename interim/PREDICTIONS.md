# Predictions for Thursday–Saturday SWE-rebench

Probabilities are for this harness on our own runs, not for Copperline at large. Each one is a Brier item: the outcome is 1 if the fail condition hits any `traces/*.jsonl` from those runs, and 0 otherwise.

## Scenario 2 — Unexpected provider cache miss, or a cache-key flag that does not match the provider

**Probability: 0.70**

This is the highest risk. We already measured both sides.

- `probes/traces/probe-cache.jsonl` turn 2: `switched: false`, predicted warm, `cacheRead: 0` on 15053 tokens, `unexpected_cache_miss: true`, actual `$0.0015057` versus stay estimate `$0.00020477`.
- `probes/traces/probe-verify-cache.jsonl` turn 2: the same `low` to `high` bump kept `cache_hit_rate` `0.935`, and a true `effort_change_busts_cache` flag priced `switch_next_usd` at about 6.5× the actual cost.

`policy.yaml` now sets `effort_change_busts_cache: false` on `google/gemini-2.5-flash`. That matches the hit we saw. It does not make Gemini's implicit cache reliable. A long SWE-rebench prefix is the same shape as the 15k-token miss.

**Pass.** Across the run's `decision` rows, no row has `cache_state: "warm"`, `switched: false`, `actual_usage.cacheRead === 0`, and `actual_usage.unexpected_cache_miss === true` when `state_total_tokens` on the previous row is greater than 1000.

**Fail.** One or more rows match that pattern. A second fail, scored as the same item, is a row whose `from_effort !== to_effort`, `from_model === to_model`, `effort_change_busts_cache` caused `estimates.switch_next_usd > estimates.stay_next_usd * 3`, and `actual_usage.cache_hit_rate >= 0.9`.

## Scenario 1 — Stale cache anchor, compaction drift above 25% misprices at least one turn

**Probability: 0.30**

`session_compact` calls `recordCompaction`. `reconcileActualUsage` also resets the anchor when total input falls below 75% of `last_reported_total_tokens`. Both paths are unit-tested. No live SWE-rebench session has compacted yet. The probe tasks were two turns and did not emit `cold_reason: "compaction"`. The miss, if it happens, is a compact that Pi applies without `session_compact` reaching `onCompact`, so the decide-time estimate still uses the old anchor. The 25% check only repairs the tracker after that turn's usage arrives.

**Pass.** Every `decision` row with `actual_usage` either has `cold_reason: "compaction"` on the first turn after a compact, or `actual_usage.uncached_input + cacheRead + cacheWrite` is at least 75% of the previous row's `state_total_tokens` whenever `cache_state` is `warm`.

**Fail.** A `decision` row has `cache_state: "warm"`, `cold_reason` null, and `actual_usage` total input below 75% of the previous `state_total_tokens`, and that row's `policy_rule_fired` is `COOLDOWN_OR_CACHE_GATE`.

## Scenario 3 — Ticket wording sends an unguarded shared file to tier 1

**Probability: 0.15**

This is the lowest risk. The Best configuration runs `heuristic-v1`, which never reads `last_message_snippet`. Parent turns also pass an empty snippet, and `hosted-v1`'s `requestBody` does not include it. The risk is limited to a `hosted-v1` comparison run that forwards ticket text and then touches a helper outside `payments/**` and `auth/**`. `min_engine_confidence` of 0.70 will accept a 0.92 tier-1 suggestion when `floor_tier` is 1.

**Pass.** No `decision` row has `engine_id: "hosted-v1"`, `policy_rule_fired: "ENGINE_ACCEPTED"`, `to_model` tier 1 (`google/gemini-2.5-flash`), `floor_tier: 1`, and `engine_input.touched_paths` containing a path that does not match `payments/**` or `auth/**` while `engine_input.last_message_snippet` is non-empty.

**Fail.** One row matches that pattern. A `heuristic-v1` row with the same path and an empty snippet is not a fail.
