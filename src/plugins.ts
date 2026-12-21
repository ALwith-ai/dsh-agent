/**
 * Plugin manifest: the sidecar's composition expressed as data.
 *
 * dsh's own deployments surface every mounted plugin as a configurable row
 * (the web UI's Plugins page); this sidecar keeps composition deterministic —
 * the roster per preset is fixed here, in code — but exposes the same two
 * degrees of freedom dsh gives its users: per-plugin enable/disable and
 * per-plugin config, both read from a hand-editable overrides file.
 *
 * Core rows (session, llm, sandbox, approvals, …) are protected: disabling
 * one would not produce "dsh minus a feature" but a broken runtime, so the
 * attempt fails loud instead. Tool-surface rows are free to toggle; rows with
 * hard capability dependencies declare `requires` and the resolver rejects a
 * combination that would leave a mounted plugin waiting forever on a missing
 * service (cordis would otherwise hang the mount, not error).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { fileURLToPath } from "node:url"

import type { Context } from "@deepseek-ai/cordis"
import AgentRegistry from "@deepseek-ai/dsh-agent"
import AgentLoop from "@deepseek-ai/dsh-agent-loop"
import AuthorizationService from "@deepseek-ai/dsh-authorization"
import SandboxBashExecutor from "@deepseek-ai/dsh-bash-sandbox"
import * as CommandCompact from "@deepseek-ai/dsh-command-compact"
import CommandRegistry from "@deepseek-ai/dsh-commands"
import BasicCompactionEngine from "@deepseek-ai/dsh-compaction-basic"
import ToolResultPruner from "@deepseek-ai/dsh-compaction-tool-result-pruner"
import CordisHostRunner from "@deepseek-ai/dsh-cordis-host-runner"
import LocalCredentialProvider from "@deepseek-ai/dsh-credentials-local"
import DeepSeekAuth from "@deepseek-ai/dsh-deepseek-auth"
import SandboxedFileSystem from "@deepseek-ai/dsh-fs-sandbox"
import LocalJobRegistry from "@deepseek-ai/dsh-jobs-local"
import LlmRuntime from "@deepseek-ai/dsh-llm"
// Namespace imports rather than default: a module-plugin default export drops
// `inject` (see dsh postmortem 0001). Service classes above carry inject as a
// static and are safe as defaults.
import * as LlmDeepseek from "@deepseek-ai/dsh-llm-deepseek-api-key"
import * as LlmPiAi from "@deepseek-ai/dsh-llm-pi-ai"
import PermissionPresetService from "@deepseek-ai/dsh-permission-presets"
import LocalSandboxProvider from "@deepseek-ai/dsh-sandbox-local"
import SandboxPolicyService from "@deepseek-ai/dsh-sandbox-policy"
import PersistedSessionDataService from "@deepseek-ai/dsh-session-data-persisted"
import * as JsonlSessionPersistence from "@deepseek-ai/dsh-session-persistence-jsonl"
import SessionProjectionRegistry from "@deepseek-ai/dsh-session-projection"
import SessionStore from "@deepseek-ai/dsh-session-store"
import * as ShellEnv from "@deepseek-ai/dsh-shell-env"
import SkillRegistry from "@deepseek-ai/dsh-skill"
import * as SkillFilesystem from "@deepseek-ai/dsh-skill-filesystem"
import SubagentRuntime from "@deepseek-ai/dsh-subagent"
import * as SubagentForkInProcess from "@deepseek-ai/dsh-subagent-fork-in-process"
import * as SubagentSpawnInProcess from "@deepseek-ai/dsh-subagent-spawn-in-process"
import LocalSubprocessRuntime from "@deepseek-ai/dsh-subprocess-local"
import SystemPrompt from "@deepseek-ai/dsh-system-prompt"
import TerminalSessionService from "@deepseek-ai/dsh-terminal"
import * as TerminalBash from "@deepseek-ai/dsh-terminal-bash"
import TokenMeter from "@deepseek-ai/dsh-token-meter"
import * as ToolBash from "@deepseek-ai/dsh-tool-bash"
import * as ToolBashPersistent from "@deepseek-ai/dsh-tool-bash-persistent"
import * as ToolCordis from "@deepseek-ai/dsh-tool-cordis"
import * as ToolFs from "@deepseek-ai/dsh-tool-fs"
import * as ToolFsSearch from "@deepseek-ai/dsh-tool-fs-search"
import * as ToolRegistryNative from "@deepseek-ai/dsh-tool-registry-native"
import * as ToolRegistryPtc from "@deepseek-ai/dsh-tool-registry-ptc"
import * as ToolSkill from "@deepseek-ai/dsh-tool-skill"
import * as ToolStrReplaceEditor from "@deepseek-ai/dsh-tool-str-replace-editor"
import * as ToolSubagent from "@deepseek-ai/dsh-tool-subagent"
import * as ToolSubagentControl from "@deepseek-ai/dsh-tool-subagent-control"
import * as ToolTodo from "@deepseek-ai/dsh-tool-todo"
import * as ToolWeb from "@deepseek-ai/dsh-tool-web"
import ToolRuntime from "@deepseek-ai/dsh-tools"
import ApprovalService from "@deepseek-ai/dsh-user-approval"
import WebRuntime from "@deepseek-ai/dsh-web"
import * as WebDeepseekApi from "@deepseek-ai/dsh-web-deepseek-api"
import * as WebSearchDeepseek from "@deepseek-ai/dsh-web-search-deepseek"
import WorkingDirectoryService from "@deepseek-ai/dsh-working-directory"
import * as WorkingDirectoryContext from "@deepseek-ai/dsh-working-directory-context"

import AlwithSessionPersistence from "./persistence/alwith.ts"
import { loadPresetPlugin, type PresetPackage } from "./preset-package.ts"
// Official PTC process runtime with the Bun TypeScript-stripping adaptation.
import BunPtcRuntime from "./ptc-runtime-bun.ts"

export type HarnessPreset = "standard" | "minimal" | "code" | "cordis"

/** Bundled skill root (vendored from dsh's cordis preset; provenance in THIRD_PARTY_NOTICES). */
const BUNDLED_SKILLS_DIR = fileURLToPath(new URL("../skills/", import.meta.url))

