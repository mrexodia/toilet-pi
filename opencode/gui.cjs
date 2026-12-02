var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// opencode/gui.js
var gui_exports = {};
__export(gui_exports, {
  default: () => gui_default
});
module.exports = __toCommonJS(gui_exports);

// opencode/tabs.js
var tabRpc = {
  id: "toilet-pi",
  methods: {
    openTabs: {
      input: {
        type: "object",
        properties: {
          windowID: { type: "string", minLength: 1 },
          sessionIDs: { type: "array", items: { type: "string", minLength: 1 } }
        },
        required: ["windowID", "sessionIDs"],
        additionalProperties: false
      },
      output: { type: "boolean" }
    }
  },
  events: {}
};
var WINDOW_LEASE_MS = 12e4;
var CLEANUP_TIMEOUT_MS = 5e3;
var MAX_BACKOFF_MS = 3e4;
function createWindowID() {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    bytes[6] = bytes[6] & 15 | 64;
    bytes[8] = bytes[8] & 63 | 128;
    const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  return `win-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve) => {
      timer = setTimeout(resolve, ms);
      timer.unref?.();
    })
  ]).finally(() => clearTimeout(timer));
}
function startTabReporter(listTabs) {
  const windowID = createWindowID();
  const targets = /* @__PURE__ */ new Map();
  let closed = false;
  function update() {
    let tabs = [];
    if (!closed) {
      try {
        tabs = listTabs() || [];
      } catch {
        return Promise.resolve();
      }
    }
    const groups = /* @__PURE__ */ new Map();
    for (const tab of tabs) {
      const { server, client, location, sessionID } = tab || {};
      if (!location?.directory || !sessionID || !client) continue;
      const key = JSON.stringify([server, location.directory, location.workspaceID ?? null]);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(sessionID);
      if (!targets.has(key)) targets.set(key, { failures: 0, nextRetryAt: 0, emptySince: null });
      Object.assign(targets.get(key), { client, location });
    }
    const now = Date.now();
    const sends = [];
    for (const [key, target] of [...targets]) {
      if (target.pending) {
        sends.push(target.pending);
        continue;
      }
      const sessionIDs = [...new Set(groups.get(key))].sort();
      if (!sessionIDs.length) {
        if (target.emptySince == null) target.emptySince = now;
        if (!closed && target.failures > 0 && now - target.emptySince >= WINDOW_LEASE_MS) {
          targets.delete(key);
          continue;
        }
      } else {
        target.emptySince = null;
      }
      if (!closed && target.nextRetryAt && now < target.nextRetryAt) continue;
      const signature = JSON.stringify(sessionIDs);
      if (signature === target.signature && now < target.renewAt) continue;
      target.pending = Promise.resolve().then(async () => {
        await target.client.rpc(tabRpc).openTabs({ windowID, sessionIDs }, { location: target.location });
        target.signature = signature;
        target.renewAt = Date.now() + 15e3;
        target.failures = 0;
        target.nextRetryAt = 0;
        if (!sessionIDs.length) targets.delete(key);
      }).catch(() => {
        target.signature = void 0;
        target.failures = (target.failures || 0) + 1;
        const backoff = Math.min(MAX_BACKOFF_MS, 1e3 * 2 ** Math.min(target.failures - 1, 5));
        target.nextRetryAt = Date.now() + backoff;
        if (!sessionIDs.length && target.emptySince != null && Date.now() - target.emptySince >= WINDOW_LEASE_MS) {
          targets.delete(key);
        }
      }).finally(() => {
        target.pending = null;
      });
      sends.push(target.pending);
    }
    return Promise.all(sends);
  }
  update();
  const timer = setInterval(update, 1e3);
  timer.unref?.();
  return async () => {
    closed = true;
    clearInterval(timer);
    for (const target of targets.values()) target.nextRetryAt = 0;
    await withTimeout(
      Promise.allSettled([...targets.values()].map((target) => target.pending)),
      CLEANUP_TIMEOUT_MS
    );
    await withTimeout(update(), CLEANUP_TIMEOUT_MS);
  };
}

// opencode/gui.js
var gui_default = {
  setup(context) {
    return startTabReporter(() => context.tabs.list().flatMap(
      ({ session }) => session && !session.pending && session.server?.client ? [{
        server: session?.server?.id,
        client: session.server.client,
        location: session.location,
        sessionID: session.id
      }] : []
    ));
  }
};
