/**
 * Gift card purchase commands (beta): the built dist CLI is run as a
 * subprocess with a fetch preload (test/fixtures/gift-fetch-preload.mjs), so
 * every request is answered from fixtures and nothing leaves the machine.
 * Both approved brands (US Netflix, US Steam) go through the same checks.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';

import { readFixture, fixturePath } from './helpers.mjs';
import { redact } from '../scripts/src/lib/output.mjs';
import { giftBase, giftError, safeBody, GIFT_CREDENTIAL_RE } from '../scripts/src/lib/gift.mjs';
import { parseGiftArgs } from '../scripts/src/gift.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const DIST_CLI = path.join(here, '..', 'scripts', 'dist', 'cli.js');
const PRELOAD = fixturePath('gift-fetch-preload.mjs');

const TOKEN = `gb_live_${'Q1w2E3r4T5y6U7i8O9p0A1s2D3f4G5h6J7k8L9z0X1c'}`; // 43 chars after the prefix
const TOKEN_TAIL = TOKEN.slice(8); // the secret part, never to appear in output
/** Variables an attacker might set to redirect gift requests. None may have any effect. */
const OVERRIDE_VARS = ['ROZO_GIFT_API_BASE', 'ROZO_GIFT_BASE', 'ROZO_GIFT_ORIGIN', 'ROZO_CHECKOUT_MPP_BASE', 'ROZO_CHECKOUT_AC_BASE', 'ROZO_CHECKOUT_X402_BASE', 'ROZO_CHECKOUT_INTENTS_BASE'];
const BRANDS = {
  netflix: readFixture('gift-netflix-usa.json'),
  steam: readFixture('gift-steam-usa.json'),
};

function sandbox() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rozo-gift-home-'));
  return {
    home,
    stateDir: path.join(home, '.rozo-checkout', 'state'),
    scenario: path.join(home, 'scenario.json'),
    log: path.join(home, 'calls.jsonl'),
  };
}

function setRoutes(box, routes) {
  fs.writeFileSync(box.scenario, JSON.stringify({ routes }));
}

function calls(box) {
  if (!fs.existsSync(box.log)) return [];
  return fs.readFileSync(box.log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

function walk(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p) : [p];
  });
}

