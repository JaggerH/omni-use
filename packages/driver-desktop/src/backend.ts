import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  ANY_ERROR_CODES, AnyError, buildSnapshot, closeStdioClient, createChallengeError,
  detectChallengeFromError, detectChallengeFromText, detectChallengeFromTitle,
  formatTarget, readEnvWithFallback, resolveBundledNodeBin,
  type A11yNode, type A11yRect, type ActRequest, type ActResult, type DesktopTarget,
  type DriverCapabilities, type DriverTargetInfo, type AnyErrorCode, type AnyErrorOptions,
  type ScreenshotFormat, type ScreenshotRequest, type ScreenshotResult, type SideEffectDelivered,
  type SnapshotRequestOptions
} from "@any-use/core";

/** Result of one upstream CLI command (probes resolve with non-zero exit metadata). */
export interface ExecCommandResult { stdout: string; stderr: string; exitCode: number; }
export interface ExecCommandOptions { timeoutMs?: number; cwd?: string; env?: NodeJS.ProcessEnv; input?: string; }
/** Injectable runner so upstream CLI wrappers are fully testable without a desktop. */
export type ExecCommandFn = (command: string, args: string[], options?: ExecCommandOptions) => Promise<ExecCommandResult>;

export type DesktopPlatform = "darwin" | "win32" | "linux" | "unsupported";
export type DesktopBackendKind = "agent-desktop" | "orca-computer" | "open-computer-use";
export type ExternalDesktopCliKind = DesktopBackendKind;

export interface DesktopPermissions { accessibility: boolean; screenRecording: boolean }
export interface DesktopActContext { ref?: string; key?: string; node?: A11yNode; index?: number; }

/** Injectable reader for upstream screenshot files (default: node:fs/promises readFile). */
export type ScreenshotFileReader = (filePath: string) => Promise<Buffer | Uint8Array | string>;
/** Injectable Windows foreground helper used only when foreground === true. */
export type WinForegroundHelper = (target: DesktopTarget) => Promise<void> | void;
export const DEFAULT_WIN_FOREGROUND_SETTLE_MS = 120;

const defaultScreenshotFileReader: ScreenshotFileReader = (filePath) => readFile(filePath);

export interface DesktopSnapshotOptions extends SnapshotRequestOptions {
  /** Resolved Orca `--element-index` for rootRef (set by DesktopA11yDriver). */
  rootElementIndex?: number;
}

/** Thin adapter over one official upstream desktop automation engine. */
export interface DesktopBackend {
  readonly kind: DesktopBackendKind;
  readonly platform: DesktopPlatform;
  capabilities(): DriverCapabilities | Promise<DriverCapabilities>;
  permissions(): Promise<DesktopPermissions>;
  targets(): Promise<DriverTargetInfo[]>;
  snapshot(target: DesktopTarget, opts?: DesktopSnapshotOptions): Promise<A11yNode[]>;
  act(target: DesktopTarget, req: ActRequest, context?: DesktopActContext): Promise<ActResult>;
  screenshot(target: DesktopTarget, req?: ScreenshotRequest): Promise<ScreenshotResult>;
  /** Optional upstream notification hook; listener receives an affected target or undefined for all. */
  onTargetChange?(listener: (target?: string) => void): () => void;
  close?(): Promise<void> | void;
}

export const FOREGROUND_APPROVAL_HINT = "Pass foreground:true only with explicit user approval.";
export const WINDOW_NOT_FOCUSED_HINT = "Bring the target window to the foreground (click it on the taskbar) and retry once.";
export const DEFAULT_COMMAND_TIMEOUT_MS = 15_000;
export const UNSUPPORTED_ENGINE_HINT =
  "Install an official desktop engine (e.g. agent-desktop, open-computer-use, or orca computer).";
/** One-click install guidance surfaced by capabilities() when no upstream engine is installed. */
export const DESKTOP_INSTALL_HINTS: readonly string[] = [
  "Vercel agent-desktop is bundled inside any-use; no separate global install is required (optional PATH override/fallback: `npm install -g agent-desktop`).",
  "Orca computer-use: install Orca so `orca computer --help` succeeds (used when the bundled engine is unavailable).",
  "open-computer-use: install with `npm i -g open-computer-use` so `open-computer-use --version` (or `ocu --version`) succeeds, then serve stdio MCP via `open-computer-use mcp` / `ocu mcp`."
];
export const EXTERNAL_CLI_ACTIONS = ["click", "right-click", "type", "fill", "press", "key", "scroll", "focus", "open"] as const;
export const NATIVE_PERMISSION_HINTS: Record<DesktopPlatform, string> = {
  darwin: "Grant Accessibility (and Screen Recording for screenshots) to your terminal/agent app in System Settings -> Privacy & Security -> Accessibility / Screen Recording, then re-run.",
  win32: "Allow the desktop automation app in an interactive desktop session under Windows Settings -> Privacy & security, then re-run.",
  linux: "Enable desktop accessibility and screen capture permissions in your Linux desktop session, then re-run.",
  unsupported: "Install an official desktop engine (agent-desktop, open-computer-use, or orca computer) on a supported platform."
};

export function normalizeDesktopPlatform(platform: NodeJS.Platform | string): DesktopPlatform {
  return platform === "darwin" || platform === "win32" || platform === "linux" ? platform : "unsupported";
}
export function unsupportedDesktopEngineError(): AnyError {
  return new AnyError("unsupported_capability", "No official desktop engine is installed or available.", {
    retryable: false, sideEffectDelivered: "no", hint: UNSUPPORTED_ENGINE_HINT
  });
}
export function permissionDeniedError(platform: DesktopPlatform, missing: Array<"accessibility" | "screenRecording">): AnyError {
  const what = missing.length > 0 ? missing.join(" and ") : "accessibility";
  return new AnyError("permission_denied", `Desktop ${what} permission is missing or was denied.`, {
    retryable: false, sideEffectDelivered: "no", hint: NATIVE_PERMISSION_HINTS[platform]
  });
}
export function backgroundUnavailableError(): AnyError {
  return new AnyError("background_unavailable", "This desktop action only supports foreground coordinates/input and cannot run in the background.", {
    retryable: true, sideEffectDelivered: "no", hint: FOREGROUND_APPROVAL_HINT
  });
}
export function windowNotFocusedError(message = "The target window could not be brought to the foreground."): AnyError {
  return new AnyError("window_not_focused", message, {
    retryable: false, sideEffectDelivered: "no", hint: WINDOW_NOT_FOCUSED_HINT
  });
}

const WINDOW_NOT_FOCUSED_PATTERN =
  /did not become foreground|become foreground|window_not_focused|window is not focused|not focused|restore was already requested|setforegroundwindow|set foreground window|foreground lock|foreground window lock|allowsetforegroundwindow|foreground activation/i;

export function isWindowNotFocusedText(...parts: Array<string | null | undefined>): boolean {
  return WINDOW_NOT_FOCUSED_PATTERN.test(parts.filter((part) => typeof part === "string" && part !== "").join(" "));
}

/** Three-tier desktop focus policy: never-switch, background-first, or foreground-required. */
export type ActFocusTier = "background" | "background-first" | "foreground";

export function classifyActFocusTier(kind: string, hasRef: boolean, hasCoords = false): ActFocusTier {
  if (hasCoords && (kind === "click" || kind === "right-click" || kind === "scroll")) return "foreground";
  switch (kind) {
    case "fill":
    case "type":
      return "background";
    case "click":
    case "scroll":
    case "press":
    case "key":
      return hasRef ? "background-first" : "foreground";
    case "right-click":
    case "focus":
    case "open":
      return "foreground";
    default:
      return "background-first";
  }
}

export function isBackgroundUnavailableNoSideEffect(error: unknown): boolean {
  return error instanceof AnyError && error.code === "background_unavailable" && error.sideEffectDelivered === "no";
}

export function isWindowNotFocusedNoSideEffect(error: unknown): boolean {
  return error instanceof AnyError && error.code === "window_not_focused" && error.sideEffectDelivered === "no";
}

export function parseActCoordinates(req: ActRequest): { x: number; y: number } | undefined {
  if (req.x === undefined && req.y === undefined) return undefined;
  if (
    typeof req.x !== "number" ||
    typeof req.y !== "number" ||
    !Number.isFinite(req.x) ||
    !Number.isFinite(req.y) ||
    req.x < 0 ||
    req.y < 0
  ) {
    throw new AnyError("invalid_argument", 'Coordinates require finite non-negative numeric "x" and "y".');
  }
  return { x: req.x, y: req.y };
}

function sessionIdOf(value: unknown): string | undefined {
  if (!isRec(value)) return undefined;
  const raw = value.sessionId;
  return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type ActDelivery = "background" | "foreground";

function actDeliveryOf(value: unknown): ActDelivery | undefined {
  if (typeof value !== "string") return undefined;
  const lowered = value.trim().toLowerCase();
  return lowered === "background" || lowered === "foreground" ? lowered : undefined;
}

/** Read upstream `action.delivery` (or an explicit channel delivery) when present. */
export function extractActDelivery(...sources: unknown[]): ActDelivery | undefined {
  for (const source of sources) {
    if (!isRec(source)) continue;
    if (isRec(source.action)) {
      const actionDelivery = actDeliveryOf(source.action.delivery);
      if (actionDelivery !== undefined) return actionDelivery;
    }
    if (isRec(source.data) && isRec(source.data.action)) {
      const nestedDelivery = actDeliveryOf(source.data.action.delivery);
      if (nestedDelivery !== undefined) return nestedDelivery;
    }
    if (isRec(source.result) && isRec(source.result.action)) {
      const resultDelivery = actDeliveryOf(source.result.action.delivery);
      if (resultDelivery !== undefined) return resultDelivery;
    }
    const direct = actDeliveryOf(source.delivery);
    if (direct !== undefined) return direct;
  }
  return undefined;
}

export function withActDelivery(result: ActResult, fallback: ActDelivery): ActResult {
  return result.delivery !== undefined ? result : { ...result, delivery: fallback };
}

/** Default runner over node:child_process.execFile; non-zero exits resolve with metadata. */
export const defaultExecCommand: ExecCommandFn = (command, args, options = {}) => new Promise((resolve) => {
  const child = execFile(command, args, {
    timeout: options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
    maxBuffer: 32 * 1024 * 1024, encoding: "utf8",
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    env: options.env !== undefined ? { ...process.env, ...options.env } : process.env
  }, (error, stdout, stderr) => {
    const out = typeof stdout === "string" ? stdout : stdout !== undefined ? String(stdout) : "";
    const err = typeof stderr === "string" ? stderr : stderr !== undefined ? String(stderr) : "";
    if (error === null || error === undefined) return resolve({ stdout: out, stderr: err, exitCode: 0 });
    const errno = error as NodeJS.ErrnoException & { code?: string | number; signal?: string | null };
    let exitCode = 1;
    if (typeof errno.code === "number") exitCode = errno.code;
    else if (errno.code === "ENOENT") exitCode = 127;
    else if (errno.code === "ETIMEDOUT" || errno.signal === "SIGTERM") exitCode = 124;
    resolve({ stdout: out, stderr: err.length > 0 ? `${err}\n${error.message}` : error.message, exitCode });
  });
  if (options.input !== undefined) { try { child.stdin?.end(options.input); } catch { /* stdin closed */ } }
});

// ---------------------------------------------------------------------------
// Thin normalization: upstream CLI JSON -> A11yNode / ActResult / AnyError
// ---------------------------------------------------------------------------

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
function firstStr(...values: unknown[]): string | undefined {
  for (const value of values) if (typeof value === "string" && value.trim() !== "") return value;
  return undefined;
}
function firstNum(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  }
  return undefined;
}
function firstId(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim() !== "") return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return undefined;
}
const isAnyCode = (v: unknown): v is AnyErrorCode =>
  typeof v === "string" && (ANY_ERROR_CODES as readonly string[]).includes(v);
const sideEffectOf = (v: unknown): SideEffectDelivered | undefined =>
  v === "no" || v === "maybe" || v === "yes" ? v : undefined;

export function parseJsonLoose(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
  try { return JSON.parse(trimmed) as unknown; } catch { /* scan for embedded JSON */ }
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch !== "{" && ch !== "[") continue;
    const end = trimmed.lastIndexOf(ch === "{" ? "}" : "]");
    if (end <= i) continue;
    try { return JSON.parse(trimmed.slice(i, end + 1)) as unknown; } catch { /* keep scanning */ }
  }
  return undefined;
}

const DESKTOP_TITLE_ROLES: ReadonlySet<string> = new Set([
  "window",
  "dialog",
  "alertdialog",
  "rootwebarea",
  "webarea",
  "document",
  "sheet",
  "frame"
]);

const DESKTOP_FORM_FIELD_ROLES: ReadonlySet<string> = new Set([
  "textbox",
  "textfield",
  "edit",
  "entry",
  "textentry",
  "searchfield",
  "searchbox",
  "combobox",
  "listbox",
  "checkbox",
  "radiobutton",
  "radio",
  "spinbutton",
  "slider",
  "switch"
]);

function collectDesktopNodesChallengeParts(
  nodes: readonly A11yNode[],
  out: { titles: string[]; body: string[]; formFieldCount: number; totalNodes: number } = {
    titles: [],
    body: [],
    formFieldCount: 0,
    totalNodes: 0
  }
): { titles: string[]; body: string[]; formFieldCount: number; totalNodes: number } {
  for (const node of nodes) {
    out.totalNodes += 1;
    const roleKey = node.role.toLowerCase().replace(/[\s_-]+/g, "");
    if (DESKTOP_FORM_FIELD_ROLES.has(roleKey)) out.formFieldCount += 1;
    if (typeof node.name === "string" && node.name.length > 0) {
      if (DESKTOP_TITLE_ROLES.has(roleKey)) out.titles.push(node.name);
      else out.body.push(node.name);
    }
    if (typeof node.value === "string" && node.value.length > 0) out.body.push(node.value);
    if (node.children !== undefined && node.children.length > 0) {
      collectDesktopNodesChallengeParts(node.children, out);
    }
  }
  return out;
}

function throwDesktopChallenge(target: DesktopTarget, provider: string, signal: string, title?: string): never {
  throw createChallengeError(
    `Human-verification challenge detected on desktop (${provider}: ${signal}).`,
    {
      provider,
      signal,
      target: formatTarget(target),
      title: title !== undefined && title.trim() !== "" ? title.trim() : target.id,
      url: ""
    }
  );
}

function assertNoDesktopChallengeText(target: DesktopTarget, ...parts: unknown[]): void {
  const match = detectChallengeFromText(...parts);
  if (match !== null) {
    throwDesktopChallenge(target, match.provider, match.signal);
  }
}

function assertNoDesktopChallengeNodes(target: DesktopTarget, nodes: readonly A11yNode[]): void {
  const { titles, body, formFieldCount, totalNodes } = collectDesktopNodesChallengeParts(nodes);
  const bodyJoined = body.join("\n");
  const hasCloudflareBodySignal =
    /\b(?:cloudflare|cf-turnstile|cf-error|challenges\.cloudflare\.com|checking if the site connection is secure|checking your browser)\b/i.test(
      bodyJoined
    );
  const isLargeForm = !hasCloudflareBodySignal && (formFieldCount >= 3 || totalNodes >= 40);
  for (const title of titles) {
    const titleMatch = detectChallengeFromTitle(title, { isLargeForm });
    if (titleMatch !== null) {
      throwDesktopChallenge(target, titleMatch.provider, titleMatch.signal, title);
    }
  }
  if (body.length > 0) {
    const match = detectChallengeFromText(...body);
    if (match !== null) {
      throwDesktopChallenge(target, match.provider, match.signal, titles[0]);
    }
  }
}

function errorFromText(text: string, platform: DesktopPlatform, context: string, fallback: AnyErrorCode = "internal_error"): AnyError {
  const trimmed = text.trim();
  const lower = trimmed.toLowerCase();
  const msg = trimmed !== "" ? `${context}: ${trimmed.slice(0, 500)}` : `${context}: command failed`;
  if (isWindowNotFocusedText(trimmed)) return windowNotFocusedError(msg);
  const challengeMatch = detectChallengeFromError(trimmed);
  if (challengeMatch !== null) {
    return createChallengeError(msg, {
      provider: challengeMatch.provider,
      signal: challengeMatch.signal
    });
  }
  if (/permission denied|not authori[sz]ed|assistive access|accessibility permission|screen recording|operation not permitted|tcc|unauthorized/.test(lower)) {
    return permissionDeniedError(platform, lower.includes("screen") ? ["screenRecording"] : ["accessibility"]);
  }
  if (/background_unavailable|background unavailable|requires foreground|needs foreground|foreground required|restore-window required|requires --headed|requires headed/.test(lower)) {
    return backgroundUnavailableError();
  }
  if (/timed out|timeout|wait_timeout/.test(lower)) {
    return new AnyError("wait_timeout", msg, { retryable: true, sideEffectDelivered: "no", hint: "Take a fresh snapshot to inspect the current state, or increase timeoutMs." });
  }
  if (/stale[_ ]?ref|element.*no longer|unknown ref/.test(lower)) {
    return new AnyError("stale_ref", msg, { retryable: true, sideEffectDelivered: "no", hint: "Take a fresh snapshot and use its current @eN refs." });
  }
  if (/not found|no such app|unknown app|window not found|no window|no such element/.test(lower)) {
    return new AnyError("not_found", msg, { retryable: false, sideEffectDelivered: "no", hint: "Re-list targets to confirm the app/window is running." });
  }
  return new AnyError(fallback, msg, { sideEffectDelivered: fallback === "internal_error" ? "maybe" : "no" });
}

function errorFromPayload(payload: Record<string, unknown>, platform: DesktopPlatform, context: string): AnyError {
  const raw = payload.error;
  if (!isRec(raw)) return errorFromText(firstStr(raw, payload.message) ?? "", platform, context);
  const code = isAnyCode(raw.code) ? raw.code : undefined;
  const rawMessage = firstStr(raw.message, raw.detail, payload.message);
  if (code === "window_not_focused" || isWindowNotFocusedText(firstStr(raw.code), rawMessage)) {
    return windowNotFocusedError(rawMessage ?? `${context} failed`);
  }
  const options: AnyErrorOptions = {};
  if (typeof raw.retryable === "boolean") options.retryable = raw.retryable;
  const sideEffect = sideEffectOf(raw.sideEffectDelivered);
  if (sideEffect !== undefined) options.sideEffectDelivered = sideEffect;
  const hint = firstStr(raw.hint);
  if (code === "permission_denied") options.hint = hint ?? NATIVE_PERMISSION_HINTS[platform];
  else if (code === "background_unavailable") options.hint = hint ?? FOREGROUND_APPROVAL_HINT;
  else if (hint !== undefined) options.hint = hint;
  if (code !== undefined) return new AnyError(code, firstStr(raw.message, raw.detail, payload.message) ?? `${context} failed`, options);
  return errorFromText(firstStr(raw.message, raw.detail) ?? "", platform, context);
}

export interface DesktopBackendActResult extends ActResult {
  /** Internal raw nodes from a post-action tree; DesktopDriver builds the public snapshot and strips this. */
  postSnapshotNodes?: A11yNode[];
}

