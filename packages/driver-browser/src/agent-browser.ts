import { readFileSync } from "node:fs";
import {
  buildSnapshot,
  AnyError,
  type ActRequest,
  type ActResult,
  type A11yNode,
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
  extractRootWebAreaMeta,
  findField,
  imageDimensions,
  isRecord,
  mapUpstreamError,
  mimeForFormat,
  nodesFromAny,
  normalizeFormat,
  num,
  parseSnapshotText,
  str,
  stripDataUrl,
  waitConditions,
  waitForSnapshot,
  type ExecCommandFn,
  type WaitClock
} from "./common.js";

export interface AgentBrowserOptions {
  exec: ExecCommandFn;
  bin: string;
  prefixArgs?: string[];
  browser: "chrome" | "edge";
  cdpUrl?: string;
  autoConnect: boolean;
  session: string;
  timeoutMs: number;
}

export interface BrowserActResult extends ActResult {
  /** Internal post-action tree used by BrowserDriver to refresh its ref table (stripped before returning). */
  postSnapshotNodes?: A11yNode[];
  postSnapshotRawText?: string;
  postSnapshotUnchanged?: boolean;
}

const OBSERVE_ACT_KINDS: ReadonlySet<string> = new Set([
  "click",
  "dblclick",
  "right-click",
  "type",
  "fill",
  "select",
  "check",
  "uncheck",
  "press",
  "key",
  "scroll",
  "navigate",
  "goto",
  "open",
  "hover"
]);

interface AgentBrowserObservation {
  nodes?: A11yNode[];
  rawText?: string;
  unchanged?: boolean;
}

function observationOf(env: Record<string, unknown>): Record<string, unknown> | undefined {
  if (isRecord(env.data) && isRecord(env.data.observation)) return env.data.observation;
  const found = findField(env, ["observation"]);
  return isRecord(found) ? found : undefined;
}

/**
 * Parse agent-browser's `--observe` reply (`data.observation.snapshot`): a
 * full tree (`{ kind: "full", tree }`), an explicit unchanged marker, or a
 * bounded delta (`{ kind: "delta", treeChange: { startLine, deleteCount, lines } }`).
 */
function observationPostSnapshot(
  observation: Record<string, unknown>,
  previousText?: string
): AgentBrowserObservation {
  const snap = isRecord(observation.snapshot) ? observation.snapshot : observation;
  const kind = (str(snap.kind) ?? str(observation.kind) ?? "").toLowerCase();
  if (kind === "unchanged" || snap.unchanged === true) return { unchanged: true };
  const tree = str(snap.tree) ?? str(snap.snapshot) ?? str(snap.text);
  const rawTreeChange = isRecord(snap.treeChange) ? snap.treeChange : isRecord(observation.treeChange) ? observation.treeChange : undefined;
  if (kind === "delta" || (tree === undefined && rawTreeChange !== undefined)) {
    if (rawTreeChange !== undefined && previousText !== undefined) {
      const startLine = Math.max(0, Math.trunc(num(rawTreeChange.startLine) ?? 0));
      const deleteCount = Math.max(0, Math.trunc(num(rawTreeChange.deleteCount) ?? 0));
      const rawLines = Array.isArray(rawTreeChange.lines) ? rawTreeChange.lines : [];
      const lines = rawLines.filter((line): line is string => typeof line === "string");
      const nextLines = previousText.split(/\r?\n/);
      nextLines.splice(startLine, deleteCount, ...lines);
      const newText = nextLines.join("\n");
      return { nodes: parseSnapshotText(newText), rawText: newText };
    }
    if (tree !== undefined) return { nodes: parseSnapshotText(tree), rawText: tree };
    return {};
  }
  if (tree !== undefined) return { nodes: parseSnapshotText(tree), rawText: tree };
  if (Array.isArray(snap.nodes) || Array.isArray(snap.elements) || Array.isArray(snap.children)) {
    const nodes = nodesFromAny(snap);
    if (nodes.length > 0) return { nodes, ...(previousText !== undefined ? { rawText: previousText } : {}) };
  }
  return {};
}

function applyPostSnapshot(result: ActResult, post: AgentBrowserObservation): BrowserActResult {
  const out: BrowserActResult = { ...result };
  if (post.nodes !== undefined && post.nodes.length > 0) {
    out.postSnapshotNodes = post.nodes;
    if (post.rawText !== undefined) out.postSnapshotRawText = post.rawText;
  } else if (post.unchanged === true) {
    out.postSnapshotUnchanged = true;
  }
  return out;
}