/** Run the bundled CLI. Every run is checked for a leaked credential. */
function runGift(args, { box, input, env = {}, preload = true } = {}) {
  const childEnv = {
    ...process.env,
    HOME: box.home,
    USERPROFILE: box.home,
    ROZO_CHECKOUT_STATE_DIR: box.stateDir,
    NO_COLOR: '1',
    ROZO_CHECKOUT_ANON_ID: 'off',
    TEST_GIFT_SCENARIO: box.scenario,
    TEST_GIFT_LOG: box.log,
    ...env,
  };
  delete childEnv.ROZO_GIFT_BUYER_TOKEN;
  delete childEnv.ROZO_GIFT_API_BASE;
  Object.assign(childEnv, env);
  const argv = [...(preload ? ['--import', PRELOAD] : []), DIST_CLI, 'gift', ...args];
  assert.ok(!argv.join(' ').includes(TOKEN_TAIL), 'the credential is never on a command line');
  return new Promise((resolve) => {
    const child = execFile(process.execPath, argv, { cwd: box.home, env: childEnv }, (e, stdout, stderr) => {
      assert.ok(!stdout.includes(TOKEN_TAIL), 'credential leaked to stdout');
      assert.ok(!stderr.includes(TOKEN_TAIL), 'credential leaked to stderr');
      let json = null;
      try {
        json = JSON.parse(stdout);
      } catch {
        json = null;
      }
      resolve({ code: e ? e.code ?? 1 : 0, stdout, stderr, json });
    });
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

const credFile = (box) => path.join(box.home, '.rozo-checkout', 'gift-buyer-credential');

function writeCredential(box) {
  fs.mkdirSync(path.dirname(credFile(box)), { recursive: true, mode: 0o700 });
  fs.writeFileSync(credFile(box), JSON.stringify({ version: 1, credential: TOKEN }), { mode: 0o600 });
  fs.chmodSync(credFile(box), 0o600);
}

function loggedIn(routes) {
  const box = sandbox();
  writeCredential(box);
  setRoutes(box, routes);
  return box;
}

const ok = (body, status = 200, headers) => ({ status, body, ...(headers ? { headers } : {}) });
const err = (status, body, headers) => ({ status, body, ...(headers ? { headers } : {}) });

// ---------------------------------------------------------------------------
// Unit
// ---------------------------------------------------------------------------

test('unit: the fixture credential has the server shape; redact masks it everywhere', () => {
  assert.match(TOKEN, GIFT_CREDENTIAL_RE);
  assert.equal(redact(`Authorization: Bearer ${TOKEN}`).includes(TOKEN_TAIL), false);
  assert.equal(redact(`token ${TOKEN}`).includes(TOKEN_TAIL), false);
});

test('unit: the origin is a constant; no environment variable can change it', () => {
  const saved = { ...process.env };
  try {
    for (const k of OVERRIDE_VARS) process.env[k] = 'http://127.0.0.1:1';
    assert.equal(giftBase(), 'https://apiserver.mpprouter.dev');
  } finally {
    for (const k of OVERRIDE_VARS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

test('unit: error mapping is stable; a plain-text 404 is the dark API', () => {
  assert.equal(giftError(404, null).code, 'GIFT_NOT_AVAILABLE');
  assert.equal(giftError(404, { error: 'NOT_FOUND' }).code, 'NOT_FOUND');
  assert.equal(giftError(401, { error: 'UNAUTHENTICATED' }).code, 'UNAUTHENTICATED');
  const e = giftError(422, { error: 'INPUT_REQUIRED', fields: ['package_id'], allowed: { package_id: ['netflix-usa<&>30'] } });
  assert.deepEqual([e.code, e.details.fields, e.details.allowed], ['INPUT_REQUIRED', ['package_id'], { package_id: ['netflix-usa<&>30'] }]);
  assert.equal(giftError(409, { error: 'REQUOTE_REQUIRED', reason: 'quote_expired' }).details.reason, 'quote_expired');
  assert.equal(giftError(503, { error: 'PURCHASE_PAUSED', reason: 'funder_send_off' }).code, 'PURCHASE_PAUSED');
  assert.equal(giftError(429, null, { retryAfterMs: 30_000 }).details.retryAfterSeconds, 30);
  const generic = giftError(500, { error: 'not a code <script>' });
  assert.deepEqual([generic.code, generic.details.httpStatus], ['UPSTREAM_ERROR', 500]);
  // The code is derived only from the filtered body.
  const carded = giftError(422, { error: { code: 'CARD_ABCD_1234', pin: '9876' } });
  assert.deepEqual([carded.code, carded.details.httpStatus], ['UPSTREAM_ERROR', 422]);
  assert.equal(JSON.stringify(carded.details).includes('CARD_ABCD_1234'), false);
  assert.equal(giftError(409, { error: { code: 'QUOTE_EXPIRED' } }).code, 'QUOTE_EXPIRED');
  assert.equal(giftError(404, { error: { code: 'CARD_ABCD_1234', pin: '1' } }).code, 'GIFT_NOT_AVAILABLE');
});

test('unit: server bodies pass through unchanged except card material and credentials', () => {
  for (const b of Object.values(BRANDS)) {
    for (const o of Object.values(b.orders)) assert.deepEqual(safeBody(o), o);
    assert.deepEqual(safeBody(b.product), b.product);
    assert.deepEqual(safeBody(b.quotePayable), b.quotePayable);
  }
  const tainted = { ...BRANDS.netflix.orders.ready_to_claim, note: TOKEN, delivery: { code: 'NFLX-SECRET-CODE', pin: '9999' } };
  const clean = safeBody(tainted);
  assert.equal('delivery' in clean, false, 'any delivery object is removed');
  assert.equal(JSON.stringify(clean).includes(TOKEN_TAIL), false);
});

test('unit: the card filter removes secrets but keeps error codes, product codes and currency codes', () => {
  assert.deepEqual(safeBody({ error: { code: 'X', message: 'm' } }), { error: { code: 'X', message: 'm' } });
  assert.deepEqual(safeBody({ code: 'X' }), { code: 'X' });
  assert.deepEqual(safeBody({ product: { code: 'STEAM_US', currency: { code: 'USD' } } }), { product: { code: 'STEAM_US', currency: { code: 'USD' } } });
  assert.deepEqual(safeBody({ items: [{ code: 'ABCD', pin: '1' }, { code: 'STEAM_US' }] }), { items: [{}, { code: 'STEAM_US' }] });
  assert.deepEqual(safeBody({ card: { code: 'ABCD', pin: '1', brand: 'Steam' } }), { card: { brand: 'Steam' } });
  assert.deepEqual(safeBody({ claim: { code: 'ABCD', expires_at: 't' } }), { claim: { expires_at: 't' } });
  assert.deepEqual(safeBody({ claim: { inner: { code: 'ABCD' } } }), { claim: { inner: {} } });
  assert.deepEqual(safeBody({ deep: [{ delivery: { code: 'A' } }] }), { deep: [{}] });
  for (const k of ['pin', 'card_code', 'claim_code', 'redemption_code', 'ack_token', 'secret']) {
    assert.deepEqual(safeBody({ a: { b: { [k]: 'S', keep: 1 } } }), { a: { b: { keep: 1 } } }, k);
  }
  // No exemption by ancestor name: an `error` object is filtered like any other.
  assert.deepEqual(safeBody({ error: { code: 'X', pin: '1' } }), { error: {} });
  assert.deepEqual(safeBody({ error: { claim: { code: 'CARD-ABCD-1234', pin: '9876' } } }), { error: { claim: {} } });
  assert.deepEqual(safeBody({ error: { claim: { code: 'CARD-ABCD-1234' } } }), { error: { claim: {} } });
  assert.deepEqual(safeBody({ error: { nested: { code: 'Y', note: 'n' } } }), { error: { nested: { code: 'Y', note: 'n' } } });
});

test('unit: error details keep only allowlisted, filtered server fields', () => {
  const e = giftError(422, {
    error: 'INPUT_REQUIRED',
    fields: ['package_id'],
    allowed: { pin: '123456', redemption_code: 'ABCD-EFGH', package_id: ['steam-usa<&>20'] },
    message: 'pick a package',
    debug: 'internal trace',
    code: 'SECRET-CODE',
    pin: '999999',
    order_id: '858bf78f-f8c3-4d0c-88bd-3e63dda8a569',
  });
  assert.deepEqual(e.details, {
    httpStatus: 422,
    fields: ['package_id'],
    allowed: { package_id: ['steam-usa<&>20'] },
    order_id: '858bf78f-f8c3-4d0c-88bd-3e63dda8a569',
    message: 'pick a package',
  });
});

test('unit: argument parsing', () => {
  assert.deepEqual(parseGiftArgs(['gift', 'search', '--query', 'netflix', '--country', 'us']), { sub: 'search', json: false, query: 'netflix', country: 'US' });
  const q = parseGiftArgs(['gift', 'quote', '--product', 'steam-usa', '--package', 'steam-usa<&>20', '--chain', 'stellar', '--token', 'usdc', '--json']);
  assert.deepEqual([q.chainId, q.tokenSymbol, q.packageId, q.json], ['1500', 'USDC', 'steam-usa<&>20', true]);
  assert.throws(() => parseGiftArgs(['gift', 'quote', '--product', 'x']), { code: 'MISSING_VALUE' });
  assert.throws(() => parseGiftArgs(['gift', 'buy', '--quote', 'not-a-uuid']), { code: 'BAD_VALUE' });
  assert.throws(() => parseGiftArgs(['gift', 'buy', '--quote', BRANDS.netflix.quotePayable.quote_id, '--idempotency-key', 'bad key!']), { code: 'BAD_IDEMPOTENCY_KEY' });
  assert.throws(() => parseGiftArgs(['gift', 'reveal', 'x']), { code: 'UNKNOWN_COMMAND' });
  assert.throws(() => parseGiftArgs(['gift', 'status', '--quote', BRANDS.netflix.quotePayable.quote_id]), { code: 'UNKNOWN_FLAG' });
  assert.throws(() => parseGiftArgs(['gift', 'login', TOKEN]), { code: 'CREDENTIAL_IN_ARGV' });
});

// ---------------------------------------------------------------------------
// Credential: login / whoami / logout
// ---------------------------------------------------------------------------

test('login from stdin verifies with GET /v1/orders, stores 0600; whoami and logout never print it', async () => {
  const box = sandbox();
  setRoutes(box, { 'GET /v1/orders': [ok({ orders: [] })] });
  const r = await runGift(['login', '--json'], { box, input: `${TOKEN}\n` });
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.command, 'gift login');
  assert.equal(r.json.data.verified, true);
  assert.equal(r.json.data.credentialMasked, `gb_live_…${TOKEN.slice(-4)}`);
  const c = calls(box);
  assert.equal(c.length, 1);
  assert.equal(c[0].headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(fs.statSync(credFile(box)).mode & 0o777, 0o600);
  assert.equal(JSON.parse(fs.readFileSync(credFile(box), 'utf8')).credential, TOKEN);

  const who = await runGift(['whoami', '--json'], { box });
  assert.equal(who.code, 0);
  assert.deepEqual([who.json.data.loggedIn, who.json.data.source, who.json.data.stored], [true, 'file', true]);
  const whoHuman = await runGift(['whoami'], { box });
  assert.match(whoHuman.stdout, /Buyer credential gb_live_…/);

  const out = await runGift(['logout', '--json'], { box });
  assert.equal(out.json.data.removed, true);
  assert.equal(fs.existsSync(credFile(box)), false);
  const after = await runGift(['whoami', '--json'], { box });
  assert.equal(after.json.data.loggedIn, false);
  assert.equal(calls(box).length, 1, 'whoami and logout make no request');
});

test('login: refused from argv; --token-file works; a bad prefix or a 401 stores nothing', async () => {
  const box = sandbox();
  setRoutes(box, { 'GET /v1/orders': [err(401, { error: 'UNAUTHENTICATED' })] });

  // argv: refused before anything is read or sent. (The child argv here holds
  // only a fake prefix-shaped string; the real fixture token never goes there.)
  const argv = await runGift(['login', 'gb_live_notarealtokenvalue', '--json'], { box });
  assert.equal(argv.code, 2);
  assert.equal(argv.json.error.code, 'CREDENTIAL_IN_ARGV');
  assert.equal(argv.stdout.includes('notarealtokenvalue'), false);

  const bad = await runGift(['login', '--json'], { box, input: 'ac_live_wrongprefix' });
  assert.equal(bad.code, 1);
  assert.equal(bad.json.error.code, 'CREDENTIAL_INVALID');
  assert.equal(calls(box).length, 0);

  const file = path.join(box.home, 'token.txt');
  fs.writeFileSync(file, `${TOKEN}\n`, { mode: 0o600 });
  const refused = await runGift(['login', '--token-file', file, '--json'], { box });
  assert.equal(refused.code, 1);
  assert.equal(refused.json.error.code, 'UNAUTHENTICATED');
  assert.equal(fs.existsSync(credFile(box)), false, 'a refused credential is never stored');

  setRoutes(box, { 'GET /v1/orders': [ok({ orders: [BRANDS.steam.orders.awaiting_funds] })] });
  const good = await runGift(['login', '--token-file', file], { box });
  assert.equal(good.code, 0, good.stdout);
  assert.match(good.stdout, /Saved buyer credential gb_live_…/);
  assert.equal(fs.statSync(credFile(box)).mode & 0o777, 0o600);
});

test('ROZO_GIFT_BUYER_TOKEN overrides the stored credential; a malformed one is refused before sending', async () => {
  const box = sandbox();
  setRoutes(box, { 'GET /v1/orders': [ok({ orders: [] })] });
  const r = await runGift(['orders', '--json'], { box, env: { ROZO_GIFT_BUYER_TOKEN: TOKEN } });
  assert.equal(r.code, 0);
  assert.equal(calls(box)[0].headers.authorization, `Bearer ${TOKEN}`);
  const who = await runGift(['whoami', '--json'], { box, env: { ROZO_GIFT_BUYER_TOKEN: TOKEN } });
  assert.deepEqual([who.json.data.loggedIn, who.json.data.source, who.json.data.stored], [true, 'env', false]);
  const bad = await runGift(['orders', '--json'], { box, env: { ROZO_GIFT_BUYER_TOKEN: 'nope' } });
  assert.equal(bad.json.error.code, 'CREDENTIAL_INVALID');
  assert.equal(calls(box).length, 1);
});

test('quote, buy, status and orders without a credential stop locally with UNAUTHENTICATED', async () => {
  const box = sandbox();
  setRoutes(box, {});
  const q = BRANDS.netflix.quotePayable;
  for (const args of [
    ['quote', '--product', 'netflix-usa', '--package', 'netflix-usa<&>30', '--chain', '8453', '--token', 'USDC'],
    ['buy', '--quote', q.quote_id],
    ['status', BRANDS.netflix.orders.awaiting_funds.order_id],
    ['orders'],
  ]) {
    const r = await runGift([...args, '--json'], { box });
    assert.equal(r.code, 1, args[0]);
    assert.equal(r.json.error.code, 'UNAUTHENTICATED');
  }
  assert.equal(calls(box).length, 0);
});

// ---------------------------------------------------------------------------
// Origin
// ---------------------------------------------------------------------------

test('ROZO_GIFT_API_BASE and similar variables have no effect: every request goes to the constant origin', async () => {
  // A local listener an attacker could have started. It must never be reached,
  // neither with the stored credential nor during login.
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url, auth: req.headers.authorization });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ orders: [] }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const local = `http://127.0.0.1:${server.address().port}`;
    const b = BRANDS.netflix;
    for (const value of [local, 'http://localhost:1', 'https://evil.example']) {
      const env = Object.fromEntries(OVERRIDE_VARS.map((k) => [k, value]));
      const box = sandbox();
      setRoutes(box, {
        'GET /v1/orders': [ok({ orders: [] })],
        'GET /v1/catalog': [ok({ items: [b.catalogItem] })],
        'POST /v1/quotes': [ok(b.quotePayable)],
        'POST /v1/orders': [ok(b.orders.awaiting_funds, 201)],
      });
      const login = await runGift(['login', '--json'], { box, env, input: TOKEN });
      assert.equal(login.code, 0, login.stdout);
      for (const args of [['orders'], ['search'], ['quote', '--product', 'netflix-usa', '--package', 'netflix-usa<&>30', '--chain', '8453', '--token', 'USDC'], ['buy', '--quote', b.quotePayable.quote_id]]) {
        const r = await runGift([...args, '--json'], { box, env });
        assert.equal(r.code, 0, `${value} ${args[0]}: ${r.stdout}`);
      }
      const urls = calls(box).map((c) => c.url);
      assert.equal(urls.length, 5);
      for (const u of urls) assert.ok(u.startsWith('https://apiserver.mpprouter.dev/v1/'), u);
    }
    assert.deepEqual(seen, [], 'the local listener never received a request');
  } finally {
    server.close();
  }
});

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

test('search passes query and country, works anonymously, and returns the server body unchanged', async () => {
  const box = sandbox();
  const n = BRANDS.netflix.catalogItem;
  const s = BRANDS.steam.catalogItem;
  setRoutes(box, {
    'GET /v1/catalog?query=netflix&country=US': [ok({ items: [n] })],
    'GET /v1/catalog?query=steam&country=US': [ok({ items: [s] })],
    'GET /v1/catalog': [ok({ items: [n, { ...s, purchase_status: 'browse_only' }] })],
  });
  const netflix = await runGift(['search', '--query', 'netflix', '--country', 'us', '--json'], { box });
  assert.equal(netflix.code, 0);
  assert.deepEqual(netflix.json, { success: true, command: 'gift search', data: { items: [n] } });
  const steam = await runGift(['search', '--query', 'steam', '--country', 'US', '--json'], { box });
  assert.deepEqual(steam.json.data, { items: [s] });
  const all = await runGift(['search'], { box });
  assert.match(all.stdout, /netflix-usa\s+Netflix\s+US USD\s+buyable/);
  assert.match(all.stdout, /steam-usa\s+Steam\s+US USD\s+browse_only/);
  for (const c of calls(box)) assert.equal(c.headers.authorization, undefined, 'no credential stored, none sent');
});

test('search sends the bearer when logged in; a 401 from a private catalog says to log in', async () => {
  const box = loggedIn({ 'GET /v1/catalog': [err(401, { error: 'UNAUTHENTICATED' })] });
  const r = await runGift(['search', '--json'], { box });
  assert.equal(r.code, 1);
  assert.equal(r.json.error.code, 'UNAUTHENTICATED');
  assert.match(r.json.error.message, /gift login/);
  assert.equal(calls(box)[0].headers.authorization, `Bearer ${TOKEN}`);
});

for (const [name, b] of Object.entries(BRANDS)) {
  test(`product detail (${name}): packages with package_id and face amounts`, async () => {
    const box = loggedIn({ [`GET /v1/catalog/${b.product.product_id}`]: [ok(b.product)] });
    const r = await runGift(['product', b.product.product_id, '--json'], { box });
    assert.equal(r.code, 0);
    assert.deepEqual(r.json.data, b.product);
    const h = await runGift(['product', b.product.product_id], { box });
    for (const p of b.product.packages) assert.ok(h.stdout.includes(`${p.package_id}`) && h.stdout.includes(`${p.face_amount} USD`), p.package_id);
    assert.match(h.stdout, /USDC on Base \(8453\)/);
  });
}

test('an unknown product is NOT_FOUND (JSON 404), distinct from the dark API', async () => {
  const box = loggedIn({ 'GET /v1/catalog/amazon-de': [err(404, { error: 'NOT_FOUND' })] });
  const r = await runGift(['product', 'amazon-de', '--json'], { box });
  assert.equal(r.json.error.code, 'NOT_FOUND');
});

// ---------------------------------------------------------------------------
// Quote
// ---------------------------------------------------------------------------

for (const [name, b] of Object.entries(BRANDS)) {
  test(`quote payable (${name}): request body, unchanged data, all amounts shown`, async () => {
    const box = loggedIn({ 'POST /v1/quotes': [ok(b.quotePayable)] });
    const req = b.quoteRequest;
    const args = ['quote', '--product', req.product_id, '--package', req.package_id, '--chain', req.source.chainId, '--token', req.source.tokenSymbol];
    const r = await runGift([...args, '--json'], { box });
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual(r.json, { success: true, command: 'gift quote', data: b.quotePayable });
    assert.deepEqual(calls(box)[0].body, req);
    assert.equal(calls(box)[0].headers.authorization, `Bearer ${TOKEN}`);
    const h = await runGift(args, { box });
    const q = b.quotePayable;
    for (const line of [
      /Quote\s+payable/,
      new RegExp(`Face\\s+${q.face.amount} USD`),
      new RegExp(`Supplier\\s+${q.supplier.amount} USDC`),
      new RegExp(`Fee\\s+${q.service_fee.amount} USDC \\(1% service fee\\)`),
      new RegExp(`Total\\s+${q.total.amount} USDC`),
      /Expires\s+2026-12-08T10:15:00.000Z/,
      new RegExp(`gift buy --quote ${q.quote_id}`),
    ]) assert.match(h.stdout, line);
    assert.match(h.stdout, name === 'steam' ? /USDC on Stellar \(1500\)/ : /USDC on Base \(8453\)/);
  });
}

test('an indicative quote is shown as such and can never be ordered', async () => {
  const box = loggedIn({
    'POST /v1/quotes': [ok(BRANDS.netflix.quoteIndicative), ok(BRANDS.steam.quoteIndicative)],
    'POST /v1/orders': [ok(BRANDS.steam.orders.awaiting_funds, 201)],
  });
  const n = await runGift(['quote', '--product', 'netflix-usa', '--package', 'netflix-usa<&>30', '--chain', 'base', '--token', 'USDC'], { box });
  assert.equal(n.code, 0);
  assert.match(n.stdout, /Quote\s+indicative\s+\(purchase_paused\)/);
  assert.match(n.stdout, /cannot be ordered/);
  assert.equal(/gift buy --quote/.test(n.stdout), false);

  const s = await runGift(['quote', '--product', 'steam-usa', '--package', 'steam-usa<&>20', '--chain', '1500', '--token', 'USDC', '--json'], { box });
  assert.equal(s.json.data.status, 'indicative');
  const buy = await runGift(['buy', '--quote', BRANDS.steam.quoteIndicative.quote_id, '--json'], { box });
  assert.equal(buy.code, 1);
  assert.equal(buy.json.error.code, 'QUOTE_INDICATIVE');
  assert.equal(calls(box).filter((c) => c.key === 'POST /v1/orders').length, 0, 'no order request for an indicative quote');
});

test('unsupported source and missing input surface the allowed values and fields', async () => {
  const allowed = { source: [{ chainId: '8453', tokenSymbol: 'USDC' }, { chainId: '1500', tokenSymbol: 'USDC' }] };
  const box = loggedIn({
    'POST /v1/quotes': [err(422, { error: 'UNSUPPORTED_SOURCE', fields: ['source'], allowed }), err(422, { error: 'INPUT_REQUIRED', fields: ['package_id'], allowed: { package_id: ['steam-usa<&>20', 'steam-usa<&>30'] } })],
  });
  const r = await runGift(['quote', '--product', 'steam-usa', '--package', 'steam-usa<&>20', '--chain', 'polygon', '--token', 'USDT', '--json'], { box });
  assert.equal(r.code, 1);
  assert.equal(r.json.error.code, 'UNSUPPORTED_SOURCE');
  assert.deepEqual(r.json.error.details.allowed, allowed);
  assert.deepEqual(r.json.error.details.fields, ['source']);
  const h = await runGift(['quote', '--product', 'steam-usa', '--package', 'steam-usa<&>99', '--chain', '8453', '--token', 'USDC'], { box });
  assert.match(h.stdout, /INPUT_REQUIRED/);
  assert.match(h.stdout, /fields: package_id/);
  assert.match(h.stdout, /allowed package_id: steam-usa<&>20, steam-usa<&>30/);
});

// ---------------------------------------------------------------------------
// Buy
// ---------------------------------------------------------------------------

function keyFile(box, quoteId) {
  return path.join(box.stateDir, 'gift', 'order-keys', `${quoteId}.json`);
}

for (const [name, b] of Object.entries(BRANDS)) {
  test(`buy (${name}): key persisted before sending; a lost answer is retried with the same key and shows the same order`, async () => {
    const order = b.orders.awaiting_funds;
    const box = loggedIn({ 'POST /v1/quotes': [ok(b.quotePayable)], 'POST /v1/orders': [{ lost: true }, ok(order, 200)] });
    const req = b.quoteRequest;
    await runGift(['quote', '--product', req.product_id, '--package', req.package_id, '--chain', req.source.chainId, '--token', req.source.tokenSymbol], { box });
    const qid = b.quotePayable.quote_id;

    const first = await runGift(['buy', '--quote', qid, '--json'], { box });
    assert.equal(first.code, 1);
    assert.equal(first.json.error.code, 'HTTP_UNREACHABLE');
    assert.match(first.json.error.message, /may have been created\. Rerun the same command/);
    const saved = JSON.parse(fs.readFileSync(keyFile(box, qid), 'utf8'));
    assert.equal(fs.statSync(keyFile(box, qid)).mode & 0o777, 0o600);
    const firstCall = calls(box).find((c) => c.key === 'POST /v1/orders');
    assert.equal(firstCall.headers['idempotency-key'], saved.idempotencyKey, 'the key on disk is the key that was sent');
    assert.equal(first.json.error.details.idempotencyKey, saved.idempotencyKey);
    assert.deepEqual(firstCall.body, { quote_id: qid, payment_method: 'wallet', delivery: { channel: 'chat' } });

    const second = await runGift(['buy', '--quote', qid, '--json'], { box });
    assert.equal(second.code, 0, second.stdout);
    const orderCalls = calls(box).filter((c) => c.key === 'POST /v1/orders');
    assert.equal(orderCalls.length, 2);
    assert.equal(orderCalls[1].headers['idempotency-key'], saved.idempotencyKey, 'same key on the retry');
    assert.deepEqual(second.json, {
      success: true,
      command: 'gift buy',
      httpStatus: 200,
      idempotencyKey: saved.idempotencyKey,
      idempotencyKeyReused: true,
      data: order,
    });
    assert.equal(JSON.parse(fs.readFileSync(keyFile(box, qid), 'utf8')).order_id, order.order_id);

    // Human output: the four stages and the exact payment instruction, from next_action.payment only.
    const h = await runGift(['buy', '--quote', qid], { box });
    const p = order.next_action.payment;
    assert.match(h.stdout, /Existing order for this quote/);
    assert.ok(h.stdout.includes(`Order     ${order.order_id}`));
    for (const stage of [/Payment received\s+not yet/, /Payout started\s+no/, /Payout completed\s+no/, /Supplier settlement\s+none/, /Fulfillment\s+pending/]) assert.match(h.stdout, stage);
    assert.ok(h.stdout.includes(`Amount    ${p.amount} ${p.tokenSymbol}`));
    assert.ok(h.stdout.includes(`(chainId ${p.chainId})`));
    assert.ok(h.stdout.includes(`contract ${p.tokenAddress}`));
    assert.ok(h.stdout.includes(`Address   ${p.receiverAddress}`));
    assert.ok(h.stdout.includes(`Pay by    ${order.next_action.pay_by}`));
    if (p.memo) assert.ok(h.stdout.includes(`Memo      ${p.memo}  (required)`));
    else assert.equal(/Memo/.test(h.stdout), false);
    assert.match(h.stdout, /does not send funds/);
    // Nothing derived from other fields: the order total is not offered as the amount to pay.
    assert.equal(h.stdout.includes(`Amount    ${order.total.amount}`), false);
  });
}

test('buy retries 429 in process with the same key (Retry-After honoured)', async () => {
  const b = BRANDS.netflix;
  const box = loggedIn({ 'POST /v1/orders': [err(429, { error: 'RATE_LIMITED' }, { 'retry-after': '0' }), ok(b.orders.awaiting_funds, 201)] });
  const r = await runGift(['buy', '--quote', b.quotePayable.quote_id, '--json'], { box });
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.httpStatus, 201);
  const keys = calls(box).map((c) => c.headers['idempotency-key']);
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1]);
  assert.match(keys[0], /^[0-9a-f-]{36}$/);
});

