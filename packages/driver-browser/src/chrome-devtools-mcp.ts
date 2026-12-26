import { readFileSync, unlinkSync } from "node:fs";
import os from "node:os";
import { basename, resolve as resolvePath, sep as pathSep } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  BrowserAuditWriter,
  closeStdioClient,
  buildSnapshot,
  deriveNodeDisplayName,
  getBrowserAuditContext,
  GRID_CONTAINER_ROLES,
  isInteractiveNode,
  AnyError,
  redactAuditArgs,
  resolveAuditLogPath,
  resolveCallerIdentity,
  runWithBrowserAuditContext,
  type A11yNode,
  type A11yRect,
  type ActRequest,
  type ActResult,
  type BrowserMcpProcessAuditEvent,
  type BrowserTarget,
  type DriverTargetInfo,
  type ScreenshotRequest,
  type ScreenshotResult,
  type SnapshotBuildResult,
  type SnapshotRequestOptions,
  type WaitRequest,
  type WaitResult
} from "@any-use/core";
import {
  assertNoPageChallenge,
  CDT_TRAILING_SECTION_HEADING_RE,
  challengeError,
  extractRootWebAreaMeta,
  findField,
  imageDimensions,
  isRecord,
  mapUpstreamError,
  mcpData,
  mcpText,
  mimeForFormat,
  nodesFromAny,
  normalizeFormat,
  num,
  stripDataUrl,
  str,
  waitConditions,
  waitForSnapshot,
  type ExecCommandFn,
  type McpToolCaller,
  type McpToolResult,
  type WaitClock
} from "./common.js";
import {
  buildDomFillScript,
  buildDomInteractiveScanScript,
  buildDomSelectScript,
  buildDomSelectorCheckScript,
  buildDomToggleScript,
  buildElementClickScript,
  buildElementFocusScript,
  buildPrepareUploadScript,
  buildRestoreUploadScript,
  buildSelectorLocateScript,
  buildSelectorPointerActionScript,
  buildSomOverlayInjectScript,
  buildSomOverlayRemoveScript,
  type DomChallengeDetection,
  type DomInteractiveCandidate,
  type DomTargetLocator,
  type SomAnnotateRef
} from "./dom-helpers.js";

export interface ChromeDevtoolsMcpCallerOptions {
  command?: string;
  args?: string[];
  prefixArgs?: string[];
  /**
   * Explicitly allowed upload directories forwarded to chrome-devtools-mcp via
   * repeatable `--filesystem-root` flags and the MCP `roots/list` capability.
   * Empty/omitted preserves chrome-devtools-mcp's default temp-dir restriction.
   */
  uploadDirs?: readonly string[];
  /** Default per-tool MCP request timeout in ms (bounded under relay's 30s HTTP timeout). */
  timeoutMs?: number;
  /** Optional upstream notification sink (e.g. MCP notifications/resources/updated). */
  onNotification?: (method: string, params?: unknown) => void;
  /** Optional lifecycle hook fired at most once when the child stdio transport closes/exits. */
  onExit?: (info: { pid: number | null; reason: string }) => void;
}

export type OwnedChromeDevtoolsMcpCaller = McpToolCaller & {
  close(): Promise<void>;
  readonly pid?: number | null;
  isClosed?: () => boolean;
};

export interface McpFilesystemRoot {
  uri: string;
  name: string;
}

/** Trim, resolve, and deduplicate configured upload directories. */
export function normalizeUploadDirs(uploadDirs?: readonly string[]): string[] {
  if (!Array.isArray(uploadDirs) || uploadDirs.length === 0) return [];
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of uploadDirs) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (trimmed === "") continue;
    const resolved = resolvePath(trimmed);
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(resolved);
  }
  return normalized;
}

/**
 * Append repeatable `--filesystem-root <dir>` flags for configured uploadDirs.
 * When `uploadDirs` is empty, returns `baseArgs` unchanged so default filesystem
 * access is never widened.
 */
export function buildChromeDevtoolsMcpArgs(
  baseArgs: readonly string[],
  uploadDirs?: readonly string[]
): string[] {
  const normalized = normalizeUploadDirs(uploadDirs);
  if (normalized.length === 0) return [...baseArgs];
  const existing = new Set<string>();
  const keyFor = (dir: string): string => {
    const resolved = resolvePath(dir);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  for (let i = 0; i < baseArgs.length; i += 1) {
    const arg = baseArgs[i];
    if (arg === "--filesystem-root" || arg === "--filesystemRoot" || arg === "--workspace") {
      const next = baseArgs[i + 1];
      if (typeof next === "string" && next.trim() !== "") {
        existing.add(keyFor(next));
        i += 1;
      }
    } else if (
      typeof arg === "string" &&
      (arg.startsWith("--filesystem-root=") ||
        arg.startsWith("--filesystemRoot=") ||
        arg.startsWith("--workspace="))
    ) {
      const value = arg.slice(arg.indexOf("=") + 1).trim();
      if (value !== "") existing.add(keyFor(value));
    }
  }
  const out = [...baseArgs];
  for (const dir of normalized) {
    if (existing.has(keyFor(dir))) continue;
    out.push("--filesystem-root", dir);
  }
  return out;
}

/** Convert configured uploadDirs into MCP `roots/list` entries (`file://` URIs). */
export function buildMcpRoots(uploadDirs?: readonly string[]): McpFilesystemRoot[] {
  return normalizeUploadDirs(uploadDirs).map((dir) => ({
    uri: pathToFileURL(dir).href,
    name: basename(dir) || dir
  }));
}

const DEFAULT_MCP_TOOL_TIMEOUT_MS = 25_000;
const DEFAULT_CLICK_TOOL_TIMEOUT_MS = 8_000;
const DEFAULT_DOM_HELPER_TIMEOUT_MS = 6_000;
const DEFAULT_POST_SNAPSHOT_TIMEOUT_MS = 5_000;
const DEFAULT_POST_CLICK_CAPTURE_BUDGET_MS = 5_000;
const DEFAULT_CLICK_ACT_DEADLINE_MS = 18_000;
const DEFAULT_POST_CLICK_SETTLE_MS = 140;
const DEFAULT_SELECT_PAGE_TIMEOUT_MS = 5_000;
const DEFAULT_SCREENSHOT_TIMEOUT_MS = 15_000;
const DEFAULT_BACKGROUND_SCREENSHOT_TIMEOUT_MS = 4_000;
const DEFAULT_BACKGROUND_SCREENSHOT_DEADLINE_MS = 5_500;
const DEFAULT_SCREENSHOT_DEADLINE_MS = 18_000;
const DEFAULT_SCREENSHOT_ANNOTATE_TIMEOUT_MS = 2_000;
const DEFAULT_PRESS_KEY_TIMEOUT_MS = 10_000;
const DEFAULT_WAIT_SELECTOR_POLL_TIMEOUT_MS = 2_000;
const DEFAULT_NAVIGATION_TIMEOUT_MS = 15_000;
const DEFAULT_DOM_SCAN_TIMEOUT_MS = 2_000;
const DEFAULT_DOM_SCAN_MAX_NODES = 200;

const BROWSER_KEY_ALIASES: Readonly<Record<string, string>> = {
  ctrl: "Control",
  control: "Control",
  cmd: "Meta",
  command: "Meta",
  super: "Meta",
  win: "Meta",
  windows: "Meta",
  meta: "Meta",
  os: "Meta",
  alt: "Alt",
  opt: "Alt",
  option: "Alt",
  shift: "Shift",
  esc: "Escape",
  escape: "Escape",
  del: "Delete",
  delete: "Delete",
  bksp: "Backspace",
  backspace: "Backspace",
  bs: "Backspace",
  ret: "Enter",
  return: "Enter",
  enter: "Enter",
  cr: "Enter",
  tab: "Tab",
  space: "Space",
  spacebar: "Space",
  up: "ArrowUp",
  arrowup: "ArrowUp",
  down: "ArrowDown",
  arrowdown: "ArrowDown",
  left: "ArrowLeft",
  arrowleft: "ArrowLeft",
  right: "ArrowRight",
  arrowright: "ArrowRight",
  pgup: "PageUp",
  pageup: "PageUp",
  pgdn: "PageDown",
  pgdown: "PageDown",
  pagedown: "PageDown",
  home: "Home",
  end: "End",
  ins: "Insert",
  insert: "Insert"
};

const PRIMARY_MODIFIER_KEYS: ReadonlySet<string> = new Set(["Control", "Meta", "Alt"]);

/**
 * Normalize keyboard shortcuts and key aliases for `chrome-devtools-mcp` `press_key`:
 * - Maps common aliases (`Ctrl`→`Control`, `Cmd`/`Command`/`Super`/`Win`→`Meta`,
 *   `Opt`/`Option`→`Alt`, `Esc`→`Escape`, `Del`→`Delete`, `Return`→`Enter`, `Spacebar`→`Space`).
 * - Fixes uppercase single-letter combo hangs (`Control+A`→`Control+a`, `Ctrl+V`→`Control+v`)
 *   when modifiers include Control/Meta/Alt WITHOUT Shift, while preserving
 *   `Control+Shift+A`, `Shift+A`, and standalone `A`.
 */
export function normalizeBrowserKey(rawKey: string): string {
  if (rawKey === " ") return "Space";
  const trimmed = rawKey.trim();
  if (trimmed === "") return "";
  const parts: string[] = [];
  let buf = "";
  for (const ch of trimmed) {
    if (ch === "+" && buf.length > 0) {
      parts.push(buf.trim());
      buf = "";
    } else {
      buf += ch;
    }
  }
  if (buf.length > 0) parts.push(buf.trim());
  if (parts.length === 0) return trimmed;

  const normalizeToken = (token: string): string => {
    const lower = token.toLowerCase();
    const mapped = BROWSER_KEY_ALIASES[lower];
    if (mapped !== undefined) return mapped;
    const fnMatch = /^f([1-9]|1\d|2[0-4])$/i.exec(token);
    if (fnMatch !== null) return `F${fnMatch[1]}`;
    return token;
  };

  const normalized = parts.map(normalizeToken);
  if (normalized.length === 1) return normalized[0] as string;

  const rawModifiers = normalized.slice(0, -1);
  const modifiers: string[] = [];
  const seen = new Set<string>();
  for (const mod of rawModifiers) {
    if (seen.has(mod)) continue;
    seen.add(mod);
    modifiers.push(mod);
  }
  let primary = normalized[normalized.length - 1] as string;
  const hasPrimaryModifier = modifiers.some((m) => PRIMARY_MODIFIER_KEYS.has(m));
  const hasShift = modifiers.includes("Shift");
  if (hasPrimaryModifier && !hasShift && /^[A-Z]$/.test(primary)) {
    primary = primary.toLowerCase();
  }
  return [...modifiers, primary].join("+");
}

function stripDomSyntheticNodes(nodes: readonly A11yNode[]): A11yNode[] {
  const out: A11yNode[] = [];
  for (const node of nodes) {
    if (node.key !== undefined && node.key.startsWith("dom:")) continue;
    if (node.children !== undefined && node.children.length > 0) {
      const kids = stripDomSyntheticNodes(node.children);
      out.push({ ...node, ...(kids.length > 0 ? { children: kids } : { children: undefined }) });
    } else {
      out.push(node);
    }
  }
  return out;
}
const VALUE_CARRYING_ACT_KINDS: ReadonlySet<string> = new Set(["fill", "type", "select"]);
const READ_ONLY_CDT_TOOLS: ReadonlySet<string> = new Set([
  "list_pages",
  "select_page",
  "take_snapshot",
  "take_screenshot",
  "wait_for"
]);
const TRANSPORT_DEATH_CODES: ReadonlySet<string> = new Set([
  "EPIPE",
  "ECONNRESET",
  "ERR_STREAM_DESTROYED",
  "ERR_STREAM_WRITE_AFTER_END",
  "EOF",
  "ESHUTDOWN"
]);

class McpToolTimeoutError extends Error {
  constructor(readonly toolName: string, readonly timeoutMs: number) {
    super(`chrome-devtools-mcp tool "${toolName}" timed out after ${timeoutMs}ms.`);
    this.name = "McpToolTimeoutError";
  }
}

function isTimeoutFailure(error: unknown): boolean {
  if (error instanceof McpToolTimeoutError) return true;
  if (error instanceof AnyError && error.code === "wait_timeout") return true;
  if (isRecord(error) && error.code === -32001) return true;
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    if (code === -32001) return true;
    return /\b(?:timed?\s*out|timeout)\b/i.test(error.message);
  }
  return false;
}

const TRANSPORT_DEATH_MESSAGE_RE =
  /\b(?:connection closed|not connected|transport(?: is)? closed|closed(?: mcp)? transport|broken pipe|epipe|stream (?:was )?destroyed|write after end|child(?: process)? exited|process exited|stdio.*closed)\b/i;

const REQUEST_CANCELLED_MESSAGE_RE = /\brequest(?:\s+was)?\s+cancel(?:led|ed)\b/i;

function isTransportDeathError(
  error: unknown,
  options?: { transportClosed?: boolean }
): boolean {
  if (error instanceof AnyError || isTimeoutFailure(error)) return false;
  const message =
    error instanceof Error
      ? error.message
      : isRecord(error) && typeof error.message === "string"
        ? error.message
        : "";
  // @modelcontextprotocol/sdk reuses ErrorCode.ConnectionClosed (-32000) for
  // "Request was cancelled" even when the stdio child is completely alive.
  // Never kill or respawn --autoConnect on a cancelled request.
  if (REQUEST_CANCELLED_MESSAGE_RE.test(message)) return false;
  const code =
    error instanceof Error
      ? (error as { code?: unknown }).code
      : isRecord(error)
        ? error.code
        : undefined;
  if (typeof code === "string" && TRANSPORT_DEATH_CODES.has(code)) return true;
  if (code === -32000) {
    // When we know the stdio transport is still open, only treat -32000 as
    // transport death if the message explicitly reports a closed/broken transport.
    if (options?.transportClosed === false && !TRANSPORT_DEATH_MESSAGE_RE.test(message)) {
      return false;
    }
    return true;
  }
  return message !== "" && TRANSPORT_DEATH_MESSAGE_RE.test(message);
}

function normalizeUrlPath(pathname: string): string {
  return pathname.replace(/\/+$/, "");
}

function normalizeUrlFragment(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, " "));
  } catch {
    return value;
  }
}

function matchesOpenedUrl(
  pageUrl: string | undefined,
  requestedUrl: string,
  allowSameOriginPath: boolean
): boolean {
  if (pageUrl === undefined) return false;
  if (pageUrl === requestedUrl) return true;
  try {
    const actual = new URL(pageUrl);
    const expected = new URL(requestedUrl);
    if (actual.origin !== expected.origin) return false;
    if (normalizeUrlPath(actual.pathname) !== normalizeUrlPath(expected.pathname)) return false;
    if (allowSameOriginPath) return true;
    return (
      normalizeUrlFragment(actual.search) === normalizeUrlFragment(expected.search) &&
      normalizeUrlFragment(actual.hash) === normalizeUrlFragment(expected.hash)
    );
  } catch {
    return false;
  }
}

