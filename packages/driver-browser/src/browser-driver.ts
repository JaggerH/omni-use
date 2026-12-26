import {
  ACT_KINDS,
  AnyError,
  buildSnapshot,
  computeAddedInteractiveRefs,
  readEnvWithFallback,
  resolveBundledNodeBin,
  type A11yNode,
  type ActRequest,
  type ActResult,
  type BrowserMcpProcessAuditEvent,
  type BrowserTarget,
  type DriverCapabilities,
  type DriverTargetInfo,
  type HandlePinInput,
  type HandlePinTableStats,
  type AnyDriver,
  HandlePinTable,
  type ParsedTarget,
  type ScreenshotRequest,
  type ScreenshotResult,
  type SnapshotBuildResult,
  type SnapshotRequestOptions,
  type SnapshotState,
  type WaitRequest,
  type WaitResult
} from "@any-use/core";
import { delimiter, isAbsolute, resolve } from "node:path";
import { AgentBrowserUpstream } from "./agent-browser.js";
import {
  ChromeDevtoolsMcpUpstream,
  normalizeUploadDirs,
  type OwnedChromeDevtoolsMcpCaller
} from "./chrome-devtools-mcp.js";
import {
  defaultExecCommand,
  defaultSleep,
  indexInteractiveRefs,
  type ExecCommandFn,
  type McpToolCaller,
  type WaitClock
} from "./common.js";

export type BrowserUpstreamKind = "agent-browser" | "chrome-devtools-mcp";

export interface BrowserUpstreamDetection {
  agentBrowser: boolean;
  chromeDevtoolsMcp: boolean;
}

export interface BrowserDriverCapabilities extends DriverCapabilities {
  installed: boolean;
  upstream: BrowserUpstreamKind;
}

