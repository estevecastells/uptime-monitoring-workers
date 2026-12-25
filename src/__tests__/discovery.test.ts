import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { applyMigrations, resetDB } from './setup';
import { syncZones } from '../cron/discovery';
import { getAllMonitors, addCfAccount, deleteCfAccount, getAllCfAccounts } from '../db/queries';

const testEnv = env as unknown as import('../types').Env;
const originalFetch = globalThis.fetch;

beforeAll(async () => {
  await applyMigrations();
});

beforeEach(async () => {
  await resetDB();
  globalThis.fetch = originalFetch;
});

function mockCFZonesResponse(zones: string[]): void {
  globalThis.fetch = vi.fn().mockResolvedValue(
    new Response(
      JSON.stringify({
        success: true,
        result: zones.map((name) => ({ name })),
        result_info: { total_pages: 1 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )
  );
}

describe('syncZones', () => {
  it('discovers and inserts new zones', async () => {
    mockCFZonesResponse(['example.com', 'test.org']);

    await syncZones(testEnv);

    const monitors = await getAllMonitors(testEnv);
    expect(monitors).toHaveLength(2);
    expect(monitors.map((m) => m.url).sort()).toEqual([
      'https://example.com',
      'https://test.org',
    ]);
    expect(monitors[0].source).toBe('auto');
  });

  it('deactivates monitors whose zones are removed', async () => {
    // First sync with 2 zones
    mockCFZonesResponse(['a.com', 'b.com']);
    await syncZones(testEnv);

    // Second sync — b.com removed
    mockCFZonesResponse(['a.com']);
    await syncZones(testEnv);

    const all = await env.DB.prepare('SELECT url, is_active FROM monitors ORDER BY url').all();
    const map = Object.fromEntries(all.results.map((r: Record<string, unknown>) => [r.url, r.is_active]));
    expect(map['https://a.com']).toBe(1);
    expect(map['https://b.com']).toBe(0);
  });

  it('does NOT re-add soft-deleted monitors', async () => {
    // Initial sync
    mockCFZonesResponse(['keep.com', 'deleted.com']);
    await syncZones(testEnv);

    // User deletes one
    const row = await env.DB.prepare("SELECT id FROM monitors WHERE url = 'https://deleted.com'").first<{ id: number }>();
    await env.DB.prepare("UPDATE monitors SET deleted_at = datetime('now'), is_active = 0 WHERE id = ?").bind(row!.id).run();

    // Re-sync — same zones still exist in CF
    mockCFZonesResponse(['keep.com', 'deleted.com']);
    await syncZones(testEnv);

    // The deleted one should still be deleted
    const deleted = await env.DB.prepare("SELECT deleted_at, is_active FROM monitors WHERE url = 'https://deleted.com'").first();
    expect((deleted as Record<string, unknown>).deleted_at).not.toBeNull();
    expect((deleted as Record<string, unknown>).is_active).toBe(0);

    // Only keep.com should appear in active monitors
    const active = await getAllMonitors(testEnv);
    expect(active).toHaveLength(1);
    expect(active[0].url).toBe('https://keep.com');
  });

  it('re-activates zones that come back', async () => {
    mockCFZonesResponse(['temp.com', 'other.com']);
    await syncZones(testEnv);

    // Zone removed (but other.com remains so allDomains.length > 0 triggers deactivation)
    mockCFZonesResponse(['other.com']);
    await syncZones(testEnv);

    let row = await env.DB.prepare("SELECT is_active FROM monitors WHERE url = 'https://temp.com'").first<{ is_active: number }>();
    expect(row!.is_active).toBe(0);

    // Zone comes back
    mockCFZonesResponse(['temp.com', 'other.com']);
    await syncZones(testEnv);

    row = await env.DB.prepare("SELECT is_active FROM monitors WHERE url = 'https://temp.com'").first<{ is_active: number }>();
    expect(row!.is_active).toBe(1);
  });

  it('does NOT re-activate user-paused monitors', async () => {
    mockCFZonesResponse(['paused.com', 'active.com']);
    await syncZones(testEnv);

    // User manually pauses paused.com
    await env.DB.prepare(
      "UPDATE monitors SET is_active = 0, user_paused = 1 WHERE url = 'https://paused.com'"
    ).run();

    // Re-sync — both zones still exist
    mockCFZonesResponse(['paused.com', 'active.com']);
    await syncZones(testEnv);

    // paused.com should remain paused
    const row = await env.DB.prepare(
      "SELECT is_active, user_paused FROM monitors WHERE url = 'https://paused.com'"
    ).first<{ is_active: number; user_paused: number }>();
    expect(row!.is_active).toBe(0);
    expect(row!.user_paused).toBe(1);
  });

  it('does NOT deactivate zones from later pages when pagination fails mid-way', async () => {
    // Initial full 2-page sync succeeds
    globalThis.fetch = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : String(input);
      if (url.includes('page=1')) {
        return new Response(
          JSON.stringify({
            success: true,
            result: [{ name: 'p1-a.com' }, { name: 'p1-b.com' }],
            result_info: { total_pages: 2 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          success: true,
          result: [{ name: 'p2-a.com' }, { name: 'p2-b.com' }],
          result_info: { total_pages: 2 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });
    await syncZones(testEnv);

    // Second sync: page 1 succeeds, page 2 fails with API error
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    globalThis.fetch = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : String(input);
      if (url.includes('page=1')) {
        return new Response(
          JSON.stringify({
            success: true,
            result: [{ name: 'p1-a.com' }, { name: 'p1-b.com' }],
            result_info: { total_pages: 2 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          success: false,
          errors: [{ code: 10000, message: 'Internal error' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });
    await syncZones(testEnv);
    errSpy.mockRestore();

    // All 4 zones must remain active — partial page 1 must not wipe page 2
    const all = await env.DB.prepare('SELECT url, is_active FROM monitors ORDER BY url').all();
    const map = Object.fromEntries(all.results.map((r: Record<string, unknown>) => [r.url, r.is_active]));
    expect(map).toEqual({
      'https://p1-a.com': 1,
      'https://p1-b.com': 1,
      'https://p2-a.com': 1,
      'https://p2-b.com': 1,
    });
  });

  it('isolates non-JSON / HTTP errors per account and never leaks credentials in logs', async () => {
    await addCfAccount(testEnv, 'Broken Account', 'a@example.com', 'SECRET_TOKEN_BROKEN', 'token');
    await addCfAccount(testEnv, 'Healthy Account', 'b@example.com', 'SECRET_TOKEN_HEALTHY', 'token');
    const accounts = await getAllCfAccounts(testEnv);
    const broken = accounts.find((a) => a.name === 'Broken Account')!;

    // Seed an existing monitor belonging to the broken account
    await env.DB.prepare(
      "INSERT INTO monitors (url, name, source, cf_account_id) VALUES ('https://broken-existing.com', 'broken-existing.com', 'auto', ?)"
    ).bind(broken.id).run();

    const errors: string[] = [];
    const errSpy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });

    globalThis.fetch = vi.fn().mockImplementation(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get('authorization');
      if (auth === 'Bearer SECRET_TOKEN_BROKEN') {
        return new Response('<html>502 Bad Gateway</html>', {
          status: 502,
          headers: { 'Content-Type': 'text/html' },
        });
      }
      return new Response(
        JSON.stringify({
          success: true,
          result: [{ name: 'healthy-site.com' }],
          result_info: { total_pages: 1 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    await expect(syncZones(testEnv)).resolves.toBeUndefined();
    errSpy.mockRestore();

    // Healthy account still synced, broken account's existing monitor stayed active
    const all = await env.DB.prepare('SELECT url, is_active FROM monitors ORDER BY url').all();
    const map = Object.fromEntries(all.results.map((r: Record<string, unknown>) => [r.url, r.is_active]));
    expect(map['https://healthy-site.com']).toBe(1);
    expect(map['https://broken-existing.com']).toBe(1);

    // Failure was logged without leaking the token
    const logText = errors.join('\n');
    expect(logText).toContain('502');
    expect(logText).not.toContain('SECRET_TOKEN_BROKEN');
  });

  it('retries once on HTTP 429 respecting Retry-After', async () => {
    let calls = 0;
    globalThis.fetch = vi.fn().mockImplementation(async () => {
      calls++;
      if (calls === 1) {
        return new Response('Too Many Requests', {
          status: 429,
          headers: { 'Retry-After': '0' },
        });
      }
      return new Response(
        JSON.stringify({
          success: true,
          result: [{ name: 'after-429.com' }],
          result_info: { total_pages: 1 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    await syncZones(testEnv);

    expect(calls).toBe(2);
    const monitors = await getAllMonitors(testEnv);
    expect(monitors.map((m) => m.url)).toEqual(['https://after-429.com']);
  });

  it('handles 120+ zones across multiple pages without exceeding D1 100-bind-parameter limit', async () => {
    let pages = [
      Array.from({ length: 50 }, (_, i) => ({ name: `site-${String(i).padStart(3, '0')}.com` })),
      Array.from({ length: 50 }, (_, i) => ({ name: `site-${String(i + 50).padStart(3, '0')}.com` })),
      Array.from({ length: 20 }, (_, i) => ({ name: `site-${String(i + 100).padStart(3, '0')}.com` })),
    ];

    globalThis.fetch = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === 'string' ? input : String(input));
      const page = Number(url.searchParams.get('page') || '1');
      return new Response(
        JSON.stringify({
          success: true,
          result: pages[page - 1] ?? [],
          result_info: { total_pages: pages.length },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    await syncZones(testEnv);

    // Second sync drops 110 zones at once to exercise chunked deactivation (>100 IDs)
    const fullPages = pages;
    pages = [fullPages[0].slice(0, 10)];
    await syncZones(testEnv);

    let active = await env.DB.prepare('SELECT COUNT(*) as c FROM monitors WHERE is_active = 1').first<{ c: number }>();
    let inactive = await env.DB.prepare('SELECT COUNT(*) as c FROM monitors WHERE is_active = 0').first<{ c: number }>();
    expect(active!.c).toBe(10);
    expect(inactive!.c).toBe(110);

    // Third sync restores all 120 zones to exercise chunked reactivation (>100 IDs)
    pages = fullPages;
    await syncZones(testEnv);

    active = await env.DB.prepare('SELECT COUNT(*) as c FROM monitors WHERE is_active = 1').first<{ c: number }>();
    inactive = await env.DB.prepare('SELECT COUNT(*) as c FROM monitors WHERE is_active = 0').first<{ c: number }>();
    expect(active!.c).toBe(120);
    expect(inactive!.c).toBe(0);
  });

  it('does NOT deactivate orphaned monitors from a deleted CF account when another account syncs', async () => {
    await addCfAccount(testEnv, 'Account A', 'a@example.com', 'tok_a', 'token');
    await addCfAccount(testEnv, 'Account B', 'b@example.com', 'tok_b', 'token');
    const accounts = await getAllCfAccounts(testEnv);
    const accA = accounts.find((a) => a.name === 'Account A')!;

    globalThis.fetch = vi.fn().mockImplementation(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get('authorization');
      const zones = auth === 'Bearer tok_a' ? [{ name: 'from-a.com' }] : [{ name: 'from-b.com' }];
      return new Response(
        JSON.stringify({ success: true, result: zones, result_info: { total_pages: 1 } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    await syncZones(testEnv);

    // User deletes Account A ("Monitors it discovered will remain but won't be synced")
    await deleteCfAccount(testEnv, accA.id);

    // Next sync runs only Account B
    await syncZones(testEnv);

    const all = await env.DB.prepare('SELECT url, is_active FROM monitors ORDER BY url').all();
    const map = Object.fromEntries(all.results.map((r: Record<string, unknown>) => [r.url, r.is_active]));
    expect(map['https://from-a.com']).toBe(1);
    expect(map['https://from-b.com']).toBe(1);
  });
});
