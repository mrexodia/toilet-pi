import { createOpenCodeToiletPiAdapter } from "./adapter.js";
import { ToiletPiRpc } from "../contract.ts";

// OpenCode loads this source entrypoint directly from the package.
export default {
  id: "toilet-pi",
  async setup(context: any) {
    const adapter = createOpenCodeToiletPiAdapter(context);
    await adapter.start();

    await context.rpc.register(ToiletPiRpc, {
      openTabs: async ({ windowID, sessionIDs }) => {
        await adapter.setOpenTabs(windowID, sessionIDs);
        return true;
      },
      status: async () => {
        const status = adapter.status();
        return {
          configured: status.configured,
          serverUrl: status.serverUrl,
          sessions: status.sessions.length,
          connected: status.sessions.filter((session) => session.connected).length,
        };
      },
      configure: async (input) => {
        const { connectUrl } = input as { connectUrl: string };
        await adapter.configure(connectUrl);
        const status = adapter.status();
        return {
          configured: status.configured,
          serverUrl: status.serverUrl,
          sessions: status.sessions.length,
          connected: status.sessions.filter((session) => session.connected).length,
        };
      },
    });

    return () => adapter.stop();
  },
};
