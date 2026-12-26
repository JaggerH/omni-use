import {
  ACT_KINDS,
  HandlePinTable,
  INTERACTIVE_ROLES,
  AnyError,
  buildSnapshot,
  formatTarget,
  parseTarget,
  type A11yNode,
  type ActRequest,
  type ActResult,
  type DesktopTarget,
  type DriverCapabilities,
  type DriverTargetInfo,
  type HandlePin,
  type HandlePinInput,
  type HandlePinTableStats,
  type AnyDriver,
  type ParsedTarget,
  type ScreenshotRequest,
  type ScreenshotResult,
  type SnapshotBuildResult,
  type SnapshotRequestOptions,
  type SnapshotState,
  type WaitRequest,
  type WaitResult
} from "@any-use/core";
import {
  DESKTOP_INSTALL_HINTS,
  UNSUPPORTED_ENGINE_HINT,
  backgroundUnavailableError,
  classifyActFocusTier,
  detectDesktopBackend,
  normalizeDesktopPlatform,
  parseActCoordinates,
  unsupportedDesktopEngineError,
  type DesktopBackend,
  type DesktopBackendKind,
  type DesktopPlatform,
  type DesktopPermissions,
  type DesktopSnapshotOptions,
  type ExecCommandFn,
  type ScreenshotFileReader,
  type WinForegroundHelper
} from "./backend.js";

export const SUPPORTED_DESKTOP_ACTIONS = [
  "click",
  "right-click",
  "type",
  "fill",
  "press",
  "key",
  "scroll",
  "focus",
  "open"
] as const;

export interface DesktopDriverCapabilities extends DriverCapabilities {
  platform: DesktopPlatform;
  backend: DesktopBackendKind | "none";
  installed: boolean;
  permissions: DesktopPermissions & Record<string, boolean>;
  actions: string[];
  installHints?: string[];
}

export interface DesktopA11yDriverOptions {
  /** Inject a ready backend (tests or M5 composition); otherwise auto-detect one. */
  backend?: DesktopBackend;
  /** Injectable command runner forwarded to backend auto-detection. */
  exec?: ExecCommandFn;
  platform?: NodeJS.Platform | string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  now?: () => number;
  defaultWaitTimeoutMs?: number;
  defaultPollIntervalMs?: number;
  /** Injectable reader for upstream screenshot paths (forwarded to backend auto-detection). */
  readFile?: ScreenshotFileReader;
  /** Injectable Windows foreground helper (forwarded to backend auto-detection). */
  winForegroundHelper?: WinForegroundHelper;
  /** Settle delay after the Windows foreground helper (forwarded to backend auto-detection). */
  winForegroundSettleMs?: number;
  /** Permission-probe cache TTL in ms (default 60000; 0 disables caching). */
  permissionCacheTtlMs?: number;
}

interface StoredSnapshot {
  state: SnapshotState;
  refNodes: Map<string, A11yNode>;
  options?: Pick<SnapshotRequestOptions, "interactive" | "query" | "maxNodes" | "maxDepth">;
}

const DESTRUCTIVE_CONTROL_NAME_RE = /\b(delete|remove|erase|drop|clear|reset|uninstall|logout|sign\s*out|pay|purchase|buy|checkout|submit|send|confirm)\b/i;

const SAFE_STALE_REF_RECOVERY_KINDS: ReadonlySet<string> = new Set([
  "click",
  "right-click",
  "fill",
  "type",
  "hover",
  "focus"
]);

const REF_PATTERN = new RegExp("^@?e[0-9]+$");

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function normalizeRef(ref: string): string {
  const trimmed = ref.trim();
  if (!REF_PATTERN.test(trimmed)) {
    throw new AnyError("invalid_argument", `Invalid ref "${ref}"`, {
      hint: "Refs come from snapshot output and look like @e1, @e2, ..."
    });
  }
  return trimmed.startsWith("@") ? trimmed : `@${trimmed}`;
}

function requireDesktopTarget(target: ParsedTarget): DesktopTarget {
  if (target.surface !== "desktop") {
    throw new AnyError("invalid_argument", `Desktop driver cannot handle ${target.surface} target`, {
      hint: "Use desktop:app/<name> or desktop:window/<id>."
    });
  }
  return target;
}

