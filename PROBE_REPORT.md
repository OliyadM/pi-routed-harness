# Probe report

## Secret hygiene

- `gemini-api-key.txt` and `openrouter_api_key` are deleted.
- `.env` exists and is ignored (`.gitignore` line `.env`). `.gitignore` also has `.env.*`, `*api-key*`, `*api_key*`, and `probes/tmp/`.
- This directory was not a git repository, so `git init` was run only so `git status` could be checked. Nothing is committed and nothing is staged. `git ls-files` is empty. `git status` does not list `.env` or either key file.

## Models and command

Pi 1.8.0 registry ids that were sent to a provider:

- `google/gemini-2.5-flash-lite` (payload model `gemini-2.5-flash-lite`). This call succeeded. It is the Probe A start model and the only Probe B model.
- `google/gemini-2.5-flash` (payload model `gemini-2.5-flash`). Probe A turn 2. Google returned HTTP 404: `models/gemini-2.5-flash` is no longer available to new users.
- `openrouter/google/gemma-4-26b-a4b-it:free` (payload model `google/gemma-4-26b-a4b-it:free`). First Probe A switch target. OpenRouter returned HTTP 429 (upstream rate limit). That trace is `probes/traces/probe-switch-openrouter.jsonl`. The floor was then pointed at `google/gemini-2.5-flash`, and `probes/traces/probe-switch.jsonl` is that second run.

Router input prices in `probes/probe-policy.yaml` are 0.10 for flash-lite and 0.31 for the other two models. 0.30 does not pass the policy check `max >= min * 3` in floating point, so the first attempt never started the router.

Env names passed from `.env` (values not recorded): `GEMINI_API_KEY`, `OPENROUTER_API_KEY`. Also set: `PI_ROUTER_POLICY=./probes/probe-policy.yaml`, `PI_ROUTER_TRACE_DIR=./probes/traces`, `PI_ROUTER_ENGINE=heuristic`, `PI_SKIP_VERSION_CHECK=1`, and `PI_ROUTER_TASK_ID` of `probe-switch` or `probe-cache`.

```text
node node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js --print --mode json --no-session --approve --no-extensions -e ./src/index.ts --tools read --model google/gemini-2.5-flash-lite --thinking low -- "<prompt>"
```

Probe B used the same command and piped `probes/tmp/blob.txt` on stdin (user message about 28,229 characters; turn 1 reported 14,696 input tokens).

## Sanitized traces

`probes/traces/probe-switch.jsonl`:

```jsonl
{"record_type":"decision","turn_index":1,"policy_rule_fired":"ENGINE_LOW_CONFIDENCE","from_model":"google/gemini-2.5-flash-lite","to_model":"google/gemini-2.5-flash-lite","from_effort":"low","to_effort":"low","switched":false,"model_apply_failed":false,"observed_request_model":"gemini-2.5-flash-lite","estimates":{"stay_next_usd":0,"switch_next_usd":0,"stay_horizon_usd":0,"switch_horizon_usd":0},"actual_usage":{"cacheRead":0,"cacheWrite":0,"uncached_input":680,"output":190,"actual_cost_usd":0.000144,"latency_ms":2226,"cache_hit_rate":0,"unexpected_cache_miss":false}}
{"record_type":"decision","turn_index":2,"policy_rule_fired":"PATH_FLOOR_ENFORCED","from_model":"google/gemini-2.5-flash-lite","to_model":"google/gemini-2.5-flash","from_effort":"low","to_effort":"low","switched":true,"model_apply_failed":false,"observed_request_model":"gemini-2.5-flash","estimates":{"stay_next_usd":0.0000847,"switch_next_usd":0.000475,"stay_horizon_usd":0.0002609,"switch_horizon_usd":0.0014976},"actual_usage":{"cacheRead":0,"cacheWrite":0,"uncached_input":0,"output":0,"actual_cost_usd":0,"latency_ms":264,"cache_hit_rate":0,"unexpected_cache_miss":false}}
```

Turn 2 `actual_usage` is zeros because the provider rejected the call (HTTP 404) before any tokens. The assistant message for that turn is `model: gemini-2.5-flash`, `stop: error`.

