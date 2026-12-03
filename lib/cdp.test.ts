import { beforeEach, expect, test } from "vitest";
import { fakeBrowser } from "wxt/testing/fake-browser";
import { handle } from "./methods";

type Target = { tabId: number; method?: string; params?: unknown };

type Options = {
  targets?: unknown[];
  /** The error `sendCommand` throws for a method, when it should fail at all. */
  fail?: (method: string) => string | undefined;
  reply?: (method: string) => unknown;
};

function install(options: Options = {}) {
  const state = {
    targets: options.targets ?? [],
    // Every attach, detach and command, in the order they were asked for.
    calls: [] as { call: string; target: { tabId: number }; method?: string; params?: unknown }[],
    listeners: [] as ((source: { tabId?: number }, method: string, params?: unknown) => void)[],
    replies: 0,
  };
  const api = {
    getTargets: async () => state.targets,
    attach: async (target: { tabId: number }) => {
      state.calls.push({ call: "attach", target });
    },
    detach: async (target: { tabId: number }) => {
      state.calls.push({ call: "detach", target });
    },
    sendCommand: async (target: { tabId: number }, method: string, params?: unknown) => {
      state.calls.push({ call: "send", target, method, params });
      state.replies += 1;
      const failure = options.fail?.(method);
      if (failure) throw new Error(failure);
      return options.reply?.(method) ?? {};
    },
    onEvent: {
      addListener: (listener: (source: { tabId?: number }, method: string, params?: unknown) => void) => {
        state.listeners.push(listener);
      },
    },
  };
  (fakeBrowser as unknown as { debugger?: unknown }).debugger = api;
  return state;
}

beforeEach(() => {
  fakeBrowser.reset();
  delete (fakeBrowser as unknown as { debugger?: unknown }).debugger;
});

test("without chrome.debugger the cdp tools say why rather than failing vaguely", async () => {
  const reply = await handle({ id: 1, method: "cdp_targets" });
  expect(reply.error).toMatch(/Firefox/);
});

test("cdp_targets lists what the browser can be debugged through", async () => {
  install({
    targets: [{ id: "A", tabId: 7, type: "page", title: "Example", url: "https://example.com", attached: false }],
  });
  expect(await handle({ id: 1, method: "cdp_targets" })).toEqual({
    id: 1,
    result: {
      targets: [{ id: "A", tabId: 7, type: "page", title: "Example", url: "https://example.com", attached: false }],
    },
  });
});

test("cdp_send forwards the method and its parameters", async () => {
  const state = install({ reply: () => ({ value: 4 }) });
  const reply = await handle({
    id: 1,
    method: "cdp_send",
    params: { tabId: 7, method: "Runtime.evaluate", params: { expression: "2+2" } },
  });
  expect(reply.error).toBeUndefined();
  expect(reply.result).toEqual({ tabId: 7, method: "Runtime.evaluate", result: { value: 4 } });
  expect(state.calls.at(-1)).toEqual({
    call: "send",
    target: { tabId: 7 },
    method: "Runtime.evaluate",
    params: { expression: "2+2" },
  });
});

test("a tab that is not attached is attached before the command is sent again", async () => {
  let first = true;
  const state = install({
    fail: (method) => {
      if (method !== "Runtime.evaluate" || !first) return undefined;
      first = false;
      return "Debugger is not attached to the tab with id: 7.";
    },
  });
  const reply = await handle({ id: 1, method: "cdp_send", params: { tabId: 7, method: "Runtime.evaluate" } });
  expect(reply.error).toBeUndefined();
  expect(state.calls.map((call) => call.call)).toEqual(["send", "attach", "send"]);
});

test("a debugger that is already attached is not a failure", async () => {
  const state = install({ fail: () => "Another debugger is already attached to the tab with id: 7." });
  const reply = await handle({ id: 1, method: "cdp_attach", params: { tabId: 7 } });
  expect(reply.error).toBeUndefined();
  expect(reply.result).toEqual({ tabId: 7, attached: true });
  expect(state.calls.map((call) => call.call)).toEqual(["attach"]);
});

test("a missing method is this one call's error", async () => {
  install();
  const reply = await handle({ id: 1, method: "cdp_send", params: { tabId: 7 } });
  expect(reply.error).toMatch(/`method` must be a CDP method name/);
});

test("cdp_events drains what arrived, oldest first, and can be told to keep it", async () => {
  const state = install();
  // The listener is registered on the first call that needs the API.
  await handle({ id: 1, method: "cdp_targets" });
  const emit = state.listeners[0]!;
  for (const [tabId, method] of [
    [7, "Page.loadEventFired"],
    [8, "Runtime.consoleAPICalled"],
    [7, "Network.responseReceived"],
  ] as [number, string][]) {
    emit({ tabId }, method, {});
  }

  expect((await handle({ id: 2, method: "cdp_events" })).result).toEqual({
    events: [
      { tabId: 7, method: "Page.loadEventFired", params: {} },
      { tabId: 8, method: "Runtime.consoleAPICalled", params: {} },
      { tabId: 7, method: "Network.responseReceived", params: {} },
    ],
  });
  expect((await handle({ id: 3, method: "cdp_events" })).result).toEqual({ events: [] });

  emit({ tabId: 7 }, "Page.loadEventFired", {});
  expect((await handle({ id: 4, method: "cdp_events", params: { tabId: 8 } })).result).toEqual({ events: [] });
  expect((await handle({ id: 5, method: "cdp_events", params: { clear: false } })).result).toEqual({
    events: [{ tabId: 7, method: "Page.loadEventFired", params: {} }],
  });
});