test('buy surfaces an exhausted rate limit as RATE_LIMITED with retryAfterSeconds', async () => {
  const box = loggedIn({ 'POST /v1/orders': [err(429, { error: 'RATE_LIMITED' }, { 'retry-after': '600' })] });
  const r = await runGift(['buy', '--quote', BRANDS.netflix.quotePayable.quote_id, '--json'], { box });
  assert.equal(r.json.error.code, 'RATE_LIMITED');
  assert.equal(r.json.error.details.retryAfterSeconds, 600);
  assert.equal(calls(box).length, 1, 'a wait longer than the budget is not slept');
});

test('the same key on a different quote is an IDEMPOTENCY_CONFLICT; an ordered quote is QUOTE_ALREADY_ORDERED', async () => {
  const box = loggedIn({
    'POST /v1/orders': [err(409, { error: 'IDEMPOTENCY_CONFLICT' }), err(409, { error: 'QUOTE_ALREADY_ORDERED' })],
  });
  const r = await runGift(['buy', '--quote', BRANDS.steam.quotePayable.quote_id, '--idempotency-key', 'same-key-0001', '--json'], { box });
  assert.equal(r.code, 1);
  assert.equal(r.json.error.code, 'IDEMPOTENCY_CONFLICT');
  assert.equal(r.json.error.details.idempotencyKey, 'same-key-0001');
  assert.equal(calls(box)[0].headers['idempotency-key'], 'same-key-0001');
  const r2 = await runGift(['buy', '--quote', BRANDS.netflix.quotePayable.quote_id], { box });
  assert.match(r2.stdout, /QUOTE_ALREADY_ORDERED/);
});

