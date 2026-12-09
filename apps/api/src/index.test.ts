import { createExecutionContext, createScheduledController, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeEach, describe, expect, test } from "vitest";
import worker from "./index";

const FUTURE = "2999-01-01T00:00:00.000Z";
const PAST = "2000-01-01T00:00:00.000Z";

async function insert(id: string, expiresAt: string, burned = 0) {
  await env.DB.prepare(
    "INSERT INTO secrets (id, ciphertext, max_views, view_count, expires_at, burned) VALUES (?, 'ct', 1, 0, ?, ?)"
  )
    .bind(id, expiresAt, burned)
    .run();
}

async function ids(): Promise<string[]> {
  const { results } = await env.DB.prepare("SELECT id FROM secrets ORDER BY id").all<{ id: string }>();
  return results.map((row) => row.id);
}

async function runSweep() {
  const ctx = createExecutionContext();
  // index.ts types the param as ScheduledEvent, but the runtime (and the pool
  // helper) provide a ScheduledController.
  await worker.scheduled(createScheduledController() as unknown as ScheduledEvent, env, ctx);
  await waitOnExecutionContext(ctx); // the handler wraps its DELETE in ctx.waitUntil
}

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM secrets").run();
});

describe("scheduled() cron sweep", () => {
  test("deletes expired rows, deletes burned rows, keeps live rows", async () => {
    await insert("expired-only-000000000", PAST, 0);
    await insert("burned-not-expired-0000", FUTURE, 1);
    await insert("burned-and-expired-0000", PAST, 1);
    await insert("live-and-unburned-00000", FUTURE, 0);

    await runSweep();

    expect(await ids()).toEqual(["live-and-unburned-00000"]);
  });

  test("is a no-op on an empty table", async () => {
    await expect(runSweep()).resolves.toBeUndefined();
    expect(await ids()).toEqual([]);
  });
});

describe("security headers", () => {
  const ORIGIN = "https://test.example"; // matches ALLOWED_ORIGIN in vitest.config.ts

  async function fetchWorker(path: string, init?: RequestInit) {
    const ctx = createExecutionContext();
    const response = await worker.fetch(new Request(`https://api.test${path}`, init), env, ctx);
    await waitOnExecutionContext(ctx);
    return response;
  }

  function expectHardened(response: Response) {
    expect(response.headers.get("Content-Security-Policy")).toBe(
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'"
    );
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(response.headers.get("X-Frame-Options")).toBe("DENY");
  }

  test("are set on a successful response", async () => {
    expectHardened(await fetchWorker("/health"));
  });

  test("are set on a 404", async () => {
    const response = await fetchWorker("/nope");
    expect(response.status).toBe(404);
    expectHardened(response);
  });

  test("are set on a route response, alongside CORS", async () => {
    // The two middlewares are independent: hardening must not cost the browser
    // its Access-Control-Allow-Origin, or every request would fail.
    const response = await fetchWorker("/api/secrets/does-not-exist-000", {
      headers: { Origin: ORIGIN },
    });
    expectHardened(response);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
  });

  // GHSA-h7mg-cq63-vhpq: hono's RegExpRouter could skip wildcard middleware for
  // paths containing an encoded line terminator, silently dropping both the
  // hardening headers and CORS. Whatever the route answers (404 here), the
  // "*" middleware must still have run.
  test.each(["/health%0A", "/%0d%0a", "/api/secrets/abc%0Adef", "/api/secrets%0A/abc"])(
    "are set, alongside CORS, on an encoded line-terminator path: %s",
    async (path) => {
      const response = await fetchWorker(path, { headers: { Origin: ORIGIN } });
      expectHardened(response);
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
    }
  );

  test("no HSTS — that is the zone's decision, not the app's", async () => {
    const response = await fetchWorker("/health");
    expect(response.headers.get("Strict-Transport-Security")).toBeNull();
  });
});
