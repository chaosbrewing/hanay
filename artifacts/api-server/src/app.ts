import express, { type Express } from "express";
import cors from "cors";
import pinoHttp from "pino-http";
import { clerkMiddleware } from "@clerk/express";
import { publishableKeyFromHost } from "@clerk/shared/keys";
import router from "./routes";
import { logger } from "./lib/logger";
import { buildCorsOptions } from "./lib/corsPolicy";
import {
  apiErrorHandler,
  createRateLimiter,
  parseLargeBodyIfCredentialed,
  securityHeaders,
} from "./lib/security";
import { getClerkProxyHost } from "./lib/clerkHost";

const app: Express = express();

// On Vercel the platform sets x-forwarded-for itself, so the last hop is the real caller. Elsewhere
// (local runs) do not trust it, since any client could forge it.
if (process.env.VERCEL) app.set("trust proxy", 1);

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
app.use(securityHeaders());
app.use(cors(buildCorsOptions(process.env.CORS_ALLOWED_ORIGINS)));

// Limits are per caller and per instance; the Cloudflare Worker in front applies an edge limit too.
const isWrite = (req: { method: string }) => !["GET", "HEAD", "OPTIONS"].includes(req.method);
app.use(
  "/api",
  createRateLimiter({ name: "api", windowMs: 60_000, max: 300, skip: (req) => req.path === "/healthz" }),
);
app.use(
  "/api/planner/state",
  createRateLimiter({ name: "planner-save", windowMs: 60_000, max: 60, skip: (req) => !isWrite(req) }),
);
app.use(
  "/api/planner/calendar/google/authorize",
  createRateLimiter({ name: "oauth-start", windowMs: 60_000, max: 10 }),
);
app.use(
  "/api/planner/calendar/events",
  createRateLimiter({ name: "calendar-write", windowMs: 60_000, max: 60, skip: (req) => !isWrite(req) }),
);

// The planner is saved as one encrypted blob that grows with use (base64 adds about a third), so the
// default 100 KB body limit would start rejecting saves for long-time users. Vercel's own request cap
// (about 4.5 MB) is the hard ceiling, so stay just under it. Every other route keeps the small default.
// This parser must come first: a body that is already parsed is not parsed again. It only runs for
// requests that carry a credential, so an anonymous caller cannot make the API buffer 4 MB; those fall
// through to the 100 KB default parser and get a 413 or, for small bodies, the route's 401.
export const PLANNER_BODY_LIMIT = "4mb";
app.use(
  "/api/planner/state",
  parseLargeBodyIfCredentialed(express.json({ limit: PLANNER_BODY_LIMIT })),
);
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.use(
  clerkMiddleware((req) => ({
    publishableKey: publishableKeyFromHost(
      getClerkProxyHost(req) ?? "",
      process.env.CLERK_PUBLISHABLE_KEY,
    ),
  })),
);

app.use("/api", router);

app.use(apiErrorHandler);

export default app;
