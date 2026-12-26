import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseTarget } from "@any-use/core";
import {
  DEFAULT_MOBILE_PROBE_TIMEOUT_MS,
  IosDriver,
  MOBILE_MCP_INSTALL_HINT,
  createIosDriver,
  type MobileMcpCaller,
  type MobileMcpToolResult
} from "../src/index.js";

const TINY_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const DEVICES = {
  devices: [
    { id: "SIM-1", name: "iPhone 15", platform: "ios", type: "simulator", version: "17.0", state: "online" },
    { id: "DEV-1", name: "My iPhone", platform: "ios", type: "real", version: "17.0", state: "online" },
    { id: "PIXEL-1", name: "Pixel", platform: "android", type: "emulator", version: "14", state: "online" },
    { id: "SIM-2", name: "iPhone SE", platform: "ios", type: "simulator", version: "17.0", state: "online" }
  ]
};

const ELEMENTS_TEXT = [
  "One element per line: @ref Type text= label= name= value= id= at=x,y size=WxH [focused] [selected] [checked] [disabled]",
  '@e5 Button label="Login" at=20,40 size=100,40',
  '@e6 TextField label="Email" value="dev@example.com" id="email" at=10,100 size=300,50 focused',
  '@e7 Button label="Submit" at=0,200 size=100,40 disabled'
].join("\n");

const COORDINATE_ONLY_TEXT = [
  "One element per line: @ref Type text= label= name= value= id= at=x,y size=WxH [focused] [selected] [checked] [disabled]",
  'Button label="Coordinate only" at=100,200 size=40x20'
].join("\n");

interface Call {
  name: string;
  args: Record<string, unknown>;
}

const MOBILE_MCP_V1023_SCHEMAS: Record<string, { required: string[]; allowed: Set<string> }> = {
  mobile_list_available_devices: { required: [], allowed: new Set() },
  mobile_list_elements_on_screen: {
    required: ["device"],
    allowed: new Set(["device", "format"])
  },
  mobile_click_on_screen_at_coordinates: {
    required: ["device"],
    allowed: new Set(["device", "x", "y", "ref"])
  },
  mobile_swipe_on_screen: {
    required: ["device", "direction"],
    allowed: new Set(["device", "direction", "x", "y", "distance"])
  },
  mobile_type_keys: {
    required: ["device", "text"],
    allowed: new Set(["device", "text", "submit"])
  },
  mobile_fill_text: {
    required: ["device", "text"],
    allowed: new Set(["device", "text"])
  },
  mobile_press_button: {
    required: ["device", "button"],
    allowed: new Set(["device", "button"])
  },
  mobile_open_url: {
    required: ["device", "url"],
    allowed: new Set(["device", "url"])
  },
  mobile_launch_app: {
    required: ["device", "packageName"],
    allowed: new Set(["device", "packageName", "locale", "arguments", "environment"])
  },
  mobile_take_screenshot: {
    required: ["device"],
    allowed: new Set(["device", "maxSize", "scale", "clip"])
  }
};

function assertMobileMcpContract(name: string, args: Record<string, unknown>): void {
  const schema = MOBILE_MCP_V1023_SCHEMAS[name];
  expect(schema, `unknown @mobilenext/mobile-mcp tool ${name}`).toBeDefined();
  if (schema === undefined) return;
  for (const key of Object.keys(args)) {
    expect(schema.allowed.has(key), `unexpected argument ${key} for ${name}`).toBe(true);
  }
  for (const key of schema.required) {
    expect(args[key], `${name} requires ${key}`).not.toBeUndefined();
  }
  expect(args).not.toHaveProperty("deviceId");
  if (args.device !== undefined) expect(typeof args.device).toBe("string");
  if (name === "mobile_click_on_screen_at_coordinates") {
    const hasRef = typeof args.ref === "string";
    const hasCoord = typeof args.x === "number" && typeof args.y === "number";
    expect(hasRef || hasCoord).toBe(true);
    if (hasRef) expect(args.ref).toMatch(/^@\S+$/);
  }
  if (name === "mobile_swipe_on_screen") {
    expect(["up", "down", "left", "right"]).toContain(args.direction);
    if (args.distance !== undefined) expect(typeof args.distance).toBe("number");
  }
}