/**
 * Cordis-preset persona, adapted from dsh's shipped `agent.cordis.yml`: the
 * two paragraphs about preset directories and the roster are dropped — this
 * deployment has no preset-authoring tree, its composition is fixed in code —
 * and the skill pointer targets the one bundled skill that applies here.
 */
const CORDIS_PERSONA =
  "You are a coding agent running on the DeepSeek Harness.\n\n" +
  "Its composition is Cordis: every capability is a plugin. Use the read-only Cordis tools " +
  "to inspect runtime APIs before writing plugin code.\n\n" +
  "Load the `cordis-plugin-development` skill before defining or changing a plugin."
export type PermissionMode = "read-only" | "workspace-write" | "danger-full-access"

export const HARNESS_PRESETS: readonly HarnessPreset[] = ["standard", "minimal", "code", "cordis"]

export type PersistenceKind = "dsh" | "alwith"

export interface ResolvedComposeOptions {
  /**
   * Which `ctx.sessionPersistence` provider to mount; exactly one per process.
   * `dsh` (default) is the upstream JSONL backend under `sessionsRoot`; `alwith`
   * stores sessions as ALwith session records under `projectsDir`.
   */
  persistence?: PersistenceKind
  /** `dsh` provider root. Absent (with `persistence` unset) means no persistence — session/resume then fails loud. */
  sessionsRoot?: string
  /** `alwith` provider root: the ALwith session library (`~/.alwith/projects`). */
  projectsDir?: string
  /** Host provider identity stamped on records the `alwith` provider writes. */
  providerId?: string
  /** This package's version, recorded as the writer in new ALwith records. */
  writerVersion?: string
  workspaceRoot: string
  permissionMode: PermissionMode
  preset: HarnessPreset
  /**
   * A preset package extending `preset`: its persona prefix and skills replace
   * the built-in ones, and its plugin rows mount after the built-in roster.
   */
  presetPackage?: PresetPackage
  /**
   * Extra pi-ai provider routes (full upstream config shape passed through:
   * apiKeyEnv / baseURL / api / models / compat / …). Absent means the
   * multi-provider adapter is not mounted — DeepSeek rides its own
   * direct-fetch adapter either way. An empty object mounts the adapter with
   * no routes: its catalog and sign-in flows exist from the moment it mounts.
   */
  piProviders?: Record<string, unknown>
  /**
   * The harness credential file (`dsh-credentials-local`). Present whenever
   * the pi-ai adapter is: a route declaring no apiKeyEnv authenticates through
   * the `llm-pi-ai/<provider>` record a subscription login committed here,
   * and pi-ai refreshes it in place.
   */
  credentialsFile?: string
}

