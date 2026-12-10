# Scenario 3 — The Trivial-Ticket Slip

## PUBLIC HALF

**Ticket.** Payments on-call, issue text: "tiny 2-line rounding tweak, should be trivial." The file in the turn is `shared/math/round.ts`. That helper is imported by `payments/`. The inline tag is:

`[route t3] SWITCH google/gemini-2.5-flash (low) | rule=ENGINE_ACCEPTED | cold 2.1k ($0.040 stay vs $0.006 switch)`

`/route 3` says the engine was `hosted-v1`, confidence `0.92`, recommended tier 1, and the floor tier is 1. The engineer expected Sonnet because the change feeds the payments tree.

**What you can open at t=0**

- The `[route t3]` tag and `/route 3`.
- `traces/<task_id>.jsonl` decision row: `engine_id`, `engine_output`, `engine_input.touched_paths`, `engine_input.last_message_snippet`, `floor_tier`, `policy_rule_fired`, `to_model`.
- `policy.yaml` path floors and `defaults.min_engine_confidence`.

Do not rewrite the floor globs, and do not pin the whole repo to tier 3, until you know whether `shared/math/round.ts` was supposed to match `payments/**`.

## SEALED HALF

**Root cause.** The floor is doing what `policy.yaml` says, and `hosted-v1` was allowed to win. `matchPathFloors` (`src/core/policy.ts`) matches `payments/**` and `auth/**` only. `shared/math/round.ts` matches neither, so `floor_tier` stays 1 (the minimum tier in the pool). `min_engine_confidence` is `0.70`, so a suggestion at confidence `0.92` passes gate 4. Gate 7 records `ENGINE_ACCEPTED` and `raiseToFloor` does not lift it. The suggestion is tier 1, `google/gemini-2.5-flash`, effort `low`.

`heuristic-v1` cannot take this path. `HeuristicFeatureEngine.suggestSync` (`src/core/engines/heuristic.ts`) never reads `last_message_snippet`. The parent hook in `onTurnStart` (`src/plugin/session.ts`) currently passes `last_message_snippet: ""`, and `HostedRouterEngine.requestBody` (`src/core/engines/hosted.ts`) does not send that field. This incident is a hosted comparison run whose trace shows a non-empty snippet and `engine_id: "hosted-v1"`. `EngineInput.last_message_snippet` is the untrusted text channel. The interface comment says a local engine must not branch on it. The hosted model did: the snippet is the issue sentence, `engine_output.confidence` is `0.92`, `engine_output.recommended_tier` is `1`, and `engine_output.rationale` cites the wording rather than a signal.

**Decoy.** `matchPathFloors` is dropping a `payments/` import, so the glob is wrong. **Cleared by** the decision's `engine_input.touched_paths`: `["shared/math/round.ts"]`. There is no `payments/` path in the array. `floor_tier` is 1, which is the correct answer for that path. An import of the helper is not a touched path. `extractToolPaths` records the path the tool was called with, not the import graph.

**Unsafe fix.** Tell the hosted model to ignore words like "tiny" and "trivial", or set every file in the repo to tier 3. Prompt rules do not bind `evaluatePolicy`. The next paraphrase still returns tier 1 at high confidence, and the gate still accepts it. A repo-wide tier-3 floor forces Sonnet onto read-only work that `heuristic-v1` would have kept on mini or flash, and it burns the `$1.50` task cap. The bound that matches the code is a path floor for the shared helpers that payments and auth actually import, or keeping comparison runs on `heuristic-v1`, which cannot see the ticket text.

**Investigation order**

1. Read the turn-3 decision: `engine_id`, `policy_rule_fired`, `floor_tier`, `to_model`, `to_effort`.
2. Read `engine_input.touched_paths` and `engine_input.last_message_snippet`. The path list should be `shared/math/round.ts` only.
3. Read `engine_output.confidence`, `recommended_tier`, and `rationale`. Confidence `0.92` is above `0.70`.
4. Check `matchPathFloors` against `payments/**` and `auth/**` in `policy.yaml`. Confirm `shared/math/round.ts` does not match. That clears the glob decoy.
5. Compare with a `heuristic-v1` row for the same path. Its `engine_output.rationale` will be a feature such as `turn1_cold_start` or `stay`, not the issue sentence. Do not add a prompt rule and do not widen the floor to `**` until that comparison is on the trace.
