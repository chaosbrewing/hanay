import type { IncomingHttpHeaders } from "http";

/**
 * The public hostname for a request, preferring x-forwarded-host (set by the Cloudflare Worker) over
 * the Host header. Clerk uses it to pick the right instance.
 *
 * x-forwarded-host can be undefined, a single string, a comma-separated string when an upstream
 * appended rather than replaced it, or a string[]. The leftmost value is the original client-facing
 * host, so take that in every form.
 *
 * The Replit-template Clerk Frontend API proxy that used to live next to this was removed: it attached
 * the Clerk secret key to unauthenticated requests, and the web app talks to clerk.hanay.today directly.
 */
export function getClerkProxyHost(req: { headers: IncomingHttpHeaders }): string | undefined {
  const forwarded = req.headers["x-forwarded-host"];
  const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  const firstHop = raw?.split(",")[0]?.trim();
  return firstHop || req.headers.host?.trim() || undefined;
}
