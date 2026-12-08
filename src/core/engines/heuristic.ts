import { effortRank, type EngineSuggestion, type ThinkingLevel } from "../types.js";
import type { DecisionEngine, EngineInput } from "./interface.js";

const HIGH: ThinkingLevel = "high";

/**
 * Feature router. It never reads `last_message_snippet`, so prompt text cannot
 * change the suggestion.
 */
export class HeuristicFeatureEngine implements DecisionEngine {
  readonly id = "heuristic-v1";

  suggest(input: EngineInput): Promise<EngineSuggestion> {
    return Promise.resolve(this.suggestSync(input));
  }

  private suggestSync(input: EngineInput): EngineSuggestion {
    if (input.routing_level === "subtask") {
      if (input.subtask_kind === "search" || input.subtask_kind === "summarize") {
        return advice(1, "low", 0.92, "subtask_search_or_summarize");
      }
      if (input.subtask_kind === "edit") {
        return advice(2, "medium", 0.8, "subtask_edit");
      }
    }

    if (input.turn_index === 1 && input.cache_state === "cold") {
      return advice(2, "medium", 0.75, "turn1_cold_start");
    }

    const failureOrStall =
      input.signals.consecutive_tool_failures > 0 ||
      input.signals.repeated_same_file_edits > 0 ||
      input.signals.stalled_turns_no_progress > 0;
    if (failureOrStall) {
      if (effortRank(input.current_effort) < effortRank(HIGH)) {
        return advice(input.current_tier, HIGH, 0.95, "failure_effort_bump");
      }
      return advice(3, HIGH, 0.95, "failure_tier_up");
    }

    const readOnlyOrClean = input.signals.read_only_streak || input.signals.consecutive_clean_turns >= 2;
    if (readOnlyOrClean) {
      if (input.cache_state === "cold") {
        return advice(1, "low", 0.82, "clean_cold_tier_down");
      }
      return advice(input.current_tier, "low", 0.82, "clean_warm_effort_down");
    }

    return advice(input.current_tier, input.current_effort, 0.6, "stay");
  }
}

function advice(tier: number, effort: ThinkingLevel, confidence: number, rationale: string): EngineSuggestion {
  return {
    recommended_tier: tier,
    recommended_effort: effort,
    confidence,
    rationale,
  };
}
