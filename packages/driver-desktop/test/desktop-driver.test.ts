import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AnyError, formatTarget, parseTarget, type A11yNode, type DesktopTarget } from "@any-use/core";
import {
  AgentDesktopCliBackend,
  DESKTOP_INSTALL_HINTS,
  DesktopA11yDriver,
  OpenComputerUseMcpBackend,
  detectDesktopBackend,
  parseOrcaTreeText,
  parseWinHwnd,
  type AgentDesktopMcpCaller,
  type ExecCommandFn,
  type ExecCommandOptions,
  type ExecCommandResult,
  type OpenComputerUseMcpCaller,
  type OpenComputerUseMcpToolResult
} from "../src/index.js";

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

interface RecordedCall {
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  input?: string;
}

type Handler = (
  command: string,
  args: string[],
  options?: ExecCommandOptions
) => ExecCommandResult | undefined;

function makeExec(handler: Handler): { exec: ExecCommandFn; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const exec: ExecCommandFn = async (command, args, options) => {
    calls.push({
      command,
      args: [...args],
      ...(options?.env !== undefined ? { env: { ...options.env } } : {}),
      ...(options?.input !== undefined ? { input: options.input } : {})
    });
    const result = handler(command, args, options);
    if (result === undefined) {
      return { stdout: "", stderr: `${command}: command not found`, exitCode: 127 };
    }
    return result;
  };
  return { exec, calls };
}

function jsonOk(value: unknown, exitCode = 0): ExecCommandResult {
  return { stdout: JSON.stringify(value), stderr: "", exitCode };
}

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function desktopTarget(spec: string): DesktopTarget {
  const target = parseTarget(spec);
  if (target.surface !== "desktop") throw new Error(`expected desktop target: ${spec}`);
  return target;
}

async function expectAnyError(promise: Promise<unknown>, code: string): Promise<AnyError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(AnyError);
    expect((error as AnyError).code).toBe(code);
    return error as AnyError;
  }
  throw new Error(`expected AnyError(${code}) but promise resolved`);
}

// ---------------------------------------------------------------------------
// Strict agent-desktop v1.4.1 CLI contract simulator
// ---------------------------------------------------------------------------

const AGENT_DESKTOP_COMMANDS = new Set([
  "status",
  "list-windows",
  "list-apps",
  "snapshot",
  "click",
  "right-click",
  "type",
  "set-value",
  "focus",
  "focus-window",
  "press",
  "scroll",
  "launch",
  "screenshot"
]);

function assertAgentDesktopContract(args: string[]): void {
  // Real agent-desktop prints a JSON envelope by default: --json and
  // --no-screenshot do not exist and must never be passed.
  expect(args).not.toContain("--json");
  expect(args).not.toContain("--no-screenshot");
  let index = 0;
  if (args[index] === "--headed") index += 1;
  const command = args[index];
  expect(command).toBeDefined();
  expect(AGENT_DESKTOP_COMMANDS.has(command ?? "")).toBe(true);
}

function agEnvelope(command: string, data: unknown): Record<string, unknown> {
  return { version: "2.7", ok: true, command, data };
}

function agErrorEnvelope(
  command: string,
  code: string,
  message: string,
  disposition: Record<string, unknown> = { delivery: "not_delivered", retry: "safe" },
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    version: "2.7",
    ok: false,
    command,
    error: { code, message, disposition, ...extra }
  };
}

function createAgentDesktopSimulator() {
  const state = {
    permissions: {
      accessibility: { state: "granted" },
      screen_recording: { state: "granted" },
      automation: { state: "not_required" }
    } as Record<string, unknown>,
    deliveryByCommand: {
      "right-click": "delivered_verified",
      "set-value": "delivered_verified"
    } as Record<string, string | undefined>,
    errorByCommand: new Map<string, Record<string, unknown>>(),
    snapshotCalls: [] as string[][]
  };

  const tree = () => ({
    role: "window",
    name: "Notes",
    bounds: { x: 0, y: 0, width: 800, height: 600 },
    children: [
      {
        role: "button",
        name: "Save",
        description: "Save the note",
        ref_id: "@s8f3k2p9:e1",
        available_actions: ["Press"],
        bounds: { x: 10, y: 20, width: 80, height: 30 }
      },
      {
        role: "textfield",
        name: "Body",
        value: "hello",
        ref_id: "@s8f3k2p9:e2",
        states: ["focused"],
        bounds: { x: 10, y: 100, width: 300, height: 40 }
      },
      {
        role: "button",
        name: "Continue",
        ref_id: "@s8f3k2p9:e3",
        states: ["disabled"],
        bounds: { x: 10, y: 200, width: 100, height: 30 }
      },
      { role: "statictext", name: "Saved" }
    ]
  });

  const handler: Handler = (command, args, options) => {
    if (command !== "agent-desktop") return undefined;
    if (args[0] === "--version") return { stdout: "1.4.1\n", stderr: "", exitCode: 0 };
    assertAgentDesktopContract(args);
    const offset = args[0] === "--headed" ? 1 : 0;
    const sub = args[offset] as string;
    const errored = state.errorByCommand.get(sub);
    if (errored !== undefined) {
      state.errorByCommand.delete(sub);
      return jsonOk(errored, 1);
    }
    if (sub === "status") {
      return jsonOk(
        agEnvelope("status", {
          platform: "linux",
          version: "1.4.1",
          permissions: state.permissions,
          supported_surfaces: ["window", "menu"]
        })
      );
    }
    if (sub === "list-windows") {
      return jsonOk(
        agEnvelope("list-windows", [
          {
            id: "w-1",
            title: "Notes — Untitled",
            app_name: "Notes",
            pid: 42,
            is_focused: true,
            bounds: { x: 0, y: 0, width: 800, height: 600 }
          },
          { id: "w-2", title: "Scratch", app_name: "Notes", pid: 42, is_focused: false }
        ])
      );
    }
    if (sub === "list-apps") {
      return jsonOk(agEnvelope("list-apps", { apps: [{ name: "Notes", pid: 42 }] }));
    }
    if (sub === "snapshot") {
      state.snapshotCalls.push([...args]);
      return jsonOk(
        agEnvelope("snapshot", {
          app: "Notes",
          snapshot_id: "s8f3k2p9",
          ref_count: 3,
          complete: true,
          tree: tree()
        })
      );
    }
    if (sub === "screenshot") {
      return jsonOk(
        agEnvelope("screenshot", {
          data: TINY_PNG_BASE64,
          format: "png",
          width: 800,
          height: 600,
          scale_factor: 1
        })
      );
    }
    if (sub === "click" && args[offset + 1] === "@s8f3k2p9:e3") {
      return jsonOk(
        agEnvelope("click", {
          action: "click",
          disposition: { delivery: "delivered_verified", retry: "unsafe" }
        })
      );
    }
    if (sub === "type") {
      expect(args).toContain("--stdin");
      expect(options?.input).toBeDefined();
      return jsonOk(
        agEnvelope("type", {
          action: "type_text",
          disposition: { delivery: "delivered_unverified", retry: "unsafe" }
        })
      );
    }
    if (sub === "set-value") {
      return jsonOk(
        agEnvelope("set-value", {
          action: "set_value",
          disposition: { delivery: "not_delivered", retry: "safe" }
        })
      );
    }
    const delivery = state.deliveryByCommand[sub] ?? "delivered_verified";
    return jsonOk(
      agEnvelope(sub, {
        action: sub,
        disposition: { delivery, retry: delivery === "delivered_verified" ? "unsafe" : "safe" }
      })
    );
  };

  return { handler, state };
}

describe("desktop backend auto-detection", () => {
  it("prefers agent-desktop when installed", async () => {
    const { exec, calls } = makeExec((command, args) => {
      if (command === "agent-desktop" && args[0] === "--version") {
        return { stdout: "1.4.1", stderr: "", exitCode: 0 };
      }
      return undefined;
    });
    const backend = await detectDesktopBackend({ exec, platform: "linux" });
    expect(backend?.kind).toBe("agent-desktop");
    expect(backend?.platform).toBe("linux");
    expect(backend).toBeInstanceOf(AgentDesktopCliBackend);
    expect(calls.map((call) => call.command)).toEqual(["agent-desktop"]);
    expect(calls[0]?.args).toEqual(["--version"]);
  });

  it("falls back to orca computer when agent-desktop is missing", async () => {
    const { exec, calls } = makeExec((command, args) => {
      if (command === "orca" && args[0] === "computer" && args[1] === "--help") {
        return { stdout: "Usage: orca computer", stderr: "", exitCode: 0 };
      }
      return undefined;
    });
    const backend = await detectDesktopBackend({ exec, platform: "linux" });
    expect(backend?.kind).toBe("orca-computer");
    expect(calls.map((call) => call.command)).toEqual(["agent-desktop", "orca"]);
    expect(calls[1]?.args).toEqual(["computer", "--help"]);
  });

  it("falls back to open-computer-use (ocu) when agent-desktop and orca are missing", async () => {
    const { exec, calls } = makeExec((command, args) => {
      if (command === "ocu" && args[0] === "--version") {
        return { stdout: "1.1.7", stderr: "", exitCode: 0 };
      }
      return undefined;
    });
    const backend = await detectDesktopBackend({ exec, platform: "darwin" });
    expect(backend?.kind).toBe("open-computer-use");
    expect(backend).toBeInstanceOf(OpenComputerUseMcpBackend);
    expect(backend?.platform).toBe("darwin");
    expect(calls.map((call) => call.command)).toEqual(["agent-desktop", "orca", "ocu"]);
    expect(calls[2]?.args).toEqual(["--version"]);
  });

  it("detects the open-computer-use canonical binary when ocu alias is absent", async () => {
    const { exec, calls } = makeExec((command, args) => {
      if (command === "open-computer-use" && args[0] === "--version") {
        return { stdout: "1.1.7", stderr: "", exitCode: 0 };
      }
      return undefined;
    });
    const backend = await detectDesktopBackend({ exec, platform: "darwin" });
    expect(backend?.kind).toBe("open-computer-use");
    expect(calls.map((call) => call.command)).toEqual([
      "agent-desktop",
      "orca",
      "ocu",
      "open-computer-use"
    ]);
  });

  it("returns null when no official desktop engine is installed", async () => {
    const { exec } = makeExec(() => undefined);
    const backend = await detectDesktopBackend({ exec, platform: "darwin" });
    expect(backend).toBeNull();
  });
});