/** Default stdio MCP client for official Google `chrome-devtools-mcp`. */
export async function createChromeDevtoolsMcpCaller(
  options: ChromeDevtoolsMcpCallerOptions = {}
): Promise<OwnedChromeDevtoolsMcpCaller> {
  const defaultTimeoutMs = options.timeoutMs ?? DEFAULT_MCP_TOOL_TIMEOUT_MS;
  const uploadDirs = normalizeUploadDirs(options.uploadDirs);
  const baseArgs = options.args ?? ["-y", "chrome-devtools-mcp@latest", "--autoConnect"];
  const transport = new StdioClientTransport({
    command: options.command ?? "npx",
    args: [
      ...(options.prefixArgs ?? []),
      ...buildChromeDevtoolsMcpArgs(baseArgs, uploadDirs)
    ],
    // Pipe child stderr so upstream startup logs never bleed onto any-use
    // stdout/stderr; keep a small tail for startup failure diagnostics.
    stderr: "pipe"
  });
  let stderrTail = "";
  transport.stderr?.on("data", (chunk: unknown) => {
    stderrTail = `${stderrTail}${String(chunk)}`.slice(-4096);
  });
  const roots = buildMcpRoots(uploadDirs);
  const client = new Client(
    { name: "any-use-driver-browser", version: "0.1.0" },
    { capabilities: { roots: { listChanged: false } } }
  );
  client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots }));
  if (options.onNotification !== undefined) {
    client.fallbackNotificationHandler = async (notification): Promise<void> => {
      try {
        options.onNotification?.(notification.method, notification.params);
      } catch {
        /* notification handlers must never break the client */
      }
    };
  }
  try {
    await client.connect(transport);
  } catch (error) {
    await closeStdioClient(client, transport);
    const detail = stderrTail.trim().split(/\r?\n/).slice(-5).join(" | ");
    const message = error instanceof Error ? error.message : String(error);
    throw detail !== "" ? new Error(`${message} (stderr: ${detail})`, { cause: error }) : error;
  }
  let capturedPid: number | null =
    typeof transport.pid === "number" && Number.isInteger(transport.pid) && transport.pid > 0
      ? transport.pid
      : null;
  const currentPid = (): number | null => {
    if (typeof transport.pid === "number" && Number.isInteger(transport.pid) && transport.pid > 0) {
      capturedPid = transport.pid;
    }
    return capturedPid;
  };
  let transportClosed = false;
  let closingExplicitly = false;
  let exitNotified = false;
  const notifyExit = (reason: string): void => {
    if (exitNotified) return;
    exitNotified = true;
    try {
      options.onExit?.({ pid: currentPid(), reason });
    } catch {
      /* exit hooks must never throw */
    }
  };
  const sdkOnClose = transport.onclose;
  transport.onclose = () => {
    transportClosed = true;
    try {
      sdkOnClose?.();
    } finally {
      notifyExit(closingExplicitly ? "explicit_close" : "transport_closed");
    }
  };
  const caller = (async (
    name: string,
    args?: Record<string, unknown>,
    callOptions?: { timeoutMs?: number }
  ): Promise<McpToolResult> => {
    const timeout = callOptions?.timeoutMs ?? defaultTimeoutMs;
    return (await client.callTool(
      { name, arguments: args ?? {} },
      undefined,
      timeout > 0 ? { timeout } : undefined
    )) as unknown as McpToolResult;
  }) as OwnedChromeDevtoolsMcpCaller;
  Object.defineProperty(caller, "pid", {
    get: () => currentPid(),
    enumerable: true
  });
  caller.isClosed = (): boolean => transportClosed;
  caller.close = async (): Promise<void> => {
    closingExplicitly = true;
    transportClosed = true;
    try {
      await closeStdioClient(client, transport);
    } finally {
      notifyExit("explicit_close");
    }
  };
  return caller;
}

export interface ChromeDevtoolsMcpOptions {
  browser: "chrome" | "edge";
  caller?: McpToolCaller;
  /** Injectable factory for the owned stdio client (used to rebuild after an abnormal exit). */
  callerFactory?: () => Promise<OwnedChromeDevtoolsMcpCaller>;
  command: string;
  args: string[];
  prefixArgs?: string[];
  /** Explicitly allowed upload directories forwarded to chrome-devtools-mcp. */
  uploadDirs?: readonly string[];
  exec: ExecCommandFn;
  timeoutMs: number;
  /** Optional sleep function for bounded post-click frame settle (injectable for tests). */
  sleep?: (ms: number) => Promise<void>;
  /** Receives invalidation hints when upstream pushes resource updates or URL/title changes. */
  onTargetChange?: (target?: string) => void;
  /** Optional JSONL audit log path (defaults to ANY_USE_AUDIT_LOG or <tmpdir>/any-use-browser-connect.jsonl; false disables). */
  auditLogPath?: string | false;
  /** Max audit log file size in bytes before simple `.1` rotation (default 5 MiB). */
  auditMaxBytes?: number;
  /** Optional stderr line sink for concise audit logging. */
  auditStderr?: ((line: string) => void) | false;
  /** Optional structured audit event observer (browser_mcp_spawn / browser_mcp_exit). */
  onAuditEvent?: (event: BrowserMcpProcessAuditEvent) => void;
  /** Optional fallback caller label when no async audit context is active. */
  callerIdentity?: string;
  /** Optional environment map for resolving audit log path and caller identity. */
  env?: NodeJS.ProcessEnv;
}

export interface ChromeDevtoolsActResult extends ActResult {
  /** Internal post-action snapshot nodes extracted from includeSnapshot responses. */
  postSnapshotNodes?: A11yNode[];
}

interface ParsedPage {
  pageId: number;
  id: string;
  title?: string;
  url?: string;
  selected: boolean;
}

function extractPagesSection(text: string): string | undefined {
  const headingMatch = /(?:^|\r?\n)## Pages(?=\r?\n|$)/.exec(text);
  if (headingMatch !== null) {
    const after = text.slice(headingMatch.index + headingMatch[0].length);
    const lines = after.split(/\r?\n/);
    const kept: string[] = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith("## ")) break;
      kept.push(line);
    }
    return kept.join("\n").trim();
  }
  // Never parse AXTree / snapshot body lines (e.g. multiline markdown numbered lists
  // like `1. \`sock_s_getnameinfo()\` ...` inside a textbox) as `list_pages` entries.
  if (
    /(?:^|\r?\n)## Latest page snapshot(?=\r?\n|$)/.test(text) ||
    /(?:^|\r?\n)\s*(?:[-*]\s+)?uid=[^\s]+(?:\s|$)/.test(text)
  ) {
    return undefined;
  }
  return text;
}

function parsePagesText(text: string): Array<Record<string, unknown>> {
  const section = extractPagesSection(text);
  if (section === undefined || section === "") return [];
  const pages: Array<Record<string, unknown>> = [];
  for (const line of section.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const match = trimmed.match(/^(\d+)[:.)]?\s+(.*)$/);
    if (match === null) continue;
    const pageId = Number.parseInt(match[1] as string, 10);
    let rest = (match[2] as string).trim();
    const selected = /\[selected\]|\(selected\)|\bselected\b/i.test(rest);
    rest = rest
      .replace(/\[selected\]|\(selected\)/gi, "")
      .replace(/\s*isolatedContext=\S+/g, "")
      .trim();
    let title: string | undefined;
    let url: string | undefined;
    const titledWithUrl = /^(.*?)\s*\((https?:\/\/[^)]*)\)/.exec(rest);
    if (titledWithUrl !== null) {
      title = (titledWithUrl[1] as string).trim() || undefined;
      url = (titledWithUrl[2] as string).trim();
    } else {
      const urlMatch = rest.match(/(https?:\/\/\S+)/);
      url = urlMatch?.[1];
      const withoutUrl = urlMatch !== null ? rest.replace(urlMatch[0], "").trim() : rest;
      title = withoutUrl !== "" ? withoutUrl : undefined;
    }
    const page: Record<string, unknown> = { id: pageId, pageId, selected };
    if (title !== undefined) page.title = title;
    if (url !== undefined) page.url = url;
    pages.push(page);
  }
  return pages;
}

function parseEvaluateScriptResult(result: McpToolResult): unknown {
  const text = mcpText(result);
  const data = mcpData(result);
  if (isRecord(data)) {
    for (const key of ["result", "value"]) {
      if (Object.prototype.hasOwnProperty.call(data, key)) return data[key];
    }
  }
  const fence = /```json\s*\n?([\s\S]*?)\n?```/.exec(text);
  const raw = (fence?.[1] ?? "").trim();
  if (raw !== "") {
    if (raw === "null") return null;
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return raw;
    }
  }
  const trimmed = text.trim();
  if (trimmed !== "") {
    try {
      return JSON.parse(trimmed) as unknown;
    } catch {
      return trimmed;
    }
  }
  return undefined;
}

function requireUploadPaths(req: ActRequest): string[] {
  if (!Array.isArray(req.paths) || req.paths.length === 0) {
    throw new AnyError("invalid_argument", 'act "upload" requires non-empty "paths"', {
      hint: "Pass one or more file paths (CLI: repeatable --file <path>)."
    });
  }
  const paths: string[] = [];
  for (const item of req.paths) {
    if (typeof item !== "string" || item.trim() === "") {
      throw new AnyError("invalid_argument", 'act "upload" requires non-empty string "paths"');
    }
    paths.push(item);
  }
  return paths;
}

export function extractSnapshotSection(text: string): string {
  const headingMatch = /(?:^|\r?\n)## Latest page snapshot(?=\r?\n|$)/.exec(text);
  let after: string;
  if (headingMatch !== null) {
    after = text.slice(headingMatch.index + headingMatch[0].length);
  } else {
    const marker = "## Latest page snapshot";
    const index = text.indexOf(marker);
    if (index < 0) return text;
    after = text.slice(index + marker.length);
  }
  const lines = after.split(/\r?\n/);
  let lastUidLineIndex = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (/^\s*(?:[-*]\s+)?uid=[^\s]+(?:\s|$)/.test(lines[i] as string)) {
      lastUidLineIndex = i;
    }
  }
  let cutIndex = lines.length;
  for (let i = lastUidLineIndex + 1; i < lines.length; i += 1) {
    if (CDT_TRAILING_SECTION_HEADING_RE.test((lines[i] as string).trim())) {
      cutIndex = i;
      break;
    }
  }
  return lines.slice(0, cutIndex).join("\n").trim();
}

export function extractToolChallengeBodyText(raw: string): string {
  if (raw.includes("## Latest page snapshot")) {
    return extractSnapshotSection(raw);
  }
  if (/(?:^|\r?\n)## Pages(?=\r?\n|$)/.test(raw)) {
    const lines = raw.split(/\r?\n/);
    const kept: string[] = [];
    let inPages = false;
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed === "## Pages") {
        inPages = true;
        continue;
      }
      if (inPages && trimmed.startsWith("## ")) {
        inPages = false;
      }
      if (!inPages) kept.push(line);
    }
    return kept.join("\n").trim();
  }
  return raw;
}

function readSavedScreenshotBase64(text: string): string | undefined {
  const match = /Saved screenshot to\s+(.+?)\.?\s*$/m.exec(text);
  if (match === null) return undefined;
  const filePath = (match[1] as string).trim();
  if (filePath === "") return undefined;
  try {
    const bytes = readFileSync(filePath);
    const tmpRoot = resolvePath(os.tmpdir());
    const resolvedFile = resolvePath(filePath);
    if (
      resolvedFile === tmpRoot ||
      resolvedFile.startsWith(tmpRoot.endsWith(pathSep) ? tmpRoot : `${tmpRoot}${pathSep}`)
    ) {
      try {
        unlinkSync(resolvedFile);
      } catch {
        /* best-effort temp cleanup */
      }
    }
    return bytes.toString("base64");
  } catch {
    return undefined;
  }
}

function extractCdtSnapshotNodes(result: McpToolResult): A11yNode[] | undefined {
  const data = mcpData(result);
  if (isRecord(data)) {
    if (data.snapshot !== undefined && data.snapshot !== null) {
      const nodes = nodesFromAny(data.snapshot);
      if (nodes.length > 0) return nodes;
    }
    if (typeof data.role === "string" || Array.isArray(data.children)) {
      const nodes = nodesFromAny(data);
      if (nodes.length > 0) return nodes;
    }
  }
  const text = mcpText(result);
  if (text.includes("## Latest page snapshot")) {
    const section = extractSnapshotSection(text);
    if (section !== "") {
      const nodes = nodesFromAny(section);
      if (nodes.length > 0) return nodes;
    }
  }
  return undefined;
}

/**
 * Thin wrapper around official Google `chrome-devtools-mcp` (v1.17.0).
 *
 * v1.17.0 enables `pageIdRouting` by default: page-scoped tools require a
 * numeric `pageId` argument and use `pageId` (not `pageIdx`). `list_pages`
 * returns numeric IDs, `select_page` takes `{ pageId, bringToFront? }`,
 * `wait_for` takes `text: string[]`, and `click` has no `button` property.
 */
function findUidByMarker(nodes: A11yNode[], marker: string): string | undefined {
  const walk = (list: A11yNode[], exact: boolean): string | undefined => {
    for (const node of list) {
      if (node.key !== undefined && node.name !== undefined) {
        if (exact ? node.name === marker : node.name.includes(marker)) return node.key;
      }
      if (node.children !== undefined) {
        const found = walk(node.children, exact);
        if (found !== undefined) return found;
      }
    }
    return undefined;
  };
  return walk(nodes, true) ?? walk(nodes, false);
}

function findUidByMarkerInRawText(rawText: string, marker: string): string | undefined {
  if (rawText === "" || marker === "") return undefined;
  const escaped = marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const exactRe = new RegExp(`^\\s*(?:[-*]\\s+)?uid=([^\\s]+)\\s+[^\\r\\n]*"${escaped}"`, "m");
  const exact = exactRe.exec(rawText);
  if (exact !== null) return exact[1];
  const lineRe = new RegExp(`^\\s*(?:[-*]\\s+)?uid=([^\\s]+)\\s+[^\\r\\n]*${escaped}`, "m");
  const lineMatch = lineRe.exec(rawText);
  if (lineMatch !== null) return lineMatch[1];
  return undefined;
}

function isClickAtUnavailableError(error: unknown): boolean {
  const msg = error instanceof Error
    ? error.message
    : isRecord(error) && typeof error.message === "string"
      ? error.message
      : String(error);
  return /unknown tool|tool\s+\S+\s+(?:is\s+)?disabled|tool .*not found|not registered|experimentalvision|not enabled|method not found|unsupported|\bdisabled\b/i.test(
    msg
  );
}

function isUploadProxyFailure(error: unknown): boolean {
  if (error instanceof AnyError) {
    if (
      error.code === "permission_denied" ||
      error.code === "challenge_detected" ||
      error.code === "wait_timeout" ||
      error.code === "target_offline"
    ) {
      return false;
    }
  }
  const msg = error instanceof Error ? error.message : String(error);
  return /failed to upload file|file chooser|could not accept the file|not a file input|element is not an <input>/i.test(
    msg
  );
}

function isNonNativeFillError(error: unknown): boolean {
  if (error instanceof AnyError) {
    if (
      error.code === "stale_ref" ||
      error.code === "not_found" ||
      error.code === "permission_denied" ||
      error.code === "challenge_detected" ||
      error.code === "wait_timeout" ||
      error.code === "target_offline"
    ) {
      return false;
    }
  }
  const msg = error instanceof Error ? error.message : String(error);
  return /not an <input>|not editable|cannot fill|failed to interact|element is not|non-input|contenteditable|cannot type/i.test(
    msg
  );
}

function isClickInteractiveFallbackError(error: unknown): boolean {
  if (error instanceof AnyError) {
    if (
      error.code === "stale_ref" ||
      error.code === "not_found" ||
      error.code === "permission_denied" ||
      error.code === "challenge_detected" ||
      error.code === "target_offline"
    ) {
      return false;
    }
    if (error.code === "wait_timeout") return true;
  }
  const msg = error instanceof Error ? error.message : String(error);
  return /did not become interactive|failed to interact|timed?\s*out|timeout|not clickable|intercepted|obscured|covered/i.test(
    msg
  );
}

function hasNewDomInteractiveItems(
  previousNodes: readonly A11yNode[] | undefined,
  domItems: readonly DomInteractiveCandidate[]
): boolean {
  if (previousNodes === undefined || previousNodes.length === 0 || domItems.length === 0) {
    return false;
  }
  const existingNames = new Set<string>();
  const walk = (list: readonly A11yNode[], inGridContext: boolean): void => {
    for (const node of list) {
      const roleKey = node.role.toLowerCase();
      if (isInteractiveNode(node, inGridContext)) {
        const name = normLabelText(deriveNodeDisplayName(node) ?? node.name);
        if (name !== "") existingNames.add(name);
      }
      if (node.children !== undefined && node.children.length > 0) {
        walk(node.children, inGridContext || GRID_CONTAINER_ROLES.has(roleKey));
      }
    }
  };
  walk(previousNodes, false);
  return domItems.some((item) => {
    const name = normLabelText(item.name);
    return name !== "" && !existingNames.has(name);
  });
}

