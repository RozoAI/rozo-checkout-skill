/**
 * Public ROZO Checkout service directory, read-only.
 *
 * Source of truth: https://checkout.rozo.ai/services.json (the same file the
 * site, the ROZO Checkout MCP server and this CLI read). The file is fetched
 * at call time with a 3 s timeout and a 256 KiB body cap, and every entry is
 * validated as untrusted plain text. SNAPSHOT below is only the fallback when
 * the fetch or validation fails; it mirrors services.json as of SNAPSHOT_AS_OF.
 * Compare it with the live file: `npm run merchants:check`.
 *
 * Same design as src/merchants.ts in RozoAI/rozo-checkout-mcp; keep the two in
 * step when either changes.
 */

export const SERVICES_JSON_URL = 'https://checkout.rozo.ai/services.json';
export const DIRECTORY_URL = 'https://checkout.rozo.ai/services';
export const PAY_WITH_URL = 'https://checkout.rozo.ai/pay-with';
export const SNAPSHOT_AS_OF = '2026-11-30';
export const FETCH_TIMEOUT_MS = 3000;
export const MAX_BODY_BYTES = 256 * 1024;
const MAX_ENTRIES = 200;

export const NOT_FOUND_MESSAGE =
  'not in the ROZO directory; a service that gives you a crypto payment link may still work, paste the link to check';

/** The one place an output names the link format this CLI takes. */
export const PAY_HERE_HOW_TO =
  "Paste the service's payment link (a payments.coinbase.com link) into: rozo-checkout pay <link> --with <coin>";
const PAY_HERE_SHORT = "Paste the service's payment link into: rozo-checkout pay <link> --with <coin>";
export const NO_EXTRA_ACCOUNT = 'No extra account needed.';

export function webCheckoutHowTo(slug) {
  return `Paid on the web: open ${DIRECTORY_URL}/${slug} and paste the payment link the service gives you.`;
}

export const SNAPSHOT = Object.freeze([
  { slug: 'openrouter', name: 'OpenRouter', site: 'https://openrouter.ai', blurb: 'AI model gateway: one API for every LLM.', rails: ['coinbase'], category: 'Model provider', aliases: [] },
  { slug: 'venice', name: 'Venice AI', site: 'https://venice.ai', blurb: 'Private, uncensored AI. No logins, no tracking.', rails: ['coinbase'], category: 'Model provider', aliases: ['venice.ai'] },
  { slug: 'fal', name: 'fal.ai', site: 'https://fal.ai', blurb: 'Generative media APIs: image, video, audio and 3D models.', rails: ['stripe'], category: 'Model provider', aliases: ['fal.ai'] },
  { slug: 'commandcode', name: 'Command Code', site: 'https://commandcode.ai', blurb: 'The best coding agent for open models.', rails: ['stripe'], category: 'Model provider', aliases: ['commandcode.ai'] },
  { slug: 'porkbun', name: 'Porkbun', site: 'https://porkbun.com', blurb: 'Domain registrar: domains, hosting, SSL and email.', rails: ['coinbase'], category: null, aliases: ['porkbun.com'] },
  { slug: 'alchemy', name: 'Alchemy', site: 'https://www.alchemy.com', blurb: 'Web3 developer platform: RPC nodes, APIs and SDKs.', rails: ['stripe'], category: null, aliases: ['alchemy.com'] },
  { slug: 'quicknode', name: 'QuickNode', site: 'https://www.quicknode.com', blurb: 'Blockchain infrastructure: RPC nodes and APIs.', rails: ['coinbase'], category: null, aliases: [] },
  { slug: 'llmgateway', name: 'LLM Gateway', site: 'https://llmgateway.io', blurb: 'Open-source LLM API gateway with prepaid credits for 200+ models.', rails: ['stripe'], category: 'Model provider', aliases: ['llmgateway.io'] },
  { slug: 'asksurf', name: 'AskSurf', site: 'https://asksurf.ai', blurb: 'AI crypto research: real-time market intelligence and signals.', rails: ['coinbase'], category: 'Model provider', aliases: ['asksurf.ai'] },
  { slug: 'koinly', name: 'Koinly', site: 'https://koinly.io', blurb: 'Crypto tax and portfolio tracking, done automatically.', rails: ['coinbase'], category: null, aliases: ['koinly.io'] },
  { slug: 'compassmining', name: 'Compass Mining', site: 'https://compassmining.io', blurb: 'Bitcoin mining hardware, hosting and colocation.', rails: ['coinbase'], category: null, aliases: [] },
  { slug: 'interserver', name: 'InterServer', site: 'https://www.interserver.net', blurb: 'US web hosting, VPS and dedicated servers, from $3/mo.', rails: ['coinbase'], category: null, aliases: ['interserver.net'] },
  { slug: 'unstoppabledomains', name: 'Unstoppable Domains', site: 'https://unstoppabledomains.com', blurb: 'Web3 domain names you buy once and own in your wallet.', rails: ['coinbase'], category: null, aliases: ['unstoppabledomains.com'] },
].map((m) => Object.freeze({ ...m, rails: Object.freeze(m.rails), aliases: Object.freeze(m.aliases) })));