test('an expired quote asks for a new quote (REQUOTE_REQUIRED, reason kept)', async () => {
  const box = loggedIn({ 'POST /v1/orders': [err(409, { error: 'REQUOTE_REQUIRED', reason: 'quote_expired' })] });
  const r = await runGift(['buy', '--quote', BRANDS.netflix.quotePayable.quote_id, '--json'], { box });
  assert.equal(r.json.error.code, 'REQUOTE_REQUIRED');
  assert.equal(r.json.error.details.reason, 'quote_expired');
  assert.match(r.json.error.message, /gift quote/);
});

test('paused purchases (503 PURCHASE_PAUSED) and the dark API (plain 404) are clear, stable codes', async () => {
  const box = loggedIn({ 'POST /v1/orders': [err(503, { error: 'PURCHASE_PAUSED', reason: 'funder_send_off' })] });
  const paused = await runGift(['buy', '--quote', BRANDS.steam.quotePayable.quote_id, '--json'], { box });
  assert.equal(paused.json.error.code, 'PURCHASE_PAUSED');
  assert.equal(paused.json.error.details.reason, 'funder_send_off');
  assert.equal(calls(box).length, 1, 'a 503 without Retry-After is not retried');

  const dark = sandbox();
  setRoutes(dark, {}); // every path answers the Worker's text 404
  for (const args of [['search'], ['product', 'netflix-usa']]) {
    const r = await runGift([...args, '--json'], { box: dark });
    assert.equal(r.code, 1);
    assert.equal(r.json.error.code, 'GIFT_NOT_AVAILABLE');
    assert.match(r.json.error.message, /not available yet/);
  }
  writeCredential(dark);
  const buy = await runGift(['buy', '--quote', BRANDS.netflix.quotePayable.quote_id], { box: dark });
  assert.match(buy.stdout, /GIFT_NOT_AVAILABLE/);
  const login = await runGift(['login', '--json'], { box: dark, input: TOKEN });
  assert.equal(login.json.error.code, 'GIFT_NOT_AVAILABLE');
});

