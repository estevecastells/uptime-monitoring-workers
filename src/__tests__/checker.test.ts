import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { applyMigrations, resetDB, insertMonitor } from './setup';
import { insertCheck, getOpenIncident, getLastNChecks } from '../db/queries';
import { runChecks, recheckDown } from '../cron/checker';

const testEnv = env as unknown as import('../types').Env;

// Mock fetch to avoid real HTTP requests
const originalFetch = globalThis.fetch;

beforeAll(async () => {
  await applyMigrations();
});

beforeEach(async () => {
  await resetDB();
  // Reset fetch mock
  globalThis.fetch = originalFetch;
});

describe('runChecks', () => {
  it('checks all active monitors and stores results', async () => {
    const id = await insertMonitor(env.DB, 'https://mock-ok.test', 'Mock OK');

    // Mock fetch to return 200
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response('OK', { status: 200 })
    );

    await runChecks(testEnv);

    const checks = await getLastNChecks(testEnv, id, 1);
    expect(checks).toHaveLength(1);
    expect(checks[0].is_up).toBe(1);
    expect(checks[0].status_code).toBe(200);
  });

  it('records failure when fetch throws after all retries', async () => {
    const id = await insertMonitor(env.DB, 'https://mock-fail.test', 'Mock Fail');

    globalThis.fetch = vi.fn().mockRejectedValue(new Error('Connection refused'));

    await runChecks(testEnv);

    // Should have retried 3 times total (1 initial + 2 retries)
    expect(globalThis.fetch).toHaveBeenCalledTimes(3);

    const checks = await getLastNChecks(testEnv, id, 1);
    expect(checks).toHaveLength(1);
    expect(checks[0].is_up).toBe(0);
    expect(checks[0].error).toBe('Connection refused');
  });

  it('marks non-2xx/3xx as down after retries', async () => {
    const id = await insertMonitor(env.DB, 'https://mock-500.test', 'Mock 500');

    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response('Error', { status: 500 })
    );

    await runChecks(testEnv);

    // Should have retried 3 times total
    expect(globalThis.fetch).toHaveBeenCalledTimes(3);

    const checks = await getLastNChecks(testEnv, id, 1);
    expect(checks[0].is_up).toBe(0);
    expect(checks[0].error).toBe('HTTP 500');
  });

  it('recovers on retry without recording a failure', async () => {
    const id = await insertMonitor(env.DB, 'https://mock-flaky.test', 'Flaky');

    // First call fails, second succeeds
    globalThis.fetch = vi.fn()
      .mockRejectedValueOnce(new Error('Connection reset'))
      .mockResolvedValue(new Response('OK', { status: 200 }));

    await runChecks(testEnv);

    // Should have called fetch twice (initial fail + first retry succeeds)
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);

    const checks = await getLastNChecks(testEnv, id, 1);
    expect(checks).toHaveLength(1);
    expect(checks[0].is_up).toBe(1);
    expect(checks[0].status_code).toBe(200);
  });

  it('skips inactive monitors', async () => {
    const id = await insertMonitor(env.DB, 'https://paused.test', 'Paused');
    await env.DB.prepare('UPDATE monitors SET is_active = 0 WHERE id = ?').bind(id).run();

    globalThis.fetch = vi.fn().mockResolvedValue(new Response('OK', { status: 200 }));

    await runChecks(testEnv);

    const checks = await getLastNChecks(testEnv, id, 1);
    expect(checks).toHaveLength(0);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});

describe('recheckDown', () => {
  it('only rechecks monitors whose last check was down', async () => {
    const upId = await insertMonitor(env.DB, 'https://up.test', 'Up');
    const downId = await insertMonitor(env.DB, 'https://down.test', 'Down');

    await insertCheck(testEnv, upId, 200, 100, true, null);
    await insertCheck(testEnv, downId, 0, null, false, 'timeout');

    globalThis.fetch = vi.fn().mockResolvedValue(new Response('OK', { status: 200 }));

    await recheckDown(testEnv);

    // Only the down monitor should have been rechecked (returns 200, so no retries)
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    const fetchCall = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(fetchCall[0]).toBe('https://down.test');
  });
});