/** Thin wrapper around the official Vercel `agent-browser` CLI (`--json` mode). */
export class AgentBrowserUpstream {
  private selectedTabId?: string;

  constructor(private readonly opts: AgentBrowserOptions) {}

  private prefixArgs(): string[] {
    return this.opts.prefixArgs ?? [];
  }

  private tabRef(tabId: string): string {
    return /^\d+$/.test(tabId) ? `t${tabId}` : tabId;
  }

  async available(): Promise<boolean> {
    const probeTimeoutMs = Math.min(this.opts.timeoutMs, 15_000);
    return (await this.opts.exec(this.opts.bin, [...this.prefixArgs(), "--version"], { timeoutMs: probeTimeoutMs })).exitCode === 0;
  }

  private commandArgs(args: string[], options: { observe?: boolean } = {}): string[] {
    const connection = this.opts.cdpUrl !== undefined ? ["--cdp", this.opts.cdpUrl] : this.opts.autoConnect ? ["--auto-connect"] : [];
    return [
      "--json",
      ...connection,
      ...(options.observe === true ? ["--observe"] : []),
      "--session",
      this.opts.session,
      ...args
    ];
  }

  private async invoke(args: string[], timeoutMs?: number, options: { observe?: boolean } = {}): Promise<Record<string, unknown>> {
    const result = await this.opts.exec(this.opts.bin, [...this.prefixArgs(), ...this.commandArgs(args, options)], {
      timeoutMs: timeoutMs ?? this.opts.timeoutMs
    });
    const stdout = result.stdout.trim();
    let parsed: unknown;
    try {
      parsed = stdout !== "" ? (JSON.parse(stdout) as unknown) : {};
    } catch {
      parsed = { text: stdout };
    }
    if (result.exitCode !== 0) {
      const upstreamError = isRecord(parsed) && (parsed.error !== undefined || parsed.message !== undefined)
        ? parsed
        : (result.stderr.trim() || `agent-browser exited with code ${result.exitCode}`);
      throw mapUpstreamError(upstreamError);
    }
    const env = isRecord(parsed) ? parsed : { data: parsed };
    if (env.error !== undefined && env.error !== null && env.error !== false) throw mapUpstreamError(env.error);
    if (env.success === false || env.ok === false) throw mapUpstreamError(findField(env, ["message", "error"]) ?? "agent-browser reported failure");
    return env;
  }

  private async ensureTab(target?: BrowserTarget): Promise<void> {
    const rawTabId = target?.tabId;
    if (rawTabId === undefined) return;
    const tabId = this.tabRef(rawTabId);
    if (this.selectedTabId === tabId) return;
    await this.invoke(["tab", tabId]);
    this.selectedTabId = tabId;
  }

  private async call(args: string[], target?: BrowserTarget, timeoutMs?: number, options: { observe?: boolean } = {}): Promise<Record<string, unknown>> {
    await this.ensureTab(target);
    return this.invoke(args, timeoutMs, options);
  }

  async targets(): Promise<DriverTargetInfo[]> {
    const env = await this.call(["tab", "list"]);
    const raw = findField(env, ["tabs", "pages"]) ?? env.data ?? env;
    const tabs = Array.isArray(raw) ? raw : [];
    return tabs.filter(isRecord).map((tab, index) => {
      const id = str(tab.id) ?? str(tab.tabId) ?? str(tab.targetId) ?? str(tab.pageId) ?? String(index + 1);
      const info: DriverTargetInfo = {
        target: `browser:${this.opts.browser}:${id}`,
        surface: "browser",
        active: tab.active === true || tab.selected === true,
        meta: { tabId: id, upstream: "agent-browser" }
      };
      const title = str(tab.title) ?? str(tab.name);
      if (title !== undefined) info.title = title;
      const url = str(tab.url);
      if (url !== undefined) info.url = url;
      return info;
    });
  }

  private targetUri(target?: BrowserTarget): string {
    return target?.tabId !== undefined
      ? `browser:${this.opts.browser}:${target.tabId}`
      : `browser:${this.opts.browser}`;
  }

