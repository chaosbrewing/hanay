import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import express from "express";
import {
  apiErrorHandler,
  clientKey,
  createRateLimiter,
  hasCredential,
  parseLargeBodyIfCredentialed,
  securityHeaders,
} from "./security.ts";

async function withApp(configure, run) {
  const app = express();
  app.set("trust proxy", false);
  configure(app);
  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await run(base);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("security headers are set on every response", async () => {
  await withApp(
    (app) => {
      app.use(securityHeaders());
      app.get("/api/x", (_req, res) => res.json({ ok: true }));
    },
    async (base) => {
      const res = await fetch(`${base}/api/x`);
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      assert.equal(res.headers.get("x-frame-options"), "DENY");
      assert.equal(res.headers.get("referrer-policy"), "no-referrer");
      assert.match(res.headers.get("strict-transport-security"), /max-age=31536000/);
      assert.match(res.headers.get("content-security-policy"), /default-src 'none'/);
      assert.equal(res.headers.get("cache-control"), "no-store");
    },
  );
});

test("the limiter allows up to max requests, then answers 429 with Retry-After", async () => {
  await withApp(
    (app) => {
      app.use(createRateLimiter({ name: "t", windowMs: 60_000, max: 3 }));
      app.get("/api/x", (_req, res) => res.json({ ok: true }));
    },
    async (base) => {
      const statuses = [];
      for (let i = 0; i < 5; i += 1) statuses.push((await fetch(`${base}/api/x`)).status);
      assert.deepEqual(statuses, [200, 200, 200, 429, 429]);
      const blocked = await fetch(`${base}/api/x`);
      assert.equal(blocked.status, 429);
      assert.ok(Number(blocked.headers.get("retry-after")) >= 1);
      assert.equal(blocked.headers.get("ratelimit-remaining"), "0");
      assert.equal((await blocked.json()).error, "rate_limited");
    },
  );
});

test("callers are counted separately by the address the Worker passes, when it proves itself", async () => {
  process.env.HANAY_EDGE_SECRET = "test-edge-secret";
  try {
    await withApp(
      (app) => {
        app.use(createRateLimiter({ name: "t", windowMs: 60_000, max: 1 }));
        app.get("/api/x", (_req, res) => res.json({ ok: true }));
      },
      async (base) => {
        const call = (ip) =>
          fetch(`${base}/api/x`, {
            headers: { "x-hanay-client-ip": ip, "x-hanay-edge-secret": "test-edge-secret" },
          }).then((r) => r.status);
        assert.equal(await call("203.0.113.1"), 200);
        assert.equal(await call("203.0.113.1"), 429);
        assert.equal(await call("203.0.113.2"), 200);
      },
    );
  } finally {
    delete process.env.HANAY_EDGE_SECRET;
  }
});

test("a direct caller cannot pick its own bucket by sending x-hanay-client-ip", async () => {
  process.env.HANAY_EDGE_SECRET = "test-edge-secret";
  try {
    await withApp(
      (app) => {
        app.use(createRateLimiter({ name: "t", windowMs: 60_000, max: 2 }));
        app.get("/api/x", (_req, res) => res.json({ ok: true }));
      },
      async (base) => {
        // Rotating the claimed address, with no secret or a wrong one, still hits one bucket.
        const statuses = [];
        statuses.push((await fetch(`${base}/api/x`, { headers: { "x-hanay-client-ip": "203.0.113.1" } })).status);
        statuses.push(
          (await fetch(`${base}/api/x`, { headers: { "x-hanay-client-ip": "203.0.113.2", "x-hanay-edge-secret": "wrong" } })).status,
        );
        statuses.push((await fetch(`${base}/api/x`, { headers: { "x-hanay-client-ip": "203.0.113.3" } })).status);
        assert.deepEqual(statuses, [200, 200, 429]);
      },
    );
  } finally {
    delete process.env.HANAY_EDGE_SECRET;
  }
});

test("the allowance resets when the window passes", async () => {
  let clock = 1_000;
  await withApp(
    (app) => {
      app.use(createRateLimiter({ name: "t", windowMs: 10_000, max: 1, now: () => clock }));
      app.get("/api/x", (_req, res) => res.json({ ok: true }));
    },
    async (base) => {
      assert.equal((await fetch(`${base}/api/x`)).status, 200);
      assert.equal((await fetch(`${base}/api/x`)).status, 429);
      clock += 10_001;
      assert.equal((await fetch(`${base}/api/x`)).status, 200);
    },
  );
});

test("skip lets matching requests through without counting", async () => {
  await withApp(
    (app) => {
      app.use(createRateLimiter({ name: "t", windowMs: 60_000, max: 1, skip: (req) => req.path === "/api/healthz" }));
      app.get("/api/healthz", (_req, res) => res.json({ ok: true }));
      app.get("/api/x", (_req, res) => res.json({ ok: true }));
    },
    async (base) => {
      for (let i = 0; i < 4; i += 1) assert.equal((await fetch(`${base}/api/healthz`)).status, 200);
      assert.equal((await fetch(`${base}/api/x`)).status, 200);
      assert.equal((await fetch(`${base}/api/x`)).status, 429);
    },
  );
});

test("clientKey ignores values that are not a plain address, and ignores the header without the secret", () => {
  const s = "edge-secret";
  const withSecret = (ip) => ({ headers: { "x-hanay-client-ip": ip, "x-hanay-edge-secret": s }, ip: "10.0.0.1" });
  assert.equal(clientKey(withSecret("198.51.100.7"), s), "198.51.100.7");
  assert.equal(clientKey(withSecret("2001:db8::1"), s), "2001:db8::1");
  assert.equal(clientKey(withSecret("<script>alert(1)</script>"), s), "10.0.0.1");
  assert.equal(clientKey({ headers: {}, ip: undefined }, s), "unknown");
  // No secret sent, wrong secret, or no secret configured: the header is not believed.
  assert.equal(clientKey({ headers: { "x-hanay-client-ip": "198.51.100.7" }, ip: "10.0.0.1" }, s), "10.0.0.1");
  assert.equal(clientKey(withSecret("198.51.100.7"), "different"), "10.0.0.1");
  assert.equal(clientKey(withSecret("198.51.100.7"), undefined), "10.0.0.1");
  assert.equal(clientKey(withSecret("198.51.100.7"), ""), "10.0.0.1");
});

test("hasCredential accepts a Bearer token or a Clerk session cookie, nothing else", () => {
  assert.equal(hasCredential({ headers: { authorization: "Bearer abc.def" } }), true);
  assert.equal(hasCredential({ headers: { cookie: "a=1; __session=tok" } }), true);
  assert.equal(hasCredential({ headers: { cookie: "__session_AbC123=tok" } }), true);
  assert.equal(hasCredential({ headers: {} }), false);
  assert.equal(hasCredential({ headers: { authorization: "Bearer " } }), false);
  assert.equal(hasCredential({ headers: { authorization: "Basic abc" } }), false);
  assert.equal(hasCredential({ headers: { cookie: "x__session=tok; other=1" } }), false);
  assert.equal(hasCredential({ headers: { cookie: "__session=" } }), false);
});

test("the large-body parser only runs for credentialed requests; anonymous ones hit the small limit", async () => {
  await withApp(
    (app) => {
      app.use("/save", parseLargeBodyIfCredentialed(express.json({ limit: "10kb" })));
      app.use(express.json({ limit: "1kb" }));
      app.post("/save", (_req, res) => res.json({ ok: true }));
      app.use(apiErrorHandler);
    },
    async (base) => {
      const body = JSON.stringify({ payload: "x".repeat(5000) });
      const post = (headers) =>
        fetch(`${base}/save`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
      assert.equal((await post({})).status, 413);
      assert.equal((await post({ authorization: "Bearer t" })).status, 200);
      assert.equal((await post({ cookie: "__session=t" })).status, 200);
    },
  );
});

test("a body over the limit gets a clear 413, and other errors leak nothing", async () => {
  await withApp(
    (app) => {
      app.use("/big", express.json({ limit: "1kb" }));
      app.post("/big", (_req, res) => res.json({ ok: true }));
      app.get("/boom", () => {
        throw new Error("insert into planner_state values ('user_secret', 'ciphertext-blob')");
      });
      app.use(apiErrorHandler);
    },
    async (base) => {
      const tooBig = await fetch(`${base}/big`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ payload: "x".repeat(5000) }),
      });
      assert.equal(tooBig.status, 413);
      assert.equal((await tooBig.json()).error, "payload_too_large");

      const small = await fetch(`${base}/big`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ payload: "ok" }),
      });
      assert.equal(small.status, 200);

      const boom = await fetch(`${base}/boom`);
      assert.equal(boom.status, 500);
      const text = await boom.text();
      assert.equal(JSON.parse(text).error, "internal_error");
      assert.ok(!text.includes("user_secret") && !text.includes("ciphertext-blob"));
    },
  );
});
