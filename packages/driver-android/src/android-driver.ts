import { execFile } from "node:child_process";
import { accessSync, constants as fsConstants } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  INTERACTIVE_ROLES,
  closeStdioClient,
  ANY_ERROR_CODES,
  AnyError,
  buildSnapshot,
  readEnvWithFallback,
  resolveBundledNodeBin,
  type A11yNode,
  type ActRequest,
  type ActResult,
  type DriverCapabilities,
  type DriverTargetInfo,
  type AnyDriver,
  type AnyErrorCode,
  type ParsedTarget,
  type ScreenshotFormat,
  type ScreenshotRequest,
  type ScreenshotResult,
  type SnapshotBuildResult,
  type SnapshotRequestOptions,
  type WaitRequest,
  type WaitResult
} from "@any-use/core";

export const MOBILE_MCP_ARGS = ["-y", "@mobilenext/mobile-mcp@latest"];
export const MOBILE_MCP_INSTALL_HINT =
  'Official @mobilenext/mobile-mcp is bundled inside any-use, so no separate global install is required (optional fallback/override: `npx -y @mobilenext/mobile-mcp@latest`; MCP config command `npx`, args `["-y", "@mobilenext/mobile-mcp@latest"]`). Requires Android SDK Platform-Tools (adb) and a connected Android device or emulator with USB debugging enabled.';
export const DEFAULT_MOBILE_PROBE_TIMEOUT_MS = 15_000;

export interface MobileMcpToolResult {
  content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
  structuredContent?: unknown;
  isError?: boolean;
  [key: string]: unknown;
}

export type MobileMcpCaller = (name: string, args?: Record<string, unknown>) => Promise<MobileMcpToolResult>;
export type MobileExecFn = (
  command: string,
  args: string[],
  options?: { timeoutMs?: number }
) => Promise<{ stdout: string; stderr: string; exitCode: number }>;

const defaultExec: MobileExecFn = (command, args, options = {}) =>
  new Promise((resolve) => {
    execFile(
      command,
      args,
      { timeout: options.timeoutMs ?? DEFAULT_MOBILE_PROBE_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error === null) return resolve({ stdout: String(stdout), stderr: String(stderr), exitCode: 0 });
        const code = (error as NodeJS.ErrnoException).code;
        resolve({
          stdout: String(stdout ?? ""),
          stderr: String(stderr || error.message),
          exitCode: typeof code === "number" ? code : 127
        });
      }
    );
  });

export async function createMobileMcpCaller(
  options: { command?: string; args?: string[]; prefixArgs?: string[] } = {}
): Promise<MobileMcpCaller & { close(): Promise<void> }> {
  const transport = new StdioClientTransport({
    command: options.command ?? "npx",
    args: [...(options.prefixArgs ?? []), ...(options.args ?? MOBILE_MCP_ARGS)],
    // Pipe child stderr so upstream startup logs (e.g. "mobile-mcp ... server
    // running on stdio") never bleed onto any-use stdout/stderr; keep a small
    // tail for startup failure diagnostics.
    stderr: "pipe"
  });
  let stderrTail = "";
  transport.stderr?.on("data", (chunk: unknown) => {
    stderrTail = `${stderrTail}${String(chunk)}`.slice(-4096);
  });
  const client = new Client({ name: "any-use-driver-mobile", version: "0.1.0" });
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
  ): Promise<MobileMcpToolResult> =>
    (await client.callTool({ name, arguments: args ?? {} })) as unknown as MobileMcpToolResult) as MobileMcpCaller & {
    close(): Promise<void>;
  };
  caller.close = async (): Promise<void> => {
    await closeStdioClient(client, transport);
  };
  return caller;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.length > 0 ? v : undefined;
const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;
const mcpText = (r: MobileMcpToolResult): string =>
  (r.content ?? [])
    .filter((c) => typeof c.text === "string")
    .map((c) => c.text as string)
    .join("\n");
