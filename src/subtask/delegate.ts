/**
 * Level 2 sub-task delegation.
 *
 * The isolated child process follows Pi's subagent example:
 * `node_modules/@earendil-works/pi-coding-agent/examples/extensions/subagent/index.ts`
 * (`--mode json`, `-p`, `--no-session`, `--model`, `--thinking`, `--tools`, positional prompt).
 * `-ne` is Pi's `--no-extensions` short flag so the child does not load this plugin again.
 * Pi 1.8.0 has no max-turns CLI flag. The runner counts assistant `message_end`
 * events and stops the child when `max_turns` is reached.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { UsageReconciliation } from "../core/economics.js";
import type { EngineSuggestion } from "../core/engines/interface.js";
import type { DecisionRecord, ThinkingLevel, UsageSnapshot } from "../core/types.js";
import type { TurnReceipt } from "../core/router.js";
import { actualUsageFrom, buildDecisionTrace, type DecisionTrace } from "../trace/writer.js";

export const SUMMARY_CHAR_CAP = 6000;
const READ_ONLY_TOOLS = "read,grep,find,ls";
const EDIT_TOOLS = "read,grep,find,ls,edit,write";

export interface SubtaskSpec {
  subtask_type: "search" | "summarize" | "edit";
  goal: string;
  target_paths: string[];
  known_facts: string[];
  constraints: string[];
  max_turns?: number;
}

export interface ResolvedSubtask {
  subtask_type: "search" | "summarize" | "edit";
  goal: string;
  target_paths: string[];
  known_facts: string[];
  constraints: string[];
  max_turns: number;
}

export interface SubtaskDecision {
  decision: DecisionRecord;
  receipt: TurnReceipt;
  suggestion: EngineSuggestion | null;
  fromModel: string;
  fromEffort: ThinkingLevel;
  fromTier: number;
}

export interface SubtaskHost {
  readonly cwd: string;
  now(): number;
  decide(spec: ResolvedSubtask): Promise<SubtaskDecision>;
  recordUsage(usage: UsageSnapshot): UsageReconciliation;
  writeDecision(trace: DecisionTrace): Promise<void>;
  appendUsage(usage: UsageSnapshot, provider: string, modelId: string): void;
}

export interface ChildRequest {
  args: string[];
  cwd: string;
  maxTurns: number;
  signal?: AbortSignal;
}

export interface ChildResult {
  summary: string;
  usage: UsageSnapshot | null;
  model: string | null;
  exitCode: number;
  stoppedForTurnCap: boolean;
}

export type ChildRunner = (request: ChildRequest) => Promise<ChildResult>;

export interface SubtaskDetails {
  model_id: string;
  effort: string;
  floor_tier: number;
  routing_level: "subtask";
}

const DelegateParameters = Type.Object({
  subtask_type: Type.Union([Type.Literal("search"), Type.Literal("summarize"), Type.Literal("edit")]),
  goal: Type.String(),
  target_paths: Type.Array(Type.String()),
  known_facts: Type.Array(Type.String()),
  constraints: Type.Array(Type.String()),
  max_turns: Type.Optional(Type.Number()),
});

export function resolveMaxTurns(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 6;
  return Math.max(1, Math.floor(value));
}

export function toolsFor(subtaskType: ResolvedSubtask["subtask_type"]): string {
  return subtaskType === "edit" ? EDIT_TOOLS : READ_ONLY_TOOLS;
}

/** The child prompt is built only from the spec. Parent chat history is not included. */
export function buildSubtaskPrompt(spec: ResolvedSubtask): string {
  const facts = spec.known_facts.length > 0 ? spec.known_facts.map((fact) => `- ${fact}`) : ["- (none)"];
  const constraints = spec.constraints.length > 0 ? spec.constraints.map((item) => `- ${item}`) : ["- (none)"];
  const paths = spec.target_paths.length > 0 ? spec.target_paths.map((item) => `- ${item}`) : ["- (none)"];
  return [
    "You are an isolated sub-task. You have no parent conversation.",
    `Type: ${spec.subtask_type}`,
    `Goal: ${spec.goal}`,
    "Target paths:",
    ...paths,
    "Known facts:",
    ...facts,
    "Constraints:",
    ...constraints,
    `Stop after at most ${spec.max_turns} assistant turns.`,
  ].join("\n");
}

/** Flags verified from Pi 1.8.0's subagent example and `docs/cli.md`. */
export function buildChildArgs(modelId: string, effort: string, tools: string, prompt: string): string[] {
  return ["--mode", "json", "-p", "--no-session", "-ne", "--model", modelId, "--thinking", effort, "--tools", tools, prompt];
}