function makeCaller(
  handler: (name: string, args: Record<string, unknown>) => unknown
): { caller: MobileMcpCaller; calls: Call[] } {
  const calls: Call[] = [];
  const caller: MobileMcpCaller = async (name, args = {}) => {
    assertMobileMcpContract(name, args);
    calls.push({ name, args });
    const out = handler(name, args);
    if (typeof out === "object" && out !== null && ("content" in out || "isError" in out)) {
      return out as MobileMcpToolResult;
    }
    return { content: [{ type: "text", text: JSON.stringify(out ?? {}) }] };
  };
  return { caller, calls };
}

function standardCaller(extra?: (name: string, args: Record<string, unknown>) => unknown) {
  return makeCaller((name, args) => {
    const custom = extra?.(name, args);
    if (custom !== undefined) return custom;
    if (name === "mobile_list_available_devices") return DEVICES;
    if (name === "mobile_list_elements_on_screen") {
      return { content: [{ type: "text", text: ELEMENTS_TEXT }] };
    }
    if (name === "mobile_take_screenshot") {
      return { content: [{ type: "image", data: TINY_PNG, mimeType: "image/png" }] };
    }
    return { content: [{ type: "text", text: "ok" }] };
  });
}

const SIM_DEVICE = "SIM-1";
const REAL_DEVICE = "DEV-1";
const SIM_TARGET = parseTarget(`ios:sim/${SIM_DEVICE}`);
const DEVICE_TARGET = parseTarget(`ios:device/${REAL_DEVICE}`);

