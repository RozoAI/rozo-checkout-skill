/**
 * Gift card purchases (beta, by invitation) through the MPP Router purchase
 * API at https://apiserver.mpprouter.dev/v1.
 *
 *   GET  /v1/catalog                 search approved products
 *   GET  /v1/catalog/{product_id}    packages of one product
 *   POST /v1/quotes                  price one package for one payment source
 *   POST /v1/orders                  confirm a payable quote (Idempotency-Key)
 *   GET  /v1/orders, /v1/orders/{id} order status
 *
 * What this module never does:
 *   - it never sends funds; an order only returns payment instructions
 *   - it never calls the claim endpoints and never reads, prints or stores a
 *     card code; the original buyer claims in the browser with a Passkey
 *   - it never compares the deposit address with a supplier address: for a
 *     new order the receiver is the Intents deposit address the service
 *     returns in next_action.payment
 *
 * The buyer delegation credential (gb_live_...) is read from
 * ROZO_GIFT_BUYER_TOKEN or from ~/.rozo-checkout/gift-buyer-credential
 * (0600, dir 0700). It is never taken from argv or .env and never printed.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

import { SkillError, redact } from './output.mjs';
import { stateRoot, writeAtomic } from './state.mjs';
import { USER_AGENT, parseRetryAfter, MAX_RETRIES, MAX_TOTAL_WAIT_MS } from './http.mjs';
import { ATTRIBUTION_CLIENT } from './api.mjs';
import { CliError } from './cli-args.mjs';

/**
 * The only origin gift requests (and the buyer credential) ever go to. There
 * is deliberately no override: tests replace fetch instead.
 */
export const GIFT_ORIGIN = 'https://apiserver.mpprouter.dev';
export const GIFT_TOKEN_ENV = 'ROZO_GIFT_BUYER_TOKEN';

export const GIFT_CREDENTIAL_RE = /^gb_live_[A-Za-z0-9_-]{43}$/;
/** Server pattern for Idempotency-Key. */
export const GIFT_IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_-]{8,128}$/;
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const PRODUCT_ID_RE = /^[A-Za-z0-9._-]{1,100}$/;
export const PACKAGE_ID_RE = /^[A-Za-z0-9._<>&-]{1,160}$/;
export const COUNTRY_RE = /^[A-Z]{2}$/;
export const QUERY_MAX = 64;

const API_TIMEOUT_MS = 20_000;
const FALLBACK_BACKOFF_MS = [2_000, 4_000, 8_000];
const UPSTREAM_CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/;

/**
 * Keys that carry card material, removed at any depth. The order endpoints
 * never return them; if a response (success or error) ever did, they are
 * dropped before anything is printed or stored, so a card code can only ever
 * appear on the owner claim page.
 */
export const CARD_SECRET_KEYS = new Set([
  'pin',
  'card_code',
  'cardCode',
  'claim_code',
  'redemption_code',
  'redemptionCode',
  'redeem_code',
  'voucher_code',
  'ack_token',
  'secret',
]);
/** Whole objects that only ever hold delivered card material. */
const CARD_CONTAINER_KEYS = new Set(['delivery']);
/** A plain `code` under these keys is card material. */
const CODE_PARENT_KEYS = new Set(['delivery', 'claim']);

// ---------------------------------------------------------------------------
// Origin
// ---------------------------------------------------------------------------

/** The API origin: always the constant trusted origin. */
export function giftBase() {
  return GIFT_ORIGIN;
}

// ---------------------------------------------------------------------------
// Credential
// ---------------------------------------------------------------------------

function privateDir() {
  return process.env.ROZO_CHECKOUT_STATE_DIR ? path.dirname(stateRoot()) : path.join(os.homedir(), '.rozo-checkout');
}

export function giftCredentialPath() {
  return path.join(privateDir(), 'gift-buyer-credential');
}