  async snapshot(
    target: BrowserTarget,
    opts: SnapshotRequestOptions
  ): Promise<{ result: SnapshotBuildResult; nodes: A11yNode[]; rawText?: string }> {
    // Pass upstream's native depth flag so deep DOM subtrees are pruned at
    // capture time instead of being serialized and parsed locally.
    const args = ["snapshot", "-i"];
    if (opts.maxDepth !== undefined) args.push("--depth", String(opts.maxDepth));
    const env = await this.call(args, target);
    const raw = findField(env, ["nodes", "snapshot", "tree", "elements", "text", "content"]);
    const rawText = typeof raw === "string" ? raw : undefined;
    const rootMeta = rawText !== undefined ? extractRootWebAreaMeta(rawText) : undefined;
    const title = str(findField(env, ["title"])) ?? rootMeta?.title ?? "";
    const url = str(findField(env, ["url"])) ?? rootMeta?.url ?? "";
    assertNoPageChallenge(
      { target: this.targetUri(target), url, title },
      { title, url, text: rawText }
    );
    const nodes = nodesFromAny(raw);
    return {
      result: buildSnapshot(nodes, opts),
      nodes,
      ...(typeof raw === "string" ? { rawText: raw } : {})
    };
  }

  private explicitPageMeta(env: Record<string, unknown>, target?: BrowserTarget, fallbackUrl?: string): void {
    const data = isRecord(env.data) ? env.data : undefined;
    const title = str(env.title) ?? str(data?.title) ?? "";
    const url = str(env.url) ?? str(data?.url) ?? fallbackUrl ?? "";
    assertNoPageChallenge(
      { target: this.targetUri(target), url, title },
      { title, url }
    );
  }

  private tabIdFrom(payload: Record<string, unknown>, env: Record<string, unknown>): string | undefined {
    const nested = isRecord(payload.tab) ? payload.tab : payload;
    return str(nested.tabId) ?? str(nested.id) ?? str(nested.targetId) ?? str(findField(env, ["tabId"]));
  }

  /** Open a new tab (and optionally load a URL) without selecting the old target tab. */
  private async openTab(target: BrowserTarget, req: ActRequest): Promise<ActResult> {
    const url = typeof req.url === "string" && req.url.trim() !== "" ? req.url.trim() : undefined;
    const env = await this.invoke(url !== undefined ? ["tab", "new", url] : ["tab", "new"]);
    const payload = isRecord(env.data) ? env.data : env;
    let tabId = this.tabIdFrom(payload, env);
    let resolvedUrl = str(payload.url) ?? url ?? "about:blank";
    if (tabId === undefined) {
      const listEnv = await this.invoke(["tab", "list"]);
      const raw = findField(listEnv, ["tabs", "pages"]) ?? listEnv.data ?? listEnv;
      const tabs = (Array.isArray(raw) ? raw : []).filter(isRecord);
      const matched = [...tabs].reverse().find((tab) => url === undefined || str(tab.url) === url);
      const chosen = matched ?? tabs[tabs.length - 1];
      if (chosen !== undefined) {
        tabId = str(chosen.id) ?? str(chosen.tabId) ?? str(chosen.targetId) ?? str(chosen.pageId);
        resolvedUrl = str(chosen.url) ?? resolvedUrl;
      }
    }
    if (tabId === undefined) {
      throw new AnyError("internal_error", "agent-browser tab new returned no tab id.");
    }
    this.explicitPageMeta(env, { surface: "browser", browser: this.opts.browser, tabId }, resolvedUrl);
    // `tab new` may activate the new tab; force the next command to re-sync.
    this.selectedTabId = undefined;
    return {
      kind: req.kind,
      sideEffectDelivered: "yes",
      message: `agent-browser opened tab ${tabId}`,
      data: { upstream: "agent-browser", tool: "tab", tabId, target: `browser:${this.opts.browser}:${tabId}`, url: resolvedUrl }
    };
  }

  private async closeTab(target: BrowserTarget, req: ActRequest): Promise<ActResult> {
    const rawTabId = target.tabId;
    if (rawTabId === undefined || rawTabId.trim() === "") {
      throw new AnyError("invalid_argument", 'act "tab-close" requires a tab target such as browser:chrome:t2', {
        hint: "Pass the tab id returned by tab-open or listed by targets."
      });
    }
    const tabId = this.tabRef(rawTabId);
    const env = await this.invoke(["tab", "close", tabId]);
    this.selectedTabId = undefined;
    this.explicitPageMeta(env, target);
    return {
      kind: req.kind,
      sideEffectDelivered: "yes",
      message: `agent-browser closed tab ${tabId}`,
      data: { upstream: "agent-browser", tool: "tab", closed: true, tabId }
    };
  }