// ---- validation (every value is untrusted plain text) ----

// Control characters (incl. ANSI escape), DEL and angle brackets are refused,
// so nothing from the file can drive the terminal or smuggle markup.
// eslint-disable-next-line no-control-regex
const CTRL = /[\u0000-\u001f\u007f-\u009f<>]/;
function text(v, max, re) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s || s.length > max || CTRL.test(s)) return null;
  return re && !re.test(s) ? null : s;
}
function list(v, maxItems, max, re) {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > maxItems) return null;
  const out = v.map((x) => text(x, max, re));
  return out.every((x) => x !== null) ? out : null;
}

const SLUG = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const RAIL = /^[a-z0-9_-]{1,32}$/;

function siteUrl(v) {
  const s = text(v, 200);
  if (!s) return null;
  try {
    const u = new URL(s);
    return u.protocol === 'https:' && !u.username && !u.password ? s : null;
  } catch {
    return null;
  }
}

/** A validated directory entry, or null. Unknown fields (logo, legalNames) are dropped. */
export function validateEntry(e) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return null;
  const slug = text(e.slug, 64, SLUG);
  const name = text(e.name, 80);
  const site = siteUrl(e.site);
  const blurb = text(e.blurb, 300);
  const category = e.category === undefined || e.category === null ? null : text(e.category, 60);
  const rails = list(e.rails, 8, 32, RAIL);
  const aliases = list(e.aliases, 16, 100, SLUG);
  if (!slug || !name || !site || !blurb || !rails || !rails.length || !aliases) return null;
  if (e.category !== undefined && e.category !== null && category === null) return null;
  return { slug, name, site, blurb, category, rails, aliases };
}

/** Valid entries of a services.json body, or null when the body itself is unusable. */
export function validateCatalogue(body) {
  if (!Array.isArray(body) || body.length === 0 || body.length > MAX_ENTRIES) return null;
  const seen = new Set();
  const out = [];
  for (const e of body) {
    const m = validateEntry(e);
    if (m && !seen.has(m.slug)) {
      seen.add(m.slug);
      out.push(m);
    }
  }
  return out.length ? out : null;
}

// ---- snapshot drift (used by scripts/check-merchants.mjs) ----

const FIELDS = ['name', 'site', 'blurb', 'category', 'rails', 'aliases'];
const norm = (m, f) => (Array.isArray(m[f]) ? JSON.stringify([...m[f]].sort()) : JSON.stringify(m[f]));

/** Differences between validated live entries and the snapshot, ignoring order. */
export function diffSnapshot(live, snap) {
  const bySlug = new Map(snap.map((m) => [m.slug, m]));
  const liveSlugs = new Set(live.map((m) => m.slug));
  const missing = live.filter((m) => !bySlug.has(m.slug)).map((m) => m.slug);
  const extra = snap.filter((m) => !liveSlugs.has(m.slug)).map((m) => m.slug);
  const changed = [];
  for (const m of live) {
    const s = bySlug.get(m.slug);
    if (!s) continue;
    const fields = FIELDS.filter((f) => norm(m, f) !== norm(s, f));
    if (fields.length) changed.push({ slug: m.slug, fields });
  }
  return { missing, extra, changed, ok: !missing.length && !extra.length && !changed.length };
}

// ---- fetch with fallback ----

/** Body text, or null once more than `max` bytes arrive (the stream is cancelled there). */
export async function readCapped(res, max) {
  if (!res.body) return null;
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    buf.set(c, off);
    off += c.byteLength;
  }
  return new TextDecoder().decode(buf);
}

/**
 * The directory: `{ source: 'live' | 'snapshot', merchants, reason? }`.
 * Never throws; any failure (network, timeout, HTTP status, oversize body,
 * bad JSON, nothing valid) falls back to the bundled snapshot.
 */
