# Scout report — Phase 1

Facts from the installed tree and a read-only unpack of `pi-jev-router@0.5.0`. No routing code was written.

Project: `pi-routed-harness`. `npm test` (vitest 5.1.2): 1 file, 1 test passed. `tsc --noEmit` exited 0.

## 1. Pinned Pi version and Node

- Node: `v22.23.5` (`node --version`). npm: `10.9.9`.
- `@earendil-works/pi-coding-agent` is exact-pinned at **1.8.0** (`package.json` has `"@earendil-works/pi-coding-agent": "1.8.0"`, no caret). Installed `node_modules/@earendil-works/pi-coding-agent/package.json` `"version": "1.8.0"`.
- That package's `engines.node` is `>=22.19.0`. Sibling packages `@earendil-works/pi-ai` and `@earendil-works/pi-agent-core` are also `1.8.0`.

## 2. Extension export and how to load a local plugin

Loader (`dist/core/extensions/loader.js`): jiti imports the file with `{ default: true }`. The default export must be a function. Otherwise the error is `Extension does not export a valid factory function`.

```ts
export type ExtensionFactory = (pi: ExtensionAPI) => void | Promise<void>;
```

CLI (`docs/cli.md` and the bundled help string `--extension, -e <path>`):

```sh
pi -e ./path/to/extension.ts
pi --extension ./path/to/extension-dir
```

`-e` / `--extension <path>` is repeatable. It loads a file, a directory, or `builtin:<name>`. `-ne` / `--no-extensions` disables discovered, configured, and built-in extensions; explicit `-e` paths still load.

Config (`docs/extensions.md`, `docs/settings.md`):

- Auto-discovery: `~/.pi/agent/extensions/*.ts|*.js`, `~/.pi/agent/extensions/*/index.ts|index.js`, and a directory `package.json` with `pi.extensions`. Project copies live in `.pi/extensions/` after project trust.
- `settings.json` (`~/.pi/agent/settings.json` or `.pi/settings.json`) field `extensions: string[]` (default `[]`) lists extra files or directories.
- A Pi package manifest is `pi.extensions` (paths or globs relative to the package root). Install with `pi install npm:<name>` or `pi install git:...`.

## 3. Hook names and payloads

There is no event type named `compaction` or `task_end`. Names below are the `type` strings on `ExtensionAPI.on`.

Handler shape:

```ts
type ExtensionHandler<E, R = undefined> = (event: E, ctx: ExtensionContext) => Promise<R | void> | R | void;
```

**Session start** — `session_start`. No result type.

```ts
interface SessionStartEvent {
  type: "session_start";
  reason: "startup" | "reload" | "new" | "resume" | "fork";
  previousSessionFile?: string;
}
```

**Turn start** — `turn_start`. No result type.

```ts
interface TurnStartEvent {
  type: "turn_start";
  turnIndex: number;
  timestamp: number;
}
```

**Before provider request** — `before_provider_request`. Return value replaces the payload (`BeforeProviderRequestEventResult = unknown`).

```ts
interface BeforeProviderRequestEvent {
  type: "before_provider_request";
  payload: unknown;
}
```

**Tool call** — `tool_call`. Built-ins narrow `toolName` to `"bash" | "powershell" | "read" | "edit" | "write" | "grep" | "find" | "ls"` with typed `input`. Anything else is:

```ts
interface CustomToolCallEvent {
  type: "tool_call";
  toolCallId: string;
  parentToolCallId?: string;
  toolName: string;
  input: Record<string, unknown>;
}
```

Result:

```ts
interface ToolCallEventResult {
  block?: boolean;
  reason?: string;
  terminate?: boolean;
}
```

`event.input` is mutable in place. `block` stops execution. `terminate` can stop the agent after the current tool batch when every finalized result in the batch sets it.

**Tool result** — `tool_result`.

```ts
interface ToolResultEventBase {
  type: "tool_result";
  toolCallId: string;
  parentToolCallId?: string;
  input: Record<string, unknown>;
  content: (TextContent | ImageContent)[];
  structuredContent?: JsonValue;
  isError: boolean;
  usage?: Usage;
}
```

Built-ins add a typed `details` field. Custom tools use `details: unknown`. Result patches omitted fields except that replacing `content` without `structuredContent` drops structured content:

```ts
interface ToolResultEventResult {
  content?: (TextContent | ImageContent)[];
  details?: unknown;
  structuredContent?: JsonValue;
  isError?: boolean;
  usage?: Usage;
}
```

**Compaction** — three events, not one named `compaction`:

```ts
interface SessionBeforeCompactEvent {
  type: "session_before_compact";
  preparation: CompactionPreparation;
  branchEntries: SessionEntry[];
  customInstructions?: string;
  reason: "manual" | "threshold" | "overflow";
  willRetry: boolean;
  signal: AbortSignal;
}
interface SessionBeforeCompactResult {
  cancel?: boolean;
  compaction?: CompactionResult;
}

interface SessionCompactEvent {
  type: "session_compact";
  compactionEntry: CompactionEntry;
  fromExtension: boolean;
  reason: "manual" | "threshold" | "overflow";
  willRetry: boolean;
}

interface SessionCompactFailedEvent {
  type: "session_compact_failed";
  reason: "manual" | "threshold" | "overflow";
  errorMessage?: string;
  aborted: boolean;
  willRetry: boolean;
  fromExtension: boolean;
}
```

`CompactionEntry` includes `summary`, `firstKeptEntryId`, `tokensBefore`, `details?`, `usage?: Usage`, `fromHook?`. A `turn_end` handler can also append a draft whose `type` is `"compaction"` (`summary`, `firstKeptEntryId: string | null`, `details?`, `usage?`). That draft type is not an event name.

**Turn end** — `turn_end`. Result is `BoundaryResult` (`entries?: SessionBoundaryDraft[]`, `continue?: boolean`).

```ts
interface TurnEndEvent extends BoundaryState {
  type: "turn_end";
  turnIndex: number;
  message: AgentMessage;
  toolResults: ToolResultMessage[];
  messageEntryId: string;
  toolResultEntryIds: string[];
}
interface BoundaryState {
  entries: SessionBoundaryDraft[];
  continue: boolean;
  context: BoundaryContextPreview;
  outcome: "completed" | "aborted" | "error";
}
```

**Agent / task end** — `agent_end` when the loop stops emitting. `agent_settled` fires after the run has fully settled and no automatic retry, compaction, or queued continuation will run.

```ts
interface AgentEndEvent {
  type: "agent_end";
  messages: AgentMessage[];
}
interface AgentSettledEvent {
  type: "agent_settled";
  aborted: boolean;
}
```

Related, not requested as the primary names: `agent_start` (`{ type: "agent_start" }`), `agent_before_settle` (same `BoundaryState` plus `type: "agent_before_settle"`).

## 4. `setModel`, thinking level, and mid-run behavior

Extension API (`dist/core/extensions/types.d.ts`):

```ts
setModel(model: Model<any>): Promise<boolean>;
getThinkingLevel(): ThinkingLevel;
setThinkingLevel(level: ThinkingLevel): void;
```

`ThinkingLevel` from `@earendil-works/pi-agent-core` is `"off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"`.

Extension runtime (`agent-session.js` `bindCore`):

```js
setModel: async (model) => {
  if (!this._modelRuntime.hasConfiguredAuth(model.provider)) return false;
  await this.setModel(model);
  return true;
},
setThinkingLevel: (level) => this.setThinkingLevel(level),
```

That wrapper does not pass `{ persist: true }`. Session method:

```ts
interface ModelMutationOptions { persist?: boolean; }
setModel(model: Model<any>, options?: ModelMutationOptions): Promise<void>;
```

`AgentSession.setModel` (`dist/core/agent-session.js`):

1. `checkAuth(model.provider)`; throws `No API key for ${provider}/${id}` if missing.
2. Reads a thinking level via `_getThinkingLevelForModelSwitch`: explicit level if given (not given by `setModel`), else `modelThinkingLevels` for `provider/id`, else the global default, else the current level.
3. Assigns `this.agent.state.model = model` immediately.
4. Appends a `model_change` session entry (`provider`, `modelId`).
5. If `options.persist`, writes the global default model. The extension path does not set `persist`.
6. Calls `setThinkingLevel(thinkingLevel)`, which clamps to levels the model supports, writes `agent.state.thinkingLevel`, and on an actual change appends `thinking_level_change` and emits `thinking_level_select`.
7. Emits `model_select` with `source: "set"` when the model identity changed.

`setThinkingLevel` from an extension is session-only (`persist` defaults false). It clamps, updates `agent.state.thinkingLevel`, and emits `thinking_level_select` only when the effective level changes.

**Mid-run:** the loop snapshots `model` and `reasoning` once in `createLoopConfig` (`pi-agent-core` `agent.js`). Before every assistant HTTP call, `prepareRequest` runs. Pi's `_installAgentRequestProjection` overwrites that request with the current `agent.state.model` and `agent.state.thinkingLevel`. After a turn, `prepareNextTurnWithContext` also returns those same state fields, and `agent-loop.js` copies them onto the loop config before the next request.

