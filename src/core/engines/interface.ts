import type { CacheState, EngineSuggestion, RoutingLevel, ThinkingLevel } from "../types.js";

export type { EngineSuggestion } from "../types.js";

export type SubtaskKind = "search" | "summarize" | "edit" | "other";

export interface EngineSignals {
  consecutive_tool_failures: number;
  repeated_same_file_edits: number;
  stalled_turns_no_progress: number;
  consecutive_clean_turns: number;
  read_only_streak: boolean;
}

/**
 * Features the engine may read. `last_message_snippet` is untrusted text.
 * A local engine must not branch on it.
 */
export interface EngineInput {
  routing_level: RoutingLevel;
  subtask_kind?: SubtaskKind;
  current_tier: number;
  current_effort: ThinkingLevel;
  current_model_id: string;
  cache_state: CacheState;
  turn_index: number;
  last_message_snippet: string;
  signals: EngineSignals;
  touched_paths: string[];
}

export interface DecisionEngine {
  readonly id: string;
  suggest(input: EngineInput): Promise<EngineSuggestion>;
}
