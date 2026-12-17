import type { Plugin } from "vite";
import { createPairingHandler } from "../server/remote/handler";
export { PairingStore, PairingError } from "../server/remote/store";

export function spikeSignaling(
  enabled: boolean,
  env: Record<string, string> = {},
): Plugin {
  return {
    name: "local-spike-signaling",
    configureServer(server) {
      if (!enabled) return;
      const api = createPairingHandler(env);
      server.httpServer?.once("close", api.close);
      server.middlewares.use("/remote-spike/pair", (req, res) => {
        void api.handle(req, res);
      });
    },
  };
}