describe("AgentDesktopCliBackend: real agent-desktop CLI contract", () => {
  function setup(): {
    driver: DesktopA11yDriver;
    state: ReturnType<typeof createAgentDesktopSimulator>["state"];
    calls: RecordedCall[];
  } {
    const sim = createAgentDesktopSimulator();
    const { exec, calls } = makeExec(sim.handler);
    // Prefer injecting the backend directly so tests exercise the protocol
    // adapter without extra capability probe syscalls.
    const backend = new AgentDesktopCliBackend({ exec, platform: "linux" });
    const driver = new DesktopA11yDriver({ backend });
    return { driver, state: sim.state, calls };
  }

  it("reports capabilities and parses status permissions", async () => {
    const { driver } = setup();
    const caps = await driver.capabilities();
    expect(caps.backend).toBe("agent-desktop");
    expect(caps.installed).toBe(true);
    expect(caps.permissions).toEqual({ accessibility: true, screenRecording: true });
    expect(caps.actions).toEqual([
      "click",
      "right-click",
      "type",
      "fill",
      "press",
      "key",
      "scroll",
      "focus",
      "open"
    ]);
  });

  it("lists desktop:app and desktop:window targets from list-windows", async () => {
    const { driver, calls } = setup();
    const targets = await driver.targets();
    expect(targets).toEqual([
      {
        target: "desktop:app/Notes",
        surface: "desktop",
        title: "Notes",
        pid: 42,
        active: true,
        meta: { kind: "app", backend: "agent-desktop" }
      },
      {
        target: "desktop:window/w-1",
        surface: "desktop",
        title: "Notes — Untitled",
        pid: 42,
        active: true,
        meta: { kind: "window", app: "Notes", backend: "agent-desktop" }
      },
      {
        target: "desktop:window/w-2",
        surface: "desktop",
        title: "Scratch",
        pid: 42,
        active: false,
        meta: { kind: "window", app: "Notes", backend: "agent-desktop" }
      }
    ]);
    expect(calls.some((call) => call.command === "agent-desktop" && call.args[0] === "list-windows")).toBe(
      true
    );
  });

  it("falls back to list-apps when list-windows is unavailable", async () => {
    const { exec, calls } = makeExec((command, args) => {
      if (command !== "agent-desktop") return undefined;
      if (args[0] === "status") {
        return jsonOk(
          agEnvelope("status", {
            permissions: {
              accessibility: { state: "granted" },
              screen_recording: { state: "granted" }
            }
          })
        );
      }
      if (args[0] === "list-windows") {
        return jsonOk(agErrorEnvelope("list-windows", "ACTION_NOT_SUPPORTED", "not supported"), 1);
      }
      if (args[0] === "list-apps") {
        return jsonOk(agEnvelope("list-apps", { apps: [{ name: "Finder", pid: 5 }] }));
      }
      return undefined;
    });
    const driver = new DesktopA11yDriver({ backend: new AgentDesktopCliBackend({ exec, platform: "linux" }) });
    const targets = await driver.targets();
    expect(targets.map((item) => item.target)).toEqual(["desktop:app/Finder"]);
    expect(calls.map((call) => call.args[0])).toEqual(["status", "list-windows", "list-apps"]);
  });

  it("snapshots with real flags and preserves qualified refs in node keys", async () => {
    const { driver, calls } = setup();
    const target = parseTarget("desktop:app/Notes");
    const snap = await driver.snapshot(target);

    expect(snap.text).toContain('button "Save" [ref=@e1]');
    expect(snap.text).toContain('textfield "Body" value="hello" [focused] [ref=@e2]');
    expect(snap.text).toContain('button "Continue" [disabled] [ref=@e3]');
    expect(snap.refs["@e1"]).toEqual({
      role: "button",
      name: "Save",
      key: "@s8f3k2p9:e1",
      rect: { x: 10, y: 20, width: 80, height: 30 }
    });
    expect(snap.refs["@e2"]?.key).toBe("@s8f3k2p9:e2");
    expect(snap.refs["@e3"]?.key).toBe("@s8f3k2p9:e3");
    const snapshotCall = calls.filter((call) => call.args[0] === "snapshot").at(-1);
    expect(snapshotCall?.args).toEqual(["snapshot", "--app", "Notes", "--include-bounds"]);
    expect(snapshotCall?.args).not.toContain("--json");
    expect(snapshotCall?.args).not.toContain("--no-screenshot");

    await driver.snapshot(target, { interactive: true, maxDepth: 3 });
    expect(calls.filter((call) => call.args[0] === "snapshot").at(-1)?.args).toEqual([
      "snapshot",
      "--app",
      "Notes",
      "-i",
      "--max-depth",
      "3",
      "--include-bounds"
    ]);

    await driver.snapshot(target, { compact: true });
    expect(calls.filter((call) => call.args[0] === "snapshot").at(-1)?.args).toEqual([
      "snapshot",
      "--app",
      "Notes",
      "--compact",
      "--include-bounds"
    ]);

    const windowTarget = parseTarget("desktop:window/w-1");
    await driver.snapshot(windowTarget);
    expect(calls.filter((call) => call.args[0] === "snapshot").at(-1)?.args).toEqual([
      "snapshot",
      "--window-id",
      "w-1",
      "--include-bounds"
    ]);
  });

  it("maps every action to real agent-desktop subcommands and keeps background-first focus routing", async () => {
    const { driver, calls } = setup();
    const target = parseTarget("desktop:app/Notes");
    await driver.snapshot(target);

    const click = await driver.act(target, { kind: "click", ref: "@e1" });
    expect(click).toMatchObject({ kind: "click", ref: "@e1", sideEffectDelivered: "yes", delivery: "background" });
    expect(calls.at(-1)?.args).toEqual(["click", "@s8f3k2p9:e1"]);

    const foreground = await driver.act(target, { kind: "click", ref: "@e1", foreground: true });
    expect(foreground.sideEffectDelivered).toBe("yes");
    expect(foreground.delivery).toBe("background");
    expect(calls.at(-1)?.args).toEqual(["click", "@s8f3k2p9:e1"]);

    const callsBeforeRightClick = calls.length;
    await expectAnyError(driver.act(target, { kind: "right-click", ref: "@e1" }), "background_unavailable");
    expect(calls.length).toBe(callsBeforeRightClick);
    const rightClicked = await driver.act(target, { kind: "right-click", ref: "@e1", foreground: true });
    expect(rightClicked).toMatchObject({
      kind: "right-click",
      ref: "@e1",
      sideEffectDelivered: "yes",
      delivery: "foreground"
    });
    expect(calls.at(-1)?.args).toEqual(["--headed", "right-click", "@s8f3k2p9:e1"]);

    const typed = await driver.act(target, { kind: "type", ref: "@e2", text: "hello world" });
    expect(typed.sideEffectDelivered).toBe("maybe");
    expect(typed.delivery).toBe("background");
    expect(calls.at(-1)?.args).toEqual(["type", "@s8f3k2p9:e2", "--stdin"]);
    expect(calls.at(-1)?.input).toBe("hello world");

    const typeForeground = await driver.act(target, { kind: "type", ref: "@e2", text: " again", foreground: true });
    expect(typeForeground.delivery).toBe("background");
    expect(calls.at(-1)?.args).toEqual(["type", "@s8f3k2p9:e2", "--stdin"]);
    expect(calls.at(-1)?.input).toBe(" again");

    const filled = await driver.act(target, { kind: "fill", ref: "@e2", text: "new value" });
    expect(filled.sideEffectDelivered).toBe("no");
    expect(filled.delivery).toBe("background");
    expect(calls.at(-1)?.args).toEqual(["set-value", "@s8f3k2p9:e2", "new value"]);

    const fillForeground = await driver.act(target, { kind: "fill", ref: "@e2", text: "clamped", foreground: true });
    expect(fillForeground.delivery).toBe("background");
    expect(calls.at(-1)?.args).toEqual(["set-value", "@s8f3k2p9:e2", "clamped"]);

    const callsBeforeFocus = calls.length;
    await expectAnyError(driver.act(target, { kind: "focus", ref: "@e1" }), "background_unavailable");
    expect(calls.length).toBe(callsBeforeFocus);
    const focused = await driver.act(target, { kind: "focus", ref: "@e1", foreground: true });
    expect(focused.kind).toBe("focus");
    expect(focused.delivery).toBe("foreground");
    expect(calls.at(-1)?.args).toEqual(["--headed", "focus", "@s8f3k2p9:e1"]);

    const callsBeforePress = calls.length;
    await expectAnyError(driver.act(target, { kind: "press", key: "Enter" }), "background_unavailable");
    expect(calls.length).toBe(callsBeforePress);
    const pressed = await driver.act(target, { kind: "press", key: "Enter", foreground: true });
    expect(calls.at(-1)?.args).toEqual(["--headed", "press", "return", "--app", "Notes"]);
    expect(pressed.message).toContain("press");
    expect(pressed.delivery).toBe("foreground");

    const keys = await driver.act(target, { kind: "key", key: "Ctrl+Shift+Z", foreground: true });
    expect(calls.at(-1)?.args).toEqual(["--headed", "press", "ctrl+shift+z", "--app", "Notes"]);
    expect(keys.delivery).toBe("foreground");

    const scrolled = await driver.act(target, { kind: "scroll", ref: "@e1", direction: "down", amount: 600 });
    expect(scrolled.sideEffectDelivered).toBe("yes");
    expect(scrolled.delivery).toBe("background");
    expect(calls.at(-1)?.args).toEqual([
      "scroll",
      "@s8f3k2p9:e1",
      "--direction",
      "down",
      "--amount",
      "600"
    ]);

    await expectAnyError(driver.act(target, { kind: "open" }), "background_unavailable");
    const opened = await driver.act(target, { kind: "open", foreground: true });
    expect(opened.sideEffectDelivered).toBe("yes");
    expect(opened.delivery).toBe("foreground");
    expect(calls.at(-1)?.args).toEqual(["--headed", "launch", "Notes"]);
  });

  it("escalates ref click once from background to --headed only when foreground is authorized", async () => {
    const { driver, state, calls } = setup();
    const target = parseTarget("desktop:app/Notes");
    await driver.snapshot(target);

    state.errorByCommand.set(
      "click",
      agErrorEnvelope(
        "click",
        "POLICY_DENIED",
        "Physical input requires --headed",
        { delivery: "not_delivered", retry: "safe" },
        { suggestion: "Retry with --headed" }
      )
    );
    const before = calls.length;
    const escalated = await driver.act(target, { kind: "click", ref: "@e1", foreground: true });
    expect(escalated.delivery).toBe("foreground");
    expect(escalated.sideEffectDelivered).toBe("yes");
    const clickCalls = calls
      .slice(before)
      .filter((call) => call.args[0] === "click" || call.args[0] === "--headed")
      .map((call) => call.args);
    expect(clickCalls).toEqual([
      ["click", "@s8f3k2p9:e1"],
      ["--headed", "click", "@s8f3k2p9:e1"]
    ]);

    state.errorByCommand.set(
      "click",
      agErrorEnvelope(
        "click",
        "POLICY_DENIED",
        "Physical input requires --headed",
        { delivery: "not_delivered", retry: "safe" },
        { suggestion: "Retry with --headed" }
      )
    );
    const beforeRejected = calls.length;
    const rejected = await expectAnyError(
      driver.act(target, { kind: "click", ref: "@e1" }),
      "background_unavailable"
    );
    expect(rejected.retryable).toBe(true);
    expect(rejected.sideEffectDelivered).toBe("no");
    const rejectedClicks = calls
      .slice(beforeRejected)
      .filter((call) => call.args[0] === "click" || call.args[0] === "--headed");
    expect(rejectedClicks).toHaveLength(1);
  });

  it("maps upstream focus-lock errors to window_not_focused without retrying", async () => {
    const { driver, state, calls } = setup();
    const target = parseTarget("desktop:app/Notes");
    await driver.snapshot(target);

    state.errorByCommand.set(
      "click",
      agErrorEnvelope(
        "click",
        "ACTION_FAILED",
        "window is not focused",
        { delivery: "not_delivered", retry: "safe" }
      )
    );
    const before = calls.length;
    const error = await expectAnyError(
      driver.act(target, { kind: "click", ref: "@e1", foreground: true }),
      "window_not_focused"
    );
    expect(error.retryable).toBe(false);
    expect(error.sideEffectDelivered).toBe("no");
    expect(error.hint).toBe("Bring the target window to the foreground (click it on the taskbar) and retry once.");
    const clickCalls = calls
      .slice(before)
      .filter((call) => call.args[0] === "click" || call.args[0] === "--headed");
    expect(clickCalls).toHaveLength(1);

    state.errorByCommand.set(
      "right-click",
      agErrorEnvelope(
        "right-click",
        "WINDOW_NOT_FOCUSED",
        "restore was already requested",
        { delivery: "maybe", retry: "safe" }
      )
    );
    const rightError = await expectAnyError(
      driver.act(target, { kind: "right-click", ref: "@e1", foreground: true }),
      "window_not_focused"
    );
    expect(rightError.retryable).toBe(false);
    expect(rightError.sideEffectDelivered).toBe("no");
  });

  it("uses focus-window without a ref and window-id for window-targeted press", async () => {
    const { driver, calls } = setup();
    const windowTarget = parseTarget("desktop:window/w-1");
    await driver.snapshot(windowTarget);

    const beforeFocus = calls.length;
    await expectAnyError(driver.act(windowTarget, { kind: "focus" }), "background_unavailable");
    expect(calls.length).toBe(beforeFocus);
    const focused = await driver.act(windowTarget, { kind: "focus", foreground: true });
    expect(calls.at(-1)?.args).toEqual(["--headed", "focus-window", "--window-id", "w-1"]);
    expect(focused.delivery).toBe("foreground");

    const beforePress = calls.length;
    await expectAnyError(driver.act(windowTarget, { kind: "press", key: "Escape" }), "background_unavailable");
    expect(calls.length).toBe(beforePress);
    const pressed = await driver.act(windowTarget, { kind: "press", key: "Escape", foreground: true });
    expect(calls.at(-1)?.args).toEqual(["--headed", "press", "escape", "--window-id", "w-1"]);
    expect(pressed.delivery).toBe("foreground");

    const appTarget = parseTarget("desktop:app/Notes");
    await driver.snapshot(appTarget);
    const appFocused = await driver.act(appTarget, { kind: "focus", foreground: true });
    expect(calls.at(-1)?.args).toEqual(["--headed", "focus-window", "--app", "Notes"]);
    expect(appFocused.delivery).toBe("foreground");
  });

  it("rejects bare @eN refs instead of sending them to agent-desktop", async () => {
    const { exec } = makeExec(createAgentDesktopSimulator().handler);
    const backend = new AgentDesktopCliBackend({ exec, platform: "linux" });
    const target = parseTarget("desktop:app/Notes");
    if (target.surface !== "desktop") throw new Error("expected desktop target");
    const error = await expectAnyError(
      backend.act(
        target,
        { kind: "click", ref: "@e8" },
        { ref: "@e8", key: "@e8", node: { role: "button", key: "@e8" } }
      ),
      "invalid_argument"
    );
    expect(error.message).toContain("bare ref");
    expect(error.hint).toContain("@s8f3k2p9:e8");
  });

  it("maps agent-desktop error codes and dispositions to AnyError", async () => {
    const cases: Array<{
      code: string;
      expected: string;
      extra?: Record<string, unknown>;
      disposition?: Record<string, unknown>;
      check?: (error: AnyError) => void;
    }> = [
      {
        code: "STALE_REF",
        expected: "stale_ref",
        disposition: { delivery: "maybe", retry: "unsafe" },
        check: (error) => expect(error.sideEffectDelivered).toBe("maybe")
      },
      {
        code: "AMBIGUOUS_TARGET",
        expected: "invalid_argument",
        check: (error) => expect(error.hint).toContain("window")
      },
      {
        code: "POLICY_DENIED",
        expected: "background_unavailable",
        extra: { message: "Physical input requires --headed", suggestion: "Retry with --headed" }
      },
      {
        code: "POLICY_DENIED",
        expected: "permission_denied",
        extra: { message: "Policy denied this target" }
      },
      {
        code: "TEXT_DROPPED",
        expected: "internal_error",
        check: (error) => expect(error.sideEffectDelivered).toBe("maybe")
      },
      {
        code: "APP_NOT_FOUND",
        expected: "not_found",
        disposition: { delivery: "maybe", retry: "unsafe" },
        check: (error) => expect(error.sideEffectDelivered).toBe("maybe")
      },
      {
        code: "WINDOW_NOT_FOUND",
        expected: "not_found",
        disposition: { delivery: "maybe", retry: "unsafe" },
        check: (error) => expect(error.sideEffectDelivered).toBe("maybe")
      },
      { code: "PERM_DENIED", expected: "permission_denied" },
      { code: "TIMEOUT", expected: "wait_timeout" },
      { code: "INVALID_ARGS", expected: "invalid_argument" },
      { code: "ACTION_NOT_SUPPORTED", expected: "unsupported_capability" }
    ];
    for (const testCase of cases) {
      const { driver, state } = setup();
      const target = parseTarget("desktop:app/Notes");
      await driver.snapshot(target);
      state.errorByCommand.set(
        "click",
        agErrorEnvelope(
          "click",
          testCase.code,
          String(testCase.extra?.message ?? `upstream ${testCase.code}`),
          testCase.disposition,
          testCase.extra?.suggestion !== undefined ? { suggestion: testCase.extra.suggestion } : {}
        )
      );
      const error = await expectAnyError(
        driver.act(target, { kind: "click", ref: "@e1" }),
        testCase.expected as never
      );
      testCase.check?.(error);
      if (testCase.code === "TEXT_DROPPED") expect(error.sideEffectDelivered).toBe("maybe");
    }
  });

  it("maps missing status permissions to permission_denied with OS hints", async () => {
    const sim = createAgentDesktopSimulator();
    sim.state.permissions.accessibility = { state: "denied" };
    const { exec } = makeExec(sim.handler);
    const driver = new DesktopA11yDriver({
      backend: new AgentDesktopCliBackend({ exec, platform: "darwin" })
    });
    const target = parseTarget("desktop:app/Notes");
    const error = await expectAnyError(driver.snapshot(target), "permission_denied");
    expect(error.sideEffectDelivered).toBe("no");
    expect(error.retryable).toBe(false);
    expect(error.hint).toContain("System Settings");
    expect(error.hint).toContain("Accessibility");

    const noScreen = createAgentDesktopSimulator();
    noScreen.state.permissions.screen_recording = { state: "denied" };
    const noScreenExec = makeExec(noScreen.handler);
    const driver2 = new DesktopA11yDriver({
      backend: new AgentDesktopCliBackend({ exec: noScreenExec.exec, platform: "darwin" })
    });
    const shotError = await expectAnyError(driver2.screenshot(target), "permission_denied");
    expect(shotError.sideEffectDelivered).toBe("no");
    expect(shotError.hint).toContain("Screen Recording");
  });

  it("captures screenshots without --format and parses the JSON envelope data", async () => {
    const { driver, calls } = setup();
    const target = parseTarget("desktop:app/Notes");
    const shot = await driver.screenshot(target, { format: "png" });
    expect(shot).toEqual({
      data: TINY_PNG_BASE64,
      mimeType: "image/png",
      format: "png",
      width: 800,
      height: 600,
      scale: 1
    });
    expect(calls.at(-1)?.args).toEqual(["screenshot", "--app", "Notes"]);
    await expectAnyError(driver.screenshot(target, { format: "gif" as never }), "invalid_argument");
  });

  it("reports stale_ref for unknown refs and supports waits by polling snapshots", async () => {
    const { driver } = setup();
    const target = parseTarget("desktop:app/Notes");
    const noSnapshot = await expectAnyError(driver.act(target, { kind: "click", ref: "@e1" }), "stale_ref");
    expect(noSnapshot.retryable).toBe(true);
    expect(noSnapshot.sideEffectDelivered).toBe("no");
    expect(noSnapshot.hint).toContain("@eN");

    const snap = await driver.snapshot(target);
    await expectAnyError(driver.act(target, { kind: "click", ref: "@e99" }), "stale_ref");
    await expectAnyError(driver.act(target, { kind: "click" }), "invalid_argument");
    await expectAnyError(driver.act(target, { kind: "fill", ref: "@e1" }), "invalid_argument");
    await expectAnyError(driver.act(target, { kind: "navigate", url: "https://example.com" }), "unsupported_capability");

    const textWait = await driver.wait(target, { text: "Saved", timeoutMs: 100, pollIntervalMs: 5 });
    expect(textWait.satisfied).toBe(true);
    expect(textWait.matched?.text).toBe("Saved");
    const enabledWait = await driver.wait(target, { enabled: "@e2", timeoutMs: 100, pollIntervalMs: 5 });
    expect(enabledWait.matched?.enabledRef).toBe("@e2");
    await expect(
      driver.wait(target, { enabled: "@e3", timeoutMs: 20, pollIntervalMs: 5 })
    ).rejects.toMatchObject({ code: "wait_timeout" });
    expect(snap.refs["@e1"]).toBeDefined();
  });

  it("Windows foreground press acquires Win32 foreground via helper, retries once, and succeeds", async () => {
    const target = desktopTarget("desktop:window/w-7148610");
    let pressAttempts = 0;
    const pressCalls: string[][] = [];
    const { exec } = makeExec((command, args) => {
      if (command !== "agent-desktop") return undefined;
      if (args[0] === "status") {
        return jsonOk(
          agEnvelope("status", {
            permissions: {
              accessibility: { state: "granted" },
              screen_recording: { state: "granted" }
            }
          })
        );
      }
      if (args[0] === "--headed" && args[1] === "press") {
        pressAttempts += 1;
        pressCalls.push([...args]);
        if (pressAttempts === 1) {
          return jsonOk(
            agErrorEnvelope(
              "press",
              "ACTION_FAILED",
              "Target window did not become foreground before headed delivery",
              { delivery: "not_delivered", retry: "safe" }
            ),
            1
          );
        }
        return jsonOk(
          agEnvelope("press", {
            action: "press",
            disposition: { delivery: "delivered_verified", retry: "unsafe" }
          })
        );
      }
      return undefined;
    });
    const helperTargets: string[] = [];
    const backend = new AgentDesktopCliBackend({
      exec,
      platform: "win32",
      winForegroundSettleMs: 0,
      winForegroundHelper: (helperTarget) => {
        helperTargets.push(`${helperTarget.kind}/${helperTarget.id}`);
      }
    });
    const result = await backend.act(target, { kind: "press", key: "Shift+Tab", foreground: true });
    expect(result.delivery).toBe("foreground");
    expect(result.sideEffectDelivered).toBe("yes");
    expect(pressAttempts).toBe(2);
    expect(helperTargets).toEqual(["window/w-7148610"]);
    expect(pressCalls[0]).toEqual(["--headed", "press", "shift+tab", "--window-id", "w-7148610"]);
    expect(pressCalls[1]).toEqual(pressCalls[0]);
  });

  it("Windows foreground focus uses the same single Win32 helper retry", async () => {
    const target = desktopTarget("desktop:window/w-7148610");
    let focusAttempts = 0;
    const { exec } = makeExec((command, args) => {
      if (command !== "agent-desktop") return undefined;
      if (args[0] === "status") {
        return jsonOk(
          agEnvelope("status", {
            permissions: {
              accessibility: { state: "granted" },
              screen_recording: { state: "granted" }
            }
          })
        );
      }
      if (args[0] === "--headed" && args[1] === "focus-window") {
        focusAttempts += 1;
        if (focusAttempts === 1) {
          return jsonOk(
            agErrorEnvelope(
              "focus-window",
              "ACTION_FAILED",
              "Target window did not become foreground before headed delivery"
            ),
            1
          );
        }
        return jsonOk(
          agEnvelope("focus-window", {
            disposition: { delivery: "delivered_verified", retry: "unsafe" }
          })
        );
      }
      return undefined;
    });
    const helperTargets: string[] = [];
    const backend = new AgentDesktopCliBackend({
      exec,
      platform: "win32",
      winForegroundSettleMs: 0,
      winForegroundHelper: (helperTarget) => {
        helperTargets.push(`${helperTarget.kind}/${helperTarget.id}`);
      }
    });
    const result = await backend.act(target, { kind: "focus", foreground: true });
    expect(result.delivery).toBe("foreground");
    expect(focusAttempts).toBe(2);
    expect(helperTargets).toEqual(["window/w-7148610"]);
  });

  it("Windows foreground retry stops after one helper attempt and maps persistent failure to window_not_focused", async () => {
    const target = desktopTarget("desktop:window/w-7148610");
    let pressAttempts = 0;
    const { exec } = makeExec((command, args) => {
      if (command !== "agent-desktop") return undefined;
      if (args[0] === "status") {
        return jsonOk(
          agEnvelope("status", {
            permissions: {
              accessibility: { state: "granted" },
              screen_recording: { state: "granted" }
            }
          })
        );
      }
      if (args[0] === "--headed" && args[1] === "press") {
        pressAttempts += 1;
        return jsonOk(
          agErrorEnvelope(
            "press",
            "ACTION_FAILED",
            "Target window did not become foreground before headed delivery",
            { delivery: "not_delivered", retry: "safe" }
          ),
          1
        );
      }
      return undefined;
    });
    const helperTargets: string[] = [];
    const backend = new AgentDesktopCliBackend({
      exec,
      platform: "win32",
      winForegroundSettleMs: 0,
      winForegroundHelper: (helperTarget) => {
        helperTargets.push(`${helperTarget.kind}/${helperTarget.id}`);
      }
    });
    const error = await expectAnyError(
      backend.act(target, { kind: "press", key: "Shift+Tab", foreground: true }),
      "window_not_focused"
    );
    expect(error.retryable).toBe(false);
    expect(error.sideEffectDelivered).toBe("no");
    expect(pressAttempts).toBe(2);
    expect(helperTargets).toEqual(["window/w-7148610"]);
  });

  it("never invokes winForegroundHelper for agent-desktop when foreground is false or omitted", async () => {
    const target = desktopTarget("desktop:window/w-7148610");
    let clickAttempts = 0;
    const { exec, calls } = makeExec((command, args) => {
      if (command !== "agent-desktop") return undefined;
      if (args[0] === "status") {
        return jsonOk(
          agEnvelope("status", {
            permissions: {
              accessibility: { state: "granted" },
              screen_recording: { state: "granted" }
            }
          })
        );
      }
      if (args[0] === "click") {
        clickAttempts += 1;
        return jsonOk(agErrorEnvelope("click", "ACTION_FAILED", "window is not focused"), 1);
      }
      return undefined;
    });
    const helperTargets: string[] = [];
    const backend = new AgentDesktopCliBackend({
      exec,
      platform: "win32",
      winForegroundSettleMs: 0,
      winForegroundHelper: (helperTarget) => {
        helperTargets.push(`${helperTarget.kind}/${helperTarget.id}`);
      }
    });
    await expectAnyError(
      backend.act(target, { kind: "click", ref: "@s8f3k2p9:e1", foreground: false }),
      "window_not_focused"
    );
    await expectAnyError(
      backend.act(target, { kind: "click", ref: "@s8f3k2p9:e1" }),
      "window_not_focused"
    );
    expect(clickAttempts).toBe(2);
    expect(helperTargets).toEqual([]);
    expect(calls.filter((call) => call.args[0] === "click")).toHaveLength(2);
  });

  it("default Windows foreground helper passes w- window ids as decimal HWNDs", async () => {
    const target = desktopTarget("desktop:window/w-7148610");
    const hwndEnvs: Array<string | undefined> = [];
    let pressAttempts = 0;
    const { exec } = makeExec((command, args, options) => {
      if (command === "powershell.exe") {
        hwndEnvs.push(options?.env?.ANY_FG_HWND);
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (command !== "agent-desktop") return undefined;
      if (args[0] === "status") {
        return jsonOk(
          agEnvelope("status", {
            permissions: {
              accessibility: { state: "granted" },
              screen_recording: { state: "granted" }
            }
          })
        );
      }
      if (args[0] === "--headed" && args[1] === "press") {
        pressAttempts += 1;
        if (pressAttempts === 1) {
          return jsonOk(
            agErrorEnvelope(
              "press",
              "ACTION_FAILED",
              "Target window did not become foreground before headed delivery"
            ),
            1
          );
        }
        return jsonOk(agEnvelope("press", { disposition: { delivery: "delivered_verified" } }));
      }
      return undefined;
    });
    const backend = new AgentDesktopCliBackend({
      exec,
      platform: "win32",
      winForegroundSettleMs: 0
    });
    const result = await backend.act(target, { kind: "press", key: "Shift+Tab", foreground: true });
    expect(result.delivery).toBe("foreground");
    expect(pressAttempts).toBe(2);
    expect(hwndEnvs).toEqual(["7148610"]);
  });

  it("retries snapshot once with --force-electron-a11y for thin Chromium dialogs", async () => {
    const target = desktopTarget("desktop:window/w-7148610");
    const snapshotCalls: string[][] = [];
    const dialogTree = {
      role: "dialog",
      name: "要允许远程调试吗？",
      children: [
        { role: "button", name: "在“设置”中关闭", ref_id: "@sdlg:e1" },
        { role: "button", name: "允许", ref_id: "@sdlg:e2" },
        { role: "button", name: "取消", ref_id: "@sdlg:e3" }
      ]
    };
    const { exec } = makeExec((command, args) => {
      if (command !== "agent-desktop") return undefined;
      if (args[0] === "status") {
        return jsonOk(
          agEnvelope("status", {
            permissions: {
              accessibility: { state: "granted" },
              screen_recording: { state: "granted" }
            }
          })
        );
      }
      if (args[0] === "snapshot") {
        snapshotCalls.push([...args]);
        if (!args.includes("--force-electron-a11y")) {
          return jsonOk(
            agErrorEnvelope(
              "snapshot",
              "ACTION_FAILED",
              "The Chromium tree is still thin after its accessibility build settled",
              { delivery: "not_delivered", retry: "safe" },
              { suggestion: "Pass --force-electron-a11y to read the tree as the application publishes it" }
            ),
            1
          );
        }
        return jsonOk(agEnvelope("snapshot", { app: "Google Chrome", snapshot_id: "sdlg", tree: dialogTree }));
      }
      return undefined;
    });
    const backend = new AgentDesktopCliBackend({ exec, platform: "win32" });
    const nodes = await backend.snapshot(target);
    const names = nodes.flatMap((node) => [
      node.name,
      ...(node.children ?? []).map((child) => child.name)
    ]);
    expect(names).toContain("允许");
    expect(names).toContain("取消");
    expect(snapshotCalls).toHaveLength(2);
    expect(snapshotCalls[0]).not.toContain("--force-electron-a11y");
    expect(snapshotCalls[1]).toEqual([
      "snapshot",
      "--window-id",
      "w-7148610",
      "--include-bounds",
      "--force-electron-a11y"
    ]);
  });

  it("passes force_electron_a11y on the MCP snapshot retry", async () => {
    const target = desktopTarget("desktop:window/w-7148610");
    const snapshotArgs: Array<Record<string, unknown>> = [];
    const mcpCaller: AgentDesktopMcpCaller = async (name, args = {}) => {
      if (name === "desktop_status") {
        return {
          content: [],
          structuredContent: agEnvelope("status", {
            permissions: {
              accessibility: { state: "granted" },
              screen_recording: { state: "granted" }
            }
          }),
          isError: false
        };
      }
      if (name === "desktop_snapshot") {
        snapshotArgs.push({ ...args });
        if (args.force_electron_a11y !== true) {
          return {
            content: [],
            structuredContent: agErrorEnvelope(
              "snapshot",
              "ACTION_FAILED",
              "The Chromium tree is still thin after its accessibility build settled",
              { delivery: "not_delivered", retry: "safe" },
              { suggestion: "Pass --force-electron-a11y" }
            ),
            isError: true
          };
        }
        return {
          content: [],
          structuredContent: agEnvelope("snapshot", {
            tree: [
              { role: "button", name: "允许", ref_id: "@sdlg:e1" },
              { role: "button", name: "取消", ref_id: "@sdlg:e2" }
            ]
          }),
          isError: false
        };
      }
      return { content: [], structuredContent: agEnvelope(name, {}), isError: false };
    };
    const backend = new AgentDesktopCliBackend({
      exec: async () => ({ stdout: "", stderr: "unexpected", exitCode: 1 }),
      platform: "win32",
      mcpCaller
    });
    const nodes = await backend.snapshot(target);
    expect(nodes.map((node) => node.name)).toEqual(["允许", "取消"]);
    expect(snapshotArgs).toHaveLength(2);
    expect(snapshotArgs[0]?.force_electron_a11y).toBeUndefined();
    expect(snapshotArgs[1]?.force_electron_a11y).toBe(true);
  });

  it("does not loop on persistent thin Chromium tree errors", async () => {
    const target = desktopTarget("desktop:window/w-7148610");
    let snapshotAttempts = 0;
    const { exec } = makeExec((command, args) => {
      if (command !== "agent-desktop") return undefined;
      if (args[0] === "status") {
        return jsonOk(
          agEnvelope("status", {
            permissions: {
              accessibility: { state: "granted" },
              screen_recording: { state: "granted" }
            }
          })
        );
      }
      if (args[0] === "snapshot") {
        snapshotAttempts += 1;
        return jsonOk(
          agErrorEnvelope(
            "snapshot",
            "ACTION_FAILED",
            "The Chromium tree is still thin after its accessibility build settled",
            { delivery: "not_delivered", retry: "safe" },
            { suggestion: "Pass --force-electron-a11y to read the tree as the application publishes it" }
          ),
          1
        );
      }
      return undefined;
    });
    const backend = new AgentDesktopCliBackend({ exec, platform: "win32" });
    await expectAnyError(backend.snapshot(target), "internal_error");
    expect(snapshotAttempts).toBe(2);
  });
});

describe("parseWinHwnd", () => {
  it("normalizes agent-desktop w- ids and rejects non-numeric targets", () => {
    expect(parseWinHwnd("w-7148610")).toBe("7148610");
    expect(parseWinHwnd("7148610")).toBe("7148610");
    expect(parseWinHwnd("0x10")).toBe("16");
    expect(parseWinHwnd("w-123; calc.exe")).toBeUndefined();
    expect(parseWinHwnd("w-")).toBeUndefined();
    expect(parseWinHwnd("chrome")).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Strict open-computer-use v1.1.7 stdio MCP contract simulator
// ---------------------------------------------------------------------------

const OCU_TOOL_SCHEMAS: Record<string, { required: string[]; allowed: Set<string> }> = {
  list_apps: { required: [], allowed: new Set() },
  list_windows: { required: ["app"], allowed: new Set(["app"]) },
  get_app_state: {
    required: ["app"],
    allowed: new Set([
      "app",
      "window_id",
      "include_ax",
      "include_screenshot",
      "text_limit",
      "max_tree_nodes",
      "max_tree_depth",
      "window_placement"
    ])
  },
  click: {
    required: ["app"],
    allowed: new Set(["app", "element_index", "x", "y", "click_count", "mouse_button", "click_method"])
  },
  perform_secondary_action: {
    required: ["app", "element_index", "action"],
    allowed: new Set(["app", "element_index", "action"])
  },
  scroll: {
    required: ["app", "direction"],
    allowed: new Set(["app", "direction", "element_index", "x", "y", "pages", "scroll_mode"])
  },
  drag: {
    required: ["app", "from_x", "from_y", "to_x", "to_y"],
    allowed: new Set(["app", "from_x", "from_y", "to_x", "to_y"])
  },
  type_text: {
    required: ["app", "text"],
    allowed: new Set(["app", "text", "key_method"])
  },
  press_key: {
    required: ["app", "key"],
    allowed: new Set(["app", "key", "key_method"])
  },
  set_value: {
    required: ["app", "element_index", "value"],
    allowed: new Set(["app", "element_index", "value"])
  }
};

function assertOcuToolContract(name: string, args: Record<string, unknown>): void {
  const schema = OCU_TOOL_SCHEMAS[name];
  expect(schema, `unknown open-computer-use MCP tool ${name}`).toBeDefined();
  if (schema === undefined) return;
  for (const key of Object.keys(args)) {
    expect(schema.allowed.has(key), `unexpected argument ${key} for ${name}`).toBe(true);
  }
  for (const key of schema.required) {
    expect(args[key], `${name} requires ${key}`).not.toBeUndefined();
  }
  if (args.app !== undefined) expect(typeof args.app).toBe("string");
  if (args.element_index !== undefined) expect(typeof args.element_index).toBe("string");
  if (args.include_ax !== undefined) expect(typeof args.include_ax).toBe("boolean");
  if (args.include_screenshot !== undefined) expect(typeof args.include_screenshot).toBe("boolean");
  if (args.window_id !== undefined) expect(typeof args.window_id).toBe("number");
}

const OCU_SNAPSHOT_TEXT = [
  "App=com.apple.TextEdit (pid 123)",
  'Window: "Untitled", App: TextEdit.',
  "0 window Untitled Frame: {x: 0, y: 0, width: 800, height: 600}",
  "\t1 button Save Secondary Actions: Show Menu Frame: {x: 10, y: 20, width: 80, height: 30}",
  '\t2 textfield Body Value: hello Frame: {x: 10, y: 100, width: 300, height: 40}',
  "\t3 button Continue (disabled) Frame: {x: 10, y: 200, width: 100, height: 30}"
].join("\n");

function ocuText(text: string): OpenComputerUseMcpToolResult {
  return { content: [{ type: "text", text }] };
}

function makeStrictOcuCaller(
  handler: (name: string, args: Record<string, unknown>) => OpenComputerUseMcpToolResult | unknown
): { caller: OpenComputerUseMcpCaller; calls: Array<{ name: string; args: Record<string, unknown> }> } {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const caller: OpenComputerUseMcpCaller = async (name, args = {}) => {
    calls.push({ name, args });
    assertOcuToolContract(name, args);
    const out = handler(name, args);
    if (typeof out === "object" && out !== null && ("content" in out || "isError" in out)) {
      return out as OpenComputerUseMcpToolResult;
    }
    return ocuText(JSON.stringify(out ?? {}));
  };
  return { caller, calls };
}

function ocuStandardCaller(
  extra?: (name: string, args: Record<string, unknown>) => OpenComputerUseMcpToolResult | unknown
) {
  return makeStrictOcuCaller((name, args) => {
    const custom = extra?.(name, args);
    if (custom !== undefined) return custom;
    if (name === "list_apps") {
      return ocuText("TextEdit — com.apple.TextEdit [frontmost, running]");
    }
    if (name === "list_windows") {
      return ocuText(
        JSON.stringify({
          windows: [
            { window_id: 4127, title: "Untitled", focused: true, bounds: { x: 0, y: 0, width: 800, height: 600 } }
          ]
        })
      );
    }
    if (name === "get_app_state") {
      if (args.include_screenshot === true) {
        return {
          content: [
            { type: "text", text: OCU_SNAPSHOT_TEXT },
            { type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }
          ]
        };
      }
      return ocuText(OCU_SNAPSHOT_TEXT);
    }
    return ocuText("ok");
  });
}

describe("OpenComputerUseMcpBackend: real open-computer-use stdio MCP contract", () => {
  it("reports capabilities and permissions with an injected MCP caller", async () => {
    const { caller } = ocuStandardCaller();
    const backend = new OpenComputerUseMcpBackend({ caller, platform: "darwin" });
    const driver = new DesktopA11yDriver({ backend });
    const caps = await driver.capabilities();
    expect(caps.backend).toBe("open-computer-use");
    expect(caps.installed).toBe(true);
    expect(caps.permissions).toEqual({ accessibility: true, screenRecording: true });
    expect(caps.notes).toContain("open-computer-use");
  });

  it("lists apps via list_apps and windows via list_windows on macOS/Windows", async () => {
    const { caller, calls } = ocuStandardCaller();
    const backend = new OpenComputerUseMcpBackend({ caller, platform: "darwin" });
    const driver = new DesktopA11yDriver({ backend });
    const targets = await driver.targets();
    expect(targets.map((item) => item.target)).toEqual([
      "desktop:app/TextEdit",
      "desktop:window/4127"
    ]);
    expect(targets[0]).toMatchObject({ surface: "desktop", title: "TextEdit", active: true });
    expect(targets[1]).toMatchObject({
      surface: "desktop",
      title: "Untitled",
      active: true,
      meta: { kind: "window", app: "TextEdit", backend: "open-computer-use" }
    });
    expect(calls).toEqual([
      { name: "list_apps", args: {} },
      { name: "list_windows", args: { app: "TextEdit" } }
    ]);
  });

  it("snapshots through get_app_state with include_ax true and include_screenshot false", async () => {
    const { caller, calls } = ocuStandardCaller();
    const backend = new OpenComputerUseMcpBackend({ caller, platform: "darwin" });
    const driver = new DesktopA11yDriver({ backend });
    const target = parseTarget("desktop:app/TextEdit");
    const snap = await driver.snapshot(target);

    expect(snap.text).toContain('button "Save" [ref=@e1]');
    expect(snap.text).toContain('textfield "Body" value="hello" [ref=@e2]');
    expect(snap.text).toContain('button "Continue" [disabled] [ref=@e3]');
    expect(snap.refs["@e1"]).toEqual({ role: "button", name: "Save", key: "1", rect: { x: 10, y: 20, width: 80, height: 30 } });
    expect(snap.refs["@e2"]?.key).toBe("2");
    expect(calls[0]).toEqual({
      name: "get_app_state",
      args: { app: "TextEdit", include_ax: true, include_screenshot: false }
    });
  });

  it("resolves window targets by calling list_windows and passes numeric window_id", async () => {
    const { caller, calls } = ocuStandardCaller();
    const backend = new OpenComputerUseMcpBackend({ caller, platform: "darwin" });
    const driver = new DesktopA11yDriver({ backend });
    await driver.targets();
    const snap = await driver.snapshot(parseTarget("desktop:window/4127"));
    expect(snap.refs["@e1"]?.key).toBe("1");
    expect(calls.at(-1)).toEqual({
      name: "get_app_state",
      args: {
        app: "TextEdit",
        window_id: 4127,
        include_ax: true,
        include_screenshot: false
      }
    });
  });

  it("maps every action to the native 9-tool MCP surface with background-first focus routing", async () => {
    const { caller, calls } = ocuStandardCaller();
    const backend = new OpenComputerUseMcpBackend({ caller, platform: "darwin" });
    const driver = new DesktopA11yDriver({ backend });
    const target = parseTarget("desktop:app/TextEdit");
    await driver.snapshot(target);

    const click = await driver.act(target, { kind: "click", ref: "@e1" });
    expect(click).toMatchObject({
      kind: "click",
      ref: "@e1",
      sideEffectDelivered: "yes",
      delivery: "background"
    });
    expect(calls.at(-1)).toEqual({
      name: "click",
      args: { app: "TextEdit", element_index: "1" }
    });

    const beforeRightClick = calls.length;
    await expectAnyError(driver.act(target, { kind: "right-click", ref: "@e1" }), "background_unavailable");
    expect(calls.length).toBe(beforeRightClick);
    const rightClick = await driver.act(target, { kind: "right-click", ref: "@e1", foreground: true });
    expect(rightClick.kind).toBe("right-click");
    expect(rightClick.delivery).toBe("foreground");
    expect(calls.at(-1)).toEqual({
      name: "perform_secondary_action",
      args: { app: "TextEdit", element_index: "1", action: "Show Menu" }
    });

    const typed = await driver.act(target, { kind: "type", ref: "@e2", text: "hello world" });
    expect(typed.sideEffectDelivered).toBe("yes");
    expect(typed.delivery).toBe("background");
    expect(calls.at(-1)).toEqual({
      name: "type_text",
      args: { app: "TextEdit", text: "hello world" }
    });

    const typedForeground = await driver.act(target, {
      kind: "type",
      ref: "@e2",
      text: " again",
      foreground: true
    });
    expect(typedForeground.delivery).toBe("background");
    expect(calls.at(-1)).toEqual({
      name: "type_text",
      args: { app: "TextEdit", text: " again" }
    });

    const filled = await driver.act(target, { kind: "fill", ref: "@e2", text: "replaced" });
    expect(filled.sideEffectDelivered).toBe("yes");
    expect(filled.delivery).toBe("background");
    expect(calls.at(-1)).toEqual({
      name: "set_value",
      args: { app: "TextEdit", element_index: "2", value: "replaced" }
    });

    const filledForeground = await driver.act(target, {
      kind: "fill",
      ref: "@e2",
      text: "foregrounded",
      foreground: true
    });
    expect(filledForeground.delivery).toBe("background");
    expect(calls.at(-1)).toEqual({
      name: "set_value",
      args: { app: "TextEdit", element_index: "2", value: "foregrounded" }
    });

    const beforePress = calls.length;
    await expectAnyError(driver.act(target, { kind: "press", key: "Return" }), "background_unavailable");
    expect(calls.length).toBe(beforePress);
    const pressed = await driver.act(target, { kind: "press", key: "Return", foreground: true });
    expect(pressed.delivery).toBe("foreground");
    expect(calls.at(-1)).toEqual({
      name: "press_key",
      args: { app: "TextEdit", key: "Return" }
    });

    const scrolled = await driver.act(target, { kind: "scroll", ref: "@e1", direction: "down", amount: 300 });
    expect(scrolled.delivery).toBe("background");
    expect(calls.at(-1)).toEqual({
      name: "scroll",
      args: { app: "TextEdit", element_index: "1", direction: "down", pages: 1 }
    });

    await expect(driver.act(target, { kind: "click", ref: "@e99" })).rejects.toMatchObject({ code: "stale_ref" });
    await expect(driver.act(target, { kind: "hover", ref: "@e1" })).rejects.toMatchObject({
      code: "unsupported_capability"
    });
  });

  it("maps focus-lock MCP errors to window_not_focused and retries background-first click once", async () => {
    for (const text of [
      "window_not_focused",
      "window is not focused",
      "restore was already requested",
      "SetForegroundWindow failed",
      "Windows foreground lock prevented activation"
    ]) {
      const { caller } = makeStrictOcuCaller((name) => {
        if (name === "get_app_state") {
          return { content: [{ type: "text", text }], isError: true };
        }
        return ocuText("{}");
      });
      const driver = new DesktopA11yDriver({
        backend: new OpenComputerUseMcpBackend({ caller, platform: "win32" })
      });
      const error = await expectAnyError(
        driver.snapshot(parseTarget("desktop:app/TextEdit")),
        "window_not_focused"
      );
      expect(error.retryable).toBe(false);
      expect(error.sideEffectDelivered).toBe("no");
      expect(error.hint).toBe("Bring the target window to the foreground (click it on the taskbar) and retry once.");
    }

    let clickAttempts = 0;
    const { caller, calls } = makeStrictOcuCaller((name) => {
      if (name === "get_app_state") return ocuText(OCU_SNAPSHOT_TEXT);
      if (name === "click") {
        clickAttempts += 1;
        if (clickAttempts === 1) {
          return {
            content: [{ type: "text", text: "background_unavailable: requires foreground" }],
            isError: true
          };
        }
        return ocuText(JSON.stringify({ ok: true }));
      }
      return ocuText("{}");
    });
    const driver = new DesktopA11yDriver({
      backend: new OpenComputerUseMcpBackend({ caller, platform: "darwin" })
    });
    const target = parseTarget("desktop:app/TextEdit");
    await driver.snapshot(target);
    const escalated = await driver.act(target, { kind: "click", ref: "@e1", foreground: true });
    expect(escalated.delivery).toBe("foreground");
    expect(clickAttempts).toBe(2);
    expect(calls.filter((call) => call.name === "click")).toHaveLength(2);
  });

  it("captures screenshots with include_ax false and include_screenshot true", async () => {
    const { caller, calls } = ocuStandardCaller();
    const backend = new OpenComputerUseMcpBackend({ caller, platform: "darwin" });
    const driver = new DesktopA11yDriver({ backend });
    const target = parseTarget("desktop:app/TextEdit");
    const shot = await driver.screenshot(target, { format: "png" });
    expect(shot).toEqual({
      data: TINY_PNG_BASE64,
      mimeType: "image/png",
      format: "png",
      width: 1,
      height: 1
    });
    expect(calls.at(-1)).toEqual({
      name: "get_app_state",
      args: { app: "TextEdit", include_ax: false, include_screenshot: true }
    });
  });

  it("maps MCP tool errors and challenge responses to AnyError", async () => {
    const cases: Array<[string, string]> = [
      ["permission denied by tcc", "permission_denied"],
      ["No app state is available for TextEdit. Run get_app_state before action tools.", "stale_ref"],
      ["unknown element_index \"9\"", "stale_ref"],
      ["app not found", "not_found"],
      ["unsupported tool", "unsupported_capability"],
      ["Invalid argument: app is required", "invalid_argument"]
    ];
    for (const [text, code] of cases) {
      const { caller } = makeStrictOcuCaller((name) => {
        if (name === "get_app_state") {
          return { content: [{ type: "text", text }], isError: true };
        }
        return ocuText("{}");
      });
      const backend = new OpenComputerUseMcpBackend({ caller, platform: "darwin" });
      const driver = new DesktopA11yDriver({ backend });
      await expectAnyError(
        driver.snapshot(parseTarget("desktop:app/TextEdit")),
        code as never
      );
    }

    const { caller } = makeStrictOcuCaller((name) => {
      if (name === "get_app_state") {
        return ocuText('App=TextEdit\nWindow: "x", App: TextEdit.\n0 view button "Verify you are human"');
      }
      return ocuText("ok");
    });
    const challengeDriver = new DesktopA11yDriver({
      backend: new OpenComputerUseMcpBackend({ caller, platform: "darwin" })
    });
    await expect(
      challengeDriver.snapshot(parseTarget("desktop:app/TextEdit"))
    ).rejects.toMatchObject({ code: "challenge_detected", sideEffectDelivered: "no" });
  });

  it("close() clears cached state and is safe with an injected caller", async () => {
    const { caller } = ocuStandardCaller();
    const backend = new OpenComputerUseMcpBackend({ caller, platform: "darwin" });
    await backend.targets();
    await backend.close();
    await expect(backend.close()).resolves.toBeUndefined();
  });

  it("parses Linux/macOS multi-word OCU roles, values, disabled flags and brace/eq frames", async () => {
    const LINUX_SNAPSHOT = [
      "App=TextEdit (pid 123)",
      'Window: "Untitled", App: TextEdit.',
      "\t0 frame Main Frame: {x: 0, y: 0, width: 800, height: 600}",
      "\t\t1 push button Save Secondary Actions: click, press Frame: {x: 10, y: 40, width: 80, height: 24}",
      "\t\t2 check box Wrap (checked) Frame: {x: 10, y: 80, width: 24, height: 24}",
      "\t\t3 entry Search Value: hello Frame: {x: 10, y: 120, width: 200, height: 24}",
      "\t\t4 push button DisabledOne (disabled) Frame: {x: 10, y: 160, width: 80, height: 24}"
    ].join("\n");
    const MAC_SNAPSHOT = [
      "App=com.apple.TextEdit (pid 7)",
      'Window: "Note", App: TextEdit.',
      "0 text field Note Value: hi Frame: x=0, y=0, w=200, h=40"
    ].join("\n");
    const { caller, calls } = makeStrictOcuCaller((name, args) => {
      if (name === "list_apps") return ocuText("TextEdit — com.apple.TextEdit [frontmost, running]");
      if (name === "list_windows") {
        return ocuText(JSON.stringify({ windows: [{ window_id: 4127, title: "Note", focused: true }] }));
      }
      if (name !== "get_app_state") return ocuText("ok");
      return ocuText(args.window_id === undefined ? LINUX_SNAPSHOT : MAC_SNAPSHOT);
    });
    const backend = new OpenComputerUseMcpBackend({ mcpToolCaller: caller, platform: "linux" });
    const driver = new DesktopA11yDriver({ backend });
    const snap = await driver.snapshot(parseTarget("desktop:app/TextEdit"));
    expect(snap.text).toContain('- frame "Main"');
    expect(snap.text).toContain('- push button "Save" [ref=@e1]');
    expect(snap.text).toContain('- check box "Wrap" [ref=@e2]');
    expect(snap.text).toContain('- entry "Search" value="hello" [ref=@e3]');
    expect(snap.text).toContain('- push button "DisabledOne" [disabled] [ref=@e4]');
    expect(snap.refs["@e1"]?.key).toBe("1");

    await driver.act(parseTarget("desktop:app/TextEdit"), { kind: "click", ref: "@e1" });
    expect(calls.at(-1)).toEqual({
      name: "click",
      args: { app: "TextEdit", element_index: "1" }
    });

    const macBackend = new OpenComputerUseMcpBackend({ caller, platform: "darwin" });
    const macDriver = new DesktopA11yDriver({ backend: macBackend });
    await macDriver.targets();
    const macSnap = await macDriver.snapshot(parseTarget("desktop:window/4127"));
    expect(macSnap.text).toContain('- text field "Note" value="hi" [ref=@e1]');
  });

  it("keeps legacy open-computer-use CLI hints out of install guidance", () => {
    const guidance = DESKTOP_INSTALL_HINTS.join(" ");
    expect(guidance).toContain("npm i -g open-computer-use");
    expect(guidance).toContain("open-computer-use mcp");
    expect(guidance).not.toContain("pip install");
  });
});

describe("desktop engine availability errors", () => {
  it("reports installed:false with install guidance and rejects verbs when no engine is installed", async () => {
    const { exec } = makeExec(() => undefined);
    const driver = new DesktopA11yDriver({ exec, platform: "linux" });

    const caps = await driver.capabilities();
    expect(caps.installed).toBe(false);
    expect(caps.backend).toBe("none");
    expect(caps.platform).toBe("linux");
    expect(caps.snapshot).toBe(false);
    expect(caps.act).toBe(false);
    expect(caps.wait).toBe(false);
    expect(caps.screenshot).toBe(false);
    expect(caps.targets).toBe(false);
    expect(caps.permissions).toEqual({ accessibility: false, screenRecording: false });
    expect(caps.installHints).toHaveLength(3);
    const guidance = (caps.installHints ?? []).join(" ");
    expect(guidance).toContain("agent-desktop");
    expect(guidance).toContain("orca computer");
    expect(guidance).toContain("npm i -g open-computer-use");
    expect(guidance).not.toContain("pip install");
    expect(caps.notes).toContain("Install an official desktop engine");

    const info = await driver.backendInfo();
    expect(info).toEqual({ kind: "none", platform: "linux", installed: false });

    const target = parseTarget("desktop:app/Notes");
    const operations: Array<[string, () => Promise<unknown>]> = [
      ["targets", () => driver.targets()],
      ["snapshot", () => driver.snapshot(target)],
      ["act", () => driver.act(target, { kind: "click", ref: "@e1" })],
      ["wait", () => driver.wait(target, { text: "Saved", timeoutMs: 10 })],
      ["screenshot", () => driver.screenshot(target)]
    ];
    for (const [name, operation] of operations) {
      const error = await expectAnyError(operation(), "unsupported_capability");
      expect(name).toBeTruthy();
      expect(error.sideEffectDelivered).toBe("no");
      expect(error.retryable).toBe(false);
      expect(error.hint).toBe(
        "Install an official desktop engine (e.g. agent-desktop, open-computer-use, or orca computer)."
      );
    }
  });
});

describe("DesktopA11yDriver target validation", () => {
  it("rejects non-desktop targets and formats targets canonically", async () => {
    const sim = createAgentDesktopSimulator();
    const { exec } = makeExec(sim.handler);
    const driver = new DesktopA11yDriver({
      backend: new AgentDesktopCliBackend({ exec, platform: "linux" })
    });
    const browser = parseTarget("browser:chrome:1");
    await expectAnyError(driver.snapshot(browser), "invalid_argument");
    await expectAnyError(driver.act(browser, { kind: "click", ref: "@e1" }), "invalid_argument");
    expect(formatTarget(parseTarget("desktop:app/Notes"))).toBe("desktop:app/Notes");
    expect(formatTarget(parseTarget("desktop:window/101"))).toBe("desktop:window/101");
  });
});

describe("orca computer real CLI compatibility", () => {
  const ORCA_TREE_TEXT = [
    'Window "Google Chrome"',
    '  Group "Bookmarks"',
    '  [42] Button "Stream"',
    '    [43] MenuItem "Download"',
    '  [44] TextField "Search" value="hello" (focused)',
    '  [45] Button "Continue" (disabled)',
    '  ... 7 more not shown (snapshot limit)',
    '  3 inactive browser tabs omitted'
  ].join("\n");

  function createOrcaSimulator() {
    const handler: Handler = (command, args) => {
      if (command !== "orca" || args[0] !== "computer") return undefined;
      if (args[1] === "--help") return { stdout: "Usage: orca computer", stderr: "", exitCode: 0 };
      if (args[1] === "capabilities") {
        return jsonOk({ permissions: { accessibility: true, screenRecording: true } });
      }
      if (args[1] === "list-apps") {
        return jsonOk([
          {
            name: "chrome",
            pid: 123,
            active: true,
            windows: [{ id: "263568", title: "Google Chrome", active: true }]
          }
        ]);
      }
      if (args[1] === "get-app-state") {
        return jsonOk({ ok: true, result: { snapshot: { treeText: ORCA_TREE_TEXT, elementCount: 6 } } });
      }
      if (["click", "type-text", "set-value", "press-key", "scroll", "launch-app"].includes(args[1] ?? "")) {
        return jsonOk({ ok: true, sideEffectDelivered: "yes", message: `${args[1]} completed.` });
      }
      return undefined;
    };
    return makeExec(handler);
  }

  it("parses result.snapshot.treeText into A11yNode[] with cli-index keys and @eN refs", async () => {
    const { exec, calls } = createOrcaSimulator();
    const driver = new DesktopA11yDriver({ exec, platform: "win32" });
    const target = parseTarget("desktop:app/chrome");
    const snap = await driver.snapshot(target);

    expect(snap.text).toContain('Button "Stream"');
    expect(snap.text).toContain('MenuItem "Download"');
    expect(snap.text).toContain('TextField "Search"');
    expect(snap.refs["@e1"]).toMatchObject({ role: "Button", name: "Stream", key: "cli-index-42" });
    expect(snap.refs["@e2"]).toMatchObject({ role: "MenuItem", name: "Download", key: "cli-index-43" });
    expect(snap.refs["@e3"]).toMatchObject({ role: "TextField", name: "Search", key: "cli-index-44" });
    expect(snap.refs["@e4"]).toMatchObject({ role: "Button", name: "Continue", key: "cli-index-45" });

    const clicked = await driver.act(target, { kind: "click", ref: "@e1" });
    expect(clicked).toMatchObject({
      kind: "click",
      ref: "@e1",
      sideEffectDelivered: "yes",
      delivery: "background"
    });
    expect(calls.at(-1)?.args).toEqual([
      "computer", "click", "--app", "chrome", "--element-index", "42", "--no-screenshot", "--json"
    ]);

    const beforeRightClick = calls.length;
    await expectAnyError(driver.act(target, { kind: "right-click", ref: "@e1" }), "background_unavailable");
    expect(calls.length).toBe(beforeRightClick);
    const rightClicked = await driver.act(target, { kind: "right-click", ref: "@e1", foreground: true });
    expect(rightClicked).toMatchObject({
      kind: "right-click",
      ref: "@e1",
      sideEffectDelivered: "yes",
      delivery: "foreground"
    });
    expect(calls.at(-1)?.args).toEqual([
      "computer", "click", "--app", "chrome", "--element-index", "42",
      "--mouse-button", "right", "--no-screenshot", "--restore-window", "--json"
    ]);
  });

  it("parses bracketed, colon, spaced, diff, container and status line formats", () => {
    const treeText = [
      'App=Google Chrome (pid 123)',
      'Window: "Google Chrome", App: Google Chrome.',
      '',
      'Window "Google Chrome"',
      '  Group "Bookmarks"',
      '  [42] Button "Stream"',
      '  ~ [43] TextField "Search" value="hello" (disabled, focused)',
      '  44: Button "Save"',
      '  45 Button "Cancel"',
      '  + [46] Link "More"',
      '  ... 3 more not shown (snapshot limit)',
      '  10 inactive browser tabs omitted',
      'No change in the accessibility tree since the previous snapshot.',
      '',
      'The focused UI element is TextField Search.'
    ].join("\n");
    const indexes = new Map<string, number>();
    const nodes = parseOrcaTreeText(treeText, (key, index) => indexes.set(key, index));
    expect(nodes).toHaveLength(1);
    const root = nodes[0]!;
    expect(root.role).toBe("Window");
    expect(root.interactive).toBe(false);
    expect(root.children?.map((child) => [child.role, child.key])).toEqual([
      ["Group", undefined],
      ["Button", "cli-index-42"],
      ["TextField", "cli-index-43"],
      ["Button", "cli-index-44"],
      ["Button", "cli-index-45"],
      ["Link", "cli-index-46"]
    ]);
    const group = root.children?.[0];
    expect(group?.interactive).toBe(false);
    const search = root.children?.[2];
    expect(search).toMatchObject({
      role: "TextField",
      name: "Search",
      value: "hello",
      disabled: true,
      focused: true,
      interactive: true,
      key: "cli-index-43"
    });
    expect(indexes.get("cli-index-42")).toBe(42);
    expect(indexes.get("cli-index-46")).toBe(46);
  });

  it("passes --app chrome --window-id 263568 for desktop:window targets", async () => {
    const { exec, calls } = createOrcaSimulator();
    const driver = new DesktopA11yDriver({ exec, platform: "win32" });
    const target = parseTarget("desktop:window/263568");
    const snap = await driver.snapshot(target);

    expect(snap.refs["@e1"]?.key).toBe("cli-index-42");
    const snapshotCall = calls.find((call) => call.args[1] === "get-app-state");
    expect(snapshotCall?.args).toEqual([
      "computer", "get-app-state", "--app", "chrome", "--window-id", "263568", "--no-screenshot", "--json"
    ]);

    await driver.act(target, { kind: "click", ref: "@e1" });
    expect(calls.at(-1)?.args).toEqual([
      "computer", "click", "--app", "chrome", "--window-id", "263568",
      "--element-index", "42", "--no-screenshot", "--json"
    ]);
  });

  it("forwards --query and --max-elements with --no-screenshot on snapshot", async () => {
    const { exec, calls } = createOrcaSimulator();
    const driver = new DesktopA11yDriver({ exec, platform: "win32" });
    const target = parseTarget("desktop:app/chrome");
    await driver.snapshot(target, { query: "Stream", maxNodes: 5 });
    const call = calls.filter((item) => item.args[1] === "get-app-state").at(-1);
    expect(call?.args).toEqual([
      "computer", "get-app-state", "--app", "chrome",
      "--query", "Stream", "--max-elements", "5", "--no-screenshot", "--json"
    ]);
  });

  it("uses positional app argument for launch-app on an open action (requiring foreground)", async () => {
    const { exec, calls } = createOrcaSimulator();
    const driver = new DesktopA11yDriver({ exec, platform: "win32" });
    const target = parseTarget("desktop:app/chrome");
    await expectAnyError(driver.act(target, { kind: "open" }), "background_unavailable");
    const opened = await driver.act(target, { kind: "open", foreground: true });
    expect(opened.sideEffectDelivered).toBe("yes");
    expect(opened.delivery).toBe("foreground");
    expect(calls.at(-1)?.args).toEqual(["computer", "launch-app", "chrome", "--json"]);
  });

  it("requires foreground for right-click and passes --restore-window only on that path", async () => {
    const { exec, calls } = createOrcaSimulator();
    const driver = new DesktopA11yDriver({ exec, platform: "win32" });
    const target = parseTarget("desktop:app/chrome");
    await driver.snapshot(target);

    const before = calls.length;
    const rejected = await expectAnyError(driver.act(target, { kind: "right-click", ref: "@e1" }), "background_unavailable");
    expect(rejected.sideEffectDelivered).toBe("no");
    expect(calls.length).toBe(before);

    const rightClicked = await driver.act(target, { kind: "right-click", ref: "@e1", foreground: true });
    expect(rightClicked).toMatchObject({
      kind: "right-click",
      ref: "@e1",
      sideEffectDelivered: "yes",
      delivery: "foreground"
    });
    expect(calls.at(-1)?.args).toEqual([
      "computer", "click", "--app", "chrome", "--element-index", "42",
      "--mouse-button", "right", "--no-screenshot", "--restore-window", "--json"
    ]);
  });

  it("escalates ref click once and never adds --restore-window for fill/type", async () => {
    let failBackgroundClick = true;
    const clickCalls: string[][] = [];
    const treeText = [
      'Window "Google Chrome"',
      '  [42] Button "Stream"',
      '  [44] TextField "Search" value="hello"'
    ].join("\n");
    const { exec, calls } = makeExec((command, args) => {
      if (command !== "orca" || args[0] !== "computer") return undefined;
      if (args[1] === "--help") return { stdout: "Usage: orca computer", stderr: "", exitCode: 0 };
      if (args[1] === "capabilities") return jsonOk({ permissions: { accessibility: true, screenRecording: true } });
      if (args[1] === "list-apps") {
        return jsonOk([{ name: "chrome", pid: 123, active: true, windows: [{ id: "263568", title: "Google Chrome" }] }]);
      }
      if (args[1] === "get-app-state") {
        return jsonOk({ ok: true, result: { snapshot: { treeText, elementCount: 3 } } });
      }
      if (args[1] === "click") {
        clickCalls.push([...args]);
        if (failBackgroundClick && !args.includes("--restore-window")) {
          failBackgroundClick = false;
          return { stdout: "", stderr: "background_unavailable: requires foreground", exitCode: 1 };
        }
        return jsonOk({ ok: true, sideEffectDelivered: "yes", message: "click completed" });
      }
      if (args[1] === "set-value" || args[1] === "type-text") {
        return jsonOk({ ok: true, sideEffectDelivered: "yes", message: `${args[1]} completed` });
      }
      return undefined;
    });
    const driver = new DesktopA11yDriver({ exec, platform: "win32" });
    const target = parseTarget("desktop:app/chrome");
    await driver.snapshot(target);

    const escalated = await driver.act(target, { kind: "click", ref: "@e1", foreground: true });
    expect(escalated.delivery).toBe("foreground");
    expect(clickCalls).toHaveLength(2);
    expect(clickCalls[0]).toEqual([
      "computer", "click", "--app", "chrome",
      "--element-index", "42", "--no-screenshot", "--json"
    ]);
    expect(clickCalls[1]).toEqual([
      "computer", "click", "--app", "chrome",
      "--element-index", "42", "--no-screenshot", "--restore-window", "--json"
    ]);

    const beforeFill = calls.length;
    const filled = await driver.act(target, { kind: "fill", ref: "@e2", text: "query", foreground: true });
    expect(filled.delivery).toBe("background");
    expect(filled.sideEffectDelivered).toBe("yes");
    const fillCall = calls.slice(beforeFill).find((call) => call.args[1] === "set-value");
    expect(fillCall?.args).not.toContain("--restore-window");
    expect(fillCall?.args).toEqual([
      "computer", "set-value", "--app", "chrome",
      "--element-index", "44", "--value", "query", "--no-screenshot", "--json"
    ]);

    const beforeType = calls.length;
    const typed = await driver.act(target, { kind: "type", ref: "@e2", text: " more", foreground: true });
    expect(typed.delivery).toBe("background");
    const typeCall = calls.slice(beforeType).find((call) => call.args[1] === "type-text");
    expect(typeCall?.args).not.toContain("--restore-window");
  });

  it("maps orca focus-lock failures to window_not_focused after one Windows focus fallback retry", async () => {
    const treeText = 'Window "Google Chrome"\n  [42] Button "Stream"';
    for (const message of [
      "window_not_focused",
      "window is not focused",
      "restore was already requested",
      "SetForegroundWindow failed (error 5)",
      "Windows foreground lock: cannot set foreground window"
    ]) {
      const clickCalls: string[][] = [];
      const { exec } = makeExec((command, args) => {
        if (command !== "orca" || args[0] !== "computer") return undefined;
        if (args[1] === "--help") return { stdout: "Usage: orca computer", stderr: "", exitCode: 0 };
        if (args[1] === "capabilities") return jsonOk({ permissions: { accessibility: true, screenRecording: true } });
        if (args[1] === "list-apps") {
          return jsonOk([{ name: "chrome", pid: 123, active: true, windows: [{ id: "263568", title: "Google Chrome" }] }]);
        }
        if (args[1] === "get-app-state") {
          return jsonOk({ ok: true, result: { snapshot: { treeText, elementCount: 1 } } });
        }
        if (args[1] === "click") {
          clickCalls.push([...args]);
          return { stdout: "", stderr: message, exitCode: 1 };
        }
        return undefined;
      });
      const helperTargets: string[] = [];
      const driver = new DesktopA11yDriver({
        exec,
        platform: "win32",
        winForegroundSettleMs: 0,
        winForegroundHelper: (target) => { helperTargets.push(`${target.kind}/${target.id}`); }
      });
      const target = parseTarget("desktop:app/chrome");
      await driver.snapshot(target);
      const error = await expectAnyError(
        driver.act(target, { kind: "right-click", ref: "@e1", foreground: true }),
        "window_not_focused"
      );
      expect(error.retryable).toBe(false);
      expect(error.sideEffectDelivered).toBe("no");
      expect(error.hint).toBe("Bring the target window to the foreground (click it on the taskbar) and retry once.");
      expect(clickCalls).toHaveLength(2);
      expect(helperTargets).toEqual(["app/chrome"]);
    }
  });

  it("maps window_not_focused error payloads and prefers upstream action.delivery", async () => {
    const treeText = 'Window "Google Chrome"\n  [42] Button "Stream"';
    let clickResponse: ExecCommandResult | undefined;
    const { exec } = makeExec((command, args) => {
      if (command !== "orca" || args[0] !== "computer") return undefined;
      if (args[1] === "--help") return { stdout: "Usage: orca computer", stderr: "", exitCode: 0 };
      if (args[1] === "capabilities") return jsonOk({ permissions: { accessibility: true, screenRecording: true } });
      if (args[1] === "list-apps") {
        return jsonOk([{ name: "chrome", pid: 123, active: true, windows: [{ id: "263568", title: "Google Chrome" }] }]);
      }
      if (args[1] === "get-app-state") {
        return jsonOk({ ok: true, result: { snapshot: { treeText, elementCount: 1 } } });
      }
      if (args[1] === "click") return clickResponse;
      return undefined;
    });
    const driver = new DesktopA11yDriver({ exec, platform: "win32" });
    const target = parseTarget("desktop:app/chrome");
    await driver.snapshot(target);

    clickResponse = jsonOk({
      ok: false,
      error: {
        code: "window_not_focused",
        message: "target window is not focused",
        retryable: true,
        sideEffectDelivered: "maybe"
      }
    });
    const error = await expectAnyError(
      driver.act(target, { kind: "click", ref: "@e1" }),
      "window_not_focused"
    );
    expect(error.retryable).toBe(false);
    expect(error.sideEffectDelivered).toBe("no");
    expect(error.hint).toBe("Bring the target window to the foreground (click it on the taskbar) and retry once.");

    clickResponse = jsonOk({
      ok: true,
      sideEffectDelivered: "yes",
      action: { delivery: "foreground" },
      message: "clicked"
    });
    const overridden = await driver.act(target, { kind: "click", ref: "@e1" });
    expect(overridden.delivery).toBe("foreground");
  });

  it("reports background_unavailable when a foreground window is not authorized", async () => {
    const { exec } = createOrcaSimulator();
    const driver = new DesktopA11yDriver({ exec, platform: "win32" });
    const target = parseTarget("desktop:app/chrome");
    await driver.snapshot(target);
    const error = await expectAnyError(driver.act(target, { kind: "focus" }), "background_unavailable");
    expect(error.retryable).toBe(true);
    expect(error.sideEffectDelivered).toBe("no");

    const focused = await driver.act(target, { kind: "focus", foreground: true });
    expect(focused.delivery).toBe("foreground");
  });

  it("reads result.screenshot.path via the injectable file reader and preserves metadata", async () => {
    const { exec, calls } = makeExec((command, args) => {
      if (command !== "orca" || args[0] !== "computer") return undefined;
      if (args[1] === "--help") return { stdout: "Usage: orca computer", stderr: "", exitCode: 0 };
      if (args[1] === "capabilities") return jsonOk({ permissions: { accessibility: true, screenRecording: true } });
      if (args[1] === "list-apps") {
        return jsonOk([{ name: "chrome", pid: 123, active: true, windows: [{ id: "263568", title: "Google Chrome" }] }]);
      }
      if (args[1] === "get-app-state") {
        return jsonOk({
          ok: true,
          result: {
            screenshot: {
              path: "C:/temp/omni-shot.png",
              format: "png",
              mimeType: "image/png",
              width: 1280,
              height: 720,
              scale: 2
            }
          }
        });
      }
      return undefined;
    });
    const readPaths: string[] = [];
    const driver = new DesktopA11yDriver({
      exec,
      platform: "win32",
      readFile: async (filePath) => {
        readPaths.push(filePath);
        return Buffer.from(TINY_PNG_BASE64, "base64");
      }
    });
    const shot = await driver.screenshot(parseTarget("desktop:app/chrome"), { format: "png" });
    expect(readPaths).toEqual(["C:/temp/omni-shot.png"]);
    expect(shot).toEqual({
      data: TINY_PNG_BASE64,
      mimeType: "image/png",
      format: "png",
      width: 1280,
      height: 720,
      scale: 2
    });
    expect(calls.at(-1)?.args).toEqual([
      "computer", "get-app-state", "--app", "chrome", "--screenshot-format", "png", "--json"
    ]);
  });

  it("prefers screenshot.path over inline data and falls back to inline base64 without a path", async () => {
    const treeText = 'Window "Google Chrome"\n  [42] Button "Stream"';
    void treeText;
    let response: ExecCommandResult = jsonOk({
      ok: true,
      result: {
        screenshot: {
          path: "/tmp/preferred.png",
          data: TINY_PNG_BASE64,
          format: "png",
          width: 800,
          height: 600
        }
      }
    });
    const readPaths: string[] = [];
    const { exec } = makeExec((command, args) => {
      if (command !== "orca" || args[0] !== "computer") return undefined;
      if (args[1] === "--help") return { stdout: "Usage: orca computer", stderr: "", exitCode: 0 };
      if (args[1] === "capabilities") return jsonOk({ permissions: { accessibility: true, screenRecording: true } });
      if (args[1] === "list-apps") {
        return jsonOk([{ name: "chrome", pid: 123, active: true, windows: [{ id: "263568", title: "Google Chrome" }] }]);
      }
      if (args[1] === "get-app-state") return response;
      return undefined;
    });
    const driver = new DesktopA11yDriver({
      exec,
      platform: "win32",
      readFile: async (filePath) => {
        readPaths.push(filePath);
        return Buffer.from(TINY_PNG_BASE64, "base64");
      }
    });
    const target = parseTarget("desktop:app/chrome");
    const fromPath = await driver.screenshot(target, { format: "png" });
    expect(readPaths).toEqual(["/tmp/preferred.png"]);
    expect(fromPath.data).toBe(TINY_PNG_BASE64);
    expect(fromPath.width).toBe(800);
    expect(fromPath.height).toBe(600);

    response = jsonOk({
      ok: true,
      result: {
        screenshot: {
          data: TINY_PNG_BASE64,
          format: "png",
          width: 1024,
          height: 768,
          scaleFactor: 1.5
        }
      }
    });
    const inline = await driver.screenshot(target, { format: "png" });
    expect(readPaths).toHaveLength(1);
    expect(inline).toEqual({
      data: TINY_PNG_BASE64,
      mimeType: "image/png",
      format: "png",
      width: 1024,
      height: 768,
      scale: 1.5
    });
  });

  it("default screenshot file reader reads local screenshot files as base64", async () => {
    const dir = mkdtempSync(join(os.tmpdir(), "omni-shot-"));
    try {
      const shotPath = join(dir, "shot.png");
      writeFileSync(shotPath, Buffer.from(TINY_PNG_BASE64, "base64"));
      const { exec } = makeExec((command, args) => {
        if (command !== "orca" || args[0] !== "computer") return undefined;
        if (args[1] === "--help") return { stdout: "Usage: orca computer", stderr: "", exitCode: 0 };
        if (args[1] === "capabilities") return jsonOk({ permissions: { accessibility: true, screenRecording: true } });
        if (args[1] === "list-apps") {
          return jsonOk([{ name: "chrome", pid: 123, active: true, windows: [{ id: "263568", title: "Google Chrome" }] }]);
        }
        if (args[1] === "get-app-state") {
          return jsonOk({ ok: true, result: { screenshot: { path: shotPath, format: "png", width: 640, height: 480 } } });
        }
        return undefined;
      });
      const driver = new DesktopA11yDriver({ exec, platform: "win32" });
      const shot = await driver.screenshot(parseTarget("desktop:app/chrome"), { format: "png" });
      expect(shot.data).toBe(TINY_PNG_BASE64);
      expect(shot.width).toBe(640);
      expect(shot.height).toBe(480);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Windows foreground right-click triggers winForegroundHelper and retries once", async () => {
    const treeText = 'Window "Google Chrome"\n  [42] Button "Stream"';
    let clickAttempts = 0;
    const successCalls: string[][] = [];
    const { exec } = makeExec((command, args) => {
      if (command !== "orca" || args[0] !== "computer") return undefined;
      if (args[1] === "--help") return { stdout: "Usage: orca computer", stderr: "", exitCode: 0 };
      if (args[1] === "capabilities") return jsonOk({ permissions: { accessibility: true, screenRecording: true } });
      if (args[1] === "list-apps") {
        return jsonOk([{ name: "chrome", pid: 123, active: true, windows: [{ id: "263568", title: "Google Chrome" }] }]);
      }
      if (args[1] === "get-app-state") {
        return jsonOk({ ok: true, result: { snapshot: { treeText, elementCount: 1 } } });
      }
      if (args[1] === "click") {
        clickAttempts += 1;
        if (clickAttempts === 1) {
          return { stdout: "", stderr: "window_not_focused: Windows refused to bring it to the front", exitCode: 1 };
        }
        successCalls.push([...args]);
        return jsonOk({ ok: true, sideEffectDelivered: "yes", message: "right click completed" });
      }
      return undefined;
    });
    const helperTargets: string[] = [];
    const driver = new DesktopA11yDriver({
      exec,
      platform: "win32",
      winForegroundSettleMs: 0,
      winForegroundHelper: (target) => { helperTargets.push(`${target.kind}/${target.id}`); }
    });
    const target = parseTarget("desktop:app/chrome");
    await driver.snapshot(target);
    const result = await driver.act(target, { kind: "right-click", ref: "@e1", foreground: true });
    expect(result).toMatchObject({
      kind: "right-click",
      ref: "@e1",
      sideEffectDelivered: "yes",
      delivery: "foreground"
    });
    expect(clickAttempts).toBe(2);
    expect(helperTargets).toEqual(["app/chrome"]);
    expect(successCalls).toEqual([
      [
        "computer", "click", "--app", "chrome", "--element-index", "42",
        "--mouse-button", "right", "--no-screenshot", "--restore-window", "--json"
      ]
    ]);
  });

  it("Windows foreground retry stops after one helper attempt and surfaces window_not_focused", async () => {
    const treeText = 'Window "Google Chrome"\n  [42] Button "Stream"';
    let clickAttempts = 0;
    const { exec } = makeExec((command, args) => {
      if (command !== "orca" || args[0] !== "computer") return undefined;
      if (args[1] === "--help") return { stdout: "Usage: orca computer", stderr: "", exitCode: 0 };
      if (args[1] === "capabilities") return jsonOk({ permissions: { accessibility: true, screenRecording: true } });
      if (args[1] === "list-apps") {
        return jsonOk([{ name: "chrome", pid: 123, active: true, windows: [{ id: "263568", title: "Google Chrome" }] }]);
      }
      if (args[1] === "get-app-state") {
        return jsonOk({ ok: true, result: { snapshot: { treeText, elementCount: 1 } } });
      }
      if (args[1] === "click") {
        clickAttempts += 1;
        return { stdout: "", stderr: "window_not_focused: Windows refused to bring it to the front", exitCode: 1 };
      }
      return undefined;
    });
    const helperTargets: string[] = [];
    const driver = new DesktopA11yDriver({
      exec,
      platform: "win32",
      winForegroundSettleMs: 0,
      winForegroundHelper: (target) => { helperTargets.push(`${target.kind}/${target.id}`); }
    });
    const target = parseTarget("desktop:app/chrome");
    await driver.snapshot(target);
    const error = await expectAnyError(
      driver.act(target, { kind: "right-click", ref: "@e1", foreground: true }),
      "window_not_focused"
    );
    expect(error.retryable).toBe(false);
    expect(error.sideEffectDelivered).toBe("no");
    expect(clickAttempts).toBe(2);
    expect(helperTargets).toEqual(["app/chrome"]);
  });

  it("never invokes winForegroundHelper when foreground is false or omitted", async () => {
    const treeText = 'Window "Google Chrome"\n  [42] Button "Stream"';
    let clickAttempts = 0;
    const { exec, calls } = makeExec((command, args) => {
      if (command !== "orca" || args[0] !== "computer") return undefined;
      if (args[1] === "--help") return { stdout: "Usage: orca computer", stderr: "", exitCode: 0 };
      if (args[1] === "capabilities") return jsonOk({ permissions: { accessibility: true, screenRecording: true } });
      if (args[1] === "list-apps") {
        return jsonOk([{ name: "chrome", pid: 123, active: true, windows: [{ id: "263568", title: "Google Chrome" }] }]);
      }
      if (args[1] === "get-app-state") {
        return jsonOk({ ok: true, result: { snapshot: { treeText, elementCount: 1 } } });
      }
      if (args[1] === "click") {
        clickAttempts += 1;
        return { stdout: "", stderr: "window_not_focused", exitCode: 1 };
      }
      return undefined;
    });
    const helperTargets: string[] = [];
    const driver = new DesktopA11yDriver({
      exec,
      platform: "win32",
      winForegroundSettleMs: 0,
      winForegroundHelper: (target) => { helperTargets.push(`${target.kind}/${target.id}`); }
    });
    const target = parseTarget("desktop:app/chrome");
    await driver.snapshot(target);
    await expectAnyError(driver.act(target, { kind: "click", ref: "@e1", foreground: false }), "window_not_focused");
    await expectAnyError(driver.act(target, { kind: "click", ref: "@e1" }), "window_not_focused");
    await expectAnyError(driver.act(target, { kind: "right-click", ref: "@e1", foreground: false }), "background_unavailable");
    expect(clickAttempts).toBe(2);
    expect(helperTargets).toEqual([]);
    expect(calls.filter((call) => call.args[1] === "click")).toHaveLength(2);
  });

  it("Windows foreground focus ensures the window is raised via winForegroundHelper", async () => {
    const { exec, calls } = makeExec((command, args) => {
      if (command !== "orca" || args[0] !== "computer") return undefined;
      if (args[1] === "--help") return { stdout: "Usage: orca computer", stderr: "", exitCode: 0 };
      if (args[1] === "capabilities") return jsonOk({ permissions: { accessibility: true, screenRecording: true } });
      if (args[1] === "list-apps") {
        return jsonOk([{ name: "chrome", pid: 123, active: true, windows: [{ id: "263568", title: "Google Chrome" }] }]);
      }
      if (args[1] === "launch-app" || args[1] === "get-app-state") {
        return jsonOk({ ok: true, sideEffectDelivered: "yes", message: "focused" });
      }
      return undefined;
    });
    const helperTargets: string[] = [];
    const driver = new DesktopA11yDriver({
      exec,
      platform: "win32",
      winForegroundSettleMs: 0,
      winForegroundHelper: (target) => { helperTargets.push(`${target.kind}/${target.id}`); }
    });
    const focusedApp = await driver.act(parseTarget("desktop:app/chrome"), { kind: "focus", foreground: true });
    expect(focusedApp.delivery).toBe("foreground");
    expect(helperTargets).toEqual(["app/chrome"]);

    const focusedWindow = await driver.act(parseTarget("desktop:window/263568"), { kind: "focus", foreground: true });
    expect(focusedWindow.delivery).toBe("foreground");
    expect(helperTargets).toEqual(["app/chrome", "window/263568"]);
    expect(calls.at(-1)?.args).toEqual([
      "computer", "get-app-state", "--app", "chrome", "--window-id", "263568", "--restore-window", "--json"
    ]);
  });

  it("default Windows foreground helper runs powershell with env-based target and no synthetic Alt key", async () => {
    const treeText = 'Window "Google Chrome"\n  [42] Button "Stream"';
    let clickAttempts = 0;
    const psCalls: Array<{ args: string[]; env?: NodeJS.ProcessEnv }> = [];
    const { exec } = makeExec((command, args, options) => {
      if (command === "powershell.exe") {
        psCalls.push({
          args: [...args],
          ...(options?.env !== undefined ? { env: { ...options.env } } : {})
        });
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (command !== "orca" || args[0] !== "computer") return undefined;
      if (args[1] === "--help") return { stdout: "Usage: orca computer", stderr: "", exitCode: 0 };
      if (args[1] === "capabilities") return jsonOk({ permissions: { accessibility: true, screenRecording: true } });
      if (args[1] === "list-apps") {
        return jsonOk([{ name: "chrome", pid: 123, active: true, windows: [{ id: "263568", title: "Google Chrome" }] }]);
      }
      if (args[1] === "get-app-state") {
        return jsonOk({ ok: true, result: { snapshot: { treeText, elementCount: 1 } } });
      }
      if (args[1] === "click") {
        clickAttempts += 1;
        if (clickAttempts === 1) {
          return { stdout: "", stderr: "window_not_focused: Windows refused to bring it to the front", exitCode: 1 };
        }
        return jsonOk({ ok: true, sideEffectDelivered: "yes", message: "right click completed" });
      }
      return undefined;
    });
    const driver = new DesktopA11yDriver({ exec, platform: "win32", winForegroundSettleMs: 0 });
    const target = parseTarget("desktop:app/chrome");
    await driver.snapshot(target);
    const result = await driver.act(target, { kind: "right-click", ref: "@e1", foreground: true });
    expect(result.delivery).toBe("foreground");
    expect(clickAttempts).toBe(2);
    expect(psCalls).toHaveLength(1);
    const ps = psCalls[0]!;
    expect(ps.args.slice(0, 3)).toEqual(["-NoProfile", "-NonInteractive", "-Command"]);
    expect(ps.env?.ANY_FG_PROCESS).toBe("chrome");
    const script = ps.args[3] ?? "";
    expect(script).not.toContain("chrome");
    expect(script).not.toContain("VK_MENU");
    expect(script).not.toContain("keybd_event");
    expect(script).not.toContain("SendKeys");
    expect(script).toContain("AttachThreadInput");
    expect(script).toContain("GetForegroundWindow");
    expect(script).toContain("IsIconic");
    expect(script).toContain("BringWindowToTop");
    expect(script).toContain("SetForegroundWindow");
    expect(script).toContain("SwitchToThisWindow");
    expect(script).toContain("finally");
  });

  it("press/key with foreground first sends without --restore-window so context menus stay open", async () => {
    const treeText = 'Window "Google Chrome"\n  [42] Button "Stream"';
    const clickCalls: string[][] = [];
    const pressCalls: string[][] = [];
    const { exec } = makeExec((command, args) => {
      if (command !== "orca" || args[0] !== "computer") return undefined;
      if (args[1] === "--help") return { stdout: "Usage: orca computer", stderr: "", exitCode: 0 };
      if (args[1] === "capabilities") return jsonOk({ permissions: { accessibility: true, screenRecording: true } });
      if (args[1] === "list-apps") {
        return jsonOk([{ name: "chrome", pid: 123, active: true, windows: [{ id: "263568", title: "Google Chrome" }] }]);
      }
      if (args[1] === "get-app-state") {
        return jsonOk({ ok: true, result: { snapshot: { treeText, elementCount: 1 } } });
      }
      if (args[1] === "click") {
        clickCalls.push([...args]);
        return jsonOk({ ok: true, sideEffectDelivered: "yes", message: "right click completed" });
      }
      if (args[1] === "press-key") {
        pressCalls.push([...args]);
        return jsonOk({ ok: true, sideEffectDelivered: "yes", message: "press completed" });
      }
      return undefined;
    });
    const helperTargets: string[] = [];
    const driver = new DesktopA11yDriver({
      exec,
      platform: "win32",
      winForegroundSettleMs: 0,
      winForegroundHelper: (target) => { helperTargets.push(`${target.kind}/${target.id}`); }
    });
    const target = parseTarget("desktop:app/chrome");
    await driver.snapshot(target);
    await driver.act(target, { kind: "right-click", ref: "@e1", foreground: true });
    const pressed = await driver.act(target, { kind: "press", key: "Up", foreground: true });
    expect(pressed).toMatchObject({ kind: "press", sideEffectDelivered: "yes", delivery: "foreground" });
    expect(clickCalls).toHaveLength(1);
    expect(pressCalls).toHaveLength(1);
    expect(pressCalls[0]).toEqual([
      "computer", "press-key", "--app", "chrome", "--key", "Up", "--no-screenshot", "--json"
    ]);
    expect(pressCalls[0]).not.toContain("--restore-window");
    expect(helperTargets).toEqual([]);
  });

  it("press/key with foreground falls back once to --restore-window on background_unavailable/window_not_focused", async () => {
    for (const [stderr, expectedHelpers] of [
      ["background_unavailable: requires foreground", 0],
      ["window_not_focused: Windows refused to bring it to the front", 1]
    ] as const) {
      let pressAttempts = 0;
      const pressCalls: string[][] = [];
      const { exec } = makeExec((command, args) => {
        if (command !== "orca" || args[0] !== "computer") return undefined;
        if (args[1] === "--help") return { stdout: "Usage: orca computer", stderr: "", exitCode: 0 };
        if (args[1] === "capabilities") return jsonOk({ permissions: { accessibility: true, screenRecording: true } });
        if (args[1] === "list-apps") {
          return jsonOk([{ name: "chrome", pid: 123, active: true, windows: [{ id: "263568", title: "Google Chrome" }] }]);
        }
        if (args[1] === "press-key") {
          pressAttempts += 1;
          pressCalls.push([...args]);
          if (pressAttempts === 1) return { stdout: "", stderr, exitCode: 1 };
          return jsonOk({ ok: true, sideEffectDelivered: "yes", message: "press completed" });
        }
        return undefined;
      });
      const helperTargets: string[] = [];
      const driver = new DesktopA11yDriver({
        exec,
        platform: "win32",
        winForegroundSettleMs: 0,
        winForegroundHelper: (target) => { helperTargets.push(`${target.kind}/${target.id}`); }
      });
      const pressed = await driver.act(parseTarget("desktop:app/chrome"), {
        kind: "key",
        key: "Up",
        foreground: true
      });
      expect(pressed).toMatchObject({ kind: "key", sideEffectDelivered: "yes", delivery: "foreground" });
      expect(pressCalls).toHaveLength(2);
      expect(pressCalls[0]).not.toContain("--restore-window");
      expect(pressCalls[1]).toContain("--restore-window");
      expect(helperTargets).toHaveLength(expectedHelpers);
    }
  });

  it("coordinate click/right-click/scroll require foreground and pass --x/--y", async () => {
    const { exec, calls } = createOrcaSimulator();
    const driver = new DesktopA11yDriver({ exec, platform: "win32" });
    const target = parseTarget("desktop:app/chrome");
    await driver.capabilities();

    const beforeRejected = calls.length;
    const rejectedClick = await expectAnyError(
      driver.act(target, { kind: "click", x: 100, y: 200 }),
      "background_unavailable"
    );
    expect(rejectedClick.sideEffectDelivered).toBe("no");
    expect(calls.length).toBe(beforeRejected);

    const clicked = await driver.act(target, { kind: "click", x: 100, y: 200, foreground: true });
    expect(clicked).toMatchObject({ kind: "click", sideEffectDelivered: "yes", delivery: "foreground" });
    expect(calls.at(-1)?.args).toEqual([
      "computer", "click", "--app", "chrome", "--x", "100", "--y", "200",
      "--no-screenshot", "--restore-window", "--json"
    ]);

    const rightClicked = await driver.act(target, { kind: "right-click", x: 10, y: 20, foreground: true });
    expect(rightClicked.delivery).toBe("foreground");
    expect(calls.at(-1)?.args).toEqual([
      "computer", "click", "--app", "chrome", "--x", "10", "--y", "20",
      "--mouse-button", "right", "--no-screenshot", "--restore-window", "--json"
    ]);

    const beforeRejectedScroll = calls.length;
    await expectAnyError(driver.act(target, { kind: "scroll", x: 15, y: 25 }), "background_unavailable");
    expect(calls.length).toBe(beforeRejectedScroll);
    const scrolled = await driver.act(target, { kind: "scroll", x: 15, y: 25, foreground: true });
    expect(scrolled.delivery).toBe("foreground");
    expect(calls.at(-1)?.args).toEqual([
      "computer", "scroll", "--app", "chrome", "--x", "15", "--y", "25",
      "--direction", "down", "--pages", "1", "--no-screenshot", "--restore-window", "--json"
    ]);
  });

  it("rejects invalid or missing coordinates before calling upstream", async () => {
    const { exec, calls } = createOrcaSimulator();
    const driver = new DesktopA11yDriver({ exec, platform: "win32" });
    const target = parseTarget("desktop:app/chrome");
    await driver.capabilities();
    const before = calls.length;
    await expectAnyError(driver.act(target, { kind: "click" }), "invalid_argument");
    await expectAnyError(driver.act(target, { kind: "right-click" }), "invalid_argument");
    await expectAnyError(driver.act(target, { kind: "click", x: 5, foreground: true }), "invalid_argument");
    await expectAnyError(driver.act(target, { kind: "click", x: -1, y: 2, foreground: true }), "invalid_argument");
    await expectAnyError(driver.act(target, { kind: "scroll", x: Number.NaN, y: 2, foreground: true }), "invalid_argument");
    expect(calls.length).toBe(before);
  });

  it("supports snapshot rootRef via --element-index and forwards sessionId to orca commands", async () => {
    const { exec, calls } = createOrcaSimulator();
    const driver = new DesktopA11yDriver({ exec, platform: "win32" });
    const target = parseTarget("desktop:app/chrome");

    await expectAnyError(driver.snapshot(target, { rootRef: "@e1" }), "stale_ref");
    await driver.snapshot(target);
    const beforeStale = calls.length;
    await expectAnyError(driver.snapshot(target, { rootRef: "@e99" }), "stale_ref");
    expect(calls.length).toBe(beforeStale);

    const beforeRooted = calls.length;
    const rooted = await driver.snapshot(target, { rootRef: "@e1", sessionId: "s_test" });
    expect(rooted.refs["@e1"]).toBeDefined();
    const rootedCall = calls.slice(beforeRooted).find((call) => call.args[1] === "get-app-state");
    expect(rootedCall?.args).toEqual([
      "computer", "get-app-state", "--app", "chrome",
      "--element-index", "42", "--session", "s_test", "--no-screenshot", "--json"
    ]);

    const clicked = await driver.act(target, { kind: "click", ref: "@e1", sessionId: "s_test" });
    expect(clicked.delivery).toBe("background");
    expect(calls.at(-1)?.args).toEqual([
      "computer", "click", "--app", "chrome", "--element-index", "42",
      "--session", "s_test", "--no-screenshot", "--json"
    ]);

    await driver.act(target, { kind: "fill", ref: "@e2", text: "query", sessionId: "s_test" });
    expect(calls.at(-1)?.args).toEqual([
      "computer", "set-value", "--app", "chrome", "--element-index", "43",
      "--value", "query", "--session", "s_test", "--no-screenshot", "--json"
    ]);

    await driver.act(target, { kind: "type", ref: "@e2", text: "more", sessionId: "s_test" });
    expect(calls.at(-1)?.args).toEqual([
      "computer", "type-text", "--app", "chrome", "--element-index", "43",
      "--text", "more", "--session", "s_test", "--no-screenshot", "--json"
    ]);

    await driver.act(target, { kind: "press", key: "Up", foreground: true, sessionId: "s_test" });
    expect(calls.at(-1)?.args).toEqual([
      "computer", "press-key", "--app", "chrome", "--key", "Up",
      "--session", "s_test", "--no-screenshot", "--json"
    ]);

    await driver.act(target, { kind: "scroll", ref: "@e1", direction: "down", amount: 300, sessionId: "s_test" });
    expect(calls.at(-1)?.args).toEqual([
      "computer", "scroll", "--app", "chrome", "--element-index", "42",
      "--direction", "down", "--pages", "1", "--session", "s_test", "--no-screenshot", "--json"
    ]);
  });

  it("does not permanently cache negative desktop backend detection and coalesces concurrent probes", async () => {
    let probePhase = 0;
    let versionCalls = 0;
    let releaseFirst: ((res: ExecCommandResult) => void) | undefined;
    const seenTimeouts: Array<number | undefined> = [];

    const exec: ExecCommandFn = (command, args, options) => {
      if (command === "agent-desktop" && args[0] === "--version") {
        versionCalls += 1;
        seenTimeouts.push(options?.timeoutMs);
        if (probePhase === 0) {
          return new Promise<ExecCommandResult>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return Promise.resolve({ stdout: "1.4.1\n", stderr: "", exitCode: 0 });
      }
      if (command === "agent-desktop" && args[0] === "status") {
        return Promise.resolve(
          jsonOk(
            agEnvelope("status", {
              platform: "linux",
              version: "1.4.1",
              permissions: {
                accessibility: { state: "granted" },
                screen_recording: { state: "granted" }
              }
            })
          )
        );
      }
      return Promise.resolve({ stdout: "", stderr: "not found", exitCode: 127 });
    };

    const driver = new DesktopA11yDriver({ exec, platform: "linux" });
    const p1 = driver.backendInfo();
    const p2 = driver.backendInfo();
    expect(versionCalls).toBe(1);
    releaseFirst?.({ stdout: "", stderr: "timed out", exitCode: 124 });
    const [b1, b2] = await Promise.all([p1, p2]);
    expect(b1.installed).toBe(false);
    expect(b2.installed).toBe(false);
    expect(versionCalls).toBe(1);
    expect(seenTimeouts[0]).toBe(15_000);

    // Subsequent call after failure retries and succeeds, then caches the backend.
    probePhase = 1;
    const caps = await driver.capabilities();
    expect(caps.installed).toBe(true);
    expect(caps.backend).toBe("agent-desktop");
    expect(versionCalls).toBe(2);

    const b3 = await driver.backendInfo();
    expect(b3.installed).toBe(true);
    expect(versionCalls).toBe(2);
  });

  it("does not permanently cache negative availability in OpenComputerUseMcpBackend and coalesces concurrent probes", async () => {
    let calls = 0;
    let releaseFirst: ((res: ExecCommandResult) => void) | undefined;
    const seenTimeouts: Array<number | undefined> = [];

    const backend = new OpenComputerUseMcpBackend({
      command: "open-computer-use",
      platform: "linux",
      exec: (_command, _args, options) => {
        calls += 1;
        seenTimeouts.push(options?.timeoutMs);
        if (calls === 1) {
          return new Promise<ExecCommandResult>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return Promise.resolve({ stdout: "1.0.0\n", stderr: "", exitCode: 0 });
      }
    });

    const p1 = backend.available();
    const p2 = backend.available();
    expect(calls).toBe(1);
    releaseFirst?.({ stdout: "", stderr: "timed out", exitCode: 127 });
    const [a1, a2] = await Promise.all([p1, p2]);
    expect(a1).toBe(false);
    expect(a2).toBe(false);
    expect(seenTimeouts[0]).toBe(15_000);

    // Retry succeeds and positive result is cached.
    expect(await backend.available()).toBe(true);
    expect(calls).toBe(2);
    expect(await backend.available()).toBe(true);
    expect(calls).toBe(2);
  });
});