describe("IosDriver: thin @mobilenext/mobile-mcp v1.0.23 wrapper", () => {
  it("reports capabilities and lists iOS simulators and physical devices only", async () => {
    const { caller, calls } = standardCaller();
    const driver = createIosDriver({ caller });
    expect(driver).toBeInstanceOf(IosDriver);
    const caps = await driver.capabilities();
    expect(caps).toMatchObject({
      snapshot: true,
      act: true,
      wait: true,
      screenshot: true,
      targets: true,
      installed: true,
      upstream: "@mobilenext/mobile-mcp",
      permissions: { installed: true }
    });
    expect(caps.notes).toContain("@mobilenext/mobile-mcp");

    const targets = await driver.targets();
    expect(targets.map((item) => item.target)).toEqual([
      "ios:sim/SIM-1",
      "ios:device/DEV-1",
      "ios:sim/SIM-2"
    ]);
    expect(targets[0]).toMatchObject({
      surface: "ios",
      title: "iPhone 15",
      active: true,
      meta: { deviceId: "SIM-1", upstream: "@mobilenext/mobile-mcp" }
    });
    expect(targets[1]).toMatchObject({ surface: "ios", title: "My iPhone", active: true });
    expect(calls[0]).toEqual({ name: "mobile_list_available_devices", args: {} });
  });

  it("snapshots via mobile_list_elements_on_screen preserving upstream refs and legacy line inputs", async () => {
    const { caller, calls } = standardCaller();
    const driver = new IosDriver({ caller });
    const first = await driver.snapshot(SIM_TARGET, {});
    expect(first.text).toContain('- Button "Login" [ref=@e1]');
    expect(first.text).toContain('- TextField "Email" value="dev@example.com" [focused] [ref=@e2]');
    expect(first.text).toContain('- Button "Submit" [disabled] [ref=@e3]');
    expect(first.refs["@e1"]).toEqual({ role: "Button", name: "Login", key: "@e5" });
    expect(first.refs["@e2"]?.key).toBe("@e6");
    expect(first.refs["@e3"]?.key).toBe("@e7");
    expect(first.nodeCount).toBe(3);
    expect(calls[0]).toEqual({
      name: "mobile_list_elements_on_screen",
      args: { device: SIM_DEVICE }
    });
    expect(calls.some((call) => call.name === "mobile_get_accessibility_snapshot")).toBe(false);

    const query = await driver.snapshot(SIM_TARGET, { query: "email", fullTree: true });
    expect(query.text).toContain('TextField "Email"');
    expect(query.text).not.toContain("Login");

    const lineCaller = makeCaller((name) => {
      if (name === "mobile_list_elements_on_screen") {
        return { content: [{ type: "text", text: '- Button "Sign in" [clickable]\n- TextField "Email"' }] };
      }
      return { content: [{ type: "text", text: "ok" }] };
    });
    const lineDriver = new IosDriver({ caller: lineCaller.caller });
    const lineSnap = await lineDriver.snapshot(SIM_TARGET, {});
    expect(lineSnap.text).toContain('- Button "Sign in" [ref=@e1]');
    expect(lineSnap.refs["@e1"]).toMatchObject({ role: "Button", name: "Sign in" });
  });

  it("supports incremental treeDiff across element snapshots", async () => {
    let text = ELEMENTS_TEXT;
    const { caller } = makeCaller((name) => {
      if (name === "mobile_list_elements_on_screen") {
        return { content: [{ type: "text", text }] };
      }
      return { content: [{ type: "text", text: "ok" }] };
    });
    const driver = new IosDriver({ caller });
    const base = await driver.snapshot(SIM_TARGET, {});
    text = text.replace('label="Login"', 'label="Login now"');
    const delta = await driver.snapshot(SIM_TARGET, { previous: base.state });
    expect(delta.treeDiff).toBe(true);
    expect(delta.text).toContain("~");
    expect(delta.text).toContain("Login now");
    const unchanged = await driver.snapshot(SIM_TARGET, { previous: delta.state });
    expect(unchanged.treeDiff).toBe(true);
    expect(unchanged.text).toContain("No change");
  });

  it("maps act kinds to real mobile-mcp v1.0.23 tools for simulator and device targets", async () => {
    const { caller, calls } = standardCaller();
    const driver = new IosDriver({ caller });
    await driver.snapshot(SIM_TARGET, {});
    const last = () => calls[calls.length - 1] as Call;

    const click = await driver.act(SIM_TARGET, { kind: "click", ref: "@e1" });
    expect(click).toMatchObject({ kind: "click", ref: "@e1", sideEffectDelivered: "yes" });
    expect(last()).toEqual({
      name: "mobile_click_on_screen_at_coordinates",
      args: { device: SIM_DEVICE, ref: "@e5" }
    });

    await driver.act(SIM_TARGET, { kind: "fill", ref: "@e2", text: "user@example.com" });
    expect(calls[calls.length - 2]).toEqual({
      name: "mobile_click_on_screen_at_coordinates",
      args: { device: SIM_DEVICE, ref: "@e6" }
    });
    expect(last()).toEqual({
      name: "mobile_fill_text",
      args: { device: SIM_DEVICE, text: "user@example.com" }
    });

    await driver.act(DEVICE_TARGET, { kind: "type", text: "hello" });
    expect(last()).toEqual({
      name: "mobile_type_keys",
      args: { device: REAL_DEVICE, text: "hello", submit: false }
    });
    await driver.act(DEVICE_TARGET, { kind: "press", key: "HOME" });
    expect(last()).toEqual({
      name: "mobile_press_button",
      args: { device: REAL_DEVICE, button: "HOME" }
    });
    await driver.act(DEVICE_TARGET, { kind: "scroll", direction: "down" });
    expect(last()).toEqual({
      name: "mobile_swipe_on_screen",
      args: { device: REAL_DEVICE, direction: "down" }
    });
    await driver.act(DEVICE_TARGET, { kind: "navigate", url: "https://example.com" });
    expect(last()).toEqual({
      name: "mobile_open_url",
      args: { device: REAL_DEVICE, url: "https://example.com" }
    });
    await driver.act(DEVICE_TARGET, { kind: "open", text: "com.apple.mobilesafari" });
    expect(last()).toEqual({
      name: "mobile_launch_app",
      args: { device: REAL_DEVICE, packageName: "com.apple.mobilesafari" }
    });

    for (const call of calls) {
      expect(call.args).not.toHaveProperty("deviceId");
      expect(call.name).not.toBe("mobile_click");
      expect(call.name).not.toBe("mobile_swipe");
    }

    await expect(driver.act(SIM_TARGET, { kind: "click", ref: "@e99" })).rejects.toMatchObject({ code: "stale_ref" });
    await expect(driver.act(SIM_TARGET, { kind: "click", ref: "@e3" })).rejects.toMatchObject({ code: "disabled" });
    await expect(driver.act(SIM_TARGET, { kind: "hover", ref: "@e1" })).rejects.toMatchObject({
      code: "unsupported_capability"
    });
  });

  it("uses element center x/y when upstream returned no native ref", async () => {
    const { caller, calls } = makeCaller((name) => {
      if (name === "mobile_list_elements_on_screen") {
        return { content: [{ type: "text", text: COORDINATE_ONLY_TEXT }] };
      }
      return { content: [{ type: "text", text: "ok" }] };
    });
    const driver = new IosDriver({ caller });
    const snap = await driver.snapshot(SIM_TARGET, {});
    expect(snap.refs["@e1"]?.key).toBeUndefined();
    await driver.act(SIM_TARGET, { kind: "click", ref: "@e1" });
    expect(calls.at(-1)).toEqual({
      name: "mobile_click_on_screen_at_coordinates",
      args: { device: SIM_DEVICE, x: 120, y: 210 }
    });
  });

  it("captures screenshots without unsupported format args, waits on snapshots and times out", async () => {
    let now = 0;
    let elements = ELEMENTS_TEXT;
    const { caller, calls } = makeCaller((name) => {
      if (name === "mobile_list_elements_on_screen") {
        return { content: [{ type: "text", text: elements }] };
      }
      if (name === "mobile_take_screenshot") {
        return { content: [{ type: "image", data: TINY_PNG, mimeType: "image/png" }] };
      }
      return { content: [{ type: "text", text: "ok" }] };
    });
    const driver = new IosDriver({
      caller,
      now: () => now,
      sleep: async (ms) => {
        now += Math.max(ms, 5);
      }
    });
    const shot = await driver.screenshot(DEVICE_TARGET, { fullPage: true });
    expect(shot).toMatchObject({ data: TINY_PNG, mimeType: "image/png", format: "png", width: 1, height: 1 });
    expect(calls[0]).toEqual({
      name: "mobile_take_screenshot",
      args: { device: REAL_DEVICE }
    });

    const textWait = await driver.wait(SIM_TARGET, { text: "Login", timeoutMs: 100, pollIntervalMs: 5 });
    expect(textWait.matched).toEqual({ text: "Login" });
    const goneWait = await driver.wait(SIM_TARGET, { gone: "Loading", timeoutMs: 100, pollIntervalMs: 5 });
    expect(goneWait.matched).toEqual({ gone: "Loading" });
    const enabledWait = await driver.wait(SIM_TARGET, { enabled: "Login", timeoutMs: 100, pollIntervalMs: 5 });
    expect(enabledWait.matched).toEqual({ enabledKey: "Login" });

    await expect(driver.wait(SIM_TARGET, { enabled: "@e3", timeoutMs: 15, pollIntervalMs: 5 })).rejects.toMatchObject({
      code: "wait_timeout",
      retryable: true
    });
    elements = [
      "One element per line: @ref Type",
      '@e1 Button label="Other" at=0,0 size=10x10'
    ].join("\n");
    await expect(driver.wait(SIM_TARGET, { text: "Never", timeoutMs: 15, pollIntervalMs: 5 })).rejects.toMatchObject({
      code: "wait_timeout"
    });
    await expect(driver.wait(SIM_TARGET, {})).rejects.toMatchObject({ code: "invalid_argument" });
  });

  it("maps tool errors, challenge pages and wrong surfaces", async () => {
    const errorCaller = makeCaller((name) => {
      if (name === "mobile_list_available_devices") {
        return { content: [{ type: "text", text: "Error: xcrun not found" }], isError: true };
      }
      return { content: [{ type: "text", text: "ok" }] };
    });
    await expect(new IosDriver({ caller: errorCaller.caller }).targets()).rejects.toMatchObject({
      code: "not_found"
    });

    const challengeCaller = makeCaller((name) => {
      if (name === "mobile_list_elements_on_screen") {
        return { content: [{ type: "text", text: "Error: challenge_detected by upstream" }], isError: true };
      }
      return { content: [{ type: "text", text: "ok" }] };
    });
    await expect(new IosDriver({ caller: challengeCaller.caller }).snapshot(SIM_TARGET, {})).rejects.toMatchObject({
      code: "challenge_detected",
      hint: expect.stringContaining("never bypasses")
    });

    const errorTextCaller = makeCaller((name) => {
      if (name === "mobile_list_elements_on_screen") {
        return { content: [{ type: "text", text: "Error: unsupported capability" }], isError: true };
      }
      return { content: [{ type: "text", text: "ok" }] };
    });
    await expect(new IosDriver({ caller: errorTextCaller.caller }).snapshot(SIM_TARGET, {})).rejects.toMatchObject({
      code: "unsupported_capability"
    });

    const { caller } = standardCaller();
    const driver = new IosDriver({ caller });
    await expect(driver.snapshot(parseTarget("android:PIXEL-1"), {})).rejects.toMatchObject({
      code: "invalid_argument"
    });
  });

  it("reports installed:false with one-line config guidance when mobile-mcp is missing", async () => {
    const driver = createIosDriver({ detect: () => false });
    const caps = await driver.capabilities();
    expect(caps).toMatchObject({
      installed: false,
      snapshot: false,
      act: false,
      wait: false,
      screenshot: false,
      targets: false,
      upstream: "@mobilenext/mobile-mcp",
      permissions: { installed: false }
    });
    expect(caps.notes).toContain("npx -y @mobilenext/mobile-mcp@latest");
    expect(caps.notes).toContain("Xcode");
    for (const call of [
      () => driver.targets(),
      () => driver.snapshot(SIM_TARGET, {}),
      () => driver.act(SIM_TARGET, { kind: "click", ref: "@e1" }),
      () => driver.wait(SIM_TARGET, { text: "x" }),
      () => driver.screenshot(SIM_TARGET)
    ]) {
      await expect(call()).rejects.toMatchObject({
        code: "unsupported_capability",
        hint: expect.stringContaining("@mobilenext/mobile-mcp")
      });
    }
    expect(MOBILE_MCP_INSTALL_HINT).toContain("Xcode");
    expect(MOBILE_MCP_INSTALL_HINT).toContain("iOS Simulator");
  });

  it("does not permanently cache negative or rejected availability probes, and coalesces concurrent probes", async () => {
    let attempts = 0;
    let releaseFirst: ((result: { stdout: string; stderr: string; exitCode: number }) => void) | undefined;
    const seenTimeouts: Array<number | undefined> = [];
    const driver = new IosDriver({
      exec: (_command, _args, options) => {
        attempts += 1;
        seenTimeouts.push(options?.timeoutMs);
        if (attempts === 1) {
          return new Promise((resolve) => {
            releaseFirst = resolve;
          });
        }
        return Promise.resolve({ stdout: "usage", stderr: "", exitCode: 0 });
      }
    });

    const p1 = driver.capabilities();
    const p2 = driver.capabilities();
    expect(attempts).toBe(1);
    releaseFirst?.({ stdout: "", stderr: "timed out", exitCode: 127 });
    const [c1, c2] = await Promise.all([p1, p2]);
    expect(c1.installed).toBe(false);
    expect(c2.installed).toBe(false);
    expect(seenTimeouts[0]).toBe(DEFAULT_MOBILE_PROBE_TIMEOUT_MS);
    expect(seenTimeouts[0]).toBe(15_000);

    // Retry after failed probe succeeds and caches positive result.
    expect((await driver.capabilities()).installed).toBe(true);
    expect(attempts).toBe(2);
    expect((await driver.capabilities()).installed).toBe(true);
    expect(attempts).toBe(2);

    // Rejected detect() is not permanently cached.
    let detectCalls = 0;
    const detectDriver = createIosDriver({
      detect: async () => {
        detectCalls += 1;
        if (detectCalls === 1) throw new Error("cold start error");
        return true;
      }
    });
    await expect(detectDriver.capabilities()).rejects.toThrow("cold start error");
    expect((await detectDriver.capabilities()).installed).toBe(true);
    expect(detectCalls).toBe(2);
  });

  it("fast-detects bundled @mobilenext/mobile-mcp without spawning, while missing override still returns false and retries", async () => {
    const start = Date.now();
    const bundledDriver = new IosDriver({ env: {} });
    const bundledCaps = await bundledDriver.capabilities();
    expect(bundledCaps.installed).toBe(true);
    expect(Date.now() - start).toBeLessThan(1000);

    const missingBinDriver = new IosDriver({
      env: { ANY_USE_MOBILE_MCP_BIN: "definitely-nonexistent-mobile-mcp-bin-xyz" }
    });
    expect((await missingBinDriver.capabilities()).installed).toBe(false);

    const tmpDir = mkdtempSync(join(os.tmpdir(), "any-use-ios-neg-cache-"));
    try {
      const scriptPath = join(tmpDir, "fake-mobile-mcp.mjs");
      const overrideDriver = new IosDriver({
        env: { ANY_USE_MOBILE_MCP_BIN: scriptPath }
      });
      expect((await overrideDriver.capabilities()).installed).toBe(false);
      writeFileSync(scriptPath, "process.exit(0);\n", "utf8");
      expect((await overrideDriver.capabilities()).installed).toBe(true);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