export interface BrowserDriverOptions {
  browser?: "chrome" | "edge";
  upstream?: BrowserUpstreamKind;
  cdpUrl?: string;
  autoConnect?: boolean;
  session?: string;
  agentBrowserBin?: string;
  agentBrowserPrefixArgs?: string[];
  exec?: ExecCommandFn;
  mcpToolCaller?: McpToolCaller;
  /** Injectable factory for the owned chrome-devtools-mcp stdio client (rebuild-after-crash tests). */
  mcpCallerFactory?: () => Promise<OwnedChromeDevtoolsMcpCaller>;
  mcpCommand?: string;
  mcpArgs?: string[];
  mcpPrefixArgs?: string[];
  /** Explicitly allowed upload directories forwarded to chrome-devtools-mcp (`--filesystem-root` + MCP `roots/list`). */
  uploadDirs?: readonly string[];
  /** Optional JSONL audit log path for chrome-devtools-mcp spawn/exit events (false disables). */
  auditLogPath?: string | false;
  /** Max audit log file size in bytes before simple `.1` rotation (default 5 MiB). */
  auditMaxBytes?: number;
  /** Optional stderr sink for concise single-line process audit logs. */
  auditStderr?: ((line: string) => void) | false;
  /** Optional observer for structured browser_mcp_spawn / browser_mcp_exit events. */
  onAuditEvent?: (event: BrowserMcpProcessAuditEvent) => void;
  /** Optional fallback caller label when no async audit context is active. */
  callerIdentity?: string;
  env?: NodeJS.ProcessEnv;
  detect?: () => BrowserUpstreamDetection | Promise<BrowserUpstreamDetection>;
  timeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export const BROWSER_INSTALL_HINT =
  "Official upstream engines (Vercel `agent-browser` CLI and Google `chrome-devtools-mcp`) are bundled inside any-use, so no separate global install is required. " +
  "Enable remote debugging in Chrome/Edge at chrome://inspect/#remote-debugging (or pass cdpUrl / --cdp <url>). " +
  "Optional PATH overrides/fallbacks: install `npm i -g agent-browser` or run `npx -y chrome-devtools-mcp@latest --autoConnect`.";

const AGENT_BROWSER_BIN_ENV = "ANY_USE_AGENT_BROWSER_BIN";
const LEGACY_AGENT_BROWSER_BIN_ENV = "OMNI_USE_AGENT_BROWSER_BIN";
const CHROME_DEVTOOLS_MCP_BIN_ENV = "ANY_USE_CHROME_DEVTOOLS_MCP_BIN";
const LEGACY_CHROME_DEVTOOLS_MCP_BIN_ENV = "OMNI_USE_CHROME_DEVTOOLS_MCP_BIN";
const BROWSER_ENGINE_ENV = "ANY_USE_BROWSER_ENGINE";
const LEGACY_BROWSER_ENGINE_ENV = "OMNI_USE_BROWSER_ENGINE";
const UPLOAD_DIRS_ENV = "ANY_USE_UPLOAD_DIRS";
const LEGACY_UPLOAD_DIRS_ENV = "OMNI_USE_UPLOAD_DIRS";

function resolveBrowserUploadDirs(
  options: Pick<BrowserDriverOptions, "uploadDirs" | "env">
): string[] {
  if (options.uploadDirs !== undefined) {
    return normalizeUploadDirs(options.uploadDirs);
  }
  const raw = readEnvWithFallback(UPLOAD_DIRS_ENV, LEGACY_UPLOAD_DIRS_ENV, options.env, false);
  if (typeof raw !== "string" || raw.trim() === "") return [];
  return normalizeUploadDirs(raw.split(delimiter));
}

function envOverride(
  env: NodeJS.ProcessEnv | undefined,
  primary: string,
  fallback: string,
  fallbackToProcessEnv = false
): string | undefined {
  const raw = readEnvWithFallback(primary, fallback, env, fallbackToProcessEnv);
  return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : undefined;
}

function commandSpec(bin: string, args: string[]): {
  command: string;
  prefixArgs: string[];
  args: string[]
} {
  if (/\.(?:[cm]?js)$/i.test(bin)) {
    const abs = isAbsolute(bin) ? bin : resolve(bin);
    return { command: process.execPath, prefixArgs: [abs], args };
  }
  return { command: bin, prefixArgs: [], args };
}

export interface ResolvedAgentBrowserBin {
  bin: string;
  prefixArgs: string[];
  bundled: boolean;
}

export function resolveAgentBrowserBin(
  options: Pick<BrowserDriverOptions, "agentBrowserBin" | "agentBrowserPrefixArgs" | "exec" | "env"> = {}
): ResolvedAgentBrowserBin {
  if (options.agentBrowserBin !== undefined) {
    return { bin: options.agentBrowserBin, prefixArgs: options.agentBrowserPrefixArgs ?? [], bundled: false };
  }
  const envBin = envOverride(options.env, AGENT_BROWSER_BIN_ENV, LEGACY_AGENT_BROWSER_BIN_ENV, true);
  if (envBin !== undefined) {
    const spec = commandSpec(envBin, []);
    return { bin: spec.command, prefixArgs: spec.prefixArgs, bundled: false };
  }
  if (options.exec === undefined) {
    const bundled = resolveBundledNodeBin("agent-browser", "bin/agent-browser.js", import.meta.url);
    if (bundled !== undefined) {
      return { bin: bundled.command, prefixArgs: bundled.prefixArgs, bundled: true };
    }
  }
  return { bin: "agent-browser", prefixArgs: [], bundled: false };
}

export interface ResolvedChromeDevtoolsMcp {
  command: string;
  args: string[];
  prefixArgs: string[];
  bundled: boolean;
}

export function buildChromeDevtoolsConnectionArgs(cdpUrl?: string): string[] {
  const trimmed = cdpUrl?.trim();
  if (trimmed === undefined || trimmed === "") {
    return ["--autoConnect"];
  }
  if (/^\d+$/.test(trimmed)) {
    return ["--browserUrl", `http://127.0.0.1:${trimmed}`];
  }
  if (/^wss?:\/\//i.test(trimmed)) {
    return ["--wsEndpoint", trimmed];
  }
  return ["--browserUrl", trimmed];
}

export function resolveChromeDevtoolsMcpBin(
  options: Pick<BrowserDriverOptions, "mcpCommand" | "mcpArgs" | "mcpPrefixArgs" | "cdpUrl" | "exec" | "env"> = {}
): ResolvedChromeDevtoolsMcp {
  const connectionArgs = buildChromeDevtoolsConnectionArgs(options.cdpUrl);
  if (options.mcpCommand !== undefined || options.mcpArgs !== undefined) {
    return {
      command: options.mcpCommand ?? "npx",
      args: options.mcpArgs ?? ["-y", "chrome-devtools-mcp@latest", ...connectionArgs],
      prefixArgs: options.mcpPrefixArgs ?? [],
      bundled: false
    };
  }
  const envBin = envOverride(options.env, CHROME_DEVTOOLS_MCP_BIN_ENV, LEGACY_CHROME_DEVTOOLS_MCP_BIN_ENV, true);
  if (envBin !== undefined) {
    const spec = commandSpec(envBin, connectionArgs);
    return { command: spec.command, args: spec.args, prefixArgs: spec.prefixArgs, bundled: false };
  }
  if (options.exec === undefined) {
    const bundled = resolveBundledNodeBin(
      "chrome-devtools-mcp",
      "out/Default/gen/src/bin/chrome-devtools-mcp.js",
      import.meta.url
    );
    if (bundled !== undefined) {
      return { command: bundled.command, args: connectionArgs, prefixArgs: bundled.prefixArgs, bundled: true };
    }
  }
  return { command: "npx", args: ["-y", "chrome-devtools-mcp@latest", ...connectionArgs], prefixArgs: [], bundled: false };
}

interface StoredBrowserSnapshot {
  state: SnapshotState;
  nodes: A11yNode[];
  refMap: Map<string, string>;
  rawText?: string;
  /** Timestamp when nodes were freshly captured from an act includeSnapshot/observe response. */
  postSnapshotCapturedAt?: number;
  options: Pick<SnapshotRequestOptions, "interactive" | "query" | "maxNodes" | "maxDepth">;
}

const POST_SNAPSHOT_REUSE_TTL_MS = 2_000;

const DESTRUCTIVE_CONTROL_NAME_RE = /\b(delete|remove|erase|drop|clear|reset|uninstall|logout|sign\s*out|pay|purchase|buy|checkout|submit|send|confirm)\b/i;

const SAFE_STALE_REF_RECOVERY_KINDS: ReadonlySet<string> = new Set([
  "click",
  "dblclick",
  "right-click",
  "fill",
  "type",
  "hover",
  "focus"
]);

interface BrowserActInternal {
  postSnapshotNodes?: A11yNode[];
  postSnapshotRawText?: string;
  postSnapshotUnchanged?: boolean;
}

function snapshotBuildOptions(opts: SnapshotRequestOptions): StoredBrowserSnapshot["options"] {
  return {
    interactive: opts.interactive,
    query: opts.query,
    maxNodes: opts.maxNodes,
    maxDepth: opts.maxDepth
  };
}

function refMapFor(result: SnapshotBuildResult, nodes: A11yNode[]): Map<string, string> {
  const map = new Map<string, string>();
  const refNodes = indexInteractiveRefs(nodes);
  for (const [ref, info] of Object.entries(result.refs)) {
    map.set(ref, info.key ?? refNodes.get(ref)?.key ?? ref.replace(/^@/, ""));
  }
  return map;
}

function handlePinsWithNodes(
  entries: SnapshotBuildResult["state"]["entries"],
  refNodes: Map<string, A11yNode>
): HandlePinInput[] {
  const pins: HandlePinInput[] = [];
  for (const entry of entries) {
    if (entry.ref === undefined) continue;
    const node = refNodes.get(entry.ref);
    const key = entry.key ?? node?.key;
    const pin: HandlePinInput = { ref: entry.ref, role: entry.role };
    if (key !== undefined) {
      pin.key = key;
      pin.uid = key;
      const indexMatch =
        /^cli-index-(\d+)$/.exec(key) ??
        /^(\d+)$/.exec(key) ??
        /[_:]e?(\d+)$/.exec(key) ??
        /^e(\d+)$/.exec(key);
      if (indexMatch !== null) pin.index = Number.parseInt(indexMatch[1] as string, 10);
    }
    const rect = entry.rect ?? node?.rect;
    if (rect !== undefined) pin.rect = { ...rect };
    const name = entry.name ?? node?.name;
    if (name !== undefined) pin.name = name;
    pins.push(pin);
  }
  return pins;
}

function handlePinsFor(result: SnapshotBuildResult, nodes: A11yNode[]): HandlePinInput[] {
  return handlePinsWithNodes(result.state.entries, indexInteractiveRefs(nodes));
}

/**
 * Thin AnyDriver for the browser surface. It owns no CDP/AX engine: every
 * observation and action is delegated to an official upstream (`agent-browser`
 * CLI or Google `chrome-devtools-mcp`), then normalized into any-use types.
 */
export class BrowserDriver implements AnyDriver {
  readonly surface = "browser" as const;
  readonly name = "browser";
  private readonly browser: "chrome" | "edge";
  private readonly agent: AgentBrowserUpstream;
  private readonly mcp: ChromeDevtoolsMcpUpstream;
  private readonly clock: WaitClock;
  private readonly opts: BrowserDriverOptions;
  private readonly snapshots = new Map<string, StoredBrowserSnapshot>();
  private readonly handles = new HandlePinTable(256);
  private targetChangeListeners = new Set<(target?: string) => void>();
  private detectionPromise?: Promise<BrowserUpstreamDetection>;