export interface PluginRow {
  /** Stable id = dsh package short name (package minus the @deepseek-ai/dsh- prefix). */
  id: string
  package: string
  description: string
  /** Core rows keep the runtime coherent and cannot be disabled. */
  core: boolean
  /** Ids of toggleable rows this row's injected services come from. */
  requires?: string[]
  /** Default config for this row under the resolved options (listing + mount input). */
  config?: Record<string, unknown>
  /** Curated fields the desktop may edit without exposing arbitrary JSON. */
  configurable?: PluginConfigField[]
  /** Mounts the row; `config` is the effective (override-merged) config. */
  mount: (ctx: Context, config: Record<string, unknown> | undefined) => Promise<unknown>
}

export interface PluginConfigField {
  key: string
  type: "number" | "url"
  minimum?: number
}

function core(
  id: string,
  pkg: string,
  description: string,
  mount: PluginRow["mount"],
  config?: Record<string, unknown>,
  configurable?: PluginConfigField[]
): PluginRow {
  return {
    id,
    package: pkg,
    description,
    core: true,
    config,
    configurable,
    mount
  }
}

function tool(
  id: string,
  pkg: string,
  description: string,
  mount: PluginRow["mount"],
  config?: Record<string, unknown>,
  requires?: string[],
  configurable?: PluginConfigField[]
): PluginRow {
  return {
    id,
    package: pkg,
    description,
    core: false,
    config,
    requires,
    configurable,
    mount
  }
}

