import { startTabReporter } from "./tabs.js";

export default {
  setup(context) {
    return startTabReporter(() => context.tabs.list().flatMap(({ session }) =>
      session && !session.pending && session.server?.client ? [{
        server: session?.server?.id,
        client: session.server.client,
        location: session.location,
        sessionID: session.id,
      }] : []
    ));
  },
};