test('payment instructions pointing at a compromised wallet are withheld', async () => {
  const o = structuredClone(BRANDS.netflix.orders.awaiting_funds);
  o.next_action.payment.receiverAddress = '0x5772FBe7a7817ef7F586215CA8b23b8dD22C8897';
  const box = loggedIn({ 'POST /v1/orders': [ok(o, 201)], [`GET /v1/orders/${o.order_id}`]: [ok(o)] });
  for (const args of [['buy', '--quote', BRANDS.netflix.quotePayable.quote_id], ['status', o.order_id]]) {
    const r = await runGift([...args, '--json'], { box });
    assert.equal(r.code, 1, args[0]);
    assert.equal(r.json.error.code, 'BLACKLIST_HIT');
    assert.equal(r.stdout.toLowerCase().includes('0x5772fbe7a7817ef7f586215ca8b23b8dd22c8897'), false);
  }
});

// ---------------------------------------------------------------------------
// Status and orders
// ---------------------------------------------------------------------------

const STAGE_EXPECT = {
  awaiting_funds: [/Payment received\s+not yet/, /Payout started\s+no/, /Payout completed\s+no/, /Supplier settlement\s+none/, /Fulfillment\s+pending/, /Pay exactly:/],
  payment_received: [/Payment received\s+yes \(\d+\.\d+ USDC\)/, /Payout started\s+no/, /Payout completed\s+no/, /Supplier settlement\s+none/, /Fulfillment\s+processing/, /check again in 15s/],
  payout_started: [/Payment received\s+yes/, /Payout started\s+yes/, /Payout completed\s+no/, /Supplier settlement\s+none/, /Fulfillment\s+processing/],
  supplier_paying: [/Payout started\s+yes/, /Payout completed\s+yes\s+tx 0x1{64}/, /Supplier settlement\s+(paying|unknown)/, /Fulfillment\s+processing/],
  ready_to_claim: [/Payout completed\s+yes/, /Supplier settlement\s+paid/, /Fulfillment\s+ready_to_claim/, /Only the original buyer can claim there, with their Passkey/],
};

