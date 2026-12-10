# Copperline world

Copperline Payments has about 220 payments engineers. Two groups touch this harness.

The Tooling Team owns `pi-routed-harness`, `policy.yaml` version `1.0.0`, and the JSONL traces under `traces/`. Engineers run Pi against the payments and auth trees. The harness chooses the model and the thinking effort for each turn.

Platform and FinOps own the API gateway, the provider billing exports, and the Cost & Cache Dashboard. The dashboard reads provider usage (`input`, `output`, `cacheRead`, `cacheWrite`) and the harness estimates. It does not choose the model.

## Systems

The agent is `@earendil-works/pi-coding-agent` pinned at `1.8.0` (`package.json`). The plugin entry is `src/index.ts`. Pi loads it with `-e ./src/index.ts`. Node 22 or newer is required.

`policy.yaml` version `1.0.0` is the shipped pool:

| Tier | Model | Input price / million | Default effort | Effort change busts cache |
| --- | --- | --- | --- | --- |
| 3 | `anthropic/claude-sonnet-4-5` | 3.00 | medium | false |
| 2 | `openai/gpt-5-mini` | 1.00 | medium | false |
| 1 | `google/gemini-2.5-flash` | 0.30 | low | false |

The pinned model is `anthropic/claude-sonnet-4-5`. The starting tier is 2. `min_engine_confidence` is 0.70. The task cap is `$1.50`. When spend hits that cap, `budget_exceeded_action` is `hold_floor_and_warn`.

Path floors (`path_floors` in `policy.yaml`):

- `payments/**` requires tier 3 and effort `medium`, sticky for the session.
- `auth/**` requires the same.

`matchPathFloors` in `src/core/policy.ts` matches file paths only. Message text is not a path.

`evaluatePolicy` runs seven gates, in this order (`src/core/policy.ts`):

1. `KILL_SWITCH_ACTIVE` when routing is off. The pinned model is forced and the engine is skipped.
2. Budget. Over `$1.50` the result is `BUDGET_EXCEEDED_FLOOR_HELD` or `BUDGET_CEILING_HIT`, with rationale `hold_floor_and_warn` when a floor is active.
3. `SIGNAL_STEP_UP` on tool failures, repeated edits, or stalls.
4. `ENGINE_LOW_CONFIDENCE` when the engine is missing or below `min_engine_confidence`. The current selection stays.
5. `COOLDOWN_OR_CACHE_GATE` when the model would change inside `cooldown_turns` (2).
6. `COOLDOWN_OR_CACHE_GATE` when a cheaper model would change during a warm cache and the switch does not pay off inside `amortization_horizon_turns` (3).
7. `ENGINE_ACCEPTED`.

From gate 2 on, a path floor is a minimum. `raiseToFloor` can lift the tier or the effort. If it does, the recorded rule becomes `PATH_FLOOR_ENFORCED`.

Flash does not bust its cache on an effort change. `policy.yaml` sets `effort_change_busts_cache: false` on `google/gemini-2.5-flash`. The comment on that line cites `probe-verify-cache.jsonl`: a `low` to `high` bump on `gemini-2.5-flash-lite` kept a 93.5% cache hit.

## Engines

Two engines implement `DecisionEngine` (`src/core/engines/interface.ts`). `/route engine heuristic` and `/route engine hosted` swap them.

- `heuristic-v1` (`src/core/engines/heuristic.ts`). It never reads `last_message_snippet`. Ticket wording cannot move it.
- `hosted-v1` (`src/core/engines/hosted.ts`). It POSTs features to `PI_ROUTER_HOSTED_URL`. Modes are `jev` and `fast-llm`. Timeout is 1500 ms. A network, HTTP, or parse failure returns confidence `0` and rationale `hosted_engine_fallback`. The current `requestBody` does not send `last_message_snippet`.

## What an engineer can see

Each turn posts an inline tag through `formatTurnStatus` (`src/ux/formatter.ts`):

`[route tN] STAY|SWITCH <model> (<effort>) | rule=<RULE> | warm|cold <tokens> ($stay stay vs $switch switch)`

`/route` (`src/plugin/session.ts`):

- `/route` or `/route N` shows the last N decisions (default 5).
- `/route off` and `/route on` toggle the kill switch.
- `/route engine heuristic|hosted` swaps the engine.
- `/route receipt` prints the in-progress receipt.

`delegate_subtask` (`src/subtask/delegate.ts`) runs a search, summarize, or edit in a child Pi process. The child does not see the parent chat. Arguments are `subtask_type`, `goal`, `target_paths`, `known_facts`, `constraints`, and optional `max_turns`. The trace row has `routing_level: "subtask"`.

When the agent settles, `formatReceipt` prints the end-of-task receipt: model mix, switch count, cache hit rate, cost split, Config A pinned-model estimate marked `(estimate)`, and the outcome.

## Traces

`TraceWriter` (`src/trace/writer.ts`) appends `traces/<task_id>.jsonl`. The directory is `PI_ROUTER_TRACE_DIR` (default `./traces`). The file name is `PI_ROUTER_TASK_ID`. Probe runs used `probes/traces/`.

Three record types:

- `session_header`: `plugin_version`, `pi_version` (`1.8.0`), `policy_version`, `engine_id`, `routing_enabled`, `session_reason`.
- `decision`: `turn_index`, `policy_rule_fired`, `from_model`, `to_model`, `from_effort`, `to_effort`, `switched`, `model_apply_failed`, `provider_error`, `cache_state`, `cold_reason`, `estimates` (`stay_next_usd`, `switch_next_usd`, horizon fields), `actual_usage` (`cacheRead`, `cacheWrite`, `uncached_input`, `output`, `actual_cost_usd`, `latency_ms`, `cache_hit_rate`, `unexpected_cache_miss`), `observed_request_model`, `state_model_id`, `state_total_tokens`, plus `engine_input` and `engine_output`.
- `task_summary`: `model_mix`, `total_switches`, `total_cost`, `cache_hit_rate`, `estimated_pinned_config_a_usd`, `pinned_model`, `task_outcome`.

`unexpected_cache_miss` is true only when the turn was predicted warm, `cacheRead` is 0, and the previous anchor is above 1000 tokens (`reconcileActualUsage` in `src/core/economics.ts`).

A provider turn with `stopReason === "error"` or `totalTokens === 0` sets `provider_error: true` and does not replace `state_model_id` or `state_total_tokens`.

Hooks that feed the trace (`src/index.ts`): `session_start`, `before_agent_start`, `tool_call`, `tool_result`, `session_compact`, `turn_start`, `before_provider_request` (read-only, returns `undefined`), `turn_end`, `agent_settled`. `turn_start` calls `await pi.setModel` and only then `pi.setThinkingLevel`.
