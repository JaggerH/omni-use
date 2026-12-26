import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { AnyError, parseTarget } from "@any-use/core";
import {
  BROWSER_INSTALL_HINT,
  BrowserDriver,
  type ExecCommandFn,
  type ExecCommandResult,
  type McpToolCaller,
  type McpToolResult
} from "../src/index.js";

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

interface ExecHarness {
  exec: ExecCommandFn;
  calls: string[][];
}

function ok(stdout: unknown): ExecCommandResult {
  return { stdout: JSON.stringify(stdout), stderr: "", exitCode: 0 };
}

function makeExec(handler: (args: string[]) => unknown): ExecHarness {
  const calls: string[][] = [];
  const exec: ExecCommandFn = async (command, args) => {
    calls.push([command, ...args]);
    if (command === "npx") return { stdout: "", stderr: "not installed", exitCode: 1 };
    if (args[0] === "--version") return { stdout: "agent-browser 1.0.0", stderr: "", exitCode: 0 };
    const out = handler(args);
    if (typeof out === "object" && out !== null && "exitCode" in out) return out as ExecCommandResult;
    return ok(out);
  };
  return { exec, calls };
}

function commandTail(args: string[]): string[] {
  const session = args.indexOf("--session");
  return session >= 0 ? args.slice(session + 2) : args;
}

const SNAPSHOT_LINES = [
  '- WebArea "Shop"',
  '  - button "Accept" [ref=e1]',
  '  - textbox "Email" value="dev@example.com" [ref=e2]',
  '  - button "Continue" [disabled] [ref=e3]'
].join("\n");

function agentDriver(
  handler: (args: string[]) => unknown,
  options: ConstructorParameters<typeof BrowserDriver>[0] = {}
): { driver: BrowserDriver; harness: ExecHarness } {
  const harness = makeExec((args) => {
    const tail = commandTail(args);
    if (tail[0] === "tab" && !["list", "new", "close", "keep"].includes(tail[1] ?? "")) {
      return { success: true, data: {} };
    }
    return handler(args);
  });
  const driver = new BrowserDriver({ exec: harness.exec, ...options });
  return { driver, harness };
}