for (const [name, b] of Object.entries(BRANDS)) {
  test(`status at each stage (${name}): stages shown separately; data unchanged`, async () => {
    const id = b.orders.awaiting_funds.order_id;
    const stages = Object.keys(STAGE_EXPECT);
    const box = loggedIn({ [`GET /v1/orders/${id}`]: stages.flatMap((s) => [ok(b.orders[s]), ok(b.orders[s])]) });
    for (const s of stages) {
      const j = await runGift(['status', id, '--json'], { box });
      assert.equal(j.code, 0, s);
      assert.deepEqual(j.json, { success: true, command: 'gift status', data: b.orders[s] }, s);
      const h = await runGift(['status', id], { box });
      for (const re of STAGE_EXPECT[s]) assert.match(h.stdout, re, `${name} ${s} ${re}`);
      if (s === 'ready_to_claim') assert.ok(h.stdout.includes(b.orders[s].next_action.url), 'claim URL printed in full');
      else assert.equal(/claim-pk/.test(h.stdout), false);
    }
  });
}

test('review_required orders say to contact support and not to pay again', async () => {
  const o = { ...BRANDS.steam.orders.payment_received, payment_status: 'review_required', fulfillment_status: 'review_required', case_reason: 'UNDERPAID', next_action: { type: 'contact_support' } };
  delete o.paid;
  const box = loggedIn({ [`GET /v1/orders/${o.order_id}`]: [ok(o)] });
  const h = await runGift(['status', o.order_id], { box });
  assert.match(h.stdout, /Payment received\s+under review/);
  assert.match(h.stdout, /Case\s+UNDERPAID/);
  assert.match(h.stdout, /contact support with this order id\. Do not pay again/);
});