export async function loadDirectory({ fetchImpl = globalThis.fetch, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  const ctl = new AbortController();
  let timer;
  const timeout = new Promise((_, rej) => {
    timer = setTimeout(() => {
      ctl.abort();
      rej(new Error('timeout'));
    }, timeoutMs);
  });
  let reason = 'unreachable';
  try {
    const read = (async () => {
      const res = await fetchImpl(SERVICES_JSON_URL, {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: ctl.signal,
      });
      if (!res.ok) {
        reason = `HTTP ${res.status}`;
        return null;
      }
      const raw = await readCapped(res, MAX_BODY_BYTES);
      if (raw === null) {
        reason = 'response too large';
        return null;
      }
      const merchants = validateCatalogue(JSON.parse(raw));
      if (!merchants) reason = 'no valid entries';
      return merchants;
    })();
    const merchants = await Promise.race([read, timeout]);
    if (merchants) return { source: 'live', merchants };
  } catch (err) {
    reason = err?.message === 'timeout' ? 'timeout' : err instanceof SyntaxError ? 'bad JSON' : 'unreachable';
  } finally {
    clearTimeout(timer);
  }
  return { source: 'snapshot', snapshotAsOf: SNAPSHOT_AS_OF, reason, merchants: SNAPSHOT };
}

// ---- views ----

/** Derived from the services.json rails (the raw rails are not output): 'cli' or 'web_checkout'. */
export function payVia(m) {
  return m.rails.includes('coinbase') ? 'cli' : 'web_checkout';
}

export function isPayableHere(m) {
  return payVia(m) === 'cli';
}

/** `withLinkFormat` false keeps the link host out of per-row text in the list output. */
export function merchantView(m, withLinkFormat = true) {
  const via = payVia(m);
  return {
    slug: m.slug,
    name: m.name,
    site: m.site,
    blurb: m.blurb,
    category: m.category,
    payVia: via,
    payableWithThisCli: via === 'cli',
    howToPay: via === 'cli' ? (withLinkFormat ? PAY_HERE_HOW_TO : PAY_HERE_SHORT) : webCheckoutHowTo(m.slug),
  };
}

function host(s) {
  return (s.trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/^www\./, '').split(/[/?#]/)[0] ?? '').replace(/:\d+$/, '');
}

/** Lowercase letters and digits only, for loose comparison. */
function compact(s) {
  return s.toLowerCase().replace(/[^a-z0-9]/g, '');
}

export const MIN_PARTIAL_LENGTH = 3;
export const MAX_CANDIDATES = 5;

/**
 * `{ kind: 'exact' | 'partial', merchant } | { kind: 'ambiguous', candidates } | { kind: 'none' }`.
 * Exact slug, name, alias or domain wins; otherwise a single service whose slug, name or alias
 * contains the query (at least MIN_PARTIAL_LENGTH letters or digits) is a partial match. Several
 * partial matches are ambiguous and are never guessed.
 */
export function resolveMerchant(merchants, query) {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return { kind: 'none' };
  const h = host(q);
  const c = compact(h);
  const exact = merchants.find(
    (x) =>
      x.slug === q ||
      x.name.toLowerCase() === q ||
      x.aliases.some((a) => a === q || a === h) ||
      host(x.site) === h ||
      (c !== '' && (compact(x.slug) === c || compact(x.name) === c)),
  );
  if (exact) return { kind: 'exact', merchant: exact };
  if (c.length < MIN_PARTIAL_LENGTH) return { kind: 'none' };
  const partial = merchants.filter((x) => [x.slug, x.name, ...x.aliases].some((k) => compact(k).includes(c)));
  if (partial.length === 1) return { kind: 'partial', merchant: partial[0] };
  if (partial.length > 1) return { kind: 'ambiguous', candidates: partial.slice(0, MAX_CANDIDATES).map((m) => m.name) };
  return { kind: 'none' };
}

/** The entry for an exact or single unambiguous partial match (a full URL works too), if any. */
export function matchMerchant(merchants, query) {
  const r = resolveMerchant(merchants, query);
  return r.kind === 'exact' || r.kind === 'partial' ? r.merchant : undefined;
}

function meta(d) {
  return {
    source: d.source,
    ...(d.source === 'snapshot' ? { snapshotAsOf: d.snapshotAsOf ?? SNAPSHOT_AS_OF, fallbackReason: d.reason } : {}),
    directoryUrl: DIRECTORY_URL,
    payWithUrl: PAY_WITH_URL,
  };
}

/** The `merchants` command payload, with or without --find. */
export function merchantsPayload(d, find) {
  if (find !== undefined) {
    const r = resolveMerchant(d.merchants, find);
    if (r.kind === 'exact' || r.kind === 'partial') {
      return {
        success: true,
        ...meta(d),
        query: find,
        found: true,
        matchType: r.kind,
        merchant: merchantView(r.merchant),
        notes: NO_EXTRA_ACCOUNT,
      };
    }
    if (r.kind === 'ambiguous') {
      return {
        success: true,
        ...meta(d),
        query: find,
        found: false,
        candidates: r.candidates,
        message: 'several services in the ROZO directory match; ask again with one of the candidates',
      };
    }
    return { success: true, ...meta(d), query: find, found: false, message: NOT_FOUND_MESSAGE };
  }
  const views = d.merchants.map((m) => merchantView(m, false));
  return {
    success: true,
    ...meta(d),
    count: views.length,
    howToPay: `payVia "cli": ${PAY_HERE_HOW_TO}. payVia "web_checkout": paid on the web page in each entry's howToPay.`,
    notes: NO_EXTRA_ACCOUNT,
    payableWithThisCli: views.filter((v) => v.payableWithThisCli),
    payOnWebCheckout: views.filter((v) => !v.payableWithThisCli),
  };
}
