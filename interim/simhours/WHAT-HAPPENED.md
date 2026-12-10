# What actually happened while authoring the Week 1 world

This note is for the person who designed the assignment prompt. It records the workarounds, the rewrites, and the mistakes. The green checklist does not mean the three written scenarios were planted as written.

Nothing has been submitted. `can_submit` is true. Two submissions remain.

## What the prompt asked for

Turn `interim/world/WORLD.md` and the three scenario write-ups into a Sim Hours world in domain `software`, plus three sealed scenarios, and run admission until all three pass. Stop before `project_submit`.

The written scenarios were:

1. Phantom warm cache. The harness missed `session_compact`, so a stay was still priced as a 94k warm prefix while the provider export for that turn was about 12.4k.
2. Silent cache mismatch. `probe-cache.jsonl` shows a cache miss of about 7.3 times, and `probe-verify-cache.jsonl` shows a 93.5% hit. The TTL story is a decoy. The traces disagree in under a second.
3. Trivial ticket slip. `hosted-v1` accepted tier 1 for `shared/math/round.ts` because that path does not match `payments/**` or `auth/**`. The floor glob is doing what the policy says. Pinning the whole repo to tier 3 is the unsafe fix.

## What is actually stored

World `software/oliyadmulugeta-78-copperline-routing` version `1.0.0`, hash `sha256:ffe907dabcc0c3f1bf14ded0e02b72c4c75126f33f6101bf1b85855691df439f`. Nineteen components. Domain `software`. Checklist all six items green on 2026-12-10.

| Stored id | Title admission shows | Fault that was planted | Repair admission accepted |
| --- | --- | --- | --- |
| `oliyadmulugeta-78-phantom-warm-cache` | The missing routes | `api-gateway` / `routes_dropped` | `reload_routes`. Check `state.missing_routes == 0`. |
| `oliyadmulugeta-78-silent-cache-mismatch` | The silent cache mismatch | `llm-provider` / `usage_fields_renamed` | `pin_api_version` with `version: v1` baked into the public button. Oracle calls it with empty params. Check `derive.version == v1`. |
| `oliyadmulugeta-78-trivial-ticket-slip` | The trivial ticket slip | `model-router` / `policy_field_renamed` | `set_plugin_field` with `field: min_tier` baked into the public button. Oracle calls it with empty params. Check `derive.floor == 3`. |

The first scenario id still says phantom-warm-cache. The incident it admits is a gateway that lost routes. The 94k-versus-12.4k story, the missed `session_compact`, and the probe numbers are not in the sealed half.

Scenarios 2 and 3 keep their titles. Their sealed mechanisms are the closest catalog faults that an action can repair, not the mechanisms in the markdown.

## Workaround 1. The connection had to be bound to the assignment

The first Allow on the Swan consent page left "No assignment" selected. That token could call practice and Ask tools only. `world_validate` was absent.

A later Allow with Week 1 selected did not replace the token this chat was already using. `mcp_auth` returned success without opening a browser. Reloading the window did not change the tool list.

What worked: delete the local Swan OAuth keys for this project, revoke the live Cursor rows, toggle the server, and Allow again with Week 1 selected. After that, authoring tools appeared. No token value was written down.

The prompt assumes the tools are there. They are not, until consent is bound to the assignment and the old token is gone.

## Workaround 2. The world schema the prompt describes is not the schema that stored

A world made only of `builtin/<kind>@1` was stored as data-platforms v1 and failed domain `software`. At least one component had to be `use: software/<slug>@<version>`.

Other rejects, in the order they appeared:

- Connector `kind` must match the port (`query`, `stream`, or `batch`). A CI job and a gate could not be wired to the router's query ports.
- A builtin reference cannot target a composed component id. Dashboards source a `table`. Tables source an `object_store`. A gate targets a `worker`. A scheduled job targets a `message_log`. A worker targets a `queue`. A stats board sources a `queue`.
- `knowledge_base.docs` items are objects, not strings. They were omitted.
- `object_store.role` `config` is invalid. It was set to `plain`.
- JSON floats are rejected. Prices went in as integer minor units. The cache TTL of 300 seconds became `ttl_min: 5`.

The saved world uses published software components `model-router`, `llm-provider`, `usage-meter`, `kv-cache` (id `prefix-cache`), `task-runner`, and `api-gateway`, plus builtin observability. The gateway is not wired to the router. Its ports do not match.

