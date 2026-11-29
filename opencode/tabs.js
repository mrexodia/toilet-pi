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

export function startTabReporter(listTabs) {
  const windowID = globalThis.crypto.randomUUID();
  const targets = new Map();
  let closed = false;

  function update() {
    const groups = new Map();
    for (const tab of closed ? [] : listTabs()) {
      const { server, client, location, sessionID } = tab;
      if (!location?.directory || !sessionID) continue;
      const key = JSON.stringify([server, location.directory, location.workspaceID ?? null]);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(sessionID);
      if (!targets.has(key)) targets.set(key, {});
      Object.assign(targets.get(key), { client, location });
    }
    const sends = [];
    for (const [key, target] of targets) {
      if (target.pending) {
        sends.push(target.pending);
        continue;
      }
      const sessionIDs = [...new Set(groups.get(key))].sort();
      const signature = JSON.stringify(sessionIDs);
      if (signature === target.signature && Date.now() < target.renewAt) continue;
      target.pending = Promise.resolve().then(async () => {
        await target.client.rpc(tabRpc).openTabs({ windowID, sessionIDs }, { location: target.location });
        target.signature = signature;
        target.renewAt = Date.now() + 15_000;
        if (!sessionIDs.length) targets.delete(key);
      }).catch(() => {
        // Retry the full snapshot after a service reload or connection loss.
        target.signature = undefined;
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
    await Promise.all([...targets.values()].map(target => target.pending));
    await update();
  };
}