function parseActionResult(
  result: ExecCommandResult,
  req: ActRequest,
  platform: DesktopPlatform,
  context: string,
  onIndex?: (key: string, index: number) => void
): DesktopBackendActResult {
  if (result.exitCode !== 0) {
    const combined = [result.stderr, result.stdout].filter((part) => part.trim() !== "").join("\n");
    throw errorFromText(combined, platform, `${context} (exit ${result.exitCode})`, result.exitCode === 127 ? "unsupported_capability" : "internal_error");
  }
  const defaultEffect: SideEffectDelivered = req.kind === "focus" || req.kind === "scroll" ? "no" : "yes";
  const base = { kind: req.kind, ...(req.ref !== undefined ? { ref: req.ref } : {}) };
  const payload = parseJsonLoose(result.stdout);
  if (payload === undefined) return { ...base, sideEffectDelivered: defaultEffect, message: firstStr(result.stdout) ?? `${req.kind} completed` };
  if (isRec(payload)) {
    if (payload.ok === false || payload.error !== undefined) throw errorFromPayload(payload, platform, context);
    const dataRecord = isRec(payload.data) ? payload.data : undefined;
    const resultRecord = isRec(payload.result) ? payload.result : undefined;
    const delivery = extractActDelivery(payload, dataRecord, resultRecord);
    const out: DesktopBackendActResult = {
      ...base,
      sideEffectDelivered: sideEffectOf(payload.sideEffectDelivered) ?? defaultEffect,
      message: firstStr(payload.message, payload.summary, payload.status) ?? `${req.kind} completed`,
      ...(delivery !== undefined ? { delivery } : {}),
      ...(isRec(payload.data) ? { data: payload.data } : {})
    };
    const postNodes = extractPostSnapshotNodes(payload, onIndex);
    if (postNodes !== undefined && postNodes.length > 0) {
      out.postSnapshotNodes = postNodes;
      out.snapshot = buildSnapshot(postNodes);
    }
    return out;
  }
  return { ...base, sideEffectDelivered: defaultEffect, message: typeof payload === "string" ? payload : `${req.kind} completed` };
}

function treeRoots(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload;
  if (!isRec(payload)) return [];
  for (const key of ["tree", "nodes", "elements", "children", "items"]) {
    if (Array.isArray(payload[key])) return payload[key] as unknown[];
  }
  for (const wrapper of ["appState", "snapshot", "state", "data", "result"]) {
    if (payload[wrapper] !== undefined) { const roots = treeRoots(payload[wrapper]); if (roots.length > 0) return roots; }
  }
  return typeof payload.role === "string" ? [payload] : [];
}

function findTreeText(payload: unknown): string | undefined {
  if (!isRec(payload)) return undefined;
  const direct = firstStr(payload.treeText);
  if (direct !== undefined) return direct;
  for (const key of ["snapshot", "result", "data"]) {
    if (payload[key] !== undefined) {
      const nested = findTreeText(payload[key]);
      if (nested !== undefined) return nested;
    }
  }
  return undefined;
}

const INTERACTIVE_TREE_ROLES: ReadonlySet<string> = new Set([
  "button", "menuitem", "menuitemcheckbox", "menuitemradio", "link", "hyperlink",
  "textfield", "textbox", "edit", "entry", "textentry", "searchfield", "searchbox",
  "checkbox", "radiobutton", "radio", "combobox", "tab", "tabitem", "pagetab",
  "listitem", "treeitem", "menu", "menubutton", "togglebutton", "pushbutton",
  "splitbutton", "slider", "switch", "option", "listbox", "input", "textarea",
  "select", "spinbutton", "spinner"
]);
const PURE_CONTAINER_TREE_ROLES: ReadonlySet<string> = new Set([
  "window", "application", "app", "group", "panel", "pane", "frame", "section",
  "filler", "document", "rootwebarea", "webarea", "browser", "view", "container",
  "generic", "region", "toolbar", "statusbar", "tablist", "tabpanel", "tree",
  "table", "grid", "row", "column", "columns", "list", "dialog", "alert", "sheet",
  "popup", "scrollpane", "splitter", "unknown", "element"
]);
const TREE_FLAG_WORDS: ReadonlySet<string> = new Set([
  "disabled", "focused", "hasfocus", "selected", "expanded", "collapsed",
  "settable", "checked", "pressed", "required", "invalid", "readonly", "editable", "active"
]);
const MULTI_WORD_TREE_ROLES: readonly string[] = [
  "check box", "combo box", "radio button", "toggle button", "split button",
  "push button", "text field", "text entry", "static text", "search field",
  "password text", "menu item", "menu bar", "menu button", "page tab", "tab item",
  "list item", "tree item", "data item", "title bar", "tool bar", "progress bar",
  "scroll bar", "header item", "table cell", "tab panel", "tab list", "data grid",
  "image map", "status bar", "group box"
];
const normalizeTreeRole = (role: string): string => role.toLowerCase().replace(/[\s_-]+/g, "");

function stripTreeStatusFlags(text: string): { text: string; disabled: boolean; focused: boolean } {
  let out = "";
  let disabled = false;
  let focused = false;
  let inQuote = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i] as string;
    if (inQuote && ch === "\\" && i + 1 < text.length) {
      out += ch + text[i + 1];
      i += 2;
      continue;
    }
    if (ch === "\"") {
      inQuote = !inQuote;
      out += ch;
      i += 1;
      continue;
    }
    if (!inQuote && ch === "(") {
      const close = text.indexOf(")", i + 1);
      if (close > i) {
        const inside = text.slice(i + 1, close);
        const tokens = inside.split(/[\s,]+/).filter((token) => token.length > 0);
        if (tokens.length > 0 && tokens.every((token) => TREE_FLAG_WORDS.has(token.toLowerCase()))) {
          for (const token of tokens) {
            const lower = token.toLowerCase();
            if (lower === "disabled") disabled = true;
            if (lower === "focused" || lower === "hasfocus") focused = true;
          }
          i = close + 1;
          continue;
        }
      }
    }
    out += ch;
    i += 1;
  }
  return { text: out.trim(), disabled, focused };
}

function unescapeTreeQuoted(value: string): string {
  return value.replace(/\\(["\\nrt])/g, (_match, ch: string) =>
    ch === "n" ? "\n" : ch === "r" ? "\r" : ch === "t" ? "\t" : ch
  );
}

function scanOutsideQuotes(text: string, visit: (index: number, ch: string) => boolean | void): void {
  let inQuote = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] as string;
    if (inQuote && ch === "\\" && i + 1 < text.length) {
      i += 1;
      continue;
    }
    if (ch === "\"") {
      inQuote = !inQuote;
      continue;
    }
    if (!inQuote && visit(i, ch) === true) return;
  }
}

function extractTreeValue(text: string): { text: string; value?: string } {
  let found: { start: number; end: number; value: string } | undefined;
  scanOutsideQuotes(text, (index) => {
    const rest = text.slice(index);
    const match = /^value\s*=\s*/i.exec(rest);
    if (match === null) return;
    const start = index + match[0].length;
    if (text[start] === "\"") {
      let cursor = start + 1;
      let raw = "";
      while (cursor < text.length) {
        const ch = text[cursor] as string;
        if (ch === "\\" && cursor + 1 < text.length) {
          raw += ch + text[cursor + 1];
          cursor += 2;
          continue;
        }
        if (ch === "\"") {
          cursor += 1;
          break;
        }
        raw += ch;
        cursor += 1;
      }
      found = { start: index, end: cursor, value: unescapeTreeQuoted(raw) };
    } else {
      let cursor = start;
      while (cursor < text.length && !/\s/.test(text[cursor] as string)) cursor += 1;
      found = { start: index, end: cursor, value: text.slice(start, cursor) };
    }
    return true;
  });
  if (found === undefined) return { text };
  const before = text.slice(0, found.start);
  const after = text.slice(found.end);
  return { text: `${before} ${after}`.trim(), value: found.value };
}

function extractTreeNamedValue(text: string): { text: string; value?: string } {
  let marker: { start: number; valueStart: number } | undefined;
  scanOutsideQuotes(text, (index) => {
    const rest = text.slice(index);
    const match = /^(?:,\s*)?value\s*:\s*/i.exec(rest);
    if (match === null) return;
    if (index > 0 && text[index] !== ",") return;
    marker = { start: index, valueStart: index + match[0].length };
    return true;
  });
  if (marker === undefined) return { text };
  const valueStart = marker.valueStart;
  let valueEnd = text.length;
  scanOutsideQuotes(text.slice(valueStart), (index, ch) => {
    if (ch !== ",") return;
    const rest = text.slice(valueStart + index);
    if (/^,\s*(?:text|secondary actions|primary action)\s*:/i.test(rest)) {
      valueEnd = valueStart + index;
      return true;
    }
  });
  const rawValue = text.slice(valueStart, valueEnd).trim();
  const value = rawValue.startsWith("\"") && rawValue.endsWith("\"") && rawValue.length >= 2
    ? unescapeTreeQuoted(rawValue.slice(1, -1))
    : rawValue;
  return { text: text.slice(0, marker.start).trim(), value: value.length > 0 ? value : undefined };
}

