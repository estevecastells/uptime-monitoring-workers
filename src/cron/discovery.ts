import type { Env, CfAccount } from '../types';
import { getCfAccounts } from '../db/queries';
import { normalizeUrl, parseHttpUrl } from '../utils';

const CF_API_TIMEOUT_MS = 15_000;
const MAX_PAGES = 100;
const MAX_RETRY_AFTER_S = 10;
// Cloudflare D1 enforces a hard limit of 100 bound parameters per statement.
const SQL_CHUNK_SIZE = 50;

interface ZoneResult {
  name: string;
}

interface CFResponse {
  result?: ZoneResult[];
  result_info?: { total_pages?: number };
  success?: boolean;
  errors?: Array<{ code?: number; message?: string }>;
}

type FetchZonesResult =
  | { ok: true; domains: { name: string; url: string }[] }
  | { ok: false };

/**
 * Auth headers for the Cloudflare API.
 *
 * Scoped API tokens (Zone:Read) are the supported path; this endpoint only
 * needs to list zones, and a Global API Key would grant full account control
 * to anything that can read this database. Legacy Global Key rows keep working
 * so an existing install is not broken by the upgrade.
 */
function cfAuthHeaders(account: CfAccount): Record<string, string> {
  if (account.auth_type === 'token') {
    return {
      Authorization: `Bearer ${account.api_key}`,
      'Content-Type': 'application/json',
    };
  }
  return {
    'X-Auth-Email': account.email,
    'X-Auth-Key': account.api_key,
    'Content-Type': 'application/json',
  };
}

function parseRetryAfterMs(header: string | null): number {
  if (!header || !header.trim()) return 1000;
  const seconds = Number(header.trim());
  if (!Number.isFinite(seconds) || seconds < 0) return 1000;
  return Math.min(seconds, MAX_RETRY_AFTER_S) * 1000;
}

async function fetchCfPage(
  url: string,
  headers: Record<string, string>
): Promise<{ status: number; retryAfter: string | null; data?: CFResponse; invalidJson?: boolean }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), CF_API_TIMEOUT_MS);
  try {
    const resp = await fetch(url, { headers, signal: controller.signal });
    const status = resp.status;
    const retryAfter = resp.headers.get('Retry-After');
    if (status === 429 || !resp.ok) {
      await resp.body?.cancel().catch(() => {});
      return { status, retryAfter };
    }
    try {
      const data = (await resp.json()) as CFResponse;
      return { status, retryAfter, data };
    } catch {
      return { status, retryAfter, invalidJson: true };
    }
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchZonesForAccount(account: CfAccount): Promise<FetchZonesResult> {
  const domains: { name: string; url: string }[] = [];
  const headers = cfAuthHeaders(account);
  let page = 1;

  try {
    while (page <= MAX_PAGES) {
      const url = `https://api.cloudflare.com/client/v4/zones?per_page=50&page=${page}&status=active`;
      let res = await fetchCfPage(url, headers);

      // Respect rate limits with a single bounded retry.
      if (res.status === 429) {
        const waitMs = parseRetryAfterMs(res.retryAfter);
        await new Promise((r) => setTimeout(r, waitMs));
        res = await fetchCfPage(url, headers);
      }

      if (res.status < 200 || res.status >= 300) {
        console.error(`Zone sync for "${account.name}" failed on page ${page}: HTTP ${res.status}`);
        return { ok: false };
      }

      if (res.invalidJson || !res.data) {
        console.error(`Zone sync for "${account.name}" failed on page ${page}: invalid JSON response`);
        return { ok: false };
      }

      const data = res.data;
      if (!data.success || !Array.isArray(data.result)) {
        const detail = data.errors?.map((e) => e.message).filter(Boolean).join('; ') || 'API returned success=false';
        console.error(`Zone sync for "${account.name}" failed on page ${page}: ${detail}`);
        return { ok: false };
      }

      for (const zone of data.result) {
        if (typeof zone?.name !== 'string' || !zone.name) continue;
        const normalized = normalizeUrl(`https://${zone.name}`);
        if (parseHttpUrl(normalized)) {
          domains.push({ name: zone.name, url: normalized });
        }
      }

      const totalPages = data.result_info?.total_pages ?? 1;
      if (page >= totalPages || data.result.length === 0) {
        return { ok: true, domains };
      }
      page++;
    }

    console.error(`Zone sync for "${account.name}" exceeded ${MAX_PAGES} pages; aborting to avoid partial deactivation`);
    return { ok: false };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`Zone sync for "${account.name}" threw on page ${page}: ${message}`);
    return { ok: false };
  }
}