/** gb_live_…WXYZ. Never more than the prefix and the last 4. */
export function maskGiftCredential(credential) {
  const s = String(credential ?? '');
  if (!GIFT_CREDENTIAL_RE.test(s)) return '<redacted>';
  return `gb_live_…${s.slice(-4)}`;
}

export function validateGiftCredential(raw) {
  const s = String(raw ?? '').trim();
  if (!GIFT_CREDENTIAL_RE.test(s)) {
    throw new SkillError(
      'CREDENTIAL_INVALID',
      'That is not a buyer credential (gb_live_ followed by 43 characters). Create one on the gift web page and pipe it in again.',
    );
  }
  return s;
}

function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    const st = fs.statSync(dir);
    if ((st.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
  }
}

/** Write the credential atomically at 0600. Replaces an existing one. */
export function saveGiftCredential(credential) {
  const value = validateGiftCredential(credential);
  const file = giftCredentialPath();
  const dir = path.dirname(file);
  ensurePrivateDir(dir);
  const tmp = path.join(dir, `.gift-buyer-credential.${crypto.randomBytes(6).toString('hex')}.tmp`);
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, `${JSON.stringify({ version: 1, credential: value, savedAt: new Date().toISOString() }, null, 2)}\n`, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // already gone
    }
    throw err;
  }
  return file;
}

/** Remove the stored credential. Returns true when a file was removed. */
export function deleteGiftCredential() {
  try {
    fs.unlinkSync(giftCredentialPath());
    return true;
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    throw err;
  }
}

/** The stored credential, or null when none. Refuses a file others can read. */
export function readStoredGiftCredential() {
  const file = giftCredentialPath();
  let st;
  try {
    st = fs.lstatSync(file);
  } catch {
    return null;
  }
  if (!st.isFile()) {
    throw new SkillError('CREDENTIAL_FILE_INVALID', `${file} is not a regular file; refusing to read it.`);
  }
  if (process.platform !== 'win32') {
    if ((st.mode & 0o077) !== 0) {
      throw new SkillError(
        'CREDENTIAL_FILE_PERMISSIONS',
        `${file} is readable by other users (mode ${(st.mode & 0o777).toString(8)}). Run: chmod 600 ${file}. Nothing was sent.`,
      );
    }
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
      throw new SkillError('CREDENTIAL_FILE_PERMISSIONS', `${file} is owned by another user; refusing to use it.`);
    }
  }
  let rec;
  try {
    rec = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new SkillError('CREDENTIAL_FILE_INVALID', `${file} is not a valid credential file. Run gift login again.`);
  }
  if (!rec || !GIFT_CREDENTIAL_RE.test(rec.credential || '')) {
    throw new SkillError('CREDENTIAL_FILE_INVALID', `${file} does not hold a valid credential. Run gift login again.`);
  }
  return rec.credential;
}

/**
 * The credential to send, if any: ROZO_GIFT_BUYER_TOKEN first, else the
 * stored file. { credential, source } with source 'env' | 'file' | null.
 */
export function resolveGiftCredential(env = process.env) {
  const fromEnv = env[GIFT_TOKEN_ENV];
  if (fromEnv !== undefined && fromEnv !== '') {
    if (!GIFT_CREDENTIAL_RE.test(String(fromEnv).trim())) {
      throw new SkillError('CREDENTIAL_INVALID', `${GIFT_TOKEN_ENV} is set but is not a buyer credential (gb_live_…). Nothing was sent.`);
    }
    return { credential: String(fromEnv).trim(), source: 'env' };
  }
  const stored = readStoredGiftCredential();
  return stored ? { credential: stored, source: 'file' } : { credential: null, source: null };
}

// ---------------------------------------------------------------------------
// Local records (no secrets in any of them)
// ---------------------------------------------------------------------------

function giftStateDir(kind) {
  return path.join(stateRoot(), 'gift', kind);
}