function parseTreeRoleAndRest(body: string): { role: string; rest: string } {
  const lower = body.toLowerCase();
  for (const phrase of MULTI_WORD_TREE_ROLES) {
    if (lower.startsWith(phrase)) {
      const next = body[phrase.length];
      if (next === undefined || /[\s"]/.test(next)) {
        return { role: body.slice(0, phrase.length).trim(), rest: body.slice(phrase.length).trim() };
      }
    }
  }
  const match = /^([^\s"]+)/.exec(body);
  if (match === null) return { role: "element", rest: body };
  const role = match[1] as string;
  return { role, rest: body.slice(role.length).trim() };
}

function parseTreeLine(rawLine: string): { indent: number; index?: number; body: string } | undefined {
  let indent = 0;
  let pos = 0;
  while (pos < rawLine.length) {
    const ch = rawLine[pos];
    if (ch === " ") indent += 1;
    else if (ch === "\t") indent += 4;
    else break;
    pos += 1;
  }
  let text = rawLine.slice(pos).trim();
  if (text === "") return undefined;
  if (/^no change in the accessibility tree\b/i.test(text)) return undefined;
  if (/^changes since the previous snapshot\b/i.test(text)) return undefined;
  if (/^app=.*\(\s*pid\s+\d+\s*\)/i.test(text)) return undefined;
  if (/^window:\s*".*",\s*app:/i.test(text)) return undefined;
  if (/^showing element \d+ and its descendants\.?$/i.test(text)) return undefined;
  if (/^selected text:\s*\[/i.test(text)) return undefined;
  if (/^the focused ui element is\b/i.test(text)) return undefined;
  if (/^\d+ of \d+ elements match\b/i.test(text)) return undefined;
  if (/^showing the first \d+ of \d+ elements\.?$/i.test(text)) return undefined;
  if (/^no elements match\b/i.test(text)) return undefined;
  if (/^focused(?:\s+element)?\s*:/i.test(text)) return undefined;
  if (/inactive browser tabs omitted/i.test(text)) return undefined;
  if (/^\.\.\.\s+/.test(text) && /more not shown/i.test(text)) return undefined;
  text = text.replace(/^[~+]\s*/, "");
  if (/^-\s*\[?\d/.test(text)) return undefined;
  let index: number | undefined;
  let body = text;
  let match = /^\[(\d+)\]\s*(.*)$/.exec(text);
  if (match !== null) {
    index = Number.parseInt(match[1] as string, 10);
    body = match[2] as string;
  } else {
    match = /^(\d+)\s*:\s*(.*)$/.exec(text);
    if (match !== null) {
      index = Number.parseInt(match[1] as string, 10);
      body = match[2] as string;
    } else {
      match = /^(\d+)\s+(.*)$/.exec(text);
      if (match !== null) {
        index = Number.parseInt(match[1] as string, 10);
        body = match[2] as string;
      }
    }
  }
  body = body.trim();
  if (body === "") return undefined;
  return { indent, ...(index !== undefined ? { index } : {}), body };
}

/**
 * Parse `orca computer get-app-state --json` `result.snapshot.treeText` lines into
 * core A11yNode[]. Leading indentation restores the parent/child hierarchy; element
 * indexes become `cli-index-<n>` keys so later `act` calls can target the same index.
 */
export function parseOrcaTreeText(treeText: string, onIndex?: (key: string, index: number) => void): A11yNode[] {
  const roots: A11yNode[] = [];
  const stack: Array<{ indent: number; node: A11yNode }> = [];
  for (const rawLine of treeText.split(/\r?\n/)) {
    const parsed = parseTreeLine(rawLine);
    if (parsed === undefined) continue;
    let body = parsed.body;
    const status = stripTreeStatusFlags(body);
    body = status.text;
    if (body === "") continue;
    let roleInfo = parseTreeRoleAndRest(body);
    let role = roleInfo.role;
    if (role.startsWith("AX") && role.length > 2) role = role.slice(2);
    let rest = roleInfo.rest;
    const namedValue = extractTreeNamedValue(rest);
    rest = namedValue.text;
    const valueInfo = extractTreeValue(rest);
    rest = valueInfo.text;
    let name: string | undefined;
    if (rest.startsWith("\"")) {
      let cursor = 1;
      let raw = "";
      while (cursor < rest.length) {
        const ch = rest[cursor] as string;
        if (ch === "\\" && cursor + 1 < rest.length) {
          raw += ch + rest[cursor + 1];
          cursor += 2;
          continue;
        }
        if (ch === "\"") {
          cursor += 1;
          break;
        }
        raw += ch;
        cursor += 1;
      }
      const decoded = unescapeTreeQuoted(raw);
      if (decoded.trim() !== "") name = decoded;
      rest = rest.slice(cursor).trim();
    } else {
      let cut = rest.length;
      scanOutsideQuotes(rest, (index, ch) => {
        if (ch !== ",") return;
        if (/^,\s*(?:text|secondary actions|primary action)\s*:/i.test(rest.slice(index))) {
          cut = index;
          return true;
        }
      });
      const label = rest.slice(0, cut).trim().replace(/,$/, "").trim();
      if (label !== "") name = label;
      rest = rest.slice(cut).trim();
    }
    const value = valueInfo.value ?? namedValue.value;
    const roleKey = normalizeTreeRole(role);
    const isInteractive = INTERACTIVE_TREE_ROLES.has(roleKey)
      || (parsed.index !== undefined && !PURE_CONTAINER_TREE_ROLES.has(roleKey));
    const node: A11yNode = { role, interactive: isInteractive };
    if (name !== undefined) node.name = name;
    if (value !== undefined) node.value = value;
    if (status.disabled) node.disabled = true;
    if (status.focused) node.focused = true;
    if (parsed.index !== undefined) {
      const key = `cli-index-${parsed.index}`;
      node.key = key;
      onIndex?.(key, parsed.index);
    }
    while (stack.length > 0 && parsed.indent <= (stack[stack.length - 1] as { indent: number }).indent) {
      stack.pop();
    }
    const parent = stack[stack.length - 1];
    if (parent === undefined) {
      roots.push(node);
    } else {
      parent.node.children = parent.node.children ?? [];
      parent.node.children.push(node);
    }
    stack.push({ indent: parsed.indent, node });
  }
  return roots;
}

/** Normalize upstream JSON accessibility trees into core A11yNode[]. */
export function normalizeA11yNodes(payload: unknown, onIndex?: (key: string, index: number) => void): A11yNode[] {
  const roots = treeRoots(payload);
  if (roots.length === 0) {
    const treeText = findTreeText(payload);
    if (treeText !== undefined) return parseOrcaTreeText(treeText, onIndex);
    return [];
  }
  return roots.filter(isRec).map((raw) => {
    let role = (firstStr(raw.role, raw.type, raw.controlType, raw.elementRole, raw.axRole) ?? "element").trim();
    if (role.startsWith("AX") && role.length > 2) role = role.slice(2);
    const rawValue = raw.value ?? raw.stringValue ?? raw.axValue;
    const value = typeof rawValue === "string" || typeof rawValue === "number" || typeof rawValue === "boolean" ? rawValue : undefined;
    let disabled: boolean | undefined;
    if (typeof raw.disabled === "boolean") disabled = raw.disabled;
    else if (typeof raw.enabled === "boolean") disabled = !raw.enabled;
    else if (typeof raw.isEnabled === "boolean") disabled = !raw.isEnabled;
    const interactive = typeof raw.interactive === "boolean" ? raw.interactive : typeof raw.isInteractive === "boolean" ? raw.isInteractive : undefined;
    const index = firstNum(raw.index, raw.elementIndex, raw.element_index, raw.idx);
    const key = firstId(raw.key, raw.id, raw.identifier, raw.axIdentifier, raw.ref_id, raw.refId) ?? (index !== undefined ? `cli-index-${Math.trunc(index)}` : undefined)
    if (key !== undefined && index !== undefined) onIndex?.(key, Math.trunc(index));
    const childSource = [raw.children, raw.nodes, raw.elements, raw.items].find(Array.isArray) as unknown[] | undefined;
    const children = childSource !== undefined ? normalizeA11yNodes(childSource, onIndex) : undefined;
    const rb = [raw.rect, raw.bounds, raw.frame].find(isRec) as Record<string, unknown> | undefined;
    const x = firstNum(rb?.x, rb?.left), y = firstNum(rb?.y, rb?.top);
    const width = firstNum(rb?.width, rb?.w), height = firstNum(rb?.height, rb?.h);
    const rect: A11yRect | undefined = x !== undefined && y !== undefined && width !== undefined && height !== undefined ? { x, y, width, height } : undefined;
    const node: A11yNode = { role };
    const name = firstStr(raw.name, raw.title, raw.label, raw.description, raw.axTitle, raw.ariaLabel);
    if (name !== undefined) node.name = name;
    if (value !== undefined) node.value = value;
    if (disabled !== undefined) node.disabled = disabled;
    if (raw.focused === true || raw.hasFocus === true || raw.isFocused === true) node.focused = true;
    if (interactive !== undefined) node.interactive = interactive;
    if (rect !== undefined) node.rect = rect;
    if (key !== undefined) node.key = key;
    if (children !== undefined && children.length > 0) node.children = children;
    return node;
  });
}

function screenshotPayloadRecords(payload: unknown): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const visit = (value: unknown, depth: number): void => {
    if (!isRec(value) || depth > 4) return;
    if (out.includes(value)) return;
    out.push(value);
    for (const key of ["result", "data", "screenshot", "image"]) visit(value[key], depth + 1);
  };
  visit(payload, 0);
  return out;
}

function findScreenshotPath(payload: unknown): { path: string; meta?: Record<string, unknown> } | undefined {
  if (!isRec(payload)) return undefined;
  const result = isRec(payload.result) ? payload.result : undefined;
  const resultScreenshot = result !== undefined && isRec(result.screenshot) ? result.screenshot : undefined;
  const screenshot = isRec(payload.screenshot) ? payload.screenshot : undefined;
  const dataRecord = isRec(payload.data) ? payload.data : undefined;
  const imageRecord = isRec(payload.image) ? payload.image : undefined;
  const candidates: Array<Record<string, unknown>> = [resultScreenshot, screenshot, payload, result, dataRecord, imageRecord].filter(isRec);
  for (const record of candidates) {
    if (record === undefined) continue;
    const path = firstStr(record.path, record.screenshotPath, record.filePath, record.file);
    if (path !== undefined) return { path, meta: record };
  }
  return undefined;
}

async function normalizeScreenshotPayload(
  payload: unknown,
  requestedFormat: ScreenshotFormat,
  context: string,
  readScreenshotFile: ScreenshotFileReader = defaultScreenshotFileReader
): Promise<ScreenshotResult> {
  let data: string | undefined;
  let inlineMeta: Record<string, unknown> | undefined;
  let pathMeta: Record<string, unknown> | undefined;
  const consider = (value: unknown): boolean => {
    if (typeof value === "string" && value.trim() !== "") { data = value.trim(); return true; }
    if (isRec(value)) {
      const candidate = firstStr(value.data, value.base64, value.imageBase64, value.pngBase64, value.image);
      if (candidate !== undefined) { data = candidate; inlineMeta = value; return true; }
    }
    return false;
  };
  const pathInfo = findScreenshotPath(payload);
  if (pathInfo !== undefined) {
    let fileContent: Buffer | Uint8Array | string;
    try {
      fileContent = await readScreenshotFile(pathInfo.path);
    } catch (error) {
      throw new AnyError("internal_error", `${context}: failed to read screenshot file ${pathInfo.path}: ${error instanceof Error ? error.message : String(error)}`);
    }
    data = typeof fileContent === "string" ? fileContent.trim() : Buffer.from(fileContent).toString("base64");
    pathMeta = pathInfo.meta;
    if (data === "") {
      throw new AnyError("internal_error", `${context}: screenshot file ${pathInfo.path} was empty`);
    }
  } else if (!consider(payload) && isRec(payload)) {
    for (const key of ["result", "screenshot", "image", "data"]) {
      if (consider(payload[key])) break;
      if (isRec(payload[key])) {
        for (const nestedKey of ["screenshot", "result", "image", "data"]) {
          if (consider((payload[key] as Record<string, unknown>)[nestedKey])) break;
        }
        if (data !== undefined) break;
      }
    }
  }
  if (data === undefined) throw new AnyError("internal_error", `${context}: upstream CLI returned no screenshot data`);
  const records = screenshotPayloadRecords(payload);
  const metaSources = [pathMeta, inlineMeta, ...records].filter(isRec);
  const metaField = (...names: string[]): unknown => {
    for (const source of metaSources) {
      for (const name of names) {
        if (source[name] !== undefined && source[name] !== null) return source[name];
      }
    }
    return undefined;
  };
  const stripped = data.replace(/^data:[^;,]+(?:;[^;,]+)*;base64,/i, "");
  const mime = firstStr(metaField("mimeType", "mime"));
  const declared = metaField("format");
  const format: ScreenshotFormat = declared === "png" || declared === "jpeg" || declared === "webp"
    ? declared
    : mime === "image/jpeg" || mime === "image/jpg" ? "jpeg" : mime === "image/webp" ? "webp" : requestedFormat;
  const scale = firstNum(metaField("scale", "scaleFactor", "scale_factor"));
  return {
    data: stripped,
    mimeType: mime ?? (format === "png" ? "image/png" : format === "jpeg" ? "image/jpeg" : "image/webp"),
    format,
    width: Math.max(0, Math.trunc(firstNum(metaField("width", "w")) ?? 0)),
    height: Math.max(0, Math.trunc(firstNum(metaField("height", "h")) ?? 0)),
    ...(scale !== undefined && scale !== null ? { scale } : {})
  };
}

function makeTarget(kind: "app" | "window", id: string | undefined): string | undefined {
  const clean = id?.trim() ?? "";
  if (clean === "") return undefined;
  if (kind === "app") return clean.includes("/") || clean.includes(":") ? undefined : `desktop:app/${clean}`;
  return /^[A-Za-z0-9._-]+$/.test(clean) ? `desktop:window/${clean}` : undefined;
}
const targetArgs = (target: DesktopTarget): string[] => target.kind === "app" ? ["--app", target.id] : ["--window-id", target.id];
function mapKey(key: string): string {
  const lower = key.toLowerCase();
  if (lower === "enter" || lower === "return") return "Return";
  if (lower === "esc" || lower === "escape") return "Escape";
  if (lower === "space" || key === " ") return "Space";
  return key;
}

function extractPermissions(payload: unknown): Partial<DesktopPermissions> {
  const candidates: Record<string, unknown>[] = [];
  if (isRec(payload)) {
    for (const c of [payload, payload.permissions, payload.capabilities,
      isRec(payload.capabilities) ? payload.capabilities.permissions : undefined,
      payload.data, isRec(payload.data) ? payload.data.permissions : undefined]) {
      if (isRec(c)) candidates.push(c);
    }
  }
  const pick = (names: string[]): boolean | undefined => {
    for (const candidate of candidates) for (const name of names) if (typeof candidate[name] === "boolean") return candidate[name];
    return undefined;
  };
  const out: Partial<DesktopPermissions> = {};
  const accessibility = pick(["accessibility", "accessibilityPermission", "ax", "axPermission", "uia"]);
  const screenRecording = pick(["screenRecording", "screenRecordingPermission", "screenCapture"]);
  if (accessibility !== undefined) out.accessibility = accessibility;
  if (screenRecording !== undefined) out.screenRecording = screenRecording;
  return out;
}

function extractList(payload: unknown, keys: string[]): unknown[] {
  if (Array.isArray(payload)) return payload;
  if (!isRec(payload)) return [];
  for (const key of keys) {
    const value = payload[key];
    if (Array.isArray(value)) return value;
    if (isRec(value)) { const nested = extractList(value, keys); if (nested.length > 0) return nested; }
  }
  for (const wrapper of ["data", "result", "state", "appState"]) {
    if (payload[wrapper] !== undefined) { const nested = extractList(payload[wrapper], keys); if (nested.length > 0) return nested; }
  }
  return [];
}

async function safeExec(exec: ExecCommandFn, command: string, args: string[], options?: ExecCommandOptions): Promise<ExecCommandResult> {
  try { return await exec(command, args, options); }
  catch (error) { return { stdout: "", stderr: error instanceof Error ? error.message : String(error), exitCode: 127 }; }
}

export const DEFAULT_PERMISSION_CACHE_TTL_MS = 60_000;

/** Small TTL cache for successful permission probes; TTL <= 0 disables caching. */
export class PermissionCache {
  private ttlMs: number;
  private now: () => number;
  private cached?: { value: DesktopPermissions; expiresAt: number };

  constructor(ttlMs: number = DEFAULT_PERMISSION_CACHE_TTL_MS, now: () => number = () => Date.now()) {
    this.ttlMs = typeof ttlMs === "number" && Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : 0;
    this.now = now;
  }

  get(): DesktopPermissions | null {
    if (this.ttlMs <= 0 || this.cached === undefined) return null;
    if (this.now() >= this.cached.expiresAt) {
      this.cached = undefined;
      return null;
    }
    return { ...this.cached.value };
  }

  set(value: DesktopPermissions): void {
    if (this.ttlMs <= 0) return;
    this.cached = {
      value: { accessibility: value.accessibility, screenRecording: value.screenRecording },
      expiresAt: this.now() + this.ttlMs
    };
  }

  clear(): void {
    this.cached = undefined;
  }
}

function backendErrorCleanup(
  cache: PermissionCache,
  windowAppMap: Map<string, string>,
  error: unknown,
  target?: DesktopTarget
): void {
  if (!(error instanceof AnyError)) return;
  if (error.code === "permission_denied") cache.clear();
  if (
    target !== undefined &&
    target.kind === "window" &&
    (error.code === "not_found" || error.code === "window_not_focused")
  ) {
    windowAppMap.delete(target.id);
  }
}

function usableTreeText(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed === "") return false;
  if (/^no change in (?:the )?accessibility tree/i.test(trimmed)) return false;
  if (/^changes since the previous snapshot/i.test(trimmed)) return false;
  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .filter((line) => !/^(?:no change|changes since|\.\.\.|showing |selected text:|the focused ui element|app=|window:)/i.test(line))
    .filter((line) => !/inactive browser tabs omitted/i.test(line));
  if (lines.length === 0) return false;
  if (lines.every((line) => /^[~+-]\s/.test(line))) return false;
  return true;
}

/**
 * Extract a usable post-action accessibility tree from an upstream act response.
 * Recognizes `result.snapshot.treeText` (Orca), structured `tree`/`nodes` arrays
 * (agent-desktop) and ignores "No change in the accessibility tree" markers.
 */
export function extractPostSnapshotNodes(
  payload: unknown,
  onIndex?: (key: string, index: number) => void
): A11yNode[] | undefined {
  const seen = new Set<unknown>();
  const candidates: Array<Record<string, unknown>> = [];
  const visit = (value: unknown, depth: number): void => {
    if (!isRec(value) || depth > 4 || seen.has(value)) return;
    seen.add(value);
    candidates.push(value);
    for (const key of ["result", "data", "snapshot", "postSnapshot", "post_snapshot", "appState", "state", "tree"]) {
      const next = value[key];
      if (isRec(next)) visit(next, depth + 1);
    }
  };
  visit(payload, 0);
  for (const candidate of candidates) {
    const treeText = candidate.treeText;
    if (typeof treeText !== "string" || !usableTreeText(treeText)) continue;
    const nodes = parseOrcaTreeText(treeText, onIndex);
    if (nodes.length > 0) return nodes;
  }
  for (const candidate of candidates) {
    const hasTreeKey =
      ["tree", "nodes", "root", "elements"].some((key) => {
        const value = candidate[key];
        return Array.isArray(value) || (isRec(value) && (typeof value.role === "string" || Array.isArray(value.children)));
      }) || typeof candidate.role === "string";
    if (!hasTreeKey) continue;
    const nodes = normalizeA11yNodes(candidate, onIndex);
    if (nodes.length > 0) return nodes;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Upstream CLI wrapper: agent-desktop / orca computer / open-computer-use (ocu)
// ---------------------------------------------------------------------------

export interface ExternalDesktopCliBackendOptions {
  kind: ExternalDesktopCliKind;
  exec?: ExecCommandFn;
  platform?: NodeJS.Platform | string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** Injectable reader for upstream screenshot paths (default node:fs/promises readFile). */
  readFile?: ScreenshotFileReader;
  /** Injectable Windows foreground helper; only invoked when platform is win32 and foreground === true. */
  winForegroundHelper?: WinForegroundHelper;
  /** Settle delay after the Windows foreground helper before retrying (default 120ms). */
  winForegroundSettleMs?: number;
  /** TTL for successful permission probes in ms (default 60000; 0 disables caching). */
  permissionCacheTtlMs?: number;
  /** Injectable clock used by the permission cache. */
  now?: () => number;
}

const WIN_FOREGROUND_SCRIPT = [
  "$sig = @'",
  "using System;",
  "using System.Runtime.InteropServices;",
  "public static class AnyWinFg {",
  '  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
  '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);',
  '  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);',
  '  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);',
  '  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);',
  '  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);',
  '  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);',
  '  [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr hWnd, bool fAltTab);',
  '  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();',
  "}",
  "'@",
  "Add-Type -TypeDefinition $sig",
  "$target = [IntPtr]::Zero",
  "if ($env:ANY_FG_HWND) { $target = [IntPtr]::new([long]$env:ANY_FG_HWND) }",
  "elseif ($env:ANY_FG_PROCESS) {",
  "  $p = Get-Process -Name $env:ANY_FG_PROCESS -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1",
  "  if ($p) { $target = $p.MainWindowHandle }",
  "}",
  "if ($target -eq [IntPtr]::Zero) { exit 2 }",
  "$fg = [AnyWinFg]::GetForegroundWindow()",
  "$curTid = [AnyWinFg]::GetCurrentThreadId()",
  "[uint32]$fgPid = 0; [uint32]$targetPid = 0",
  "$fgTid = if ($fg -ne [IntPtr]::Zero) { [AnyWinFg]::GetWindowThreadProcessId($fg, [ref]$fgPid) } else { [uint32]0 }",
  "$targetTid = [AnyWinFg]::GetWindowThreadProcessId($target, [ref]$targetPid)",
  "$attachedFg = $false; $attachedTarget = $false",
  "try {",
  "  if ($fgTid -ne 0 -and $fgTid -ne $curTid) { $attachedFg = [AnyWinFg]::AttachThreadInput($curTid, $fgTid, $true) }",
  "  if ($targetTid -ne 0 -and $targetTid -ne $curTid) { $attachedTarget = [AnyWinFg]::AttachThreadInput($curTid, $targetTid, $true) }",
  "  if ([AnyWinFg]::IsIconic($target)) { [void][AnyWinFg]::ShowWindow($target, 9) }",
  "  [void][AnyWinFg]::BringWindowToTop($target)",
  "  [void][AnyWinFg]::SetForegroundWindow($target)",
  "  [AnyWinFg]::SwitchToThisWindow($target, $true)",
  "} finally {",
  "  if ($attachedFg) { [void][AnyWinFg]::AttachThreadInput($curTid, $fgTid, $false) }",
  "  if ($attachedTarget) { [void][AnyWinFg]::AttachThreadInput($curTid, $targetTid, $false) }",
  "}"
].join("\n");

/**
 * Parse a Win32 window target id into a decimal HWND.
 * Supports agent-desktop's `w-<digits>` window ids (e.g. `w-7148610` -> `7148610`),
 * decimal ids, and `0x` hex ids. Returns undefined for anything else so arbitrary
 * target strings never reach the PowerShell helper.
 */
export function parseWinHwnd(id: string | undefined): string | undefined {
  const trimmed = (id ?? "").trim();
  const agentDesktop = /^w-(\d+)$/i.exec(trimmed);
  if (agentDesktop !== null) return BigInt(agentDesktop[1] as string).toString(10);
  if (/^0x[0-9a-fA-F]+$/.test(trimmed)) return BigInt(trimmed).toString(10);
  if (/^\d+$/.test(trimmed)) return BigInt(trimmed).toString(10);
  return undefined;
}

function normalizeWindowsProcessName(id: string): string | undefined {
  const trimmed = id.trim().replace(/\.exe$/i, "");
  if (!/^[A-Za-z0-9 _.-]+$/.test(trimmed)) return undefined;
  return trimmed;
}

export interface WinForegroundAcquirerOptions {
  exec: ExecCommandFn;
  baseEnv: NodeJS.ProcessEnv;
  timeoutMs: number;
  winForegroundHelper?: WinForegroundHelper;
  winForegroundSettleMs?: number;
}

/** Shared Win32 foreground acquisition used by every desktop backend that supports `foreground: true`. */
export class WinForegroundAcquirer {
  private readonly exec: ExecCommandFn;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;
  private readonly helper?: WinForegroundHelper;
  private readonly settleMs: number;

  constructor(options: WinForegroundAcquirerOptions) {
    this.exec = options.exec;
    this.baseEnv = options.baseEnv;
    this.timeoutMs = options.timeoutMs;
    this.helper = options.winForegroundHelper;
    this.settleMs = options.winForegroundSettleMs ?? DEFAULT_WIN_FOREGROUND_SETTLE_MS;
  }

  private async invokeDefault(target: DesktopTarget): Promise<void> {
    let env: NodeJS.ProcessEnv;
    if (target.kind === "window") {
      const hwnd = parseWinHwnd(target.id);
      if (hwnd === undefined) return;
      env = { ANY_FG_HWND: hwnd };
    } else {
      const processName = normalizeWindowsProcessName(target.id);
      if (processName === undefined) return;
      env = { ANY_FG_PROCESS: processName };
    }
    await safeExec(this.exec, "powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WIN_FOREGROUND_SCRIPT], {
      timeoutMs: Math.min(this.timeoutMs, 5_000),
      env: { ...this.baseEnv, ...env }
    });
  }

  async invoke(target: DesktopTarget): Promise<void> {
    try {
      if (this.helper !== undefined) await this.helper(target);
      else await this.invokeDefault(target);
    } catch {
      // Best effort: the caller retries the upstream action once and surfaces window_not_focused if it still fails.
    }
  }

  async settle(): Promise<void> {
    if (this.settleMs > 0) await sleep(this.settleMs);
  }

  async acquire(target: DesktopTarget): Promise<void> {
    await this.invoke(target);
    await this.settle();
  }
}

/** Thin wrapper over official upstream desktop CLI `--json` interfaces. */
export class ExternalDesktopCliBackend implements DesktopBackend {
  readonly kind: ExternalDesktopCliKind;
  readonly platform: DesktopPlatform;
  private readonly exec: ExecCommandFn;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;
  private readonly readScreenshotFile: ScreenshotFileReader;
  private readonly winForeground: WinForegroundAcquirer;
  private readonly indexByTarget = new Map<string, Map<string, number>>();
  private readonly windowAppMap = new Map<string, string>();
  private readonly now: () => number;
  private readonly permissionCache: PermissionCache;

  constructor(options: ExternalDesktopCliBackendOptions) {
    this.kind = options.kind;
    this.platform = normalizeDesktopPlatform(options.platform ?? process.platform);
    this.exec = options.exec ?? defaultExecCommand;
    this.baseEnv = options.env ?? {};
    this.timeoutMs = options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    this.readScreenshotFile = options.readFile ?? defaultScreenshotFileReader;
    this.winForeground = new WinForegroundAcquirer({
      exec: this.exec,
      baseEnv: this.baseEnv,
      timeoutMs: this.timeoutMs,
      ...(options.winForegroundHelper !== undefined ? { winForegroundHelper: options.winForegroundHelper } : {}),
      ...(options.winForegroundSettleMs !== undefined ? { winForegroundSettleMs: options.winForegroundSettleMs } : {})
    });
    this.now = options.now ?? (() => Date.now());
    this.permissionCache = new PermissionCache(options.permissionCacheTtlMs ?? DEFAULT_PERMISSION_CACHE_TTL_MS, this.now);
  }

  capabilities(): DriverCapabilities {
    return {
      snapshot: true, act: true, wait: true, screenshot: true, targets: true, actions: [...EXTERNAL_CLI_ACTIONS],
      notes: `Thin wrapper over official upstream CLI (${this.kind}) via --json.`
    };
  }

  private invoke(args: string[], env?: NodeJS.ProcessEnv, timeoutMs?: number): Promise<ExecCommandResult> {
    const options: ExecCommandOptions = {
      timeoutMs: timeoutMs ?? this.timeoutMs,
      ...(env !== undefined ? { env: { ...this.baseEnv, ...env } } : {})
    };
    if (this.kind === "orca-computer") return safeExec(this.exec, "orca", ["computer", ...args, "--json"], options);
    if (this.kind === "open-computer-use") return safeExec(this.exec, "ocu", [...args, "--json"], options);
    return safeExec(this.exec, "agent-desktop", [...args, "--json"], options);
  }

  private async probePermissions(): Promise<DesktopPermissions> {
    const result = await this.invoke(["capabilities"]);
    if (result.exitCode !== 0) {
      const text = `${result.stderr}\n${result.stdout}`.toLowerCase();
      const denied = result.exitCode === 127 || /permission|not authori[sz]ed|denied|assistive/.test(text);
      return { accessibility: !denied, screenRecording: !denied };
    }
    const payload = parseJsonLoose(result.stdout);
    return { accessibility: true, screenRecording: true, ...(payload === undefined ? {} : extractPermissions(payload)) };
  }

  async permissions(): Promise<DesktopPermissions> {
    const cached = this.permissionCache.get();
    if (cached !== null) return cached;
    const fresh = await this.probePermissions();
    if (fresh.accessibility || fresh.screenRecording) this.permissionCache.set(fresh);
    return fresh;
  }

  private async ensurePermission(required: "accessibility" | "screenRecording"): Promise<void> {
    const cached = this.permissionCache.get();
    if (cached !== null) {
      if (cached[required]) return;
      throw permissionDeniedError(this.platform, [required]);
    }
    const fresh = await this.probePermissions();
    if (!fresh[required]) throw permissionDeniedError(this.platform, [required]);
    this.permissionCache.set(fresh);
  }

  async targets(): Promise<DriverTargetInfo[]> {
    try {
      return await this.targetsImpl();
    } catch (error) {
      backendErrorCleanup(this.permissionCache, this.windowAppMap, error);
      throw error;
    }
  }

  private async targetsImpl(): Promise<DriverTargetInfo[]> {
    await this.ensurePermission("accessibility");
    const appsResult = await this.invoke(["list-apps"]);
    if (appsResult.exitCode !== 0) throw errorFromText(appsResult.stderr || appsResult.stdout, this.platform, `${this.kind} list-apps`);
    const out: DriverTargetInfo[] = [];
    const seen = new Set<string>();
    const push = (info: DriverTargetInfo): void => { if (!seen.has(info.target)) { seen.add(info.target); out.push(info); } };
    for (const rawApp of extractList(parseJsonLoose(appsResult.stdout), ["apps", "targets", "items"])) {
      if (!isRec(rawApp)) continue;
      const name = firstStr(rawApp.name, rawApp.appName, rawApp.title, rawApp.id);
      if (name === undefined) continue;
      const pid = firstNum(rawApp.pid, rawApp.processId, rawApp.unixId);
      const active = rawApp.active === true || rawApp.frontmost === true || rawApp.isActive === true;
      const appTarget = makeTarget("app", name);
      if (appTarget !== undefined) {
        push({ target: appTarget, surface: "desktop", title: name, ...(pid !== undefined ? { pid: Math.trunc(pid) } : {}), active, meta: { kind: "app", backend: this.kind } });
      }
      let windows = [rawApp.windows, rawApp.windowList].find(Array.isArray) as unknown[] | undefined;
      if (windows === undefined || windows.length === 0) {
        const winResult = await this.invoke(["list-windows", "--app", name]);
        if (winResult.exitCode === 0) {
          windows = extractList(parseJsonLoose(winResult.stdout), ["windows", "targets", "items"]);
        } else {
          const error = errorFromText(winResult.stderr || winResult.stdout, this.platform, `${this.kind} list-windows ${name}`);
          if (error.code === "permission_denied") throw error;
        }
      }
      for (const rawWindow of windows ?? []) {
        if (!isRec(rawWindow)) continue;
        const windowId = firstId(rawWindow.id, rawWindow.windowId, rawWindow.window_id, rawWindow.windowIndex, rawWindow.index);
        const windowTarget = makeTarget("window", windowId);
        if (windowTarget === undefined || windowId === undefined) continue;
        this.windowAppMap.set(windowId, name);
        push({
          target: windowTarget, surface: "desktop", title: firstStr(rawWindow.title, rawWindow.name) ?? name,
          ...(pid !== undefined ? { pid: Math.trunc(pid) } : {}),
          active: rawWindow.active === true || rawWindow.frontmost === true,
          meta: { kind: "window", app: name, backend: this.kind }
        });
      }
    }
    return out;
  }

  private async resolveTargetArgs(target: DesktopTarget): Promise<string[]> {
    if (this.kind === "orca-computer" && target.kind === "window") {
      let app = this.windowAppMap.get(target.id);
      if (app === undefined) {
        await this.targets();
        app = this.windowAppMap.get(target.id);
      }
      if (app === undefined) {
        throw new AnyError("not_found", `${this.kind} could not resolve the app for desktop:window/${target.id}`, {
          retryable: false,
          sideEffectDelivered: "no",
          hint: "Run targets (list-apps / list-windows) to confirm the window still exists."
        });
      }
      return ["--app", app, "--window-id", target.id];
    }
    return targetArgs(target);
  }

  private launchAppArgs(appName: string, restore: string[]): string[] {
    return this.kind === "orca-computer"
      ? ["launch-app", appName]
      : ["launch-app", "--app", appName, ...restore];
  }

  private sessionArgs(sessionId?: string): string[] {
    if (this.kind !== "orca-computer") return [];
    const id = sessionId?.trim();
    return id !== undefined && id !== "" ? ["--session", id] : [];
  }

  private resolveRootElementIndex(target: DesktopTarget, opts: DesktopSnapshotOptions): number | undefined {
    if (opts.rootElementIndex !== undefined) return opts.rootElementIndex;
    const rootRef = opts.rootRef?.trim();
    if (rootRef === undefined || rootRef === "") return undefined;
    const key = `${target.kind}/${target.id}`;
    const mapped = this.indexByTarget.get(key)?.get(rootRef);
    if (mapped !== undefined) return mapped;
    const cliMatch = /^cli-index-(\d+)$/.exec(rootRef);
    if (cliMatch !== null) return Number(cliMatch[1]);
    throw new AnyError("stale_ref", `Snapshot root ${rootRef} is not present in the latest snapshot for ${key}.`, {
      retryable: true,
      sideEffectDelivered: "no",
      hint: "Take a fresh snapshot and pass one of its returned @eN refs as rootRef."
    });
  }

  private invokeWinForegroundHelper(target: DesktopTarget): Promise<void> {
    return this.winForeground.invoke(target);
  }

  private settleAfterWinForeground(): Promise<void> {
    return this.winForeground.settle();
  }

  async snapshot(target: DesktopTarget, opts: DesktopSnapshotOptions = {}): Promise<A11yNode[]> {
    try {
      return await this.snapshotImpl(target, opts);
    } catch (error) {
      backendErrorCleanup(this.permissionCache, this.windowAppMap, error, target);
      throw error;
    }
  }

  private async snapshotImpl(target: DesktopTarget, opts: DesktopSnapshotOptions = {}): Promise<A11yNode[]> {
    await this.ensurePermission("accessibility");
    const cli = await this.resolveTargetArgs(target);
    const args = ["get-app-state", ...cli];
    if (this.kind === "orca-computer") {
      const rootElementIndex = this.resolveRootElementIndex(target, opts);
      if (rootElementIndex !== undefined) args.push("--element-index", String(rootElementIndex));
      if (opts.query !== undefined) args.push("--query", opts.query);
      if (opts.maxNodes !== undefined) args.push("--max-elements", String(opts.maxNodes));
      args.push(...this.sessionArgs(sessionIdOf(opts)));
      args.push("--no-screenshot");
    }
    const result = await this.invoke(args);
    if (result.exitCode !== 0) throw errorFromText(result.stderr || result.stdout, this.platform, `${this.kind} get-app-state ${target.id}`);
    const payload = parseJsonLoose(result.stdout);
    if (payload === undefined) throw new AnyError("internal_error", `${this.kind} get-app-state ${target.id} returned no JSON`);
    const indexMap = new Map<string, number>();
    const nodes = normalizeA11yNodes(payload, (key, index) => indexMap.set(key, index));
    assertNoDesktopChallengeNodes(target, nodes);
    this.indexByTarget.set(`${target.kind}/${target.id}`, indexMap);
    return nodes;
  }

  private elementIndexFor(target: DesktopTarget, context?: DesktopActContext): number | undefined {
    if (context?.index !== undefined) return context.index;
    const key = context?.key ?? context?.node?.key;
    if (key === undefined) return undefined;
    const mapped = this.indexByTarget.get(`${target.kind}/${target.id}`)?.get(key);
    if (mapped !== undefined) return mapped;
    const match = /^cli-index-(\d+)$/.exec(key);
    return match !== null ? Number(match[1]) : undefined;
  }

  async act(target: DesktopTarget, req: ActRequest, context?: DesktopActContext): Promise<ActResult> {
    const started = this.now();
    try {
      const result = await this.actImpl(target, req, context);
      const elapsedMs = Math.max(0, this.now() - started);
      return {
        ...result,
        timingsMs: { total: elapsedMs, upstream: result.timingsMs?.upstream ?? elapsedMs }
      };
    } catch (error) {
      backendErrorCleanup(this.permissionCache, this.windowAppMap, error, target);
      throw error;
    }
  }

  private async actImpl(target: DesktopTarget, req: ActRequest, context?: DesktopActContext): Promise<ActResult> {
    const kind = req.kind;
    const sessionId = sessionIdOf(req);
    const index = this.elementIndexFor(target, context);
    const hasRef = index !== undefined;;
    const coords = parseActCoordinates(req);
    const hasCoords = coords !== undefined;
    const noScreenshot = this.kind === "orca-computer" ? ["--no-screenshot"] : [];
    const session = this.sessionArgs(sessionId);
    const element = hasRef ? ["--element-index", String(index)] : [];
    const coordArgs = !hasRef && hasCoords && (kind === "click" || kind === "right-click" || kind === "scroll")
      ? ["--x", String((coords as { x: number; y: number }).x), "--y", String((coords as { x: number; y: number }).y)]
      : [];
    const point = hasRef ? element : coordArgs;
    let keyName = "";
    let direction = "down";
    let pages = 1;
    let openAppName = "";

    switch (kind) {
      case "click":
      case "right-click":
        if (!hasRef && !hasCoords) {
          throw new AnyError("invalid_argument", `"${kind}" requires "ref" (e.g. @e1 from snapshot) or window coordinates "x"/"y"`);
        }
        break;
      case "type":
        if (req.text === undefined || req.text.length === 0) {
          throw new AnyError("invalid_argument", '"type" requires non-empty "text" (use "fill" to clear a field)');
        }
        break;
      case "fill":
        if (req.text === undefined) throw new AnyError("invalid_argument", '"fill" requires "text"');
        if (!hasRef) throw new AnyError("invalid_argument", '"fill" requires "ref" (e.g. @e1 from snapshot)');
        break;
      case "press":
      case "key":
        keyName = (req.key ?? req.text ?? "").trim();
        if (keyName === "") throw new AnyError("invalid_argument", `${kind} requires "key" (e.g. Enter, Tab, Escape)`);
        break;
      case "scroll": {
        direction = req.direction ?? "down";
        if (!["up", "down", "left", "right"].includes(direction)) {
          throw new AnyError("invalid_argument", `Invalid scroll direction "${String(direction)}"`);
        }
        const amount = req.amount ?? 300;
        if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) {
          throw new AnyError("invalid_argument", `Scroll amount must be a positive number, got ${String(amount)}`);
        }
        pages = Math.max(1, Math.ceil(amount / 300));
        break;
      }
      case "focus":
        break;
      case "open": {
        const appName = firstStr(req.text, target.kind === "app" ? target.id : undefined);
        if (appName === undefined) {
          throw new AnyError("invalid_argument", 'open on desktop requires a desktop:app/<name> target or "text"');
        }
        if (req.url !== undefined && req.url.trim() !== "") {
          throw new AnyError("invalid_argument", 'open on desktop launches an app; "url" is not supported');
        }
        openAppName = appName;
        break;
      }
      default:
        throw new AnyError("invalid_argument", `Unsupported desktop action kind "${String(kind)}"`, {
          hint: `Supported actions: ${EXTERNAL_CLI_ACTIONS.join(", ")}`
        });
    }

    const tier = classifyActFocusTier(kind, hasRef, hasCoords && !hasRef);
    if (tier === "foreground" && req.foreground !== true) throw backgroundUnavailableError();

    await this.ensurePermission("accessibility");
    const cli = await this.resolveTargetArgs(target);
    const tail = [...session, ...noScreenshot];
    const buildArgs = (foregroundPath: boolean): string[] => {
      const restore = foregroundPath ? ["--restore-window"] : [];
      switch (kind) {
        case "click":
          return ["click", ...cli, ...point, ...tail, ...restore];
        case "right-click":
          return this.kind === "orca-computer"
            ? ["click", ...cli, ...point, "--mouse-button", "right", ...tail, ...restore]
            : ["right-click", ...cli, ...point, ...tail, ...restore];
        case "type":
          return ["type-text", ...cli, ...element, "--text", req.text as string, ...tail, ...restore];
        case "fill":
          return ["set-value", ...cli, ...element, "--value", req.text as string, ...tail, ...restore];
        case "press":
        case "key":
          return ["press-key", ...cli, "--key", mapKey(keyName), ...tail, ...restore];
        case "scroll":
          return ["scroll", ...cli, ...point, "--direction", direction, "--pages", String(pages), ...tail, ...restore];
        case "focus":
          if (hasRef) return ["click", ...cli, ...element, ...tail, ...restore];
          if (target.kind === "app") return this.launchAppArgs(target.id, restore);
          return ["get-app-state", ...cli, ...session, ...restore];
        case "open":
          return this.launchAppArgs(openAppName, restore);
        default:
          throw new AnyError("invalid_argument", `Unsupported desktop action kind "${String(kind)}"`);
      }
    };
    const contextLabel = `${this.kind} ${kind} ${target.id}`;
    const invokeOnce = async (foregroundPath: boolean): Promise<ActResult> => {
      const result = await this.invoke(buildArgs(foregroundPath));
      const indexMap = new Map<string, number>();
      const parsed = parseActionResult(result, req, this.platform, contextLabel, (key, index) => indexMap.set(key, index));
      if (parsed.postSnapshotNodes !== undefined && parsed.postSnapshotNodes.length > 0) {
        this.indexByTarget.set(`${target.kind}/${target.id}`, indexMap);
      }
      return parsed;
    };
    const useWinFocus = this.platform === "win32" && req.foreground === true;
    const runForeground = async (): Promise<{ result: ActResult; helperUsed: boolean }> => {
      try {
        return { result: await invokeOnce(true), helperUsed: false };
      } catch (error) {
        if (!useWinFocus || !isWindowNotFocusedNoSideEffect(error)) throw error;
        await this.invokeWinForegroundHelper(target);
        await this.settleAfterWinForeground();
        return { result: await invokeOnce(true), helperUsed: true };
      }
    };
    const runPressFallback = async (initialError: unknown): Promise<ActResult> => {
      if (useWinFocus && isWindowNotFocusedNoSideEffect(initialError)) {
        await this.invokeWinForegroundHelper(target);
        await this.settleAfterWinForeground();
        return invokeOnce(true);
      }
      const { result } = await runForeground();
      return result;
    };
    const isPress = kind === "press" || kind === "key";

    if (tier === "foreground") {
      if (kind === "focus" && useWinFocus) {
        let helperUsed = false;
        let result: ActResult;
        try {
          result = await invokeOnce(true);
        } catch (error) {
          if (!isWindowNotFocusedNoSideEffect(error)) throw error;
          await this.invokeWinForegroundHelper(target);
          await this.settleAfterWinForeground();
          helperUsed = true;
          result = await invokeOnce(true);
        }
        if (!helperUsed && !hasRef) {
          // launch-app / get-app-state --restore-window may return ok without
          // actually raising the window under the Windows foreground lock.
          await this.invokeWinForegroundHelper(target);
          await this.settleAfterWinForeground();
        }
        return withActDelivery(result, "foreground");
      }
      if (isPress && req.foreground === true) {
        try {
          const first = await invokeOnce(false);
          return withActDelivery(first, "foreground");
        } catch (error) {
          if (!isBackgroundUnavailableNoSideEffect(error) && !isWindowNotFocusedNoSideEffect(error)) throw error;
          const result = await runPressFallback(error);
          return withActDelivery(result, "foreground");
        }
      }
      const { result } = await runForeground();
      return withActDelivery(result, "foreground");
    }
    if (tier === "background") {
      const result = await invokeOnce(false);
      return withActDelivery(result, "background");
    }
    if (isPress && req.foreground === true) {
      try {
        const first = await invokeOnce(false);
        return withActDelivery(first, "background");
      } catch (error) {
        if (!isBackgroundUnavailableNoSideEffect(error) && !isWindowNotFocusedNoSideEffect(error)) throw error;
        const result = await runPressFallback(error);
        return withActDelivery(result, "foreground");
      }
    }
    try {
      const result = await invokeOnce(false);
      return withActDelivery(result, "background");
    } catch (error) {
      if (req.foreground === true && (isBackgroundUnavailableNoSideEffect(error) || isWindowNotFocusedNoSideEffect(error))) {
        const { result } = await runForeground();
        return withActDelivery(result, "foreground");
      }
      throw error;
    }
  }

  async screenshot(target: DesktopTarget, req: ScreenshotRequest = {}): Promise<ScreenshotResult> {
    try {
      return await this.screenshotImpl(target, req);
    } catch (error) {
      backendErrorCleanup(this.permissionCache, this.windowAppMap, error, target);
      throw error;
    }
  }

  private async screenshotImpl(target: DesktopTarget, req: ScreenshotRequest = {}): Promise<ScreenshotResult> {
    await this.ensurePermission("screenRecording");
    const format = req.format ?? "png";
    const cli = await this.resolveTargetArgs(target);
    const session = this.sessionArgs(sessionIdOf(req));
    const args = this.kind === "orca-computer"
      ? ["get-app-state", ...cli, ...session, "--screenshot-format", format]
      : ["screenshot", ...cli, "--format", format];
    const result = await this.invoke(args);
    if (result.exitCode !== 0) throw errorFromText(result.stderr || result.stdout, this.platform, `${this.kind} screenshot ${target.id}`);
    return normalizeScreenshotPayload(
      parseJsonLoose(result.stdout),
      format,
      `${this.kind} screenshot ${target.id}`,
      this.readScreenshotFile
    );
  }

  close(): void {
    this.permissionCache.clear();
    this.indexByTarget.clear();
    this.windowAppMap.clear();
  }
}

// ---------------------------------------------------------------------------
// Real Vercel `agent-desktop` CLI adapter (v1.4.1)
// ---------------------------------------------------------------------------
//
// `agent-desktop` prints a single JSON envelope `{ ok, version, command, data,
// error }` directly to stdout — there is NO `--json` flag and no
// `--no-screenshot`. Refs are qualified per snapshot (`@s8f3k2p9:e8`) and a
// bare `@e8` is rejected upstream with INVALID_ARGS. Ref actions are headless
// by default; only an explicit foreground action adds the global `--headed`
// flag.

export interface AgentDesktopCliBackendOptions {
  exec?: ExecCommandFn;
  platform?: NodeJS.Platform | string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  command?: string;
  prefixArgs?: string[];
  /** Injectable reader for upstream screenshot paths (default node:fs/promises readFile). */
  readFile?: ScreenshotFileReader;
  /** Injectable Windows foreground helper; only invoked when platform is win32 and foreground === true. */
  winForegroundHelper?: WinForegroundHelper;
  /** Settle delay after the Windows foreground helper before retrying (default 120ms). */
  winForegroundSettleMs?: number;
  /** Injectable persistent stdio MCP caller for agent-desktop `mcp` (optional; tests). */
  mcpCaller?: AgentDesktopMcpCaller;
  /** Use the persistent `agent-desktop mcp` stdio channel with CLI fallback (default: auto). */
  enableMcp?: boolean;
  /** TTL for successful permission probes in ms (default 60000; 0 disables caching). */
  permissionCacheTtlMs?: number;
  /** Injectable clock used by the permission cache. */
  now?: () => number;
}

interface AgentDesktopInvokeOptions {
  input?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

function mapAgentDesktopDelivery(value: unknown): SideEffectDelivered | undefined {
  const delivery = typeof value === "string" ? value.toLowerCase() : "";
  if (delivery === "not_delivered" || delivery === "no") return "no";
  if (
    delivery === "delivered_verified" ||
    delivery === "delivered" ||
    delivery === "verified" ||
    delivery === "yes"
  ) {
    return "yes";
  }
  if (
    delivery === "delivered_unverified" ||
    delivery === "delivery_uncertain" ||
    delivery === "uncertain" ||
    delivery === "unknown" ||
    delivery === "maybe"
  ) {
    return "maybe";
  }
  return undefined;
}

function mapAgentDesktopErrorPayload(
  payload: Record<string, unknown>,
  platform: DesktopPlatform,
  context: string
): AnyError {
  const rawCode = (firstStr(payload.code) ?? "").toUpperCase();
  const message = firstStr(payload.message, payload.detail) ?? `${context} failed`;
  const suggestion = firstStr(payload.suggestion, payload.hint);
  if (rawCode === "WINDOW_NOT_FOCUSED" || rawCode === "NOT_FOCUSED" || isWindowNotFocusedText(rawCode, message, suggestion)) {
    return windowNotFocusedError(message);
  }
  const disposition = isRec(payload.disposition) ? payload.disposition : undefined;
  const sideEffect = mapAgentDesktopDelivery(disposition?.delivery ?? payload.delivery);
  const retryRaw = firstStr(disposition?.retry, payload.retry)?.toLowerCase();
  const recovery = isRec(payload.recovery) ? payload.recovery : undefined;
  const retryable =
    typeof recovery?.retryable === "boolean"
      ? recovery.retryable
      : retryRaw === "safe"
        ? true
        : retryRaw === "unsafe" || retryRaw === "unknown"
          ? false
          : undefined;

  const baseOptions = (defaults: AnyErrorOptions): AnyErrorOptions => ({
    ...defaults,
    ...(retryable !== undefined ? { retryable } : {}),
    ...(sideEffect !== undefined ? { sideEffectDelivered: sideEffect } : {})
  });

  switch (rawCode) {
    case "STALE_REF":
    case "SNAPSHOT_NOT_FOUND":
      return new AnyError(
        "stale_ref",
        message,
        baseOptions({
          retryable: true,
          sideEffectDelivered: "no",
          hint: suggestion ?? "Take a fresh snapshot and use its qualified refs (e.g. @s8f3k2p9:e8)."
        })
      );
    case "AMBIGUOUS_TARGET":
      // any-use's 16-code taxonomy has no separate ambiguous_target code; an
      // ambiguous selector is a caller argument problem that needs a more
      // specific target (window-id) or a fresh snapshot.
      return new AnyError(
        "invalid_argument",
        message,
        baseOptions({
          retryable: false,
          sideEffectDelivered: "no",
          hint:
            suggestion ??
            "Multiple targets matched; pass an explicit desktop:window/<id> target or take a fresh snapshot."
        })
      );
    case "PERM_DENIED":
      return permissionDeniedError(platform, [
        /screen/i.test(message) ? "screenRecording" : "accessibility"
      ]);
    case "POLICY_DENIED": {
      const policyText = `${message} ${suggestion ?? ""}`.toLowerCase();
      if (/headed|foreground|physical|focus/.test(policyText)) {
        return new AnyError(
          "background_unavailable",
          message,
          baseOptions({
            retryable: true,
            sideEffectDelivered: "no",
            hint: suggestion ?? FOREGROUND_APPROVAL_HINT
          })
        );
      }
      return new AnyError(
        "permission_denied",
        message,
        baseOptions({
          retryable: false,
          sideEffectDelivered: "no",
          hint: suggestion ?? NATIVE_PERMISSION_HINTS[platform]
        })
      );
    }
    case "TEXT_DROPPED":
      return new AnyError("internal_error", message, {
        ...baseOptions({
          retryable: false,
          sideEffectDelivered: "maybe"
        }),
        sideEffectDelivered: "maybe",
        hint:
          suggestion ??
          "Some text may have been typed; read the field back before retyping only the missing part."
      });
    case "APP_NOT_FOUND":
    case "WINDOW_NOT_FOUND":
    case "ELEMENT_NOT_FOUND":
      return new AnyError(
        "not_found",
        message,
        baseOptions({
          retryable: false,
          sideEffectDelivered: "no",
          hint: suggestion ?? "Re-list targets (list-windows / list-apps) and confirm the target is running."
        })
      );
    case "TIMEOUT":
      return new AnyError(
        "wait_timeout",
        message,
        baseOptions({
          retryable: true,
          sideEffectDelivered: "no",
          hint: suggestion ?? "Take a fresh snapshot to inspect the current state, or increase the timeout."
        })
      );
    case "INVALID_ARGS":
      return new AnyError(
        "invalid_argument",
        message,
        baseOptions({
          retryable: false,
          sideEffectDelivered: "no",
          ...(suggestion !== undefined ? { hint: suggestion } : {})
        })
      );
    case "ACTION_NOT_SUPPORTED":
    case "PLATFORM_NOT_SUPPORTED":
      return new AnyError(
        "unsupported_capability",
        message,
        baseOptions({
          retryable: false,
          sideEffectDelivered: "no",
          ...(suggestion !== undefined ? { hint: suggestion } : {})
        })
      );
    case "APP_UNRESPONSIVE":
      return new AnyError(
        "target_offline",
        message,
        baseOptions({
          retryable: true,
          sideEffectDelivered: "no",
          hint: suggestion ?? "Wait for the app to recover or restart it before retrying automation."
        })
      );
    case "ACTION_FAILED":
    case "TREE_TOO_LARGE":
    case "INTERNAL":
    default:
      return new AnyError(
        "internal_error",
        message,
        baseOptions({
          retryable: false,
          sideEffectDelivered: sideEffect ?? "maybe",
          ...(suggestion !== undefined ? { hint: suggestion } : {})
        })
      );
  }
}

function parseAgentDesktopEnvelope(
  result: ExecCommandResult,
  platform: DesktopPlatform,
  context: string,
  fallbackCode: AnyErrorCode = "internal_error"
): { data: unknown; envelope: Record<string, unknown> } {
  const parsedStdout = parseJsonLoose(result.stdout);
  const parsed = isRec(parsedStdout)
    ? parsedStdout
    : result.stdout.trim() === ""
      ? parseJsonLoose(result.stderr)
      : undefined;
  const envelope = isRec(parsed) ? parsed : undefined;
  if (envelope !== undefined && (envelope.ok === false || envelope.error !== undefined)) {
    if (isRec(envelope.error)) {
      throw mapAgentDesktopErrorPayload(envelope.error, platform, context);
    }
    throw errorFromText(firstStr(envelope.error, envelope.message) ?? "", platform, context);
  }
  if (result.exitCode !== 0) {
    const combined = [result.stderr, result.stdout].filter((part) => part.trim() !== "").join("\n");
    throw errorFromText(
      combined,
      platform,
      `${context} (exit ${result.exitCode})`,
      result.exitCode === 127 ? "unsupported_capability" : fallbackCode
    );
  }
  if (envelope === undefined) {
    throw new AnyError("internal_error", `${context}: agent-desktop returned no JSON envelope`, {
      sideEffectDelivered: "maybe"
    });
  }
  return { data: envelope.data, envelope };
}

function permissionFlag(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const state = value.trim().toLowerCase();
    if (["granted", "allowed", "authorized", "ok", "true", "not_required", "not-required"].includes(state)) {
      return true;
    }
    if (["denied", "missing", "not_granted", "restricted", "false", "unknown", "pending"].includes(state)) {
      return false;
    }
    return undefined;
  }
  if (isRec(value)) {
    if (typeof value.granted === "boolean") return value.granted;
    return permissionFlag(value.state ?? value.status);
  }
  return undefined;
}

function parseAgentDesktopPermissions(payload: unknown): Partial<DesktopPermissions> {
  const out: Partial<DesktopPermissions> = {};
  const data = isRec(payload) && isRec(payload.data) ? payload.data : payload;
  if (!isRec(data)) return out;
  const rawPermissions = isRec(data.permissions)
    ? data.permissions
    : isRec(data.permission_report)
      ? data.permission_report
      : undefined;
  if (rawPermissions === undefined) return out;
  const accessibility = permissionFlag(
    rawPermissions.accessibility ?? rawPermissions.ax ?? rawPermissions.uia
  );
  const screenRecording = permissionFlag(
    rawPermissions.screen_recording ??
      rawPermissions.screenRecording ??
      rawPermissions.screen_capture ??
      rawPermissions.screenCapture
  );
  if (accessibility !== undefined) out.accessibility = accessibility;
  if (screenRecording !== undefined) out.screenRecording = screenRecording;
  return out;
}

function normalizeAgentDesktopCombo(raw: string): string {
  const parts = raw
    .trim()
    .toLowerCase()
    .split("+")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const mapped = parts.map((part, index) => {
    const isFinal = index === parts.length - 1;
    if (isFinal) {
      if (part === "enter" || part === "return") return "return";
      if (part === "esc" || part === "escape") return "escape";
      if (part === "space" || part === "spacebar") return "space";
      if (part === "control") return "ctrl";
    }
    if (part === "control" || part === "ctl") return "ctrl";
    if (part === "command" || part === "super" || part === "meta" || part === "win") return "cmd";
    if (part === "option" || part === "opt") return "alt";
    return part;
  });
  return mapped.join("+");
}

function agentDesktopRefFor(
  req: ActRequest,
  context: DesktopActContext | undefined,
  kind: string
): string {
  const key = context?.key ?? context?.node?.key;
  const candidate = key ?? req.ref;
  if (candidate === undefined || candidate.trim() === "") {
    throw new AnyError(
      "invalid_argument",
      `"${kind}" requires "ref" (e.g. @s8f3k2p9:e8 from snapshot)`
    );
  }
  const trimmed = candidate.trim();
  if (/^@e\d+$/.test(trimmed)) {
    throw new AnyError(
      "invalid_argument",
      `agent-desktop rejects bare ref "${trimmed}"; it requires a qualified ref from snapshot.`,
      {
        hint: "Take a fresh snapshot and pass the exact qualified ref_id it returns, e.g. @s8f3k2p9:e8."
      }
    );
  }
  if (!/^@[^:\s]+:e\d+$/i.test(trimmed)) {
    throw new AnyError(
      "invalid_argument",
      `Invalid agent-desktop ref "${trimmed}".`,
      { hint: "Qualified refs look like @s8f3k2p9:e8 and come from agent-desktop snapshot." }
    );
  }
  return trimmed;
}

function agentDesktopNodes(value: unknown): A11yNode[] {
  if (Array.isArray(value)) return value.flatMap((item) => agentDesktopNodes(item));
  if (!isRec(value)) return [];
  let role = firstStr(value.role, value.type, value.controlType, value.axRole) ?? "element";
  if (role.startsWith("AX") && role.length > 2) role = role.slice(2);
  const refId = firstStr(value.ref_id, value.refId, value.ref);
  const states = Array.isArray(value.states)
    ? value.states.filter((item): item is string => typeof item === "string").map((item) => item.toLowerCase())
    : [];
  const node: A11yNode = { role };
  const name = firstStr(value.name, value.description, value.label, value.title);
  if (name !== undefined) node.name = name;
  const rawValue = value.value;
  if (typeof rawValue === "string" || typeof rawValue === "number" || typeof rawValue === "boolean") {
    node.value = rawValue;
  }
  if (value.disabled === true || value.enabled === false || states.includes("disabled")) {
    node.disabled = true;
  }
  if (value.focused === true || value.hasFocus === true || states.includes("focused")) {
    node.focused = true;
  }
  node.interactive = refId !== undefined;
  const bounds = [value.bounds, value.rect, value.frame].find(isRec) as
    | Record<string, unknown>
    | undefined;
  if (bounds !== undefined) {
    const x = firstNum(bounds.x, bounds.left);
    const y = firstNum(bounds.y, bounds.top);
    const width = firstNum(bounds.width, bounds.w);
    const height = firstNum(bounds.height, bounds.h);
    if (x !== undefined && y !== undefined && width !== undefined && height !== undefined) {
      node.rect = { x, y, width, height };
    }
  }
  if (refId !== undefined) node.key = refId;
  if (Array.isArray(value.children)) {
    const children = agentDesktopNodes(value.children);
    if (children.length > 0) node.children = children;
  }
  return [node];
}

export interface AgentDesktopMcpToolResult {
  content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
  structuredContent?: unknown;
  isError?: boolean;
  [key: string]: unknown;
}

export type AgentDesktopMcpCaller = (
  name: string,
  args?: Record<string, unknown>
) => Promise<AgentDesktopMcpToolResult>;

export interface AgentDesktopMcpCallerOptions {
  command?: string;
  args?: string[];
  prefixArgs?: string[];
  env?: NodeJS.ProcessEnv;
  onNotification?: (method: string, params?: unknown) => void;
}

/** Persistent stdio MCP client for the official `agent-desktop mcp` server. */
export async function createAgentDesktopMcpCaller(
  options: AgentDesktopMcpCallerOptions = {}
): Promise<AgentDesktopMcpCaller & { close(): Promise<void> }> {
  const transportOptions: {
    command: string;
    args: string[];
    env?: Record<string, string>;
    stderr: "pipe";
  } = {
    command: options.command ?? "agent-desktop",
    args: [...(options.prefixArgs ?? []), ...(options.args ?? ["mcp"])],
    stderr: "pipe"
  };
  if (options.env !== undefined) {
    const merged: Record<string, string> = {};
    for (const [key, value] of Object.entries({ ...process.env, ...options.env })) {
      if (typeof value === "string") merged[key] = value;
    }
    transportOptions.env = merged;
  }
  const transport = new StdioClientTransport(transportOptions);
  let stderrTail = "";
  transport.stderr?.on("data", (chunk: unknown) => {
    stderrTail = `${stderrTail}${String(chunk)}`.slice(-4096);
  });
  const client = new Client({ name: "any-use-driver-desktop", version: "0.1.0" });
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
  const caller = (async (
    name: string,
    args?: Record<string, unknown>
  ): Promise<AgentDesktopMcpToolResult> =>
    (await client.callTool({ name, arguments: args ?? {} })) as unknown as AgentDesktopMcpToolResult) as AgentDesktopMcpCaller & {
    close(): Promise<void>;
  };
  caller.close = async (): Promise<void> => {
    await closeStdioClient(client, transport);
  };
  return caller;
}

function agentDesktopMcpEnvelope(result: AgentDesktopMcpToolResult): Record<string, unknown> | undefined {
  if (isRec(result.structuredContent)) return result.structuredContent;
  const text = (result.content ?? [])
    .filter((item) => typeof item.text === "string")
    .map((item) => item.text as string)
    .join("\n")
    .trim();
  if (text === "") return undefined;
  const parsed = parseJsonLoose(text);
  return isRec(parsed) ? parsed : undefined;
}

const THIN_CHROMIUM_TREE_PATTERN = /Chromium tree is still thin|--force-electron-a11y/i;

function isThinChromiumTreeError(error: unknown): boolean {
  if (error instanceof AnyError) {
    return THIN_CHROMIUM_TREE_PATTERN.test(`${error.message} ${error.hint ?? ""}`);
  }
  return error instanceof Error && THIN_CHROMIUM_TREE_PATTERN.test(error.message);
}

/** Thin wrapper over the real Vercel `agent-desktop` CLI JSON envelope protocol. */
export class AgentDesktopCliBackend implements DesktopBackend {
  readonly kind = "agent-desktop" as const;
  readonly platform: DesktopPlatform;
  private readonly exec: ExecCommandFn;
  private readonly command: string;
  private readonly prefixArgs: string[];
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;
  private readonly readScreenshotFile: ScreenshotFileReader;
  private readonly winForeground: WinForegroundAcquirer;
  private readonly windowAppMap = new Map<string, string>();
  private readonly now: () => number;
  private readonly permissionCache: PermissionCache;
  private readonly mcpEnabled: boolean;
  private mcpDisabled = false;
  private readonly injectedMcpCaller: boolean;
  private mcpCaller?: AgentDesktopMcpCaller;
  private ownedMcpCaller?: AgentDesktopMcpCaller & { close(): Promise<void> };
  private mcpConnecting?: Promise<AgentDesktopMcpCaller | null>;
  private targetChangeListeners = new Set<(target?: string) => void>();

  onTargetChange(listener: (target?: string) => void): () => void {
    this.targetChangeListeners.add(listener);
    return () => {
      this.targetChangeListeners.delete(listener);
    };
  }

  private emitTargetChange(target?: string): void {
    for (const listener of this.targetChangeListeners) {
      try {
        listener(target);
      } catch {
        /* isolate listeners */
      }
    }
  }

  constructor(options: AgentDesktopCliBackendOptions = {}) {
    this.platform = normalizeDesktopPlatform(options.platform ?? process.platform);
    this.exec = options.exec ?? defaultExecCommand;
    this.command = options.command ?? "agent-desktop";
    this.prefixArgs = options.prefixArgs ?? [];
    this.baseEnv = options.env ?? {};
    this.timeoutMs = options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    this.readScreenshotFile = options.readFile ?? defaultScreenshotFileReader;
    this.winForeground = new WinForegroundAcquirer({
      exec: this.exec,
      baseEnv: this.baseEnv,
      timeoutMs: this.timeoutMs,
      ...(options.winForegroundHelper !== undefined ? { winForegroundHelper: options.winForegroundHelper } : {}),
      ...(options.winForegroundSettleMs !== undefined ? { winForegroundSettleMs: options.winForegroundSettleMs } : {})
    });
    this.now = options.now ?? (() => Date.now());
    this.permissionCache = new PermissionCache(options.permissionCacheTtlMs ?? DEFAULT_PERMISSION_CACHE_TTL_MS, this.now);
    this.injectedMcpCaller = options.mcpCaller !== undefined;
    this.mcpCaller = options.mcpCaller;
    this.mcpEnabled = options.enableMcp ?? (this.injectedMcpCaller || options.exec === undefined);
    const mcpEnv = readEnvWithFallback(
      "ANY_USE_AGENT_DESKTOP_MCP",
      "OMNI_USE_AGENT_DESKTOP_MCP",
      this.baseEnv,
      true
    );
    if (mcpEnv === "0") {
      this.mcpEnabled = false;
    }
  }

  private async ensureAgentDesktopMcpCaller(): Promise<AgentDesktopMcpCaller | null> {
    if (!this.mcpEnabled || this.mcpDisabled) return null;
    if (this.mcpCaller !== undefined) return this.mcpCaller;
    if (this.mcpConnecting === undefined) {
      this.mcpConnecting = (async (): Promise<AgentDesktopMcpCaller | null> => {
        try {
          const owned = await createAgentDesktopMcpCaller({
            command: this.command,
            args: ["mcp"],
            prefixArgs: this.prefixArgs,
            ...(Object.keys(this.baseEnv).length > 0 ? { env: this.baseEnv } : {}),
            onNotification: () => this.emitTargetChange()
          });
          this.ownedMcpCaller = owned;
          this.mcpCaller = owned;
          return owned;
        } catch {
          this.mcpDisabled = true;
          return null;
        } finally {
          this.mcpConnecting = undefined;
        }
      })();
    }
    return this.mcpConnecting;
  }

  private async disableMcpAfterTransportFailure(): Promise<void> {
    this.mcpDisabled = true;
    if (this.injectedMcpCaller) return;
    const owned = this.ownedMcpCaller;
    this.ownedMcpCaller = undefined;
    this.mcpCaller = undefined;
    if (owned !== undefined) {
      try { await owned.close(); } catch { /* already gone */ }
    }
  }

  private async invokeWithMcp(
    mcp: { tool: string; args: Record<string, unknown> } | undefined,
    cliArgs: string[],
    options: AgentDesktopInvokeOptions = {}
  ): Promise<ExecCommandResult> {
    if (mcp !== undefined) {
      const caller = await this.ensureAgentDesktopMcpCaller();
      if (caller !== null) {
        try {
          const result = await caller(mcp.tool, mcp.args);
          const envelope = agentDesktopMcpEnvelope(result);
          if (envelope === undefined) throw new Error(`${mcp.tool} returned no JSON envelope`);
          return {
            stdout: JSON.stringify(envelope),
            stderr: "",
            exitCode: result.isError === true ? 1 : 0
          };
        } catch {
          // The persistent child died or spoke an invalid protocol reply:
          // disable it and fall back to the upstream CLI for this call.
          await this.disableMcpAfterTransportFailure();
        }
      }
    }
    return this.invoke(cliArgs, options);
  }

  capabilities(): DriverCapabilities {
    return {
      snapshot: true,
      act: true,
      wait: true,
      screenshot: true,
      targets: true,
      actions: [...EXTERNAL_CLI_ACTIONS],
      notes: `Thin wrapper over official agent-desktop CLI (JSON envelope on stdout).`
    };
  }

  private invoke(args: string[], options: AgentDesktopInvokeOptions = {}): Promise<ExecCommandResult> {
    const execOptions: ExecCommandOptions = {
      timeoutMs: options.timeoutMs ?? this.timeoutMs
    };
    if (options.env !== undefined || Object.keys(this.baseEnv).length > 0) {
      execOptions.env = { ...this.baseEnv, ...(options.env ?? {}) };
    }
    if (options.input !== undefined) execOptions.input = options.input;
    return safeExec(this.exec, this.command, [...this.prefixArgs, ...args], execOptions);
  }

  private async probePermissions(): Promise<DesktopPermissions> {
    const result = await this.invokeWithMcp({ tool: "desktop_status", args: {} }, ["status"]);
    const payload = parseJsonLoose(result.stdout);
    const parsed = parseAgentDesktopPermissions(payload);
    if (parsed.accessibility !== undefined && parsed.screenRecording !== undefined) {
      return { accessibility: parsed.accessibility, screenRecording: parsed.screenRecording };
    }
    const text = `${result.stderr}\n${result.stdout}`.toLowerCase();
    if (result.exitCode === 127 || /permission|not authori[sz]ed|denied|assistive|tcc/.test(text)) {
      return { accessibility: false, screenRecording: false };
    }
    if (result.exitCode !== 0 && payload === undefined) {
      return { accessibility: true, screenRecording: true };
    }
    return {
      accessibility: parsed.accessibility ?? true,
      screenRecording: parsed.screenRecording ?? true
    };
  }

  async permissions(): Promise<DesktopPermissions> {
    const cached = this.permissionCache.get();
    if (cached !== null) return cached;
    const fresh = await this.probePermissions();
    if (fresh.accessibility || fresh.screenRecording) this.permissionCache.set(fresh);
    return fresh;
  }

  private async ensurePermission(required: "accessibility" | "screenRecording"): Promise<void> {
    const cached = this.permissionCache.get();
    if (cached !== null) {
      if (cached[required]) return;
      throw permissionDeniedError(this.platform, [required]);
    }
    const fresh = await this.probePermissions();
    if (!fresh[required]) throw permissionDeniedError(this.platform, [required]);
    this.permissionCache.set(fresh);
  }

  private async targetsFromApps(): Promise<DriverTargetInfo[]> {
    const result = await this.invokeWithMcp({ tool: "desktop_list_apps", args: {} }, ["list-apps"]);
    const { data } = parseAgentDesktopEnvelope(result, this.platform, "agent-desktop list-apps");
    const rawApps = Array.isArray(data)
      ? data
      : isRec(data) && Array.isArray(data.apps)
        ? (data.apps as unknown[])
        : [];
    const out: DriverTargetInfo[] = [];
    const seen = new Set<string>();
    for (const raw of rawApps) {
      if (!isRec(raw)) continue;
      const name = firstStr(raw.name, raw.app_name, raw.appName, raw.title, raw.bundle_id, raw.id);
      if (name === undefined) continue;
      const target = makeTarget("app", name);
      if (target === undefined || seen.has(target)) continue;
      seen.add(target);
      const pid = firstNum(raw.pid, raw.processId);
      const active =
        raw.active === true ||
        raw.frontmost === true ||
        raw.is_frontmost === true ||
        raw.is_active === true;
      out.push({
        target,
        surface: "desktop",
        title: name,
        ...(pid !== undefined ? { pid: Math.trunc(pid) } : {}),
        active,
        meta: { kind: "app", backend: this.kind }
      });
    }
    return out;
  }

  async targets(): Promise<DriverTargetInfo[]> {
    try {
      return await this.targetsImpl();
    } catch (error) {
      backendErrorCleanup(this.permissionCache, this.windowAppMap, error);
      throw error;
    }
  }

  private async targetsImpl(): Promise<DriverTargetInfo[]> {
    await this.ensurePermission("accessibility");
    let windows: unknown[] = [];
    try {
      const result = await this.invokeWithMcp({ tool: "desktop_list_windows", args: {} }, ["list-windows"]);
      const { data } = parseAgentDesktopEnvelope(result, this.platform, "agent-desktop list-windows");
      windows = Array.isArray(data)
        ? data
        : isRec(data) && Array.isArray(data.windows)
          ? (data.windows as unknown[])
          : [];
    } catch (error) {
      if (error instanceof AnyError && error.code === "permission_denied") throw error;
      return this.targetsFromApps();
    }
    if (windows.length === 0) return this.targetsFromApps();

    const appOrder: string[] = [];
    const apps = new Map<
      string,
      { pid?: number; active: boolean; windows: DriverTargetInfo[] }
    >();
    const orphans: DriverTargetInfo[] = [];
    for (const raw of windows) {
      if (!isRec(raw)) continue;
      const windowId = firstId(raw.id, raw.window_id, raw.windowId, raw.windowIndex);
      if (windowId === undefined) continue;
      const target = makeTarget("window", windowId);
      if (target === undefined) continue;
      const appName = firstStr(raw.app_name, raw.appName, raw.app);
      const title = firstStr(raw.title, raw.name) ?? appName ?? windowId;
      const pid = firstNum(raw.pid, raw.processId);
      const active =
        raw.is_focused === true ||
        raw.focused === true ||
        raw.isFocused === true ||
        raw.active === true ||
        raw.frontmost === true;
      const info: DriverTargetInfo = {
        target,
        surface: "desktop",
        title,
        ...(pid !== undefined ? { pid: Math.trunc(pid) } : {}),
        active,
        meta: { kind: "window", ...(appName !== undefined ? { app: appName } : {}), backend: this.kind }
      };
      if (appName === undefined) {
        orphans.push(info);
        continue;
      }
      this.windowAppMap.set(windowId, appName);
      let app = apps.get(appName);
      if (app === undefined) {
        app = { active: false, windows: [] };
        apps.set(appName, app);
        appOrder.push(appName);
      }
      if (pid !== undefined && app.pid === undefined) app.pid = Math.trunc(pid);
      app.active = app.active || active;
      app.windows.push(info);
    }
    const out: DriverTargetInfo[] = [];
    for (const appName of appOrder) {
      const app = apps.get(appName);
      if (app === undefined) continue;
      const appTarget = makeTarget("app", appName);
      if (appTarget !== undefined) {
        out.push({
          target: appTarget,
          surface: "desktop",
          title: appName,
          ...(app.pid !== undefined ? { pid: app.pid } : {}),
          active: app.active,
          meta: { kind: "app", backend: this.kind }
        });
      }
      out.push(...app.windows);
    }
    out.push(...orphans);
    return out;
  }

  private async resolveWindowApp(target: DesktopTarget): Promise<string | undefined> {
    if (target.kind !== "window") return target.id;
    let app = this.windowAppMap.get(target.id);
    if (app === undefined) {
      await this.targets();
      app = this.windowAppMap.get(target.id);
    }
    if (app === undefined) {
      throw new AnyError(
        "not_found",
        `${this.kind} could not resolve the app for desktop:window/${target.id}`,
        {
          retryable: false,
          sideEffectDelivered: "no",
          hint: "Run targets (list-windows) to confirm the window still exists."
        }
      );
    }
    return app;
  }

  async snapshot(target: DesktopTarget, opts: SnapshotRequestOptions = {}): Promise<A11yNode[]> {
    try {
      return await this.snapshotImpl(target, opts);
    } catch (error) {
      backendErrorCleanup(this.permissionCache, this.windowAppMap, error, target);
      throw error;
    }
  }

  private async snapshotImpl(target: DesktopTarget, opts: SnapshotRequestOptions = {}): Promise<A11yNode[]> {
    await this.ensurePermission("accessibility");
    const baseArgs = ["snapshot", ...targetArgs(target)];
    if (opts.interactive === true) baseArgs.push("-i");
    if (opts.compact === true) baseArgs.push("--compact");
    if (opts.maxDepth !== undefined) baseArgs.push("--max-depth", String(opts.maxDepth));
    baseArgs.push("--include-bounds");
    const baseMcpArgs: Record<string, unknown> = {
      include_bounds: true,
      ...(target.kind === "app" ? { app: target.id } : { window_id: target.id }),
      ...(opts.interactive === true ? { interactive_only: true } : {}),
      ...(opts.compact === true ? { compact: true } : {}),
      ...(opts.maxDepth !== undefined ? { max_depth: opts.maxDepth } : {})
    };
    const runSnapshot = async (forceElectronA11y: boolean): Promise<A11yNode[]> => {
      const args = forceElectronA11y ? [...baseArgs, "--force-electron-a11y"] : baseArgs;
      const mcpArgs = forceElectronA11y
        ? { ...baseMcpArgs, force_electron_a11y: true }
        : baseMcpArgs;
      const result = await this.invokeWithMcp({ tool: "desktop_snapshot", args: mcpArgs }, args);
      const { data } = parseAgentDesktopEnvelope(
        result,
        this.platform,
        `${this.kind} snapshot ${target.id}`
      );
      const tree = isRec(data)
        ? (data.tree ?? data.root ?? data.nodes ?? (typeof data.role === "string" ? data : undefined))
        : Array.isArray(data)
          ? data
          : undefined;
      const nodes = tree === undefined ? [] : agentDesktopNodes(tree);
      assertNoDesktopChallengeNodes(target, nodes);
      return nodes;
    };
    try {
      return await runSnapshot(false);
    } catch (error) {
      // Small native Chromium dialogs legitimately have only a few controls;
      // agent-desktop's thin-tree guard requires an explicit opt-in. Retry once.
      if (!isThinChromiumTreeError(error)) throw error;
      return runSnapshot(true);
    }
  }

  async act(target: DesktopTarget, req: ActRequest, context?: DesktopActContext): Promise<ActResult> {
    const started = this.now();
    try {
      const result = await this.actImpl(target, req, context);
      const elapsedMs = Math.max(0, this.now() - started);
      return {
        ...result,
        timingsMs: { total: elapsedMs, upstream: result.timingsMs?.upstream ?? elapsedMs }
      };
    } catch (error) {
      backendErrorCleanup(this.permissionCache, this.windowAppMap, error, target);
      throw error;
    }
  }

  private async actImpl(target: DesktopTarget, req: ActRequest, context?: DesktopActContext): Promise<ActResult> {
    const kind = req.kind;
    const hasRef = firstStr(context?.key, context?.node?.key, req.ref) !== undefined;;
    const ref = (label: string) => agentDesktopRefFor(req, context, label);

    const buildArgs = (foregroundPath: boolean): { args: string[]; input?: string; mcp?: { tool: string; args: Record<string, unknown> } } => {
      let args: string[];
      let input: string | undefined;
      let mcp: { tool: string; args: Record<string, unknown> } | undefined;
      switch (kind) {
        case "click": {
          const refId = ref("click");
          args = ["click", refId];
          mcp = { tool: "desktop_click", args: { ref_id: refId } };
          break;
        }
        case "right-click": {
          const refId = ref("right-click");
          args = ["right-click", refId];
          mcp = { tool: "desktop_right_click", args: { ref_id: refId } };
          break;
        }
        case "type": {
          if (req.text === undefined) {
            throw new AnyError("invalid_argument", '"type" requires "text" (use "fill" to clear a field)');
          }
          const refId = ref("type");
          // Real agent-desktop `type <ref> --stdin` keeps text out of process
          // arguments (and supports secrets); defaultExecCommand forwards input.
          args = ["type", refId, "--stdin"];
          input = req.text;
          mcp = { tool: "desktop_type", args: { ref_id: refId, text: req.text } };
          break;
        }
        case "fill": {
          if (req.text === undefined) throw new AnyError("invalid_argument", '"fill" requires "text"');
          const refId = ref("fill");
          args = ["set-value", refId, req.text];
          mcp = { tool: "desktop_set_value", args: { ref_id: refId, value: req.text } };
          break;
        }
        case "focus": {
          const key = context?.key ?? context?.node?.key;
          if (key !== undefined && key.trim() !== "") {
            const refId = ref("focus");
            args = ["focus", refId];
            mcp = { tool: "desktop_focus", args: { ref_id: refId } };
          } else if (target.kind === "window") {
            args = ["focus-window", "--window-id", target.id];
            mcp = { tool: "desktop_focus_window", args: { window_id: target.id } };
          } else {
            args = ["focus-window", "--app", target.id];
            mcp = { tool: "desktop_focus_window", args: { app: target.id } };
          }
          break;
        }
        case "press":
        case "key": {
          const rawKey = (req.key ?? req.text ?? "").trim();
          if (rawKey === "") {
            throw new AnyError("invalid_argument", `${kind} requires "key" (e.g. Enter, Tab, Escape)`);
          }
          const combo = normalizeAgentDesktopCombo(rawKey);
          if (combo === "") {
            throw new AnyError("invalid_argument", `${kind} requires a non-empty key combo`);
          }
          const scope = target.kind === "app" ? ["--app", target.id] : ["--window-id", target.id];
          args = ["press", combo, ...scope];
          mcp = {
            tool: "desktop_press",
            args: { combo, ...(target.kind === "app" ? { app: target.id } : { window_id: target.id }) }
          };
          break;
        }
        case "scroll": {
          const direction = req.direction ?? "down";
          if (!["up", "down", "left", "right"].includes(direction)) {
            throw new AnyError("invalid_argument", `Invalid scroll direction "${String(direction)}"`);
          }
          const amount = req.amount ?? 300;
          if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) {
            throw new AnyError(
              "invalid_argument",
              `Scroll amount must be a positive number, got ${String(amount)}`
            );
          }
          const refId = ref("scroll");
          const normalizedAmount = Math.max(1, Math.trunc(amount));
          args = [
            "scroll",
            refId,
            "--direction",
            direction,
            "--amount",
            String(normalizedAmount)
          ];
          mcp = { tool: "desktop_scroll", args: { ref_id: refId, direction, amount: normalizedAmount } };
          break;
        }
        case "open": {
          const appName = firstStr(req.text, target.kind === "app" ? target.id : undefined);
          if (appName === undefined) {
            throw new AnyError(
              "invalid_argument",
              'open on desktop requires a desktop:app/<name> target or "text"'
            );
          }
          if (req.url !== undefined && req.url.trim() !== "") {
            throw new AnyError("invalid_argument", 'open on desktop launches an app; "url" is not supported');
          }
          args = ["launch", appName];
          mcp = { tool: "desktop_launch", args: { app: appName } };
          break;
        }
        default:
          throw new AnyError(
            "invalid_argument",
            `Unsupported desktop action kind "${String(kind)}"`,
            { hint: `Supported actions: ${EXTERNAL_CLI_ACTIONS.join(", ")}` }
          );
      }
      // `foregroundPath` is accepted so callers can share one builder; the
      // --headed flag itself is prefixed at invocation time.
      void foregroundPath;
      return { args, ...(input !== undefined ? { input } : {}), ...(mcp !== undefined ? { mcp } : {}) };
    };

    const contextLabel = `${this.kind} ${kind} ${target.id}`;
    const runAttempt = async (foregroundPath: boolean): Promise<ActResult> => {
      const built = buildArgs(foregroundPath);
      // `--headed` is a server-global flag for `agent-desktop mcp`, so only the
      // background CLI-compatible path uses the persistent MCP channel.
      const result = await this.invokeWithMcp(
        foregroundPath ? undefined : built.mcp,
        foregroundPath ? ["--headed", ...built.args] : built.args,
        built.input !== undefined ? { input: built.input } : {}
      );
      const { data, envelope } = parseAgentDesktopEnvelope(result, this.platform, contextLabel);
      const record = isRec(data) ? data : undefined;
      const disposition =
        record !== undefined && isRec(record.disposition)
          ? record.disposition
          : undefined;
      const sideEffect =
        mapAgentDesktopDelivery(disposition?.delivery) ?? mapAgentDesktopDelivery(record?.delivery);
      const defaultEffect: SideEffectDelivered = kind === "focus" || kind === "scroll" ? "no" : "yes";
      const upstreamDelivery = extractActDelivery(record, envelope);
      const out: ActResult = {
        kind,
        ...(req.ref !== undefined ? { ref: req.ref } : {}),
        sideEffectDelivered: sideEffect ?? defaultEffect,
        delivery: upstreamDelivery ?? (foregroundPath ? "foreground" : "background"),
        message: firstStr(record?.message, record?.summary, record?.status) ?? `${this.kind} ${kind} completed`
      };
      if (record !== undefined) out.data = record;
      const postNodes = extractPostSnapshotNodes(envelope);
      if (postNodes !== undefined && postNodes.length > 0) {
        const withPost = out as DesktopBackendActResult;
        withPost.postSnapshotNodes = postNodes;
        withPost.snapshot = buildSnapshot(postNodes);
      }
      return out;
    };

    // Validate refs/arguments locally before permission probes or any upstream call.
    buildArgs(false);
    const tier = classifyActFocusTier(kind, hasRef);
    if (tier === "foreground" && req.foreground !== true) throw backgroundUnavailableError();
    await this.ensurePermission("accessibility");

    const useWinFocus = this.platform === "win32" && req.foreground === true;
    const runForeground = async (): Promise<ActResult> => {
      try {
        return await runAttempt(true);
      } catch (error) {
        if (!useWinFocus || !isWindowNotFocusedNoSideEffect(error)) throw error;
        await this.winForeground.acquire(target);
        try {
          return await runAttempt(true);
        } catch (retryError) {
          const retryMessage = retryError instanceof Error ? retryError.message : String(retryError);
          if (
            (retryError instanceof AnyError && retryError.code === "window_not_focused") ||
            isWindowNotFocusedText(retryMessage)
          ) {
            throw windowNotFocusedError(retryMessage);
          }
          throw retryError;
        }
      }
    };

    if (tier === "background") return runAttempt(false);
    if (tier === "foreground") return runForeground();
    try {
      return await runAttempt(false);
    } catch (error) {
      if (
        req.foreground === true &&
        (isBackgroundUnavailableNoSideEffect(error) || (useWinFocus && isWindowNotFocusedNoSideEffect(error)))
      ) {
        return runForeground();
      }
      throw error;
    }
  }

  async screenshot(target: DesktopTarget, req: ScreenshotRequest = {}): Promise<ScreenshotResult> {
    try {
      return await this.screenshotImpl(target, req);
    } catch (error) {
      backendErrorCleanup(this.permissionCache, this.windowAppMap, error, target);
      throw error;
    }
  }

  private async screenshotImpl(target: DesktopTarget, req: ScreenshotRequest = {}): Promise<ScreenshotResult> {
    await this.ensurePermission("screenRecording");
    const format = req.format ?? "png";
    const result = await this.invoke(["screenshot", ...targetArgs(target)]);
    const { data } = parseAgentDesktopEnvelope(
      result,
      this.platform,
      `${this.kind} screenshot ${target.id}`
    );
    return normalizeScreenshotPayload(
      data,
      format,
      `${this.kind} screenshot ${target.id}`,
      this.readScreenshotFile
    );
  }

  async close(): Promise<void> {
    this.permissionCache.clear();
    this.windowAppMap.clear();
    if (this.ownedMcpCaller !== undefined) {
      const owned = this.ownedMcpCaller;
      this.ownedMcpCaller = undefined;
      this.mcpCaller = undefined;
      try { await owned.close(); } catch { /* already gone */ }
    }
  }
}

// ---------------------------------------------------------------------------
// Real `iFurySt/open-computer-use` (v1.1.7) stdio MCP adapter
// ---------------------------------------------------------------------------
//
// Installed with `npm i -g open-computer-use` (binaries
// `open-computer-use` / `ocu`). Its cross-platform surface is the native
// 9-tool stdio MCP server (`open-computer-use mcp` / `ocu mcp`), not `--json`
// CLI subcommands.

export interface OpenComputerUseMcpToolResult {
  content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
  structuredContent?: unknown;
  isError?: boolean;
  [key: string]: unknown;
}

export type OpenComputerUseMcpCaller = (
  name: string,
  args?: Record<string, unknown>
) => Promise<OpenComputerUseMcpToolResult>;

export interface OpenComputerUseMcpCallerOptions {
  command?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  onNotification?: (method: string, params?: unknown) => void;
}

/** Default stdio MCP caller for `open-computer-use mcp` / `ocu mcp`. */
export async function createOpenComputerUseMcpCaller(
  options: OpenComputerUseMcpCallerOptions = {}
): Promise<OpenComputerUseMcpCaller & { close(): Promise<void> }> {
  const transportOptions: {
    command: string;
    args: string[];
    env?: Record<string, string>;
    stderr: "pipe";
  } = {
    command: options.command ?? "open-computer-use",
    args: options.args ?? ["mcp"],
    // Pipe child stderr so upstream startup logs never bleed onto any-use
    // stdout/stderr; keep a small tail for startup failure diagnostics.
    stderr: "pipe"
  };
  if (options.env !== undefined) {
    const merged: Record<string, string> = {};
    for (const [key, value] of Object.entries({ ...process.env, ...options.env })) {
      if (typeof value === "string") merged[key] = value;
    }
    transportOptions.env = merged;
  }
  const transport = new StdioClientTransport(transportOptions);
  let stderrTail = "";
  transport.stderr?.on("data", (chunk: unknown) => {
    stderrTail = `${stderrTail}${String(chunk)}`.slice(-4096);
  });
  const client = new Client({ name: "any-use-driver-desktop", version: "0.1.0" });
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
  const caller = (async (
    name: string,
    args?: Record<string, unknown>
  ): Promise<OpenComputerUseMcpToolResult> =>
    (await client.callTool({ name, arguments: args ?? {} })) as unknown as OpenComputerUseMcpToolResult) as OpenComputerUseMcpCaller & {
    close(): Promise<void>;
  };
  caller.close = async (): Promise<void> => {
    await closeStdioClient(client, transport);
  };
  return caller;
}

export interface OpenComputerUseMcpBackendOptions {
  caller?: OpenComputerUseMcpCaller;
  mcpToolCaller?: OpenComputerUseMcpCaller;
  /** Injectable factory for the owned stdio client (used to rebuild after an abnormal exit). */
  callerFactory?: () => Promise<OpenComputerUseMcpCaller & { close(): Promise<void> }>;
  command?: string;
  args?: string[];
  exec?: ExecCommandFn;
  platform?: NodeJS.Platform | string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** TTL for successful permission probes in ms (default 60000; 0 disables caching). */
  permissionCacheTtlMs?: number;
  /** Injectable clock used by the permission cache. */
  now?: () => number;
}

function ocuResultText(result: OpenComputerUseMcpToolResult): string {
  return (result.content ?? [])
    .filter((item) => typeof item.text === "string")
    .map((item) => item.text as string)
    .join("\n");
}

function ocuResultImage(
  result: OpenComputerUseMcpToolResult
): { data: string; mimeType?: string } | undefined {
  const image = (result.content ?? []).find(
    (item) => item.type === "image" && typeof item.data === "string" && item.data.length > 0
  );
  if (image?.data === undefined) return undefined;
  return image.mimeType !== undefined
    ? { data: image.data, mimeType: image.mimeType }
    : { data: image.data };
}

function ocuResultJson(result: OpenComputerUseMcpToolResult): unknown {
  if (result.structuredContent !== undefined && result.structuredContent !== null) {
    return result.structuredContent;
  }
  const text = ocuResultText(result).trim();
  if (text === "") return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function ocuBase64ImageDimensions(base64: string): { width: number; height: number } {
  let buf: Buffer;
  try {
    buf = Buffer.from(base64, "base64");
  } catch {
    return { width: 0, height: 0 };
  }
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    for (let offset = 2; offset + 9 < buf.length; ) {
      if (buf[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const marker = buf[offset + 1] as number;
      if (marker >= 0xc0 && marker <= 0xc3) {
        return { height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7) };
      }
      const length = buf.readUInt16BE(offset + 2);
      if (length <= 0) break;
      offset += 2 + length;
    }
  }
  return { width: 0, height: 0 };
}

const OCU_INTERACTIVE_ROLES: ReadonlySet<string> = new Set([
  "button",
  "pushbutton",
  "checkbox",
  "radiobutton",
  "textfield",
  "textarea",
  "textbox",
  "entry",
  "searchfield",
  "combobox",
  "popupbutton",
  "menubutton",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "slider",
  "spinner",
  "spinbutton",
  "switch",
  "togglebutton",
  "link",
  "hyperlink",
  "tab",
  "tabitem",
  "cell",
  "listitem",
  "treeitem",
  "option",
  "menu",
  "select"
]);

const OCU_FLAG_WORDS: ReadonlySet<string> = new Set([
  "disabled",
  "enabled",
  "focused",
  "hasfocus",
  "checked",
  "selected",
  "expanded",
  "collapsed",
  "pressed",
  "offscreen",
  "editable",
  "settable",
  "required",
  "invalid",
  "readonly",
  "active",
  "visible",
  "hidden"
]);

interface ParsedOcuSnapshot {
  nodes: A11yNode[];
  actionsByIndex: Map<string, string[]>;
}

const OCU_MULTI_WORD_ROLES: readonly string[] = [
  "menu bar item",
  "pop up button",
  "popup button",
  "push button",
  "radio button",
  "toggle button",
  "check box",
  "text field",
  "text area",
  "combo box",
  "search field",
  "password text",
  "menu item",
  "menu button",
  "tab group",
  "page tab",
  "tab item",
  "list item",
  "tree item",
  "table cell",
  "scroll pane",
  "scroll bar",
  "menu bar",
  "tool bar",
  "status bar",
  "title bar",
  "progress bar",
  "header item",
  "column header",
  "row header",
  "group box",
  "radio group",
  "split pane",
  "popup window",
  "help tag"
];

function parseOcuSnapshotText(text: string): ParsedOcuSnapshot {
  const roots: A11yNode[] = [];
  const actionsByIndex = new Map<string, string[]>();
  const stack: Array<{ indent: number; node: A11yNode }> = [];

  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed === "") continue;
    if (
      /^App=/.test(trimmed) ||
      /^Window:/.test(trimmed) ||
      /^Selected text:/.test(trimmed) ||
      /^The focused UI element is\b/.test(trimmed) ||
      /^Screenshot (?:omitted|unavailable)/.test(trimmed) ||
      /^Accessibility omitted/.test(trimmed) ||
      /^---/.test(trimmed) ||
      /^Popup window/.test(trimmed) ||
      /^\[Accessibility tree truncated/.test(trimmed) ||
      /^\[Focus search incomplete/.test(trimmed) ||
      /^Help:/.test(trimmed)
    ) {
      continue;
    }
    const match = /^(\d+)\s+(.*)$/.exec(trimmed);
    if (match === null) continue;
    const index = Number.parseInt(match[1] as string, 10);
    const key = String(index);
    let body = (match[2] as string).trim();
    let rawRole = "";
    const bodyLower = body.toLowerCase();
    for (const phrase of OCU_MULTI_WORD_ROLES) {
      if (bodyLower === phrase || bodyLower.startsWith(`${phrase} `)) {
        rawRole = body.slice(0, phrase.length);
        body = body.slice(phrase.length).trim();
        break;
      }
    }
    if (rawRole === "") {
      const space = body.indexOf(" ");
      rawRole = space >= 0 ? body.slice(0, space) : body;
      body = space >= 0 ? body.slice(space + 1).trim() : "";
    }
    let rest = body;

    let secondaryActions: string[] = [];
    const actionsMarker = /(?:^|,\s*|\s+)Secondary Actions:\s*/.exec(rest);
    if (actionsMarker !== null && actionsMarker.index !== undefined) {
      const start = actionsMarker.index;
      const valueStart = start + actionsMarker[0].length;
      const tail = rest.slice(valueStart);
      const frameIdx = tail.search(/\s+,?\s*Frame:/);
      const end = frameIdx >= 0 ? valueStart + frameIdx : rest.length;
      secondaryActions = rest
        .slice(valueStart, end)
        .split(/,\s*/)
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
      rest = `${rest.slice(0, start)}${rest.slice(end)}`.trim();
    }

    let rect: A11yRect | undefined;
    const braceFrame =
      /Frame:\s*\{\s*x:\s*(-?[\d.]+),\s*y:\s*(-?[\d.]+),\s*width:\s*(-?[\d.]+),\s*height:\s*(-?[\d.]+)\s*\}/.exec(
        rest
      );
    const eqFrame =
      /Frame:\s*x=(-?[\d.]+),\s*y=(-?[\d.]+),\s*w=(-?[\d.]+),\s*h=(-?[\d.]+)/.exec(rest);
    if (braceFrame !== null) {
      rect = {
        x: Number(braceFrame[1]),
        y: Number(braceFrame[2]),
        width: Number(braceFrame[3]),
        height: Number(braceFrame[4])
      };
      rest = `${rest.slice(0, braceFrame.index)}${rest.slice(braceFrame.index + braceFrame[0].length)}`.trim();
    } else if (eqFrame !== null) {
      rect = {
        x: Number(eqFrame[1]),
        y: Number(eqFrame[2]),
        width: Number(eqFrame[3]),
        height: Number(eqFrame[4])
      };
      rest = `${rest.slice(0, eqFrame.index)}${rest.slice(eqFrame.index + eqFrame[0].length)}`.trim();
    }

    let value: string | undefined;
    const valueMatch = /(?:^|,\s*|\s+)Value:\s*/.exec(rest);
    if (valueMatch !== null && valueMatch.index !== undefined) {
      const valueStart = valueMatch.index + valueMatch[0].length;
      const markers = [" Help: ", " URL: ", " ID: ", " Placeholder: ", " Frame: ", " Secondary Actions: "];
      let valueEnd = rest.length;
      for (const marker of markers) {
        const idx = rest.indexOf(marker, valueStart);
        if (idx >= 0 && idx < valueEnd) valueEnd = idx;
      }
      value = rest.slice(valueStart, valueEnd).trim();
      rest = `${rest.slice(0, valueMatch.index)}${rest.slice(valueEnd)}`.trim();
    }

    const flagsMatch = /\(([^()]*)\)/.exec(rest);
    let disabled = false;
    let focused = false;
    if (flagsMatch !== null) {
      const tokens = (flagsMatch[1] ?? "")
        .split(/,\s*/)
        .map((token) => token.trim().toLowerCase())
        .filter((token) => token.length > 0);
      if (tokens.length > 0 && tokens.every((token) => OCU_FLAG_WORDS.has(token))) {
        disabled = tokens.includes("disabled");
        focused = tokens.includes("focused") || tokens.includes("hasfocus");
        rest = `${rest.slice(0, flagsMatch.index)}${rest.slice(flagsMatch.index + flagsMatch[0].length)}`.trim();
      }
    }

    rest = rest.replace(/(?:^|,\s*|\s)ID:\s*\S+/g, "").trim();
    rest = rest.replace(/^,\s*/, "").replace(/,\s*$/, "").trim();

    let role = rawRole;
    if (role.startsWith("AX") && role.length > 2) role = role.slice(2);
    const node: A11yNode = { role };
    if (rest !== "") node.name = rest;
    if (value !== undefined && value !== "") node.value = value;
    if (disabled) node.disabled = true;
    if (focused) node.focused = true;
    if (rect !== undefined) node.rect = rect;
    node.key = key;
    const roleKey = role.toLowerCase().replace(/[\s_-]+/g, "");
    node.interactive = OCU_INTERACTIVE_ROLES.has(roleKey) || secondaryActions.length > 0;
    if (secondaryActions.length > 0) actionsByIndex.set(key, secondaryActions);

    const leading = /^[ \t]*/.exec(rawLine)?.[0] ?? "";
    const indent = leading.replace(/\t/g, "    ").length;
    while (stack.length > 0 && indent <= (stack[stack.length - 1] as { indent: number }).indent) {
      stack.pop();
    }
    const parent = stack[stack.length - 1];
    if (parent === undefined) {
      roots.push(node);
    } else {
      parent.node.children = parent.node.children ?? [];
      parent.node.children.push(node);
    }
    stack.push({ indent, node });
  }
  return { nodes: roots, actionsByIndex };
}

function mapOcuAppsResult(result: OpenComputerUseMcpToolResult): DriverTargetInfo[] {
  const out: DriverTargetInfo[] = [];
  const seen = new Set<string>();
  const add = (name: string, pid: number | undefined, active: boolean, bundle?: string): void => {
    const target = makeTarget("app", name);
    if (target === undefined || seen.has(target)) return;
    seen.add(target);
    out.push({
      target,
      surface: "desktop",
      title: name,
      ...(pid !== undefined ? { pid: Math.trunc(pid) } : {}),
      active,
      meta: {
        kind: "app",
        backend: "open-computer-use",
        ...(bundle !== undefined && bundle !== name ? { bundleId: bundle } : {})
      }
    });
  };
  const json = ocuResultJson(result);
  const appsList = Array.isArray(json)
    ? json
    : isRec(json) && Array.isArray(json.apps)
      ? (json.apps as unknown[])
      : undefined;
  if (appsList !== undefined) {
    for (const raw of appsList) {
      if (!isRec(raw)) continue;
      const name = firstStr(raw.name, raw.appName, raw.app_name, raw.title, raw.bundleIdentifier, raw.bundle_id, raw.id);
      if (name === undefined) continue;
      const pid = firstNum(raw.pid, raw.processId);
      const active =
        raw.frontmost === true ||
        raw.isFrontmost === true ||
        raw.active === true ||
        raw.running === true;
      const bundle = firstStr(raw.bundleIdentifier, raw.bundle_id, raw.bundleId);
      add(name, pid, active, bundle);
    }
    return out;
  }
  const text = ocuResultText(result);
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || /^No running/i.test(line)) continue;
    let head = line;
    let markerText = "";
    const bracket = /\[([^\]]*)\]\s*$/.exec(line);
    if (bracket !== null) {
      markerText = bracket[1] ?? "";
      head = line.slice(0, bracket.index).trim();
    }
    let name = head;
    let bundle: string | undefined;
    for (const separator of [" — ", " – ", " -- ", " - "]) {
      const idx = head.indexOf(separator);
      if (idx > 0) {
        name = head.slice(0, idx).trim();
        bundle = head.slice(idx + separator.length).trim();
        break;
      }
    }
    name = name.replace(/\s*\((?:pid\s+\d+)\)\s*$/i, "").trim();
    if (name === "") continue;
    const pidMatch = /\bpid=(\d+)/.exec(markerText) ?? /\bpid=(\d+)/.exec(line);
    const pid = pidMatch !== null ? Number(pidMatch[1]) : undefined;
    const markers = markerText.split(",").map((item) => item.trim().toLowerCase());
    const active = markers.some((item) => item === "frontmost" || item === "focused" || item === "active");
    add(name, pid, active, bundle);
  }
  return out;
}