  private async evalScript(target: BrowserTarget, req: ActRequest): Promise<ActResult> {
    const expression = req.expression ?? req.text;
    if (typeof expression !== "string" || expression.trim() === "") {
      throw new AnyError("invalid_argument", 'act "eval" requires "expression"', {
        hint: 'Example: act browser:chrome:1 eval --expression "document.title"'
      });
    }
    // Pass the script as base64 (`eval -b`) so quotes, newlines and flag-shaped
    // expressions reach the CLI intact without shell escaping.
    const encoded = Buffer.from(expression, "utf8").toString("base64");
    const env = await this.call(["eval", "-b", encoded], target);
    const payload = isRecord(env.data) ? env.data : env;
    this.explicitPageMeta(env, target);
    let value: unknown;
    if (Object.prototype.hasOwnProperty.call(payload, "unserializable") && payload.unserializable !== undefined) {
      value = payload.unserializable;
    } else if (Object.prototype.hasOwnProperty.call(payload, "result")) {
      value = payload.result;
    } else if (Object.prototype.hasOwnProperty.call(payload, "value")) {
      value = payload.value;
    }
    return {
      kind: req.kind,
      sideEffectDelivered: "yes",
      message: "agent-browser eval completed",
      data: { upstream: "agent-browser", tool: "eval", value: value ?? null }
    };
  }

  private async uploadFiles(
    target: BrowserTarget,
    req: ActRequest,
    upstreamRef: string | undefined,
    state?: { previousText?: string }
  ): Promise<BrowserActResult> {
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
    const uploadTarget = upstreamRef ?? req.selector;
    if (uploadTarget === undefined || uploadTarget.trim() === "") {
      throw new AnyError("invalid_argument", 'act "upload" requires --ref or --selector', {
        hint: "Pass the @eN ref of a file input or a CSS selector."
      });
    }
    const env = await this.call(["upload", "--", uploadTarget, ...paths], target, undefined, { observe: true });
    this.explicitPageMeta(env, target);
    const base: ActResult = {
      kind: req.kind,
      ...(req.ref !== undefined ? { ref: req.ref } : {}),
      sideEffectDelivered: "yes",
      message: "agent-browser upload completed",
      data: { upstream: "agent-browser", tool: "upload", paths }
    };
    const observation = observationOf(env);
    if (observation !== undefined) {
      const post = observationPostSnapshot(observation, state?.previousText);
      const title = str(findField(env, ["title"])) ?? "";
      const url = str(findField(env, ["url"])) ?? "";
      if (post.rawText !== undefined) {
        const rootMeta = extractRootWebAreaMeta(post.rawText);
        const postTitle = title !== "" ? title : (rootMeta?.title ?? "");
        const postUrl = url !== "" ? url : (rootMeta?.url ?? "");
        assertNoPageChallenge(
          { target: this.targetUri(target), url: postUrl, title: postTitle },
          { title: postTitle, url: postUrl, text: post.rawText }
        );
      }
      return applyPostSnapshot(base, post);
    }
    return base;
  }