function recordFile(kind, id) {
  if (!UUID_RE.test(String(id || ''))) {
    throw new SkillError('BAD_VALUE', 'Refusing to build a state path from that id.');
  }
  return path.join(giftStateDir(kind), `${String(id).toLowerCase()}.json`);
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** The quote as last seen by this machine: status and terms only. */
export function saveQuoteRecord(quote) {
  if (!quote || !UUID_RE.test(String(quote.quote_id || ''))) return null;
  const rec = {
    quote_id: quote.quote_id,
    status: quote.status,
    product_id: quote.product_id ?? null,
    package_id: quote.package_id ?? null,
    total: quote.total ?? null,
    source: quote.source ?? null,
    expires_at: quote.expires_at ?? null,
    seenAt: new Date().toISOString(),
  };
  writeAtomic(recordFile('quotes', quote.quote_id), rec);
  return rec;
}

export function readQuoteRecord(quoteId) {
  return readJson(recordFile('quotes', quoteId));
}

/** Idempotency record for one quote: { quote_id, idempotencyKey, createdAt, order_id? }. */
export function readOrderKeyRecord(quoteId) {
  const rec = readJson(recordFile('order-keys', quoteId));
  return rec && GIFT_IDEMPOTENCY_KEY_RE.test(rec.idempotencyKey || '') ? rec : null;
}

/**
 * Create the record only if none exists: written to a private temp file,
 * then linked to its final name (exclusive, fails with EEXIST, never
 * replaces), then read back. Concurrent runs for one quote all end up with
 * the key that was linked first.
 */
function claimOrderKeyRecord(quoteId, record) {
  const file = recordFile('order-keys', quoteId);
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.${path.basename(file)}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.linkSync(tmp, file);
    const back = readOrderKeyRecord(quoteId);
    if (!back || back.idempotencyKey !== record.idempotencyKey) {
      throw new SkillError('STATE_UNREADABLE', `Could not read back ${file}; nothing was sent.`);
    }
    return { record: back, won: true };
  } catch (err) {
    if (err instanceof SkillError) throw err;
    if (err?.code !== 'EEXIST') throw err;
    const existing = readOrderKeyRecord(quoteId);
    if (existing) return { record: existing, won: false };
    throw new SkillError('STATE_UNREADABLE', `Could not read ${file}; remove it or pass --idempotency-key.`);
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // already gone
    }
  }
}

/**
 * The Idempotency-Key for an order on this quote, persisted BEFORE the
 * request goes out so a lost response is retried with the same key and can
 * never create a second order. A recorded key is never overwritten: an
 * explicit key that differs from it is refused (IDEMPOTENCY_KEY_MISMATCH).
 */
export function resolveOrderKey({ quoteId, explicit }) {
  const mismatch = (recorded) =>
    new CliError(
      'IDEMPOTENCY_KEY_MISMATCH',
      `Idempotency key ${recorded} is already recorded for quote ${quoteId}. Rerun without --idempotency-key, ` +
        `or with --idempotency-key ${recorded}. Nothing was sent.`,
    );
  const saved = readOrderKeyRecord(quoteId);
  if (saved) {
    if (explicit && explicit !== saved.idempotencyKey) throw mismatch(saved.idempotencyKey);
    return { key: saved.idempotencyKey, reused: true };
  }
  const { record, won } = claimOrderKeyRecord(quoteId, {
    quote_id: quoteId,
    idempotencyKey: explicit || crypto.randomUUID(),
    createdAt: new Date().toISOString(),
  });
  if (explicit && record.idempotencyKey !== explicit) throw mismatch(record.idempotencyKey);
  return { key: record.idempotencyKey, reused: !won };
}

export function noteOrderForQuote(quoteId, orderId) {
  const saved = readOrderKeyRecord(quoteId);
  if (!saved || !UUID_RE.test(String(orderId || ''))) return;
  if (saved.order_id === orderId) return;
  writeAtomic(recordFile('order-keys', quoteId), { ...saved, order_id: orderId });
}

// ---------------------------------------------------------------------------
// Response hygiene
// ---------------------------------------------------------------------------