export function capSummary(text: string): string {
  if (text.length <= SUMMARY_CHAR_CAP) return text;
  return text.slice(0, SUMMARY_CHAR_CAP);
}

function emptyDetails(): SubtaskDetails {
  return { model_id: "", effort: "", floor_tier: 0, routing_level: "subtask" };
}

function errorResult(message: string): AgentToolResult<SubtaskDetails> {
  return {
    content: [{ type: "text", text: message }],
    details: emptyDetails(),
    isError: true,
  };
}

export async function executeSubtask(
  raw: SubtaskSpec,
  host: SubtaskHost,
  runner: ChildRunner,
  signal: AbortSignal | undefined,
): Promise<AgentToolResult<SubtaskDetails>> {
  const spec: ResolvedSubtask = {
    subtask_type: raw.subtask_type,
    goal: raw.goal,
    target_paths: raw.target_paths,
    known_facts: raw.known_facts,
    constraints: raw.constraints,
    max_turns: resolveMaxTurns(raw.max_turns),
  };

  let decided: SubtaskDecision;
  try {
    decided = await host.decide(spec);
  } catch (error) {
    return errorResult(error instanceof Error ? error.message : String(error));
  }

  const prompt = buildSubtaskPrompt(spec);
  const args = buildChildArgs(decided.decision.model_id, decided.decision.effort, toolsFor(spec.subtask_type), prompt);
  const started = host.now();
  let child: ChildResult;
  try {
    const request: ChildRequest = {
      args,
      cwd: host.cwd,
      maxTurns: spec.max_turns,
    };
    if (signal) request.signal = signal;
    child = await runner(request);
  } catch (error) {
    child = {
      summary: error instanceof Error ? error.message : String(error),
      usage: null,
      model: null,
      exitCode: 1,
      stoppedForTurnCap: false,
    };
  }

  const usage = child.usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
  const reconciliation = host.recordUsage(usage);
  const latency = Math.max(0, host.now() - started);
  const trace = buildDecisionTrace({
    ts: host.now(),
    decision: decided.decision,
    suggestion: decided.suggestion,
    economics: decided.receipt.economics,
    fromModel: decided.fromModel,
    fromEffort: decided.fromEffort,
    fromTier: decided.fromTier,
    toModel: decided.decision.model_id,
    toEffort: decided.decision.effort,
    switched: decided.decision.model_id !== decided.fromModel,
    modelApplyFailed: false,
    cacheState: decided.receipt.cache_state,
    coldReason: decided.receipt.economics?.stay_cold_reason ?? null,
    signals: decided.receipt.signals,
    touchedPaths: spec.target_paths,
    snippet: spec.goal,
    turnIndex: decided.receipt.turn_index,
    observedRequestModel: child.model ?? decided.decision.model_id,
    actual: actualUsageFrom(
      usage,
      reconciliation.actual_usd,
      latency,
      reconciliation.cache_hit_rate,
      reconciliation.unexpected_cache_miss,
    ),
    subtaskKind: spec.subtask_type,
  });
  await host.writeDecision(trace);
  if (child.usage) host.appendUsage(child.usage, decided.decision.provider, decided.decision.model_id);

  const body = capSummary(child.summary.trim().length > 0 ? child.summary : "(no child output)");
  const text = capSummary(`[subtask ${decided.decision.model_id} (${decided.decision.effort}) floor=${decided.decision.floor_tier}]\n${body}`);
  const failed = child.exitCode !== 0 && !child.stoppedForTurnCap && child.summary.trim().length === 0;
  return {
    content: [{ type: "text", text }],
    details: {
      model_id: decided.decision.model_id,
      effort: decided.decision.effort,
      floor_tier: decided.decision.floor_tier,
      routing_level: "subtask",
    },
    ...(failed ? { isError: true } : {}),
  };
}

export function registerDelegateTool(pi: ExtensionAPI, host: SubtaskHost, runner: ChildRunner): void {
  pi.registerTool({
    name: "delegate_subtask",
    label: "Delegate subtask",
    description:
      "Run a self-contained search, summarize, or edit sub-task in an isolated pi process. The child does not see the parent conversation, so put every fact it needs in the arguments.",
    promptSnippet: "Delegate a self-contained sub-task to an isolated pi process",
    promptGuidelines: [
      "Use delegate_subtask when a search, summary, or edit should run on its own model.",
      "Pass the goal, paths, facts, and constraints in the arguments. The child cannot see this chat.",
    ],
    parameters: DelegateParameters,
    async execute(_toolCallId, params, signal) {
      return executeSubtask(
        {
          subtask_type: params.subtask_type,
          goal: params.goal,
          target_paths: params.target_paths,
          known_facts: params.known_facts,
          constraints: params.constraints,
          ...(params.max_turns !== undefined ? { max_turns: params.max_turns } : {}),
        },
        host,
        runner,
        signal,
      );
    },
  });
}