/** The composition for one preset, in mount order. */
export function pluginRows(options: ResolvedComposeOptions): PluginRow[] {
  const { preset, permissionMode, workspaceRoot } = options
  const rows: PluginRow[] = [
    core(
      "llm",
      "@deepseek-ai/dsh-llm",
      "LLM runtime: adapter registry, model resolution, streaming",
      async (ctx, config) => ctx.plugin(LlmRuntime, config as never)
    ),
    core(
      "session",
      "@deepseek-ai/dsh-session-store",
      "Append-only session event log (model-visible ⟺ recorded)",
      async (ctx, config) => ctx.plugin(SessionStore, config as never)
    ),
    // Since dsh 0.1.2 the agent loop, sandbox policy and permission presets all
    // inject the projection registry (per-session derived views); without it
    // no agent factory ever registers and every session/new fails loud.
    core(
      "session-projection",
      "@deepseek-ai/dsh-session-projection",
      "Session projection registry (derived per-session views)",
      async (ctx, config) => ctx.plugin(SessionProjectionRegistry, config as never)
    ),
    // dsh-persona is an agent-scope shadow and collides process-wide;
    // configuring the prompt runtime directly is the host-plane way.
    core(
      "system-prompt",
      "@deepseek-ai/dsh-system-prompt",
      "System prompt assembly (persona + tool sections)",
      async (ctx, config) => ctx.plugin(SystemPrompt, config),
      options.presetPackage?.manifest.personaPrefix !== undefined
        ? { personaPrefix: options.presetPackage.manifest.personaPrefix }
        : preset === "cordis"
          ? { personaPrefix: CORDIS_PERSONA }
          : undefined
    ),
    // The tool service holds definitions; a root registry decides how the
    // model calls them. Exactly one registry mounts per composition: PTC
    // (`run_code` programs) for the code preset, native calls for the rest.
    core("tools", "@deepseek-ai/dsh-tools", "Tool registry: shared tool definitions", async (ctx, config) =>
      ctx.plugin(ToolRuntime, config as never)
    ),
    preset === "code"
      ? {
          ...core(
            "tool-registry-ptc",
            "@deepseek-ai/dsh-tool-registry-ptc",
            "PTC tool registry (tools called through run_code programs)",
            async (ctx, config) => ctx.plugin(ToolRegistryPtc, config as never)
          ),
          requires: ["ptc-runtime-bun"]
        }
      : core(
          "tool-registry-native",
          "@deepseek-ai/dsh-tool-registry-native",
          "Native tool registry (direct function calls)",
          async (ctx, config) => ctx.plugin(ToolRegistryNative, config as never)
        ),
    core("agent", "@deepseek-ai/dsh-agent", "Agent registry (definitions and scopes)", async (ctx, config) =>
      ctx.plugin(AgentRegistry, config as never)
    ),
    core(
      "agent-loop",
      "@deepseek-ai/dsh-agent-loop",
      "The turn loop: prompt → model → tools → settlement",
      async (ctx, config) => ctx.plugin(AgentLoop, config),
      { maxParallelToolCalls: 10 },
      [{ key: "maxParallelToolCalls", type: "number", minimum: 1 }]
    ),
    // DeepSeek routes and web tools ask this service for request credentials.
    core(
      "deepseek-auth",
      "@deepseek-ai/dsh-deepseek-auth",
      "DeepSeek request authentication (API key and account sign-in)",
      async (ctx, config) => ctx.plugin(DeepSeekAuth, config as never)
    ),
    core(
      "llm-deepseek",
      "@deepseek-ai/dsh-llm-deepseek-api-key",
      "DeepSeek model adapter ($DEEPSEEK_API_KEY)",
      async (ctx, config) => ctx.plugin(LlmDeepseek, config)
    )
  ]
  if (options.credentialsFile !== undefined) {
    // The credential plane the pi-ai adapter signs into and reads from:
    // records (`llm-pi-ai/<provider>` grants) live in this private file, and
    // the authorization registry is where the adapter offers its logins.
    // `watch` stays on in the server: the login CLI is a separate process
    // writing the same file, and a fresh grant must reach a running session.
    rows.push(
      core(
        "credentials-local",
        "@deepseek-ai/dsh-credentials-local",
        "Local credential store (subscription grants, API keys)",
        async (ctx, config) => ctx.plugin(LocalCredentialProvider, config),
        { path: options.credentialsFile }
      ),
      core(
        "authorization",
        "@deepseek-ai/dsh-authorization",
        "Authorization flow registry (provider sign-ins)",
        async (ctx, config) => ctx.plugin(AuthorizationService, config as never)
      )
    )
  }
  if (options.piProviders !== undefined) {
    rows.push(
      core(
        "llm-pi-ai",
        "@deepseek-ai/dsh-llm-pi-ai",
        "Multi-provider adapter (pi-ai catalog: openai / anthropic / google / …)",
        async (ctx, config) => ctx.plugin(LlmPiAi, config),
        { providers: options.piProviders }
      )
    )
  }
  const persistence = options.persistence ?? (options.sessionsRoot === undefined ? undefined : "dsh")
  if (persistence === "alwith") {
    if (options.projectsDir === undefined) {
      throw new Error('persistence "alwith" requires projectsDir (the ALwith session library root)')
    }
    rows.push(
      core(
        "session-persistence-alwith",
        "@alwith-ai/dsh-agent/persistence/alwith",
        "ALwith session records (session/resume source; Claude Code compatible JSONL)",
        async (ctx, config) => ctx.plugin(AlwithSessionPersistence, config as never),
        {
          projectsDir: options.projectsDir,
          ...(options.providerId === undefined ? {} : { providerId: options.providerId }),
          ...(options.writerVersion === undefined ? {} : { writerVersion: options.writerVersion })
        }
      )
    )
  } else if (persistence === "dsh") {
    if (options.sessionsRoot === undefined) {
      throw new Error('persistence "dsh" requires sessionsRoot')
    }
    rows.push(
      core(
        "session-persistence-jsonl",
        "@deepseek-ai/dsh-session-persistence-jsonl",
        "JSONL session logs (session/resume source)",
        async (ctx, config) => ctx.plugin(JsonlSessionPersistence, config as never),
        { root: options.sessionsRoot }
      )
    )
  }
  rows.push(
    // The agent loop creates and resumes every Session through this data service; it reads the
    // persistence backend mounted above when a Session is stored or opened.
    core(
      "session-data-persisted",
      "@deepseek-ai/dsh-session-data-persisted",
      "Session data (events of each open Session, stored through the persistence backend)",
      async (ctx, config) => ctx.plugin(PersistedSessionDataService, config as never)
    ),
    // Execution world, sandbox-first as in dsh's shipped base bundle: commands
    // run inside the OS sandbox; a denial asks the user only when the model
    // escalates with sandbox_permissions. Configs mirror the bundle rows.
    core("subprocess-local", "@deepseek-ai/dsh-subprocess-local", "Local subprocess runtime", async (ctx, config) =>
      ctx.plugin(LocalSubprocessRuntime, config as never)
    ),
    core(
      "sandbox-local",
      "@deepseek-ai/dsh-sandbox-local",
      "OS sandbox provider (seatbelt on macOS)",
      async (ctx, config) => ctx.plugin(LocalSandboxProvider, config)
    ),
    core(
      "sandbox-policy",
      "@deepseek-ai/dsh-sandbox-policy",
      "Sandbox policy (mode + workspace root)",
      async (ctx, config) => ctx.plugin(SandboxPolicyService, config),
      { mode: permissionMode, workspaceRoot }
    ),
    core(
      "bash-sandbox",
      "@deepseek-ai/dsh-bash-sandbox",
      "Sandboxed bash executor",
      async (ctx, config) => ctx.plugin(SandboxBashExecutor, config),
      { timeoutMs: 60000, maxOutputBytes: 64000 },
      [
        { key: "timeoutMs", type: "number", minimum: 1 },
        { key: "maxOutputBytes", type: "number", minimum: 1 }
      ]
    ),
    core("fs-sandbox", "@deepseek-ai/dsh-fs-sandbox", "Sandbox-policied filesystem service", async (ctx, config) =>
      ctx.plugin(SandboxedFileSystem, config)
    ),
    core(
      "working-directory",
      "@deepseek-ai/dsh-working-directory",
      "Session working directory for tools and subagents",
      async (ctx, config) => ctx.plugin(WorkingDirectoryService, config),
      { defaultDirectory: options.workspaceRoot }
    ),
    core(
      "working-directory-context",
      "@deepseek-ai/dsh-working-directory-context",
      "Working directory line in model requests, validated before each one",
      async (ctx, config) => ctx.plugin(WorkingDirectoryContext, config as never)
    ),
    core("jobs-local", "@deepseek-ai/dsh-jobs-local", "Local background job registry", async (ctx, config) =>
      ctx.plugin(LocalJobRegistry, config)
    ),
    core("shell-env", "@deepseek-ai/dsh-shell-env", "Shell environment capture for subprocesses", async (ctx, config) =>
      ctx.plugin(ShellEnv, config)
    ),
    // One-shot approvals ('ask' pairs with read-only/workspace-write presets);
    // the ACP bridge answers them over the wire.
    core(
      "user-approval",
      "@deepseek-ai/dsh-user-approval",
      "One-shot escalation approvals (bridged over ACP)",
      async (ctx, config) => ctx.plugin(ApprovalService, config),
      { policy: permissionMode === "danger-full-access" ? "never" : "ask" }
    ),
    core(
      "permission-presets",
      "@deepseek-ai/dsh-permission-presets",
      "Named permission presets (sandbox × approval)",
      async (ctx, config) => ctx.plugin(PermissionPresetService, config),
      {
        presets: {
          "read-only": { sandbox: "read-only", approval: "ask" },
          "workspace-write": { sandbox: "workspace-write", approval: "ask" },
          "danger-full-access": {
            sandbox: "danger-full-access",
            approval: "never"
          }
        }
      }
    ),
    // Context accounting and compaction (dsh-base's host plane): the token meter
    // prices every surface node; the basic engine compacts on step pressure and
    // on a context-overflow request error; `/compact` is the human command over
    // the same engine; the pruner trims long tool results before the model.
    core(
      "token-meter",
      "@deepseek-ai/dsh-token-meter",
      "Token meter (per-session context accounting)",
      async (ctx, config) => ctx.plugin(TokenMeter, config as never)
    ),
    core("commands", "@deepseek-ai/dsh-commands", "Slash command registry", async (ctx, config) =>
      ctx.plugin(CommandRegistry, config as never)
    ),
    core(
      "compaction-basic",
      "@deepseek-ai/dsh-compaction-basic",
      "Automatic context compaction (pressure + overflow recovery)",
      async (ctx, config) => ctx.plugin(BasicCompactionEngine, config)
    ),
    core(
      "command-compact",
      "@deepseek-ai/dsh-command-compact",
      "/compact command over the mounted compaction engine",
      async (ctx, config) => ctx.plugin(CommandCompact, config as never)
    ),
    core(
      "compaction-tool-result-pruner",
      "@deepseek-ai/dsh-compaction-tool-result-pruner",
      "Trims oversized tool results before the model sees them",
      async (ctx, config) => ctx.plugin(ToolResultPruner, config),
      { thresholdChars: 8192, headChars: 4096, tailChars: 1024 }
    ),
    // Delegation host plane: the subagent registry and its in-process backends.
    // The model-facing delegation tools are preset rows below.
    core("subagent", "@deepseek-ai/dsh-subagent", "Subagent registry (delegated child agents)", async (ctx, config) =>
      ctx.plugin(SubagentRuntime, config)
    ),
    core(
      "subagent-spawn-in-process",
      "@deepseek-ai/dsh-subagent-spawn-in-process",
      "Spawn backend: a fresh child agent in this process",
      async (ctx, config) => ctx.plugin(SubagentSpawnInProcess, config as never),
      { providerName: "spawn" }
    ),
    core(
      "subagent-fork-in-process",
      "@deepseek-ai/dsh-subagent-fork-in-process",
      "Fork backend: a child inheriting the parent's history",
      async (ctx, config) => ctx.plugin(SubagentForkInProcess, config as never),
      { providerName: "fork" }
    )
  )
  // Model-facing tools per preset (configs mirror dsh's shipped rows).
  const terminalTrio: PluginRow[] = [
    tool("terminal", "@deepseek-ai/dsh-terminal", "Persistent terminal session service", async (ctx, config) =>
      ctx.plugin(TerminalSessionService, config as never)
    ),
    tool(
      "terminal-bash",
      "@deepseek-ai/dsh-terminal-bash",
      "Bash over the persistent terminal",
      async (ctx, config) => ctx.plugin(TerminalBash, config),
      undefined,
      ["terminal"]
    ),
    tool(
      "tool-bash-persistent",
      "@deepseek-ai/dsh-tool-bash-persistent",
      "bash tool (persistent shell)",
      async (ctx, config) => ctx.plugin(ToolBashPersistent, config),
      undefined,
      ["terminal", "terminal-bash"]
    ),
    tool(
      "tool-str-replace-editor",
      "@deepseek-ai/dsh-tool-str-replace-editor",
      "str_replace_editor tool (view/create/str_replace)",
      async (ctx, config) => ctx.plugin(ToolStrReplaceEditor, config),
      { maxOutputChars: 16000 }
    )
  ]
  const codingTools: PluginRow[] = [
    tool("tool-fs", "@deepseek-ai/dsh-tool-fs", "read / write / edit file tools", async (ctx, config) =>
      ctx.plugin(ToolFs, config)
    ),
    tool(
      "tool-fs-search",
      "@deepseek-ai/dsh-tool-fs-search",
      "glob / grep search tools",
      async (ctx, config) => ctx.plugin(ToolFsSearch, config as never),
      { sampleOverCapGlobResults: false }
    ),
    tool(
      "tool-todo",
      "@deepseek-ai/dsh-tool-todo",
      "todo_write plan tool",
      async (ctx, config) => ctx.plugin(ToolTodo, config as never),
      { allowParallelInProgress: true }
    ),
    // Web search rides the same DeepSeek key. No search provider is fixed, as
    // in the shipped base: the runtime picks legacy Messages search on a
    // DeepSeek model route and the DeepSeek Search API on every other route.
    // The model-facing fetch tool stays off (tool-web { fetch: false }).
    tool("web", "@deepseek-ai/dsh-web", "Web runtime (search provider registry)", async (ctx, config) =>
      ctx.plugin(WebRuntime, config as never)
    ),
    tool(
      "web-search-deepseek",
      "@deepseek-ai/dsh-web-search-deepseek",
      "DeepSeek official web search provider",
      async (ctx, config) => ctx.plugin(WebSearchDeepseek, config),
      {
        apiKeyEnv: "DEEPSEEK_API_KEY",
        baseURL: "https://api.deepseek.com/anthropic/v1",
        maxUses: 5
      },
      ["web"],
      [
        { key: "baseURL", type: "url" },
        { key: "maxUses", type: "number", minimum: 1 }
      ]
    ),
    tool(
      "web-deepseek-api",
      "@deepseek-ai/dsh-web-deepseek-api",
      "DeepSeek Search API provider (non-DeepSeek model routes)",
      async (ctx, config) => ctx.plugin(WebDeepseekApi, config as never),
      undefined,
      ["web"]
    ),
    tool(
      "tool-web",
      "@deepseek-ai/dsh-tool-web",
      "web_search tool",
      async (ctx, config) => ctx.plugin(ToolWeb, config),
      { fetch: false, searchTimeoutMs: 60000 },
      ["web", "web-search-deepseek"]
    )
  ]
  if (preset === "minimal") {
    // dsh's minimal preset: a two-tool coding agent — persistent bash + str_replace_editor.
    rows.push(...terminalTrio)
  } else {
    // standard, code, cordis share the coding-agent tool surface.
    rows.push(
      tool("tool-bash", "@deepseek-ai/dsh-tool-bash", "bash tool (ephemeral, sandboxed)", async (ctx, config) =>
        ctx.plugin(ToolBash, config)
      ),
      ...codingTools,
      // Delegation tools (dsh-base rows): continuable spawn children plus the
      // one-shot fork that keeps provider/model equal to the parent so the
      // inherited history stays KV-cache eligible.
      // interrupt_agent stays off, as in the shipped base.
      tool(
        "tool-subagent-control",
        "@deepseek-ai/dsh-tool-subagent-control",
        "send_message / list_agents / wait_agent for child agents",
        async (ctx, config) => ctx.plugin(ToolSubagentControl, config as never),
        { interrupt: false }
      ),
      tool(
        "tool-subagent",
        "@deepseek-ai/dsh-tool-subagent",
        "subagent tool (spawn a child agent)",
        async (ctx, config) => ctx.plugin(ToolSubagent, config as never),
        { provider: "spawn", toolName: "subagent", backgroundMode: "continuable" }
      ),
      tool(
        "tool-subagent-fork",
        "@deepseek-ai/dsh-tool-subagent",
        "subagent_fork tool (child inheriting this history)",
        async (ctx, config) => ctx.plugin(ToolSubagent, config as never),
        { provider: "fork", toolName: "subagent_fork", backgroundMode: "one-shot" }
      )
    )
    if (preset === "code") {
      // PTC host and sandboxed execution processes both run on Bun.
      rows.push(
        tool(
          "ptc-runtime-bun",
          "@deepseek-ai/dsh-ptc-runtime-node",
          "PTC process runtime on Bun (run_code)",
          async (ctx, config) => ctx.plugin(BunPtcRuntime, config)
        )
      )
    }
    if (preset === "cordis") {
      // Upstream Cordis now exposes read-only discovery of the live runtime.
      rows.push(
        tool(
          "cordis-host-runner",
          "@deepseek-ai/dsh-cordis-host-runner",
          "Host registry and providers for Cordis runtime inspection",
          async (ctx, config) => ctx.plugin(CordisHostRunner, config)
        ),
        tool(
          "tool-cordis",
          "@deepseek-ai/dsh-tool-cordis",
          "Read-only Cordis runtime inspection tools",
          async (ctx, config) => ctx.plugin(ToolCordis, config as never),
          undefined,
          ["cordis-host-runner"]
        ),
        // The composition-authoring skill travels with the preset (mirrors
        // dsh's shipped cordis preset): registry + filesystem provider over
        // the bundled skills/ dir + the skill tool the model calls.
        tool("skill", "@deepseek-ai/dsh-skill", "Skill registry (session skill catalog)", async (ctx, config) =>
          ctx.plugin(SkillRegistry, config)
        ),
        tool(
          "skill-filesystem",
          "@deepseek-ai/dsh-skill-filesystem",
          "Filesystem skill provider (bundled skills/)",
          async (ctx, config) => ctx.plugin(SkillFilesystem, config),
          { customSkillDirs: [BUNDLED_SKILLS_DIR] },
          ["skill"]
        ),
        tool(
          "tool-skill",
          "@deepseek-ai/dsh-tool-skill",
          "skill tool (load bundled skill instructions)",
          async (ctx, config) => ctx.plugin(ToolSkill, config),
          undefined,
          ["skill"]
        )
      )
    }
  }
  const pkg = options.presetPackage
  if (pkg !== undefined) {
    // A package's skills ride the same registry rows the cordis preset mounts;
    // when the base preset already mounts them, only the directory is added.
    if (pkg.manifest.skillsDir !== undefined) {
      const skillRow = rows.find((row) => row.id === "skill-filesystem")
      if (skillRow !== undefined) {
        const dirs = (skillRow.config?.customSkillDirs as string[] | undefined) ?? []
        skillRow.config = { ...skillRow.config, customSkillDirs: [...dirs, pkg.manifest.skillsDir] }
      } else {
        rows.push(
          tool("skill", "@deepseek-ai/dsh-skill", "Skill registry (session skill catalog)", async (ctx, config) =>
            ctx.plugin(SkillRegistry, config)
          ),
          tool(
            "skill-filesystem",
            "@deepseek-ai/dsh-skill-filesystem",
            `Filesystem skill provider (${pkg.manifest.name} preset skills)`,
            async (ctx, config) => ctx.plugin(SkillFilesystem, config),
            { customSkillDirs: [pkg.manifest.skillsDir] },
            ["skill"]
          ),
          tool(
            "tool-skill",
            "@deepseek-ai/dsh-tool-skill",
            "skill tool (load skill instructions)",
            async (ctx, config) => ctx.plugin(ToolSkill, config),
            undefined,
            ["skill"]
          )
        )
      }
    }
    const builtIn = new Set(rows.map((row) => row.id))
    for (const spec of pkg.manifest.plugins) {
      if (builtIn.has(spec.id)) {
        throw new Error(`preset package ${pkg.dir}: plugin id "${spec.id}" collides with a built-in row`)
      }
      rows.push(
        tool(
          spec.id,
          `${pkg.manifest.name} preset: ${spec.module}`,
          spec.description ?? `${pkg.manifest.name} preset plugin`,
          async (ctx, config) => ctx.plugin((await loadPresetPlugin(pkg, spec)) as never, config as never),
          spec.config,
          spec.requires
        )
      )
    }
  }
  return rows
}