So `setModel` during a run updates session state immediately (transcript entry, thinking level, `model_select`). It does not retarget an HTTP call that has already entered `streamAssistantResponse` — that call uses the `config.model` already chosen. The next `prepareRequest` (next tool follow-up or next turn) sends the new model. `turn_start` is emitted before `prepareRequest`, so a `setModel` inside `turn_start` is visible to that turn's provider call. `before_provider_request` only replaces `payload`; it runs after the model for that call was already selected.

Virtual models are different: the selection stays in `agent.state.model`, and `prepareRequest` swaps only that request to `route.model` / `route.thinkingLevel`.

## 5. Usage / billing fields

`Usage` is from `@earendil-works/pi-ai` `dist/types.d.ts`. There is no separate top-level `cost` number.

```ts
interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h?: number;   // subset of cacheWrite; Anthropic only
  reasoning?: number;      // subset of output
  imageOutput?: number;    // subset of output
  totalTokens: number;
  cost: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
    totalFromProvider?: boolean;
  };
}
```

Where that object shows up on hooks:

| Hook | Usage location |
|---|---|
| `session_start`, `turn_start`, `before_provider_request`, `tool_call` | none |
| `tool_result` | `event.usage?: Usage`. A tool's `execute` result may set `AgentToolResult.usage`. |
| `turn_end` | `event.message` is `AgentMessage`. An assistant message has required `usage: Usage`. Each `event.toolResults[]` item may have `usage?: Usage`. |
| `agent_end` | `event.messages[]`; assistant messages carry `usage: Usage`. |
| `session_compact` | `event.compactionEntry.usage?: Usage`. |
| `session_before_compact` / `session_compact_failed` | no `Usage` field on the event itself. |

`pi.appendUsage(record)` records usage that is not on a session message (`kind`, `provider`, `model`, `usage`, `note?`). It is not a hook payload.

## 6. Slash command, custom tool, sub-agent example

```ts
registerCommand(name: string, options: {
  description?: string;
  getArgumentCompletions?: (argumentPrefix: string) => AutocompleteItem[] | null | Promise<AutocompleteItem[] | null>;
  handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
}): void;

registerTool<TParams extends TSchema = TSchema, TDetails = unknown, TState = any>(
  tool: ToolDefinition<TParams, TDetails, TState>,
): void;
```

`ToolDefinition` requires `name`, `label`, `description`, `parameters` (TypeBox `TSchema`), and `execute(toolCallId, params, signal, onUpdate, ctx)`. A command registered as `"route"` is invoked as `/route`. Docs: extension commands run before the `input` event.

Sub-agent example (shipped in the 1.8.0 package):

`node_modules/@earendil-works/pi-coding-agent/examples/extensions/subagent/`

Entry: `examples/extensions/subagent/index.ts`. `export default function (pi: ExtensionAPI)` registers a tool named `"subagent"` (`label: "Subagent"`). Agents are markdown files under `agents/` (`scout.md`, `planner.md`, `reviewer.md`, `worker.md`). Workflow prompts are under `prompts/`. README says each subagent is a separate `pi` process.

## 7. Harbor

`harbor --version` failed: the command is not on PATH. **Harbor not installed yet.**

## Read-only: `pi-jev-router@0.5.0`

Unscoped npm package `pi-jev-router` latest is `0.5.0` (repo `github.com/mejiasd3v/pi-jev-router`). Unpacked under `scout/package/` (gitignored). `package.json` has `"pi": { "extensions": ["./index.ts"] }` and peer `@earendil-works/pi-coding-agent`. Its own devDependency is `0.85.1`, older than the 1.8.0 pin here. README install line: `pi install npm:pi-jev-router`, then `/model auto/jev`.

`index.ts` default export `jevRouter(pi: ExtensionAPI)`:

- `pi.registerProvider("auto", { api: "jev-router", models: [{ id: "jev", ... }], streamSimple })` — routing happens inside that custom `streamSimple`, which calls the physical model's `streamSimple`. It does not use `registerVirtualModel`.
- Hooks: `before_agent_start`, `context` (return `{ messages }`), `session_start` (may `pi.setModel` to refresh `auto/jev`), `model_select`, `session_tree`, `session_shutdown`.
- `pi.registerCommand("jev", ...)` → `/jev`.
- `pi.appendEntry` for `jev-skills`, `jev-pin`, `jev-effort`.
- Thinking is written into the provider payload via `effortPayload(...)`, not via `pi.setThinkingLevel`.

Pi 1.8.0 also ships a different example, `examples/extensions/jev-router.ts`, which calls `pi.registerVirtualModel` and is selected with `pi -e ./jev-router.ts --model jev/auto`. That file is not the npm package above.