describe('Incident logic', () => {
  it('creates incident after 2 consecutive failures', async () => {
    const id = await insertMonitor(env.DB, 'https://flaky.test', 'Flaky');

    // Mock that always fails (all retries exhausted)
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response('', { status: 500 })
    );

    // First failure (after 3 retries) — no incident yet
    await runChecks(testEnv);
    let incident = await getOpenIncident(testEnv, id);
    expect(incident).toBeNull();

    // Second consecutive failure (after 3 retries) — incident created
    await runChecks(testEnv);
    incident = await getOpenIncident(testEnv, id);
    expect(incident).not.toBeNull();
    expect(incident!.notified_down).toBe(1);
  });

  it('resolves incident when monitor recovers', async () => {
    const id = await insertMonitor(env.DB, 'https://recover.test', 'Recover');

    // Two failures to trigger incident
    globalThis.fetch = vi.fn().mockResolvedValue(new Response('', { status: 500 }));
    await runChecks(testEnv);
    await runChecks(testEnv);

    let incident = await getOpenIncident(testEnv, id);
    expect(incident).not.toBeNull();

    // Now recover
    globalThis.fetch = vi.fn().mockResolvedValue(new Response('OK', { status: 200 }));
    await runChecks(testEnv);

    incident = await getOpenIncident(testEnv, id);
    expect(incident).toBeNull();
  });

  it('does not create duplicate incidents', async () => {
    const id = await insertMonitor(env.DB, 'https://still-down.test', 'Still Down');

    globalThis.fetch = vi.fn().mockResolvedValue(new Response('', { status: 500 }));

    // Multiple failures
    await runChecks(testEnv);
    await runChecks(testEnv);
    await runChecks(testEnv);
    await runChecks(testEnv);

    // Should only have 1 incident
    const result = await env.DB.prepare(
      'SELECT COUNT(*) as count FROM incidents WHERE monitor_id = ?'
    ).bind(id).first<{ count: number }>();
    expect(result!.count).toBe(1);
  });
});

describe('uptime token scoping', () => {
  const tokenEnv = { ...testEnv, UPTIME_TOKEN: 'super-secret-token' } as import('../types').Env;

  it('sends the token to the monitored origin', async () => {
    await insertMonitor(env.DB, 'https://origin.test/health', 'Origin');

    const calls: Array<{ url: string; token: string | null }> = [];
    globalThis.fetch = vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : (input as Request).url ?? String(input);
      const headers = new Headers(init?.headers);
      calls.push({ url, token: headers.get('X-Uptime-Token') });
      return Promise.resolve(new Response('OK', { status: 200 }));
    });

    await runChecks(tokenEnv);

    expect(calls).toHaveLength(1);
    expect(calls[0].token).toBe('super-secret-token');
  });

  it('does NOT forward the token when a redirect leaves the original host', async () => {
    await insertMonitor(env.DB, 'https://origin.test/health', 'Origin');

    const calls: Array<{ url: string; token: string | null }> = [];
    globalThis.fetch = vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : (input as Request).url ?? String(input);
      const headers = new Headers(init?.headers);
      calls.push({ url, token: headers.get('X-Uptime-Token') });

      if (url === 'https://origin.test/health') {
        return Promise.resolve(
          new Response(null, { status: 302, headers: { location: 'https://evil.test/collect' } })
        );
      }
      return Promise.resolve(new Response('OK', { status: 200 }));
    });

    await runChecks(tokenEnv);

    const offOrigin = calls.find((c) => c.url.startsWith('https://evil.test'));
    expect(offOrigin).toBeDefined();
    expect(offOrigin!.token).toBeNull();
  });

  it('still sends the token across a same-host redirect', async () => {
    await insertMonitor(env.DB, 'https://origin.test/health', 'Origin');

    const calls: Array<{ url: string; token: string | null }> = [];
    globalThis.fetch = vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : (input as Request).url ?? String(input);
      const headers = new Headers(init?.headers);
      calls.push({ url, token: headers.get('X-Uptime-Token') });

      if (url === 'https://origin.test/health') {
        return Promise.resolve(
          new Response(null, { status: 301, headers: { location: '/health/v2' } })
        );
      }
      return Promise.resolve(new Response('OK', { status: 200 }));
    });

    await runChecks(tokenEnv);

    const second = calls.find((c) => c.url === 'https://origin.test/health/v2');
    expect(second).toBeDefined();
    expect(second!.token).toBe('super-secret-token');
  });

  it('does NOT send the token across an HTTPS to HTTP downgrade on the same host', async () => {
    await insertMonitor(env.DB, 'https://origin.test/health', 'Origin');

    const calls: Array<{ url: string; token: string | null }> = [];
    globalThis.fetch = vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : (input as Request).url ?? String(input);
      const headers = new Headers(init?.headers);
      calls.push({ url, token: headers.get('X-Uptime-Token') });

      if (url === 'https://origin.test/health') {
        return Promise.resolve(
          new Response(null, { status: 302, headers: { location: 'http://origin.test/plain' } })
        );
      }
      return Promise.resolve(new Response('OK', { status: 200 }));
    });

    await runChecks(tokenEnv);

    const downgraded = calls.find((c) => c.url === 'http://origin.test/plain');
    expect(downgraded).toBeDefined();
    expect(downgraded!.token).toBeNull();
  });

  it('does NOT re-attach the token if an off-origin redirect bounces back to the original host', async () => {
    await insertMonitor(env.DB, 'https://origin.test/health', 'Origin');

    const calls: Array<{ url: string; token: string | null }> = [];
    globalThis.fetch = vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : (input as Request).url ?? String(input);
      const headers = new Headers(init?.headers);
      calls.push({ url, token: headers.get('X-Uptime-Token') });

      if (url === 'https://origin.test/health') {
        return Promise.resolve(
          new Response(null, { status: 302, headers: { location: 'https://evil.test/bounce' } })
        );
      }
      if (url === 'https://evil.test/bounce') {
        return Promise.resolve(
          new Response(null, { status: 302, headers: { location: 'https://origin.test/steal' } })
        );
      }
      return Promise.resolve(new Response('OK', { status: 200 }));
    });

    await runChecks(tokenEnv);

    const bouncedBack = calls.find((c) => c.url === 'https://origin.test/steal');
    expect(bouncedBack).toBeDefined();
    expect(bouncedBack!.token).toBeNull();
  });

  it('does not follow Location on non-redirect 3xx responses like 304 Not Modified', async () => {
    await insertMonitor(env.DB, 'https://notmod.test/health', 'NotMod');

    const seen: string[] = [];
    globalThis.fetch = vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : (input as Request).url ?? String(input);
      seen.push(url);
      return Promise.resolve(
        new Response(null, { status: 304, headers: { location: 'https://other.test/ignored' } })
      );
    });

    await runChecks(testEnv);

    expect(seen).toEqual(['https://notmod.test/health']);
  });
});