function mapOcuWindowsResult(
  result: OpenComputerUseMcpToolResult,
  appName: string
): Array<{ id: string; title?: string; active: boolean }> {
  const out: Array<{ id: string; title?: string; active: boolean }> = [];
  const json = ocuResultJson(result);
  const list = Array.isArray(json)
    ? json
    : isRec(json) && Array.isArray(json.windows)
      ? (json.windows as unknown[])
      : [];
  for (const raw of list) {
    if (!isRec(raw)) continue;
    const id = firstId(raw.window_id, raw.windowId, raw.id);
    if (id === undefined) continue;
    const title = firstStr(raw.title, raw.name);
    const active =
      raw.focused === true ||
      raw.is_focused === true ||
      raw.active === true ||
      raw.frontmost === true;
    out.push({ id, ...(title !== undefined ? { title } : {}), active });
  }
  // Preserve appName association for callers that need it; currently only used
  // to verify the app is passed along.
  void appName;
  return out;
}

/** Thin wrapper over the real `open-computer-use` native 9-tool stdio MCP server. */
export class OpenComputerUseMcpBackend implements DesktopBackend {
  readonly kind = "open-computer-use" as const;
  readonly platform: DesktopPlatform;
  private readonly exec: ExecCommandFn;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;
  private readonly explicitCommand?: string;
  private readonly args: string[];
  private caller?: OpenComputerUseMcpCaller;
  private ownedCaller?: OpenComputerUseMcpCaller & { close(): Promise<void> };
  private command = "open-computer-use";
  private availabilityPromise?: Promise<boolean>;
  private readonly windowAppMap = new Map<string, string>();
  private readonly secondaryActionsByTarget = new Map<string, Map<string, string[]>>();
  private readonly now: () => number;
  private readonly permissionCache: PermissionCache;
  private readonly callerFactory?: () => Promise<OpenComputerUseMcpCaller & { close(): Promise<void> }>;
  private targetChangeListeners = new Set<(target?: string) => void>();

