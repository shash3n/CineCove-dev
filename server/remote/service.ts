import { createServer } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { createPairingHandler } from "./handler";

export function admissionOrigins(value: string | undefined): Set<string> {
  let entries: unknown;
  try {
    entries = JSON.parse(value || "");
  } catch {
    /* Report configuration without input. */
  }
  if (!Array.isArray(entries) || !entries.length || entries.length > 32)
    throw new Error(
      "Configure CINECOVE_ADMISSION_ORIGINS as a JSON array of 1–32 exact frontend origins.",
    );
  return new Set(
    entries.map((entry: unknown) => {
      if (typeof entry !== "string")
        throw new Error("Invalid admission origin.");
      let url: URL;
      try {
        url = new URL(entry);
      } catch {
        throw new Error("Invalid admission origin.");
      }
      const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
      if (
        url.origin !== entry ||
        (url.protocol !== "https:" && !(local && url.protocol === "http:"))
      )
        throw new Error(
          "Admission origins must be exact HTTPS origins (HTTP loopback is allowed for local testing).",
        );
      return entry;
    }),
  );
}

// One process owns all ephemeral room state. Do not put independent replicas
// behind a load balancer; restart deliberately invalidates every session.
export function createAdmissionServer(env: Record<string, string>) {
  if (env.CINECOVE_REMOTE_SHARING_ENABLED !== "true")
    throw new Error(
      "Admission is disabled. Set CINECOVE_REMOTE_SHARING_ENABLED=true explicitly.",
    );
  const origins = admissionOrigins(env.CINECOVE_ADMISSION_ORIGINS);
  const password = env.CINECOVE_ADMISSION_HOST_PASSWORD;
  if (!password || password.length < 16 || password.length > 256)
    throw new Error(
      "Configure CINECOVE_ADMISSION_HOST_PASSWORD with 16–256 characters.",
    );
  const hash = (value: string) => createHash("sha256").update(value).digest();
  const expected = hash(password);
  const api = createPairingHandler(env, {
    allowCrossSite: true,
    hostAllowed: (value) =>
      typeof value === "string" &&
      value.length <= 256 &&
      timingSafeEqual(expected, hash(value)),
  });
  const server = createServer(
    {
      maxHeaderSize: 8192,
      requestTimeout: 10000,
      headersTimeout: 10000,
      keepAliveTimeout: 5000,
    },
    (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Type", "application/json");
      res.setHeader("X-CineCove-Pairing", "1");
      res.setHeader("X-CineCove-Admission", "node-v1");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Vary", "Origin");
      const fail = (status: number, error: string) => {
        res.statusCode = status;
        res.end(JSON.stringify({ error }));
      };
      let url: URL;
      try {
        url = new URL(req.url || "/", "http://localhost");
      } catch {
        fail(400, "Invalid admission request.");
        return;
      }
      if (url.pathname === "/healthz" && req.method === "GET") {
        res.end(
          JSON.stringify({
            ok: true,
            service: "cinecove-admission",
            version: 1,
          }),
        );
        return;
      }
      if (!url.pathname.startsWith("/remote-spike/pair/")) {
        fail(404, "Unknown admission route.");
        return;
      }
      const origin = req.headers.origin;
      if (!origin || !origins.has(origin)) {
        fail(403, "Frontend origin is not allowed.");
        return;
      }
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader(
        "Access-Control-Expose-Headers",
        "X-CineCove-Pairing, X-CineCove-Admission",
      );
      if (req.method === "OPTIONS") {
        const method = req.headers["access-control-request-method"];
        const headers = String(
          req.headers["access-control-request-headers"] || "",
        )
          .toLowerCase()
          .split(",")
          .map((header) => header.trim())
          .filter(Boolean);
        if (
          !["GET", "POST"].includes(String(method)) ||
          headers.some(
            (header) =>
              !["content-type", "authorization", "x-cinecove-spike"].includes(
                header,
              ),
          )
        ) {
          fail(403, "Preflight request is not allowed.");
          return;
        }
        res.setHeader("Access-Control-Allow-Methods", "GET, POST");
        res.setHeader(
          "Access-Control-Allow-Headers",
          "Content-Type, Authorization, X-CineCove-Spike",
        );
        res.setHeader("Access-Control-Max-Age", "600");
        res.statusCode = 204;
        res.end();
        return;
      }
      req.url = req.url!.slice("/remote-spike/pair".length);
      void api.handle(req, res);
    },
  );
  server.maxConnections = 128;
  server.once("close", api.close);
  return server;
}
