import type { CacheState } from "../core/types.js";
import type { DecisionTrace, TaskSummary } from "../trace/writer.js";

const RULE_TEXT: Record<string, string> = {
  KILL_SWITCH_ACTIVE: "the kill switch forced the pinned model",
  PATH_FLOOR_ENFORCED: "a path floor raised the selection",
  BUDGET_EXCEEDED_FLOOR_HELD: "the task budget was exceeded and the path floor was held",
  BUDGET_CEILING_HIT: "the task budget blocked a step up",
  SIGNAL_STEP_UP: "failures, repeated edits, or a stall stepped the selection up",
  ENGINE_LOW_CONFIDENCE: "the engine was unsure, so the current selection stayed",
  COOLDOWN_OR_CACHE_GATE: "a cooldown or a warm cache blocked the switch",
  ENGINE_ACCEPTED: "the engine suggestion was accepted",
};

function money(usd: number): string {
  const abs = Math.abs(usd);
  if (abs > 0 && abs < 0.001) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(3)}`;
}

function tokens(count: number): string {
  if (count >= 1000) {
    const thousands = count / 1000;
    const rounded = thousands >= 10 ? Math.round(thousands).toString() : (Math.round(thousands * 10) / 10).toString();
    return `${rounded}k`;
  }
  return String(Math.round(count));
}

export function formatTurnStatus(input: {
  turnIndex: number;
  switched: boolean;
  modelId: string;
  effort: string;
  rule: string;
  cacheState: CacheState;
  cachedTokens: number;
  stayNextUsd: number;
  switchNextUsd: number;
}): string {
  const verb = input.switched ? "SWITCH" : "STAY";
  return `[route t${input.turnIndex}] ${verb} ${input.modelId} (${input.effort}) | rule=${input.rule} | ${input.cacheState} ${tokens(input.cachedTokens)} (${money(input.stayNextUsd)} stay vs ${money(input.switchNextUsd)} switch)`;
}

function ruleText(rule: string): string {
  return RULE_TEXT[rule] ?? rule;
}

/** Plain-English list of the last `count` decisions. Default is 5. */
export function formatRouteHistory(decisions: readonly DecisionTrace[], count = 5): string {
  const take = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 5;
  const recent = decisions.slice(-take);
  if (recent.length === 0) return "No routing decisions yet.";
  const lines = recent.map((decision) => {
    const where = decision.routing_level === "subtask" ? "Sub-task" : `Turn ${decision.turn_index ?? "?"}`;
    const move = decision.switched
      ? `switched from ${decision.from_model} (${decision.from_effort}) to ${decision.to_model} (${decision.to_effort})`
      : `stayed on ${decision.to_model} (${decision.to_effort})`;
    const apply = decision.model_apply_failed ? " Pi kept the previous model because the switch was rejected." : "";
    return `${where}: ${move}. ${ruleText(decision.policy_rule_fired)}. Floor tier ${decision.floor_tier}.${apply}`;
  });
  return [`Last ${recent.length} routing decision${recent.length === 1 ? "" : "s"}:`, ...lines].join("\n");
}

/** End-of-task receipt. Config A is labeled `(estimate)` because it was not a second run. */
export function formatReceipt(summary: TaskSummary): string {
  const mix =
    Object.entries(summary.model_mix)
      .map(([model, count]) => `${model} × ${count}`)
      .join(", ") || "(none)";
  const cost = summary.total_cost;
  const hit = `${(summary.cache_hit_rate * 100).toFixed(1)}%`;
  return [
    "End-of-task receipt",
    `Models: ${mix}`,
    `Switches: ${summary.total_switches}`,
    `Cache hit rate: ${hit}`,
    `Cost: cached ${money(cost.cached_usd)} | uncached+write ${money(cost.uncached_and_write_usd)} | output ${money(cost.output_usd)} | total ${money(cost.total_usd)}`,
    `Config A pinned ${summary.pinned_model}: ${money(summary.estimated_pinned_config_a_usd)} (estimate)`,
    `Outcome: ${summary.task_outcome}`,
  ].join("\n");
}