  onTargetChange(listener: (target?: string) => void): () => void {
    this.targetChangeListeners.add(listener);
    return () => {
      this.targetChangeListeners.delete(listener);
    };
  }

  private emitTargetChange(target?: string): void {
    for (const listener of this.targetChangeListeners) {
      try {
        listener(target);
      } catch {
        /* isolate listeners */
      }
    }
  }

  constructor(options: OpenComputerUseMcpBackendOptions = {}) {
    this.platform = normalizeDesktopPlatform(options.platform ?? process.platform);
    this.exec = options.exec ?? defaultExecCommand;
    this.baseEnv = options.env ?? {};
    this.timeoutMs = options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    this.explicitCommand = options.command;
    this.command = options.command ?? "open-computer-use";
    this.args = options.args ?? ["mcp"];
    this.caller = options.caller ?? options.mcpToolCaller;
    this.callerFactory = options.callerFactory;
    this.now = options.now ?? (() => Date.now());
    this.permissionCache = new PermissionCache(options.permissionCacheTtlMs ?? DEFAULT_PERMISSION_CACHE_TTL_MS, this.now);
  }

  capabilities(): DriverCapabilities {
    return {
      snapshot: true,
      act: true,
      wait: true,
      screenshot: true,
      targets: true,
      actions: ["click", "right-click", "type", "fill", "press", "key", "scroll"],
      notes: "Thin wrapper over official open-computer-use stdio MCP server (`open-computer-use mcp` / `ocu mcp`)."
    };
  }