function nodeIsInteractive(node: A11yNode): boolean {
  if (typeof node.interactive === "boolean") return node.interactive;
  return INTERACTIVE_ROLES.has(node.role.toLowerCase());
}

/** Mirror core buildSnapshot's pre-order ref assignment so refs map to live nodes. */
function collectInteractiveRefs(nodes: A11yNode[]): Map<string, A11yNode> {
  const map = new Map<string, A11yNode>();
  let counter = 0;
  const walk = (list: A11yNode[]): void => {
    for (const node of list) {
      if (nodeIsInteractive(node)) {
        counter += 1;
        map.set(`@e${counter}`, node);
      }
      if (node.children !== undefined && node.children.length > 0) walk(node.children);
    }
  };
  walk(nodes);
  return map;
}

function handlePinsForDesktop(
  result: SnapshotBuildResult,
  refNodes: Map<string, A11yNode>
): HandlePinInput[] {
  const pins: HandlePinInput[] = [];
  for (const entry of result.state.entries) {
    if (entry.ref === undefined) continue;
    const node = refNodes.get(entry.ref);
    const key = entry.key ?? node?.key;
    const pin: HandlePinInput = { ref: entry.ref, role: entry.role };
    if (key !== undefined) {
      pin.key = key;
      pin.uid = key;
      const match = /^cli-index-(\d+)$/.exec(key) ?? /^(\d+)$/.exec(key);
      if (match !== null) pin.index = Number.parseInt(match[1] as string, 10);
    }
    const rect = entry.rect ?? node?.rect;
    if (rect !== undefined) pin.rect = { ...rect };
    const name = entry.name ?? node?.name;
    if (name !== undefined) pin.name = name;
    pins.push(pin);
  }
  return pins;
}

function collectAllNodes(nodes: A11yNode[], out: A11yNode[] = []): A11yNode[] {
  for (const node of nodes) {
    out.push(node);
    if (node.children !== undefined && node.children.length > 0) collectAllNodes(node.children, out);
  }
  return out;
}

