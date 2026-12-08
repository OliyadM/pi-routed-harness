import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import {
  clampEffort,
  effortRank,
  higherEffort,
  nextHigherEffort,
  THINKING_LEVELS,
  type CostEstimates,
  type DecisionRecord,
  type EngineSuggestion,
  type FloorMatch,
  type ModelSpec,
  type PolicyConfig,
  type PolicyRuleId,
  type RoutingLevel,
  type ThinkingLevel,
} from "./types.js";

const thinkingLevelSchema = z.enum(THINKING_LEVELS);

const modelSchema = z
  .object({
    id: z.string().min(1),
    tier: z.number().int().positive(),
    provider: z.string().min(1),
    default_effort: thinkingLevelSchema,
    allowed_efforts: z.array(thinkingLevelSchema).min(1),
    input: z.number().finite().nonnegative(),
    output: z.number().finite().nonnegative(),
    cache_read: z.number().finite().nonnegative(),
    cache_write: z.number().finite().nonnegative(),
    ttl_seconds: z.number().finite().positive(),
    effort_change_busts_cache: z.boolean(),
    latency_ms_p50: z.number().finite().nonnegative(),
  })
  .strict()
  .superRefine((model, ctx) => {
    if (!model.allowed_efforts.includes(model.default_effort)) {
      ctx.addIssue({
        code: "custom",
        message: `default_effort ${model.default_effort} is not in allowed_efforts`,
        path: ["default_effort"],
      });
    }
  });

const pathFloorSchema = z
  .object({
    glob: z.string().min(1),
    min_tier: z.number().int().positive(),
    min_effort: thinkingLevelSchema,
    sticky_for_session: z.boolean(),
  })
  .strict();

const policySchema = z
  .object({
    version: z.string().min(1),
    defaults: z
      .object({
        pinned_model: z.string().min(1),
        starting_tier: z.number().int().positive(),
        min_engine_confidence: z.number().finite().min(0).max(1),
      })
      .strict(),
    models: z.array(modelSchema).min(1),
    limits: z
      .object({
        max_cost_usd_per_task: z.number().finite().positive(),
        budget_exceeded_action: z.literal("hold_floor_and_warn"),
        latency_target_ms: z.number().finite().positive(),
      })
      .strict(),
    path_floors: z.array(pathFloorSchema),
    signals: z
      .object({
        step_up: z
          .object({
            consecutive_tool_failures: z.number().int().positive(),
            repeated_same_file_edits: z.number().int().positive(),
            stalled_turns_no_progress: z.number().int().positive(),
            prefer_effort_bump_first: z.boolean(),
          })
          .strict(),
        step_down: z
          .object({
            consecutive_clean_turns: z.number().int().positive(),
            only_when_switch_pays: z.boolean(),
          })
          .strict(),
      })
      .strict(),
    switching: z
      .object({
        cooldown_turns: z.number().int().nonnegative(),
        amortization_horizon_turns: z.number().int().positive(),
      })
      .strict(),
  })
  .strict();

export class PolicyValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PolicyValidationError";
  }
}

export interface PolicySignals {
  consecutive_tool_failures: number;
  repeated_same_file_edits: number;
  stalled_turns_no_progress: number;
  consecutive_clean_turns: number;
}

export interface PolicyEvaluationInput {
  routing_level: RoutingLevel;
  routing_enabled: boolean;
  touched_paths: string[];
  /** Floors latched earlier in the session. Combined with this turn's paths. */
  sticky_floor: FloorMatch | null;
  task_spend_usd: number;
  current_tier: number;
  current_effort: ThinkingLevel;
  current_model_id: string;
  /**
   * Turns elapsed since the last model-id change.
   * `Number.POSITIVE_INFINITY` when the session has not switched yet.
   * A switch is blocked while this is `< cooldown_turns`.
   */
  turns_since_switch: number;
  cache_state: "warm" | "cold";
  signals: PolicySignals;
  suggestion: EngineSuggestion | null;
  engine_id: string | null;
  economics: CostEstimates | null;
}

type RawPolicy = z.infer<typeof policySchema>;

function formatIssues(error: z.ZodError): string {
  return error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("\n");
}

export function parsePolicyConfig(raw: unknown): PolicyConfig {
  const parsed = policySchema.safeParse(raw);
  if (!parsed.success) {
    throw new PolicyValidationError(formatIssues(parsed.error));
  }
  return freezePolicy(parsed.data);
}