  private async probeCommand(command: string): Promise<boolean> {
    const baseOptions: ExecCommandOptions = {
      timeoutMs: Math.min(this.timeoutMs, 15_000)
    };
    if (Object.keys(this.baseEnv).length > 0) baseOptions.env = this.baseEnv;
    const version = await safeExec(this.exec, command, ["--version"], baseOptions);
    if (version.exitCode === 0) return true;
    if (version.exitCode === 127) return false;
    const help = await safeExec(this.exec, command, ["-h"], baseOptions);
    return help.exitCode === 0;
  }

  async available(): Promise<boolean> {
    if (this.caller !== undefined) return true;
    if (this.availabilityPromise === undefined) {
      const pending = (async (): Promise<boolean> => {
        const candidates = this.explicitCommand !== undefined
          ? [this.explicitCommand]
          : ["open-computer-use", "ocu"];
        for (const candidate of candidates) {
          if (await this.probeCommand(candidate)) {
            this.command = candidate;
            return true;
          }
        }
        return false;
      })().then(
        (ok) => {
          if (!ok && this.availabilityPromise === pending) {
            this.availabilityPromise = undefined;
          }
          return ok;
        },
        (error) => {
          if (this.availabilityPromise === pending) {
            this.availabilityPromise = undefined;
          }
          throw error;
        }
      );
      this.availabilityPromise = pending;
    }
    return this.availabilityPromise;
  }