function mcpData(r: MobileMcpToolResult): unknown {
  if (r.structuredContent !== undefined && r.structuredContent !== null) return r.structuredContent;
  const text = mcpText(r).trim();
  if (text === "") return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

const CHALLENGE_RE =
  /(challenge_detected|just a moment|checking your browser|verify (?:that )?you are (?:a )?human|attention required|captcha|hcaptcha|recaptcha|human verification|are you a robot)/i;
const CODE_ALIASES: Record<string, AnyErrorCode> = {
  stale_element: "stale_ref",
  stale_ref: "stale_ref",
  element_not_found: "not_found",
  not_found: "not_found",
  covered: "covered",
  obscured: "covered",
  disabled: "disabled",
  timeout: "wait_timeout",
  timed_out: "wait_timeout",
  wait_timeout: "wait_timeout",
  offline: "target_offline",
  target_closed: "target_offline",
  target_offline: "target_offline",
  permission_denied: "permission_denied",
  unauthorized: "permission_denied",
  challenge_detected: "challenge_detected",
  captcha: "challenge_detected",
  needs_login: "needs_login",
  invalid_argument: "invalid_argument",
  bad_request: "invalid_argument",
  unsupported: "unsupported_capability",
  unsupported_capability: "unsupported_capability",
  verification_failed: "verification_failed",
  session_conflict: "session_conflict"
};
const challengeError = (detail = "Human-verification challenge detected."): AnyError =>
  new AnyError("challenge_detected", detail, {
    hint: "Stop and ask the user to complete the challenge; any-use never bypasses CAPTCHAs.",
    sideEffectDelivered: "no"
  });
function mapError(input: unknown): AnyError {
  if (input instanceof AnyError) return input;
  let message = "mobile-mcp error";
  let raw = "";
  if (typeof input === "string") message = input;
  else if (input instanceof Error) {
    message = input.message || input.name;
    const code = (input as NodeJS.ErrnoException).code;
    if (typeof code === "string") raw = code;
  } else if (isRecord(input)) {
    const err = isRecord(input.error) ? input.error : input;
    message = str(err.message) ?? JSON.stringify(err);
    raw = str(err.code) ?? str(err.type) ?? "";
  }
  const hay = `${raw} ${message}`;
  if (CHALLENGE_RE.test(hay)) return challengeError(message);
  const lc = raw.toLowerCase();
  let code: AnyErrorCode | undefined =
    CODE_ALIASES[lc] ??
    ((ANY_ERROR_CODES as readonly string[]).includes(lc) ? (lc as AnyErrorCode) : undefined);
  if (code === undefined) {
    const t = hay.toLowerCase();
    code = /timed?\s*out|timeout/.test(t)
      ? "wait_timeout"
      : /stale|detached/.test(t)
        ? "stale_ref"
        : /not found|no such element|not exist/.test(t)
          ? "not_found"
          : /disabled/.test(t)
            ? "disabled"
            : /permission|denied|unauthori[sz]ed/.test(t)
              ? "permission_denied"
              : /unsupported|not supported/.test(t)
                ? "unsupported_capability"
                : /verification failed|verification mismatch/.test(t)
                  ? "verification_failed"
                  : /invalid|required/.test(t)
                    ? "invalid_argument"
                    : "internal_error";
  }
  return new AnyError(code, message);
}

function rect(raw: unknown): { x: number; y: number; width: number; height: number } | undefined {
  if (isRecord(raw)) {
    const x = num(raw.x ?? raw.left ?? raw.x1);
    const y = num(raw.y ?? raw.top ?? raw.y1);
    const right = num(raw.right ?? raw.x2);
    const bottom = num(raw.bottom ?? raw.y2);
    const w = num(raw.width) ?? (x !== undefined && right !== undefined ? right - x : undefined);
    const h = num(raw.height) ?? (y !== undefined && bottom !== undefined ? bottom - y : undefined);
    if (x !== undefined && y !== undefined && w !== undefined && h !== undefined) {
      return { x, y, width: w, height: h };
    }
  }
  const m = typeof raw === "string" ? raw.match(/\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/) : null;
  if (m === null) return undefined;
  const x = Number(m[1]);
  const y = Number(m[2]);
  return { x, y, width: Number(m[3]) - x, height: Number(m[4]) - y };
}

const shortType = (type: string): string => {
  const last = type.lastIndexOf(".");
  const short = last >= 0 ? type.slice(last + 1) : type;
  return short.length > 0 ? short : type;
};

function nodeFromRaw(raw: unknown): A11yNode | undefined {
  if (!isRecord(raw)) return undefined;
  const rawRole = str(raw.role) ?? str(raw.type) ?? str(raw.className) ?? str(raw.class) ?? "node";
  const node: A11yNode = { role: shortType(rawRole) };
  const name =
    str(raw.label) ??
    str(raw.text) ??
    str(raw.name) ??
    str(raw.contentDescription) ??
    str(raw.accessibilityLabel) ??
    str(raw.title);
  if (name !== undefined) node.name = name;
  if (typeof raw.value === "string" || typeof raw.value === "number" || typeof raw.value === "boolean") {
    node.value = raw.value;
  }
  if (raw.disabled === true || raw.enabled === false) node.disabled = true;
  if (raw.focused === true) node.focused = true;
  const ref = str(raw.ref) ?? str(raw.uid);
  if (raw.interactive === true || raw.clickable === true || (ref !== undefined && ref.startsWith("@"))) {
    node.interactive = true;
  }
  const box = rect(raw.coordinates ?? raw.rect ?? raw.bounds ?? raw.frame);
  if (box !== undefined) node.rect = box;
  const key = ref ?? str(raw.id) ?? str(raw.resourceId) ?? str(raw.identifier);
  if (key !== undefined) node.key = key;
  const kids = raw.children ?? raw.nodes ?? raw.elements;
  if (Array.isArray(kids)) {
    const mapped = kids.map(nodeFromRaw).filter((n): n is A11yNode => n !== undefined);
    if (mapped.length > 0) node.children = mapped;
  }
  return node;
}

function parseMobileElementsText(text: string): A11yNode[] {
  const nodes: A11yNode[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "") continue;
    if (/^One element per line:/i.test(line)) continue;
    if (/^Found these elements on screen:/i.test(line)) {
      const jsonPart = line.slice(line.indexOf(":") + 1).trim();
      try {
        const parsed = JSON.parse(jsonPart) as unknown;
        if (Array.isArray(parsed)) {
          nodes.push(...parsed.map(nodeFromRaw).filter((n): n is A11yNode => n !== undefined));
        }
      } catch {
        /* ignore malformed json line */
      }
      continue;
    }
    let ref: string | undefined;
    let rest = line;
    const refMatch = /^(@\S+)\s+(.*)$/.exec(line);
    if (refMatch !== null) {
      ref = refMatch[1];
      rest = refMatch[2] as string;
    }
    const typeMatch = /^([A-Za-z][A-Za-z0-9_.-]*)(?:\s+|$)(.*)$/.exec(rest);
    if (typeMatch === null) continue;
    const role = shortType(typeMatch[1] as string);
    let tail = (typeMatch[2] ?? "").trim();
    if (ref === undefined && !/\bat=-?\d/.test(tail) && !/\bsize=/.test(tail)) {
      continue;
    }
    const attrs: Record<string, string> = {};
    tail = tail.replace(
      /\b(text|label|name|value|id)=("(?:[^"\\]|\\.)*"|\S+)/g,
      (_match, key: string, rawValue: string) => {
        if (rawValue.startsWith("\"") && rawValue.endsWith("\"") && rawValue.length >= 2) {
          try {
            attrs[key] = JSON.parse(rawValue) as string;
          } catch {
            attrs[key] = rawValue.slice(1, -1).replace(/\\"/g, "\"");
          }
        } else {
          attrs[key] = rawValue;
        }
        return " ";
      }
    );
    const at = /\bat=(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)\b/.exec(tail);
    const size = /\bsize=(\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)\b/.exec(tail);
    const node: A11yNode = { role, interactive: true };
    const name = attrs.label ?? attrs.text ?? attrs.name ?? attrs.value ?? attrs.id;
    if (name !== undefined && name !== "") node.name = name;
    if (attrs.value !== undefined) node.value = attrs.value;
    if (at !== null && size !== null) {
      node.rect = {
        x: Number(at[1]),
        y: Number(at[2]),
        width: Number(size[1]),
        height: Number(size[2])
      };
    }
    if (/\bdisabled\b/.test(tail)) node.disabled = true;
    if (/\bfocused\b/.test(tail)) node.focused = true;
    if (ref !== undefined) node.key = ref;
    else if (attrs.id !== undefined) node.key = attrs.id;
    nodes.push(node);
  }
  return nodes;
}