test('no card code ever reaches stdout, stderr or state files, even if a response carried one', async () => {
  const ready = { ...BRANDS.netflix.orders.ready_to_claim, code: 'NFLX-CARD-CODE-1234', pin: 'PIN-SECRET-4321', delivery: { redemption_code: 'STEAM-CODE-XYZ' } };
  const box = loggedIn({
    [`GET /v1/orders/${ready.order_id}`]: [ok(ready)],
    'GET /v1/orders': [ok({ orders: [ready, BRANDS.steam.orders.ready_to_claim] })],
    'POST /v1/orders': [ok(ready, 200)],
  });
  const outputs = [];
  for (const args of [['status', ready.order_id], ['status', ready.order_id, '--json'], ['orders'], ['orders', '--json'], ['buy', '--quote', BRANDS.netflix.quotePayable.quote_id, '--json']]) {
    const r = await runGift(args, { box });
    assert.equal(r.code, 0, args.join(' '));
    outputs.push(r.stdout, r.stderr);
  }
  const files = walk(path.join(box.home, '.rozo-checkout')).map((f) => fs.readFileSync(f, 'utf8'));
  for (const blob of [...outputs, ...files]) {
    for (const secret of ['NFLX-CARD-CODE-1234', 'PIN-SECRET-4321', 'STEAM-CODE-XYZ']) assert.equal(blob.includes(secret), false, secret);
  }
  assert.ok(outputs.join('').includes(BRANDS.steam.orders.ready_to_claim.next_action.url));
  // State files: none but the credential file holds the credential.
  for (const f of walk(box.stateDir)) assert.equal(fs.readFileSync(f, 'utf8').includes(TOKEN_TAIL), false, f);
});

test('orders lists both brands with their stages, newest first as served', async () => {
  const list = { orders: [BRANDS.steam.orders.ready_to_claim, BRANDS.netflix.orders.awaiting_funds] };
  const box = loggedIn({ 'GET /v1/orders': [ok(list)] });
  const j = await runGift(['orders', '--json'], { box });
  assert.deepEqual(j.json, { success: true, command: 'gift orders', data: list });
  const h = await runGift(['orders'], { box });
  assert.ok(h.stdout.indexOf('Steam') < h.stdout.indexOf('Netflix'));
  assert.match(h.stdout, /Ready to claim: https:\/\/gift\.rozo\.ai\/claim-pk\//);
  assert.match(h.stdout, /Pay exactly:/);
});

test('gift --help documents the commands; there is no reveal command', async () => {
  const box = sandbox();
  setRoutes(box, {});
  const r = await runGift(['--help'], { box });
  assert.equal(r.code, 0);
  for (const sub of ['search', 'product', 'quote', 'buy', 'status', 'orders', 'login', 'logout', 'whoami']) assert.ok(r.stdout.includes(`gift ${sub}`), sub);
  assert.equal(/reveal/i.test(r.stdout), false);
  const reveal = await runGift(['reveal', BRANDS.netflix.orders.ready_to_claim.order_id, '--json'], { box });
  assert.equal(reveal.code, 2);
  assert.equal(calls(box).length, 0);
});

// ---------------------------------------------------------------------------
// Review fixes: error bodies, recorded idempotency keys
// ---------------------------------------------------------------------------

test('card secrets in an error body never reach human or --json output; only allowlisted fields are shown', async () => {
  const body = {
    error: 'INPUT_REQUIRED',
    fields: ['package_id'],
    allowed: { pin: '123456', redemption_code: 'ABCD-EFGH', package_id: ['steam-usa<&>20'] },
    message: 'choose a listed package',
    case_reason: 'NONE',
    debug_trace: 'INTERNAL-TRACE-XYZ',
    delivery: { code: 'DELIVERED-CODE-1' },
    claim_code: 'CLAIM-CODE-2',
  };
  const secrets = ['123456', 'ABCD-EFGH', 'INTERNAL-TRACE-XYZ', 'DELIVERED-CODE-1', 'CLAIM-CODE-2'];
  for (const route of ['POST /v1/quotes', 'POST /v1/orders']) {
    const box = loggedIn({ [route]: [err(422, body)] });
    const args = route === 'POST /v1/quotes'
      ? ['quote', '--product', 'steam-usa', '--package', 'steam-usa<&>99', '--chain', '8453', '--token', 'USDC']
      : ['buy', '--quote', BRANDS.steam.quotePayable.quote_id];
    const j = await runGift([...args, '--json'], { box });
    assert.equal(j.code, 1);
    assert.equal(j.json.error.code, 'INPUT_REQUIRED');
    assert.deepEqual(j.json.error.details.allowed, { package_id: ['steam-usa<&>20'] });
    assert.deepEqual(j.json.error.details.fields, ['package_id']);
    assert.equal(j.json.error.details.message, 'choose a listed package');
    assert.equal(j.json.error.details.case_reason, 'NONE');
    const h = await runGift(args, { box });
    assert.match(h.stdout, /allowed package_id: steam-usa<&>20/);
    assert.match(h.stdout, /service: choose a listed package/);
    for (const blob of [j.stdout, j.stderr, h.stdout, h.stderr]) {
      for (const s of secrets) assert.equal(blob.includes(s), false, `${route} leaked ${s}`);
      assert.equal(/\bpin\b|redemption_code|debug_trace|delivery/.test(blob), false, route);
    }
  }
});

test('a card code nested under an object named error is still removed (quote and buy, human and --json)', async () => {
  const cases = [
    {
      body: { error: 'INPUT_REQUIRED', allowed: { error: { claim: { code: 'CARD-ABCD-1234', pin: '9876' } } } },
      secrets: ['CARD-ABCD-1234', '9876'],
      allowed: { error: { claim: {} } },
    },
    {
      body: { error: 'INPUT_REQUIRED', allowed: { error: { code: 'CARD-XYZW-5678', pin: '1' }, package_id: ['steam-usa<&>20'] } },
      secrets: ['CARD-XYZW-5678'],
      allowed: { error: {}, package_id: ['steam-usa<&>20'] },
    },
  ];
  for (const { body, secrets, allowed } of cases) {
    for (const route of ['POST /v1/quotes', 'POST /v1/orders']) {
      const box = loggedIn({ [route]: [err(422, body)] });
      const args = route === 'POST /v1/quotes'
        ? ['quote', '--product', 'steam-usa', '--package', 'steam-usa<&>20', '--chain', '8453', '--token', 'USDC']
        : ['buy', '--quote', BRANDS.steam.quotePayable.quote_id];
      const j = await runGift([...args, '--json'], { box });
      assert.equal(j.code, 1);
      assert.equal(j.json.error.code, 'INPUT_REQUIRED');
      assert.deepEqual(j.json.error.details.allowed, allowed);
      const h = await runGift(args, { box });
      assert.match(h.stdout, /INPUT_REQUIRED/);
      for (const blob of [j.stdout, j.stderr, h.stdout, h.stderr]) {
        for (const s of secrets) assert.equal(blob.includes(s), false, `${route} leaked ${s}`);
        assert.equal(/\bpin\b/.test(blob), false, route);
      }
    }
  }
});

test('a card code in error.code is never used as the error code (quote and buy, human and --json)', async () => {
  for (const route of ['POST /v1/quotes', 'POST /v1/orders']) {
    const box = loggedIn({ [route]: [err(422, { error: { code: 'CARD_ABCD_1234', pin: '9876' } }), err(409, { error: { code: 'QUOTE_EXPIRED' } })] });
    const args = route === 'POST /v1/quotes'
      ? ['quote', '--product', 'steam-usa', '--package', 'steam-usa<&>20', '--chain', '8453', '--token', 'USDC']
      : ['buy', '--quote', BRANDS.steam.quotePayable.quote_id];
    const j = await runGift([...args, '--json'], { box });
    assert.equal(j.code, 1);
    assert.equal(j.json.error.code, 'UPSTREAM_ERROR');
    assert.equal(j.json.error.details.httpStatus, 422);
    // The scenario answers in order; reset the log so the human run sees the same 422.
    fs.rmSync(box.log);
    const h = await runGift(args, { box });
    assert.match(h.stdout, /UPSTREAM_ERROR/);
    for (const blob of [j.stdout, j.stderr, h.stdout, h.stderr]) {
      assert.equal(blob.includes('CARD_ABCD_1234'), false, `${route} leaked the card code`);
      assert.equal(blob.includes('9876'), false, `${route} leaked the pin`);
    }
    // A legitimate code in error.code still comes through.
    const expired = await runGift([...args, '--json'], { box });
    assert.equal(expired.json.error.code, 'QUOTE_EXPIRED');
    const expiredHuman = await runGift(args, { box });
    assert.match(expiredHuman.stdout, /QUOTE_EXPIRED/);
  }
});

test('success bodies are filtered at the source: login reads the filtered order list', async () => {
  const box = sandbox();
  setRoutes(box, { 'GET /v1/orders': [ok({ orders: [{ ...BRANDS.netflix.orders.ready_to_claim, code: 'CARD-LOGIN-1', pin: '5555' }] })] });
  const r = await runGift(['login', '--json'], { box, input: TOKEN });
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.data.orders, 1);
  assert.equal(r.stdout.includes('CARD-LOGIN-1'), false);
});