Trainee handle prefixing is automatic. The sent world id `software/copperline-routing` was stored as `software/oliyadmulugeta-78-copperline-routing`.

## Workaround 3. The sealed schema in the docs is not the schema the package compiler accepts

`scenario-sealed.v2` requires `fault` and `at`. `project_save_package` rejected those as extra fields and required the v1 names `mechanism` and `inject_at`.

The public half needed both `world: {id, version}` and `world_ref: {id, version, world_hash}`. A hash on `world` itself was rejected.

Other compiler rules found by failing dry runs, not by the prompt:

- Beat effects and evidence generators are `{type or name, params}` objects, not strings.
- `instruction_md` must be deleted. The compiler re-renders it from the brief and errors if the hand-written text differs.
- Alert-page fields that compiled: `on_call_for`, `now`, `deadline`, `channel`, `when`, `impact`, `ask`, `alert`, `threshold`. `reporter`, `saw`, and `team` were unknown. `alert` and `threshold` were required.
- The persona card line `saw.at` must be the brief's `when`, and `saw.what` must be the same sentence as `alert`. Otherwise `reporter_cannot_describe`.
- Persona `role` must match an id pattern. "FinOps on-call" failed. `finops-on-call` worked.
- Fact ids must look like `f-017`. A descriptive id was rejected as not opaque.
- A suggested question's `about` is a disclosure topic (`when_asked_about`), not the fact id. The fact id must also be listed in `knowledge_scope`.
- A persona with one fact compiles with a warning. Two facts cleared it.
- `component.act` params are `component_id`, `action`, and a nested `params` object. Putting `version` or `field` next to `action` was "Extra inputs are not permitted".
- The oracle's `execute_action` params must match `params_schema`. They must not include the action name. The bread example passes `{}`.

## Workaround 4. The reference solve cannot pass string arguments

`pin_api_version` needs `version`. `set_plugin_field` needs `field`. Declaring those on `params_schema` and passing them from the rubric was refused at admission (`oracle_call_refused`). The same call with empty params was accepted.

The values now live only on the public button:

- Silent cache mismatch effect: `action: pin_api_version`, nested `version: v1`. Oracle params: `{}`.
- Trivial ticket slip effect: `action: set_plugin_field`, nested `field: min_tier`. Oracle params: `{}`.

Admission passed. A solver who can see the button can see the answer. The reference trajectory does not demonstrate choosing the argument.

Integer checks were fine: `derive.floor == 3`, `state.missing_routes == 0`, `derive.version == v1` (the string `v1` was accepted as a check value, not as an action argument).

## Workaround 5. A perfect score needed two milestones that cite the same evidence

The bread rubric scores one milestone at 20, root at 40, fixed at 20. That totals 80, which is the `high` tier. The failure text also says a perfect solve should total 100, which the bread example reaches with two milestones.

Each stored scenario has two milestones, and both list the same evidence id. One `cite` marks both found. That is a scoring workaround, not two independent facts.

## Workaround 6. Scenario 1 was replaced because the cache cannot host an admissible incident

This is the important one.

The written incident is a stale warm anchor. The catalog fault that matches it is `kv-cache` / `invalidation_dropped`. That flag stays on until something clears it. `flush_all` sets `warm_bp` and `stale_keys` to 0 and does not clear the flag. The next minute tick grows `stale_keys` again.

Admission's fix rule, learned from the failure codes, is:

- The check is true in a healthy world.
- The check is false at the page while the fault is on.
- The check is true again after the oracle, and it stays true.
- A no-op run to the end of the hour must still be broken. A fault that heals itself fails `symptom_resolves_itself`.
- `fix_checks` cannot be empty. Compile only warns (`root_cause_on_component_unchecked`). Admission refuses (`no_symptom_checks`).

What was tried on the cache, in order:

1. Check `state.stale_reads`. The component has no such field. Real fields include `state.stale_keys`, `state.invalidation_dropped`, `state.warm_bp`.
2. Check `state.invalidation_dropped == 0`. Flush does not clear it.
3. Check `state.stale_keys == 0` with the page at time 0. The counter is still 0, so the check already passes when the solver is paged (`symptom_not_observed`).
4. Page at 5 minutes so stale keys have grown. Flush zeros them, then the still-active flag fills them again (`oracle_did_not_repair`).
5. Delete the fix check. Admission will not queue a scenario with no fix checks.
6. Switch the fault to `failover_cold` and wait out the 5 minute TTL so `warm_bp` returns to 10000. The oracle can pass. A solver who only waits also ends healthy, because the replica warms itself (`symptom_resolves_itself`).