  constructor(options: BrowserDriverOptions = {}) {
    this.opts = options;
    this.browser = options.browser ?? "chrome";
    const exec = options.exec ?? defaultExecCommand;
    const timeoutMs = options.timeoutMs ?? 30_000;
    const agentBin = resolveAgentBrowserBin(options);
    const mcpBin = resolveChromeDevtoolsMcpBin(options);
    const uploadDirs = resolveBrowserUploadDirs(options);
    this.agent = new AgentBrowserUpstream({
      exec,
      bin: agentBin.bin,
      prefixArgs: agentBin.prefixArgs,
      browser: this.browser,
      ...(options.cdpUrl !== undefined ? { cdpUrl: options.cdpUrl } : {}),
      autoConnect: options.autoConnect !== false,
      session: options.session ?? "any-use",
      timeoutMs
    });
    this.mcp = new ChromeDevtoolsMcpUpstream({
      browser: this.browser,
      ...(options.mcpToolCaller !== undefined ? { caller: options.mcpToolCaller } : {}),
      ...(options.mcpCallerFactory !== undefined ? { callerFactory: options.mcpCallerFactory } : {}),
      command: mcpBin.command,
      args: mcpBin.args,
      prefixArgs: mcpBin.prefixArgs,
      ...(uploadDirs.length > 0 ? { uploadDirs } : {}),
      ...(options.auditLogPath !== undefined ? { auditLogPath: options.auditLogPath } : {}),
      ...(options.auditMaxBytes !== undefined ? { auditMaxBytes: options.auditMaxBytes } : {}),
      ...(options.auditStderr !== undefined ? { auditStderr: options.auditStderr } : {}),
      ...(options.onAuditEvent !== undefined ? { onAuditEvent: options.onAuditEvent } : {}),
      ...(options.callerIdentity !== undefined ? { callerIdentity: options.callerIdentity } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
      exec,
      timeoutMs,
      ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
      onTargetChange: (target) => this.emitTargetChange(target)
    });
    this.clock = { now: options.now ?? (() => Date.now()), sleep: options.sleep ?? defaultSleep };
  }

  private async detect(): Promise<BrowserUpstreamDetection> {
    if (this.detectionPromise === undefined) {
      const pending = (async (): Promise<BrowserUpstreamDetection> => {
        if (this.opts.detect !== undefined) return this.opts.detect();
        const [agentBrowser, chromeDevtoolsMcp] = await Promise.all([this.agent.available(), this.mcp.available()]);
        return { agentBrowser, chromeDevtoolsMcp };
      })().then(
        (result) => {
          const selected = this.selectUpstream(result);
          const selectedInstalled =
            selected === "agent-browser" ? result.agentBrowser : result.chromeDevtoolsMcp;
          if (!selectedInstalled && this.detectionPromise === pending) {
            this.detectionPromise = undefined;
          }
          return result;
        },
        (error) => {
          if (this.detectionPromise === pending) {
            this.detectionPromise = undefined;
          }
          throw error;
        }
      );
      this.detectionPromise = pending;
    }
    return this.detectionPromise;
  }

  private selectUpstream(detection: BrowserUpstreamDetection): BrowserUpstreamKind {
    if (this.opts.upstream !== undefined) return this.opts.upstream;
    const envEngine = envOverride(this.opts.env, BROWSER_ENGINE_ENV, LEGACY_BROWSER_ENGINE_ENV);
    if (envEngine === "agent-browser" || envEngine === "chrome-devtools-mcp") return envEngine;
    if (this.opts.mcpToolCaller !== undefined) return "chrome-devtools-mcp";
    // Hot-path default: prefer the persistent chrome-devtools-mcp stdio MCP
    // channel (one long-lived child + autoConnect) over spawning the
    // agent-browser CLI per step. Explicit overrides and fallbacks still work.
    if (detection.chromeDevtoolsMcp) return "chrome-devtools-mcp";
    if (detection.agentBrowser) return "agent-browser";
    return "chrome-devtools-mcp";
  }

  private async requireAdapter(): Promise<AgentBrowserUpstream | ChromeDevtoolsMcpUpstream> {
    const detection = await this.detect();
    const kind = this.selectUpstream(detection);
    const installed = kind === "agent-browser" ? detection.agentBrowser : detection.chromeDevtoolsMcp;
    if (!installed) {
      throw new AnyError("unsupported_capability", `Browser upstream "${kind}" is not available on this machine.`, {
        hint: BROWSER_INSTALL_HINT
      });
    }
    return kind === "agent-browser" ? this.agent : this.mcp;
  }

  async capabilities(): Promise<BrowserDriverCapabilities> {
    const detection = await this.detect();
    const upstream = this.selectUpstream(detection);
    const installed = upstream === "agent-browser" ? detection.agentBrowser : detection.chromeDevtoolsMcp;
    const label = upstream === "agent-browser" ? "Vercel agent-browser CLI" : "Google chrome-devtools-mcp";
    return {
      snapshot: installed,
      act: installed,
      wait: installed,
      screenshot: installed,
      targets: installed,
      actions: [...ACT_KINDS],
      permissions: { installed, agentBrowser: detection.agentBrowser, chromeDevtoolsMcp: detection.chromeDevtoolsMcp },
      installed,
      upstream,
      notes: installed
        ? `Thin official wrapper around ${label} (bundled inside any-use); no self-built CDP/AX engine.`
        : `No official browser upstream installed. ${BROWSER_INSTALL_HINT}`
    };
  }

  async targets(): Promise<DriverTargetInfo[]> {
    return (await this.requireAdapter()).targets();
  }

  /** Subscribe to upstream-detected target changes (MCP notifications / URL-title changes). */
  onTargetChange(listener: (target?: string) => void): () => void {
    this.targetChangeListeners.add(listener);
    return () => {
      this.targetChangeListeners.delete(listener);
    };
  }

  private clearPostSnapshotFreshness(target?: string): void {
    if (target === undefined || target === "") {
      for (const stored of this.snapshots.values()) {
        delete stored.postSnapshotCapturedAt;
      }
      return;
    }
    const stored = this.snapshots.get(target);
    if (stored !== undefined) delete stored.postSnapshotCapturedAt;
  }

  private emitTargetChange(target?: string): void {
    this.clearPostSnapshotFreshness(target);
    for (const listener of this.targetChangeListeners) {
      try {
        listener(target);
      } catch {
        /* listener errors are isolated */
      }
    }
  }

  /** Diagnostics: bounded optimistic handle table footprint. */
  handleTableStats(): HandlePinTableStats {
    return this.handles.stats();
  }

  /** Normalized upload directories forwarded to the chrome-devtools-mcp upstream. */
  configuredUploadDirs(): readonly string[] {
    return this.mcp.configuredUploadDirs();
  }

  /** Full argument list used when spawning chrome-devtools-mcp over stdio. */
  mcpSpawnArgs(): string[] {
    return this.mcp.resolvedSpawnArgs();
  }

  handleCountFor(target: ParsedTarget): number {
    return this.handles.sizeFor(this.targetKey(this.requireTarget(target)));
  }

  private requireTarget(target: ParsedTarget): BrowserTarget {
    if (target.surface !== "browser") {
      throw new AnyError("invalid_argument", `BrowserDriver only supports browser targets, got surface "${target.surface}".`);
    }
    return target;
  }

  private targetKey(target: BrowserTarget): string {
    return `browser:${target.browser}:${target.tabId ?? ""}`;
  }

  restoreSnapshotState(
    target: ParsedTarget,
    opts: SnapshotRequestOptions,
    result: SnapshotBuildResult
  ): void {
    const browserTarget = this.requireTarget(target);
    const key = this.targetKey(browserTarget);
    const existing = this.snapshots.get(key);
    const refMap = new Map<string, string>();
    for (const entry of result.state.entries) {
      if (entry.ref !== undefined) {
        refMap.set(entry.ref, entry.key ?? entry.ref.replace(/^@/, ""));
      }
    }
    const refNodes = new Map<string, A11yNode>();
    for (const entry of result.state.entries) {
      if (entry.ref === undefined) continue;
      refNodes.set(entry.ref, {
        role: entry.role,
        ...(entry.name !== undefined ? { name: entry.name } : {}),
        ...(entry.key !== undefined ? { key: entry.key } : {}),
        ...(entry.rect !== undefined ? { rect: { ...entry.rect } } : {})
      });
    }
    // Drop rawText from a possibly different filter variant; a mismatched
    // baseline must never be used to apply upstream delta observations.
    this.snapshots.set(key, {
      state: result.state,
      nodes: existing?.nodes ?? [],
      refMap,
      options: snapshotBuildOptions(opts)
    });
    this.handles.replace(key, handlePinsWithNodes(result.state.entries, refNodes));
  }

  async snapshot(target: ParsedTarget, opts: SnapshotRequestOptions = {}): Promise<SnapshotBuildResult> {
    const browserTarget = this.requireTarget(target);
    const key = this.targetKey(browserTarget);
    const stored = this.snapshots.get(key);
    // Fast path after act/batch: when an interactive (-i) snapshot immediately
    // follows an act that already returned a fresh postSnapshot tree, rebuild
    // the requested filtered view locally without another upstream round-trip.
    if (
      opts.interactive === true &&
      opts.fullTree !== true &&
      opts.noCache !== true &&
      stored !== undefined &&
      stored.nodes.length > 0 &&
      stored.postSnapshotCapturedAt !== undefined &&
      this.clock.now() - stored.postSnapshotCapturedAt <= POST_SNAPSHOT_REUSE_TTL_MS
    ) {
      const result = buildSnapshot(stored.nodes, opts);
      const refMap = refMapFor(result, stored.nodes);
      this.snapshots.set(key, {
        state: result.state,
        nodes: stored.nodes,
        refMap,
        ...(stored.rawText !== undefined ? { rawText: stored.rawText } : {}),
        postSnapshotCapturedAt: stored.postSnapshotCapturedAt,
        options: snapshotBuildOptions(opts)
      });
      this.handles.replace(key, handlePinsFor(result, stored.nodes));
      return result;
    }
    const adapter = await this.requireAdapter();
    const { result, nodes, rawText } = await adapter.snapshot(browserTarget, opts);
    const refMap = refMapFor(result, nodes);
    this.snapshots.set(key, {
      state: result.state,
      nodes,
      refMap,
      ...(rawText !== undefined ? { rawText } : {}),
      options: snapshotBuildOptions(opts)
    });
    this.handles.replace(key, handlePinsFor(result, nodes));
    return result;
  }

  private resolveRef(target: BrowserTarget, ref: string): string {
    if (!ref.startsWith("@")) return ref;
    const key = this.targetKey(target);
    const pinned = this.handles.get(key, ref);
    if (pinned !== null) {
      const stable = pinned.uid ?? pinned.key;
      if (stable !== undefined && stable !== "") return stable;
    }
    const found = this.snapshots.get(key)?.refMap.get(ref);
    if (found === undefined) {
      throw new AnyError("stale_ref", `Ref ${ref} is not in the latest snapshot for ${key}.`, {
        hint: "Take a fresh snapshot and use a current @eN ref."
      });
    }
    return found;
  }

  private async snapshotAndPin(
    adapter: AgentBrowserUpstream | ChromeDevtoolsMcpUpstream,
    target: BrowserTarget,
    key: string,
    stored: StoredBrowserSnapshot | undefined,
    opts: SnapshotRequestOptions = {}
  ): Promise<SnapshotBuildResult> {
    const options = stored?.options ?? snapshotBuildOptions(opts);
    const fresh = await adapter.snapshot(target, { ...options });
    const built = buildSnapshot(fresh.nodes, {
      ...options,
      ...(stored !== undefined ? { previous: stored.state } : {})
    });
    const rawText = fresh.rawText ?? stored?.rawText;
    this.snapshots.set(key, {
      state: built.state,
      nodes: fresh.nodes,
      refMap: refMapFor(built, fresh.nodes),
      ...(rawText !== undefined ? { rawText } : {}),
      options
    });
    this.handles.replace(key, handlePinsFor(built, fresh.nodes));
    return built;
  }

  /**
   * On an explicit upstream stale_ref/not_found with sideEffectDelivered:"no",
   * rescan once and retry ONLY when the original ref resolved to a named
   * control whose role+name is unique. Never replays ambiguous/maybe effects.
   */
  private async recoverStaleRef(
    adapter: AgentBrowserUpstream | ChromeDevtoolsMcpUpstream,
    browserTarget: BrowserTarget,
    req: ActRequest,
    upstreamRef: string | undefined,
    error: unknown,
    stored: StoredBrowserSnapshot | undefined
  ): Promise<{
    rawResult: ActResult & BrowserActInternal;
    req: ActRequest;
    recovery: NonNullable<ActResult["recovery"]>;
  } | null> {
    if (!(error instanceof AnyError)) return null;
    if (error.code !== "stale_ref" && error.code !== "not_found") return null;
    if (error.sideEffectDelivered !== "no") return null;
    if (!req.ref || !SAFE_STALE_REF_RECOVERY_KINDS.has(req.kind)) return null;
    const key = this.targetKey(browserTarget);
    const normalizedRef = req.ref.startsWith("@") ? req.ref : `@${req.ref}`;
    const pinned = this.handles.get(key, normalizedRef);
    if (pinned === null || pinned.role === "" || pinned.name === undefined || pinned.name === "") return null;
    if (this.handles.countByRoleAndName(key, pinned.role, pinned.name) !== 1) return null;
    if (DESTRUCTIVE_CONTROL_NAME_RE.test(pinned.name)) return null;

    // One lightweight rescan to validate the handle table.
    await this.snapshotAndPin(adapter, browserTarget, key, stored);
    const next = this.handles.uniqueByRoleAndName(key, pinned.role, pinned.name);
    if (next === null) return null;
    const nextUpstream = next.uid ?? next.key;
    if (nextUpstream === undefined || nextUpstream === "") return null;
    const retryReq: ActRequest = { ...req, ref: next.ref };
    const freshStored = this.snapshots.get(key);
    const rawResult = (await adapter.act(
      browserTarget,
      retryReq,
      nextUpstream,
      freshStored?.rawText !== undefined ? { previousText: freshStored.rawText } : undefined,
    )) as ActResult & BrowserActInternal;
    if (req.ref !== next.ref) retryReq.ref = req.ref;
    void upstreamRef;
    return {
      rawResult: { ...rawResult, ref: req.ref },
      req: retryReq,
      recovery: {
        staleRef: {
          rescanned: true,
          retried: true,
          fromRef: normalizedRef,
          ref: next.ref
        }
      }
    };
  }

  async act(target: ParsedTarget, req: ActRequest): Promise<ActResult> {
    const browserTarget = this.requireTarget(target);
    const adapter = await this.requireAdapter();
    const key = this.targetKey(browserTarget);
    const stored = this.snapshots.get(key);
    const started = this.clock.now();
    const upstreamRef = req.ref !== undefined ? this.resolveRef(browserTarget, req.ref) : undefined;
    const targetNode =
      req.ref !== undefined && stored !== undefined
        ? indexInteractiveRefs(stored.nodes).get(req.ref.startsWith("@") ? req.ref : `@${req.ref}`)
        : undefined;
    const actContext = {
      ...(stored?.rawText !== undefined ? { previousText: stored.rawText } : {}),
      ...(stored !== undefined && stored.nodes.length > 0 ? { previousNodes: stored.nodes } : {}),
      ...(targetNode?.editable === true ? { targetNodeEditable: true } : {}),
      ...(targetNode?.role !== undefined ? { targetNodeRole: targetNode.role } : {})
    };
    let activeReq = req;
    let activeUpstreamRef = upstreamRef;
    let rawResult: ActResult & BrowserActInternal;
    let recovery: ActResult["recovery"] | undefined;
    try {
      rawResult = (await adapter.act(
        browserTarget,
        activeReq,
        activeUpstreamRef,
        Object.keys(actContext).length > 0 ? actContext : undefined,
      )) as ActResult & BrowserActInternal;
    } catch (error) {
      const recovered = await this.recoverStaleRef(adapter, browserTarget, activeReq, activeUpstreamRef, error, stored);
      if (recovered === null) throw error;
      rawResult = recovered.rawResult;
      activeReq = recovered.req;
      recovery = recovered.recovery;
      activeUpstreamRef = undefined;
      void activeUpstreamRef;
    }
    const upstreamMs = Math.max(0, this.clock.now() - started);
    const {
      postSnapshotNodes,
      postSnapshotRawText,
      postSnapshotUnchanged,
      ...publicResult
    } = rawResult;
    let out: ActResult = {
      ...publicResult,
      ...(postSnapshotUnchanged === true ? { snapshotUnchanged: true } : {}),
      ...(recovery !== undefined ? { recovery } : {})
    };
    // "No change" / unchanged replies carry no tree and must never clobber
    // the cached ref table. Only a usable post-action tree refreshes it.
    if (postSnapshotNodes !== undefined && postSnapshotNodes.length > 0) {
      const prevOpts = stored?.options;
      const hadFilters =
        prevOpts?.interactive === true ||
        (prevOpts?.query !== undefined && prevOpts.query !== "") ||
        prevOpts?.maxNodes !== undefined ||
        prevOpts?.maxDepth !== undefined;
      const options = hadFilters ? {} : (prevOpts ?? {});
      let built = buildSnapshot(postSnapshotNodes, {
        ...options,
        ...(!hadFilters && stored !== undefined ? { previous: stored.state } : {})
      });
      let addedRefs: ActResult["addedRefs"];
      if (
        activeReq.kind === "click" &&
        activeReq.skipPostSnapshot !== true &&
        activeReq.revealDiff !== false &&
        stored !== undefined
      ) {
        const diff = computeAddedInteractiveRefs(stored.state, built);
        if (Object.keys(diff.addedRefs).length > 0) {
          addedRefs = diff.addedRefs;
          built = { ...built, text: diff.annotatedText };
        }
      }
      const rawText = postSnapshotRawText ?? stored?.rawText;
      this.snapshots.set(key, {
        state: built.state,
        nodes: postSnapshotNodes,
        refMap: refMapFor(built, postSnapshotNodes),
        ...(rawText !== undefined ? { rawText } : {}),
        postSnapshotCapturedAt: this.clock.now(),
        options
      });
      this.handles.replace(key, handlePinsFor(built, postSnapshotNodes));
      out = { ...out, snapshot: built, ...(addedRefs !== undefined ? { addedRefs } : {}) };
    } else if (postSnapshotUnchanged !== true) {
      this.clearPostSnapshotFreshness(key);
    }
    const totalMs = Math.max(0, this.clock.now() - started);
    void activeReq;
    return { ...out, timingsMs: { total: totalMs, upstream: upstreamMs } };
  }

  async wait(target: ParsedTarget, req: WaitRequest): Promise<WaitResult> {
    const browserTarget = this.requireTarget(target);
    const adapter = await this.requireAdapter();
    this.clearPostSnapshotFreshness(this.targetKey(browserTarget));
    return adapter.wait(browserTarget, req, this.clock);
  }

  async screenshot(target: ParsedTarget, req: ScreenshotRequest = {}): Promise<ScreenshotResult> {
    const browserTarget = this.requireTarget(target);
    const adapter = await this.requireAdapter();
    if (req.annotate === true && adapter === this.mcp) {
      const stored = this.snapshots.get(this.targetKey(browserTarget));
      const annotateRefs = (stored?.state.entries ?? [])
        .filter((entry) => entry.ref !== undefined)
        .map((entry) => ({
          ref: entry.ref as string,
          ...(entry.key !== undefined ? { key: entry.key } : {}),
          ...(entry.rect !== undefined ? { rect: { ...entry.rect } } : {})
        }));
      return this.mcp.screenshot(browserTarget, req, annotateRefs);
    }
    return adapter.screenshot(browserTarget, req);
  }

  async close(): Promise<void> {
    this.snapshots.clear();
    this.handles.clear();
    this.targetChangeListeners.clear();
    await this.mcp.close();
  }
}

export function createBrowserDriver(options: BrowserDriverOptions = {}): BrowserDriver {
  return new BrowserDriver(options);
}
