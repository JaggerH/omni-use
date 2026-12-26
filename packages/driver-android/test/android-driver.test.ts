import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseTarget } from "@any-use/core";
import {
  AndroidDriver,
  DEFAULT_MOBILE_PROBE_TIMEOUT_MS,
  MOBILE_MCP_INSTALL_HINT,
  createAndroidDriver,
  type MobileMcpCaller,
  type MobileMcpToolResult
} from "../src/index.js";

const TINY_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const DEVICES = {
  devices: [
    { id: "emulator-5554", name: "Pixel 7", platform: "android", type: "emulator", version: "14", state: "online" },
    { id: "SIM-1", name: "iPhone 15", platform: "ios", type: "simulator", version: "17.0", state: "online" },
    { id: "DEV-1", name: "My iPhone", platform: "ios", type: "real", version: "17.0", state: "online" },
    { id: "emulator-5556", name: "Pixel 7", platform: "android", type: "emulator", version: "14", state: "offline" }
  ]
};

// Real @mobilenext/mobile-mcp v1.0.23 `mobile_list_elements_on_screen`
// default text format (format-elements.js).
const ELEMENTS_TEXT = [
  "One element per line: @ref Type text= label= name= value= id= at=x,y size=WxH [focused] [selected] [checked] [disabled]",
  '@e5 Button text="Accept" label="Accept" at=10,20 size=100,40',
  '@e6 TextField label="Email" value="dev@example.com" id="email" at=10,100 size=300,50 focused',
  '@e7 Button label="Continue" at=10,200 size=200,50 disabled'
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

const DEVICE = "emulator-5554";
const TARGET = parseTarget(`android:${DEVICE}`);

describe("AndroidDriver: thin @mobilenext/mobile-mcp v1.0.23 wrapper", () => {
  it("reports capabilities and lists only Android devices with real device payloads", async () => {
    const { caller, calls } = standardCaller();
    const driver = createAndroidDriver({ caller });
    expect(driver).toBeInstanceOf(AndroidDriver);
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
    expect(caps.actions).toEqual(
      expect.arrayContaining(["click", "type", "fill", "press", "scroll", "navigate", "open"])
    );
    expect(caps.notes).toContain("@mobilenext/mobile-mcp");

    const targets = await driver.targets();
    expect(targets.map((item) => item.target)).toEqual(["android:emulator-5554", "android:emulator-5556"]);
    expect(targets[0]).toMatchObject({
      surface: "android",
      title: "Pixel 7",
      active: true,
      meta: { deviceId: "emulator-5554", upstream: "@mobilenext/mobile-mcp" }
    });
    expect(targets[1]).toMatchObject({ active: false });
    expect(calls[0]).toEqual({ name: "mobile_list_available_devices", args: {} });
  });

  it("snapshots via mobile_list_elements_on_screen preserving upstream @eN refs", async () => {
    const { caller, calls } = standardCaller();
    const driver = new AndroidDriver({ caller });
    const first = await driver.snapshot(TARGET, {});
    expect(first.text).toContain('- Button "Accept" [ref=@e1]');
    expect(first.text).toContain('- TextField "Email" value="dev@example.com" [focused] [ref=@e2]');
    expect(first.text).toContain('- Button "Continue" [disabled] [ref=@e3]');
    expect(first.refs["@e1"]).toEqual({ role: "Button", name: "Accept", key: "@e5" });
    expect(first.refs["@e2"]).toEqual({ role: "TextField", name: "Email", key: "@e6" });
    expect(first.refs["@e3"]).toEqual({ role: "Button", name: "Continue", key: "@e7" });
    expect(first.nodeCount).toBe(3);
    expect(calls[0]).toEqual({
      name: "mobile_list_elements_on_screen",
      args: { device: DEVICE }
    });
    expect(calls.some((call) => call.name === "mobile_get_accessibility_snapshot")).toBe(false);

    const query = await driver.snapshot(TARGET, { query: "email", fullTree: true });
    expect(query.text).toContain('TextField "Email"');
    expect(query.text).not.toContain("Accept");
  });

  it("supports incremental treeDiff across element snapshots", async () => {
    let text = ELEMENTS_TEXT;
    const { caller } = makeCaller((name) => {
      if (name === "mobile_list_elements_on_screen") {
        return { content: [{ type: "text", text }] };
      }
      return { content: [{ type: "text", text: "ok" }] };
    });
    const driver = new AndroidDriver({ caller });
    const base = await driver.snapshot(TARGET, {});
    text = text.replace('label="Accept"', 'label="Accept all"');
    const delta = await driver.snapshot(TARGET, { previous: base.state });
    expect(delta.treeDiff).toBe(true);
    expect(delta.text).toContain("~");
    expect(delta.text).toContain("Accept all");
    const unchanged = await driver.snapshot(TARGET, { previous: delta.state });
    expect(unchanged.treeDiff).toBe(true);
    expect(unchanged.text).toContain("No change");
  });

  it("maps every act kind to official mobile-mcp v1.0.23 tools and params", async () => {
    const { caller, calls } = standardCaller();
    const driver = new AndroidDriver({ caller });
    await driver.snapshot(TARGET, {});
    const last = () => calls[calls.length - 1] as Call;

    const click = await driver.act(TARGET, { kind: "click", ref: "@e1" });
    expect(click).toMatchObject({ kind: "click", ref: "@e1", sideEffectDelivered: "yes" });
    expect(last()).toEqual({
      name: "mobile_click_on_screen_at_coordinates",
      args: { device: DEVICE, ref: "@e5" }
    });

    await driver.act(TARGET, { kind: "focus", ref: "@e1" });
    expect(last()).toEqual({
      name: "mobile_click_on_screen_at_coordinates",
      args: { device: DEVICE, ref: "@e5" }
    });

    await driver.act(TARGET, { kind: "fill", ref: "@e2", text: "a@b.c" });
    expect(calls[calls.length - 2]).toEqual({
      name: "mobile_click_on_screen_at_coordinates",
      args: { device: DEVICE, ref: "@e6" }
    });
    expect(last()).toEqual({
      name: "mobile_fill_text",
      args: { device: DEVICE, text: "a@b.c" }
    });

    await driver.act(TARGET, { kind: "type", ref: "@e2", text: " more" });
    expect(calls[calls.length - 2]).toEqual({
      name: "mobile_click_on_screen_at_coordinates",
      args: { device: DEVICE, ref: "@e6" }
    });
    expect(last()).toEqual({
      name: "mobile_type_keys",
      args: { device: DEVICE, text: " more", submit: false }
    });
    await driver.act(TARGET, { kind: "type", text: "focused" });
    expect(last()).toEqual({
      name: "mobile_type_keys",
      args: { device: DEVICE, text: "focused", submit: false }
    });

    await driver.act(TARGET, { kind: "press", key: "ENTER" });
    expect(last()).toEqual({
      name: "mobile_press_button",
      args: { device: DEVICE, button: "ENTER" }
    });
    await driver.act(TARGET, { kind: "key", key: "BACK" });
    expect(last()).toEqual({
      name: "mobile_press_button",
      args: { device: DEVICE, button: "BACK" }
    });

    await driver.act(TARGET, { kind: "scroll", direction: "up", amount: 400 });
    expect(last()).toEqual({
      name: "mobile_swipe_on_screen",
      args: { device: DEVICE, direction: "up", distance: 400 }
    });
    await driver.act(TARGET, { kind: "scroll", direction: "down" });
    expect(last()).toEqual({
      name: "mobile_swipe_on_screen",
      args: { device: DEVICE, direction: "down" }
    });

    await driver.act(TARGET, { kind: "navigate", url: "https://example.com" });
    expect(last()).toEqual({
      name: "mobile_open_url",
      args: { device: DEVICE, url: "https://example.com" }
    });
    await driver.act(TARGET, { kind: "goto", url: "https://example.com/goto" });
    expect(last()).toEqual({
      name: "mobile_open_url",
      args: { device: DEVICE, url: "https://example.com/goto" }
    });
    await driver.act(TARGET, { kind: "open", url: "https://example.com/open" });
    expect(last()).toEqual({
      name: "mobile_open_url",
      args: { device: DEVICE, url: "https://example.com/open" }
    });
    await driver.act(TARGET, { kind: "open", text: "com.example.app" });
    expect(last()).toEqual({
      name: "mobile_launch_app",
      args: { device: DEVICE, packageName: "com.example.app" }
    });

    for (const call of calls) {
      expect(call.args).not.toHaveProperty("deviceId");
      expect(call.name).not.toBe("mobile_click");
    }

    await expect(driver.act(TARGET, { kind: "click", ref: "@e99" })).rejects.toMatchObject({ code: "stale_ref" });
    await expect(driver.act(TARGET, { kind: "click", ref: "@e3" })).rejects.toMatchObject({ code: "disabled" });
    await expect(driver.act(TARGET, { kind: "click" })).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(driver.act(TARGET, { kind: "hover", ref: "@e1" })).rejects.toMatchObject({
      code: "unsupported_capability"
    });
    await expect(driver.act(TARGET, { kind: "open" })).rejects.toMatchObject({ code: "invalid_argument" });
  });

  it("falls back to element center x/y when upstream returned no native ref", async () => {
    const { caller, calls } = makeCaller((name) => {
      if (name === "mobile_list_elements_on_screen") {
        return { content: [{ type: "text", text: COORDINATE_ONLY_TEXT }] };
      }
      return { content: [{ type: "text", text: "ok" }] };
    });
    const driver = new AndroidDriver({ caller });
    const snap = await driver.snapshot(TARGET, {});
    expect(snap.refs["@e1"]?.key).toBeUndefined();
    await driver.act(TARGET, { kind: "click", ref: "@e1" });
    expect(calls.at(-1)).toEqual({
      name: "mobile_click_on_screen_at_coordinates",
      args: { device: DEVICE, x: 120, y: 210 }
    });
  });

  it("captures screenshots through mobile_take_screenshot without unsupported format args", async () => {
    const { caller, calls } = standardCaller();
    const driver = new AndroidDriver({ caller });
    const shot = await driver.screenshot(TARGET, {});
    expect(shot).toMatchObject({ data: TINY_PNG, mimeType: "image/png", format: "png", width: 1, height: 1 });
    expect(calls[0]).toEqual({ name: "mobile_take_screenshot", args: { device: DEVICE } });
    const requested = await driver.screenshot(TARGET, { format: "jpeg" });
    expect(calls[1]).toEqual({ name: "mobile_take_screenshot", args: { device: DEVICE } });
    expect(requested.mimeType).toBe("image/png");
  });

  it("implements wait by polling snapshots and times out cleanly", async () => {
    let elements = ELEMENTS_TEXT;
    let now = 0;
    const { caller } = makeCaller((name) => {
      if (name === "mobile_list_elements_on_screen") {
        return { content: [{ type: "text", text: elements }] };
      }
      return { content: [{ type: "text", text: "ok" }] };
    });
    const driver = new AndroidDriver({
      caller,
      now: () => now,
      sleep: async (ms) => {
        now += Math.max(ms, 5);
      }
    });
    const textWait = await driver.wait(TARGET, { text: "Accept", timeoutMs: 100, pollIntervalMs: 5 });
    expect(textWait.matched).toEqual({ text: "Accept" });
    const gone = await driver.wait(TARGET, { gone: "Loading", timeoutMs: 100, pollIntervalMs: 5 });
    expect(gone.matched).toEqual({ gone: "Loading" });
    const enabledText = await driver.wait(TARGET, { enabled: "Accept", timeoutMs: 100, pollIntervalMs: 5 });
    expect(enabledText.matched).toEqual({ enabledKey: "Accept" });
    const enabledRef = await driver.wait(TARGET, { enabled: "@e1", timeoutMs: 100, pollIntervalMs: 5 });
    expect(enabledRef.matched).toEqual({ enabledRef: "@e1" });

    await expect(driver.wait(TARGET, { enabled: "@e3", timeoutMs: 15, pollIntervalMs: 5 })).rejects.toMatchObject({
      code: "wait_timeout",
      retryable: true
    });
    elements = [
      "One element per line: @ref Type",
      '@e1 Button label="Other" at=0,0 size=10,10'
    ].join("\n");
    await expect(driver.wait(TARGET, { text: "Never", timeoutMs: 15, pollIntervalMs: 5 })).rejects.toMatchObject({
      code: "wait_timeout"
    });
    await expect(driver.wait(TARGET, {})).rejects.toMatchObject({ code: "invalid_argument" });
  });

  it("maps tool errors, challenge pages and wrong surfaces", async () => {
    const errorCaller = makeCaller((name) => {
      if (name === "mobile_list_available_devices") {
        return { content: [{ type: "text", text: "Error: permission denied by adb" }], isError: true };
      }
      return { content: [{ type: "text", text: "ok" }] };
    });
    const errorDriver = new AndroidDriver({ caller: errorCaller.caller });
    await expect(errorDriver.targets()).rejects.toMatchObject({ code: "permission_denied" });

    const challengeCaller = makeCaller((name) => {
      if (name === "mobile_list_elements_on_screen") {
        return { content: [{ type: "text", text: '@e1 Heading text="Verify you are human" at=0,0 size=100,20' }] };
      }
      return { content: [{ type: "text", text: "ok" }] };
    });
    const challengeDriver = new AndroidDriver({ caller: challengeCaller.caller });
    await expect(challengeDriver.snapshot(TARGET, {})).rejects.toMatchObject({ code: "challenge_detected" });

    const errorTextCaller = makeCaller((name) => {
      if (name === "mobile_list_elements_on_screen") {
        return { content: [{ type: "text", text: "Error: unsupported capability" }], isError: true };
      }
      return { content: [{ type: "text", text: "ok" }] };
    });
    await expect(new AndroidDriver({ caller: errorTextCaller.caller }).snapshot(TARGET, {})).rejects.toMatchObject({
      code: "unsupported_capability"
    });

    const { caller } = standardCaller();
    const driver = new AndroidDriver({ caller });
    await expect(driver.snapshot(parseTarget("ios:sim/SIM-1"), {})).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(driver.act(parseTarget("ios:sim/SIM-1"), { kind: "click", ref: "@e1" })).rejects.toMatchObject({
      code: "invalid_argument"
    });
  });

  it("reports installed:false with one-line config guidance when mobile-mcp is missing", async () => {
    const driver = createAndroidDriver({ detect: () => false });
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
    for (const call of [
      () => driver.targets(),
      () => driver.snapshot(TARGET, {}),
      () => driver.act(TARGET, { kind: "click", ref: "@e1" }),
      () => driver.wait(TARGET, { text: "x" }),
      () => driver.screenshot(TARGET)
    ]) {
      await expect(call()).rejects.toMatchObject({
        code: "unsupported_capability",
        hint: expect.stringContaining("@mobilenext/mobile-mcp")
      });
    }
    expect(MOBILE_MCP_INSTALL_HINT).toContain("npx -y @mobilenext/mobile-mcp@latest");
  });

  it("probes npx via injectable exec when no caller is injected", async () => {
    const seen: Array<{ command: string; args: string[]; timeoutMs?: number }> = [];
    const driver = new AndroidDriver({
      exec: async (command, args, options) => {
        seen.push({ command, args, timeoutMs: options?.timeoutMs });
        return { stdout: "", stderr: "", exitCode: 0 };
      }
    });
    const caps = await driver.capabilities();
    expect(caps.installed).toBe(true);
    expect([seen[0]?.command, ...(seen[0]?.args ?? [])]).toEqual([
      "npx",
      "--no-install",
      "@mobilenext/mobile-mcp",
      "--help"
    ]);
    expect(seen[0]?.timeoutMs).toBe(DEFAULT_MOBILE_PROBE_TIMEOUT_MS);
    expect(seen[0]?.timeoutMs).toBe(15_000);
  });

  it("reports Android/adb install hint without mentioning Xcode or iOS Simulator", async () => {
    expect(MOBILE_MCP_INSTALL_HINT).toMatch(/android/i);
    expect(MOBILE_MCP_INSTALL_HINT).toMatch(/\badb\b/i);
    expect(MOBILE_MCP_INSTALL_HINT).not.toMatch(/xcode/i);
    expect(MOBILE_MCP_INSTALL_HINT).not.toMatch(/ios simulator/i);

    const driver = createAndroidDriver({ detect: () => false });
    const caps = await driver.capabilities();
    expect(caps.notes).toMatch(/android/i);
    expect(caps.notes).toMatch(/\badb\b/i);
    expect(caps.notes).not.toMatch(/xcode/i);
    expect(caps.notes).not.toMatch(/ios simulator/i);

    await expect(driver.targets()).rejects.toMatchObject({
      code: "unsupported_capability",
      hint: expect.stringMatching(/adb/i)
    });
    try {
      await driver.targets();
      expect.unreachable("expected unsupported_capability");
    } catch (error) {
      const hint = (error as { hint?: string }).hint ?? "";
      expect(hint).toMatch(/android/i);
      expect(hint).toMatch(/\badb\b/i);
      expect(hint).not.toMatch(/xcode/i);
      expect(hint).not.toMatch(/ios simulator/i);
    }
  });

  it("does not permanently cache negative or rejected availability probes, and caches positive results", async () => {
    let attempts = 0;
    const execDriver = new AndroidDriver({
      exec: async () => {
        attempts += 1;
        if (attempts === 1) {
          return { stdout: "", stderr: "timed out", exitCode: 127 };
        }
        return { stdout: "usage", stderr: "", exitCode: 0 };
      }
    });

    expect((await execDriver.capabilities()).installed).toBe(false);
    expect(attempts).toBe(1);
    expect((await execDriver.capabilities()).installed).toBe(true);
    expect(attempts).toBe(2);
    // Positive detection is cached so subsequent calls do not re-probe.
    expect((await execDriver.capabilities()).installed).toBe(true);
    expect(attempts).toBe(2);

    // Rejection on first detect() also clears cache so the next call retries.
    let detectCalls = 0;
    const detectDriver = createAndroidDriver({
      detect: async () => {
        detectCalls += 1;
        if (detectCalls === 1) throw new Error("transient probe error");
        if (detectCalls === 2) return false;
        return true;
      }
    });
    await expect(detectDriver.capabilities()).rejects.toThrow("transient probe error");
    expect((await detectDriver.capabilities()).installed).toBe(false);
    expect((await detectDriver.capabilities()).installed).toBe(true);
    expect((await detectDriver.capabilities()).installed).toBe(true);
    expect(detectCalls).toBe(3);
  });

  it("coalesces concurrent in-flight availability probes and retries after a failed probe settles", async () => {
    let probeCount = 0;
    let releaseFirst: ((ok: boolean) => void) | undefined;
    const driver = createAndroidDriver({
      detect: () => {
        probeCount += 1;
        if (probeCount === 1) {
          return new Promise<boolean>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return true;
      }
    });

    const p1 = driver.capabilities();
    const p2 = driver.capabilities();
    expect(probeCount).toBe(1);
    releaseFirst?.(false);
    const [c1, c2] = await Promise.all([p1, p2]);
    expect(c1.installed).toBe(false);
    expect(c2.installed).toBe(false);
    expect(probeCount).toBe(1);

    // Third call after settlement retries and succeeds, then caches positive result.
    const c3 = await driver.capabilities();
    expect(c3.installed).toBe(true);
    expect(probeCount).toBe(2);
    const c4 = await driver.capabilities();
    expect(c4.installed).toBe(true);
    expect(probeCount).toBe(2);
  });

  it("fast-detects bundled @mobilenext/mobile-mcp without spawning, while missing override still returns false and retries", async () => {
    const start = Date.now();
    const bundledDriver = new AndroidDriver({ env: {} });
    const bundledCaps = await bundledDriver.capabilities();
    const elapsedMs = Date.now() - start;
    expect(bundledCaps.installed).toBe(true);
    expect(elapsedMs).toBeLessThan(1000);

    // Explicitly overridden nonexistent binary must return false.
    const missingBinDriver = new AndroidDriver({
      env: { ANY_USE_MOBILE_MCP_BIN: "definitely-nonexistent-mobile-mcp-bin-xyz" }
    });
    expect((await missingBinDriver.capabilities()).installed).toBe(false);

    // Explicitly overridden JS script that is initially missing recovers once created.
    const tmpDir = mkdtempSync(join(os.tmpdir(), "any-use-mobile-neg-cache-"));
    try {
      const scriptPath = join(tmpDir, "fake-mobile-mcp.mjs");
      const overrideDriver = new AndroidDriver({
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