function parseSnapshotText(text: string): A11yNode[] {
  const looksMobileElements =
    /^One element per line:/im.test(text) ||
    /^\s*(?:@\S+\s+)?[A-Za-z][A-Za-z0-9_.-]*\s+.*\bat=-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?\s+size=\d+(?:\.\d+)?x\d+(?:\.\d+)?/m.test(
      text
    ) ||
    /^Found these elements on screen:/im.test(text);
  if (looksMobileElements) return parseMobileElementsText(text);

  const roots: A11yNode[] = [];
  const stack: Array<{ depth: number; node: A11yNode }> = [];
  for (const line of text.replace(/\t/g, "  ").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("...")) continue;
    const depth = line.length - line.trimStart().length;
    let body = trimmed.replace(/^[-*]\s+/, "");
    const idx = body.match(/^\[(\d+)\]\s*/);
    let key: string | undefined;
    if (idx !== null) {
      key = `index:${idx[1]}`;
      body = body.slice(idx[0].length);
    }
    const m = body.match(/^([A-Za-z][A-Za-z0-9_:-]*)(.*)$/);
    if (m === null) continue;
    const role = m[1] as string;
    let rest = m[2] ?? "";
    let name: string | undefined;
    const q = rest.match(/"((?:[^"\\]|\\.)*)"/);
    if (q !== null && q.index !== undefined) {
      name = (q[1] as string).replace(/\\"/g, "\"");
      rest = rest.slice(0, q.index) + rest.slice(q.index + q[0].length);
    }
    const node: A11yNode = { role };
    if (name !== undefined) node.name = name;
    const vm = rest.match(/\bvalue=(?:"((?:[^"\\]|\\.)*)"|(\S+))/);
    if (vm !== null) node.value = vm[1] ?? vm[2] ?? "";
    if (/\[disabled\]|\bdisabled=true\b|\benabled=false\b/.test(rest)) node.disabled = true;
    if (/\[focused\]|\bfocused=true\b/.test(rest)) node.focused = true;
    if (/\[(?:interactive|clickable)\]/i.test(rest)) node.interactive = true;
    if (key !== undefined) node.key = key;
    while (stack.length > 0 && (stack[stack.length - 1] as { depth: number }).depth >= depth) stack.pop();
    const parent = stack[stack.length - 1]?.node;
    if (parent !== undefined) (parent.children ??= []).push(node);
    else roots.push(node);
    stack.push({ depth, node });
  }
  return roots;
}