function normalizedSelector(req: ActRequest): string | undefined {
  return typeof req.selector === "string" && req.selector.trim() !== "" ? req.selector.trim() : undefined;
}

function domRefSelector(upstreamRef: string | undefined): string | undefined {
  if (upstreamRef === undefined || !upstreamRef.startsWith("dom:")) return undefined;
  const domId = upstreamRef.slice("dom:".length).trim();
  if (domId === "" || !/^[A-Za-z0-9._-]+$/.test(domId)) return undefined;
  return `[data-any-ref="${domId}"]`;
}

function extractDomLocator(req: ActRequest): DomTargetLocator | undefined {
  const selector = normalizedSelector(req);
  const matchText =
    typeof req.matchText === "string" && req.matchText.trim() !== ""
      ? req.matchText.trim()
      : !VALUE_CARRYING_ACT_KINDS.has(req.kind) &&
          typeof req.text === "string" &&
          req.text.trim() !== ""
        ? req.text.trim()
        : undefined;
  const label =
    typeof req.label === "string" && req.label.trim() !== "" ? req.label.trim() : undefined;
  const placeholder =
    typeof req.placeholder === "string" && req.placeholder.trim() !== ""
      ? req.placeholder.trim()
      : undefined;
  const near =
    typeof req.near === "string" && req.near.trim() !== "" ? req.near.trim() : undefined;
  if (
    selector === undefined &&
    matchText === undefined &&
    label === undefined &&
    placeholder === undefined &&
    near === undefined
  ) {
    return undefined;
  }
  return {
    ...(selector !== undefined ? { selector } : {}),
    ...(matchText !== undefined ? { text: matchText } : {}),
    ...(label !== undefined ? { label } : {}),
    ...(placeholder !== undefined ? { placeholder } : {}),
    ...(near !== undefined ? { near } : {})
  };
}

function describeDomLocator(locator: DomTargetLocator): string {
  if (
    locator.selector !== undefined &&
    locator.text === undefined &&
    locator.label === undefined &&
    locator.placeholder === undefined &&
    locator.near === undefined
  ) {
    return `CSS selector ${JSON.stringify(locator.selector)}`;
  }
  const parts: string[] = [];
  if (locator.selector !== undefined) parts.push(`selector=${JSON.stringify(locator.selector)}`);
  if (locator.text !== undefined) parts.push(`text=${JSON.stringify(locator.text)}`);
  if (locator.label !== undefined) parts.push(`label=${JSON.stringify(locator.label)}`);
  if (locator.placeholder !== undefined) parts.push(`placeholder=${JSON.stringify(locator.placeholder)}`);
  if (locator.near !== undefined) parts.push(`near=${JSON.stringify(locator.near)}`);
  return `locator (${parts.join(", ")})`;
}

function locatorResultMeta(locator: DomTargetLocator): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (locator.selector !== undefined) out.selector = locator.selector;
  if (locator.text !== undefined) out.matchText = locator.text;
  if (locator.label !== undefined) out.label = locator.label;
  if (locator.placeholder !== undefined) out.placeholder = locator.placeholder;
  if (locator.near !== undefined) out.near = locator.near;
  return out;
}

function normLabelText(value: string | undefined): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().toLowerCase() : "";
}

function rectsSubstantiallyOverlap(a: A11yRect, b: A11yRect): boolean {
  const ix1 = Math.max(a.x, b.x);
  const iy1 = Math.max(a.y, b.y);
  const ix2 = Math.min(a.x + a.width, b.x + b.width);
  const iy2 = Math.min(a.y + a.height, b.y + b.height);
  const interArea = Math.max(0, ix2 - ix1) * Math.max(0, iy2 - iy1);
  if (interArea <= 0) return false;
  const minArea = Math.min(a.width * a.height, b.width * b.height);
  const unionArea = a.width * a.height + b.width * b.height - interArea;
  return (minArea > 0 && interArea / minArea >= 0.85) || (unionArea > 0 && interArea / unionArea >= 0.75);
}

/**
 * Deduplicate synthetic DOM interactive candidates against the CDP AXTree and
 * append surviving non-ARIA SPA controls (`dom:dom-N`) cleanly without bloating
 * or duplicating native AX controls.
 */
export function mergeDomInteractiveNodes(
  axNodes: A11yNode[],
  domCandidates: readonly DomInteractiveCandidate[]
): A11yNode[] {
  if (domCandidates.length === 0) return axNodes;
  const axNameCounts = new Map<string, number>();
  const axEditableNames = new Map<string, number>();
  const axFileInputNames = new Set<string>();
  const axRects: A11yRect[] = [];
  let axEditableUnnamed = 0;

  const collectAx = (list: A11yNode[], inGridContext: boolean): void => {
    for (const node of list) {
      const roleKey = node.role.toLowerCase();
      const interactive = isInteractiveNode(node, inGridContext);
      if (interactive) {
        const name = normLabelText(deriveNodeDisplayName(node) ?? node.name);
        if (name !== "") {
          axNameCounts.set(name, (axNameCounts.get(name) ?? 0) + 1);
        }
        if (roleKey === "file-input") {
          axFileInputNames.add(name);
        }
        if (node.editable === true || roleKey === "textbox" || roleKey === "searchbox") {
          if (name !== "") axEditableNames.set(name, (axEditableNames.get(name) ?? 0) + 1);
          else axEditableUnnamed += 1;
        }
        if (node.rect !== undefined && node.rect.width > 0 && node.rect.height > 0) {
          axRects.push(node.rect);
        }
      }
      if (node.children !== undefined && node.children.length > 0) {
        collectAx(node.children, inGridContext || GRID_CONTAINER_ROLES.has(roleKey));
      }
    }
  };
  collectAx(axNodes, false);

  const synthetic: A11yNode[] = [];
  for (const cand of domCandidates) {
    if (!cand || typeof cand.refId !== "string" || cand.refId.trim() === "") continue;
    const role = typeof cand.role === "string" && cand.role.trim() !== "" ? cand.role.trim() : "clickable";
    const normName = normLabelText(cand.name);

    if (role === "file-input") {
      if (axFileInputNames.has(normName) && normName !== "") continue;
    } else {
      if (
        cand.rect !== undefined &&
        cand.rect.width > 0 &&
        cand.rect.height > 0 &&
        axRects.some((r) => rectsSubstantiallyOverlap(cand.rect as A11yRect, r))
      ) {
        continue;
      }
      if (cand.editable === true) {
        if (normName !== "" && (axEditableNames.get(normName) ?? 0) > 0) {
          axEditableNames.set(normName, (axEditableNames.get(normName) ?? 1) - 1);
          continue;
        }
        if (normName === "" && axEditableUnnamed > 0) {
          axEditableUnnamed -= 1;
          continue;
        }
      }
      if (normName !== "" && (axNameCounts.get(normName) ?? 0) > 0) {
        axNameCounts.set(normName, (axNameCounts.get(normName) ?? 1) - 1);
        continue;
      }
    }

    const node: A11yNode = {
      role,
      interactive: true,
      key: `dom:${cand.refId}`,
      ...(typeof cand.name === "string" && cand.name.trim() !== "" ? { name: cand.name.trim() } : {}),
      ...(cand.editable === true ? { editable: true } : {}),
      ...(cand.rect !== undefined ? { rect: { ...cand.rect } } : {})
    };
    synthetic.push(node);
  }

  if (synthetic.length === 0) return axNodes;
  if (axNodes.length === 1) {
    const root = axNodes[0] as A11yNode;
    return [{ ...root, children: [...(root.children ?? []), ...synthetic] }];
  }
  return [...axNodes, ...synthetic];
}

export class ChromeDevtoolsMcpUpstream {
  private caller: McpToolCaller | undefined;
  private ownedCaller: OwnedChromeDevtoolsMcpCaller | undefined;
  private connectingPromise: Promise<McpToolCaller> | undefined;
  private closingPromise: Promise<void> | undefined;
  private readonly pageIdByTab = new Map<string, number>();
  private readonly uploadDirs: readonly string[];
  private readonly auditWriter: BrowserAuditWriter;
  private spawnCount = 0;
  private activeSpawnCount = 0;
  private activePid: number | null = null;
  private activeExitLogged = false;
  private nextSpawnReason = "initial";
  private lastSelectedPageId?: number;
  private pageMeta = new Map<string, string>();
  private pageInfoById = new Map<number, { title?: string; url?: string }>();
  private clickAtAvailable: boolean | undefined;
  private uploadMarkerSeq = 0;

  constructor(private readonly opts: ChromeDevtoolsMcpOptions) {
    this.caller = opts.caller;
    this.uploadDirs = normalizeUploadDirs(opts.uploadDirs);
    const auditFilePath = resolveAuditLogPath({
      ...(opts.auditLogPath !== undefined ? { auditLogPath: opts.auditLogPath } : {}),
      ...(opts.env !== undefined ? { env: opts.env } : {})
    });
    this.auditWriter = new BrowserAuditWriter({
      filePath: auditFilePath,
      ...(opts.auditMaxBytes !== undefined ? { maxBytes: opts.auditMaxBytes } : {}),
      ...(typeof opts.auditStderr === "function" ? { stderr: opts.auditStderr } : {}),
      ...(opts.onAuditEvent !== undefined
        ? {
            onEvent: (event) => {
              if (event.event === "browser_mcp_spawn" || event.event === "browser_mcp_exit") {
                opts.onAuditEvent?.(event);
              }
            }
          }
        : {})
    });
  }

  private auditContextSnapshot(): {
    triggerOp: string | null;
    triggerTarget: string | null;
    caller: string | null;
  } {
    const ctx = getBrowserAuditContext();
    const caller =
      ctx?.caller ??
      this.opts.callerIdentity ??
      resolveCallerIdentity({ role: "local", env: this.opts.env });
    return {
      triggerOp: ctx?.triggerOp ?? null,
      triggerTarget: ctx?.triggerTarget ?? null,
      caller
    };
  }

  private withDriverAuditContext<T>(op: string, target: string, fn: () => T): T {
    const outer = getBrowserAuditContext();
    const triggerOp = outer?.triggerOp ?? op;
    const triggerTarget = outer?.triggerTarget ?? target;
    const caller =
      outer?.caller ??
      this.opts.callerIdentity ??
      resolveCallerIdentity({ role: "local", env: this.opts.env });
    return runWithBrowserAuditContext({ caller, triggerOp, triggerTarget }, fn);
  }

  private emitProcessAudit(
    event: "browser_mcp_spawn" | "browser_mcp_exit",
    info: {
      pid: number | null;
      spawnCount: number;
      reason: string;
      triggerOp?: string | null;
      triggerTarget?: string | null;
      caller?: string | null;
    }
  ): void {
    const fallback = this.auditContextSnapshot();
    const payload: BrowserMcpProcessAuditEvent = {
      ts: new Date().toISOString(),
      event,
      pid: info.pid,
      spawnCount: info.spawnCount,
      reason: info.reason,
      args: redactAuditArgs(this.resolvedSpawnArgs()),
      triggerOp: info.triggerOp !== undefined ? info.triggerOp : fallback.triggerOp,
      triggerTarget: info.triggerTarget !== undefined ? info.triggerTarget : fallback.triggerTarget,
      caller: info.caller !== undefined ? info.caller : fallback.caller
    };
    this.auditWriter.write(payload);
  }

  /** Normalized upload directories forwarded to chrome-devtools-mcp. */
  configuredUploadDirs(): readonly string[] {
    return this.uploadDirs;
  }

  /** Full argument list used when spawning chrome-devtools-mcp over stdio. */
  resolvedSpawnArgs(): string[] {
    return [
      ...(this.opts.prefixArgs ?? []),
      ...buildChromeDevtoolsMcpArgs(this.opts.args, this.uploadDirs)
    ];
  }

  async available(): Promise<boolean> {
    if (this.opts.caller !== undefined) return true;
    const probeTimeoutMs = Math.min(this.opts.timeoutMs, 15_000);
    if ((this.opts.prefixArgs ?? []).length > 0) {
      return (
        await this.opts.exec(this.opts.command, [...(this.opts.prefixArgs ?? []), "--version"], {
          timeoutMs: probeTimeoutMs
        })
      ).exitCode === 0;
    }
    return (
      await this.opts.exec("npx", ["--no-install", "chrome-devtools-mcp", "--version"], {
        timeoutMs: probeTimeoutMs
      })
    ).exitCode === 0;
  }

  async close(): Promise<void> {
    await this.dropOwnedCaller(undefined, "explicit_close");
  }

  private async ensureCaller(): Promise<McpToolCaller> {
    if (this.closingPromise !== undefined) {
      await this.closingPromise;
    }
    if (this.ownedCaller !== undefined && this.ownedCaller.isClosed?.() === true) {
      const dead = this.ownedCaller;
      this.ownedCaller = undefined;
      if (this.caller === dead) this.caller = undefined;
      this.lastSelectedPageId = undefined;
      this.clickAtAvailable = undefined;
      this.pageMeta.clear();
      this.pageInfoById.clear();
      if (!this.activeExitLogged && this.activeSpawnCount > 0) {
        this.activeExitLogged = true;
        this.nextSpawnReason = "respawn_after_exit";
        this.emitProcessAudit("browser_mcp_exit", {
          pid: this.activePid,
          spawnCount: this.activeSpawnCount,
          reason: "transport_closed"
        });
      }
    }
    if (this.caller !== undefined) return this.caller;
    if (this.connectingPromise !== undefined) return this.connectingPromise;
    const spawnCount = ++this.spawnCount;
    const reason = this.nextSpawnReason;
    const triggerCtx = this.auditContextSnapshot();
    let createdRef: OwnedChromeDevtoolsMcpCaller | undefined;
    const factory = this.opts.callerFactory ?? (() => createChromeDevtoolsMcpCaller({
      command: this.opts.command,
      args: this.opts.args,
      ...(this.opts.prefixArgs !== undefined ? { prefixArgs: this.opts.prefixArgs } : {}),
      ...(this.uploadDirs.length > 0 ? { uploadDirs: this.uploadDirs } : {}),
      timeoutMs: this.callTimeoutFor("take_snapshot"),
      onNotification: (method, params) => this.handleNotification(method, params),
      onExit: (exitInfo) => {
        if (createdRef !== undefined && this.ownedCaller === createdRef) {
          this.ownedCaller = undefined;
          if (this.caller === createdRef) this.caller = undefined;
          this.lastSelectedPageId = undefined;
          this.clickAtAvailable = undefined;
          this.pageMeta.clear();
          this.pageInfoById.clear();
        }
        if (this.activeSpawnCount === spawnCount && !this.activeExitLogged) {
          this.activeExitLogged = true;
          this.nextSpawnReason =
            exitInfo.reason === "explicit_close" ? "respawn_after_close" : "respawn_after_exit";
          this.emitProcessAudit("browser_mcp_exit", {
            pid: exitInfo.pid,
            spawnCount,
            reason: exitInfo.reason
          });
        }
      }
    }));
    const pending = factory().then(
      (created) => {
        createdRef = created;
        const pid =
          typeof created.pid === "number" && Number.isInteger(created.pid) && created.pid > 0
            ? created.pid
            : null;
        this.ownedCaller = created;
        this.caller = created;
        this.activeSpawnCount = spawnCount;
        this.activePid = pid;
        this.activeExitLogged = false;
        this.emitProcessAudit("browser_mcp_spawn", {
          pid,
          spawnCount,
          reason,
          ...triggerCtx
        });
        return created;
      },
      (error) => {
        this.nextSpawnReason = "respawn_after_connect_error";
        this.emitProcessAudit("browser_mcp_spawn", {
          pid: null,
          spawnCount,
          reason,
          ...triggerCtx
        });
        this.emitProcessAudit("browser_mcp_exit", {
          pid: null,
          spawnCount,
          reason: "connect_failed",
          ...triggerCtx
        });
        throw error;
      }
    );
    this.connectingPromise = pending;
    try {
      return await pending;
    } finally {
      if (this.connectingPromise === pending) this.connectingPromise = undefined;
    }
  }