function findNodeByKey(nodes: A11yNode[], key: string): A11yNode | undefined {
  for (const node of nodes) {
    if (node.key === key) return node;
    if (node.children !== undefined && node.children.length > 0) {
      const found = findNodeByKey(node.children, key);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

/**
 * Desktop accessibility driver implementing AnyDriver for
 * `desktop:app/<name>` and `desktop:window/<id>` targets.
 *
 * Background-first: it is a thin wrapper over official upstream desktop
 * engines (agent-desktop, orca computer, open-computer-use). Actions that
 * genuinely need foreground coordinates/input fail with `background_unavailable`
 * unless the caller explicitly passes `foreground: true`.
 */
export class DesktopA11yDriver implements AnyDriver {
  readonly surface = "desktop" as const;
  readonly name = "desktop-a11y";
  private readonly options: DesktopA11yDriverOptions;
  private backendPromise?: Promise<DesktopBackend | null>;
  private backendUnsubscriber?: () => void;
  private subscribedBackend?: DesktopBackend;
  private readonly lastSnapshots = new Map<string, StoredSnapshot>();
  private readonly handles = new HandlePinTable(256);
  private targetChangeListeners = new Set<(target?: string) => void>();
  private readonly now: () => number;

  constructor(options: DesktopA11yDriverOptions = {}) {
    this.options = options;
    this.now = options.now ?? (() => Date.now());
  }

  private getPlatform(): DesktopPlatform {
    return normalizeDesktopPlatform(this.options.platform ?? process.platform);
  }

  private async getBackend(): Promise<DesktopBackend | null> {
    if (this.backendPromise === undefined) {
      if (this.options.backend !== undefined) {
        this.backendPromise = Promise.resolve(this.options.backend);
      } else {
        const pending = detectDesktopBackend({
          ...(this.options.exec !== undefined ? { exec: this.options.exec } : {}),
          ...(this.options.platform !== undefined ? { platform: this.options.platform } : {}),
          ...(this.options.env !== undefined ? { env: this.options.env } : {}),
          ...(this.options.timeoutMs !== undefined ? { timeoutMs: this.options.timeoutMs } : {}),
          ...(this.options.readFile !== undefined ? { readFile: this.options.readFile } : {}),
          ...(this.options.winForegroundHelper !== undefined ? { winForegroundHelper: this.options.winForegroundHelper } : {}),
          ...(this.options.winForegroundSettleMs !== undefined ? { winForegroundSettleMs: this.options.winForegroundSettleMs } : {}),
          ...(this.options.permissionCacheTtlMs !== undefined ? { permissionCacheTtlMs: this.options.permissionCacheTtlMs } : {}),
          ...(this.options.now !== undefined ? { now: this.options.now } : {})
        }).then(
          (detected) => {
            if (detected === null && this.backendPromise === pending) {
              this.backendPromise = undefined;
            }
            return detected;
          },
          (error) => {
            if (this.backendPromise === pending) {
              this.backendPromise = undefined;
            }
            throw error;
          }
        );
        this.backendPromise = pending;
      }
    }
    const backend = await this.backendPromise;
    if (
      backend !== null &&
      backend !== this.subscribedBackend &&
      typeof backend.onTargetChange === "function"
    ) {
      this.backendUnsubscriber?.();
      this.subscribedBackend = backend;
      this.backendUnsubscriber = backend.onTargetChange((target) => {
        for (const listener of this.targetChangeListeners) {
          try {
            listener(target);
          } catch {
            /* isolate listeners */
          }
        }
      });
    }
    return backend;
  }

  private async requireBackend(): Promise<DesktopBackend> {
    const backend = await this.getBackend();
    if (backend === null) throw unsupportedDesktopEngineError();
    return backend;
  }

  /** Expose the resolved backend kind (mainly for capability reporting/tests). */
  async backendInfo(): Promise<{
    kind: DesktopBackendKind | "none";
    platform: DesktopPlatform;
    installed: boolean;
  }> {
    const backend = await this.getBackend();
    return {
      kind: backend?.kind ?? "none",
      platform: backend?.platform ?? this.getPlatform(),
      installed: backend !== null
    };
  }

  async capabilities(): Promise<DesktopDriverCapabilities> {
    const backend = await this.getBackend();
    if (backend === null) {
      const platform = this.getPlatform();
      return {
        snapshot: false,
        act: false,
        wait: false,
        screenshot: false,
        targets: false,
        actions: [...SUPPORTED_DESKTOP_ACTIONS],
        permissions: { accessibility: false, screenRecording: false },
        platform,
        backend: "none",
        installed: false,
        installHints: [...DESKTOP_INSTALL_HINTS],
        notes: `No official desktop engine installed. ${UNSUPPORTED_ENGINE_HINT} ${DESKTOP_INSTALL_HINTS.join(" ")}`
      };
    }
    const permissions = await backend.permissions();
    return {
      snapshot: true,
      act: true,
      wait: true,
      screenshot: true,
      targets: true,
      actions: [...SUPPORTED_DESKTOP_ACTIONS],
      permissions: {
        accessibility: permissions.accessibility,
        screenRecording: permissions.screenRecording
      },
      platform: backend.platform,
      backend: backend.kind,
      installed: true,
      installHints: [...DESKTOP_INSTALL_HINTS],
      notes: `Official desktop engine (${backend.kind}) on ${backend.platform} (bundled engines ship inside any-use); background-first with explicit foreground opt-in.`
    };
  }

  async targets(): Promise<DriverTargetInfo[]> {
    const backend = await this.requireBackend();
    const listing = await backend.targets();
    return listing.map((info) => {
      const canonical = formatTarget(parseTarget(info.target));
      return {
        ...info,
        target: canonical,
        surface: "desktop" as const,
        meta: { ...(info.meta ?? {}), backend: info.meta?.backend ?? backend.kind }
      };
    });
  }

  restoreSnapshotState(
    target: ParsedTarget,
    opts: SnapshotRequestOptions,
    result: SnapshotBuildResult
  ): void {
    const desktop = requireDesktopTarget(target);
    const canonical = formatTarget(desktop);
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
    this.lastSnapshots.set(canonical, {
      state: result.state,
      refNodes,
      options: {
        interactive: opts.interactive,
        query: opts.query,
        maxNodes: opts.maxNodes,
        maxDepth: opts.maxDepth
      }
    });
    this.handles.replace(canonical, handlePinsForDesktop(result, refNodes));
  }

  async snapshot(target: ParsedTarget, opts: SnapshotRequestOptions = {}): Promise<SnapshotBuildResult> {
    const desktop = requireDesktopTarget(target);
    const backend = await this.requireBackend();
    let backendOpts: DesktopSnapshotOptions = opts;
    if (opts.rootRef !== undefined && opts.rootRef.trim() !== "") {
      const canonical = formatTarget(desktop);
      const normalized = normalizeRef(opts.rootRef);
      const stored = this.lastSnapshots.get(canonical);
      if (stored === undefined) {
        throw new AnyError("stale_ref", `No snapshot has been taken for ${canonical}; cannot resolve root ${normalized}.`, {
          retryable: true,
          hint: "Run snapshot first and use one of its returned @eN refs as rootRef."
        });
      }
      const entry = stored.state.entries.find((item) => item.ref === normalized);
      const node = stored.refNodes.get(normalized);
      const key = entry?.key ?? node?.key;
      if (entry === undefined || node === undefined || key === undefined) {
        throw new AnyError("stale_ref", `Ref ${normalized} is not present in the latest snapshot for ${canonical}.`, {
          retryable: true,
          hint: "Take a fresh snapshot and pass one of its current @eN refs as rootRef."
        });
      }
      const match = /^cli-index-(\d+)$/.exec(key);
      if (match === null) {
        throw new AnyError("stale_ref", `Ref ${normalized} cannot be used as a subtree root for ${canonical}.`, {
          retryable: true,
          hint: "Use a ref from an Orca snapshot whose element index is cli-index-N."
        });
      }
      backendOpts = { ...opts, rootRef: normalized, rootElementIndex: Number(match[1]) };
    }
    const nodes = await backend.snapshot(desktop, backendOpts);
    const result = buildSnapshot(nodes, {
      interactive: opts.interactive,
      query: opts.query,
      maxNodes: opts.maxNodes,
      maxDepth: opts.maxDepth,
      previous: opts.fullTree === true ? undefined : opts.previous
    });
    const refNodes = collectInteractiveRefs(nodes);
    const canonical = formatTarget(desktop);
    this.lastSnapshots.set(canonical, {
      state: result.state,
      refNodes,
      options: {
        interactive: opts.interactive,
        query: opts.query,
        maxNodes: opts.maxNodes,
        maxDepth: opts.maxDepth
      }
    });
    this.handles.replace(canonical, handlePinsForDesktop(result, refNodes));
    return result;
  }

  private resolveTargetRef(
    desktop: DesktopTarget,
    req: ActRequest,
    required: boolean
  ): { ref: string; node: A11yNode; key?: string; index?: number } | undefined {
    if (req.ref === undefined || req.ref.trim() === "") {
      if (required) {
        throw new AnyError("invalid_argument", `"${req.kind}" requires "ref" (e.g. @e1 from snapshot)`, {
          hint: "Run snapshot, then pass the [ref=@eN] of the target element."
        });
      }
      return undefined;
    }
    const normalized = normalizeRef(req.ref);
    const canonical = formatTarget(desktop);
    const stored = this.lastSnapshots.get(canonical);
    const pinned = this.handles.get(canonical, normalized);
    if (stored === undefined && pinned === null) {
      throw new AnyError("stale_ref", `No snapshot has been taken for ${canonical}; cannot resolve ${normalized}.`, {
        retryable: true,
        hint: "Run snapshot first and use the returned @eN refs."
      });
    }
    let key = pinned?.key;
    let index = pinned?.index;
    let node = stored?.refNodes.get(normalized);
    if (pinned === null) {
      const entry = stored?.state.entries.find((item) => item.ref === normalized);
      if (entry === undefined) {
        throw new AnyError("stale_ref", `Ref ${normalized} is not present in the latest snapshot for ${canonical}.`, {
          retryable: true,
          hint: "Take a fresh snapshot and use its current @eN refs."
        });
      }
      key = entry.key ?? node?.key;
      if (key !== undefined) {
        const match = /^cli-index-(\d+)$/.exec(key);
        if (match !== null) index = Number.parseInt(match[1] as string, 10);
      }
    }
    if (node === undefined && pinned === null) {
      throw new AnyError(
        "stale_ref",
        `Element referenced by ${normalized} is no longer present in the current tree for ${canonical}.`,
        {
          retryable: true,
          hint: "Take a fresh snapshot to see the current tree."
        }
      );
    }
    if (node === undefined) {
      const pin = pinned as HandlePin;
      node = {
        role: pin.role,
        ...(pin.name !== undefined ? { name: pin.name } : {}),
        ...(pin.key !== undefined ? { key: pin.key } : {}),
        ...(pin.rect !== undefined ? { rect: { ...pin.rect } } : {})
      };
    }
    if (key === undefined) key = node?.key;
    return {
      ref: normalized,
      node,
      ...(key !== undefined ? { key } : {}),
      ...(index !== undefined ? { index } : {})
    };
  }

  /** Subscribe to upstream-detected target changes (cache invalidation hints). */
  onTargetChange(listener: (target?: string) => void): () => void {
    this.targetChangeListeners.add(listener);
    return () => {
      this.targetChangeListeners.delete(listener);
    };
  }

  /** Diagnostics: bounded optimistic handle table footprint. */
  handleTableStats(): HandlePinTableStats {
    return this.handles.stats();
  }

  handleCountFor(target: ParsedTarget): number {
    return this.handles.sizeFor(formatTarget(requireDesktopTarget(target)));
  }

  /**
   * On an explicit upstream stale_ref/not_found with sideEffectDelivered:"no",
   * rescan once and retry only for a named, unique role+name control. Never
   * replays an action whose side effect may already have been delivered.
   */
  private async recoverStaleRef(
    desktop: DesktopTarget,
    backend: DesktopBackend,
    req: ActRequest,
    resolved: { ref: string; node: A11yNode; key?: string; index?: number } | undefined,
    error: unknown,
    previousContext: Record<string, unknown> | undefined
  ): Promise<{
    result: ActResult;
        context: { ref: string; node: A11yNode; key?: string; index?: number } | undefined;
    recovery: NonNullable<ActResult["recovery"]>;
  } | null> {
    if (!(error instanceof AnyError)) return null;
    if (error.code !== "stale_ref" && error.code !== "not_found") return null;
    if (error.sideEffectDelivered !== "no") return null;
    if (!req.ref || !SAFE_STALE_REF_RECOVERY_KINDS.has(req.kind)) return null;
    if (resolved === undefined) return null;
    const canonical = formatTarget(desktop);
    const normalizedRef = resolved.ref;
    const pinned = this.handles.get(canonical, normalizedRef);
    if (pinned === null || pinned.role === "" || pinned.name === undefined || pinned.name === "") return null;
    if (this.handles.countByRoleAndName(canonical, pinned.role, pinned.name) !== 1) return null;
    if (DESTRUCTIVE_CONTROL_NAME_RE.test(pinned.name)) return null;

    const stored = this.lastSnapshots.get(canonical);
    const options = stored?.options ?? {};
    const freshNodes = await backend.snapshot(desktop);
    const built = buildSnapshot(freshNodes, {
      ...options,
      ...(stored !== undefined ? { previous: stored.state } : {})
    });
    const freshRefNodes = collectInteractiveRefs(freshNodes);
    this.lastSnapshots.set(canonical, {
      state: built.state,
      refNodes: freshRefNodes,
      ...(stored?.options !== undefined ? { options: stored.options } : {})
    });
    this.handles.replace(canonical, handlePinsForDesktop(built, freshRefNodes));
    const next = this.handles.uniqueByRoleAndName(canonical, pinned.role, pinned.name);
    if (next === null) return null;
    const nextNode = freshRefNodes.get(next.ref) ?? {
      role: next.role,
      ...(next.name !== undefined ? { name: next.name } : {}),
      ...(next.key !== undefined ? { key: next.key } : {}),
      ...(next.rect !== undefined ? { rect: { ...next.rect } } : {})
    };
    const nextResolved: { ref: string; node: A11yNode; key?: string; index?: number } = {
      ref: next.ref,
      node: nextNode,
      ...((next.key ?? nextNode.key) !== undefined ? { key: next.key ?? nextNode.key } : {}),
      ...(next.index !== undefined ? { index: next.index } : {})
    };
    const retryReq: ActRequest = { ...req, ref: next.ref };
    const retryContext =
      retryReq.ref !== undefined
        ? {
            ref: retryReq.ref,
            ...((nextResolved.key ?? nextResolved.node.key) !== undefined
              ? { key: nextResolved.key ?? nextResolved.node.key }
              : {}),
            ...(nextResolved.index !== undefined ? { index: nextResolved.index } : {}),
            node: nextResolved.node
          }
        : undefined;
    void previousContext;
    const result = await backend.act(desktop, retryReq, retryContext);
    return {
      result: { ...result, ...(req.ref !== undefined ? { ref: req.ref } : {}) },
      context: retryContext,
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
    const started = this.now();
    const desktop = requireDesktopTarget(target);
    const backend = await this.requireBackend();
    const kind = req.kind;
    if (typeof kind !== "string" || kind.trim() === "") {
      throw new AnyError("invalid_argument", 'act requires a non-empty "kind"', {
        hint: `Supported desktop actions: ${SUPPORTED_DESKTOP_ACTIONS.join(", ")}`
      });
    }
    if (!(SUPPORTED_DESKTOP_ACTIONS as readonly string[]).includes(kind)) {
      if ((ACT_KINDS as readonly string[]).includes(kind)) {
        throw new AnyError("unsupported_capability", `Desktop driver does not support action kind "${kind}".`, {
          retryable: false,
          sideEffectDelivered: "no",
          hint: `Supported desktop actions: ${SUPPORTED_DESKTOP_ACTIONS.join(", ")}`
        });
      }
      throw new AnyError("invalid_argument", `Unsupported action kind "${kind}"`, {
        hint: `Supported desktop actions: ${SUPPORTED_DESKTOP_ACTIONS.join(", ")}`
      });
    }

    const coords = parseActCoordinates(req);
    const coordinateKind = kind === "click" || kind === "right-click" || kind === "scroll";
    const hasCoords = coordinateKind && coords !== undefined;
    let resolved: { ref: string; node: A11yNode; key?: string; index?: number } | undefined;
    switch (kind) {
      case "click":
      case "right-click":
        resolved = this.resolveTargetRef(desktop, req, !hasCoords);
        break;
      case "type": {
        if (req.text === undefined) {
          throw new AnyError("invalid_argument", '"type" requires "text"', {
            hint: 'Example: act desktop:app/Notes type --ref @e1 --text "hello"'
          });
        }
        if (req.text.length === 0) {
          throw new AnyError("invalid_argument", '"type" requires non-empty "text" (use "fill" to clear a field)');
        }
        resolved = this.resolveTargetRef(desktop, req, true);
        break;
      }
      case "fill": {
        if (req.text === undefined) {
          throw new AnyError("invalid_argument", '"fill" requires "text"', {
            hint: 'Example: act desktop:app/Notes fill --ref @e1 --text "hello"'
          });
        }
        resolved = this.resolveTargetRef(desktop, req, true);
        break;
      }
      case "press":
      case "key": {
        const keyName = (req.key ?? req.text ?? "").trim();
        if (keyName === "") {
          throw new AnyError("invalid_argument", `${kind} requires "key" (e.g. Enter, Tab, Escape)`, {
            hint: `Example: act desktop:app/Notes ${kind} --key Enter`
          });
        }
        resolved = this.resolveTargetRef(desktop, req, false);
        break;
      }
      case "scroll": {
        const direction = req.direction ?? "down";
        if (direction !== "up" && direction !== "down" && direction !== "left" && direction !== "right") {
          throw new AnyError("invalid_argument", `Invalid scroll direction "${String(direction)}"`, {
            hint: "Use one of: up, down, left, right"
          });
        }
        const amount = req.amount ?? 300;
        if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) {
          throw new AnyError("invalid_argument", `Scroll amount must be a positive number, got ${String(amount)}`);
        }
        resolved = this.resolveTargetRef(desktop, req, false);
        break;
      }
      case "focus":
      case "open":
        resolved = this.resolveTargetRef(desktop, req, false);
        break;
      default:
        break;
    }

    const backendReq: ActRequest =
      resolved !== undefined ? { ...req, ref: resolved.ref } : { ...req };
    const contextFor = (
      entry: { ref: string; node: A11yNode; key?: string; index?: number } | undefined
    ) =>
      entry !== undefined
        ? {
            ref: entry.ref,
            ...((entry.key ?? entry.node.key) !== undefined ? { key: entry.key ?? entry.node.key } : {}),
            ...(entry.index !== undefined ? { index: entry.index } : {}),
            node: entry.node
          }
        : undefined;
    let context = contextFor(resolved);
    const focusTier = classifyActFocusTier(kind, resolved !== undefined, resolved === undefined && hasCoords);
    if (focusTier === "foreground" && req.foreground !== true) {
      throw backgroundUnavailableError();
    }
    let backendResult: ActResult & { postSnapshotNodes?: A11yNode[] };
    let recovery: ActResult["recovery"] | undefined;
    try {
      backendResult = await backend.act(desktop, backendReq, context) as ActResult & { postSnapshotNodes?: A11yNode[] };
    } catch (error) {
      const recovered = await this.recoverStaleRef(desktop, backend, req, resolved, error, context);
      if (recovered === null) throw error;
      backendResult = recovered.result as ActResult & { postSnapshotNodes?: A11yNode[] };
      recovery = recovered.recovery;
      context = recovered.context;
    }
    const { postSnapshotNodes, ...publicResult } = backendResult;
    let result: ActResult = {
      ...publicResult,
      ...(recovery !== undefined ? { recovery } : {})
    };
    // A usable post-action tree refreshes the ref table and diff baseline with
    // zero extra snapshot round-trips. "No change" leaves the old refs intact.
    if (postSnapshotNodes !== undefined && postSnapshotNodes.length > 0) {
      const canonical = formatTarget(desktop);
      const stored = this.lastSnapshots.get(canonical);
      const options = stored?.options ?? {};
      const snapshot = buildSnapshot(postSnapshotNodes, {
        ...options,
        ...(stored !== undefined ? { previous: stored.state } : {})
      });
      const nextRefNodes = collectInteractiveRefs(postSnapshotNodes);
      this.lastSnapshots.set(canonical, {
        state: snapshot.state,
        refNodes: nextRefNodes,
        ...(stored?.options !== undefined ? { options: stored.options } : {})
      });
      this.handles.replace(canonical, handlePinsForDesktop(snapshot, nextRefNodes));
      result = { ...result, snapshot };
    }
    const total = Math.max(0, this.now() - started);
    const upstream = result.timingsMs?.upstream ?? result.timingsMs?.total;
    return {
      ...result,
      timingsMs: { total, ...(upstream !== undefined ? { upstream } : {}) }
    };
  }

  onSessionRelease(target: ParsedTarget): void {
    if (target.surface !== "desktop") return;
    const canonical = formatTarget(target);
    this.lastSnapshots.delete(canonical);
    this.handles.invalidate(canonical);
  }

  async wait(target: ParsedTarget, req: WaitRequest): Promise<WaitResult> {
    const desktop = requireDesktopTarget(target);
    const backend = await this.requireBackend();
    const hasText = req.text !== undefined;
    const hasGone = req.gone !== undefined;
    const hasEnabled = req.enabled !== undefined;
    if (!hasText && !hasGone && !hasEnabled) {
      throw new AnyError("invalid_argument", "wait requires at least one of: text, gone, enabled", {
        hint: 'Example: wait desktop:app/Notes --text "Saved" --timeout 3000'
      });
    }
    if (hasText && req.text === "") throw new AnyError("invalid_argument", 'wait "text" must be non-empty');
    if (hasGone && req.gone === "") throw new AnyError("invalid_argument", 'wait "gone" must be non-empty');
    if (hasEnabled && req.enabled === "") throw new AnyError("invalid_argument", 'wait "enabled" must be non-empty');
    const timeoutMs = req.timeoutMs ?? this.options.defaultWaitTimeoutMs ?? 5000;
    if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
      throw new AnyError("invalid_argument", `timeoutMs must be a number >= 0, got ${String(timeoutMs)}`);
    }
    const pollIntervalMs = req.pollIntervalMs ?? this.options.defaultPollIntervalMs ?? 25;
    if (typeof pollIntervalMs !== "number" || !Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
      throw new AnyError("invalid_argument", `pollIntervalMs must be a number > 0, got ${String(pollIntervalMs)}`);
    }

    const canonical = formatTarget(desktop);
    const conditions: string[] = [];
    if (hasText) conditions.push(`text=${JSON.stringify(req.text)}`);
    if (hasGone) conditions.push(`gone=${JSON.stringify(req.gone)}`);
    if (hasEnabled) conditions.push(`enabled=${JSON.stringify(req.enabled)}`);

    let enabledRef: { ref: string; key?: string } | undefined;
    if (hasEnabled && REF_PATTERN.test((req.enabled as string).trim())) {
      const normalized = normalizeRef(req.enabled as string);
      const stored = this.lastSnapshots.get(canonical);
      if (stored === undefined) {
        throw new AnyError("stale_ref", `No snapshot has been taken for ${canonical}; cannot resolve ${normalized}.`, {
          retryable: true,
          hint: "Run snapshot first."
        });
      }
      const entry = stored.state.entries.find((item) => item.ref === normalized);
      if (entry === undefined) {
        throw new AnyError("stale_ref", `Ref ${normalized} is not present in the latest snapshot for ${canonical}.`, {
          retryable: true,
          hint: "Take a fresh snapshot and retry."
        });
      }
      const node = stored.refNodes.get(normalized);
      const key = entry.key ?? node?.key;
      enabledRef = { ref: normalized, ...(key !== undefined ? { key } : {}) };
    }

    const started = this.now();
    const deadline = started + timeoutMs;
    for (;;) {
      const nodes = await backend.snapshot(desktop);
      const treeText = buildSnapshot(nodes, {}).text.toLowerCase();
      const matched: NonNullable<WaitResult["matched"]> = {};
      let ok = true;

      if (hasText) {
        const wanted = (req.text as string).toLowerCase();
        if (treeText.includes(wanted)) matched.text = req.text;
        else ok = false;
      }
      if (hasGone) {
        const wanted = (req.gone as string).toLowerCase();
        if (!treeText.includes(wanted)) matched.gone = req.gone;
        else ok = false;
      }
      if (hasEnabled) {
        const enabledValue = req.enabled as string;
        if (enabledRef !== undefined) {
          let node = enabledRef.key !== undefined ? findNodeByKey(nodes, enabledRef.key) : undefined;
          if (node === undefined) node = collectInteractiveRefs(nodes).get(enabledRef.ref);
          const enabled = node !== undefined && node.disabled !== true && nodeIsInteractive(node);
          if (enabled) {
            matched.enabledRef = enabledRef.ref;
            const key = enabledRef.key ?? node?.key;
            if (key !== undefined) matched.enabledKey = key;
          } else {
            ok = false;
          }
        } else {
          const lowered = enabledValue.toLowerCase();
          let matchedKey: string | undefined;
          for (const node of collectAllNodes(nodes)) {
            if (!nodeIsInteractive(node) || node.disabled === true) continue;
            const haystack = `${node.role} ${node.name ?? ""} ${String(node.value ?? "")}`.toLowerCase();
            if (haystack.includes(lowered)) {
              matchedKey = node.key ?? node.name ?? node.role;
              break;
            }
          }
          if (matchedKey !== undefined) {
            matched.enabledKey = matchedKey;
            matched.enabledRef = enabledValue;
          } else {
            ok = false;
          }
        }
      }

      const now = this.now();
      if (ok) {
        return { satisfied: true, elapsedMs: Math.max(0, now - started), conditions, matched };
      }
      if (now >= deadline) {
        throw new AnyError(
          "wait_timeout",
          `Timed out after ${timeoutMs}ms waiting for ${conditions.join(" and ")}.`,
          {
            retryable: true,
            sideEffectDelivered: "no",
            hint: "Take a fresh snapshot to inspect the current state, or increase timeoutMs."
          }
        );
      }
      const remaining = deadline - now;
      await sleep(Math.max(1, Math.min(pollIntervalMs, remaining)));
    }
  }

  async screenshot(target: ParsedTarget, req: ScreenshotRequest = {}): Promise<ScreenshotResult> {
    const desktop = requireDesktopTarget(target);
    const format = req.format ?? "png";
    if (format !== "png" && format !== "jpeg" && format !== "webp") {
      throw new AnyError("invalid_argument", `Unsupported screenshot format "${String(format)}"`, {
        hint: "Use one of: png, jpeg, webp"
      });
    }
    const backend = await this.requireBackend();
    return backend.screenshot(desktop, { ...req, format });
  }

  async close(): Promise<void> {
    try { this.backendUnsubscriber?.(); } catch { /* ignore */ }
    this.backendUnsubscriber = undefined;
    this.subscribedBackend = undefined;
    if (this.backendPromise === undefined) {
      if (this.options.backend?.close !== undefined) await this.options.backend.close();
      return;
    }
    try {
      const backend = await this.backendPromise;
      if (backend !== null && backend.close !== undefined) await backend.close();
    } finally {
      this.backendPromise = undefined;
      this.lastSnapshots.clear();
      this.handles.clear();
      this.targetChangeListeners.clear();
    }
  }
}