/** Every id any preset can compose — the vocabulary the overrides file may reference. */
export function allPluginIds(): Set<string> {
  const ids = new Set<string>()
  for (const preset of HARNESS_PRESETS) {
    for (const row of pluginRows({
      sessionsRoot: "/",
      workspaceRoot: "/",
      permissionMode: "workspace-write",
      preset
    })) {
      ids.add(row.id)
    }
  }
  return ids
}

/** User overrides: hand-editable, also written by the `plugins` CLI. */
export interface PluginOverrides {
  disabled?: string[]
  /** Shallow-merged over the row's default config. */
  config?: Record<string, Record<string, unknown>>
}

export function loadPluginOverrides(file: string): PluginOverrides {
  if (!existsSync(file)) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"))
  } catch (error) {
    throw new Error(`plugin overrides file ${file} is not valid JSON`, { cause: error })
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`plugin overrides file ${file} must contain a JSON object`)
  }
  const overrides = parsed as PluginOverrides
  if (
    overrides.disabled !== undefined &&
    !(Array.isArray(overrides.disabled) && overrides.disabled.every((id) => typeof id === "string"))
  ) {
    throw new Error(`plugin overrides file ${file}: "disabled" must be an array of plugin ids`)
  }
  if (
    overrides.config !== undefined &&
    (typeof overrides.config !== "object" || overrides.config === null || Array.isArray(overrides.config))
  ) {
    throw new Error(`plugin overrides file ${file}: "config" must be an object keyed by plugin id`)
  }
  return { disabled: overrides.disabled, config: overrides.config }
}

