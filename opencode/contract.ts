import { tabRpc } from "./tabs.js";

const status = {
  type: "object",
  properties: {
    configured: { type: "boolean" },
    serverUrl: {
      anyOf: [
        { type: "string" },
        { type: "null" },
      ],
    },
    sessions: { type: "integer", minimum: 0 },
    connected: { type: "integer", minimum: 0 },
  },
  required: ["configured", "serverUrl", "sessions", "connected"],
  additionalProperties: false,
} as const;

// Rpc.define() only validates reserved error names and returns this object.
// There are no custom errors here, so exporting the portable contract directly
// avoids a runtime SDK dependency.
export const ToiletPiRpc = {
  id: "toilet-pi",
  methods: {
    ...tabRpc.methods,
    status: {
      input: { type: "object", additionalProperties: false },
      output: status,
    },
    configure: {
      input: {
        type: "object",
        properties: { connectUrl: { type: "string", minLength: 1 } },
        required: ["connectUrl"],
        additionalProperties: false,
      },
      output: status,
    },
  },
  events: {},
} as const;