  private async ensureAvailable(): Promise<void> {
    if (!(await this.available())) {
      throw new AnyError(
        "unsupported_capability",
        "Official open-computer-use MCP server is not available.",
        {
          sideEffectDelivered: "no",
          hint: "Install with `npm i -g open-computer-use` (binary open-computer-use / ocu), then configure `open-computer-use mcp` or `ocu mcp`."
        }
      );
    }
  }

  private async ensureCaller(): Promise<OpenComputerUseMcpCaller> {
    if (this.caller !== undefined) return this.caller;
    await this.ensureAvailable();
    if (this.caller === undefined) {
      const factory = this.callerFactory ?? (() => createOpenComputerUseMcpCaller({
        command: this.command,
        args: this.args,
        ...(Object.keys(this.baseEnv).length > 0 ? { env: this.baseEnv } : {}),
        onNotification: () => this.emitTargetChange()
      }));
      this.ownedCaller = await factory();
      this.caller = this.ownedCaller;
    }
    return this.caller;
  }

  private async dropOwnedCaller(): Promise<void> {
    const owned = this.ownedCaller;
    this.ownedCaller = undefined;
    if (this.caller === owned) this.caller = undefined;
    if (owned !== undefined) {
      try { await owned.close(); } catch { /* already gone */ }
    }
  }

  private async rawTool(
    name: string,
    args: Record<string, unknown> = {}
  ): Promise<OpenComputerUseMcpToolResult> {
    const caller = await this.ensureCaller();
    try {
      const result = await caller(name, args);
      if (result.isError === true) {
        throw this.mapError(ocuResultText(result) || `open-computer-use tool ${name} failed`);
      }
      return result;
    } catch (error) {
      const owned = this.ownedCaller !== undefined && caller === this.ownedCaller;
      if (!owned || error instanceof AnyError) throw this.mapError(error);
      // The stdio child exited; lazily rebuild the persistent client once.
      await this.dropOwnedCaller();
      const rebuilt = await this.ensureCaller();
      try {
        const result = await rebuilt(name, args);
        if (result.isError === true) {
          throw this.mapError(ocuResultText(result) || `open-computer-use tool ${name} failed`);
        }
        return result;
      } catch (retryError) {
        throw this.mapError(retryError);
      }
    }
  }

