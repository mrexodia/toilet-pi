import { ToiletPiRpc } from "./contract.ts";
import { startTabReporter } from "./tabs.js";
import { redactUrlTokens } from "../toilet-pi-config.js";

interface ToiletPiStatus {
  configured: boolean;
  serverUrl: string | null;
  sessions: number;
  connected: number;
}

// The TUI loader accepts this structural definition directly.
export default {
  id: "toilet-pi.tui",
  setup(context: any) {
    const callOptions = () => context.location ? { location: context.location } : undefined;
    const client = () => context.client.rpc(ToiletPiRpc);

    const showStatus = async () => {
      const status = await client().status({}, callOptions()) as ToiletPiStatus;
      context.ui.toast.show({
        title: "Toilet-Pi",
        message: status.configured
          ? `${status.connected}/${status.sessions} sessions connected to ${status.serverUrl}`
          : "Not configured. Run /toilet-pi setup.",
        variant: status.configured ? "success" : "warning",
      });
    };

    const configure = async (value?: string) => {
      const connectUrl = value?.trim() || await context.ui.dialog.prompt({
        title: "Configure Toilet-Pi",
        placeholder: "wss://host/ws?token=...",
      });
      if (!connectUrl?.trim()) return;
      const status = await client().configure(
        { connectUrl: connectUrl.trim() },
        callOptions(),
      ) as ToiletPiStatus;
      context.ui.toast.show({
        title: "Toilet-Pi",
        message: `Connected configuration saved for ${status.serverUrl}`,
        variant: "success",
      });
    };

    context.keymap.layer(() => ({
      mode: "global",
      commands: [{
        id: "toilet-pi.status",
        title: "Toilet-Pi status or setup",
        group: "Toilet-Pi",
        palette: true,
        slash: { name: "toilet-pi", arguments: true },
        run: async (input) => {
          try {
            const value = input?.trim() || "";
            if (!value || value === "status") {
              await showStatus();
              return;
            }
            if (value === "setup") {
              await configure();
              return;
            }
            if (value.startsWith("setup ")) {
              await configure(value.slice("setup ".length));
              return;
            }
            context.ui.toast.show({
              title: "Toilet-Pi",
              message: "Usage: /toilet-pi status | /toilet-pi setup [connect-url]",
              variant: "warning",
            });
          } catch (error) {
            context.ui.toast.show({
              title: "Toilet-Pi",
              message: redactUrlTokens(error instanceof Error ? error.message : "Toilet-Pi command failed"),
              variant: "error",
            });
          }
        },
      }],
    }));
    return startTabReporter(() => {
      const route = context.ui.router.current();
      const current = route.type === "session" ? route.sessionID : null;
      const tabs = context.ui.tabs;
      const ids = tabs.enabled()
        ? tabs.list().map(tab => tab.active && current ? current : tab.sessionID)
        : [current];
      return ids.filter(Boolean).map(sessionID => ({
        server: "tui",
        client: context.client,
        location: context.data?.session?.get?.(sessionID)?.location ?? context.location ?? context.data?.location?.default?.(),
        sessionID,
      }));
    });
  },
};
