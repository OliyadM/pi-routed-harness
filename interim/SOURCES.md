# Sources

Claims in `interim/world/` come from this repo first. Curriculum names are the background those mechanisms were built against. They are not quotes from those papers.

## This repository

| Claim | Where |
| --- | --- |
| Pi package is `@earendil-works/pi-coding-agent@1.8.0` | `package.json` |
| Extension entry, hooks, `/route`, read-only `before_provider_request` | `src/index.ts`, `src/plugin/session.ts` |
| `setModel` then `setThinkingLevel` | `src/plugin/session.ts` `applyModel` |
| Seven gates, path floors, `hold_floor_and_warn`, confidence 0.70, horizon 3, cooldown 2 | `policy.yaml`, `src/core/policy.ts` `evaluatePolicy` |
| Floors match paths, not prose | `matchPathFloors` in `src/core/policy.ts` |
| `heuristic-v1` ignores `last_message_snippet` | `src/core/engines/heuristic.ts` |
| `hosted-v1` id, 1500 ms timeout, fallback confidence 0, request body omits the snippet | `src/core/engines/hosted.ts` |
| Snippet is untrusted; local engines must not branch on it | `src/core/engines/interface.ts` |
| Parent turns pass an empty snippet | `onTurnStart` in `src/plugin/session.ts` |
| `delegate_subtask` arguments and isolated child | `src/subtask/delegate.ts` |
| Inline `[route tN]` tag and end-of-task receipt | `src/ux/formatter.ts` |
| JSONL records and field names | `src/trace/writer.ts` |
| Default trace path `traces/<task_id>.jsonl` | `TraceWriter` plus `PI_ROUTER_TRACE_DIR` / `PI_ROUTER_TASK_ID` |
| Compaction epoch and `session_compact` | `onCompact` in `src/plugin/session.ts`, `CacheStateTracker.recordCompaction`, `explainCache` |
| Stale-anchor reset when input drops more than 25% | `reconcileActualUsage`: `total_input < previous * 0.75` |
| `unexpected_cache_miss` rule | `reconcileActualUsage` in `src/core/economics.ts` |
| Cold prefix uses cache-write price, or input price when cache-write is 0 | `turnCost` in `src/core/economics.ts` |
| Provider error does not move `state_model_id` or `state_total_tokens` | `recordProviderFailure` in `src/core/router.ts` |
| Flash effort change does not bust cache | `policy.yaml` on `google/gemini-2.5-flash` |
| Hook names, `setModel` timing, usage fields, compaction event name `session_compact` | `SCOUT_REPORT.md` |
| First live probe write-up | `PROBE_REPORT.md` |

## Probe traces

| File | What it shows |
| --- | --- |
| `probes/traces/probe-switch.jsonl` | Turn 1 `observed_request_model` `gemini-2.5-flash-lite`. Turn 2 `PATH_FLOOR_ENFORCED` to `google/gemini-2.5-flash` with `observed_request_model` `gemini-2.5-flash` on that same turn. `pi.setModel` did not wait for turn 3. The provider then returned HTTP 404 and `actual_usage` is zeros. |
| `probes/traces/probe-switch-openrouter.jsonl` | Same timing against `openrouter/google/gemma-4-26b-a4b-it:free`. Turn 2 `observed_request_model` is `google/gemma-4-26b-a4b-it:free`. OpenRouter returned HTTP 429. |
| `probes/traces/probe-cache.jsonl` | Turn 2 `switched: false`, `low` to `high` on `google/gemini-2.5-flash-lite`, `cache_state: "warm"`, `estimates.stay_next_usd` `0.00020477`, `actual_usage.uncached_input` 15053, `cacheRead` 0, `cacheWrite` 0, `actual_cost_usd` `0.0015057000000000002`, `unexpected_cache_miss` true. About 7.3× the stay estimate. Turn `ts` values `1796726925302` and `1796726925883` (581 ms apart). `latency_ms` 2330 and 560. |
| `probes/traces/probe-verify-switch.jsonl` | Turn 2 `provider_error: true`, requested model `gemini-2.5-flash`, `state_model_id` stayed `google/gemini-2.5-flash-lite`, `state_total_tokens` stayed 823. |
| `probes/traces/probe-verify-cache.jsonl` | Same `low` to `high` bump. Turn 2 `cacheRead` 14110, `cache_hit_rate` `0.9352422615496785`, `unexpected_cache_miss` false, `actual_cost_usd` `0.0002392`. `estimates.switch_next_usd` `0.0015540999999999999` is about 6.5× that actual, from `effort_change_busts_cache: true` on the probe policy. Turn `ts` delta is 788 ms. `latency_ms` 2514 and 768. |

