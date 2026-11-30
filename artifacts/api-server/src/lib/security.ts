import { createHash, timingSafeEqual } from "node:crypto";
import type { ErrorRequestHandler, Request, RequestHandler } from "express";

/**
 * Baseline response headers for a JSON API. The API never serves HTML, so the policy is strict.
 */
export function securityHeaders(): RequestHandler {
  return (_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    res.setHeader("Cross-Origin-Resource-Policy", "same-site");
    res.setHeader("Cache-Control", "no-store");
    next();
  };
}

const IP_PATTERN = /^[0-9a-fA-F:.]{3,45}$/;

const EDGE_SECRET_HEADER = "x-hanay-edge-secret";

const digest = (value: string) => createHash("sha256").update(value).digest();

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * The caller to rate limit. The Cloudflare Worker in front of the API passes the visitor's address in
 * x-hanay-client-ip (every request would otherwise look like it comes from Cloudflare), together with
 * a shared secret in x-hanay-edge-secret. The address is only believed when that secret matches
 * HANAY_EDGE_SECRET, because the API is also reachable directly and anyone could send the header.
 * Without a configured or matching secret, the connection's own address is used. Anything that is not
 * a plain address is ignored.
 */
export function clientKey(
  req: Pick<Request, "headers" | "ip">,
  edgeSecret: string | undefined = process.env.HANAY_EDGE_SECRET,
): string {
  const claimed = headerValue(req.headers["x-hanay-client-ip"])?.trim();
  const presented = headerValue(req.headers[EDGE_SECRET_HEADER]);
  if (
    edgeSecret &&
    presented &&
    claimed &&
    IP_PATTERN.test(claimed) &&
    timingSafeEqual(digest(presented), digest(edgeSecret))
  ) {
    return claimed;
  }
  return req.ip || "unknown";
}

/**
 * Cheap pre-check, not authentication: does the request carry a Clerk credential at all (a Bearer
 * token or a session cookie)? It lets the API refuse to buffer a large body from a caller that has
 * no credential. The real verification still happens in clerkMiddleware and the route.
 */
export function hasCredential(req: Pick<Request, "headers">): boolean {
  const auth = headerValue(req.headers.authorization);
  if (auth && /^Bearer\s+\S+/i.test(auth)) return true;
  const cookie = headerValue(req.headers.cookie);
  return Boolean(cookie && /(?:^|;\s*)__session(?:_[A-Za-z0-9]+)?=[^;\s]/.test(cookie));
}

/** Applies `parser` only to requests that carry a credential; others fall through to the default parser. */
export function parseLargeBodyIfCredentialed(parser: RequestHandler): RequestHandler {
  return (req, res, next) => (hasCredential(req) ? parser(req, res, next) : next());
}

type ErrorWithStatus ={ status?: unknown; type?: unknown };

/**
 * Last-resort error handler. It answers with a fixed JSON body and logs only the error's class and the
 * request id: database errors carry the failed SQL and its parameters, which for planner saves are the
 * encrypted payload and the account id, and those must not reach the logs.
 */
export const apiErrorHandler: ErrorRequestHandler = (err, req, res, next) => {
  if (res.headersSent) return next(err);
  const info = (err ?? {}) as ErrorWithStatus;

  if (info.type === "entity.too.large") {
    res.status(413).json({
      error: "payload_too_large",
      message: "This is too large to save to the cloud. Export an encrypted backup to keep your data safe.",
    });
    return;
  }

  const status = typeof info.status === "number" && info.status >= 400 && info.status < 500 ? info.status : 500;
  req.log?.error({ errorName: err instanceof Error ? err.name : typeof err, status }, "request failed");
  res.status(status).json({
    error: status === 500 ? "internal_error" : "bad_request",
    message: status === 500 ? "Something went wrong. Please try again." : "The request could not be processed.",
  });
};

export type RateLimitOptions = {
  /** Window length in milliseconds. */
  windowMs: number;
  /** Requests allowed per key per window. */
  max: number;
  /** Counters are separate per name, so one route's traffic does not use another's allowance. */
  name: string;
  /** Skip counting for matching requests (for example health checks). */
  skip?: (req: Request) => boolean;
  now?: () => number;
};

const MAX_TRACKED_KEYS = 10_000;

/**
 * Fixed-window limiter held in memory. On serverless hosting each instance counts separately, so this
 * is a second line of defence behind the edge limit in the Cloudflare Worker, not the only one.
 */
export function createRateLimiter(options: RateLimitOptions): RequestHandler {
  const now = options.now ?? Date.now;
  const hits = new Map<string, { count: number; resetAt: number }>();

  const sweep = (at: number) => {
    for (const [key, entry] of hits) if (entry.resetAt <= at) hits.delete(key);
  };

  return (req, res, next) => {
    if (options.skip?.(req)) return next();
    const at = now();
    if (hits.size >= MAX_TRACKED_KEYS) sweep(at);

    const key = `${options.name}:${clientKey(req)}`;
    let entry = hits.get(key);
    if (!entry || entry.resetAt <= at) {
      entry = { count: 0, resetAt: at + options.windowMs };
      hits.set(key, entry);
    }
    entry.count += 1;

    const remaining = Math.max(0, options.max - entry.count);
    res.setHeader("RateLimit-Limit", String(options.max));
    res.setHeader("RateLimit-Remaining", String(remaining));
    res.setHeader("RateLimit-Reset", String(Math.ceil((entry.resetAt - at) / 1000)));

    if (entry.count > options.max) {
      res.setHeader("Retry-After", String(Math.ceil((entry.resetAt - at) / 1000)));
      res.status(429).json({ error: "rate_limited", message: "Too many requests. Please wait and try again." });
      return;
    }
    next();
  };
}
