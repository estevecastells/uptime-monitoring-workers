/** Strip trailing slashes from a URL so https://x.com/ and https://x.com are treated as the same. */
export function normalizeUrl(url: string): string {
  return url.replace(/\/+$/, '');
}

/**
 * Escape a value for interpolation into HTML text or a quoted attribute.
 *
 * Every template in src/ui builds HTML with string interpolation, so anything
 * coming out of the database has to pass through here. Both quote styles are
 * escaped so the same function is safe in `<td>${x}</td>` and in
 * `title="${x}"`.
 */
export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Schemes we are willing to monitor, and to emit into an href. */
const SAFE_SCHEMES = new Set(['http:', 'https:']);

const DISALLOWED_HOSTNAMES = new Set([
  'localhost',
  'metadata.google.internal',
  'metadata.goog',
]);

function isPrivateIpv4(a: number, b: number, c: number, _d: number): boolean {
  return (
    a === 0 || // 0.0.0.0/8 ("this network")
    a === 10 || // 10.0.0.0/8 (RFC 1918)
    (a === 100 && b >= 64 && b <= 127) || // 100.64.0.0/10 (RFC 6598 shared/CGNAT)
    a === 127 || // 127.0.0.0/8 (loopback)
    (a === 169 && b === 254) || // 169.254.0.0/16 (link-local & cloud metadata)
    (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12 (RFC 1918)
    (a === 192 && b === 0 && c === 0) || // 192.0.0.0/24 (IETF protocol assignments)
    (a === 192 && b === 168) || // 192.168.0.0/16 (RFC 1918)
    (a === 198 && (b === 18 || b === 19)) || // 198.18.0.0/15 (benchmarking)
    a >= 224 // 224.0.0.0/4 (multicast) & 240.0.0.0/4 (reserved/broadcast)
  );
}

function parseIpv4(host: string): [number, number, number, number] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return null;
  const octets = match.slice(1).map(Number);
  if (octets.some((n) => n > 255)) return null;
  return octets as [number, number, number, number];
}

function parseIpv6Groups(raw: string): number[] | null {
  // Strip any RFC 6874 zone identifier (e.g. fe80::1%eth0).
  let addr = raw.split('%')[0];

  // Expand an embedded dotted-quad IPv4 suffix if present.
  const lastColon = addr.lastIndexOf(':');
  if (lastColon !== -1 && addr.includes('.')) {
    const ipv4 = parseIpv4(addr.slice(lastColon + 1));
    if (!ipv4) return null;
    const hi = ((ipv4[0] << 8) | ipv4[1]).toString(16);
    const lo = ((ipv4[2] << 8) | ipv4[3]).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = addr.split('::');
  if (halves.length > 2) return null;

  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(':');
    const out: number[] = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/i.test(token)) return null;
      out.push(parseInt(token, 16));
    }
    return out;
  };

  const left = parsePart(halves[0]);
  if (!left) return null;

  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }

  const right = parsePart(halves[1]);
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isPrivateIpv6(g: number[]): boolean {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g;
  const embeddedIpv4Private = (hi: number, lo: number) =>
    isPrivateIpv4((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff);

  // Unspecified (::) and loopback (::1)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 <= 1) {
    return true;
  }
  // IPv4-mapped (::ffff:0:0/96) and deprecated IPv4-compatible (::/96)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && (g5 === 0xffff || g5 === 0)) {
    return embeddedIpv4Private(g6, g7);
  }
  // IPv4-translated (::ffff:0:0:0/96)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    return embeddedIpv4Private(g6, g7);
  }
  // NAT64 well-known (64:ff9b::/96) and local-use (64:ff9b:1::/48)
  if (g0 === 0x0064 && g1 === 0xff9b) {
    if (g2 === 1) return true;
    if (g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return embeddedIpv4Private(g6, g7);
  }
  // 6to4 (2002::/16) embeds IPv4 in g1..g2
  if (g0 === 0x2002) return embeddedIpv4Private(g1, g2);
  // Discard-only (100::/64)
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
  // Unique-local (fc00::/7), link-local (fe80::/10), site-local (fec0::/10), multicast (ff00::/8)
  return (
    (g0 & 0xfe00) === 0xfc00 ||
    (g0 & 0xffc0) === 0xfe80 ||
    (g0 & 0xffc0) === 0xfec0 ||
    (g0 & 0xff00) === 0xff00
  );
}

/**
 * Reject loopback, private, link-local, and cloud-metadata hosts so neither
 * manual monitors nor redirect targets can steer checks at internal addresses.
 */
function isDisallowedHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.+$/, '');
  if (!host) return true;
  if (DISALLOWED_HOSTNAMES.has(host) || host.endsWith('.localhost')) return true;

  if (host.startsWith('[') && host.endsWith(']')) {
    const groups = parseIpv6Groups(host.slice(1, -1));
    return groups === null || isPrivateIpv6(groups);
  }

  const ipv4 = parseIpv4(host);
  if (ipv4) return isPrivateIpv4(...ipv4);

  return false;
}

export type UrlValidationResult =
  | { ok: true; url: URL }
  | { ok: false; reason: 'invalid' | 'scheme' | 'credentials' | 'host'; protocol?: string; hostname?: string };

/**
 * Parse and validate an http(s) URL, returning a structured rejection reason
 * so callers can surface safe errors without echoing raw credentials or URLs.
 *
 * `new URL()` alone is not validation: it happily accepts `javascript:alert(1)`
 * and `file:///etc/passwd`, which would then be stored, rendered into an href,
 * and handed to fetch().
 *
 * Userinfo (`https://user:pass@host`) is rejected as well. A password there
 * would be written to the database in clear, printed into the dashboard and
 * its href, and — worst of all — copied into every Telegram and email alert
 * about that monitor. There is no way to monitor such a URL without spreading
 * the secret, so the URL is refused rather than silently stripped: quietly
 * dropping the credentials would just turn it into a check that fails to
 * authenticate.
 *
 * Loopback, RFC 1918 private, link-local, and cloud-metadata IP literals and
 * hostnames are refused as well so redirects or user input cannot target
 * internal or metadata endpoints (SSRF).
 */
export function validateHttpUrl(raw: string, base?: string): UrlValidationResult {
  let parsed: URL;
  try {
    parsed = base ? new URL(raw, base) : new URL(raw);
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  if (!SAFE_SCHEMES.has(parsed.protocol)) {
    return { ok: false, reason: 'scheme', protocol: parsed.protocol };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'credentials' };
  }
  if (isDisallowedHost(parsed.hostname)) {
    return { ok: false, reason: 'host', hostname: parsed.hostname };
  }
  return { ok: true, url: parsed };
}

/** Parse a URL and require a public http(s) URL with no embedded credentials. */
export function parseHttpUrl(raw: string): URL | null {
  const result = validateHttpUrl(raw);
  return result.ok ? result.url : null;
}

/**
 * Render a stored URL as an href value. Anything that is not http(s) — which
 * should not exist post-validation, but may predate it — degrades to '#'
 * rather than becoming a script-executing link.
 */
export function safeHref(raw: string): string {
  return parseHttpUrl(raw) ? escapeHtml(raw) : '#';
}