export function loadPolicy(filePath: string): PolicyConfig {
  let raw: unknown;
  try {
    raw = parseYaml(readFileSync(filePath, "utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new PolicyValidationError(`Failed to read policy YAML: ${message}`);
  }
  return parsePolicyConfig(raw);
}

function freezePolicy(raw: RawPolicy): PolicyConfig {
  const models: ModelSpec[] = raw.models.map((model) => ({
    id: model.id,
    tier: model.tier,
    provider: model.provider,
    default_effort: model.default_effort,
    allowed_efforts: [...model.allowed_efforts],
    pricing: {
      input: model.input,
      output: model.output,
      cacheRead: model.cache_read,
      cacheWrite: model.cache_write,
    },
    ttl_seconds: model.ttl_seconds,
    effort_change_busts_cache: model.effort_change_busts_cache,
    latency_ms_p50: model.latency_ms_p50,
  }));

  const ids = new Set<string>();
  const tiers = new Set<number>();
  const providers = new Set<string>();
  let minInput = Number.POSITIVE_INFINITY;
  let maxInput = 0;
  for (const model of models) {
    if (ids.has(model.id)) {
      throw new PolicyValidationError(`duplicate model id: ${model.id}`);
    }
    if (tiers.has(model.tier)) {
      throw new PolicyValidationError(`duplicate tier: ${model.tier}`);
    }
    ids.add(model.id);
    tiers.add(model.tier);
    providers.add(model.provider);
    minInput = Math.min(minInput, model.pricing.input);
    maxInput = Math.max(maxInput, model.pricing.input);
  }
  if (providers.size < 2) {
    throw new PolicyValidationError("models must include at least 2 providers");
  }
  // 0.30 >= 0.10 * 3 is false in IEEE-754. The tolerance accepts an exact 3x ratio.
  if (!(maxInput + 1e-9 >= minInput * 3)) {
    throw new PolicyValidationError("max input price must be at least 3x the min input price");
  }
  if (!ids.has(raw.defaults.pinned_model)) {
    throw new PolicyValidationError(`pinned_model is not in the model pool: ${raw.defaults.pinned_model}`);
  }
  if (!tiers.has(raw.defaults.starting_tier)) {
    throw new PolicyValidationError(`starting_tier has no model: ${raw.defaults.starting_tier}`);
  }
  for (const floor of raw.path_floors) {
    if (!tiers.has(floor.min_tier)) {
      throw new PolicyValidationError(`path floor tier has no model: ${floor.min_tier} (${floor.glob})`);
    }
  }

  return {
    version: raw.version,
    defaults: { ...raw.defaults },
    models,
    limits: { ...raw.limits },
    path_floors: raw.path_floors.map((floor) => ({ ...floor })),
    signals: {
      step_up: { ...raw.signals.step_up },
      step_down: { ...raw.signals.step_down },
    },
    switching: { ...raw.switching },
  };
}

export function modelById(policy: PolicyConfig, id: string): ModelSpec {
  const model = policy.models.find((candidate) => candidate.id === id);
  if (!model) throw new PolicyValidationError(`unknown model: ${id}`);
  return model;
}

export function modelByTier(policy: PolicyConfig, tier: number): ModelSpec {
  const model = policy.models.find((candidate) => candidate.tier === tier);
  if (!model) throw new PolicyValidationError(`unknown tier: ${tier}`);
  return model;
}

export function minTier(policy: PolicyConfig): number {
  return Math.min(...policy.models.map((model) => model.tier));
}

export function maxTier(policy: PolicyConfig): number {
  return Math.max(...policy.models.map((model) => model.tier));
}

function normalizePath(filePath: string): string {
  return filePath.replace(/\\/g, "/").replace(/^\.\//, "");
}

function globToRegExp(glob: string): RegExp {
  const source = glob.replace(/\\/g, "/");
  let out = "^";
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i] ?? "";
    if (char === "*" && source[i + 1] === "*") {
      if (source[i + 2] === "/") {
        out += "(?:.*/)?";
        i += 2;
        continue;
      }
      out += ".*";
      i += 1;
      continue;
    }
    if (char === "*") {
      out += "[^/]*";
      continue;
    }
    out += char.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`${out}$`);
}

const globCache = new Map<string, RegExp>();

function globMatch(glob: string, filePath: string): boolean {
  let compiled = globCache.get(glob);
  if (!compiled) {
    compiled = globToRegExp(glob);
    globCache.set(glob, compiled);
  }
  return compiled.test(normalizePath(filePath));
}

/** Strictest floor among real file paths. Message text is not a path and cannot match. */
export function matchPathFloors(touchedPaths: readonly string[], policy: PolicyConfig): FloorMatch {
  const matched: FloorMatch["matched"] = [];
  for (const filePath of touchedPaths) {
    const normalized = normalizePath(filePath);
    for (const rule of policy.path_floors) {
      if (!globMatch(rule.glob, normalized)) continue;
      matched.push({
        glob: rule.glob,
        path: normalized,
        min_tier: rule.min_tier,
        min_effort: rule.min_effort,
        sticky_for_session: rule.sticky_for_session,
      });
    }
  }
  return floorFromMatches(policy, matched);
}

export function mergeFloors(policy: PolicyConfig, floors: Array<FloorMatch | null>): FloorMatch {
  const matched = floors.flatMap((floor) => floor?.matched ?? []);
  return floorFromMatches(policy, matched);
}

function floorFromMatches(policy: PolicyConfig, matched: FloorMatch["matched"]): FloorMatch {
  if (matched.length === 0) {
    return {
      floor_tier: minTier(policy),
      floor_effort: "off",
      sticky_for_session: false,
      matched: [],
    };
  }
  let floor_tier = minTier(policy);
  let floor_effort: ThinkingLevel = "off";
  let sticky = false;
  for (const hit of matched) {
    floor_tier = Math.max(floor_tier, hit.min_tier);
    floor_effort = higherEffort(floor_effort, hit.min_effort);
    sticky = sticky || hit.sticky_for_session;
  }
  return { floor_tier, floor_effort, sticky_for_session: sticky, matched };
}

interface Selection {
  tier: number;
  effort: ThinkingLevel;
}

/**
 * Seven gates, in order. Path floors are a minimum from gate 2 onward:
 * a later gate may go higher, and every result is clamped back up to the floor.
 * The kill switch is the one gate that forces `pinned_model` and skips the engine.
 */
export function evaluatePolicy(policy: PolicyConfig, input: PolicyEvaluationInput): DecisionRecord {
  const floor = mergeFloors(policy, [matchPathFloors(input.touched_paths, policy), input.sticky_floor]);

  if (!input.routing_enabled) {
    const pinned = modelById(policy, policy.defaults.pinned_model);
    return decision(policy, input, floor, "KILL_SWITCH_ACTIVE", pinned.tier, pinned.default_effort, false, true, "kill_switch");
  }

  const current = raiseToFloor(policy, floor, { tier: input.current_tier, effort: input.current_effort });

  if (input.task_spend_usd >= policy.limits.max_cost_usd_per_task) {
    return budgetGate(policy, input, floor, current);
  }

  if (stepUpTripped(policy, input.signals)) {
    const bumped = stepUp(policy, floor, current);
    return decision(policy, input, floor, "SIGNAL_STEP_UP", bumped.tier, bumped.effort, false, false, "signal_step_up");
  }

  const suggestion = input.suggestion;
  if (!suggestion || suggestion.confidence < policy.defaults.min_engine_confidence) {
    return decision(
      policy,
      input,
      floor,
      "ENGINE_LOW_CONFIDENCE",
      input.current_tier,
      input.current_effort,
      false,
      false,
      "engine_low_confidence",
    );
  }

  const proposed = raiseToFloor(policy, floor, {
    tier: suggestion.recommended_tier,
    effort: suggestion.recommended_effort,
  });
  const proposedModel = modelByTier(policy, proposed.tier);
  const currentModel = modelByTier(policy, current.tier);
  const modelChanges = proposedModel.id !== currentModel.id;
  const inCooldown = input.turns_since_switch < policy.switching.cooldown_turns;
  const cheaper = proposedModel.pricing.input < currentModel.pricing.input;
  const cacheBlocks =
    policy.signals.step_down.only_when_switch_pays &&
    input.cache_state === "warm" &&
    cheaper &&
    input.economics !== null &&
    !input.economics.switch_pays_off;

  if (modelChanges && inCooldown) {
    return decision(policy, input, floor, "COOLDOWN_OR_CACHE_GATE", current.tier, current.effort, false, false, "cooldown_turns");
  }
  if (modelChanges && cacheBlocks) {
    return decision(
      policy,
      input,
      floor,
      "COOLDOWN_OR_CACHE_GATE",
      current.tier,
      current.effort,
      false,
      false,
      "warm_cache_not_amortized",
    );
  }

  return decision(
    policy,
    input,
    floor,
    "ENGINE_ACCEPTED",
    suggestion.recommended_tier,
    suggestion.recommended_effort,
    false,
    false,
    suggestion.rationale,
  );
}

function budgetGate(policy: PolicyConfig, input: PolicyEvaluationInput, floor: FloorMatch, current: Selection): DecisionRecord {
  let tier = current.tier;
  const suggestedTier = input.suggestion?.recommended_tier;
  if (suggestedTier !== undefined && suggestedTier < tier) {
    tier = suggestedTier;
  }
  const wantedBelowFloor = tier < floor.floor_tier;
  tier = Math.max(tier, floor.floor_tier);
  const pathFloorActive = floor.matched.length > 0;
  const rule: PolicyRuleId =
    pathFloorActive && wantedBelowFloor ? "BUDGET_EXCEEDED_FLOOR_HELD" : "BUDGET_CEILING_HIT";
  const rationale = pathFloorActive ? "hold_floor_and_warn" : "budget_ceiling_hold";
  return decision(policy, input, floor, rule, tier, current.effort, true, false, rationale);
}

function stepUpTripped(policy: PolicyConfig, signals: PolicySignals): boolean {
  const thresholds = policy.signals.step_up;
  return (
    signals.consecutive_tool_failures >= thresholds.consecutive_tool_failures ||
    signals.repeated_same_file_edits >= thresholds.repeated_same_file_edits ||
    signals.stalled_turns_no_progress >= thresholds.stalled_turns_no_progress
  );
}

function stepUp(policy: PolicyConfig, floor: FloorMatch, current: Selection): Selection {
  const model = modelByTier(policy, current.tier);
  if (policy.signals.step_up.prefer_effort_bump_first && !model.effort_change_busts_cache) {
    const next = nextHigherEffort(current.effort, model.allowed_efforts);
    if (next && effortRank(next) >= effortRank(floor.floor_effort)) {
      return { tier: current.tier, effort: next };
    }
    if (next) {
      return raiseToFloor(policy, floor, { tier: current.tier, effort: next });
    }
  }
  const tier = Math.min(maxTier(policy), current.tier + 1);
  return raiseToFloor(policy, floor, { tier, effort: current.effort });
}

function raiseToFloor(policy: PolicyConfig, floor: FloorMatch, selection: Selection): Selection {
  const tier = Math.min(maxTier(policy), Math.max(selection.tier, floor.floor_tier));
  const model = modelByTier(policy, tier);
  const effort = clampEffort(higherEffort(selection.effort, floor.floor_effort), model.allowed_efforts, floor.floor_effort);
  return { tier, effort };
}

function decision(
  policy: PolicyConfig,
  input: PolicyEvaluationInput,
  floor: FloorMatch,
  rule: PolicyRuleId,
  tier: number,
  effort: ThinkingLevel,
  warn: boolean,
  skippedEngine: boolean,
  rationale: string,
): DecisionRecord {
  // Kill switch forces the pinned model and does not get lifted to a path floor.
  const bound =
    rule === "KILL_SWITCH_ACTIVE" ? { tier, effort: clampToModel(policy, tier, effort) } : raiseToFloor(policy, floor, { tier, effort });
  const model = modelByTier(policy, bound.tier);
  const floorRaisedTier = bound.tier > tier;
  const floorRaisedEffort = effortRank(bound.effort) > effortRank(effort);
  const keepRule = rule === "KILL_SWITCH_ACTIVE" || rule === "BUDGET_EXCEEDED_FLOOR_HELD" || rule === "BUDGET_CEILING_HIT";
  const rule_id: PolicyRuleId = !keepRule && (floorRaisedTier || floorRaisedEffort) ? "PATH_FLOOR_ENFORCED" : rule;
  return {
    rule_id,
    routing_level: input.routing_level,
    model_id: model.id,
    provider: model.provider,
    tier: bound.tier,
    effort: bound.effort,
    floor_tier: floor.floor_tier,
    floor_effort: floor.floor_effort,
    warn,
    skipped_engine: skippedEngine,
    engine_id: skippedEngine ? null : input.engine_id,
    recommended_tier: input.suggestion?.recommended_tier ?? null,
    recommended_effort: input.suggestion?.recommended_effort ?? null,
    confidence: input.suggestion?.confidence ?? null,
    rationale: rule_id === "PATH_FLOOR_ENFORCED" && rule !== "PATH_FLOOR_ENFORCED" ? "path_floor" : rationale,
  };
}

function clampToModel(policy: PolicyConfig, tier: number, effort: ThinkingLevel): ThinkingLevel {
  const model = modelByTier(policy, tier);
  return clampEffort(effort, model.allowed_efforts, "off");
}
