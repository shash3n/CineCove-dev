import { createAdmissionServer } from "./service";

try {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
  const port = Number(env.CINECOVE_ADMISSION_PORT || 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("Invalid admission port.");
  const server = createAdmissionServer(env);
  server.on("error", () => {
    console.error(
      "Admission server failed to listen; check bind address and port.",
    );
    process.exitCode = 1;
    server.close();
  });
  server.listen(port, env.CINECOVE_ADMISSION_HOST || "127.0.0.1", () =>
    console.log("CineCove admission service ready (node-v1)."),
  );
  const shutdown = () => {
    server.close();
    setTimeout(() => {
      server.closeAllConnections();
      process.exit(0);
    }, 5000).unref();
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
} catch (error) {
  console.error(
    error instanceof Error ? error.message : "Admission startup failed.",
  );
  process.exitCode = 1;
}