function nodesFromAny(v: unknown): A11yNode[] {
  if (typeof v === "string") {
    const trimmed = v.trim();
    if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
      try {
        return nodesFromAny(JSON.parse(trimmed) as unknown);
      } catch {
        /* fall through to text parsing */
      }
    }
    return parseSnapshotText(v);
  }
  if (Array.isArray(v)) {
    return v.map(nodeFromRaw).filter((n): n is A11yNode => n !== undefined);
  }
  if (!isRecord(v)) return [];
  for (const k of ["nodes", "elements", "tree", "snapshot"]) {
    if (v[k] !== undefined) {
      const nodes = nodesFromAny(v[k]);
      if (nodes.length > 0) return nodes;
    }
  }
  if (Array.isArray(v.children)) {
    const nodes = nodesFromAny(v.children);
    if (nodes.length > 0) return nodes;
  }
  const one = nodeFromRaw(v);
  return one !== undefined ? [one] : [];
}

function indexRefs(nodes: A11yNode[]): Map<string, A11yNode> {
  const refs = new Map<string, A11yNode>();
  let count = 0;
  const walk = (list: A11yNode[]): void => {
    for (const node of list) {
      if (
        typeof node.interactive === "boolean"
          ? node.interactive
          : INTERACTIVE_ROLES.has(node.role.toLowerCase())
      ) {
        refs.set(`@e${++count}`, node);
      }
      if (node.children !== undefined) walk(node.children);
    }
  };
  walk(nodes);
  return refs;
}

export interface MobileDeviceInfo {
  platform: "android" | "ios";
  id: string;
  name?: string;
  kind?: "sim" | "device";
  state?: string;
}

function deviceFromRaw(raw: Record<string, unknown>): MobileDeviceInfo | undefined {
  const p = String(raw.platform ?? raw.os ?? raw.type ?? raw.deviceType ?? "").toLowerCase();
  const rawType = String(raw.type ?? raw.kind ?? "").toLowerCase();
  const platform: "android" | "ios" | undefined = /android/.test(p)
    ? "android"
    : /ios|iphone|ipad|simulator|apple/.test(p)
      ? "ios"
      : typeof raw.serial === "string"
        ? "android"
        : typeof raw.udid === "string" || raw.isSimulator === true
          ? "ios"
          : undefined;
  if (platform === undefined) return undefined;
  const id = str(raw.serial) ?? str(raw.udid) ?? str(raw.id) ?? str(raw.deviceId);
  if (id === undefined) return undefined;
  const name = str(raw.name) ?? str(raw.model) ?? str(raw.deviceName) ?? str(raw.title);
  const state = str(raw.state) ?? str(raw.status);
  const kind =
    raw.kind === "sim" ||
    raw.kind === "simulator" ||
    raw.isSimulator === true ||
    /simulator/.test(p) ||
    /simulator/.test(rawType)
      ? "sim"
      : raw.kind === "device" ||
          raw.isDevice === true ||
          /physical|real device/.test(p) ||
          /^(?:real|device|physical)$/.test(rawType)
        ? "device"
        : platform === "ios"
          ? /simulator|\bsim\b/.test(`${p} ${state ?? ""}`.toLowerCase())
            ? "sim"
            : /\bdevice\b|physical/.test(`${p} ${state ?? ""}`.toLowerCase())
              ? "device"
              : "sim"
          : undefined;
  return {
    platform,
    id,
    ...(name !== undefined ? { name } : {}),
    ...(kind !== undefined ? { kind: kind as "sim" | "device" } : {}),
    ...(state !== undefined ? { state } : {})
  };
}

function parseDevices(data: unknown): MobileDeviceInfo[] {
  if (typeof data === "string") {
    return data
      .split(/\r?\n/)
      .map((l) => l.trim().replace(/^[-*]\s*/, ""))
      .filter((l) => l !== "" && !l.startsWith("#"))
      .flatMap((line) => {
        const m = line.match(/^(android|ios(?:\s+(?:simulator|device))?)\s*[:|-]\s*(.+)$/i);
        const platform =
          m !== null
            ? (m[1] as string).toLowerCase().startsWith("android")
              ? "android"
              : "ios"
            : /android/i.test(line)
              ? "android"
              : /ios|iphone|ipad/i.test(line)
                ? "ios"
                : undefined;
        if (platform === undefined) return [];
        const rest = (m !== null ? (m[2] as string) : line).trim();
        const id = (rest.split(/\s+/)[0] ?? "").replace(/[:,]+$/, "");
        if (id === "") return [];
        const name = rest
          .slice(id.length)
          .replace(/^[\s:|-]+/, "")
          .replace(/\([^)]*\)/g, "")
          .trim();
        const st = rest.match(/\(([^)]+)\)/);
        const device: MobileDeviceInfo = {
          platform,
          id,
          ...(name !== "" ? { name } : {}),
          ...(st?.[1] !== undefined ? { state: st[1] } : {})
        };
        if (platform === "ios") {
          device.kind =
            /simulator|\bsim\b/i.test(line) || !/\bdevice\b|physical/i.test(line) ? "sim" : "device";
        }
        return [device];
      });
  }
  const list = isRecord(data) ? (data.devices ?? data.result ?? data.items ?? data) : data;
  if (Array.isArray(list)) {
    return list.filter(isRecord).map(deviceFromRaw).filter((d): d is MobileDeviceInfo => d !== undefined);
  }
  if (isRecord(list)) {
    const one = deviceFromRaw(list);
    return one !== undefined ? [one] : [];
  }
  return [];
}