The earlier OpenRouter run, turn 2 only (`probes/traces/probe-switch-openrouter.jsonl`):

```jsonl
{"record_type":"decision","turn_index":2,"policy_rule_fired":"PATH_FLOOR_ENFORCED","from_model":"google/gemini-2.5-flash-lite","to_model":"openrouter/google/gemma-4-26b-a4b-it:free","from_effort":"low","to_effort":"low","switched":true,"model_apply_failed":false,"observed_request_model":"google/gemma-4-26b-a4b-it:free","estimates":{"stay_next_usd":0.00006051000000000001,"switch_next_usd":0.000052400000000000007,"stay_horizon_usd":0.00018833,"switch_horizon_usd":0.00022626},"actual_usage":{"cacheRead":0,"cacheWrite":0,"uncached_input":0,"output":0,"actual_cost_usd":0,"latency_ms":654,"cache_hit_rate":0,"unexpected_cache_miss":false}}
```

`probes/traces/probe-cache.jsonl`:

```jsonl
{"record_type":"decision","turn_index":1,"policy_rule_fired":"ENGINE_LOW_CONFIDENCE","from_model":"google/gemini-2.5-flash-lite","to_model":"google/gemini-2.5-flash-lite","from_effort":"low","to_effort":"low","switched":false,"model_apply_failed":false,"observed_request_model":"gemini-2.5-flash-lite","cache_state":"cold","estimates":{"stay_next_usd":0,"switch_next_usd":0,"stay_horizon_usd":0,"switch_horizon_usd":0},"actual_usage":{"cacheRead":0,"cacheWrite":0,"uncached_input":14696,"output":141,"actual_cost_usd":0.0015260000000000002,"latency_ms":2330,"cache_hit_rate":0,"unexpected_cache_miss":false}}
{"record_type":"decision","turn_index":2,"policy_rule_fired":"SIGNAL_STEP_UP","from_model":"google/gemini-2.5-flash-lite","to_model":"google/gemini-2.5-flash-lite","from_effort":"low","to_effort":"high","switched":false,"model_apply_failed":false,"observed_request_model":"gemini-2.5-flash-lite","cache_state":"warm","estimates":{"stay_next_usd":0.00020477,"switch_next_usd":0.00020477,"stay_horizon_usd":0.0007612700000000001,"switch_horizon_usd":0.0007612700000000001},"actual_usage":{"cacheRead":0,"cacheWrite":0,"uncached_input":15053,"output":1,"actual_cost_usd":0.0015057000000000002,"latency_ms":560,"cache_hit_rate":0,"unexpected_cache_miss":true}}
```

Provider usage objects on the assistant messages (`cost.totalFromProvider` is false, so the dollar cost is Pi's catalog price of those token counts):

- Turn 1, thinking `low`: `input` 14696, `output` 141, `cacheRead` 0, `cacheWrite` 0, `reasoning` 119, `cost.total` 0.001526.
- Turn 2, thinking `high`, same model: `input` 15053, `output` 1, `cacheRead` 0, `cacheWrite` 0, `reasoning` 0, `cost.total` 0.0015057.

## Answers

(a) Yes. `pi.setModel` took effect on the very next LLM call. In `probe-switch.jsonl`, turn 1 `observed_request_model` is `gemini-2.5-flash-lite` and turn 2, the same turn as `PATH_FLOOR_ENFORCED`, is `gemini-2.5-flash`. There is no turn 3. The OpenRouter attempt showed the same timing: turn 2 `observed_request_model` was already `google/gemma-4-26b-a4b-it:free`.

(b) Google reported `cacheRead` 0 and `cacheWrite` 0 on both Probe B turns. Turn 1 was cold at `low` (14,696 input tokens). Turn 2 stayed on `gemini-2.5-flash-lite`, moved to `high`, and was still fully uncached (15,053 input tokens, `cacheRead` 0, `cacheWrite` 0). The router had marked that turn warm, so `unexpected_cache_miss` is true. The effort bump did not create a cache read or a cache write.
