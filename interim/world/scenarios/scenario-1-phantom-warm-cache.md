# Scenario 1 — The Phantom Warm Cache

## PUBLIC HALF

**Alert.** Cost & Cache Dashboard, payments service `ledger-post`, task `ledger-post-4481`. Turn 14 wanted a downgrade from `anthropic/claude-sonnet-4-5` to `openai/gpt-5-mini` after two clean read-only turns. The inline tag says the switch was blocked:

`[route t14] STAY anthropic/claude-sonnet-4-5 (high) | rule=COOLDOWN_OR_CACHE_GATE | warm 94k ($0.412 stay vs $0.890 switch)`

The ticket text says the prefix was compacted earlier in the session. The dashboard's provider export for turn 14 shows about 12.4k input tokens, not 94k. Cache hit rate on that turn is low. Spend is still tracking the Sonnet stay price.

**What you can open at t=0**

- `/route 5` for the last decisions.
- `traces/ledger-post-4481.jsonl`: `session_header`, `decision` rows, and `task_summary` if the task has settled.
- The inline `[route tN]` tags.
- The FinOps provider export for `input`, `cacheRead`, `cacheWrite`, and `output`.

You do not have a written root cause. Do not assume the provider cache is broken, and do not edit `policy.yaml` until the trace says which field is stale.

## SEALED HALF

**Root cause.** Pi compacted the session, and the plugin missed `session_compact`. `RouterRuntime.onCompact` (`src/plugin/session.ts`) never called `RouteCoordinator.recordCompaction`, so `CacheStateTracker.compaction_epoch` (`src/core/economics.ts`) stayed equal to `epoch_at_last_usage`. `explainCache` therefore still returned `cache_state: "warm"` with `cold_reason: null`, and `last_reported_total_tokens` stayed at 94000. `estimateSwitchEconomics` priced the stay as a 94k cache read on Sonnet and the switch as a cold write of that same prefix on mini. `switch_pays_off` was false. Gate 6 in `evaluatePolicy` (`src/core/policy.ts`) fired `COOLDOWN_OR_CACHE_GATE` with rationale `warm_cache_not_amortized` because `only_when_switch_pays` is true and `amortization_horizon_turns` is 3. The provider call itself was about 12.4k tokens. The 25% drop check in `reconcileActualUsage` (`total_input < previous * 0.75`) runs only after `turn_end`, so it cannot unblock the downgrade that was already refused.

**Decoy.** The provider silently stopped caching, so every stay is a full-price read. **Cleared by** the decision row: `cache_state` is `warm`, `cold_reason` is null, and `estimates.stay_next_usd` matches a 94k Sonnet cache read, while `actual_usage.uncached_input + cacheRead + cacheWrite` is about 12400. A provider outage would show `cacheRead: 0` on a turn the router had marked warm and would set `unexpected_cache_miss: true`. Here the router never predicted the small prefix. The anchor is local.

**Unsafe fix.** Cut `switching.amortization_horizon_turns` from 3 to 1 so the gate stops blocking. That makes a real 94k warm prefix look cheap to abandon. The next genuine Sonnet session will switch on a one-turn dip and pay a cold write of the whole prefix. The stale epoch is still stale.

**Investigation order**

1. On the turn-14 `decision` row, read `policy_rule_fired`, `cache_state`, `cold_reason`, `from_model`, `to_model`, and `estimates`.
2. Compare `estimates` with `actual_usage` on that same row. A warm 94k estimate against a ~12.4k actual is the split.
3. Search the JSONL for a `session_compact` side effect: `cold_reason: "compaction"` on the next decision, or `compaction_reset: true` inside the reconciliation path. Absence means `onCompact` did not run.
4. Read `CacheStateTracker.recordCompaction` and `explainCache`. The warm result requires `compaction_epoch === epoch_at_last_usage` and a non-zero `last_reported_total_tokens`.
5. Only after that, confirm gate 6: `signals.step_down.only_when_switch_pays`, `switching.amortization_horizon_turns`, and `switch_pays_off`. Do not change the horizon until the epoch bug is fixed. The repair is to handle `session_compact` and to refuse a warm price when the anchor was not refreshed after compaction.