describe("BrowserDriver: official agent-browser CLI upstream", () => {
  it("reports capabilities via auto-detection and lists tabs from `tab list`", async () => {
    const { driver, harness } = agentDriver((args) => {
      if (args.includes("tab") && args.includes("list")) {
        return {
          success: true,
          data: {
            tabs: [
              { id: "t1", title: "First", url: "https://example.com/a", active: true },
              { id: "t2", title: "Second", url: "https://example.com/b" }
            ]
          }
        };
      }
      throw new Error(`unexpected args ${args.join(" ")}`);
    });
    const caps = await driver.capabilities();
    expect(caps).toMatchObject({
      snapshot: true,
      act: true,
      wait: true,
      screenshot: true,
      targets: true,
      installed: true,
      upstream: "agent-browser",
      permissions: { installed: true, agentBrowser: true, chromeDevtoolsMcp: false }
    });
    expect(caps.notes).toContain("agent-browser");
    const targets = await driver.targets();
    expect(targets.map((item) => item.target)).toEqual(["browser:chrome:t1", "browser:chrome:t2"]);
    expect(targets[0]).toMatchObject({ title: "First", url: "https://example.com/a", active: true, meta: { upstream: "agent-browser" } });
    const listCall = harness.calls.find((call) => call.includes("tab") && call.includes("list"));
    expect(listCall).toEqual(["agent-browser", "--json", "--auto-connect", "--session", "any-use", "tab", "list"]);
  });

  it("passes --cdp <url> instead of --auto-connect when configured", async () => {
    const { driver, harness } = agentDriver(
      () => ({ success: true, data: { tabs: [] } }),
      { cdpUrl: "ws://127.0.0.1:9222/devtools/browser/abc", browser: "edge" }
    );
    await driver.targets();
    const args = harness.calls.find((call) => call.includes("tab") && call.includes("list")) as string[];
    expect(args).toContain("--cdp");
    expect(args[args.indexOf("--cdp") + 1]).toBe("ws://127.0.0.1:9222/devtools/browser/abc");
    expect(args).not.toContain("--auto-connect");
    expect(args).toContain("--session");
  });

  it("switches tabs with `tab <ref>`, tracks the active tab, and normalizes numeric tab ids", async () => {
    const { driver, harness } = agentDriver((args) => {
      const tail = commandTail(args);
      if (tail[0] === "snapshot") return { success: true, data: { snapshot: SNAPSHOT_LINES } };
      if (tail[0] === "tab" && tail[1] === "new") {
        return { success: true, data: { tabId: "t3", targetId: "CDP3", url: "https://example.com/new" } };
      }
      throw new Error(`unexpected args ${args.join(" ")}`);
    });

    await driver.snapshot(parseTarget("browser:chrome:t1"), {});
    await driver.snapshot(parseTarget("browser:chrome:t2"), {});
    await driver.snapshot(parseTarget("browser:chrome:t1"), {});
    const opened = await driver.act(parseTarget("browser:chrome:t1"), {
      kind: "tab-open",
      url: "https://example.com/new"
    });
    expect(opened.data).toMatchObject({ tabId: "t3", target: "browser:chrome:t3" });
    await driver.snapshot(parseTarget("browser:chrome:7"), {});

    const tabCalls = harness.calls.map((call) => commandTail(call)).filter((tail) => tail[0] === "tab");
    expect(tabCalls).toEqual([
      ["tab", "t1"],
      ["tab", "t2"],
      ["tab", "t1"],
      ["tab", "new", "https://example.com/new"],
      ["tab", "t7"]
    ]);
    expect(tabCalls.some((tail) => tail[1] === "select")).toBe(false);
  });

  it("maps snapshot text to @eN refs, query filtering and incremental treeDiff", async () => {
    let snapshotText = SNAPSHOT_LINES;
    const { driver, harness } = agentDriver((args) => {
      if (args.includes("snapshot")) return { success: true, data: { snapshot: snapshotText } };
      throw new Error(`unexpected args ${args.join(" ")}`);
    });
    const target = parseTarget("browser:chrome:t1");
    const first = await driver.snapshot(target, {});
    expect(first.text).toContain('- button "Accept" [ref=@e1]');
    expect(first.text).toContain("value=\"dev@example.com\"");
    expect(first.text).toContain("[disabled]");
    expect(first.refs["@e1"]).toMatchObject({ role: "button", name: "Accept", key: "e1" });
    expect(first.nodeCount).toBe(4);
    expect(first.treeDiff).toBe(false);
    const snapshotCall = harness.calls.find((call) => commandTail(call)[0] === "snapshot") as string[];
    expect(commandTail(snapshotCall)).toEqual(["snapshot", "-i"]);

    const filtered = await driver.snapshot(target, { query: "email", fullTree: true });
    expect(filtered.text).toContain('textbox "Email"');
    expect(filtered.text).not.toContain("Continue");
    expect(filtered.text).not.toContain("Accept");

    snapshotText = SNAPSHOT_LINES.replace('"Accept"', '"Accept all"');
    const second = await driver.snapshot(target, { previous: first.state });
    expect(second.treeDiff).toBe(true);
    expect(second.text).toContain('~');
    expect(second.text).toContain('button "Accept all"');
    const unchanged = await driver.snapshot(target, { previous: second.state });
    expect(unchanged.treeDiff).toBe(true);
    expect(unchanged.text).toContain("No change");
  });

  it("maps all act kinds to official agent-browser commands", async () => {
    const { driver, harness } = agentDriver((args) => {
      if (args.includes("snapshot")) return { success: true, data: { snapshot: SNAPSHOT_LINES } };
      return { success: true, data: { ok: true } };
    });
    const target = parseTarget("browser:chrome:t1");
    await driver.snapshot(target, {});
    const tail = (): string[] => commandTail(harness.calls[harness.calls.length - 1] as string[]);

    const click = await driver.act(target, { kind: "click", ref: "@e1" });
    expect(tail()).toEqual(["click", "e1"]);
    expect(click).toMatchObject({ kind: "click", ref: "@e1", sideEffectDelivered: "yes" });

    await driver.act(target, { kind: "fill", ref: "@e2", text: "hello" });
    expect(tail()).toEqual(["fill", "e2", "--", "hello"]);
    await driver.act(target, { kind: "type", ref: "@e2", text: " world" });
    expect(tail()).toEqual(["type", "e2", "--", " world"]);
    await driver.act(target, { kind: "press", key: "Enter" });
    expect(tail()).toEqual(["press", "Enter"]);
    await driver.act(target, { kind: "key", key: "Tab" });
    expect(tail()).toEqual(["press", "Tab"]);
    await driver.act(target, { kind: "scroll", direction: "down", amount: 420 });
    expect(tail()).toEqual(["scroll", "down", "420"]);
    await driver.act(target, { kind: "navigate", url: "https://example.com/next" });
    expect(tail()).toEqual(["open", "https://example.com/next"]);
    await driver.act(target, { kind: "goto", url: "https://example.com/goto" });
    expect(tail()).toEqual(["open", "https://example.com/goto"]);
    await driver.act(target, { kind: "open", url: "https://example.com/new" });
    expect(tail()).toEqual(["open", "https://example.com/new"]);
    await driver.act(target, { kind: "focus", ref: "@e1" });
    expect(tail()).toEqual(["focus", "e1"]);
    await driver.act(target, { kind: "hover", ref: "@e1" });
    expect(tail()).toEqual(["hover", "e1"]);
    await expect(driver.act(target, { kind: "click" })).rejects.toMatchObject({ code: "invalid_argument" });
  });

  it("rejects stale @eN refs and unknown action kinds with clear errors", async () => {
    const { driver } = agentDriver((args) => {
      if (args.includes("snapshot")) return { success: true, data: { snapshot: SNAPSHOT_LINES } };
      return { success: true, data: {} };
    });
    const target = parseTarget("browser:chrome:t1");
    await expect(driver.act(target, { kind: "click", ref: "@e1" })).rejects.toMatchObject({ code: "stale_ref" });
    await driver.snapshot(target, {});
    await expect(driver.act(target, { kind: "click", ref: "@e99" })).rejects.toMatchObject({ code: "stale_ref" });
    await expect(driver.act(target, { kind: "teleport" })).rejects.toMatchObject({ code: "unsupported_capability" });
  });

  it("maps upstream errors into all omni error codes and preserves challenge_detected", async () => {
    const cases: Array<[string, string]> = [
      ["covered", "covered"],
      ["stale_ref", "stale_ref"],
      ["stale element", "stale_ref"],
      ["element not found", "not_found"],
      ["disabled", "disabled"],
      ["timeout waiting for text", "wait_timeout"],
      ["permission denied", "permission_denied"],
      ["target closed / offline", "target_offline"],
      ["invalid argument", "invalid_argument"],
      ["unsupported command", "unsupported_capability"],
      ["needs_login", "needs_login"],
      ["verification failed", "verification_failed"],
      ["session_conflict", "session_conflict"],
      ["outside_viewport", "outside_viewport"],
      ["background_unavailable", "background_unavailable"],
      ["something exploded", "internal_error"]
    ];
    for (const [upstreamCode, expected] of cases) {
      const { driver } = agentDriver((args) => {
        if (args.includes("snapshot")) return { success: true, data: { snapshot: SNAPSHOT_LINES } };
        return { success: false, error: { code: upstreamCode, message: `upstream said ${upstreamCode}` } };
      });
      const target = parseTarget("browser:chrome:t1");
      await driver.snapshot(target, {});
      await expect(driver.act(target, { kind: "click", ref: "@e1" })).rejects.toMatchObject({ code: expected });
    }
    const challenge = agentDriver((args) => {
      if (args.includes("snapshot")) return { success: true, data: { snapshot: SNAPSHOT_LINES } };
      return { success: false, error: { code: "challenge_detected", message: "Cloudflare challenge" } };
    });
    const challengeTarget = parseTarget("browser:chrome:t1");
    await challenge.driver.snapshot(challengeTarget, {});
    await expect(challenge.driver.act(challengeTarget, { kind: "click", ref: "@e1" })).rejects.toMatchObject({
      code: "challenge_detected",
      sideEffectDelivered: "no"
    });

    const pageChallenge = agentDriver((args) => {
      if (args.includes("snapshot")) {
        return {
          success: true,
          data: {
            title: "Just a moment...",
            url: "https://protected.example.com/",
            snapshot: '- WebArea "Just a moment..."\n  - heading "Just a moment..."'
          }
        };
      }
      return { success: true, data: {} };
    });
    await expect(pageChallenge.driver.snapshot(parseTarget("browser:chrome:t1"), {})).rejects.toMatchObject({
      code: "challenge_detected",
      hint: expect.stringContaining("HUMAN INTERVENTION REQUIRED IMMEDIATELY")
    });
  });

  it("maps wait to the official wait command and polls snapshots for gone/enabled", async () => {
    let text = "- WebArea \"Shop\"\n  - button \"Continue\" [ref=e1]";
    let clock = 0;
    const { driver, harness } = agentDriver((args) => {
      if (args.includes("wait")) {
        if (args.includes("Never appears")) {
          return { stdout: JSON.stringify({ success: false, error: { code: "wait_timeout", message: "timed out" } }), stderr: "", exitCode: 1 };
        }
        return { success: true, data: { waited: true } };
      }
      if (args.includes("snapshot")) return { success: true, data: { snapshot: text } };
      throw new Error(`unexpected ${args.join(" ")}`);
    });
    const target = parseTarget("browser:chrome:t1");
    const textWait = await driver.wait(target, { text: "Order placed", timeoutMs: 5000 });
    expect(textWait).toMatchObject({ satisfied: true, matched: { text: "Order placed" } });
    expect(commandTail(harness.calls[harness.calls.length - 1] as string[])).toEqual([
      "wait",
      "--text",
      "Order placed",
      "--timeout",
      "5000"
    ]);

    const driverWithClock = new BrowserDriver({
      exec: harness.exec,
      now: () => clock,
      sleep: async (ms) => {
        clock += Math.max(ms, 5);
      }
    });
    const gone = await driverWithClock.wait(target, { gone: "Loading", timeoutMs: 100, pollIntervalMs: 5 });
    expect(gone.matched).toEqual({ gone: "Loading" });
    const enabledRef = await driverWithClock.wait(target, { enabled: "@e1", timeoutMs: 100, pollIntervalMs: 5 });
    expect(enabledRef.matched).toEqual({ enabledRef: "@e1" });
    const enabledText = await driverWithClock.wait(target, { enabled: "Continue", timeoutMs: 100, pollIntervalMs: 5 });
    expect(enabledText.matched).toEqual({ enabledKey: "Continue" });

    text = '- WebArea "Shop"';
    await expect(
      driverWithClock.wait(target, { text: "Never appears", timeoutMs: 15, pollIntervalMs: 5 })
    ).rejects.toMatchObject({ code: "wait_timeout", retryable: true });
    await expect(
      driverWithClock.wait(target, { gone: "Shop", timeoutMs: 15, pollIntervalMs: 5 })
    ).rejects.toMatchObject({ code: "wait_timeout", retryable: true });
    await expect(driver.wait(target, {})).rejects.toMatchObject({ code: "invalid_argument" });
  });

  it("maps screenshot data and captures full-page/flags", async () => {
    const { driver, harness } = agentDriver((args) => {
      if (args.includes("screenshot")) {
        return { success: true, data: { data: `data:image/png;base64,${TINY_PNG_BASE64}`, width: 1, height: 1 } };
      }
      throw new Error(`unexpected ${args.join(" ")}`);
    });
    const shot = await driver.screenshot(parseTarget("browser:chrome:t1"), { fullPage: true, format: "png" });
    expect(shot).toMatchObject({ data: TINY_PNG_BASE64, mimeType: "image/png", format: "png", width: 1, height: 1 });
    const screenshotCall = harness.calls.find((call) => commandTail(call)[0] === "screenshot") as string[];
    expect(commandTail(screenshotCall)).toEqual(["screenshot", "--full", "--screenshot-format", "png"]);

    await driver.screenshot(parseTarget("browser:chrome:t1"), { format: "jpeg" });
    const jpegCall = harness.calls.filter((call) => commandTail(call)[0] === "screenshot").at(-1) as string[];
    expect(commandTail(jpegCall)).toEqual(["screenshot", "--screenshot-format", "jpeg"]);

    await expect(driver.screenshot(parseTarget("browser:chrome:t1"), { format: "webp" })).rejects.toMatchObject({
      code: "unsupported_capability"
    });
  });

  it("reports installed:false with official install commands when no upstream exists", async () => {
    const { driver } = agentDriver(() => ({ stdout: "", stderr: "not found", exitCode: 1 }), {
      detect: () => ({ agentBrowser: false, chromeDevtoolsMcp: false })
    });
    const caps = await driver.capabilities();
    expect(caps).toMatchObject({
      installed: false,
      snapshot: false,
      act: false,
      wait: false,
      screenshot: false,
      targets: false,
      permissions: { installed: false }
    });
    expect(caps.notes).toContain("npm i -g agent-browser");
    expect(caps.notes).toContain("npx -y chrome-devtools-mcp@latest --autoConnect");
    expect(caps.notes).toContain("chrome://inspect/#remote-debugging");
    const target = parseTarget("browser:chrome:t1");
    for (const call of [
      () => driver.targets(),
      () => driver.snapshot(target, {}),
      () => driver.act(target, { kind: "click", ref: "@e1" }),
      () => driver.wait(target, { text: "x" }),
      () => driver.screenshot(target)
    ]) {
      await expect(call()).rejects.toMatchObject({
        code: "unsupported_capability",
        hint: expect.stringContaining("chrome://inspect/#remote-debugging")
      });
    }
    expect(BROWSER_INSTALL_HINT).toContain("npm i -g agent-browser");
  });
});