  private async dropOwnedCaller(
    expectedCaller?: McpToolCaller,
    reason = "explicit_close"
  ): Promise<void> {
    const owned = this.ownedCaller;
    if (expectedCaller !== undefined && owned !== expectedCaller) return;
    const spawnCount = this.activeSpawnCount;
    const pid =
      owned !== undefined && typeof owned.pid === "number" && owned.pid > 0
        ? owned.pid
        : this.activePid;
    const shouldLogExit = owned !== undefined && !this.activeExitLogged && spawnCount > 0;
    this.ownedCaller = undefined;
    if (this.caller === owned) this.caller = undefined;
    if (shouldLogExit) this.activeExitLogged = true;
    this.nextSpawnReason =
      reason === "transport_death_rebuild" ? "respawn_after_transport_death" : "respawn_after_close";
    this.lastSelectedPageId = undefined;
    this.clickAtAvailable = undefined;
    this.pageMeta.clear();
    this.pageInfoById.clear();
    if (owned !== undefined) {
      const closing = (async (): Promise<void> => {
        try {
          await owned.close();
        } catch {
          /* already gone */
        } finally {
          if (shouldLogExit) {
            this.emitProcessAudit("browser_mcp_exit", {
              pid,
              spawnCount,
              reason
            });
          }
        }
      })();
      this.closingPromise = closing;
      try {
        await closing;
      } finally {
        if (this.closingPromise === closing) this.closingPromise = undefined;
      }
    }
  }

  private emitTargetChange(target?: string): void {
    try {
      this.opts.onTargetChange?.(target);
    } catch {
      /* listener errors must not break tool handling */
    }
  }

  private handleNotification(method: string, params?: unknown): void {
    if (!/resources\/updated|page|url|title|navigat/i.test(method)) return;
    let target: string | undefined;
    if (isRecord(params)) {
      const pageId = num(params.pageId) ?? num(params.page_id);
      if (pageId !== undefined) target = `browser:${this.opts.browser}:${String(pageId)}`;
      else if (typeof params.target === "string") target = params.target;
    }
    this.emitTargetChange(target);
  }

  private pageTarget(pageId: number): string {
    return `browser:${this.opts.browser}:${pageId}`;
  }

  private rememberPageInfo(pageId: number, info: { title?: string; url?: string }): void {
    const prev = this.pageInfoById.get(pageId) ?? {};
    const title = info.title !== undefined && info.title !== "" ? info.title : prev.title;
    const url = info.url !== undefined && info.url !== "" ? info.url : prev.url;
    if (title !== undefined || url !== undefined) {
      this.pageInfoById.set(pageId, {
        ...(title !== undefined ? { title } : {}),
        ...(url !== undefined ? { url } : {})
      });
    }
  }

  private parseDomChallenge(raw: unknown): DomChallengeDetection | null {
    if (!isRecord(raw)) return null;
    const provider = str(raw.provider);
    const signal = str(raw.signal);
    if (provider === undefined || signal === undefined) return null;
    return {
      provider,
      signal,
      ...(typeof raw.url === "string" ? { url: raw.url } : {}),
      ...(typeof raw.title === "string" ? { title: raw.title } : {})
    };
  }

  private extractPageContext(
    pageId: number,
    result?: McpToolResult,
    fallbackUrl?: string,
    fallbackTitle?: string,
    domMeta?: { pageTitle?: string; pageUrl?: string }
  ): { target: string; url: string; title: string } {
    // Priority: domScan.pageTitle -> structured result title -> RootWebArea depth-0 root title
    //           -> ## Pages section -> explicit fallback -> cached list_pages title.
    let url: string | undefined = str(domMeta?.pageUrl);
    let title: string | undefined = str(domMeta?.pageTitle);
    if (result !== undefined) {
      const data = mcpData(result);
      if (isRecord(data)) {
        url = url ?? str(data.pageUrl) ?? str(data.url);
        title = title ?? str(data.pageTitle) ?? str(data.title);
      }
      if (url === undefined || title === undefined) {
        const rawText = typeof data === "string" ? data : mcpText(result);
        if (rawText !== "") {
          const snapshotText = rawText.includes("## Latest page snapshot")
            ? extractSnapshotSection(rawText)
            : rawText;
          const rootMeta = extractRootWebAreaMeta(snapshotText);
          if (rootMeta !== undefined) {
            title = title ?? rootMeta.title;
            url = url ?? rootMeta.url;
          }
        }
      }
      if (url === undefined || title === undefined) {
        const pages = this.parsePagesResult(result);
        const match = pages.find((page) => page.pageId === pageId) ?? pages.find((page) => page.selected);
        if (match !== undefined) {
          url = url ?? match.url;
          title = title ?? match.title;
        }
      }
      this.rememberPageInfo(pageId, {
        ...(url !== undefined ? { url } : {}),
        ...(title !== undefined ? { title } : {})
      });
    } else if (url !== undefined || title !== undefined) {
      this.rememberPageInfo(pageId, {
        ...(url !== undefined ? { url } : {}),
        ...(title !== undefined ? { title } : {})
      });
    }
    const cached = this.pageInfoById.get(pageId);
    return {
      target: this.pageTarget(pageId),
      url: url ?? fallbackUrl ?? cached?.url ?? "",
      title: title ?? fallbackTitle ?? cached?.title ?? ""
    };
  }

  private assertNoToolChallenge(
    pageId: number,
    result: McpToolResult,
    extraParts?: unknown[],
    fallbackUrl?: string,
    fallbackTitle?: string,
    domMeta?: { pageTitle?: string; pageUrl?: string }
  ): void {
    const ctx = this.extractPageContext(pageId, result, fallbackUrl, fallbackTitle, domMeta);
    const bodyText = extractToolChallengeBodyText(mcpText(result));
    const filteredExtras = (extraParts ?? []).map((part) =>
      typeof part === "string" ? extractToolChallengeBodyText(part) : part
    );
    assertNoPageChallenge(ctx, {
      title: ctx.title,
      url: ctx.url,
      text: bodyText,
      extraParts: filteredExtras
    });
  }

  private throwDomChallenge(pageId: number, challenge: DomChallengeDetection): never {
    const cached = this.pageInfoById.get(pageId);
    const url = challenge.url !== undefined && challenge.url !== "" ? challenge.url : (cached?.url ?? "");
    const title = challenge.title !== undefined && challenge.title !== "" ? challenge.title : (cached?.title ?? "");
    this.rememberPageInfo(pageId, { url, title });
    throw challengeError(
      `Human-verification challenge detected (${challenge.provider}: ${challenge.signal}).`,
      {
        provider: challenge.provider,
        signal: challenge.signal,
        url,
        title,
        target: this.pageTarget(pageId)
      }
    );
  }

  private observePageResult(pageId: number, result: McpToolResult): void {
    const data = mcpData(result);
    if (!isRecord(data)) return;
    const url = str(data.url);
    const title = str(data.title);
    if (url === undefined && title === undefined) return;
    this.rememberPageInfo(pageId, {
      ...(url !== undefined ? { url } : {}),
      ...(title !== undefined ? { title } : {})
    });
    const key = String(pageId);
    const next = `${title ?? ""}|${url ?? ""}`;
    const previous = this.pageMeta.get(key);
    this.pageMeta.set(key, next);
    if (previous !== undefined && previous !== next) {
      this.emitTargetChange(this.pageTarget(pageId));
    }
  }

  private callTimeoutFor(name: string, overrideMs?: number): number {
    if (overrideMs !== undefined && Number.isFinite(overrideMs) && overrideMs > 0) {
      return Math.max(1, Math.trunc(overrideMs));
    }
    const base = Number.isFinite(this.opts.timeoutMs) && this.opts.timeoutMs > 0
      ? this.opts.timeoutMs
      : DEFAULT_MCP_TOOL_TIMEOUT_MS;
    const cap =
      name === "take_screenshot"
        ? DEFAULT_SCREENSHOT_TIMEOUT_MS
        : name === "click" || name === "click_at"
          ? DEFAULT_CLICK_TOOL_TIMEOUT_MS
          : name === "select_page"
            ? DEFAULT_SELECT_PAGE_TIMEOUT_MS
            : name === "press_key"
              ? DEFAULT_PRESS_KEY_TIMEOUT_MS
              : DEFAULT_MCP_TOOL_TIMEOUT_MS;
    return Math.max(1, Math.trunc(Math.min(base, cap)));
  }