test('an explicit key that differs from the recorded one is refused (exit 2) and never overwrites it', async () => {
  const b = BRANDS.netflix;
  const qid = b.quotePayable.quote_id;
  const box = loggedIn({ 'POST /v1/orders': [{ lost: true }, ok(b.orders.awaiting_funds, 200)] });
  const first = await runGift(['buy', '--quote', qid, '--json'], { box });
  assert.equal(first.json.error.code, 'HTTP_UNREACHABLE');
  const recorded = JSON.parse(fs.readFileSync(keyFile(box, qid), 'utf8')).idempotencyKey;

  const other = await runGift(['buy', '--quote', qid, '--idempotency-key', 'another-key-0001', '--json'], { box });
  assert.equal(other.code, 2);
  assert.equal(other.json.error.code, 'IDEMPOTENCY_KEY_MISMATCH');
  assert.ok(other.json.error.message.includes(recorded), 'names the recorded key');
  assert.match(other.json.error.message, /Rerun without --idempotency-key/);
  const human = await runGift(['buy', '--quote', qid, '--idempotency-key', 'another-key-0001'], { box });
  assert.equal(human.code, 2);
  assert.match(human.stdout, /IDEMPOTENCY_KEY_MISMATCH/);
  assert.equal(JSON.parse(fs.readFileSync(keyFile(box, qid), 'utf8')).idempotencyKey, recorded, 'record unchanged');
  assert.equal(calls(box).filter((c) => c.key === 'POST /v1/orders').length, 1, 'nothing sent on a mismatch');

  // The recorded key itself is accepted, and so is no flag at all.
  const same = await runGift(['buy', '--quote', qid, '--idempotency-key', recorded, '--json'], { box });
  assert.equal(same.code, 0, same.stdout);
  assert.equal(same.json.idempotencyKey, recorded);
  const orderCalls = calls(box).filter((c) => c.key === 'POST /v1/orders');
  assert.deepEqual(orderCalls.map((c) => c.headers['idempotency-key']), [recorded, recorded]);
});

test('an explicit key on a fresh quote is recorded exclusively and then reused', async () => {
  const b = BRANDS.steam;
  const qid = b.quotePayable.quote_id;
  const box = loggedIn({ 'POST /v1/orders': [ok(b.orders.awaiting_funds, 201)] });
  const r = await runGift(['buy', '--quote', qid, '--idempotency-key', 'chosen-key-0001', '--json'], { box });
  assert.equal(r.code, 0);
  assert.equal(JSON.parse(fs.readFileSync(keyFile(box, qid), 'utf8')).idempotencyKey, 'chosen-key-0001');
  const again = await runGift(['buy', '--quote', qid, '--json'], { box });
  assert.equal(again.json.idempotencyKey, 'chosen-key-0001');
  assert.equal(again.json.idempotencyKeyReused, true);
});

test('concurrent gift buy runs for the same quote all send the same key', async () => {
  const b = BRANDS.netflix;
  const qid = b.quotePayable.quote_id;
  for (let round = 0; round < 3; round++) {
    const box = loggedIn({ 'POST /v1/orders': [ok(b.orders.awaiting_funds, 201)] });
    const runs = await Promise.all(Array.from({ length: 4 }, () => runGift(['buy', '--quote', qid, '--json'], { box })));
    for (const r of runs) assert.equal(r.code, 0, r.stdout);
    const sent = new Set(calls(box).filter((c) => c.key === 'POST /v1/orders').map((c) => c.headers['idempotency-key']));
    const printed = new Set(runs.map((r) => r.json.idempotencyKey));
    assert.equal(sent.size, 1, `round ${round}: one key sent`);
    assert.deepEqual([...printed], [...sent]);
    assert.equal(JSON.parse(fs.readFileSync(keyFile(box, qid), 'utf8')).idempotencyKey, [...sent][0]);
    assert.equal(fs.readdirSync(path.dirname(keyFile(box, qid))).filter((f) => f.endsWith('.tmp')).length, 0, 'no temp files left');
  }
});