`PROBE_REPORT.md` records the earlier OpenRouter 429 and the Gemini 2.5 Flash 404 ("no longer available to new users"). `policy.yaml` still lists `google/gemini-2.5-flash` as tier 1. The live 404 is a provider fact, not a router fact.

## Curriculum background

These are the documents the routing rules were written to survive. This repo does not vendor their text.

| Topic | Reference | What we used it for |
| --- | --- | --- |
| Pi extension hooks, `setModel`, thinking level, `session_compact`, usage object | Pi 1.8.0 types and docs inspected in `SCOUT_REPORT.md` (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`) | Hook list, same-turn `setModel`, `cacheRead` / `cacheWrite` field names |
| Sub-agent and tool patterns | Pi `subagent` example, recorded in `SCOUT_REPORT.md` section 6 | `delegate_subtask` shape |
| Prompt injection through tool paths and ticket text | Jev 2026 injection report; local notes from `pi-jev-router@0.5.0` in `SCOUT_REPORT.md` section 7 | `matchPathFloors` ignores prose. `heuristic-v1` ignores `last_message_snippet`. Hosted mode name `jev`. |
| Router benchmarks and cache-aware switching | TwinRouterBench 2026, Scrouting | Stay-versus-switch estimates, `amortization_horizon_turns`, `switch_pays_off` |
| Provider prompt caches | Provider prompt-caching docs (Anthropic cache write, OpenAI cache read, Gemini implicit cache) | `effort_change_busts_cache`, `ttl_seconds` 300, cold price in `turnCost`. Gemini `cache_write` of 0 is billed as uncached input. |

Scenario 1's 94k-versus-12.4k split is a planted incident. The mechanism is the code above. Those two token counts are not in the probe traces.

Scenario 3's issue sentence and `shared/math/round.ts` are a planted incident. The floor list, the confidence gate, and the empty parent snippet are the code above.

## Sim Hours catalog mapping

The three admitted scenarios are catalog faults that stay broken for the whole hour and have an action that puts a real field back to its healthy value. They are the durable-repair shape Sim Hours admits. They are not the probe mechanisms in the write-ups above.

| Admitted scenario | Catalog fault | Repair the check accepts | Copperline failure it stands in for |
| --- | --- | --- | --- |
| `oliyadmulugeta-78-phantom-warm-cache` (title: The missing routes) | `api-gateway` / `routes_dropped` | `reload_routes`. `state.missing_routes` returns to 0. | The phantom warm cache write-up: missed `session_compact`, stay priced at 94k while the provider export is about 12.4k. |
| `oliyadmulugeta-78-silent-cache-mismatch` | `llm-provider` / `usage_fields_renamed` | `pin_api_version` to `v1`. `derive.version` returns to `v1`. | The silent cache mismatch: `probe-cache.jsonl` miss of about 7.3× versus `probe-verify-cache.jsonl` at 93.5%. |
| `oliyadmulugeta-78-trivial-ticket-slip` | `model-router` / `policy_field_renamed` | `set_plugin_field` to `min_tier`. `derive.floor` returns to 3. | The trivial ticket slip: `shared/math/round.ts` does not match `payments/**`, so tier 1 is what the floor says. |

`kv-cache` cannot carry the phantom-warm incident through admission. `invalidation_dropped` stays on after `flush_all`, so `state.stale_keys` grows again on the next minute (`oracle_did_not_repair`). `failover_cold` sets `warm_bp` to 0 and the replica warms back over its TTL with no action, so a solver who only waits ends healthy (`symptom_resolves_itself`). `memory_cut` has no action that clears `memory_cut_mb`. The gateway fault stays broken until `reload_routes`.

Each second milestone cites a log, not the same dashboard twice: the gateway route log, the provider changelog, and the routing log. `interim/PREDICTIONS.md` is unchanged and stays the Brier sheet for the Thursday–Saturday SWE-rebench runs.
