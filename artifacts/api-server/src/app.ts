import express, { type Express } from "express";
import cors from "cors";
import helmet from "helmet";
import pinoHttp from "pino-http";
import rateLimit from "express-rate-limit";
import router from "./routes";
import { logger } from "./lib/logger";
import { mainnetSafetyGate } from "./lib/network";

const app: Express = express();

// BigInt values from drizzle bigint columns are native JS BigInt — JSON.stringify
// doesn't know how to handle them. This replacer converts them to strings globally
// so every res.json() call serializes cleanly.
app.set("json replacer", (_key: string, value: unknown) =>
  typeof value === "bigint" ? value.toString() : value
);

// Replit's shared proxy injects X-Forwarded-For. Trust the first hop so that
// express-rate-limit can use the real client IP rather than the proxy's address.
app.set("trust proxy", 1);

// Security headers — sets X-Content-Type-Options, X-Frame-Options,
// Strict-Transport-Security, X-Download-Options, etc. and removes X-Powered-By.
app.use(helmet());

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: req.url?.split("?")[0],
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);

// CORS — restrict to the deployment's own domains (REPLIT_DOMAINS env var).
// REPLIT_DOMAINS is comma-separated (e.g. "arc-relay-bridge.replit.app,<id>.repl.co").
// In development (REPLIT_DOMAINS not set) allow localhost on any port.
// No origin = same-origin request (curl, server-to-server) — always allow.
function buildCorsOrigin(): cors.CorsOptions["origin"] {
  const raw = process.env["REPLIT_DOMAINS"] ?? "";
  const domains = raw.split(",").map(d => d.trim()).filter(Boolean);

  if (domains.length === 0) {
    return (origin, cb) => {
      if (!origin || /^https?:\/\/localhost(:\d+)?$/.test(origin)) cb(null, true);
      else cb(null, false);
    };
  }

  const allowed = new Set(domains.map(d => `https://${d}`));
  return (origin, cb) => {
    if (!origin) return cb(null, true);
    if (allowed.has(origin)) return cb(null, true);
    cb(null, false);
  };
}

app.use(cors({ origin: buildCorsOrigin(), optionsSuccessStatus: 200, credentials: false }));
// Fail closed before request bodies are parsed. This ensures a malformed payload
// cannot bypass mainnet readiness checks and no blocked handler can initialize a
// wallet or read a transaction-service secret.
app.use("/api", mainnetSafetyGate);
// 50 kb cap — generous for all legitimate API calls; blocks megabyte payloads
// that would otherwise be forwarded raw to the Pimlico bundler proxy.
app.use(express.json({ limit: "50kb" }));
app.use(express.urlencoded({ extended: true, limit: "50kb" }));

// Attestation polling: 2 req/5s = ~24/min per active bridge.
// Allow 200/min per IP to support a few concurrent bridges.
const attestLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 200,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many requests — please wait a moment and try again." },
});

// Chain info polling: fairly liberal, this is a read-only endpoint.
const chainsLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many requests." },
});

app.use("/api/attest",              attestLimiter);
app.use("/api/chains",              chainsLimiter);
app.use("/api", router);

export default app;