interface JsonUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  totalTokens?: number;
}

interface JsonMessage {
  role?: string;
  model?: string;
  usage?: JsonUsage;
  content?: Array<{ type?: string; text?: string }>;
}

function textFromMessage(message: JsonMessage): string {
  if (!Array.isArray(message.content)) return "";
  return message.content
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text ?? "")
    .join("\n");
}

function getPiInvocation(args: string[]): { command: string; args: string[] } {
  const currentScript = process.argv[1];
  const isBunVirtualScript =
    currentScript !== undefined &&
    (currentScript.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(currentScript));
  if (currentScript && !isBunVirtualScript && existsSync(currentScript)) {
    return { command: process.execPath, args: [currentScript, ...args] };
  }
  const execName = path.basename(process.execPath).toLowerCase();
  if (!/^(node|bun)(\.exe)?$/.test(execName)) return { command: process.execPath, args };
  return { command: "pi", args };
}

/** Default child runner. Tests inject their own runner and do not spawn `pi`. */
export function createPiChildRunner(): ChildRunner {
  return (request) =>
    new Promise((resolve) => {
      const invocation = getPiInvocation(request.args);
      let proc: ChildProcess;
      try {
        proc = spawn(invocation.command, invocation.args, {
          cwd: request.cwd,
          shell: false,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (error) {
        resolve({
          summary: error instanceof Error ? error.message : String(error),
          usage: null,
          model: null,
          exitCode: 1,
          stoppedForTurnCap: false,
        });
        return;
      }

      let buffer = "";
      let turns = 0;
      let summary = "";
      let stderr = "";
      let sawUsage = false;
      let stoppedForTurnCap = false;
      let settled = false;
      const usage: UsageSnapshot = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
      let model: string | null = null;

      const finish = (code: number | null) => {
        if (settled) return;
        settled = true;
        if (request.signal) request.signal.removeEventListener("abort", onAbort);
        const text = summary.trim().length > 0 ? summary : stderr.trim();
        resolve({
          summary: capSummary(text),
          usage: sawUsage ? usage : null,
          model,
          exitCode: stoppedForTurnCap ? 0 : (code ?? 1),
          stoppedForTurnCap,
        });
      };

      const onAbort = () => {
        proc.kill("SIGTERM");
      };
      if (request.signal) {
        if (request.signal.aborted) onAbort();
        else request.signal.addEventListener("abort", onAbort, { once: true });
      }

      const consume = (line: string) => {
        if (!line.trim()) return;
        let event: { type?: string; message?: JsonMessage };
        try {
          event = JSON.parse(line) as { type?: string; message?: JsonMessage };
        } catch {
          return;
        }
        if (event.type !== "message_end" || event.message?.role !== "assistant") return;
        turns += 1;
        const message = event.message;
        if (typeof message.model === "string") model = message.model;
        const text = textFromMessage(message);
        if (text.length > 0) summary = text;
        const reported = message.usage;
        if (reported) {
          sawUsage = true;
          usage.input += reported.input ?? 0;
          usage.output += reported.output ?? 0;
          usage.cacheRead += reported.cacheRead ?? 0;
          usage.cacheWrite += reported.cacheWrite ?? 0;
          usage.totalTokens += reported.totalTokens ?? 0;
        }
        if (turns >= request.maxTurns && !stoppedForTurnCap) {
          stoppedForTurnCap = true;
          proc.kill("SIGTERM");
        }
      };

      proc.stdout?.on("data", (chunk: Buffer) => {
        const lines = chunk.toString("utf8").split("\n");
        lines[0] = buffer + (lines[0] ?? "");
        buffer = lines.pop() ?? "";
        for (const line of lines) consume(line);
      });
      proc.stderr?.on("data", (chunk: Buffer) => {
        stderr = `${stderr}${chunk.toString("utf8")}`.slice(-2000);
      });
      proc.on("error", () => finish(1));
      proc.on("close", (code) => {
        if (buffer.trim()) consume(buffer);
        finish(code);
      });
    });
}