  async act(
    target: BrowserTarget,
    req: ActRequest,
    upstreamRef: string | undefined,
    state?: { previousText?: string; targetNodeEditable?: boolean; targetNodeRole?: string }
  ): Promise<BrowserActResult> {
    const selector = typeof req.selector === "string" && req.selector.trim() !== "" ? req.selector.trim() : undefined;
    const ref = upstreamRef ?? (req.ref !== undefined ? req.ref.replace(/^@/, "") : undefined) ?? selector;
    const requireRef = (): string => {
      if (ref === undefined) {
        throw new AnyError("invalid_argument", `act "${req.kind}" requires --ref from the latest snapshot or --selector <css>.`, {
          hint: "Run snapshot first and pass one of its @eN refs, or pass --selector '<css>'."
        });
      }
      return ref;
    };
    let args: string[];
    switch (req.kind) {
      case "click":
        args = ["click", requireRef()];
        break;
      case "dblclick":
        args = ["dblclick", requireRef()];
        break;
      case "right-click":
        args = ["click", requireRef(), "--button", "right"];
        break;
      case "fill":
        args = ["fill", requireRef(), "--", req.text ?? ""];
        break;
      case "type":
        args = ["type", requireRef(), "--", req.text ?? ""];
        break;
      case "select":
        args = ["select", requireRef(), "--", req.text ?? ""];
        break;
      case "check":
        args = ["check", requireRef()];
        break;
      case "uncheck":
        args = ["uncheck", requireRef()];
        break;
      case "press":
      case "key": {
        const key = req.key ?? req.text;
        if (key === undefined) throw new AnyError("invalid_argument", `act "${req.kind}" requires --key.`);
        args = ["press", key];
        break;
      }
      case "scroll":
        args = ["scroll", req.direction ?? "down", String(req.amount ?? 500)];
        break;
      case "navigate":
      case "goto":
      case "open": {
        const url = req.url ?? req.text;
        if (url === undefined) throw new AnyError("invalid_argument", `act "${req.kind}" requires --url.`);
        args = ["open", url];
        break;
      }
      case "focus":
        args = ["focus", requireRef()];
        break;
      case "hover":
        args = ["hover", requireRef()];
        break;
      case "tab-open":
        return this.openTab(target, req);
      case "tab-close":
        return this.closeTab(target, req);
      case "eval":
        return this.evalScript(target, req);
      case "upload":
        return this.uploadFiles(target, req, upstreamRef, state);
      default:
        throw new AnyError("unsupported_capability", `Action kind "${req.kind}" is not mapped to agent-browser.`, {
          hint: "Use click, right-click, type, fill, press, key, scroll, navigate, goto, open, focus, hover, tab-open, tab-close, eval or upload."
        });
    }
    const observe = OBSERVE_ACT_KINDS.has(req.kind);
    const env = await this.call(args, target, undefined, { observe });
    const observation = observe ? observationOf(env) : undefined;
    const post = observation !== undefined ? observationPostSnapshot(observation, state?.previousText) : undefined;
    const rootMeta = post?.rawText !== undefined ? extractRootWebAreaMeta(post.rawText) : undefined;
    const title = str(findField(env, ["title"])) ?? rootMeta?.title ?? "";
    const url = str(findField(env, ["url"])) ?? rootMeta?.url ?? "";
    assertNoPageChallenge(
      { target: this.targetUri(target), url, title },
      { title, url, text: post?.rawText }
    );
    const base: ActResult = {
      kind: req.kind,
      sideEffectDelivered: "yes",
      message: `agent-browser ${args[0]} completed`,
      data: { upstream: "agent-browser", tool: args[0] },
      ...(req.ref !== undefined ? { ref: req.ref } : {})
    };
    if (post === undefined) return base;
    return applyPostSnapshot(base, post);
  }

  async wait(target: BrowserTarget, req: WaitRequest, clock: WaitClock): Promise<WaitResult> {
    const conditions = waitConditions(req);
    if (conditions.length === 0) throw new AnyError("invalid_argument", "wait requires at least one of: text, gone, enabled");
    if (req.text !== undefined && req.gone === undefined && req.enabled === undefined) {
      const start = clock.now();
      const args = ["wait", "--text", req.text];
      if (req.timeoutMs !== undefined) args.push("--timeout", String(req.timeoutMs));
      const timeout = req.timeoutMs !== undefined ? req.timeoutMs + 1_000 : undefined;
      await this.call(args, target, timeout);
      return { satisfied: true, elapsedMs: clock.now() - start, conditions, matched: { text: req.text } };
    }
    return waitForSnapshot(() => this.snapshot(target, { fullTree: true }).then((out) => out.result), req, clock);
  }

  async screenshot(target: BrowserTarget, req: ScreenshotRequest): Promise<ScreenshotResult> {
    const format = normalizeFormat(req.format);
    if (format === "webp") {
      throw new AnyError("unsupported_capability", "agent-browser screenshot supports png and jpeg only.", {
        hint: "Pass --format png or --format jpeg."
      });
    }
    const args = [
      "screenshot",
      ...(req.fullPage === true ? ["--full"] : []),
      ...(req.format !== undefined ? ["--screenshot-format", format] : [])
    ];
    const env = await this.call(args, target);
    const payload = isRecord(env.data) ? env.data : env;
    let base64 = str(findField(payload, ["data", "base64", "image", "screenshot"]));
    if (base64 === undefined) {
      const path = str(findField(payload, ["path", "file"]));
      if (path !== undefined) base64 = readFileSync(path).toString("base64");
    }
    if (base64 === undefined) throw new AnyError("internal_error", "agent-browser screenshot returned no image data.");
    base64 = stripDataUrl(base64);
    const detected = imageDimensions(base64);
    return {
      data: base64,
      mimeType: str(findField(payload, ["mimeType", "mime"])) ?? mimeForFormat(format),
      format,
      width: num(findField(payload, ["width"])) ?? detected.width,
      height: num(findField(payload, ["height"])) ?? detected.height
    };
  }
}
