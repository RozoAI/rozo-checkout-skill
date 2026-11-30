/**
 * merchants: the public service directory is read live from services.json
 * with a timeout, a body cap and strict validation, and falls back to the
 * bundled snapshot. fetch is mocked everywhere; nothing touches the network.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';

import {
  SERVICES_JSON_URL,
  SNAPSHOT,
  MAX_BODY_BYTES,
  NOT_FOUND_MESSAGE,
  validateEntry,
  validateCatalogue,
  diffSnapshot,
  loadDirectory,
  matchMerchant,
  resolveMerchant,
  merchantsPayload,
} from '../scripts/src/lib/merchants.mjs';
import { parseCliArgs, CliError } from '../scripts/src/lib/cli-args.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, '..', 'scripts', 'dist', 'cli.js');
const PRELOAD = path.join(here, 'fixtures', 'merchants-fetch-preload.mjs');

const LIVE = [
  ...SNAPSHOT.map((m) => ({ ...m, logo: `https://checkout.rozo.ai/logos/${m.slug}.png` })),
  { slug: 'newsvc', name: 'New Service', site: 'https://new.example', blurb: 'A new one.', rails: ['coinbase'], legalNames: ['New Inc'] },
];

const reply = (body, status = 200) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('loadDirectory: live file is used and validated; calls only services.json', async () => {
  const calls = [];
  const d = await loadDirectory({ fetchImpl: async (url, init) => (calls.push({ url, init }), reply(LIVE)) });
  assert.equal(d.source, 'live');
  assert.equal(d.merchants.length, SNAPSHOT.length + 1);
  assert.deepEqual(calls.map((c) => c.url), [SERVICES_JSON_URL]);
  assert.equal(calls[0].init.method, 'GET');
  assert.ok(!('logo' in d.merchants[0]), 'unknown fields are dropped');
  assert.equal(d.merchants.at(-1).category, null);
});

test('loadDirectory: falls back to the snapshot and says why', async () => {
  const cases = [
    [async () => { throw new Error('ENOTFOUND'); }, 'unreachable'],
    [async () => reply({ error: 'x' }, 503), 'HTTP 503'],
    [async () => reply('not json'), 'bad JSON'],
    [async () => reply({ not: 'an array' }), 'no valid entries'],
    [async () => reply([{ slug: 'BAD SLUG', name: 'x' }]), 'no valid entries'],
    [async () => reply('[' + ' '.repeat(MAX_BODY_BYTES + 10) + ']'), 'response too large'],
  ];
  for (const [fetchImpl, reason] of cases) {
    const d = await loadDirectory({ fetchImpl });
    assert.equal(d.source, 'snapshot', reason);
    assert.equal(d.reason, reason);
    assert.equal(d.merchants, SNAPSHOT);
  }
});

test('loadDirectory: a hanging fetch times out and aborts', async () => {
  let aborted = false;
  const hanging = (_url, init) =>
    new Promise(() => init.signal.addEventListener('abort', () => { aborted = true; }));
  const t0 = Date.now();
  const d = await loadDirectory({ fetchImpl: hanging, timeoutMs: 50 });
  assert.equal(d.source, 'snapshot');
  assert.equal(d.reason, 'timeout');
  assert.ok(aborted);
  assert.ok(Date.now() - t0 < 2000);
});

test('validateEntry: rejects unsafe or malformed values', () => {
  const ok = { slug: 'a', name: 'A', site: 'https://a.example', blurb: 'b', rails: ['coinbase'] };
  assert.ok(validateEntry(ok));
  assert.equal(validateEntry({ ...ok, site: 'http://a.example' }), null);
  assert.equal(validateEntry({ ...ok, site: 'https://u:p@a.example' }), null);
  assert.equal(validateEntry({ ...ok, name: 'A\u001b[31m' }), null, 'ANSI escape');
  assert.equal(validateEntry({ ...ok, blurb: '<script>' }), null);
  assert.equal(validateEntry({ ...ok, rails: [] }), null);
  assert.equal(validateEntry({ ...ok, rails: ['Coin Base'] }), null);
  assert.equal(validateEntry({ ...ok, category: 5 }), null);
  assert.equal(validateEntry({ ...ok, aliases: 'a.example' }), null);
  assert.equal(validateEntry([ok]), null);
  // duplicates keep the first; invalid entries are skipped, not fatal
  const cat = validateCatalogue([ok, { ...ok, name: 'Dup' }, { slug: 'x' }]);
  assert.deepEqual(cat.map((m) => m.name), ['A']);
});

test('the snapshot is valid and diffSnapshot finds drift', () => {
  assert.equal(validateCatalogue(SNAPSHOT.map((m) => ({ ...m }))).length, SNAPSHOT.length);
  assert.ok(diffSnapshot(SNAPSHOT, SNAPSHOT).ok);
  const live = validateCatalogue(LIVE).map((m) => (m.slug === 'venice' ? { ...m, rails: ['stripe'] } : m));
  const d = diffSnapshot(live, SNAPSHOT);
  assert.deepEqual(d.missing, ['newsvc']);
  assert.deepEqual(d.changed, [{ slug: 'venice', fields: ['rails'] }]);
});

test('matchMerchant: slug, name, alias, domain and full URL', () => {
  for (const q of ['openrouter', 'OpenRouter', 'openrouter.ai', 'https://openrouter.ai/settings/credits']) {
    assert.equal(matchMerchant(SNAPSHOT, q)?.slug, 'openrouter', q);
  }
  assert.equal(matchMerchant(SNAPSHOT, 'www.alchemy.com')?.slug, 'alchemy');
  assert.equal(matchMerchant(SNAPSHOT, 'unstoppabledomains.com')?.slug, 'unstoppabledomains');
  assert.equal(matchMerchant(SNAPSHOT, 'nope.example'), undefined);
  assert.equal(matchMerchant(SNAPSHOT, '  '), undefined);
});

test('merchantsPayload: splits Coinbase (this CLI) from web checkout, and the not-found wording', () => {
  const d = { source: 'live', merchants: SNAPSHOT };
  const p = merchantsPayload(d);
  assert.equal(p.count, SNAPSHOT.length);
  assert.ok(p.payableWithThisCli.every((v) => v.payVia === 'cli' && !('rails' in v)));
  assert.ok(p.payOnWebCheckout.every((v) => v.payVia === 'web_checkout' && !('rails' in v)));
  assert.equal(p.notes, 'No extra account needed.');
  assert.equal(p.payableWithThisCli.length + p.payOnWebCheckout.length, SNAPSHOT.length);
  assert.ok(p.payOnWebCheckout.some((v) => v.slug === 'fal'));
  assert.equal(p.directoryUrl, 'https://checkout.rozo.ai/services');
  assert.ok(!('snapshotAsOf' in p));

  const miss = merchantsPayload({ source: 'snapshot', reason: 'timeout', merchants: SNAPSHOT }, 'nope.example');
  assert.equal(miss.found, false);
  assert.equal(miss.message, NOT_FOUND_MESSAGE);
  assert.equal(miss.message, 'not in the ROZO directory; a service that gives you a crypto payment link may still work, paste the link to check');
  assert.equal(miss.fallbackReason, 'timeout');
  assert.ok(miss.snapshotAsOf);

  const hit = merchantsPayload(d, 'fal.ai');
  assert.equal(hit.found, true);
  assert.equal(hit.merchant.payableWithThisCli, false);
  assert.equal(hit.merchant.howToPay, 'Paid on the web: open https://checkout.rozo.ai/services/fal and paste the payment link the service gives you.');
  assert.equal(merchantsPayload(d, 'porkbun').merchant.howToPay, "Paste the service's payment link (a payments.coinbase.com link) into: rozo-checkout pay <link> --with <coin>");
});

const brandCount = (s, re) => (s.match(re) ?? []).length;
function assertBrandRule(text, label) {
  assert.ok(brandCount(text, /coinbase/gi) <= 1, `${label}: more than one Coinbase mention\n${text}`);
  assert.ok(brandCount(text, /stripe/gi) <= 1, `${label}: more than one Stripe mention\n${text}`);
  assert.ok(!text.includes('"rails"'), `${label}: rails key present`);
}

test('merchantsPayload: at most one Coinbase and one Stripe mention, no rails key', () => {
  const d = { source: 'snapshot', reason: 'timeout', merchants: SNAPSHOT };
  for (const q of [undefined, 'unstoppable', 'fal', 'porkbun', 'Namecheap', 'ode']) {
    assertBrandRule(JSON.stringify(merchantsPayload(d, q)), String(q));
  }
});

test('merchantsPayload --find: exact, single partial, ambiguous, short and unknown queries', () => {
  const d = { source: 'live', merchants: SNAPSHOT };
  const partial = merchantsPayload(d, 'unstoppable');
  assert.equal(partial.found, true);
  assert.equal(partial.matchType, 'partial');
  assert.equal(partial.merchant.slug, 'unstoppabledomains');
  assert.equal(matchMerchant(SNAPSHOT, '  Unstoppable ')?.slug, 'unstoppabledomains');

  for (const q of ['Unstoppable Domains', 'unstoppabledomains.com', 'https://www.porkbun.com/checkout']) {
    const p = merchantsPayload(d, q);
    assert.equal(p.found, true, q);
    assert.equal(p.matchType, 'exact', q);
  }
  assert.equal(merchantsPayload(d, 'https://www.porkbun.com/checkout').merchant.slug, 'porkbun');

  const amb = merchantsPayload(d, 'ode');
  assert.equal(amb.found, false);
  assert.equal(amb.merchant, undefined);
  assert.deepEqual(amb.candidates, ['Command Code', 'QuickNode']);
  assert.equal(matchMerchant(SNAPSHOT, 'ode'), undefined);
  assert.equal(resolveMerchant(SNAPSHOT, 'ode').kind, 'ambiguous');

  const many = Array.from({ length: 8 }, (_, i) => ({ ...SNAPSHOT[0], slug: `shop${i}`, name: `Shop ${i}`, aliases: [] }));
  assert.equal(merchantsPayload({ source: 'live', merchants: many }, 'shop').candidates.length, 5);

  for (const q of ['un', 'Namecheap']) {
    const p = merchantsPayload(d, q);
    assert.equal(p.found, false, q);
    assert.equal(p.candidates, undefined, q);
    assert.equal(p.message, NOT_FOUND_MESSAGE, q);
  }
});

test('parseCliArgs: merchants, --find, positional shorthand, and misuse', () => {
  assert.deepEqual(parseCliArgs(['merchants']), { command: 'merchants', json: false });
  assert.deepEqual(parseCliArgs(['merchants', '--find', 'venice.ai', '--json']), { command: 'merchants', json: true, find: 'venice.ai' });
  assert.deepEqual(parseCliArgs(['merchants', 'porkbun']), { command: 'merchants', json: false, find: 'porkbun' });
  assert.throws(() => parseCliArgs(['merchants', 'a', '--find', 'b']), CliError);
  assert.throws(() => parseCliArgs(['merchants', '--find', '  ']), CliError);
  assert.throws(() => parseCliArgs(['quote', 'pl_x', '--find', 'a']), CliError);
});

function runCli(args, env) {
  return new Promise((resolve) => {
    execFile(process.execPath, ['--import', PRELOAD, CLI, ...args], { env: { ...process.env, NO_COLOR: '1', ...env }, timeout: 20_000 }, (err, stdout, stderr) =>
      resolve({ code: err ? err.code : 0, stdout, stderr }),
    );
  });
}

test('built CLI: merchants --json reads live, falls back offline', async () => {
  const live = await runCli(['merchants', '--json'], { TEST_SERVICES_MODE: 'ok', TEST_SERVICES_BODY: JSON.stringify(LIVE) });
  assert.equal(live.code, 0, live.stderr);
  const p = JSON.parse(live.stdout);
  assert.equal(p.source, 'live');
  assert.equal(p.count, SNAPSHOT.length + 1);

  const off = await runCli(['merchants', '--find', 'nope.example', '--json'], { TEST_SERVICES_MODE: 'offline' });
  assert.equal(off.code, 0, off.stderr);
  const q = JSON.parse(off.stdout);
  assert.equal(q.source, 'snapshot');
  assert.equal(q.found, false);
  assert.equal(q.message, NOT_FOUND_MESSAGE);

  const ud = JSON.parse((await runCli(['merchants', '--find', 'unstoppable', '--json'], { TEST_SERVICES_MODE: 'offline' })).stdout);
  assert.equal(ud.found, true);
  assert.equal(ud.matchType, 'partial');
  assert.equal(ud.merchant.slug, 'unstoppabledomains');

  const human = await runCli(['merchants'], { TEST_SERVICES_MODE: 'offline' });
  assert.equal(human.code, 0, human.stderr);
  assert.match(human.stdout, /Pay with this CLI/);
  assert.match(human.stdout, /Pay on the web checkout/);
  assert.match(human.stdout, /Source: bundled list as of/);
});

test('built CLI: merchants outputs obey the brand rule (plain and --json)', async () => {
  const env = { TEST_SERVICES_MODE: 'ok', TEST_SERVICES_BODY: JSON.stringify(LIVE) };
  for (const args of [['merchants'], ['merchants', '--json'], ['merchants', '--find', 'unstoppable'], ['merchants', '--find', 'unstoppable', '--json'], ['merchants', '--find', 'fal'], ['merchants', '--find', 'nope.example', '--json']]) {
    const r = await runCli(args, env);
    assert.equal(r.code, 0, r.stderr);
    assertBrandRule(r.stdout, args.join(' '));
  }
});