/** Replace any gb_live_ token inside a server value. Nothing else changes. */
export function scrubCredential(value) {
  if (typeof value === 'string') return value.replace(/\bgb_(live|test)_[A-Za-z0-9_-]{8,}/g, 'gb_$1_<redacted>');
  if (Array.isArray(value)) return value.map(scrubCredential);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = scrubCredential(v);
    return out;
  }
  return value;
}

/**
 * Drop card material at any depth. Returns { value, dropped }.
 *
 *   - CARD_SECRET_KEYS (pin, card_code, claim_code, redemption_code,
 *     ack_token, secret, ...) and any `delivery` object: always removed.
 *   - a key named `code`: removed when its own object also holds a secret
 *     key, or when any ancestor key is `delivery` or `claim`; otherwise kept.
 *     The rule is purely local: no ancestor name (such as `error`) exempts
 *     it. So {error:{code:"X"}} or a product or currency code survives only
 *     because neither condition holds.
 */
export function stripCardMaterial(value) {
  let dropped = 0;
  const walk = (v, ctx) => {
    if (Array.isArray(v)) return v.map((x) => walk(x, ctx));
    if (v && typeof v === 'object') {
      const keys = Object.keys(v);
      const hasSecretSibling = keys.some((k) => CARD_SECRET_KEYS.has(k));
      const out = {};
      for (const k of keys) {
        if (CARD_SECRET_KEYS.has(k) || CARD_CONTAINER_KEYS.has(k)) {
          dropped += 1;
          continue;
        }
        if (k === 'code' && (hasSecretSibling || ctx.underClaim)) {
          dropped += 1;
          continue;
        }
        out[k] = walk(v[k], { underClaim: ctx.underClaim || CODE_PARENT_KEYS.has(k) });
      }
      return out;
    }
    return v;
  };
  return { value: walk(value, { underClaim: false }), dropped };
}

/** What a server body may become before it is shown: same fields, minus secrets. */
export function safeBody(body) {
  return stripCardMaterial(scrubCredential(body)).value;
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

export const GIFT_ERROR_MESSAGES = {
  UNAUTHENTICATED:
    'The buyer credential is missing, expired or revoked. Create a new one on the gift web page and run: rozo-checkout gift login',
  NOT_FOUND: 'Not found, or not visible to this buyer.',
  INPUT_REQUIRED: 'The service needs more or different input.',
  UNSUPPORTED_SOURCE: 'That payment chain and token are not accepted for this product.',
  IDEMPOTENCY_CONFLICT:
    'This idempotency key was already used for a different quote. Use the key saved for that quote, or a new key.',
  QUOTE_ALREADY_ORDERED: 'This quote was already ordered with other options. Check rozo-checkout gift orders.',
  REQUOTE_REQUIRED: 'This quote can no longer be ordered. Get a new quote with rozo-checkout gift quote.',
  ORDER_LIMIT_REACHED: 'The order limit for this buyer has been reached.',
  PURCHASE_PAUSED:
    'New gift purchases are paused right now. Nothing was created or paid. Existing orders keep their status and claim.',
  RATE_LIMITED: 'Rate limited by the service. Wait and rerun the same command.',
  GIFT_NOT_AVAILABLE:
    'Gift card purchases are not available yet (beta, by invitation). Nothing was created or paid.',
};

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * One API call. 429, and 503 that carries Retry-After, are retried up to
 * MAX_RETRIES times with the SAME headers (Idempotency-Key included), so a
 * retry can never become a second order.
 */
export async function giftApi(
  method,
  apiPath,
  { query, body, credential, idempotencyKey, fetchImpl = globalThis.fetch, sleep = defaultSleep } = {},
) {
  const base = giftBase();
  const qs = query ? new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString() : '';
  const url = `${base}${apiPath}${qs ? `?${qs}` : ''}`;
  const headers = {
    accept: 'application/json',
    'user-agent': USER_AGENT,
    'x-rozo-client': ATTRIBUTION_CLIENT,
    ...(credential ? { authorization: `Bearer ${credential}` } : {}),
    ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
    ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
  };
  const payload = body !== undefined ? JSON.stringify(body) : undefined;

  let retries = 0;
  let waitedMs = 0;
  for (;;) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
    let res;
    let text;
    try {
      res = await fetchImpl(url, { method, headers, body: payload, signal: controller.signal, redirect: 'error' });
      text = await res.text();
    } catch (err) {
      throw new SkillError(
        err?.name === 'AbortError' ? 'HTTP_TIMEOUT' : 'HTTP_UNREACHABLE',
        `${method} ${apiPath} got no answer: ${redact(err?.message || String(err))}`,
        { lostResponse: true },
      );
    } finally {
      clearTimeout(timer);
    }
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (res.ok) {
      if (json === null || typeof json !== 'object') {
        throw new SkillError('HTTP_BAD_JSON', 'The gift service returned a non-JSON body.', { httpStatus: res.status });
      }
      // Callers only ever see the filtered body; no field is read before this.
      return { status: res.status, json: safeBody(json) };
    }

    const hintMs = parseRetryAfter(res.headers?.get?.('retry-after'));
    const retryable = res.status === 429 || (res.status === 503 && hintMs !== null);
    if (retryable && retries < MAX_RETRIES) {
      const waitMs = hintMs ?? FALLBACK_BACKOFF_MS[retries];
      if (waitedMs + waitMs <= MAX_TOTAL_WAIT_MS) {
        retries += 1;
        waitedMs += waitMs;
        await sleep(waitMs);
        continue;
      }
    }
    throw giftError(res.status, json, { retryAfterMs: hintMs, retries });
  }
}

