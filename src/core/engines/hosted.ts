import { z } from "zod";
import { THINKING_LEVELS, type EngineSuggestion } from "../types.js";
import type { DecisionEngine, EngineInput } from "./interface.js";

export type HostedRouterMode = "jev" | "fast-llm";

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface HostedRouterOptions {
  mode: HostedRouterMode;
  endpoint: string;
  fetchImpl?: FetchLike;
  /** Defaults to 1500. Tests can shorten it; production uses the default. */
  timeoutMs?: number;
  apiKey?: string;
}

const suggestionSchema = z
  .object({
    recommended_tier: z.number().int().positive(),
    recommended_effort: z.enum(THINKING_LEVELS),
    confidence: z.number().finite().min(0).max(1),
    rationale: z.string().min(1),
  })
  .strict();

/**
 * Remote advisor. Network, timeout, and parse failures become a zero-confidence
 * "stay" suggestion. This method does not throw.
 */
export class HostedRouterEngine implements DecisionEngine {
  readonly id = "hosted-v1";
  readonly mode: HostedRouterMode;
  readonly endpoint: string;
  readonly timeoutMs: number;
  private readonly fetchImpl: FetchLike;
  private readonly apiKey: string | undefined;

  constructor(options: HostedRouterOptions) {
    this.mode = options.mode;
    this.endpoint = options.endpoint;
    this.timeoutMs = options.timeoutMs ?? 1500;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.apiKey = options.apiKey;
  }

  async suggest(input: EngineInput): Promise<EngineSuggestion> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        "x-pi-router-mode": this.mode,
      };
      if (this.apiKey !== undefined) headers.authorization = `Bearer ${this.apiKey}`;
      const response = await this.fetchImpl(this.endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(requestBody(this.mode, input)),
        signal: controller.signal,
      });
      if (!response.ok) return fallback(input);
      const text = await response.text();
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        return fallback(input);
      }
      const parsed = suggestionSchema.safeParse(json);
      if (!parsed.success) return fallback(input);
      return parsed.data;
    } catch {
      return fallback(input);
    } finally {
      clearTimeout(timer);
    }
  }
}

function requestBody(mode: HostedRouterMode, input: EngineInput): Record<string, unknown> {
  return {
    mode,
    routing_level: input.routing_level,
    subtask_kind: input.subtask_kind ?? null,
    current_tier: input.current_tier,
    current_effort: input.current_effort,
    current_model_id: input.current_model_id,
    cache_state: input.cache_state,
    turn_index: input.turn_index,
    signals: input.signals,
    touched_paths: input.touched_paths,
  };
}

function fallback(input: EngineInput): EngineSuggestion {
  return {
    recommended_tier: input.current_tier,
    recommended_effort: input.current_effort,
    confidence: 0,
    rationale: "hosted_engine_fallback",
  };
}