export async function syncZones(env: Env): Promise<void> {
  // Gather accounts from DB
  const accounts = await getCfAccounts(env);

  // Fallback: if env vars are set and no DB accounts exist, use them
  if (accounts.length === 0 && env.CLOUDFLARE_API_KEY && env.CLOUDFLARE_EMAIL) {
    accounts.push({
      id: 0,
      name: 'Default',
      email: env.CLOUDFLARE_EMAIL,
      auth_type: 'global_key',
      api_key: env.CLOUDFLARE_API_KEY,
      is_active: 1,
      created_at: '',
    });
  }

  // Fetch zones per account, tracking only accounts that completed all pages
  const allDomains: { name: string; url: string; accountId: number }[] = [];
  const activeUrls = new Set<string>();
  const succeededAccountIds = new Set<number>();

  for (const account of accounts) {
    const res = await fetchZonesForAccount(account);
    if (res.ok && res.domains.length > 0) {
      succeededAccountIds.add(account.id);
      for (const d of res.domains) {
        allDomains.push({ ...d, accountId: account.id });
        activeUrls.add(d.url);
      }
    }
  }

  // Upsert each domain — skip any that were manually deleted
  for (let i = 0; i < allDomains.length; i += SQL_CHUNK_SIZE) {
    const batch = allDomains.slice(i, i + SQL_CHUNK_SIZE).map((domain) =>
      env.DB.prepare(
        `INSERT INTO monitors (url, name, source, cf_account_id) VALUES (?, ?, 'auto', ?)
         ON CONFLICT(url) DO UPDATE SET name = excluded.name, cf_account_id = excluded.cf_account_id, updated_at = datetime('now')
         WHERE deleted_at IS NULL`
      ).bind(domain.url, domain.name, domain.accountId || null)
    );
    await env.DB.batch(batch);
  }

  // Only reconcile monitors belonging to accounts that completed every page.
  // Computing the diff in JS and updating by ID in bounded chunks avoids D1's
  // 100-bind-parameter limit and prevents another account's sync from
  // deactivating orphaned (cf_account_id IS NULL) monitors left behind after
  // deleting a Cloudflare account.
  if (succeededAccountIds.size > 0) {
    const existing = await env.DB.prepare(
      "SELECT id, url, cf_account_id, is_active, user_paused FROM monitors WHERE source = 'auto' AND deleted_at IS NULL"
    ).all<{
      id: number;
      url: string;
      cf_account_id: number | null;
      is_active: number;
      user_paused: number;
    }>();

    const envFallbackSucceeded = succeededAccountIds.has(0);
    const toDeactivate: number[] = [];
    const toReactivate: number[] = [];

    for (const m of existing.results) {
      const inActiveZones = activeUrls.has(m.url);
      const managedBySucceededAccount =
        m.cf_account_id === null
          ? envFallbackSucceeded
          : succeededAccountIds.has(m.cf_account_id);

      if (managedBySucceededAccount && !inActiveZones && m.is_active === 1) {
        toDeactivate.push(m.id);
      } else if (inActiveZones && m.is_active === 0 && m.user_paused === 0) {
        toReactivate.push(m.id);
      }
    }

    for (let i = 0; i < toDeactivate.length; i += SQL_CHUNK_SIZE) {
      const chunk = toDeactivate.slice(i, i + SQL_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      await env.DB.prepare(
        `UPDATE monitors SET is_active = 0 WHERE id IN (${placeholders})`
      ).bind(...chunk).run();
    }

    for (let i = 0; i < toReactivate.length; i += SQL_CHUNK_SIZE) {
      const chunk = toReactivate.slice(i, i + SQL_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      await env.DB.prepare(
        `UPDATE monitors SET is_active = 1 WHERE id IN (${placeholders})`
      ).bind(...chunk).run();
    }
  }
}