export function savePluginOverrides(file: string, overrides: PluginOverrides): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(overrides, null, 2)}\n`)
}

/** One row of the resolved composition as the host UI sees it. */
export interface PluginListing {
  id: string
  package: string
  description: string
  core: boolean
  enabled: boolean
  requires?: string[]
  config?: Record<string, unknown>
  /** Composition-owned values before user overrides. */
  defaultConfig?: Record<string, unknown>
  /** User-owned values only; absent keys inherit the composition default. */
  overrideConfig?: Record<string, unknown>
  configurable?: PluginConfigField[]
}

export interface ResolvedPlugins {
  /** Rows to mount, in order, with effective configs. */
  mounted: Array<{
    row: PluginRow
    config: Record<string, unknown> | undefined
  }>
  /** Every row of the preset (enabled and disabled) for listing. */
  listing: PluginListing[]
}

/**
 * Applies overrides to a preset's rows. Fails loud on: unknown ids, disabling
 * a core row, and disabling a row another enabled row `requires` (cordis would
 * hang the dependent mount instead of erroring).
 */
export function resolvePlugins(rows: PluginRow[], overrides: PluginOverrides): ResolvedPlugins {
  const known = allPluginIds()
  for (const row of rows) known.add(row.id)
  for (const id of overrides.disabled ?? []) {
    if (!known.has(id))
      throw new Error(`unknown plugin id "${id}" in overrides (known: ${[...known].toSorted().join(", ")})`)
  }
  for (const id of Object.keys(overrides.config ?? {})) {
    if (!known.has(id))
      throw new Error(`unknown plugin id "${id}" in overrides config (known: ${[...known].toSorted().join(", ")})`)
  }
  const disabled = new Set(overrides.disabled ?? [])
  for (const row of rows) {
    if (row.core && disabled.has(row.id)) {
      throw new Error(`plugin "${row.id}" is a core row and cannot be disabled`)
    }
  }
  const presentIds = new Set(rows.map((row) => row.id))
  for (const row of rows) {
    if (disabled.has(row.id)) continue
    for (const dependency of row.requires ?? []) {
      if (disabled.has(dependency) || !presentIds.has(dependency)) {
        throw new Error(
          `plugin "${row.id}" requires "${dependency}"; disable "${row.id}" too or re-enable "${dependency}"`
        )
      }
    }
  }
  const effectiveConfig = (row: PluginRow): Record<string, unknown> | undefined => {
    const override = overrides.config?.[row.id]
    if (override === undefined) return row.config
    return { ...row.config, ...override }
  }
  return {
    mounted: rows.filter((row) => !disabled.has(row.id)).map((row) => ({ row, config: effectiveConfig(row) })),
    listing: rows.map((row) => ({
      id: row.id,
      package: row.package,
      description: row.description,
      core: row.core,
      enabled: !disabled.has(row.id),
      requires: row.requires,
      config: effectiveConfig(row),
      defaultConfig: row.config,
      overrideConfig: overrides.config?.[row.id],
      configurable: row.configurable
    }))
  }
}
