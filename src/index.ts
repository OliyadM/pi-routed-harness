/**
 * Pi extension entry. `before_provider_request` is read-only and returns `undefined`.
 * Model changes call `await pi.setModel(model)` and only then `pi.setThinkingLevel(effort)`.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { RouterRuntime, type InstallOptions } from "./plugin/session.js";
import { registerDelegateTool } from "./subtask/delegate.js";

export const PACKAGE_NAME = "pi-routed-harness";

export {
  CacheStateTracker,
  estimateSwitchEconomics,
  explainCache,
  priceUsage,
  reconcileActualUsage,
} from "./core/economics.js";
export type { SwitchEconomics, UsageReconciliation } from "./core/economics.js";
export { HeuristicFeatureEngine } from "./core/engines/heuristic.js";
export { HostedRouterEngine } from "./core/engines/hosted.js";
export type { DecisionEngine, EngineInput, EngineSuggestion } from "./core/engines/interface.js";
export { loadPolicy, matchPathFloors, parsePolicyConfig, evaluatePolicy } from "./core/policy.js";
export { RouteCoordinator } from "./core/router.js";
export type {
  CacheState,
  DecisionRecord,
  PolicyConfig,
  PolicyRuleId,
  ThinkingLevel,
  UsageSnapshot,
} from "./core/types.js";
export type { InstallOptions } from "./plugin/session.js";

export function installPiRouter(pi: ExtensionAPI, options: InstallOptions = {}): void {
  const runtime = new RouterRuntime(pi, options);

  pi.on("before_agent_start", (event) => {
    runtime.onBeforeAgentStart(event);
  });
  pi.on("session_start", (event, ctx) => runtime.onSessionStart(event, ctx));
  pi.on("tool_call", (event) => {
    runtime.onToolCall(event);
  });
  pi.on("tool_result", (event) => {
    runtime.onToolResult(event);
  });
  pi.on("session_compact", () => {
    runtime.onCompact();
  });
  pi.on("turn_start", (event, ctx) => runtime.onTurnStart(event, ctx));
  pi.on("before_provider_request", (event) => {
    runtime.onBeforeProviderRequest(event.payload);
    return undefined;
  });
  pi.on("turn_end", (event) => runtime.onTurnEnd(event));
  pi.on("agent_settled", (event, ctx) => runtime.onAgentSettled(event, ctx));

  pi.registerCommand("route", {
    description: "Show recent routing decisions, or turn routing off, on, or switch engine",
    handler: (args, ctx) => runtime.onRouteCommand(args, ctx),
  });
  registerDelegateTool(pi, runtime, runtime.childRunner);
}

export default function (pi: ExtensionAPI): void {
  installPiRouter(pi);
}