describe("BrowserDriver: optional official chrome-devtools-mcp upstream", () => {
  const CDT_V117_TOOL_SCHEMAS: Record<
    string,
    { required: string[]; allowed: Set<string> }
  > = {
    list_pages: { required: [], allowed: new Set() },
    select_page: { required: ["pageId"], allowed: new Set(["pageId", "bringToFront"]) },
    take_snapshot: { required: ["pageId"], allowed: new Set(["pageId", "verbose", "filePath"]) },
    click: {
      required: ["pageId", "uid"],
      allowed: new Set(["pageId", "uid", "dblClick", "includeSnapshot"])
    },
    fill: {
      required: ["pageId", "uid", "value"],
      allowed: new Set(["pageId", "uid", "value", "includeSnapshot"])
    },
    hover: {
      required: ["pageId", "uid"],
      allowed: new Set(["pageId", "uid", "includeSnapshot"])
    },
    press_key: {
      required: ["pageId", "key"],
      allowed: new Set(["pageId", "key", "includeSnapshot"])
    },
    navigate_page: {
      required: ["pageId"],
      allowed: new Set([
        "pageId",
        "type",
        "url",
        "ignoreCache",
        "handleBeforeUnload",
        "initScript",
        "timeout"
      ])
    },
    wait_for: {
      required: ["pageId", "text"],
      allowed: new Set(["pageId", "text", "timeout", "visible"])
    },
    take_screenshot: {
      required: ["pageId"],
      allowed: new Set([
        "pageId",
        "format",
        "quality",
        "uid",
        "fullPage",
        "omitBackground",
        "filePath"
      ])
    },
    new_page: {
      required: ["url"],
      allowed: new Set(["url", "background", "isolatedContext", "timeout"])
    },
    evaluate_script: {
      required: ["pageId"],
      allowed: new Set(["pageId", "function", "sourcePath", "format", "args", "filePath", "dialogAction", "waitForStableDom"])
    },
    click_at: {
      required: ["pageId", "x", "y"],
      allowed: new Set(["pageId", "x", "y", "dblClick", "includeSnapshot"])
    }
  };

  function assertCdtContract(name: string, args: Record<string, unknown>): void {
    const schema = CDT_V117_TOOL_SCHEMAS[name];
    expect(schema, `unexpected chrome-devtools-mcp tool ${name}`).toBeDefined();
    if (schema === undefined) return;
    for (const key of Object.keys(args)) {
      expect(schema.allowed.has(key), `unexpected argument ${key} for ${name}`).toBe(true);
    }
    for (const key of schema.required) {
      expect(args[key], `${name} requires ${key}`).not.toBeUndefined();
    }
    if (schema.allowed.has("pageId") && args.pageId !== undefined) {
      expect(Number.isInteger(args.pageId)).toBe(true);
      expect(typeof args.pageId).toBe("number");
    }
    if (name === "wait_for") {
      expect(Array.isArray(args.text)).toBe(true);
      expect((args.text as unknown[]).length).toBeGreaterThan(0);
      expect((args.text as unknown[]).every((item) => typeof item === "string")).toBe(true);
    }
    if (name === "click") {
      expect(args).not.toHaveProperty("button");
      expect(args).not.toHaveProperty("pageIdx");
    }
    if (name === "navigate_page" && args.url !== undefined) {
      expect(args.type).toBe("url");
    }
  }

  function makeCaller(
    handler: (name: string, args: Record<string, unknown>) => unknown
  ): { caller: McpToolCaller; calls: Array<{ name: string; args: Record<string, unknown> }> } {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const caller: McpToolCaller = async (name, args = {}) => {
      assertCdtContract(name, args);
      calls.push({ name, args });
      const out = handler(name, args);
      if (typeof out === "object" && out !== null && ("content" in out || "isError" in out)) {
        return out as McpToolResult;
      }
      return { content: [{ type: "text", text: JSON.stringify(out ?? {}) }] };
    };
    return { caller, calls };
  }

  it("passes numeric pageId on every page-scoped tool and strict v1.17.0 arguments", async () => {
    const { caller, calls } = makeCaller((name) => {
      switch (name) {
        case "list_pages":
          return {
            content: [{ type: "text", text: "## Pages\n1: Home (https://example.com) [selected]\n2: Docs (https://example.com/docs)" }],
            structuredContent: {
              pages: [
                { id: 1, title: "Home", url: "https://example.com", selected: true },
                { id: 2, title: "Docs", url: "https://example.com/docs", selected: false }
              ]
            }
          };
        case "select_page":
          return { selected: true };
        case "take_snapshot":
          return 'uid=1_0 RootWebArea "Shop"\n  uid=1_1 button "Buy"\n  uid=1_2 textbox "Email"';
        case "take_screenshot":
          return { content: [{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }] };
        case "evaluate_script":
          return { content: [{ type: "text", text: 'Script ran on page and returned:\n```json\n{"ok":true,"action":"focus","tagName":"BUTTON"}\n```' }] };
        default:
          return { ok: true };
      }
    });
    const driver = new BrowserDriver({ mcpToolCaller: caller, browser: "chrome" });
    const caps = await driver.capabilities();
    expect(caps).toMatchObject({ installed: true, upstream: "chrome-devtools-mcp" });

    const targets = await driver.targets();
    expect(targets.map((item) => item.target)).toEqual(["browser:chrome:1", "browser:chrome:2"]);
    expect(targets[0]).toMatchObject({
      title: "Home",
      url: "https://example.com",
      active: true,
      meta: { pageId: 1, upstream: "chrome-devtools-mcp" }
    });
    expect(targets[1]).toMatchObject({ meta: { pageId: 2, upstream: "chrome-devtools-mcp" } });

    const target = parseTarget("browser:chrome:2");
    const snap = await driver.snapshot(target, {});
    expect(calls.some((call) => call.name === "select_page" && call.args.pageId === 2)).toBe(true);
    expect(calls.find((call) => call.name === "select_page")?.args).toEqual({ pageId: 2 });
    expect(calls.find((call) => call.name === "take_snapshot")?.args).toEqual({ pageId: 2, verbose: true });
    expect(snap.text).toContain('- button "Buy" [ref=@e1]');
    expect(snap.refs["@e1"]?.key).toBe("1_1");

    await driver.act(target, { kind: "click", ref: "@e1" });
    await driver.act(target, { kind: "fill", ref: "@e2", text: "a@b.c" });
    await driver.act(target, { kind: "type", ref: "@e2", text: "more" });
    await driver.act(target, { kind: "hover", ref: "@e1" });
    await driver.act(target, { kind: "press", key: "Enter" });
    await driver.act(target, { kind: "scroll", direction: "down" });
    await driver.act(target, { kind: "navigate", url: "https://example.com/next" });
    await driver.act(target, { kind: "goto", url: "https://example.com/goto" });
    await driver.act(target, { kind: "open", url: "https://example.com/new" });

    const byName = (name: string) => calls.filter((call) => call.name === name);
    expect(byName("click").map((call) => call.args)).toEqual([{ pageId: 2, uid: "1_1", includeSnapshot: true }]);
    expect(byName("fill").map((call) => call.args)).toEqual([
      { pageId: 2, uid: "1_2", value: "a@b.c", includeSnapshot: true },
      { pageId: 2, uid: "1_2", value: "more", includeSnapshot: true }
    ]);
    expect(byName("hover").map((call) => call.args)).toEqual([{ pageId: 2, uid: "1_1", includeSnapshot: true }]);
    expect(byName("press_key").map((call) => call.args)).toEqual([
      { pageId: 2, key: "Enter", includeSnapshot: true },
      { pageId: 2, key: "PageDown", includeSnapshot: true }
    ]);
    expect(byName("navigate_page").map((call) => call.args)).toEqual([
      { pageId: 2, type: "url", url: "https://example.com/next", timeout: 15_000 },
      { pageId: 2, type: "url", url: "https://example.com/goto", timeout: 15_000 },
      { pageId: 2, type: "url", url: "https://example.com/new", timeout: 15_000 }
    ]);
    expect(byName("new_page")).toHaveLength(0);

    const wait = await driver.wait(target, { text: "Done", timeoutMs: 900 });
    expect(wait).toMatchObject({ satisfied: true, matched: { text: "Done" } });
    expect(byName("wait_for")[0]?.args).toEqual({
      pageId: 2,
      text: ["Done"],
      timeout: 900
    });

    const waitNoTimeout = await driver.wait(target, { text: "Done" });
    expect(waitNoTimeout.satisfied).toBe(true);
    expect(byName("wait_for")[1]?.args).toEqual({ pageId: 2, text: ["Done"] });

    const shot = await driver.screenshot(target, { fullPage: true });
    expect(shot).toMatchObject({
      data: TINY_PNG_BASE64,
      mimeType: "image/png",
      format: "png",
      width: 1,
      height: 1
    });
    expect(byName("select_page").some((call) => call.args.bringToFront === true)).toBe(false);
    expect(byName("take_screenshot")[0]?.args).toEqual({
      pageId: 2,
      format: "png",
      fullPage: true
    });

    const fgShot = await driver.screenshot(target, { fullPage: true, foreground: true });
    expect(fgShot).toMatchObject({
      data: TINY_PNG_BASE64,
      mimeType: "image/png",
      format: "png",
      width: 1,
      height: 1
    });
    expect(byName("select_page").at(-1)?.args).toEqual({ pageId: 2, bringToFront: true });

    const clickCallsBefore = byName("click").length;
    await expect(
      driver.act(target, { kind: "right-click", ref: "@e1" })
    ).rejects.toMatchObject({
      code: "unsupported_capability",
      hint: expect.stringContaining("ANY_USE_BROWSER_ENGINE=agent-browser")
    });
    expect(byName("click").length).toBe(clickCallsBefore);
    expect(calls.some((call) => call.name === "click" && "button" in call.args)).toBe(false);

    const focused = await driver.act(target, { kind: "focus", ref: "@e1" });
    expect(focused).toMatchObject({ kind: "focus", ref: "@e1", sideEffectDelivered: "no" });
    expect(byName("evaluate_script").at(-1)?.args).toMatchObject({
      pageId: 2,
      format: "function",
      args: ["1_1"],
      waitForStableDom: false
    });
    await expect(driver.act(target, { kind: "scroll", direction: "left" })).rejects.toMatchObject({
      code: "unsupported_capability"
    });
    await driver.close();
  });
  it("parses text-only list_pages output and defaults to the selected or first pageId", async () => {
    const { caller, calls } = makeCaller((name) => {
      if (name === "list_pages") {
        return {
          content: [
            {
              type: "text",
              text: "## Pages\n7: Home (https://example.com) [selected]\n9: Docs (https://example.com/docs)"
            }
          ]
        };
      }
      if (name === "take_snapshot") return 'uid=1_0 RootWebArea "Home"';
      return {};
    });
    const driver = new BrowserDriver({ mcpToolCaller: caller });
    const targets = await driver.targets();
    expect(targets.map((item) => item.target)).toEqual(["browser:chrome:7", "browser:chrome:9"]);
    expect(targets[0]).toMatchObject({
      title: "Home",
      url: "https://example.com",
      active: true,
      meta: { pageId: 7 }
    });

    // Target with no tabId defaults to the selected page's real numeric pageId.
    await driver.snapshot(parseTarget("browser:chrome"), {});
    expect(calls.some((call) => call.name === "select_page")).toBe(false);
    expect(calls.find((call) => call.name === "take_snapshot")?.args).toEqual({ pageId: 7, verbose: true });

    await driver.snapshot(parseTarget("browser:chrome:9"), {});
    expect(calls.filter((call) => call.name === "select_page").at(-1)?.args).toEqual({ pageId: 9 });
    expect(calls.filter((call) => call.name === "take_snapshot").at(-1)?.args).toEqual({ pageId: 9, verbose: true });

    await expect(driver.snapshot(parseTarget("browser:chrome:999"), {})).rejects.toMatchObject({
      code: "not_found"
    });
  });

  it("maps MCP tool errors and challenge responses to omni errors", async () => {
    const snapshotError = makeCaller((name, args) => {
      if (name === "list_pages") return [{ id: 1, title: "Home", url: "https://example.com" }];
      if (name === "select_page") return { ok: true };
      if (name === "take_snapshot") {
        expect(args).toEqual({ pageId: 1, verbose: true });
        return { content: [{ type: "text", text: "Error: element not found" }], isError: true };
      }
      return {};
    });
    const failing = new BrowserDriver({ mcpToolCaller: snapshotError.caller });
    await expect(failing.snapshot(parseTarget("browser:chrome:1"), {})).rejects.toMatchObject({
      code: "not_found"
    });

    const challenge = makeCaller((name) => {
      if (name === "list_pages") return [{ id: 1, title: "Home", url: "https://example.com" }];
      if (name === "select_page") return { ok: true };
      if (name === "take_snapshot") return 'uid=1_0 RootWebArea "Shop"\n  uid=1_1 button "Buy"';
      if (name === "click") {
        return { content: [{ type: "text", text: "Error: challenge_detected by upstream" }], isError: true };
      }
      return {};
    });
    const driver = new BrowserDriver({ mcpToolCaller: challenge.caller });
    const target = parseTarget("browser:chrome:1");
    await driver.snapshot(target, {});
    await expect(driver.act(target, { kind: "click", ref: "@e1" })).rejects.toMatchObject({
      code: "challenge_detected"
    });
  });

  it("works end-to-end over a real MCP Client + InMemoryTransport", async () => {
    const server = new Server({ name: "fake-chrome-devtools-mcp", version: "1.17.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        { name: "list_pages", inputSchema: { type: "object" as const, properties: {} } },
        { name: "take_snapshot", inputSchema: { type: "object" as const, properties: {} } }
      ]
    }));
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const name = request.params.name;
      if (name === "list_pages") {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify([
                { id: 1, title: "Transport", url: "https://example.com", selected: true }
              ])
            }
          ]
        };
      }
      if (name === "take_snapshot") {
        const pageId = (request.params.arguments as { pageId?: unknown } | undefined)?.pageId;
        if (typeof pageId !== "number") {
          return { content: [{ type: "text", text: "Input validation error: pageId required" }], isError: true };
        }
        return { content: [{ type: "text", text: 'uid=2_0 RootWebArea "Transport"\n  uid=2_1 link "Docs"' }] };
      }
      return { content: [{ type: "text", text: "{}" }] };
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test-client", version: "0.1.0" });
    await client.connect(clientTransport);
    try {
      const caller: McpToolCaller = async (name, args) =>
        (await client.callTool({ name, arguments: args ?? {} })) as unknown as McpToolResult;
      const driver = new BrowserDriver({ mcpToolCaller: caller });
      const targets = await driver.targets();
      expect(targets.map((item) => item.target)).toEqual(["browser:chrome:1"]);
      const snapshot = await driver.snapshot(parseTarget("browser:chrome:1"), {});
      expect(snapshot.text).toContain('- link "Docs" [ref=@e1]');
      expect(snapshot.refs["@e1"]?.key).toBe("2_1");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("does not permanently cache negative or rejected availability detection and coalesces concurrent probes", async () => {
    let calls = 0;
    let releaseFirst: ((v: { agentBrowser: boolean; chromeDevtoolsMcp: boolean }) => void) | undefined;
    const driver = new BrowserDriver({
      detect: () => {
        calls += 1;
        if (calls === 1) {
          return new Promise((resolve) => {
            releaseFirst = resolve;
          });
        }
        return Promise.resolve({ agentBrowser: false, chromeDevtoolsMcp: true });
      }
    });

    const p1 = driver.capabilities();
    const p2 = driver.capabilities();
    expect(calls).toBe(1);
    releaseFirst?.({ agentBrowser: false, chromeDevtoolsMcp: false });
    const [c1, c2] = await Promise.all([p1, p2]);
    expect(c1.installed).toBe(false);
    expect(c2.installed).toBe(false);
    expect(calls).toBe(1);

    // Retry succeeds and positive detection is cached.
    const c3 = await driver.capabilities();
    expect(c3.installed).toBe(true);
    expect(c3.upstream).toBe("chrome-devtools-mcp");
    expect(calls).toBe(2);
    const c4 = await driver.capabilities();
    expect(c4.installed).toBe(true);
    expect(calls).toBe(2);

    // Pinned upstream missing on first check recovers on next call.
    let pinnedCalls = 0;
    const pinnedDriver = new BrowserDriver({
      upstream: "chrome-devtools-mcp",
      detect: async () => {
        pinnedCalls += 1;
        if (pinnedCalls === 1) return { agentBrowser: true, chromeDevtoolsMcp: false };
        return { agentBrowser: true, chromeDevtoolsMcp: true };
      }
    });
    expect((await pinnedDriver.capabilities()).installed).toBe(false);
    expect((await pinnedDriver.capabilities()).installed).toBe(true);
    expect((await pinnedDriver.capabilities()).installed).toBe(true);
    expect(pinnedCalls).toBe(2);

    // Transient rejection is not permanently cached.
    let rejectCalls = 0;
    const rejectDriver = new BrowserDriver({
      detect: async () => {
        rejectCalls += 1;
        if (rejectCalls === 1) throw new Error("transient browser detect failure");
        return { agentBrowser: true, chromeDevtoolsMcp: false };
      }
    });
    await expect(rejectDriver.capabilities()).rejects.toThrow("transient browser detect failure");
    expect((await rejectDriver.capabilities()).installed).toBe(true);
    expect(rejectCalls).toBe(2);
  });

  it("uses a 15s probe timeout by default when probing browser upstreams", async () => {
    const seen: Array<{ command: string; args: string[]; timeoutMs?: number }> = [];
    const driver = new BrowserDriver({
      exec: async (command, args, options) => {
        seen.push({ command, args, timeoutMs: options?.timeoutMs });
        return { stdout: "1.0.0", stderr: "", exitCode: 0 };
      }
    });
    expect((await driver.capabilities()).installed).toBe(true);
    expect(seen.length).toBe(2);
    for (const call of seen) {
      expect(call.timeoutMs).toBe(15_000);
    }
  });
});