/**
 * Server fields an error may show. The body first goes through the same
 * card and credential filter as a success body; anything not listed here is
 * dropped (`error` itself becomes the error code).
 */
export const ERROR_FIELD_ALLOWLIST = ['reason', 'fields', 'allowed', 'retry_after', 'case_reason', 'order_id', 'quote_id', 'message'];
const ERROR_STRING_MAX = 500;

export function errorFields(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return {};
  const clean = safeBody(json);
  const out = {};
  for (const k of ERROR_FIELD_ALLOWLIST) {
    const v = clean[k];
    if (v === undefined || v === null) continue;
    if (k === 'fields') {
      if (Array.isArray(v)) out.fields = v.filter((f) => typeof f === 'string').map((f) => f.slice(0, 100)).slice(0, 20);
    } else if (k === 'allowed') {
      if (typeof v === 'object' && !Array.isArray(v)) out.allowed = v;
    } else if (typeof v === 'string') {
      out[k] = v.slice(0, ERROR_STRING_MAX);
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = v;
    }
  }
  return out;
}

/** Map a non-OK answer to a stable coded error. */
export function giftError(status, json, { retryAfterMs = null, retries = 0 } = {}) {
  // Filter first: the code, the reason and every printed field come only from
  // the filtered body, so card material can never become the error code.
  const clean = json && typeof json === 'object' && !Array.isArray(json) ? safeBody(json) : null;
  const raw = typeof clean?.error === 'string' ? clean.error : typeof clean?.error?.code === 'string' ? clean.error.code : null;
  const known = raw !== null && UPSTREAM_CODE_RE.test(raw);
  let code;
  if (known) code = raw;
  else if (status === 404) code = 'GIFT_NOT_AVAILABLE'; // the dark Worker answers a plain-text 404
  else if (status === 429) code = 'RATE_LIMITED';
  else code = 'UPSTREAM_ERROR';
  const details = { httpStatus: status, ...errorFields(clean) };
  if (retryAfterMs !== null) details.retryAfterSeconds = Math.ceil(retryAfterMs / 1000);
  if (retries) details.retries = retries;
  return new SkillError(code, GIFT_ERROR_MESSAGES[code] || `The gift service returned HTTP ${status}.`, details);
}
