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
function startTabReporter(listTabs) {
  const windowID = globalThis.crypto.randomUUID();
  const targets = /* @__PURE__ */ new Map();
  let closed = false;
  function update() {
    const groups = /* @__PURE__ */ new Map();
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
        target.renewAt = Date.now() + 15e3;
        if (!sessionIDs.length) targets.delete(key);
      }).catch(() => {
        target.signature = void 0;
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
    await Promise.all([...targets.values()].map((target) => target.pending));
    await update();
  };
}

// opencode/gui.js
var gui_default = {
  setup(context) {
    return startTabReporter(() => context.tabs.list().flatMap(
      ({ session }) => session && !session.pending ? [{
        server: session.server.id,
        client: session.server.client,
        location: session.location,
        sessionID: session.id
      }] : []
    ));
  }
};