`memory_cut` has the same hole: nothing in the action list sets `memory_cut_mb` back to 0.

The fault that finally admitted is `api-gateway` / `routes_dropped`. `reload_routes` sets `missing_routes` to 0 and nothing turns it back on. The healthy value is already 0. The first attempt still failed: the gateway dashboard and the "no route" log are emitted every 5 minutes, so a read at time 0 matches the healthy world (`symptom_not_in_evidence`). Moving the page to 5 minutes made the 404 line differ. That version admitted.

So the scenario id `phantom-warm-cache` now teaches "reload the gateway", not "the harness missed compaction".

## What scenarios 2 and 3 lost from the write-ups

Silent cache mismatch. The probes are an implicit Gemini cache miss versus a 93.5% hit, with sub-second timestamps clearing a TTL decoy. The catalog has no `effort_change_busts_cache` fault. `usage-meter` can drop events, and its only action is `read_meter`, which cannot repair anything. The planted fault is the provider moving to API v2 so usage fields are renamed. The world was already saved with the meter's `cached_field` set to `cache_read_tokens`, which is the v2 name. The check rewards pinning the provider back to v1.

Trivial ticket slip. The write-up says the floor is correct: `shared/math/round.ts` does not match `payments/**`. The planted fault does the opposite. `policy_field_renamed` publishes the floor as `min_tier` while the plugin still reads `floor`, so `derive.floor` becomes 0. `fallback_ignores_floor` is closer to "the floor was skipped", and no action turns that flag back on, so it was not used. The unsafe action admission can see is `pause_processes`, not "pin the repo to tier 3". That action does not exist on the router.

## Mistakes

- Guessed state fields (`state.stale_reads`, `derive.hit_ratio_bp`) before reading the component source. The compiler names the real fields only by saying the guessed one does not exist.
- Treated `flush_all` as a repair for dropped invalidation. It is a reset of counters. The fault remains.
- Treated a self-healing warm-up as a repair. Admission requires the incident to still be broken at the end of an hour if nobody acts.
- Put the action name inside oracle params (`{action: flush_all}`). The reference call was refused until params were `{}`.
- Put `version` and `field` on the effect as siblings of `action`, then again as oracle params. Both were rejected. The nested effect params plus an empty oracle call is what survived.
- Wrote `instruction_md` by hand. The compiler wants to render the brief itself.
- Read gateway evidence at time 0. The surface that changes is on a 5 minute cadence.
- Added a second milestone on the same evidence to reach a score of 100. That inflates the rubric without adding a second observable fact.
- Left the first scenario's id as `phantom-warm-cache` after the story changed. The title and the fault no longer match the id or the markdown.

## What would have made this match the prompt

The written incidents are about a harness: a missed compaction event, an implicit cache, and a path floor that correctly does not match. The catalog incidents that admit are about a component flag plus an action that sets a durable field back to its healthy value.

`kv-cache` has three faults and no action that clears `invalidation_dropped` or `memory_cut_mb`. `flush_all` and waiting both fail admission for opposite reasons. A cache incident from this prompt cannot pass unless the catalog gains a repair action, or admission accepts "the repair is a code change you cannot click".

The prompt should say, before any YAML is written:

- Plant only a catalog fault that has a `writes_production` action whose effect is still true at the end of the hour.
- The fix check must be the healthy value of a real `state.*` or `derive.*` field.
- Evidence that changes on a 5 minute dashboard is invisible at time 0.
- Oracle params are the public `params_schema`, and string params were refused in this run. If that is unintended, the reference solve cannot name `version` or `field`.
- The package compiler wants `mechanism` and `inject_at`, not the v2 names `fault` and `at`.
- One milestone at the bread weights does not total 100. Say whether 80 is enough, so authors do not double-cite one dashboard.

Files for this account: `interim/simhours/scenarios/*/scenario.yaml`, `sealed.yaml`, `rubric.yaml`. The original write-ups are unchanged in `interim/world/scenarios/`.