  private async settleBrief(ms: number): Promise<void> {
    if (ms <= 0) return;
    if (this.opts.sleep !== undefined) {
      await this.opts.sleep(ms);
      return;
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      timer.unref?.();
    });
  }

  private clickActBudget(): { totalMs: number; remainingMs: () => number } {
    const base =
      Number.isFinite(this.opts.timeoutMs) && this.opts.timeoutMs > 0
        ? this.opts.timeoutMs
        : DEFAULT_CLICK_ACT_DEADLINE_MS;
    const totalMs = Math.max(1, Math.trunc(Math.min(base, DEFAULT_CLICK_ACT_DEADLINE_MS)));
    const deadlineAt = Date.now() + totalMs;
    return {
      totalMs,
      remainingMs: () => Math.max(0, deadlineAt - Date.now())
    };
  }

  private upstreamNavigationTimeoutMs(toolName: string): number {
    const toolTimeoutMs = this.callTimeoutFor(toolName);
    const bounded =
      toolTimeoutMs > 3_000
        ? Math.min(DEFAULT_NAVIGATION_TIMEOUT_MS, toolTimeoutMs - 3_000)
        : Math.max(1, Math.trunc(toolTimeoutMs * 0.75));
    return Math.max(1, Math.trunc(bounded));
  }

  private backgroundScreenshotUnavailableError(timeoutMs: number): AnyError {
    return new AnyError(
      "background_unavailable",
      `Background browser screenshot timed out after ${timeoutMs}ms because the target tab is not producing compositor frames in the background.`,
      {
        retryable: true,
        sideEffectDelivered: "no",
        hint:
          "Headful Chrome suspends hidden background tabs. Prefer snapshot (100% background), connect to a headless Chrome via --cdp-url, or pass --foreground only after explicit user approval."
      }
    );
  }

  private timeoutError(name: string, timeoutMs: number, error: unknown): AnyError {
    const message =
      error instanceof AnyError
        ? error.message
        : `chrome-devtools-mcp tool "${name}" timed out after ${timeoutMs}ms.`;
    return new AnyError("wait_timeout", message, {
      retryable: true,
      sideEffectDelivered: READ_ONLY_CDT_TOOLS.has(name) ? "no" : "maybe",
      hint:
        "The page or operation timed out while keeping the approved chrome-devtools-mcp session alive, so retrying or calling targets will not trigger a new Chrome remote-debugging approval popup."
    });
  }

  private async invokeTool(
    caller: McpToolCaller,
    name: string,
    args: Record<string, unknown>,
    timeoutMs: number
  ): Promise<McpToolResult> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const callPromise = caller(name, args, { timeoutMs });
    // Prevent unhandled rejections if the local timeout wins before caller settles.
    callPromise.catch(() => { /* handled via race */ });
    const result = await new Promise<McpToolResult>((resolve, reject) => {
      timer = setTimeout(() => {
        reject(new McpToolTimeoutError(name, timeoutMs));
      }, timeoutMs);
      timer.unref?.();
      callPromise.then(resolve, reject);
    }).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
    if (result.isError === true) {
      throw mapUpstreamError(mcpText(result) || `chrome-devtools-mcp tool ${name} failed`);
    }
    return result;
  }

  private async tool(
    name: string,
    args: Record<string, unknown> = {},
    options?: { timeoutMs?: number }
  ): Promise<McpToolResult> {
    const timeoutMs = this.callTimeoutFor(name, options?.timeoutMs);
    const caller = await this.ensureCaller();
    try {
      return await this.invokeTool(caller, name, args, timeoutMs);
    } catch (error) {
      const owned = this.ownedCaller !== undefined && caller === this.ownedCaller;
      const transportClosed =
        owned && typeof this.ownedCaller?.isClosed === "function"
          ? this.ownedCaller.isClosed()
          : undefined;
      if (isTimeoutFailure(error)) {
        // NEVER kill or reset the owned --autoConnect child process on a
        // per-tool timeout: spawning a new --autoConnect process re-triggers
        // Chrome's remote-debugging approval dialog and causes a reset spiral.
        this.lastSelectedPageId = undefined;
        throw this.timeoutError(name, timeoutMs, error);
      }
      // Only reset/rebuild on an actual transport/process death (child exited,
      // EPIPE/broken stdio pipe, closed MCP transport). Semantic errors and
      // cancelled requests are final and never respawn --autoConnect.
      if (!owned || !isTransportDeathError(error, { transportClosed })) throw mapUpstreamError(error);
      await this.dropOwnedCaller(caller, "transport_death_rebuild");
      const rebuilt = await this.ensureCaller();
      try {
        return await this.invokeTool(rebuilt, name, args, timeoutMs);
      } catch (retryError) {
        const retryTransportClosed =
          this.ownedCaller === rebuilt && typeof this.ownedCaller?.isClosed === "function"
            ? this.ownedCaller.isClosed()
            : undefined;
        if (isTimeoutFailure(retryError)) {
          this.lastSelectedPageId = undefined;
          throw this.timeoutError(name, timeoutMs, retryError);
        }
        if (isTransportDeathError(retryError, { transportClosed: retryTransportClosed })) {
          await this.dropOwnedCaller(rebuilt, "transport_death_rebuild");
        }
        throw mapUpstreamError(retryError);
      }
    }
  }

  private parsePagesResult(result: McpToolResult): ParsedPage[] {
    const data = mcpData(result);
    let raw: unknown = data;
    if (isRecord(data)) {
      for (const key of ["pages", "result", "items"]) {
        if (Array.isArray(data[key])) {
          raw = data[key];
          break;
        }
      }
    }
    if (typeof raw === "string") raw = parsePagesText(raw);
    if (!Array.isArray(raw)) {
      const text = mcpText(result);
      raw = text.trim() !== "" ? parsePagesText(text) : [];
    }
    if (!Array.isArray(raw)) return [];
    const pages: ParsedPage[] = [];
    raw.forEach((entry, index) => {
      if (!isRecord(entry)) return;
      const numericId = num(entry.id) ?? num(entry.pageId) ?? num(entry.__pageId);
      const pageId = numericId ?? index + 1;
      const id = str(entry.id) ?? str(entry.pageId) ?? String(pageId);
      const title = str(entry.title) ?? str(entry.name);
      const url = str(entry.url);
      pages.push({
        pageId,
        id,
        ...(title !== undefined ? { title } : {}),
        ...(url !== undefined ? { url } : {}),
        selected: entry.selected === true || entry.active === true
      });
    });
    return pages;
  }

  private async listPages(timeoutMs?: number): Promise<ParsedPage[]> {
    const result = await this.tool(
      "list_pages",
      {},
      timeoutMs !== undefined ? { timeoutMs } : undefined
    );
    const pages = this.parsePagesResult(result);
    this.pageIdByTab.clear();
    const nextMeta = new Map<string, string>();
    for (const page of pages) {
      this.pageIdByTab.set(page.id, page.pageId);
      this.pageIdByTab.set(String(page.pageId), page.pageId);
      this.rememberPageInfo(page.pageId, {
        ...(page.title !== undefined ? { title: page.title } : {}),
        ...(page.url !== undefined ? { url: page.url } : {})
      });
      const key = String(page.id);
      const fingerprint = `${page.title ?? ""}|${page.url ?? ""}`;
      const previous = this.pageMeta.get(key);
      if (previous !== undefined && previous !== fingerprint) {
        this.emitTargetChange(this.pageTarget(page.pageId));
      }
      nextMeta.set(key, fingerprint);
    }
    for (const key of this.pageMeta.keys()) {
      if (!nextMeta.has(key)) {
        const pageId = Number.parseInt(key, 10);
        if (Number.isFinite(pageId)) this.emitTargetChange(this.pageTarget(pageId));
      }
    }
    this.pageMeta = nextMeta;
    if (
      this.lastSelectedPageId !== undefined &&
      !pages.some((page) => page.pageId === this.lastSelectedPageId)
    ) {
      this.lastSelectedPageId = undefined
    }
    return pages;
  }

  private async pageIdFor(target: BrowserTarget, timeoutMs?: number): Promise<number> {
    if (target.tabId !== undefined) {
      let pageId = this.pageIdByTab.get(target.tabId);
      if (pageId === undefined) {
        await this.listPages(timeoutMs);
        pageId = this.pageIdByTab.get(target.tabId);
      }
      if (pageId === undefined) {
        throw new AnyError("not_found", `Unknown browser page "${target.tabId}".`, {
          hint: "Call targets to list pages from chrome-devtools-mcp."
        });
      }
      return pageId;
    }
    const pages = this.pageIdByTab.size > 0 ? undefined : await this.listPages(timeoutMs);
    if (pages !== undefined) {
      const selected = pages.find((page) => page.selected) ?? pages[0];
      if (selected === undefined) {
        throw new AnyError("not_found", "chrome-devtools-mcp reported no open pages.", {
          hint: "Open a page in Chrome, then call targets."
        });
      }
      return selected.pageId;
    }
    // Refresh when the cache is populated but no selected target was requested.
    const refreshed = await this.listPages(timeoutMs);
    const selected = refreshed.find((page) => page.selected) ?? refreshed[0];
    if (selected === undefined) {
      throw new AnyError("not_found", "chrome-devtools-mcp reported no open pages.", {
        hint: "Open a page in Chrome, then call targets."
      });
    }
    return selected.pageId;
  }

  private async selectPage(
    target: BrowserTarget,
    pageId: number,
    bringToFront = false,
    timeoutMs?: number
  ): Promise<void> {
    if (!bringToFront && target.tabId === undefined) return;
    // Consecutive operations on the same tab reuse the already-selected page:
    // only call select_page when the tab changed, the page closed, bringToFront
    // is required (e.g. screenshot of a background tab), or after a transport rebuild.
    if (!bringToFront && this.lastSelectedPageId === pageId) return;
    await this.tool(
      "select_page",
      {
        pageId,
        ...(bringToFront ? { bringToFront: true } : {})
      },
      timeoutMs !== undefined ? { timeoutMs } : undefined
    );
    this.lastSelectedPageId = pageId;
  }

  async targets(): Promise<DriverTargetInfo[]> {
    return this.withDriverAuditContext("targets", `browser:${this.opts.browser}`, async () => {
      const pages = await this.listPages();
      return pages.map((page) => {
        const info: DriverTargetInfo = {
          target: `browser:${this.opts.browser}:${page.id}`,
          surface: "browser",
          active: page.selected,
          meta: { pageId: page.pageId, upstream: "chrome-devtools-mcp" }
        };
        if (page.title !== undefined) info.title = page.title;
        if (page.url !== undefined) info.url = page.url;
        return info;
      });
    });
  }

  private async scanDomInteractiveNodes(
    pageId: number,
    timeoutMs: number = DEFAULT_DOM_SCAN_TIMEOUT_MS
  ): Promise<{
    items: DomInteractiveCandidate[];
    challenge: DomChallengeDetection | null;
    pageTitle?: string;
    pageUrl?: string;
  }> {
    try {
      const result = await this.tool(
        "evaluate_script",
        {
          pageId,
          format: "function",
          function: buildDomInteractiveScanScript({ maxNodes: DEFAULT_DOM_SCAN_MAX_NODES }),
          waitForStableDom: false
        },
        { timeoutMs }
      );
      const value = parseEvaluateScriptResult(result);
      if (!isRecord(value) || value.ok !== true) return { items: [], challenge: null };
      const metaUrl =
        str(value.pageUrl) ?? (isRecord(value.pageMeta) ? str(value.pageMeta.url) : undefined);
      const metaTitle =
        str(value.pageTitle) ?? (isRecord(value.pageMeta) ? str(value.pageMeta.title) : undefined);
      if (metaUrl !== undefined || metaTitle !== undefined) {
        this.rememberPageInfo(pageId, {
          ...(metaUrl !== undefined ? { url: metaUrl } : {}),
          ...(metaTitle !== undefined ? { title: metaTitle } : {})
        });
      }
      const pageMetaOut = {
        ...(metaTitle !== undefined ? { pageTitle: metaTitle } : {}),
        ...(metaUrl !== undefined ? { pageUrl: metaUrl } : {})
      };
      const challenge = this.parseDomChallenge(value.challenge);
      if (challenge !== null) {
        return { items: [], challenge, ...pageMetaOut };
      }
      if (!Array.isArray(value.items)) return { items: [], challenge: null, ...pageMetaOut };
      const out: DomInteractiveCandidate[] = [];
      for (const raw of value.items) {
        if (!isRecord(raw) || typeof raw.refId !== "string" || raw.refId.trim() === "") continue;
        const rectRaw = isRecord(raw.rect) ? raw.rect : undefined;
        const rx = rectRaw !== undefined ? num(rectRaw.x) : undefined;
        const ry = rectRaw !== undefined ? num(rectRaw.y) : undefined;
        const rw = rectRaw !== undefined ? num(rectRaw.width) : undefined;
        const rh = rectRaw !== undefined ? num(rectRaw.height) : undefined;
        const cand: DomInteractiveCandidate = {
          refId: raw.refId.trim(),
          role: str(raw.role) ?? "clickable",
          ...(str(raw.name) !== undefined ? { name: str(raw.name) } : {}),
          ...(raw.editable === true ? { editable: true } : {}),
          ...(raw.hidden === true ? { hidden: true } : {}),
          ...(str(raw.tagName) !== undefined ? { tagName: str(raw.tagName) } : {}),
          ...(rx !== undefined && ry !== undefined && rw !== undefined && rh !== undefined
            ? { rect: { x: rx, y: ry, width: rw, height: rh } }
            : {})
        };
        out.push(cand);
      }
      return { items: out, challenge: null, ...pageMetaOut };
    } catch {
      // Best-effort hybrid scan: failures/timeouts must never break snapshot.
      return { items: [], challenge: null };
    }
  }

  private targetLabel(target: BrowserTarget): string {
    return target.tabId !== undefined
      ? `browser:${target.browser}:${target.tabId}`
      : `browser:${target.browser}`;
  }

  async snapshot(
    target: BrowserTarget,
    opts: SnapshotRequestOptions
  ): Promise<{ result: SnapshotBuildResult; nodes: A11yNode[]; rawText?: string }> {
    return this.withDriverAuditContext("snapshot", this.targetLabel(target), async () => {
      const pageId = await this.pageIdFor(target);
      await this.selectPage(target, pageId);
      // Keep interactive (-i) snapshots compact and fast, while default snapshots
      // and --full-tree request verbose: true so full AX nodes (paragraphs, body
      // StaticText, ARIA grid rows/cells) are faithfully included without eval.
      const verbose = opts.fullTree === true || opts.interactive !== true;
      const result = await this.tool("take_snapshot", {
        pageId,
        ...(verbose ? { verbose: true } : {})
      });
      const data = mcpData(result);
      const text = mcpText(result);
      const domScan = await this.scanDomInteractiveNodes(pageId);
      if (domScan.challenge !== null) {
        this.throwDomChallenge(pageId, domScan.challenge);
      }
      this.assertNoToolChallenge(
        pageId,
        result,
        typeof data === "string" && data !== text.trim() ? [data] : undefined,
        undefined,
        undefined,
        {
          ...(domScan.pageTitle !== undefined ? { pageTitle: domScan.pageTitle } : {}),
          ...(domScan.pageUrl !== undefined ? { pageUrl: domScan.pageUrl } : {})
        }
      );
      const source =
        data !== undefined && typeof data !== "string"
          ? data
          : extractSnapshotSection(typeof data === "string" ? data : text);
      const axNodes = nodesFromAny(source);
      const nodes = mergeDomInteractiveNodes(axNodes, domScan.items);
      return { result: buildSnapshot(nodes, opts), nodes };
    });
  }

  private findRecoveredTab(
    pages: ParsedPage[],
    requestedUrl: string,
    knownIds: ReadonlySet<number>,
    preferSelected: boolean
  ): ParsedPage | undefined {
    const candidates = knownIds.size > 0
      ? pages.filter((page) => !knownIds.has(page.pageId))
      : pages;
    const exactMatches = candidates.filter((page) => page.url === requestedUrl);
    if (exactMatches.length > 0) {
      return (
        (preferSelected ? exactMatches.find((page) => page.selected) : undefined) ??
        exactMatches[exactMatches.length - 1]
      );
    }
    const allowSameOriginPath = knownIds.size > 0;
    const normalizedMatches = candidates.filter((page) =>
      matchesOpenedUrl(page.url, requestedUrl, allowSameOriginPath)
    );
    if (normalizedMatches.length > 0) {
      return (
        (preferSelected ? normalizedMatches.find((page) => page.selected) : undefined) ??
        normalizedMatches[normalizedMatches.length - 1]
      );
    }
    return undefined;
  }

  private async openTab(req: ActRequest): Promise<ActResult> {
    const url = typeof req.url === "string" && req.url.trim() !== "" ? req.url.trim() : "about:blank";
    const knownIds = new Set(this.pageIdByTab.values());
    const navTimeoutMs = this.upstreamNavigationTimeoutMs("new_page");
    let result: McpToolResult;
    try {
      result = await this.tool("new_page", {
        url,
        background: req.foreground !== true,
        timeout: navTimeoutMs
      });
    } catch (error) {
      if (!isTimeoutFailure(error)) throw error;
      let listed: ParsedPage[];
      try {
        listed = await this.listPages();
      } catch {
        throw error;
      }
      const recovered = this.findRecoveredTab(listed, url, knownIds, req.foreground === true);
      if (recovered === undefined) throw error;
      assertNoPageChallenge(
        {
          target: this.pageTarget(recovered.pageId),
          url: recovered.url ?? url,
          title: recovered.title ?? ""
        },
        {
          title: recovered.title,
          url: recovered.url
        }
      );
      const tabId = String(recovered.pageId);
      this.pageIdByTab.set(tabId, recovered.pageId);
      this.lastSelectedPageId = undefined;
      return {
        kind: req.kind,
        sideEffectDelivered: "yes",
        message:
          "chrome-devtools-mcp new_page opened the tab; initial page load timed out while still settling",
        data: {
          upstream: "chrome-devtools-mcp",
          tool: "new_page",
          tabId,
          pageId: recovered.pageId,
          target: `browser:${this.opts.browser}:${recovered.pageId}`,
          url: recovered.url ?? url,
          settling: true
        }
      };
    }
    const pages = this.parsePagesResult(result);
    for (const page of pages) {
      this.pageIdByTab.set(page.id, page.pageId);
      this.pageIdByTab.set(String(page.pageId), page.pageId);
    }
    const urlMatches = pages.filter((page) => page.url === url);
    let created =
      (req.foreground === true ? urlMatches.find((page) => page.selected) : undefined) ??
      urlMatches.find((page) => !knownIds.has(page.pageId)) ??
      urlMatches[urlMatches.length - 1];
    let pageId: number | undefined = created?.pageId;
    if (pageId === undefined) {
      const data = mcpData(result);
      if (isRecord(data)) {
        pageId = num(data.pageId) ?? num(data.newPageId) ?? num(data.id);
      }
    }
    if (pageId === undefined) {
      const listed = await this.listPages();
      const candidates = listed.filter((page) => page.url === url);
      const chosen =
        candidates.find((page) => !knownIds.has(page.pageId)) ??
        candidates[candidates.length - 1] ??
        listed.find((page) => page.selected) ??
        listed[listed.length - 1];
      pageId = chosen?.pageId;
      created = chosen;
    }
    if (pageId === undefined) {
      throw new AnyError("internal_error", "chrome-devtools-mcp new_page returned no pageId.");
    }
    this.assertNoToolChallenge(pageId, result, undefined, created?.url ?? url, created?.title);
    const tabId = String(pageId);
    this.pageIdByTab.set(tabId, pageId);
    // new_page may change the active page; force the next select_page.
    this.lastSelectedPageId = undefined;
    return {
      kind: req.kind,
      sideEffectDelivered: "yes",
      message: `chrome-devtools-mcp new_page completed`,
      data: {
        upstream: "chrome-devtools-mcp",
        tool: "new_page",
        tabId,
        pageId,
        target: `browser:${this.opts.browser}:${pageId}`,
        url: created?.url ?? url
      }
    };
  }

  private async closeTab(target: BrowserTarget, req: ActRequest): Promise<ActResult> {
    const tabId = target.tabId;
    if (tabId === undefined || tabId.trim() === "") {
      throw new AnyError("invalid_argument", 'act "tab-close" requires a tab target such as browser:chrome:1', {
        hint: "Pass the tab id returned by tab-open or listed by targets."
      });
    }
    const pageId = await this.pageIdFor(target);
    const result = await this.tool("close_page", { pageId });
    this.pageIdByTab.delete(tabId);
    this.pageIdByTab.delete(String(pageId));
    this.pageMeta.delete(String(pageId));
    this.pageInfoById.delete(pageId);
    if (this.lastSelectedPageId === pageId) this.lastSelectedPageId = undefined;
    this.emitTargetChange(this.pageTarget(pageId));
    this.assertNoToolChallenge(pageId, result);
    return {
      kind: req.kind,
      sideEffectDelivered: "yes",
      message: "chrome-devtools-mcp close_page completed",
      data: {
        upstream: "chrome-devtools-mcp",
        tool: "close_page",
        closed: true,
        tabId,
        pageId
      }
    };
  }

  private async evalScript(
    target: BrowserTarget,
    req: ActRequest,
    pageId: number
  ): Promise<ActResult> {
    const expression = req.expression ?? req.text;
    if (typeof expression !== "string" || expression.trim() === "") {
      throw new AnyError("invalid_argument", 'act "eval" requires "expression"', {
        hint: 'Example: act browser:chrome:1 eval --expression "document.title"'
      });
    }
    await this.selectPage(target, pageId);
    const result = await this.tool("evaluate_script", {
      pageId,
      format: "script",
      function: expression
    });
    const value = parseEvaluateScriptResult(result);
    // The returned value is page data (untrusted): never scan it for challenge markers.
    return {
      kind: req.kind,
      sideEffectDelivered: "yes",
      message: "chrome-devtools-mcp evaluate_script completed",
      data: { upstream: "chrome-devtools-mcp", tool: "evaluate_script", value: value ?? null }
    };
  }

  private async runInternalDomHelper(
    pageId: number,
    fnSource: string,
    options: {
      args?: string[];
      waitForStableDom?: boolean;
      locator?: DomTargetLocator;
      isDomRef?: boolean;
      actionLabel?: string;
      timeoutMs?: number;
    } = {}
  ): Promise<Record<string, unknown>> {
    const result = await this.tool(
      "evaluate_script",
      {
        pageId,
        format: "function",
        function: fnSource,
        ...(options.args !== undefined && options.args.length > 0 ? { args: options.args } : {}),
        ...(options.waitForStableDom !== undefined ? { waitForStableDom: options.waitForStableDom } : {})
      },
      { timeoutMs: options.timeoutMs ?? DEFAULT_DOM_HELPER_TIMEOUT_MS }
    );
    const value = parseEvaluateScriptResult(result);
    if (!isRecord(value)) {
      throw new AnyError(
        "internal_error",
        `chrome-devtools-mcp internal helper returned unexpected result for ${options.actionLabel ?? "DOM action"}.`
      );
    }
    if (value.ok === false) {
      const reason = str(value.reason) ?? "";
      if (reason === "challenge_detected") {
        const domChallenge = this.parseDomChallenge(value.challenge);
        if (domChallenge !== null) this.throwDomChallenge(pageId, domChallenge);
        throw challengeError("Human-verification challenge detected.", {
          target: this.pageTarget(pageId),
          url: this.pageInfoById.get(pageId)?.url ?? "",
          title: this.pageInfoById.get(pageId)?.title ?? ""
        });
      }
      if (reason === "invalid_selector") {
        throw new AnyError(
          "invalid_argument",
          `Invalid CSS selector "${options.locator?.selector ?? ""}": ${str(value.message) ?? "syntax error"}`,
          { hint: "Pass a valid CSS selector for --selector." }
        );
      }
      if (reason === "not_found") {
        if (options.isDomRef === true) {
          throw new AnyError(
            "stale_ref",
            "Target element from synthetic DOM ref is no longer present on the page (stale_ref).",
            {
              retryable: true,
              sideEffectDelivered: "no",
              hint: "Take a fresh snapshot and use a current @eN ref."
            }
          );
        }
        const detail = options.locator !== undefined
          ? `No element matched ${describeDomLocator(options.locator)} (element_not_found).`
          : "Target element was not found on the page (element_not_found).";
        throw new AnyError("not_found", detail, {
          hint: "Verify the selector/locator or take a fresh snapshot."
        });
      }
      if (reason === "option_not_found") {
        throw new AnyError(
          "not_found",
          `No option matching "${str(value.desired) ?? ""}" was found for select.`,
          { hint: "Check the option value or visible text label." }
        );
      }
      if (reason === "not_editable") {
        throw new AnyError(
          "invalid_argument",
          `Matched element <${str(value.tagName) ?? "unknown"}> is not an editable input, textarea, or contenteditable element.`,
          { hint: "Target an <input>, <textarea>, or [contenteditable='true'] element." }
        );
      }
      return value;
    }
    const domChallenge = this.parseDomChallenge(value.challenge);
    if (domChallenge !== null) {
      this.throwDomChallenge(pageId, domChallenge);
    }
    return value;
  }

  private async capturePostClickNodes(
    pageId: number,
    options: {
      previousNodes?: A11yNode[];
      remainingMs: () => number;
      preferTakeSnapshot: boolean;
    }
  ): Promise<A11yNode[] | undefined> {
    const postCapMs = Math.min(DEFAULT_POST_CLICK_CAPTURE_BUDGET_MS, options.remainingMs());
    if (postCapMs <= 0) return undefined;
    const postDeadlineAt = Date.now() + postCapMs;
    const postRemainingMs = (): number =>
      Math.max(0, Math.min(options.remainingMs(), postDeadlineAt - Date.now()));

    let latestDomItems: DomInteractiveCandidate[] = [];
    const buildDomFallback = (): A11yNode[] | undefined => {
      if (latestDomItems.length === 0) return undefined;
      const baseNodes = stripDomSyntheticNodes(options.previousNodes ?? []);
      return mergeDomInteractiveNodes(baseNodes, latestDomItems);
    };

    const runCapture = async (): Promise<A11yNode[] | undefined> => {
      const remForSettle = postRemainingMs();
      const settleBudget = Math.min(DEFAULT_POST_CLICK_SETTLE_MS, Math.max(0, remForSettle - 600));
      if (settleBudget > 0) {
        await this.settleBrief(settleBudget);
      }

      const remForDom = postRemainingMs();
      if (remForDom <= 0) return undefined;
      const domScanBudget = Math.min(DEFAULT_DOM_SCAN_TIMEOUT_MS, remForDom);
      const domScan = await this.scanDomInteractiveNodes(pageId, domScanBudget);
      if (domScan.challenge !== null) this.throwDomChallenge(pageId, domScan.challenge);
      latestDomItems = domScan.items;

      const canReusePreviousWithoutSnapshot =
        !options.preferTakeSnapshot &&
        options.previousNodes !== undefined &&
        options.previousNodes.length > 0 &&
        hasNewDomInteractiveItems(options.previousNodes, domScan.items);

      if (!canReusePreviousWithoutSnapshot) {
        const snapRemaining = postRemainingMs();
        if (snapRemaining > 0) {
          const snapBudget = Math.min(DEFAULT_POST_SNAPSHOT_TIMEOUT_MS, snapRemaining);
          try {
            const snapResult = await this.tool(
              "take_snapshot",
              { pageId, verbose: false },
              { timeoutMs: snapBudget }
            );
            this.assertNoToolChallenge(pageId, snapResult, undefined, undefined, undefined, {
              ...(domScan.pageTitle !== undefined ? { pageTitle: domScan.pageTitle } : {}),
              ...(domScan.pageUrl !== undefined ? { pageUrl: domScan.pageUrl } : {})
            });
            this.observePageResult(pageId, snapResult);
            const data = mcpData(snapResult);
            const text = mcpText(snapResult);
            const source =
              data !== undefined && typeof data !== "string"
                ? data
                : extractSnapshotSection(typeof data === "string" ? data : text);
            const axNodes = nodesFromAny(source);
            if (axNodes.length > 0) {
              return domScan.items.length > 0 ? mergeDomInteractiveNodes(axNodes, domScan.items) : axNodes;
            }
          } catch (error) {
            // Challenge errors must always surface immediately; slow/failing post-snapshot
            // must NEVER turn a completed click into a 30s wait_timeout!
            if (error instanceof AnyError && error.code === "challenge_detected") throw error;
          }
        }
      }

      return buildDomFallback();
    };

    let timer: ReturnType<typeof setTimeout> | undefined;
    const capturePromise = runCapture();
    capturePromise.catch(() => { /* handled via race */ });
    try {
      return await new Promise<A11yNode[] | undefined>((resolve, reject) => {
        timer = setTimeout(() => {
          resolve(buildDomFallback());
        }, postCapMs);
        timer.unref?.();
        capturePromise.then(resolve, reject);
      });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async domClickByUid(
    pageId: number,
    req: ActRequest,
    uid: string,
    dblClick: boolean,
    previousNodes: A11yNode[] | undefined,
    remainingMs: () => number
  ): Promise<ChromeDevtoolsActResult> {
    const action = dblClick ? "dblclick" : "click";
    const skipPostSnapshot = req.skipPostSnapshot === true;
    const shouldRevealPost = !dblClick && !skipPostSnapshot && req.revealDiff !== false;
    const rem = remainingMs();
    const clickBudget = Math.min(DEFAULT_DOM_HELPER_TIMEOUT_MS, Math.max(1, rem));
    const clicked = await this.runInternalDomHelper(
      pageId,
      buildElementClickScript(action),
      {
        args: [uid],
        waitForStableDom: false,
        actionLabel: action,
        timeoutMs: clickBudget
      }
    );
    const out: ChromeDevtoolsActResult = {
      kind: req.kind,
      ...(req.ref !== undefined ? { ref: req.ref } : {}),
      sideEffectDelivered: "yes",
      message: `chrome-devtools-mcp DOM ${action} fallback completed`,
      data: {
        upstream: "chrome-devtools-mcp",
        tool: "evaluate_script",
        action,
        fallbackFrom: "click",
        uid,
        ...(clicked.promotedToContainer === true ? { promotedToContainer: true } : {}),
        ...(num(clicked.x) !== undefined ? { x: num(clicked.x) } : {}),
        ...(num(clicked.y) !== undefined ? { y: num(clicked.y) } : {})
      }
    };
    if (shouldRevealPost && remainingMs() > 0) {
      const postNodes = await this.capturePostClickNodes(pageId, {
        previousNodes,
        remainingMs,
        preferTakeSnapshot: true
      });
      if (postNodes !== undefined && postNodes.length > 0) out.postSnapshotNodes = postNodes;
    }
    return out;
  }

  private async clickByLocator(
    pageId: number,
    req: ActRequest,
    locator: DomTargetLocator,
    dblClick: boolean,
    isDomRef = false,
    previousNodes?: A11yNode[],
    sharedBudget?: { totalMs: number; remainingMs: () => number }
  ): Promise<ChromeDevtoolsActResult> {
    const action = dblClick ? "dblclick" : "click";
    const meta = locatorResultMeta(locator);
    const desc = describeDomLocator(locator);
    const skipPostSnapshot = req.skipPostSnapshot === true;
    const shouldRevealDom =
      !dblClick &&
      !skipPostSnapshot &&
      req.revealDiff !== false &&
      (previousNodes !== undefined || req.revealDiff === true);
    const budget = sharedBudget ?? this.clickActBudget();
    if (this.clickAtAvailable !== false) {
      const located = await this.runInternalDomHelper(pageId, buildSelectorLocateScript(locator, action), {
        waitForStableDom: false,
        locator,
        isDomRef,
        actionLabel: action,
        timeoutMs: Math.min(3_000, Math.max(1, budget.remainingMs()))
      });
      const x = num(located.x);
      const y = num(located.y);
      const inViewport = located.inViewport === true;
      if (inViewport && x !== undefined && y !== undefined && budget.remainingMs() > 0) {
        try {
          const clickResult = await this.tool(
            "click_at",
            {
              pageId,
              x,
              y,
              ...(dblClick ? { dblClick: true } : {}),
              includeSnapshot: !skipPostSnapshot
            },
            { timeoutMs: Math.min(DEFAULT_CLICK_TOOL_TIMEOUT_MS, Math.max(1, budget.remainingMs())) }
          );
          this.clickAtAvailable = true;
          this.assertNoToolChallenge(pageId, clickResult);
          this.observePageResult(pageId, clickResult);
          const out: ChromeDevtoolsActResult = {
            kind: req.kind,
            ...(req.ref !== undefined ? { ref: req.ref } : {}),
            sideEffectDelivered: "yes",
            message: `chrome-devtools-mcp click_at completed for ${desc}`,
            data: { upstream: "chrome-devtools-mcp", tool: "click_at", ...meta, x, y }
          };
          if (!skipPostSnapshot) {
            let postNodes = extractCdtSnapshotNodes(clickResult);
            const postDomBudget = Math.min(
              DEFAULT_DOM_SCAN_TIMEOUT_MS,
              DEFAULT_POST_CLICK_CAPTURE_BUDGET_MS,
              budget.remainingMs()
            );
            if (shouldRevealDom && postDomBudget > 0) {
              const domScan = await this.scanDomInteractiveNodes(pageId, postDomBudget);
              if (domScan.challenge !== null) this.throwDomChallenge(pageId, domScan.challenge);
              if (domScan.items.length > 0) {
                const baseNodes = postNodes ?? stripDomSyntheticNodes(previousNodes ?? []);
                postNodes = mergeDomInteractiveNodes(baseNodes, domScan.items);
              }
            }
            if (postNodes !== undefined && postNodes.length > 0) out.postSnapshotNodes = postNodes;
          }
          return out;
        } catch (error) {
          if (isClickAtUnavailableError(error)) {
            this.clickAtAvailable = false;
          } else if (!isClickInteractiveFallbackError(error)) {
            throw error;
          }
        }
      }
    }
    const clicked = await this.runInternalDomHelper(
      pageId,
      buildSelectorPointerActionScript(locator, action),
      {
        // Always disable WaitForHelper.waitForStableDom on DOM clicks so continuously
        // animating SPA pages (rolling numbers, CSS transitions) never stall evaluate_script.
        waitForStableDom: false,
        locator,
        isDomRef,
        actionLabel: action,
        timeoutMs: Math.min(DEFAULT_DOM_HELPER_TIMEOUT_MS, Math.max(1, budget.remainingMs()))
      }
    );
    const out: ChromeDevtoolsActResult = {
      kind: req.kind,
      ...(req.ref !== undefined ? { ref: req.ref } : {}),
      sideEffectDelivered: "yes",
      message: `chrome-devtools-mcp DOM ${action} completed for ${desc}`,
      data: {
        upstream: "chrome-devtools-mcp",
        tool: "evaluate_script",
        action,
        ...meta,
        ...(clicked.promotedToContainer === true ? { promotedToContainer: true } : {}),
        ...(num(clicked.x) !== undefined ? { x: num(clicked.x) } : {}),
        ...(num(clicked.y) !== undefined ? { y: num(clicked.y) } : {})
      }
    };
    if (shouldRevealDom) {
      const postNodes = await this.capturePostClickNodes(pageId, {
        previousNodes,
        remainingMs: budget.remainingMs,
        preferTakeSnapshot: false
      });
      if (postNodes !== undefined && postNodes.length > 0) {
        out.postSnapshotNodes = postNodes;
      }
    }
    return out;
  }

  private async domFill(
    pageId: number,
    req: ActRequest,
    uid: string | undefined,
    locator: DomTargetLocator | undefined,
    isDomRef = false
  ): Promise<ChromeDevtoolsActResult> {
    const mode = req.kind === "type" ? "type" : "fill";
    const value = req.text ?? "";
    const skipPostSnapshot = req.skipPostSnapshot === true;
    const waitForStableDom = !skipPostSnapshot;
    const targetArg = uid !== undefined ? null : (locator ?? "");
    let filled = await this.runInternalDomHelper(
      pageId,
      buildDomFillScript(targetArg, value, mode, { deferClearToCdp: mode === "fill" }),
      {
        ...(uid !== undefined ? { args: [uid] } : {}),
        waitForStableDom,
        ...(locator !== undefined ? { locator } : {}),
        isDomRef,
        actionLabel: mode
      }
    );
    if (filled.needsCdpClear === true) {
      // Cross-platform clear: DOM selectAllChildren already selected all editor children,
      // so a single real CDP Backspace clears Slate/WangEditor/ProseMirror AST cleanly
      // on Windows, Linux, and macOS without Ctrl-vs-Meta divergence.
      try {
        await this.tool(
          "press_key",
          { pageId, key: "Backspace", includeSnapshot: false },
          { timeoutMs: DEFAULT_PRESS_KEY_TIMEOUT_MS }
        );
      } catch {
        // Best-effort CDP clear; proceed to paste/fill pass regardless.
      }
      filled = await this.runInternalDomHelper(
        pageId,
        buildDomFillScript(targetArg, value, mode, { deferClearToCdp: false }),
        {
          ...(uid !== undefined ? { args: [uid] } : {}),
          waitForStableDom,
          ...(locator !== undefined ? { locator } : {}),
          isDomRef,
          actionLabel: mode
        }
      );
    }
    return {
      kind: req.kind,
      ...(req.ref !== undefined ? { ref: req.ref } : {}),
      sideEffectDelivered: "yes",
      message: `chrome-devtools-mcp DOM ${mode} completed`,
      data: {
        upstream: "chrome-devtools-mcp",
        tool: "evaluate_script",
        mode,
        fieldKind: str(filled.kind) ?? "input",
        verified: filled.verified === true,
        ...(str(filled.astSync) !== undefined ? { astSync: str(filled.astSync) } : {}),
        ...(num(filled.length) !== undefined ? { length: num(filled.length) } : {}),
        ...(filled.usedFallback === true ? { usedFallback: true } : {}),
        ...(locator !== undefined ? locatorResultMeta(locator) : {})
      }
    };
  }

  private async uploadViaPreparedTarget(
    pageId: number,
    req: ActRequest,
    paths: string[],
    locator: DomTargetLocator | null,
    uid: string | undefined,
    isDomRef = false
  ): Promise<ChromeDevtoolsActResult | null> {
    const marker = `__any_use_upload_${++this.uploadMarkerSeq}_${Date.now().toString(36)}`;
    const prepared = await this.runInternalDomHelper(
      pageId,
      buildPrepareUploadScript(locator, marker),
      {
        ...(uid !== undefined ? { args: [uid] } : {}),
        waitForStableDom: false,
        ...(locator !== null ? { locator } : {}),
        isDomRef,
        actionLabel: "upload"
      }
    );
    if (prepared.ok === false && str(prepared.reason) === "no_file_input") {
      return null;
    }
    const wasHidden = prepared.wasHidden === true;
    try {
      const snapResult = await this.tool("take_snapshot", { pageId, verbose: true });
      this.assertNoToolChallenge(pageId, snapResult);
      const data = mcpData(snapResult);
      const text = mcpText(snapResult);
      const rawSnapshotText = typeof data === "string" ? data : text;
      const source =
        data !== undefined && typeof data !== "string"
          ? data
          : extractSnapshotSection(rawSnapshotText);
      const nodes = nodesFromAny(source);
      const targetUid =
        findUidByMarker(nodes, marker) ??
        findUidByMarkerInRawText(rawSnapshotText, marker);
      if (targetUid === undefined) {
        throw new AnyError(
          "not_found",
          locator !== null
            ? `Matched element for ${describeDomLocator(locator)} did not appear in the accessibility snapshot for upload.`
            : "Associated <input type='file'> did not appear in the accessibility snapshot for upload.",
          { hint: "Ensure the file input is attached to the document and not inside a closed shadow root." }
        );
      }
      const uploadResult = await this.tool("upload_file", {
        pageId,
        uid: targetUid,
        filePaths: paths,
        includeSnapshot: req.skipPostSnapshot !== true
      });
      this.assertNoToolChallenge(pageId, uploadResult);
      const postNodes = req.skipPostSnapshot === true ? undefined : extractCdtSnapshotNodes(uploadResult);
      const out: ChromeDevtoolsActResult = {
        kind: req.kind,
        ...(req.ref !== undefined ? { ref: req.ref } : {}),
        sideEffectDelivered: "yes",
        message: "chrome-devtools-mcp upload_file completed",
        data: {
          upstream: "chrome-devtools-mcp",
          tool: "upload_file",
          paths,
          uid: targetUid,
          ...(locator !== null ? locatorResultMeta(locator) : {}),
          ...(wasHidden ? { unhidden: true } : {})
        }
      };
      if (postNodes !== undefined && postNodes.length > 0) out.postSnapshotNodes = postNodes;
      return out;
    } finally {
      try {
        await this.tool("evaluate_script", {
          pageId,
          format: "function",
          function: buildRestoreUploadScript(marker),
          waitForStableDom: false
        });
      } catch {
        // Best-effort style/attribute restoration must never mask upload result or error.
      }
    }
  }

  private async uploadFiles(
    target: BrowserTarget,
    req: ActRequest,
    upstreamRef: string | undefined,
    paths: string[],
    pageId: number
  ): Promise<ChromeDevtoolsActResult> {
    const domSel = domRefSelector(upstreamRef);
    const uid = domSel !== undefined
      ? undefined
      : (upstreamRef ?? (req.ref !== undefined ? req.ref.replace(/^@/, "") : undefined));
    const locator = domSel !== undefined ? { selector: domSel } : extractDomLocator(req);
    const isDomRef = domSel !== undefined;
    if (uid === undefined && locator === undefined) {
      throw new AnyError(
        "invalid_argument",
        'act "upload" requires --ref from the latest snapshot, --selector <css>, or a semantic locator.',
        {
          hint: "Run snapshot and pass an @eN ref, pass --selector 'input[type=file]', or pass --label / --near."
        }
      );
    }
    await this.selectPage(target, pageId);
    if (uid === undefined && locator !== undefined) {
      const uploaded = await this.uploadViaPreparedTarget(pageId, req, paths, locator, undefined, isDomRef);
      if (uploaded === null) {
        throw new AnyError("not_found", `No element matched ${describeDomLocator(locator)} (element_not_found).`);
      }
      return uploaded;
    }
    try {
      const uploadResult = await this.tool("upload_file", {
        pageId,
        uid: uid as string,
        filePaths: paths,
        includeSnapshot: req.skipPostSnapshot !== true
      });
      this.assertNoToolChallenge(pageId, uploadResult);
      const out: ChromeDevtoolsActResult = {
        kind: req.kind,
        ...(req.ref !== undefined ? { ref: req.ref } : {}),
        sideEffectDelivered: "yes",
        message: "chrome-devtools-mcp upload_file completed",
        data: { upstream: "chrome-devtools-mcp", tool: "upload_file", paths }
      };
      const postNodes = req.skipPostSnapshot === true ? undefined : extractCdtSnapshotNodes(uploadResult);
      if (postNodes !== undefined && postNodes.length > 0) out.postSnapshotNodes = postNodes;
      return out;
    } catch (error) {
      if (!isUploadProxyFailure(error)) throw error;
      const fallback = await this.uploadViaPreparedTarget(pageId, req, paths, null, uid as string);
      if (fallback !== null) return fallback;
      const mapped = mapUpstreamError(error);
      throw new AnyError(mapped.code, mapped.message, {
        retryable: mapped.retryable,
        sideEffectDelivered: "no",
        hint: "The element did not trigger a file chooser and no sibling/descendant <input type='file'> was found. Pass --selector 'input[type=file]' to target the hidden file input directly.",
        cause: error
      });
    }
  }

  async act(
    target: BrowserTarget,
    req: ActRequest,
    upstreamRef: string | undefined,
    state?: {
      previousText?: string;
      previousNodes?: A11yNode[];
      targetNodeEditable?: boolean;
      targetNodeRole?: string;
    }
  ): Promise<ChromeDevtoolsActResult> {
    return this.withDriverAuditContext(`act:${req.kind}`, this.targetLabel(target), () =>
      this.actInternal(target, req, upstreamRef, state)
    );
  }

  private async actInternal(
    target: BrowserTarget,
    req: ActRequest,
    upstreamRef: string | undefined,
    state?: {
      previousText?: string;
      previousNodes?: A11yNode[];
      targetNodeEditable?: boolean;
      targetNodeRole?: string;
    }
  ): Promise<ChromeDevtoolsActResult> {
    if (req.kind === "tab-open") return this.openTab(req);
    if (req.kind === "tab-close") return this.closeTab(target, req);
    if (req.kind === "open" && target.tabId === undefined) {
      const url = req.url ?? req.text;
      if (url === undefined || url.trim() === "") {
        throw new AnyError("invalid_argument", 'act "open" requires --url.');
      }
      return this.openTab({ ...req, url });
    }
    const uploadPaths = req.kind === "upload" ? requireUploadPaths(req) : [];
    const expression = req.expression ?? req.text;
    if (req.kind === "eval" && (typeof expression !== "string" || expression.trim() === "")) {
      throw new AnyError("invalid_argument", 'act "eval" requires "expression"', {
        hint: 'Example: act browser:chrome:1 eval --expression "document.title"'
      });
    }
    const isClickKind = req.kind === "click" || req.kind === "dblclick";
    const clickBudget = isClickKind ? this.clickActBudget() : undefined;
    const pageId = await this.pageIdFor(
      target,
      clickBudget !== undefined
        ? Math.min(DEFAULT_SELECT_PAGE_TIMEOUT_MS, Math.max(1, clickBudget.remainingMs()))
        : undefined
    );
    if (req.kind === "eval") return this.evalScript(target, req, pageId);
    if (req.kind === "upload") {
      return this.uploadFiles(target, req, upstreamRef, uploadPaths, pageId);
    }
    await this.selectPage(
      target,
      pageId,
      false,
      clickBudget !== undefined
        ? Math.min(DEFAULT_SELECT_PAGE_TIMEOUT_MS, Math.max(1, clickBudget.remainingMs()))
        : undefined
    );
    const skipPostSnapshot = req.skipPostSnapshot === true;
    const domSel = domRefSelector(upstreamRef);
    const uid = domSel !== undefined
      ? undefined
      : (upstreamRef ?? (req.ref !== undefined ? req.ref.replace(/^@/, "") : undefined));
    const locator = domSel !== undefined ? { selector: domSel } : extractDomLocator(req);
    const isDomRef = domSel !== undefined;
    const requireTarget = (): { uid?: string; locator?: DomTargetLocator; isDomRef: boolean } => {
      if (uid === undefined && locator === undefined) {
        throw new AnyError(
          "invalid_argument",
          `act "${req.kind}" requires --ref from the latest snapshot, --selector <css>, or a semantic locator (--label/--placeholder/--near/--text/--match-text).`,
          { hint: "Run snapshot first and pass one of its @eN refs, pass --selector '<css>', or pass --label / --placeholder / --near / --text." }
        );
      }
      return {
        ...(uid !== undefined ? { uid } : {}),
        ...(locator !== undefined ? { locator } : {}),
        isDomRef
      };
    };
    let tool: string;
    let args: Record<string, unknown>;
    switch (req.kind) {
      case "click":
      case "dblclick": {
        const dblClick = req.kind === "dblclick";
        const resolved = requireTarget();
        const budget = clickBudget ?? this.clickActBudget();
        if (resolved.uid === undefined && resolved.locator !== undefined) {
          return this.clickByLocator(
            pageId,
            req,
            resolved.locator,
            dblClick,
            resolved.isDomRef,
            state?.previousNodes,
            budget
          );
        }
        const clickUid = resolved.uid as string;
        const nativeClickBudget = Math.max(
          1,
          Math.min(DEFAULT_CLICK_TOOL_TIMEOUT_MS, Math.trunc(budget.totalMs * 0.4), budget.remainingMs())
        );
        try {
          const clickResult = await this.tool(
            "click",
            {
              pageId,
              uid: clickUid,
              ...(dblClick ? { dblClick: true } : {}),
              includeSnapshot: !skipPostSnapshot
            },
            { timeoutMs: nativeClickBudget }
          );
          this.assertNoToolChallenge(pageId, clickResult);
          this.observePageResult(pageId, clickResult);
          const out: ChromeDevtoolsActResult = {
            kind: req.kind,
            sideEffectDelivered: "yes",
            message: "chrome-devtools-mcp click completed",
            data: { upstream: "chrome-devtools-mcp", tool: "click" },
            ...(req.ref !== undefined ? { ref: req.ref } : {})
          };
          if (!skipPostSnapshot) {
            let postNodes = extractCdtSnapshotNodes(clickResult);
            const postDomBudget = Math.min(
              DEFAULT_DOM_SCAN_TIMEOUT_MS,
              DEFAULT_POST_CLICK_CAPTURE_BUDGET_MS,
              budget.remainingMs()
            );
            if (
              !dblClick &&
              req.revealDiff !== false &&
              (state?.previousNodes !== undefined || req.revealDiff === true) &&
              postNodes !== undefined &&
              postNodes.length > 0 &&
              postDomBudget > 0
            ) {
              const domScan = await this.scanDomInteractiveNodes(pageId, postDomBudget);
              if (domScan.challenge !== null) this.throwDomChallenge(pageId, domScan.challenge);
              if (domScan.items.length > 0) {
                postNodes = mergeDomInteractiveNodes(postNodes, domScan.items);
              }
            }
            if (postNodes !== undefined && postNodes.length > 0) out.postSnapshotNodes = postNodes;
          }
          return out;
        } catch (error) {
          if (!isClickInteractiveFallbackError(error)) throw error;
          return this.domClickByUid(pageId, req, clickUid, dblClick, state?.previousNodes, budget.remainingMs);
        }
      }
      case "right-click":
        // chrome-devtools-mcp v1.17.0 `click` only accepts uid/dblClick/
        // includeSnapshot — there is no `button` argument. Fail clearly
        // instead of sending invalid arguments or a brittle JS workaround.
        throw new AnyError(
          "unsupported_capability",
          "chrome-devtools-mcp click has no right-click/button argument.",
          {
            retryable: false,
            sideEffectDelivered: "no",
            hint:
              "Set ANY_USE_BROWSER_ENGINE=agent-browser to use `agent-browser click <ref> --button right`."
          }
        );
      case "fill":
      case "type": {
        const resolved = requireTarget();
        if (resolved.uid === undefined && resolved.locator !== undefined) {
          return this.domFill(pageId, req, undefined, resolved.locator, resolved.isDomRef);
        }
        if (state?.targetNodeEditable === true) {
          return this.domFill(pageId, req, resolved.uid as string, undefined);
        }
        try {
          const fillResult = await this.tool("fill", {
            pageId,
            uid: resolved.uid as string,
            value: req.text ?? "",
            includeSnapshot: !skipPostSnapshot
          });
          this.assertNoToolChallenge(pageId, fillResult);
          this.observePageResult(pageId, fillResult);
          const out: ChromeDevtoolsActResult = {
            kind: req.kind,
            sideEffectDelivered: "yes",
            message: "chrome-devtools-mcp fill completed",
            data: { upstream: "chrome-devtools-mcp", tool: "fill" },
            ...(req.ref !== undefined ? { ref: req.ref } : {})
          };
          const postNodes = skipPostSnapshot ? undefined : extractCdtSnapshotNodes(fillResult);
          if (postNodes !== undefined && postNodes.length > 0) out.postSnapshotNodes = postNodes;
          return out;
        } catch (error) {
          if (!isNonNativeFillError(error)) throw error;
          return this.domFill(pageId, req, resolved.uid as string, undefined);
        }
      }
      case "select": {
        const resolved = requireTarget();
        const selected = await this.runInternalDomHelper(
          pageId,
          buildDomSelectScript(resolved.uid !== undefined ? null : (resolved.locator ?? ""), req.text ?? ""),
          {
            ...(resolved.uid !== undefined ? { args: [resolved.uid] } : {}),
            waitForStableDom: !skipPostSnapshot,
            ...(resolved.locator !== undefined ? { locator: resolved.locator } : {}),
            isDomRef: resolved.isDomRef,
            actionLabel: "select"
          }
        );
        return {
          kind: req.kind,
          ...(req.ref !== undefined ? { ref: req.ref } : {}),
          sideEffectDelivered: "yes",
          message: "chrome-devtools-mcp DOM select completed",
          data: {
            upstream: "chrome-devtools-mcp",
            tool: "evaluate_script",
            action: "select",
            selectKind: str(selected.kind) ?? "select",
            ...(str(selected.value) !== undefined ? { value: str(selected.value) } : {}),
            ...(str(selected.label) !== undefined ? { label: str(selected.label) } : {}),
            ...(resolved.locator !== undefined ? locatorResultMeta(resolved.locator) : {})
          }
        };
      }
      case "check":
      case "uncheck": {
        const resolved = requireTarget();
        const desired = req.kind === "check";
        const toggled = await this.runInternalDomHelper(
          pageId,
          buildDomToggleScript(resolved.uid !== undefined ? null : (resolved.locator ?? ""), desired),
          {
            ...(resolved.uid !== undefined ? { args: [resolved.uid] } : {}),
            waitForStableDom: !skipPostSnapshot,
            ...(resolved.locator !== undefined ? { locator: resolved.locator } : {}),
            isDomRef: resolved.isDomRef,
            actionLabel: req.kind
          }
        );
        return {
          kind: req.kind,
          ...(req.ref !== undefined ? { ref: req.ref } : {}),
          sideEffectDelivered: "yes",
          message: `chrome-devtools-mcp DOM ${req.kind} completed`,
          data: {
            upstream: "chrome-devtools-mcp",
            tool: "evaluate_script",
            action: req.kind,
            checked: toggled.checked === true,
            changed: toggled.changed === true,
            ...(resolved.locator !== undefined ? locatorResultMeta(resolved.locator) : {})
          }
        };
      }
      case "focus": {
        const resolved = requireTarget();
        const focused = await this.runInternalDomHelper(
          pageId,
          resolved.uid !== undefined
            ? buildElementFocusScript()
            : buildSelectorPointerActionScript(resolved.locator as DomTargetLocator, "focus"),
          {
            ...(resolved.uid !== undefined ? { args: [resolved.uid] } : {}),
            waitForStableDom: false,
            ...(resolved.locator !== undefined ? { locator: resolved.locator } : {}),
            isDomRef: resolved.isDomRef,
            actionLabel: "focus"
          }
        );
        return {
          kind: req.kind,
          ...(req.ref !== undefined ? { ref: req.ref } : {}),
          sideEffectDelivered: "no",
          message: "chrome-devtools-mcp DOM focus completed",
          data: {
            upstream: "chrome-devtools-mcp",
            tool: "evaluate_script",
            action: "focus",
            ...(str(focused.tagName) !== undefined ? { tagName: str(focused.tagName) } : {}),
            ...(resolved.locator !== undefined ? locatorResultMeta(resolved.locator) : {})
          }
        };
      }
      case "press":
      case "key": {
        const rawKey = req.key ?? req.text;
        if (rawKey === undefined || rawKey.trim() === "" && rawKey !== " ") {
          throw new AnyError("invalid_argument", `act "${req.kind}" requires --key.`);
        }
        const key = normalizeBrowserKey(rawKey);
        tool = "press_key";
        args = { pageId, key, includeSnapshot: !skipPostSnapshot };
        break;
      }
      case "scroll":
        if (req.direction === "left" || req.direction === "right") {
          throw new AnyError(
            "unsupported_capability",
            "chrome-devtools-mcp has no horizontal scroll tool.",
            {
              hint:
                "Use vertical scroll (PageDown/PageUp) or switch to the agent-browser upstream."
            }
          );
        }
        tool = "press_key";
        args = { pageId, key: req.direction === "up" ? "PageUp" : "PageDown", includeSnapshot: !skipPostSnapshot };
        break;
      case "navigate":
      case "goto":
      case "open": {
        const url = req.url ?? req.text;
        if (url === undefined || url.trim() === "") {
          throw new AnyError("invalid_argument", `act "${req.kind}" requires --url.`);
        }
        tool = "navigate_page";
        args = {
          pageId,
          type: "url",
          url,
          timeout: this.upstreamNavigationTimeoutMs("navigate_page")
        };
        break;
      }
      case "hover": {
        const resolved = requireTarget();
        if (resolved.uid === undefined && resolved.locator !== undefined) {
          const hovered = await this.runInternalDomHelper(
            pageId,
            buildSelectorPointerActionScript(resolved.locator, "hover"),
            {
              waitForStableDom: false,
              locator: resolved.locator,
              isDomRef: resolved.isDomRef,
              actionLabel: "hover"
            }
          );
          return {
            kind: req.kind,
            ...(req.ref !== undefined ? { ref: req.ref } : {}),
            sideEffectDelivered: "no",
            message: `chrome-devtools-mcp DOM hover completed for ${describeDomLocator(resolved.locator)}`,
            data: {
              upstream: "chrome-devtools-mcp",
              tool: "evaluate_script",
              action: "hover",
              ...locatorResultMeta(resolved.locator),
              ...(num(hovered.x) !== undefined ? { x: num(hovered.x) } : {}),
              ...(num(hovered.y) !== undefined ? { y: num(hovered.y) } : {})
            }
          };
        }
        tool = "hover";
        args = { pageId, uid: resolved.uid as string, includeSnapshot: !skipPostSnapshot };
        break;
      }
      default:
        throw new AnyError(
          "unsupported_capability",
          `Action kind "${req.kind}" is not mapped to chrome-devtools-mcp.`,
          {
            hint:
              "click, dblclick, right-click (unsupported upstream), type, fill, select, check, uncheck, press, key, scroll (up/down), navigate, goto, open, focus, hover, tab-open, tab-close, eval and upload are mapped."
          }
        );
    }
    const result = await this.tool(tool, args);
    const navFallbackUrl =
      req.kind === "navigate" || req.kind === "goto" || req.kind === "open"
        ? (req.url ?? req.text)
        : undefined;
    this.assertNoToolChallenge(pageId, result, undefined, navFallbackUrl);
    this.observePageResult(pageId, result);
    const out: ChromeDevtoolsActResult = {
      kind: req.kind,
      sideEffectDelivered: "yes",
      message: `chrome-devtools-mcp ${tool} completed`,
      data: { upstream: "chrome-devtools-mcp", tool },
      ...(req.ref !== undefined ? { ref: req.ref } : {})
    };
    if (!skipPostSnapshot) {
      const postNodes = extractCdtSnapshotNodes(result);
      if (postNodes !== undefined && postNodes.length > 0) out.postSnapshotNodes = postNodes;
    }
    return out;
  }

  private async checkSelectorPresent(pageId: number, selector: string): Promise<boolean> {
    const result = await this.tool(
      "evaluate_script",
      {
        pageId,
        format: "function",
        function: buildDomSelectorCheckScript(selector),
        waitForStableDom: false
      },
      { timeoutMs: DEFAULT_WAIT_SELECTOR_POLL_TIMEOUT_MS }
    );
    const value = parseEvaluateScriptResult(result);
    if (!isRecord(value)) return false;
    if (value.ok === false && str(value.reason) === "invalid_selector") {
      throw new AnyError(
        "invalid_argument",
        `Invalid CSS selector "${selector}": ${str(value.message) ?? "syntax error"}`,
        { hint: "Pass a valid CSS selector for --selector." }
      );
    }
    return value.matched === true;
  }

  async wait(target: BrowserTarget, req: WaitRequest, clock: WaitClock): Promise<WaitResult> {
    return this.withDriverAuditContext("wait", this.targetLabel(target), () =>
      this.waitInternal(target, req, clock)
    );
  }

  private async waitInternal(target: BrowserTarget, req: WaitRequest, clock: WaitClock): Promise<WaitResult> {
    const conditions = waitConditions(req);
    if (conditions.length === 0) {
      throw new AnyError("invalid_argument", "wait requires at least one of: text, gone, enabled, selector, delayMs");
    }
    if (
      req.delayMs !== undefined &&
      req.text === undefined &&
      req.gone === undefined &&
      req.enabled === undefined &&
      req.selector === undefined
    ) {
      const start = clock.now();
      if (req.delayMs > 0) await clock.sleep(req.delayMs);
      return {
        satisfied: true,
        elapsedMs: Math.max(0, clock.now() - start),
        conditions,
        matched: { delayMs: req.delayMs }
      };
    }
    if (
      req.selector !== undefined &&
      req.text === undefined &&
      req.gone === undefined &&
      req.enabled === undefined
    ) {
      const pageId = await this.pageIdFor(target);
      await this.selectPage(target, pageId);
      const timeoutMs = req.timeoutMs ?? 5_000;
      const pollIntervalMs = req.pollIntervalMs ?? 100;
      const start = clock.now();
      for (;;) {
        const matched = await this.checkSelectorPresent(pageId, req.selector);
        if (matched) {
          return {
            satisfied: true,
            elapsedMs: Math.max(0, clock.now() - start),
            conditions,
            matched: { selector: req.selector }
          };
        }
        const elapsed = clock.now() - start;
        if (elapsed >= timeoutMs) {
          throw new AnyError("wait_timeout", `Wait timed out after ${timeoutMs}ms: ${conditions.join(", ")}`, {
            retryable: true,
            sideEffectDelivered: "no",
            hint: "Take a fresh snapshot to inspect the current page."
          });
        }
        await clock.sleep(Math.max(1, Math.min(pollIntervalMs, timeoutMs - elapsed)));
      }
    }
    if (
      req.text !== undefined &&
      req.gone === undefined &&
      req.enabled === undefined &&
      req.selector === undefined
    ) {
      const pageId = await this.pageIdFor(target);
      await this.selectPage(target, pageId);
      const start = clock.now();
      const waitTimeoutMs =
        req.timeoutMs !== undefined
          ? Math.max(req.timeoutMs + 2_000, 5_000)
          : undefined;
      const waitResult = await this.tool(
        "wait_for",
        {
          pageId,
          text: [req.text],
          ...(req.timeoutMs !== undefined ? { timeout: req.timeoutMs } : {})
        },
        waitTimeoutMs !== undefined ? { timeoutMs: waitTimeoutMs } : undefined
      );
      this.assertNoToolChallenge(pageId, waitResult);
      return {
        satisfied: true,
        elapsedMs: clock.now() - start,
        conditions,
        matched: { text: req.text }
      };
    }
    if (req.selector !== undefined) {
      const pageId = await this.pageIdFor(target);
      await this.selectPage(target, pageId);
      const timeoutMs = req.timeoutMs ?? 5_000;
      const pollIntervalMs = req.pollIntervalMs ?? 100;
      const start = clock.now();
      for (;;) {
        const [selectorOk, snapRes] = await Promise.all([
          this.checkSelectorPresent(pageId, req.selector),
          this.snapshot(target, { fullTree: true }).then((out) => out.result)
        ]);
        const text = snapRes.text.toLowerCase();
        let ok = selectorOk;
        const matched: NonNullable<WaitResult["matched"]> = {};
        if (selectorOk) matched.selector = req.selector;
        if (req.text !== undefined) {
          if (text.includes(req.text.toLowerCase())) matched.text = req.text;
          else ok = false;
        }
        if (req.gone !== undefined) {
          if (!text.includes(req.gone.toLowerCase())) matched.gone = req.gone;
          else ok = false;
        }
        if (req.enabled !== undefined) {
          if (req.enabled.startsWith("@")) {
            const entry = snapRes.state.entries.find((item) => item.ref === req.enabled);
            if (entry !== undefined && entry.disabled !== true) matched.enabledRef = req.enabled;
            else ok = false;
          } else {
            const needle = req.enabled.toLowerCase();
            const entry = snapRes.state.entries.find(
              (item) => item.ref !== undefined && item.disabled !== true && (item.name ?? "").toLowerCase().includes(needle)
            );
            if (entry !== undefined) matched.enabledKey = req.enabled;
            else ok = false;
          }
        }
        if (ok) {
          return {
            satisfied: true,
            elapsedMs: Math.max(0, clock.now() - start),
            conditions,
            matched
          };
        }
        const elapsed = clock.now() - start;
        if (elapsed >= timeoutMs) {
          throw new AnyError("wait_timeout", `Wait timed out after ${timeoutMs}ms: ${conditions.join(", ")}`, {
            retryable: true,
            sideEffectDelivered: "no",
            hint: "Take a fresh snapshot to inspect the current tree."
          });
        }
        await clock.sleep(Math.max(1, Math.min(pollIntervalMs, timeoutMs - elapsed)));
      }
    }
    return waitForSnapshot(
      () => this.snapshot(target, { fullTree: true }).then((out) => out.result),
      req,
      clock
    );
  }

  async screenshot(
    target: BrowserTarget,
    req: ScreenshotRequest,
    annotateRefs?: readonly SomAnnotateRef[]
  ): Promise<ScreenshotResult> {
    return this.withDriverAuditContext("screenshot", this.targetLabel(target), () =>
      this.screenshotInternal(target, req, annotateRefs)
    );
  }

  private async screenshotInternal(
    target: BrowserTarget,
    req: ScreenshotRequest,
    annotateRefs?: readonly SomAnnotateRef[]
  ): Promise<ScreenshotResult> {
    const allowForeground = req.foreground === true;
    const base =
      Number.isFinite(this.opts.timeoutMs) && this.opts.timeoutMs > 0
        ? this.opts.timeoutMs
        : DEFAULT_SCREENSHOT_DEADLINE_MS;
    const probeBudgetMs = Math.max(
      1,
      Math.trunc(
        Math.min(
          base,
          allowForeground ? DEFAULT_SCREENSHOT_TIMEOUT_MS : DEFAULT_BACKGROUND_SCREENSHOT_TIMEOUT_MS
        )
      )
    );
    const totalDeadlineMs = Math.max(
      probeBudgetMs,
      Math.trunc(
        Math.min(
          base,
          allowForeground ? DEFAULT_SCREENSHOT_DEADLINE_MS : DEFAULT_BACKGROUND_SCREENSHOT_DEADLINE_MS
        )
      )
    );
    const deadlineAt = Date.now() + totalDeadlineMs;
    const remainingMs = (): number => Math.max(0, deadlineAt - Date.now());
    const throwIfExpired = (phase: "prepare" | "capture" = "prepare"): number => {
      const rem = remainingMs();
      if (rem <= 0) {
        if (!allowForeground && phase === "capture") {
          throw this.backgroundScreenshotUnavailableError(probeBudgetMs);
        }
        throw this.timeoutError(
          "take_screenshot",
          totalDeadlineMs,
          new McpToolTimeoutError("take_screenshot", totalDeadlineMs)
        );
      }
      return rem;
    };

    let capturePhaseStarted = false;
    const runCapture = async (): Promise<ScreenshotResult> => {
      const pageId = await this.pageIdFor(
        target,
        Math.min(DEFAULT_SELECT_PAGE_TIMEOUT_MS, throwIfExpired("prepare"))
      );
      // Background-first policy: never call bringToFront unless foreground: true
      // was explicitly authorized. Hidden headful Chrome tabs pause compositor
      // frames; we probe with a tight 4s budget and fail closed with
      // background_unavailable instead of stealing window/tab focus.
      await this.selectPage(
        target,
        pageId,
        allowForeground,
        Math.min(DEFAULT_SELECT_PAGE_TIMEOUT_MS, throwIfExpired("prepare"))
      );
      const format = normalizeFormat(req.format);
      let overlayInjected = false;
      if (req.annotate === true) {
        let refsToDraw: readonly SomAnnotateRef[] = annotateRefs ?? [];
        if (refsToDraw.length === 0) {
          const domScan = await this.scanDomInteractiveNodes(
            pageId,
            Math.min(DEFAULT_SCREENSHOT_ANNOTATE_TIMEOUT_MS, throwIfExpired("prepare"))
          );
          refsToDraw = domScan.items.map((cand, index) => ({
            ref: `@e${index + 1}`,
            key: `dom:${cand.refId}`,
            ...(cand.rect !== undefined ? { rect: cand.rect } : {})
          }));
        }
        try {
          await this.tool(
            "evaluate_script",
            {
              pageId,
              format: "function",
              function: buildSomOverlayInjectScript(refsToDraw),
              waitForStableDom: false
            },
            { timeoutMs: Math.min(DEFAULT_SCREENSHOT_ANNOTATE_TIMEOUT_MS, throwIfExpired("prepare")) }
          );
          overlayInjected = true;
        } catch {
          // Best-effort overlay injection must not block taking the screenshot.
        }
      }
      let result: McpToolResult;
      capturePhaseStarted = true;
      try {
        const shotBudget = Math.min(probeBudgetMs, throwIfExpired("capture"));
        result = await this.tool(
          "take_screenshot",
          {
            pageId,
            format,
            ...(req.fullPage === true ? { fullPage: true } : {}),
            ...(format !== "png" ? { quality: 80 } : {})
          },
          { timeoutMs: shotBudget }
        );
      } catch (error) {
        if (!allowForeground && isTimeoutFailure(error)) {
          throw this.backgroundScreenshotUnavailableError(probeBudgetMs);
        }
        throw error;
      } finally {
        if (overlayInjected) {
          const cleanupBudget = Math.min(1_500, Math.max(250, remainingMs()));
          await this.tool(
            "evaluate_script",
            {
              pageId,
              format: "function",
              function: buildSomOverlayRemoveScript(),
              waitForStableDom: false
            },
            { timeoutMs: cleanupBudget }
          ).catch(() => {
            /* best-effort overlay removal must never mask capture result or error */
          });
        }
      }
      const image = (result.content ?? []).find(
        (item) => item.type === "image" && typeof item.data === "string"
      );
      let base64 = image?.data;
      let mimeType = image?.mimeType;
      if (base64 === undefined) {
        const data = mcpData(result);
        if (isRecord(data)) {
          base64 = str(findField(data, ["data", "base64", "image"]));
          mimeType = str(findField(data, ["mimeType", "mime"])) ?? mimeType;
        } else if (typeof data === "string") {
          // chrome-devtools-mcp writes screenshots >= 2MB to a temp file and
          // responds with "Saved screenshot to <path>." instead of inline base64.
          base64 = readSavedScreenshotBase64(data) ?? (data.includes("Saved screenshot to") ? undefined : data);
        }
      }
      if (base64 === undefined) {
        const text = mcpText(result);
        if (text !== "") base64 = readSavedScreenshotBase64(text);
      }
      if (base64 === undefined) {
        throw new AnyError(
          "internal_error",
          "chrome-devtools-mcp take_screenshot returned no image data."
        );
      }
      base64 = stripDataUrl(base64);
      const detectedFormat = mimeType?.includes("jpeg")
        ? "jpeg"
        : mimeType?.includes("webp")
          ? "webp"
          : format;
      const data = mcpData(result);
      const dims = imageDimensions(base64);
      return {
        data: base64,
        mimeType: mimeType ?? mimeForFormat(detectedFormat),
        format: detectedFormat,
        width: (isRecord(data) ? num(findField(data, ["width"])) : undefined) ?? dims.width,
        height: (isRecord(data) ? num(findField(data, ["height"])) : undefined) ?? dims.height
      };
    };

    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const capturePromise = runCapture();
    capturePromise.catch(() => { /* handled via race */ });
    return await new Promise<ScreenshotResult>((resolve, reject) => {
      deadlineTimer = setTimeout(() => {
        this.lastSelectedPageId = undefined;
        reject(
          !allowForeground && capturePhaseStarted
            ? this.backgroundScreenshotUnavailableError(probeBudgetMs)
            : this.timeoutError(
                "take_screenshot",
                totalDeadlineMs,
                new McpToolTimeoutError("take_screenshot", totalDeadlineMs)
              )
        );
      }, totalDeadlineMs);
      deadlineTimer.unref?.();
      capturePromise.then(resolve, reject);
    }).finally(() => {
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
    });
  }
}