function imageData(
  result: MobileMcpToolResult
): { data: string; mimeType?: string } | undefined {
  const image = (result.content ?? []).find(
    (item) => item.type === "image" && typeof item.data === "string"
  );
  if (image?.data !== undefined) {
    return image.mimeType !== undefined
      ? { data: image.data, mimeType: image.mimeType }
      : { data: image.data };
  }
  const data = mcpData(result);
  if (isRecord(data)) {
    const raw = str(data.data) ?? str(data.base64) ?? str(data.image);
    if (raw === undefined) return undefined;
    const mimeType = str(data.mimeType) ?? str(data.mime);
    return mimeType !== undefined ? { data: raw, mimeType } : { data: raw };
  }
  return typeof data === "string" ? { data } : undefined;
}
const stripDataUrl = (data: string): string => {
  const comma = data.startsWith("data:") ? data.indexOf(",") : -1;
  return comma >= 0 ? data.slice(comma + 1) : data;
};
const normalizeFormat = (format: unknown): ScreenshotFormat => {
  const s = typeof format === "string" ? format.toLowerCase() : "";
  return s === "jpeg" || s === "jpg" ? "jpeg" : s === "webp" ? "webp" : "png";
};
const mimeForFormat = (format: ScreenshotFormat): string =>
  format === "jpeg" ? "image/jpeg" : format === "webp" ? "image/webp" : "image/png";