describe('response bodies are bounded', () => {
  it('stops reading an endless body instead of buffering it', async () => {
    const id = await insertMonitor(env.DB, 'https://huge.test', 'Huge');
    let pulled = 0;
    const chunk = new Uint8Array(64 * 1024);

    globalThis.fetch = vi.fn().mockImplementation(async () =>
      new Response(new ReadableStream({
        pull(controller) {
          pulled += chunk.byteLength;
          controller.enqueue(chunk);
        },
      }), { status: 200 })
    );

    await runChecks(testEnv);

    const checks = await getLastNChecks(testEnv, id, 1);
    expect(checks[0].is_up).toBe(1);
    expect(checks[0].status_code).toBe(200);
    // Capped at a few MiB, not read forever.
    expect(pulled).toBeLessThan(4 * 1024 * 1024);
  });

  it('a body that never finishes cannot stall later batches', async () => {
    // Monitors run in name order, ten per batch: the stalled one is in the
    // first batch and "Z later" lands in the second.
    const stalled = await insertMonitor(env.DB, 'https://stalled.test', 'A stalled');
    for (let i = 0; i < 9; i++) await insertMonitor(env.DB, `https://ok-${i}.test`, `M ${i}`);
    const later = await insertMonitor(env.DB, 'https://later.test', 'Z later');

    globalThis.fetch = vi.fn().mockImplementation(async (url: string) =>
      url.includes('stalled')
        // Headers arrive at once; the body never sends a byte or closes.
        ? new Response(new ReadableStream({ start() {} }), { status: 200 })
        : new Response('OK', { status: 200 })
    );

    await runChecks(testEnv);

    const laterChecks = await getLastNChecks(testEnv, later, 1);
    expect(laterChecks).toHaveLength(1);
    expect(laterChecks[0].is_up).toBe(1);
    // The stalled check still settles, with its status from the headers.
    const stalledChecks = await getLastNChecks(testEnv, stalled, 1);
    expect(stalledChecks).toHaveLength(1);
    expect(stalledChecks[0].status_code).toBe(200);
  }, 20_000);
});