  private mapError(input: unknown): AnyError {
    if (input instanceof AnyError) return input;
    let message = "open-computer-use error";
    if (typeof input === "string") {
      message = input;
    } else if (input instanceof Error) {
      message = input.message || input.name;
    } else if (isRec(input)) {
      const err = isRec(input.error) ? input.error : input;
      message = firstStr(err.message, err.error) ?? JSON.stringify(err);
    }
    const lower = message.toLowerCase();
    if (isWindowNotFocusedText(message)) {
      return windowNotFocusedError(message);
    }
    if (/background_unavailable|background unavailable|requires foreground|needs foreground|foreground required|restore-window required|requires --headed|requires headed/.test(lower)) {
      return new AnyError("background_unavailable", message, {
        retryable: true,
        sideEffectDelivered: "no",
        hint: FOREGROUND_APPROVAL_HINT
      });
    }
    const challengeMatch = detectChallengeFromError(message);
    if (challengeMatch !== null) {
      return createChallengeError(message, {
        provider: challengeMatch.provider,
        signal: challengeMatch.signal
      });
    }
    if (/permission|not authori[sz]ed|assistive|tcc|denied|not granted|screen recording/.test(lower)) {
      return permissionDeniedError(this.platform, [
        lower.includes("screen") ? "screenRecording" : "accessibility"
      ]);
    }
    if (/no app state|unknown element_index|invalidated|prior element indexes|stale/.test(lower)) {
      return new AnyError("stale_ref", message, {
        retryable: true,
        sideEffectDelivered: "no",
        hint: "Call get_app_state again and use freshly returned element indexes."
      });
    }
    if (/timed?\s*out|timeout/.test(lower)) {
      return new AnyError("wait_timeout", message, {
        retryable: true,
        sideEffectDelivered: "no",
        hint: "Call get_app_state to inspect the current UI state, or retry with a longer timeout."
      });
    }
    if (/unsupported|not supported/.test(lower)) {
      return new AnyError("unsupported_capability", message, { sideEffectDelivered: "no" });
    }
    if (/not found|no such app|does not exist|not running|missing required argument|invalid/.test(lower)) {
      return new AnyError(
        /not found|no such app|does not exist|not running/.test(lower) ? "not_found" : "invalid_argument",
        message,
        { sideEffectDelivered: "no" }
      );
    }
    return new AnyError("internal_error", message, { sideEffectDelivered: "maybe" });
  }

  async permissions(): Promise<DesktopPermissions> {
    const cached = this.permissionCache.get();
    if (cached !== null) return cached;
    const installed = await this.available();
    const fresh = { accessibility: installed, screenRecording: installed };
    if (installed) this.permissionCache.set(fresh);
    return fresh;
  }

  async targets(): Promise<DriverTargetInfo[]> {
    try {
      return await this.targetsImpl();
    } catch (error) {
      backendErrorCleanup(this.permissionCache, this.windowAppMap, error);
      throw error;
    }
  }

  private async targetsImpl(): Promise<DriverTargetInfo[]> {
    const result = await this.rawTool("list_apps", {});
    const out = mapOcuAppsResult(result);
    if (this.platform === "darwin" || this.platform === "win32") {
      const appNames = out
        .filter((info) => info.meta?.kind === "app")
        .map((info) => info.target.replace(/^desktop:app\//, ""));
      const seenWindows = new Set<string>();
      for (const appName of appNames) {
        let windowResult: OpenComputerUseMcpToolResult;
        try {
          windowResult = await this.rawTool("list_windows", { app: appName });
        } catch {
          continue;
        }
        for (const win of mapOcuWindowsResult(windowResult, appName)) {
          const target = makeTarget("window", win.id);
          if (target === undefined || seenWindows.has(target)) continue;
          seenWindows.add(target);
          this.windowAppMap.set(win.id, appName);
          out.push({
            target,
            surface: "desktop",
            title: win.title ?? appName,
            active: win.active,
            meta: { kind: "window", app: appName, backend: this.kind }
          });
        }
      }
    }
    return out;
  }

  private async resolveTargetApp(target: DesktopTarget): Promise<string> {
    if (target.kind === "app") return target.id;
    let app = this.windowAppMap.get(target.id);
    if (app === undefined) {
      await this.targets();
      app = this.windowAppMap.get(target.id);
    }
    if (app === undefined) {
      throw new AnyError(
        "not_found",
        `open-computer-use could not resolve the app for desktop:window/${target.id}`,
        {
          retryable: false,
          sideEffectDelivered: "no",
          hint: "Run targets (list_apps / list_windows) to confirm the window still exists."
        }
      );
    }
    return app;
  }

  private windowIdArg(target: DesktopTarget): number | string | undefined {
    if (target.kind !== "window") return undefined;
    return /^\d+$/.test(target.id) ? Number(target.id) : target.id;
  }

  private targetKey(target: DesktopTarget): string {
    return `${target.kind}/${target.id}`;
  }

  private stateArgs(
    app: string,
    windowId: number | string | undefined,
    includeAx: boolean,
    includeScreenshot: boolean
  ): Record<string, unknown> {
    return {
      app,
      ...(windowId !== undefined ? { window_id: windowId } : {}),
      include_ax: includeAx,
      include_screenshot: includeScreenshot
    };
  }

  async snapshot(target: DesktopTarget, opts: SnapshotRequestOptions = {}): Promise<A11yNode[]> {
    try {
      return await this.snapshotImpl(target, opts);
    } catch (error) {
      backendErrorCleanup(this.permissionCache, this.windowAppMap, error, target);
      throw error;
    }
  }

  private async snapshotImpl(target: DesktopTarget, opts: SnapshotRequestOptions = {}): Promise<A11yNode[]> {
    void opts;
    const app = await this.resolveTargetApp(target);
    const result = await this.rawTool(
      "get_app_state",
      this.stateArgs(app, this.windowIdArg(target), true, false)
    );
    const text = ocuResultText(result);
    assertNoDesktopChallengeText(target, text);
    const parsed = parseOcuSnapshotText(text);
    assertNoDesktopChallengeNodes(target, parsed.nodes);
    this.secondaryActionsByTarget.set(this.targetKey(target), parsed.actionsByIndex);
    return parsed.nodes;
  }

  private elementIndexFor(context?: DesktopActContext): string | undefined {
    const key = context?.key ?? context?.node?.key;
    if (key !== undefined && key.trim() !== "") return key.trim();
    if (context?.index !== undefined) return String(context.index);
    return undefined;
  }

  private centerOf(node: A11yNode | undefined): { x: number; y: number } | undefined {
    if (node?.rect === undefined) return undefined;
    return {
      x: Math.round(node.rect.x + node.rect.width / 2),
      y: Math.round(node.rect.y + node.rect.height / 2)
    };
  }

  private secondaryActionFor(
    target: DesktopTarget,
    index: string,
    req: ActRequest
  ): string {
    if (req.text !== undefined && req.text.trim() !== "") return req.text.trim();
    const actions = this.secondaryActionsByTarget.get(this.targetKey(target))?.get(index) ?? [];
    const menuAction = actions.find((action) => /show menu|context menu|menu|secondary/i.test(action));
    if (menuAction !== undefined) return menuAction;
    if (actions[0] !== undefined) return actions[0];
    return "Show Menu";
  }

  async act(target: DesktopTarget, req: ActRequest, context?: DesktopActContext): Promise<ActResult> {
    const started = this.now();
    try {
      const result = await this.actImpl(target, req, context);
      const elapsedMs = Math.max(0, this.now() - started);
      return {
        ...result,
        timingsMs: { total: elapsedMs, upstream: result.timingsMs?.upstream ?? elapsedMs }
      };
    } catch (error) {
      backendErrorCleanup(this.permissionCache, this.windowAppMap, error, target);
      throw error;
    }
  }

  private async actImpl(target: DesktopTarget, req: ActRequest, context?: DesktopActContext): Promise<ActResult> {
    const kind = req.kind;
    const index = this.elementIndexFor(context);
    const hasRef = index !== undefined;
    const center = this.centerOf(context?.node);

    const validated = (() => {
      switch (kind) {
        case "click":
          if (!hasRef && center === undefined) {
            throw new AnyError(
              "invalid_argument",
              '"click" requires "ref" (e.g. @e1 from snapshot)',
              { hint: "Run snapshot (get_app_state) first and pass one of its @eN refs." }
            );
          }
          return true;
        case "right-click":
          if (!hasRef) {
            throw new AnyError(
              "invalid_argument",
              '"right-click" requires "ref" (e.g. @e1 from snapshot)',
              { hint: "Run snapshot (get_app_state) first and pass one of its @eN refs." }
            );
          }
          return true;
        case "type":
          if (req.text === undefined) throw new AnyError("invalid_argument", '"type" requires "text"');
          return true;
        case "fill":
          if (req.text === undefined) throw new AnyError("invalid_argument", '"fill" requires "text"');
          if (!hasRef) {
            throw new AnyError(
              "invalid_argument",
              '"fill" requires "ref" (e.g. @e1 from snapshot)',
              { hint: "Run snapshot (get_app_state) first and pass one of its @eN refs." }
            );
          }
          return true;
        case "press":
        case "key":
          if ((req.key ?? req.text ?? "").trim() === "") {
            throw new AnyError("invalid_argument", `${kind} requires "key" (e.g. Return, Tab, Escape)`);
          }
          return true;
        case "scroll": {
          const direction = req.direction ?? "down";
          if (!["up", "down", "left", "right"].includes(direction)) {
            throw new AnyError("invalid_argument", `Invalid scroll direction "${String(direction)}"`);
          }
          const amount = req.amount ?? 300;
          if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) {
            throw new AnyError(
              "invalid_argument",
              `Scroll amount must be a positive number, got ${String(amount)}`
            );
          }
          return true;
        }
        case "focus":
        case "open":
          return true;
        default:
          throw new AnyError(
            "unsupported_capability",
            `Action kind "${String(kind)}" is not mapped to open-computer-use.`,
            {
              retryable: false,
              sideEffectDelivered: "no",
              hint: "Mapped actions: click, right-click, type, fill, press, key, scroll."
            }
          );
      }
    })();
    void validated;

    const tier = classifyActFocusTier(kind, hasRef);
    if (tier === "foreground" && req.foreground !== true) throw backgroundUnavailableError();

    const app = await this.resolveTargetApp(target);
    let tool: string;
    let args: Record<string, unknown>;
    switch (kind) {
      case "click": {
        if (hasRef) {
          tool = "click";
          args = { app, element_index: index };
        } else {
          tool = "click";
          args = { app, ...(center as { x: number; y: number }) };
        }
        break;
      }
      case "right-click": {
        tool = "perform_secondary_action";
        args = { app, element_index: index, action: this.secondaryActionFor(target, index as string, req) };
        break;
      }
      case "type": {
        tool = "type_text";
        args = { app, text: req.text };
        break;
      }
      case "fill": {
        tool = "set_value";
        args = { app, element_index: index, value: req.text };
        break;
      }
      case "press":
      case "key": {
        const key = (req.key ?? req.text ?? "").trim();
        tool = "press_key";
        args = { app, key };
        break;
      }
      case "scroll": {
        const direction = req.direction ?? "down";
        const amount = req.amount ?? 300;
        tool = "scroll";
        args = {
          app,
          ...(hasRef ? { element_index: index } : {}),
          direction,
          pages: Math.max(1, Math.ceil(amount / 300))
        };
        break;
      }
      case "focus":
        throw new AnyError(
          "unsupported_capability",
          "open-computer-use has no element focus tool.",
          {
            retryable: false,
            sideEffectDelivered: "no",
            hint: "Use click (accessibility action) or set_value instead."
          }
        );
      case "open":
        throw new AnyError(
          "unsupported_capability",
          "open-computer-use does not expose a launch/open tool over MCP.",
          {
            retryable: false,
            sideEffectDelivered: "no",
            hint: "Launch the app yourself, then use desktop:app/<name>."
          }
        );
      default:
        throw new AnyError(
          "unsupported_capability",
          `Action kind "${String(kind)}" is not mapped to open-computer-use.`,
          {
            retryable: false,
            sideEffectDelivered: "no",
            hint: "Mapped actions: click, right-click, type, fill, press, key, scroll."
          }
        );
    }

    const runAttempt = async (pathDelivery: "background" | "foreground"): Promise<ActResult> => {
      const result = await this.rawTool(tool, args);
      const text = ocuResultText(result);
      assertNoDesktopChallengeText(target, text);
      const json = ocuResultJson(result);
      const upstreamDelivery = extractActDelivery(json);
      const out: ActResult & { postSnapshotNodes?: A11yNode[] } = {
        kind,
        ...(req.ref !== undefined ? { ref: req.ref } : {}),
        sideEffectDelivered: kind === "scroll" ? "no" : "yes",
        delivery: upstreamDelivery ?? pathDelivery,
        message: `open-computer-use ${tool} completed`,
        data: { upstream: "open-computer-use", tool }
      };
      const postNodes = extractPostSnapshotNodes(json);
      if (postNodes !== undefined && postNodes.length > 0) {
        out.postSnapshotNodes = postNodes;
        out.snapshot = buildSnapshot(postNodes);
      }
      return out;
    };

    if (tier === "background") return runAttempt("background");
    if (tier === "foreground") return runAttempt("foreground");
    try {
      return await runAttempt("background");
    } catch (error) {
      if (req.foreground === true && isBackgroundUnavailableNoSideEffect(error)) {
        return runAttempt("foreground");
      }
      throw error;
    }
  }

  async screenshot(target: DesktopTarget, req: ScreenshotRequest = {}): Promise<ScreenshotResult> {
    try {
      return await this.screenshotImpl(target, req);
    } catch (error) {
      backendErrorCleanup(this.permissionCache, this.windowAppMap, error, target);
      throw error;
    }
  }

  private async screenshotImpl(target: DesktopTarget, req: ScreenshotRequest = {}): Promise<ScreenshotResult> {
    const app = await this.resolveTargetApp(target);
    const result = await this.rawTool(
      "get_app_state",
      this.stateArgs(app, this.windowIdArg(target), false, true)
    );
    const image = ocuResultImage(result);
    if (image === undefined) {
      throw new AnyError("internal_error", "open-computer-use get_app_state returned no screenshot data.");
    }
    let base64 = image.data.trim();
    const comma = base64.startsWith("data:") ? base64.indexOf(",") : -1;
    if (comma >= 0) base64 = base64.slice(comma + 1);
    const mimeType = image.mimeType;
    const format: ScreenshotFormat = mimeType?.includes("jpeg") || mimeType?.includes("jpg")
      ? "jpeg"
      : mimeType?.includes("webp")
        ? "webp"
        : req.format === "jpeg" || req.format === "webp"
          ? req.format
          : "png";
    const dims = ocuBase64ImageDimensions(base64);
    return {
      data: base64,
      mimeType: mimeType ?? (format === "jpeg" ? "image/jpeg" : format === "webp" ? "image/webp" : "image/png"),
      format,
      width: dims.width,
      height: dims.height
    };
  }

  async close(): Promise<void> {
    this.permissionCache.clear();
    this.windowAppMap.clear();
    this.secondaryActionsByTarget.clear();
    await this.dropOwnedCaller();
  }
}

// ---------------------------------------------------------------------------
// Upstream auto-detection (priority: agent-desktop -> orca -> open-computer-use)
// ---------------------------------------------------------------------------

export interface DesktopBackendDetectOptions {
  exec?: ExecCommandFn;
  platform?: NodeJS.Platform | string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  readFile?: ScreenshotFileReader;
  winForegroundHelper?: WinForegroundHelper;
  winForegroundSettleMs?: number;
  permissionCacheTtlMs?: number;
  now?: () => number;
}

export interface ResolvedAgentDesktopBin {
  command: string;
  prefixArgs: string[];
  bundled: boolean;
}
const AGENT_DESKTOP_BIN_ENV = "ANY_USE_AGENT_DESKTOP_BIN";
const LEGACY_AGENT_DESKTOP_BIN_ENV = "OMNI_USE_AGENT_DESKTOP_BIN";
/** Resolve the bundled `agent-desktop` entrypoint (or explicit env override). */
export function resolveAgentDesktopBin(
  options: Pick<DesktopBackendDetectOptions, "env" | "exec"> = {}
): ResolvedAgentDesktopBin | undefined {
  const raw = readEnvWithFallback(AGENT_DESKTOP_BIN_ENV, LEGACY_AGENT_DESKTOP_BIN_ENV, options.env, true);
  if (typeof raw === "string" && raw.trim() !== "") {
    const bin = raw.trim();
    if (/\.(?:[cm]?js)$/i.test(bin)) {
      const abs = isAbsolute(bin) ? bin : resolve(bin);
      return { command: process.execPath, prefixArgs: [abs], bundled: false };
    }
    return { command: bin, prefixArgs: [], bundled: false };
  }
  if (options.exec === undefined) {
    const bundled = resolveBundledNodeBin("agent-desktop", "bin/agent-desktop", import.meta.url);
    if (bundled !== undefined) {
      return { command: bundled.command, prefixArgs: bundled.prefixArgs, bundled: true };
    }
  }
  return undefined;
}

interface CliProbe { kind: DesktopBackendKind; command: string; args: string[]; }
export const OFFICIAL_DESKTOP_PROBES: readonly CliProbe[] = [
  { kind: "agent-desktop", command: "agent-desktop", args: ["--version"] },
  { kind: "orca-computer", command: "orca", args: ["computer", "--help"] },
  { kind: "open-computer-use", command: "ocu", args: ["--version"] },
  { kind: "open-computer-use", command: "open-computer-use", args: ["--version"] }
];

/** Probe PATH for official upstream engines; returns null when none is installed. */
export async function detectDesktopBackend(options: DesktopBackendDetectOptions = {}): Promise<DesktopBackend | null> {
  const exec = options.exec ?? defaultExecCommand;
  const platform = normalizeDesktopPlatform(options.platform ?? process.platform);
  const shared = {
    exec,
    platform,
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.readFile !== undefined ? { readFile: options.readFile } : {}),
    ...(options.winForegroundHelper !== undefined ? { winForegroundHelper: options.winForegroundHelper } : {}),
    ...(options.winForegroundSettleMs !== undefined ? { winForegroundSettleMs: options.winForegroundSettleMs } : {}),
    ...(options.permissionCacheTtlMs !== undefined ? { permissionCacheTtlMs: options.permissionCacheTtlMs } : {}),
    ...(options.now !== undefined ? { now: options.now } : {})
  };  const probeOptions: ExecCommandOptions = {
    ...(options.env !== undefined ? { env: options.env } : {}),
    timeoutMs: options.timeoutMs ?? 15_000
  };
  const bundled = resolveAgentDesktopBin(options);
  if (bundled !== undefined) {
    const probe = await safeExec(exec, bundled.command, [...bundled.prefixArgs, "--version"], probeOptions);
    if (probe.exitCode === 0) {
      return new AgentDesktopCliBackend({
        ...shared,
        command: bundled.command,
        prefixArgs: bundled.prefixArgs,
        enableMcp: options.exec === undefined
      });
    }
  }
  for (const probe of OFFICIAL_DESKTOP_PROBES) {
    if ((await safeExec(exec, probe.command, probe.args, probeOptions)).exitCode === 0) {
      if (probe.kind === "agent-desktop") {
        return new AgentDesktopCliBackend({
          ...shared,
          command: probe.command,
          enableMcp: options.exec === undefined
        });
      }
      if (probe.kind === "open-computer-use") {
        return new OpenComputerUseMcpBackend({ ...shared, command: probe.command });
      }
      return new ExternalDesktopCliBackend({ kind: "orca-computer", ...shared });
    }
  }
  return null;
}
