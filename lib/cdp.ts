import { browser } from "wxt/browser";

/**
 * Raw CDP, relayed through the extension.
 *
 * The five methods beside these are high-level on purpose: an agent that wants a page's text or a
 * screenshot should not have to know the DevTools Protocol. But there are things only CDP can do —
 * dispatching a trusted input event, reading the network log, evaluating in a page's own world —
 * and for those the extension is the only process that can reach them: `chrome.debugger` is what
 * gives a page's protocol endpoint to somebody who is not DevTools itself.
 *
 * **The relay is what makes this work with the architecture rather than around it.** Zyris never
 * opens a port and never launches a browser; the extension attaches to a tab, sends one command,
 * and answers with its result. `cdp_send` attaches on demand, and `cdp_events` drains the events
 * this worker buffered since the last call, so an agent that wants `Network.*` enables a domain,
 * acts, then reads what arrived.
 *
 * Firefox's extension API has no equivalent — `chrome.debugger` is Chromium's — so every method
 * here answers a plain error there rather than pretending the capability is missing.
 */

type Params = Record<string, unknown>;

/** CDP 1.3 is what every Chrome since 63 speaks. */
const VERSION = "1.3";
/** How many events are held for `cdp_events` before the oldest are dropped. */
const MAX_EVENTS = 1000;
/** How many events one `cdp_events` call returns when it is not told a limit. */
const DEFAULT_LIMIT = 200;

export type CdpEvent = { tabId: number; method: string; params?: Params };

type TargetInfo = {
  id: string;
  tabId?: number;
  type: string;
  title: string;
  url: string;
  attached: boolean;
};

type Debuggee = { tabId: number };

type Listener<Args extends unknown[]> = {
  addListener(listener: (...args: Args) => void): void;
};

/**
 * The slice of `chrome.debugger` this bridge uses.
 *
 * Written out rather than taken from a typings package because the API exists in one browser
 * only: the property is absent in Firefox, and asking the compiler to pretend otherwise is how a
 * build passes and the feature fails at run time.
 */
type DebuggerApi = {
  getTargets(): Promise<TargetInfo[]>;
  attach(target: Debuggee, version: string): Promise<void>;
  detach(target: Debuggee): Promise<void>;
  sendCommand(target: Debuggee, method: string, params?: Params): Promise<unknown>;
  onEvent: Listener<[Debuggee, string, Params | undefined]>;
};

/** Everything CDP emitted since the last `cdp_events`, oldest first. */
const events: CdpEvent[] = [];
/** The API the listener above was registered on; a new worker starts over. */
let subscribed: DebuggerApi | undefined;

function api(): DebuggerApi {
  const debuggerApi = (browser as unknown as { debugger?: DebuggerApi }).debugger;
  if (!debuggerApi) {
    throw new Error(
      "CDP needs Chrome's `debugger` API, and Firefox's extension API has no equivalent. " +
        "The cdp_* tools work in Chrome, Chromium, Brave and Edge; use tabs_list, page_text and " +
        "screenshot here.",
    );
  }
  if (subscribed !== debuggerApi) {
    subscribed = debuggerApi;
    // The port to Zyris keeps this worker alive, which is what lets the buffer span calls.
    debuggerApi.onEvent.addListener((source, method, params) => {
      if (typeof source.tabId !== "number") return;
      events.push({ tabId: source.tabId, method, params });
      if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
    });
  }
  return debuggerApi;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The tab a call is about: the one it names, or the active one, as the other tools do. */
async function tab(params: Params): Promise<number> {
  if (typeof params.tabId === "number") return params.tabId;
  const [active] = await browser.tabs.query({ active: true, lastFocusedWindow: true });
  if (typeof active?.id !== "number") throw new Error("no active tab");
  return active.id;
}

function command(params: Params): { method: string; params: Params } {
  if (typeof params.method !== "string" || params.method === "") {
    throw new Error('`method` must be a CDP method name, such as "Runtime.evaluate"');
  }
  const args = params.params;
  if (args === undefined) return { method: params.method, params: {} };
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    throw new Error("`params` must be an object");
  }
  return { method: params.method, params: args as Params };
}

async function attach(debuggerApi: DebuggerApi, tabId: number): Promise<void> {
  try {
    await debuggerApi.attach({ tabId }, VERSION);
  } catch (error) {
    // Attaching twice is not a failure: the state asked for is the state it is already in.
    if (!/already attached/i.test(message(error))) throw error;
  }
}

/**
 * One command, attaching first if the tab is not attached.
 *
 * A person who has DevTools open on the tab, or who detached by hand, leaves the tab unattached;
 * an agent has no way to know that and no reason to care, so the attach is done here.
 */
async function send(debuggerApi: DebuggerApi, tabId: number, method: string, params: Params) {
  try {
    return await debuggerApi.sendCommand({ tabId }, method, params);
  } catch (error) {
    if (!/not attached/i.test(message(error))) throw error;
    await attach(debuggerApi, tabId);
    return await debuggerApi.sendCommand({ tabId }, method, params);
  }
}

/** The tools, named for the CDP they speak; `lib/methods.ts` spreads them in beside the rest. */
export const cdpMethods: Record<string, (params: Params) => Promise<unknown>> = {
  async cdp_targets() {
    const targets = await api().getTargets();
    return {
      targets: targets.map(({ id, tabId, type, title, url, attached }) => ({
        id,
        tabId,
        type,
        title,
        url,
        attached,
      })),
    };
  },

  async cdp_attach(params) {
    const debuggerApi = api();
    const tabId = await tab(params);
    await attach(debuggerApi, tabId);
    return { tabId, attached: true };
  },

  async cdp_detach(params) {
    const debuggerApi = api();
    const tabId = await tab(params);
    try {
      await debuggerApi.detach({ tabId });
    } catch (error) {
      if (!/not attached/i.test(message(error))) throw error;
    }
    return { tabId, attached: false };
  },

  async cdp_send(params) {
    const debuggerApi = api();
    const tabId = await tab(params);
    const { method, params: args } = command(params);
    const result = (await send(debuggerApi, tabId, method, args)) ?? {};
    return { tabId, method, result };
  },

  async cdp_events(params) {
    // Asking for events is a CDP call too: on Firefox it is the same plain error.
    api();
    const filter = typeof params.tabId === "number" ? params.tabId : undefined;
    const limit =
      typeof params.limit === "number" && params.limit > 0 ? Math.floor(params.limit) : DEFAULT_LIMIT;
    const taken: CdpEvent[] = [];
    const drained = new Set<number>();
    events.forEach((event, index) => {
      if (filter !== undefined && event.tabId !== filter) return;
      if (taken.length >= limit) return;
      taken.push(event);
      drained.add(index);
    });
    if (params.clear !== false) {
      const kept = events.filter((_, index) => !drained.has(index));
      events.length = 0;
      events.push(...kept);
    }
    return { events: taken };
  },
};