function pngDimensions(base64: string): { width: number; height: number } {
  const buf = Buffer.from(base64, "base64");
  return buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50
    ? { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
    : { width: 0, height: 0 };
}

export interface MobileDriverOptions {
  caller?: MobileMcpCaller;
  detect?: () => boolean | Promise<boolean>;
  command?: string;
  args?: string[];
  prefixArgs?: string[];
  exec?: MobileExecFn;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface ResolvedMobileMcpBin {
  command: string;
  args: string[];
  prefixArgs: string[];
  bundled: boolean;
}

const MOBILE_MCP_BIN_ENV = "ANY_USE_MOBILE_MCP_BIN";
const LEGACY_MOBILE_MCP_BIN_ENV = "OMNI_USE_MOBILE_MCP_BIN";

/** Resolve the bundled `@mobilenext/mobile-mcp` entrypoint (or explicit override). */
export function resolveMobileMcpBin(options: MobileDriverOptions = {}): ResolvedMobileMcpBin | null {
  if (options.command !== undefined || options.args !== undefined || options.prefixArgs !== undefined) {
    return {
      command: options.command ?? "npx",
      args: options.args ?? MOBILE_MCP_ARGS,
      prefixArgs: options.prefixArgs ?? [],
      bundled: false
    };
  }
  const raw = readEnvWithFallback(MOBILE_MCP_BIN_ENV, LEGACY_MOBILE_MCP_BIN_ENV, options.env, true);
  if (typeof raw === "string" && raw.trim() !== "") {
    const bin = raw.trim();
    if (/\.(?:[cm]?js)$/i.test(bin)) {
      const abs = isAbsolute(bin) ? bin : resolve(bin);
      return { command: process.execPath, args: [], prefixArgs: [abs], bundled: false };
    }
    return { command: bin, args: [], prefixArgs: [], bundled: false };
  }
  if (options.exec === undefined) {
    const bundled = resolveBundledNodeBin("@mobilenext/mobile-mcp", "lib/index.js", import.meta.url);
    if (bundled !== undefined) {
      return { command: bundled.command, args: [], prefixArgs: bundled.prefixArgs, bundled: true };
    }
  }
  return null;
}

export interface MobileDriverCapabilities extends DriverCapabilities {
  installed: boolean;
  upstream: "@mobilenext/mobile-mcp";
}

const ACTIONS = ["click", "type", "fill", "press", "key", "scroll", "navigate", "goto", "open", "focus"];

function isReadableFile(filePath: string): boolean {
  try {
    accessSync(filePath, fsConstants.R_OK);
    return true;
  } catch {
    return false;
  }
}

abstract class MobileBase implements AnyDriver {
  abstract readonly surface: "android" | "ios";
  readonly name = "mobile-mcp";
  protected readonly opts: MobileDriverOptions;
  private caller: MobileMcpCaller | undefined;
  private owned: (MobileMcpCaller & { close(): Promise<void> }) | undefined;
  private detection?: Promise<boolean>;
  private readonly refs = new Map<string, Map<string, A11yNode>>();
  private resolvedBin: ResolvedMobileMcpBin | null;

  constructor(opts: MobileDriverOptions = {}) {
    this.opts = opts;
    this.caller = opts.caller;
    this.resolvedBin = resolveMobileMcpBin(opts);
  }

  protected abstract hint(): string;
  protected abstract format(device: MobileDeviceInfo): { target: string; title?: string } | undefined;

  private async probeAvailable(): Promise<boolean> {
    if (this.opts.detect !== undefined) return Boolean(await this.opts.detect());
    const resolvedBin = this.resolvedBin ?? resolveMobileMcpBin(this.opts);
    if (resolvedBin !== null && this.resolvedBin === null) {
      this.resolvedBin = resolvedBin;
    }
    if (this.opts.exec === undefined && resolvedBin?.bundled === true) {
      const entryPath = resolvedBin.prefixArgs[0];
      return entryPath !== undefined && isReadableFile(entryPath);
    }
    const exec = this.opts.exec ?? defaultExec;
    const timeoutMs = this.opts.timeoutMs ?? DEFAULT_MOBILE_PROBE_TIMEOUT_MS;
    if (this.opts.exec === undefined && resolvedBin !== null) {
      return (
        await exec(resolvedBin.command, [...resolvedBin.prefixArgs, "--help"], { timeoutMs })
      ).exitCode === 0;
    }
    if (
      this.opts.exec !== undefined &&
      (this.opts.command !== undefined || (this.opts.env !== undefined && resolvedBin !== null))
    ) {
      return (
        await exec(
          resolvedBin?.command ?? (this.opts.command as string),
          [...(resolvedBin?.prefixArgs ?? []), "--help"],
          { timeoutMs }
        )
      ).exitCode === 0;
    }
    return (
      await exec("npx", ["--no-install", "@mobilenext/mobile-mcp", "--help"], { timeoutMs })
    ).exitCode === 0;
  }

  private async available(): Promise<boolean> {
    if (this.opts.caller !== undefined) return true;
    if (this.detection === undefined) {
      const pending = this.probeAvailable().then(
        (ok) => {
          if (!ok && this.detection === pending) {
            this.detection = undefined;
          }
          return ok;
        },
        (error) => {
          if (this.detection === pending) {
            this.detection = undefined;
          }
          throw error;
        }
      );
      this.detection = pending;
    }
    return this.detection;
  }

  private async requireAvailable(): Promise<void> {
    if (!(await this.available())) {
      throw new AnyError(
        "unsupported_capability",
        `Official @mobilenext/mobile-mcp is not available for ${this.surface}.`,
        { hint: this.hint() }
      );
    }
  }

  private async tool(name: string, args: Record<string, unknown>): Promise<MobileMcpToolResult> {
    await this.requireAvailable();
    if (this.caller === undefined) {
      this.owned = await createMobileMcpCaller({
        command: this.resolvedBin?.command ?? this.opts.command,
        args: this.resolvedBin?.args ?? this.opts.args,
        ...(this.resolvedBin !== null ? { prefixArgs: this.resolvedBin.prefixArgs } : {})
      });
      this.caller = this.owned;
    }
    try {
      const result = await this.caller(name, args);
      if (result.isError === true) {
        throw mapError(mcpText(result) || `mobile-mcp tool ${name} failed`);
      }
      return result;
    } catch (error) {
      throw mapError(error);
    }
  }

  async capabilities(): Promise<MobileDriverCapabilities> {
    const installed = await this.available();
    return {
      snapshot: installed,
      act: installed,
      wait: installed,
      screenshot: installed,
      targets: installed,
      actions: ACTIONS,
      permissions: { installed },
      installed,
      upstream: "@mobilenext/mobile-mcp",
      notes: installed
        ? "Thin official wrapper around @mobilenext/mobile-mcp (bundled inside any-use); no self-built ADB/uiautomator/simctl/WDA engine."
        : `Official @mobilenext/mobile-mcp not found. ${this.hint()}`
    };
  }

  private deviceId(target: ParsedTarget): string {
    if (this.surface === "android") {
      if (target.surface !== "android") {
        throw new AnyError(
          "invalid_argument",
          `AndroidDriver only supports android targets, got surface "${target.surface}".`
        );
      }
      return target.serial;
    }
    if (target.surface !== "ios") {
      throw new AnyError(
        "invalid_argument",
        `IosDriver only supports ios targets, got surface "${target.surface}".`
      );
    }
    return target.udid;
  }

  private key(target: ParsedTarget): string {
    return this.surface === "android"
      ? `android:${target.surface === "android" ? target.serial : ""}`
      : `ios:${target.surface === "ios" ? `${target.kind}/${target.udid}` : ""}`;
  }

  async targets(): Promise<DriverTargetInfo[]> {
    const result = await this.tool("mobile_list_available_devices", {});
    return parseDevices(mcpData(result))
      .filter((d) => d.platform === this.surface)
      .flatMap((d) => {
        const f = this.format(d);
        if (f === undefined) return [];
        return [
          {
            target: f.target,
            surface: this.surface,
            active: /booted|connected|online|ready/i.test(d.state ?? ""),
            meta: { deviceId: d.id, upstream: "@mobilenext/mobile-mcp" },
            ...(f.title !== undefined ? { title: f.title } : {})
          }
        ];
      });
  }

  async snapshot(
    target: ParsedTarget,
    opts: SnapshotRequestOptions = {}
  ): Promise<SnapshotBuildResult> {
    const device = this.deviceId(target);
    await this.requireAvailable();
    const result = await this.tool("mobile_list_elements_on_screen", { device });
    const data = mcpData(result);
    const check = (v: unknown): void => {
      if (CHALLENGE_RE.test(typeof v === "string" ? v : JSON.stringify(v ?? ""))) {
        throw challengeError();
      }
    };
    check(data);
    check(mcpText(result));
    const nodes = nodesFromAny(data ?? mcpText(result));
    const built = buildSnapshot(nodes, opts);
    this.refs.set(this.key(target), indexRefs(nodes));
    return built;
  }

  private resolveRef(target: ParsedTarget, ref: string): A11yNode {
    const node = this.refs.get(this.key(target))?.get(ref);
    if (node === undefined) {
      throw new AnyError(
        "stale_ref",
        `Ref ${ref} is not in the latest snapshot for ${this.key(target)}.`,
        { hint: "Take a fresh snapshot and use a current @eN ref." }
      );
    }
    if (node.disabled === true) {
      throw new AnyError(
        "disabled",
        `Element ${ref} (${node.role}${node.name !== undefined ? ` "${node.name}"` : ""}) is disabled.`
      );
    }
    return node;
  }

  private requireRef(target: ParsedTarget, ref: string | undefined, kind: string): A11yNode {
    if (ref === undefined) {
      throw new AnyError(
        "invalid_argument",
        `act "${kind}" requires --ref from the latest snapshot.`,
        { hint: "Run snapshot first and pass one of its @eN refs." }
      );
    }
    return this.resolveRef(target, ref);
  }

  private center(node: A11yNode, ref: string | undefined): { x: number; y: number } {
    if (node.rect === undefined) {
      throw new AnyError(
        "invalid_argument",
        `Element ${ref ?? ""} has no bounds in the latest snapshot.`
      );
    }
    return {
      x: Math.round(node.rect.x + node.rect.width / 2),
      y: Math.round(node.rect.y + node.rect.height / 2)
    };
  }

  private clickArgs(
    device: string,
    node: A11yNode,
    ref: string | undefined,
  ): Record<string, unknown> {
    if (node.key !== undefined && /^@\S+$/.test(node.key)) {
      return { device, ref: node.key };
    }
    return { device, ...this.center(node, ref) };
  }

  async act(target: ParsedTarget, req: ActRequest): Promise<ActResult> {
    const device = this.deviceId(target);
    await this.requireAvailable();
    let tool: string;
    let args: Record<string, unknown>;
    switch (req.kind) {
      case "click":
      case "focus": {
        const node = this.requireRef(target, req.ref, req.kind);
        tool = "mobile_click_on_screen_at_coordinates";
        args = this.clickArgs(device, node, req.ref);
        break;
      }
      case "type":
      case "fill": {
        if (req.ref !== undefined) {
          const node = this.resolveRef(target, req.ref);
          await this.tool(
            "mobile_click_on_screen_at_coordinates",
            this.clickArgs(device, node, req.ref)
          );
        }
        if (req.kind === "type") {
          tool = "mobile_type_keys";
          args = { device, text: req.text ?? "", submit: false };
        } else {
          tool = "mobile_fill_text";
          args = { device, text: req.text ?? "" };
        }
        break;
      }
      case "press":
      case "key": {
        const key = req.key ?? req.text;
        if (key === undefined) {
          throw new AnyError("invalid_argument", `act "${req.kind}" requires --key.`);
        }
        tool = "mobile_press_button";
        args = { device, button: key };
        break;
      }
      case "scroll":
        tool = "mobile_swipe_on_screen";
        args = {
          device,
          direction: req.direction ?? "down",
          ...(req.amount !== undefined ? { distance: req.amount } : {})
        };
        break;
      case "navigate":
      case "goto": {
        const url = req.url ?? req.text;
        if (url === undefined) {
          throw new AnyError("invalid_argument", `act "${req.kind}" requires --url.`);
        }
        tool = "mobile_open_url";
        args = { device, url };
        break;
      }
      case "open":
        if (req.url !== undefined) {
          tool = "mobile_open_url";
          args = { device, url: req.url };
        } else if (req.text !== undefined) {
          tool = "mobile_launch_app";
          args = { device, packageName: req.text };
        } else {
          throw new AnyError("invalid_argument", 'act "open" requires --url or --text (app id).');
        }
        break;
      default:
        throw new AnyError(
          "unsupported_capability",
          `Action kind "${req.kind}" is not mapped to mobile-mcp.`,
          {
            hint:
              "Use click, type, fill, press, key, scroll, navigate, goto, open or focus."
          }
        );
    }
    const result = await this.tool(tool, args);
    const text = mcpText(result);
    if (CHALLENGE_RE.test(text)) throw challengeError(text);
    return {
      kind: req.kind,
      sideEffectDelivered: "yes",
      message: `mobile-mcp ${tool} completed`,
      data: { upstream: "@mobilenext/mobile-mcp", tool },
      ...(req.ref !== undefined ? { ref: req.ref } : {})
    };
  }

  async wait(target: ParsedTarget, req: WaitRequest): Promise<WaitResult> {
    const conditions: string[] = [];
    if (req.text !== undefined) conditions.push(`text="${req.text}"`);
    if (req.gone !== undefined) conditions.push(`gone="${req.gone}"`);
    if (req.enabled !== undefined) conditions.push(`enabled="${req.enabled}"`);
    if (conditions.length === 0) {
      throw new AnyError("invalid_argument", "wait requires at least one of: text, gone, enabled");
    }
    const timeoutMs = req.timeoutMs ?? 5000;
    const pollIntervalMs = req.pollIntervalMs ?? 100;
    const now = this.opts.now ?? (() => Date.now());
    const sleep =
      this.opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
    const start = now();
    for (;;) {
      const snapshot = await this.snapshot(target, { fullTree: true });
      const text = snapshot.text.toLowerCase();
      let ok = true;
      const matched: NonNullable<WaitResult["matched"]> = {};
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
          const entry = snapshot.state.entries.find((item) => item.ref === req.enabled);
          if (entry !== undefined && entry.disabled !== true) matched.enabledRef = req.enabled;
          else ok = false;
        } else {
          const needle = req.enabled.toLowerCase();
          const entry = snapshot.state.entries.find(
            (item) =>
              item.ref !== undefined &&
              item.disabled !== true &&
              (item.name ?? "").toLowerCase().includes(needle)
          );
          if (entry !== undefined) matched.enabledKey = req.enabled;
          else ok = false;
        }
      }
      if (ok) {
        return {
          satisfied: true,
          elapsedMs: now() - start,
          conditions,
          ...(Object.keys(matched).length > 0 ? { matched } : {})
        };
      }
      const elapsed = now() - start;
      if (elapsed >= timeoutMs) {
        throw new AnyError(
          "wait_timeout",
          `Wait timed out after ${timeoutMs}ms: ${conditions.join(", ")}`,
          { hint: "Take a fresh snapshot to inspect the current screen." }
        );
      }
      await sleep(Math.max(1, Math.min(pollIntervalMs, timeoutMs - elapsed)));
    }
  }

  async screenshot(target: ParsedTarget, req: ScreenshotRequest = {}): Promise<ScreenshotResult> {
    const device = this.deviceId(target);
    const requested = req.format !== undefined ? normalizeFormat(req.format) : undefined;
    // mobile_take_screenshot only accepts { device, maxSize?, scale?, clip? };
    // a `format` argument is rejected by its strict Zod schema, so omit it.
    const result = await this.tool("mobile_take_screenshot", { device });
    const image = imageData(result);
    if (image === undefined) {
      throw new AnyError(
        "internal_error",
        "mobile-mcp mobile_take_screenshot returned no image data."
      );
    }
    const base64 = stripDataUrl(image.data);
    const format: ScreenshotFormat = image.mimeType !== undefined
      ? image.mimeType.includes("jpeg") || image.mimeType.includes("jpg")
        ? "jpeg"
        : image.mimeType.includes("webp")
          ? "webp"
          : "png"
      : requested ?? "png";
    const dims = pngDimensions(base64);
    const data = mcpData(result);
    return {
      data: base64,
      mimeType: image.mimeType ?? mimeForFormat(format),
      format,
      width: (isRecord(data) ? num(data.width) : undefined) ?? dims.width,
      height: (isRecord(data) ? num(data.height) : undefined) ?? dims.height
    };
  }

  async close(): Promise<void> {
    if (this.owned !== undefined) {
      await this.owned.close();
      this.owned = undefined;
      this.caller = undefined;
    }
  }
}

export class AndroidDriver extends MobileBase {
  readonly surface = "android" as const;
  protected hint(): string {
    return MOBILE_MCP_INSTALL_HINT;
  }
  protected format(device: MobileDeviceInfo): { target: string; title?: string } {
    return {
      target: `android:${device.id}`,
      ...(device.name !== undefined ? { title: device.name } : {})
    };
  }
}

export function createAndroidDriver(options: MobileDriverOptions = {}): AndroidDriver {
  return new AndroidDriver(options);
}
