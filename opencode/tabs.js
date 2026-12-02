export const tabRpc = {
  id: "toilet-pi",
  methods: {
    openTabs: {
      input: {
        type: "object",
        properties: {
          windowID: { type: "string", minLength: 1 },
          sessionIDs: { type: "array", items: { type: "string", minLength: 1 } },
        },
        required: ["windowID", "sessionIDs"],
        additionalProperties: false,
      },
      output: { type: "boolean" },
    },
  },
  events: {},
};

const WINDOW_LEASE_MS = 120_000;
const CLEANUP_TIMEOUT_MS = 5_000;
const MAX_BACKOFF_MS = 30_000;

function createWindowID() {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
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
    }),
  ]).finally(() => clearTimeout(timer));
}

export function startTabReporter(listTabs) {
  const windowID = createWindowID();
  const targets = new Map();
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
    const groups = new Map();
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
        target.renewAt = Date.now() + 15_000;
        target.failures = 0;
        target.nextRetryAt = 0;
        if (!sessionIDs.length) targets.delete(key);
      }).catch(() => {
        // Retry the full snapshot after a service reload or connection loss with backoff.
        target.signature = undefined;
        target.failures = (target.failures || 0) + 1;
        const backoff = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.min(target.failures - 1, 5));
        target.nextRetryAt = Date.now() + backoff;
        if (!sessionIDs.length && target.emptySince != null && Date.now() - target.emptySince >= WINDOW_LEASE_MS) {
          targets.delete(key);
        }
      }).finally(() => { target.pending = null; });
      sends.push(target.pending);
    }
    return Promise.all(sends);
  }

  update();
  const timer = setInterval(update, 1000);
  timer.unref?.();
  return async () => {
    closed = true;
    clearInterval(timer);
    for (const target of targets.values()) target.nextRetryAt = 0;
    await withTimeout(
      Promise.allSettled([...targets.values()].map((target) => target.pending)),
      CLEANUP_TIMEOUT_MS,
    );
    await withTimeout(update(), CLEANUP_TIMEOUT_MS);
  };
}
