import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { runManagedGift } from '../scripts/src/managed-gift.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const prefix = 'https://apiserver.mpprouter.dev/v1/bitrefill/managed';
const buyer = { ROZO_BITREFILL_OWNER_KEY: 'local-test-buyer' };
const requestId = '26f5c6bc-1e79-4897-8bde-6c9b013b59ad';
const expiresAt = '2099-01-01T00:00:00.000Z';
const viewToken = 'view-token-must-not-leak';
const claimUrl = prefix + '/orders/order1/view/' + viewToken;
const ready = { orderId: 'order1', status: 'ready', claimable: true, viewUrl: claimUrl, faceValue: '50', faceCurrency: 'SGD' };
function mock(...fixtures) {
  const calls = [];
  async function request(url, options) {
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, 'Bearer local-test-buyer');
    assert.ok(url.startsWith(prefix + '/'));
    calls.push({ url, options });
    const next = fixtures.shift();
    assert.ok(next, 'unexpected network call');
    if (next.throws) throw new Error('network down');
    return Response.json(next.body, { status: next.status || 200 });
  }
  return { calls, request, env: buyer };
}
const sgdQuote = {
  quoteId: 'order1', productId: 'grabfood-singapore', faceValue: '50', faceCurrency: 'SGD',
  invoiceAmount: '38.91', invoiceCurrency: 'USDC', fee: '0.39', total: '39.3', totalCurrency: 'USDC', expiresAt,
};

test('search, reserve a quote and obtain the hosted deposit page after confirmation', async () => {
  const m = mock(
    { body: { products: [{ productId: 'steam-usa', internal: 'hidden' }] } },
    { body: { quoteId: 'order1', productId: 'steam-usa', faceValue: '20', faceCurrency: 'USD', invoiceAmount: '20.10',
      invoiceCurrency: 'USDC', fee: '0.21', total: '20.31', totalCurrency: 'USDC', expiresAt } },
    { body: { orderId: 'order1', status: 'awaiting_payment', paymentUrl: prefix + '/pay/token',
      source: { upstream: 'hidden' }, expiresAt } },
  );
  assert.deepEqual(await runManagedGift(['search', 'steam'], m), { products: [{ productId: 'steam-usa' }] });
  const quote = await runManagedGift(['quote', 'steam-usa', '20', '--currency', 'USD', '--request-id', requestId], m);
  assert.deepEqual(quote, {
    quoteId: 'order1', productId: 'steam-usa', faceValue: '20', faceCurrency: 'USD',
    supplierQuote: { amount: '20.10', currency: 'USDC' }, serviceFee: { amount: '0.21', currency: 'USDC' },
    total: { amount: '20.31', currency: 'USDC' }, expiresAt,
  });
  assert.equal(m.calls[1].options.headers['Idempotency-Key'], requestId);
  assert.deepEqual(JSON.parse(m.calls[1].options.body), { productId: 'steam-usa', faceValue: '20', faceCurrency: 'USD' });
  await assert.rejects(runManagedGift(['order', 'order1', '--with', 'usdc-base'], m));
  assert.equal(m.calls.length, 2);
  const order = await runManagedGift(['order', 'order1', '--with', 'usdc-base', '--confirm'], m);
  assert.deepEqual(order, { orderId: 'order1', status: 'awaiting_payment', expiresAt, paymentUrl: prefix + '/pay/token' });
  assert.deepEqual(JSON.parse(m.calls[2].options.body), { quoteId: 'order1', chainId: '8453', tokenSymbol: 'USDC' });
});

test('an SGD quote keeps face value, supplier USDC price, fee and total apart and checks the sum', async () => {
  const m = mock({ body: sgdQuote });
  const out = await runManagedGift(['quote', 'grabfood-singapore', '50', '--currency', 'SGD', '--request-id', requestId], m);
  assert.deepEqual(out, {
    quoteId: 'order1', productId: 'grabfood-singapore', faceValue: '50', faceCurrency: 'SGD',
    supplierQuote: { amount: '38.91', currency: 'USDC' }, serviceFee: { amount: '0.39', currency: 'USDC' },
    total: { amount: '39.3', currency: 'USDC' }, expiresAt,
  });
  assert.deepEqual(JSON.parse(m.calls[0].options.body), { productId: 'grabfood-singapore', faceValue: '50', faceCurrency: 'SGD' });
  for (const bad of [
    { ...sgdQuote, faceCurrency: 'USD' }, { ...sgdQuote, faceValue: '40' }, { ...sgdQuote, invoiceCurrency: 'SGD' },
    { ...sgdQuote, total: '39.31' }, { ...sgdQuote, total: 39.3 }, { ...sgdQuote, totalCurrency: undefined },
  ]) {
    await assert.rejects(runManagedGift(['quote', 'grabfood-singapore', '50', '--currency', 'SGD', '--request-id', requestId],
      mock({ body: bad })), { code: 'GIFT_INVALID_RESPONSE' });
  }
});

test('a bare face value is clarified, never assumed to be USD', async () => {
  const offline = { env: buyer, request: () => assert.fail('clarification contacted the Router') };
  assert.deepEqual(await runManagedGift(['quote', 'grabfood-singapore', '50', '--request-id', requestId], offline),
    { status: 'clarify', missing: ['faceCurrency'] });
  assert.deepEqual(await runManagedGift(['intent', 'Grab Food', '--country', 'SG', '--face-value', '50'], offline),
    { status: 'clarify', missing: ['faceValueAndCurrency'] });
});

test('never return an upstream checkout or follow a foreign or cross-order reveal URL', async () => {
  const m = mock({ body: { orderId: 'order1', status: 'awaiting_payment', expiresAt,
    paymentUrl: 'https://bitrefill.com/invoice/sensitive' } });
  await assert.rejects(runManagedGift(['order', 'order1', '--with', 'usdc-base', '--confirm'], m), { code: 'GIFT_INVALID_RESPONSE' });
  for (const viewUrl of [claimUrl.replace('order1/', 'order2/'), claimUrl.replace('apiserver.mpprouter.dev', 'example.org')]) {
    const m = mock({ body: { ...ready, viewUrl } });
    await assert.rejects(runManagedGift(['reveal', 'order1', '--confirm', '--output', '/unused'], m), { code: 'GIFT_INVALID_RESPONSE' });
    assert.equal(m.calls.length, 1);
  }
  // claimable must agree with the presence of a claim link.
  for (const body of [{ ...ready, claimable: false }, { ...ready, claimable: undefined }, { orderId: 'order1', status: 'ready', claimable: true }]) {
    await assert.rejects(runManagedGift(['status', 'order1'], mock({ body })), { code: 'GIFT_INVALID_RESPONSE' });
  }
});

test('status reports a non-secret claimable flag and never the view token', async () => {
  const out = await runManagedGift(['status', 'order1'], mock({ body: ready }));
  assert.equal(out.claimable, true);
  assert.equal(out.faceValue, '50');
  assert.equal(out.faceCurrency, 'SGD');
  assert.match(out.next, /gift reveal order1 --output/);
  assert.equal(JSON.stringify(out).includes(viewToken), false);
  assert.equal(JSON.stringify(out).includes('/view/'), false);
  const pending = await runManagedGift(['status', 'order1'], mock({ body: { orderId: 'order1', status: 'paid', claimable: false } }));
  assert.deepEqual(pending, { orderId: 'order1', status: 'paid', claimable: false });
});

test('redemption requires explicit opt-in and writes only to an exclusive mode-600 file', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'gift-test-'));
  const file = join(folder, 'mine.json');
  try {
    const status = { body: { ...ready, redemption: 'never-print' } };
    const m = mock(status, status, { body: { redemption: { code: 'mock-code' } } }, status);
    await assert.rejects(runManagedGift(['reveal', 'order1', '--output', file], m));
    assert.equal(m.calls.length, 0);
    const shown = await runManagedGift(['status', 'order1'], m);
    assert.equal(JSON.stringify(shown).includes('never-print'), false);
    const args = ['reveal', 'order1', '--confirm', '--output', file];
    assert.deepEqual(await runManagedGift(args, m), { saved: true, orderId: 'order1' });
    assert.equal(m.calls[2].options.method, 'POST');
    assert.equal(m.calls[2].url, claimUrl);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { code: 'mock-code' });
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    await assert.rejects(runManagedGift(args, m), { code: 'EEXIST' });
    assert.equal(m.calls.length, 4);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('a refused or unreachable reveal leaves no empty file and says what is known', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gift-refused-'));
  try {
    const file = join(dir, 'out');
    // 4xx: the Router refused; nothing was consumed by this request.
    const refused = mock({ body: ready }, { status: 404, body: { error: 'NOT_FOUND' } });
    await assert.rejects(runManagedGift(['reveal', 'order1', '--output', file, '--confirm'], refused),
      err => err.code === 'NOT_FOUND' && /Nothing was saved/.test(err.message));
    await assert.rejects(stat(file), { code: 'ENOENT' });
    // Transport failure: may have been consumed; still no empty file to block a check.
    const lost = mock({ body: ready }, { throws: true });
    await assert.rejects(runManagedGift(['reveal', 'order1', '--output', file, '--confirm'], lost),
      err => err.code === 'GIFT_REVEAL_UNCONFIRMED' && err.message.includes('order1') && !err.message.includes(viewToken));
    await assert.rejects(stat(file), { code: 'ENOENT' });
    // 5xx: ambiguous, reported as unconfirmed.
    const broken = mock({ body: ready }, { status: 500, body: {} });
    await assert.rejects(runManagedGift(['reveal', 'order1', '--output', file, '--confirm'], broken), { code: 'GIFT_REVEAL_UNCONFIRMED' });
    await assert.rejects(stat(file), { code: 'ENOENT' });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('keeps an unrecognized successful claim private for recovery', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gift-recovery-'));
  try {
    const file = join(dir, 'claim');
    const changed = { delivery: { message: 'fixture' } };
    const m = mock({ body: ready }, { body: changed });
    await assert.rejects(runManagedGift(['reveal', 'order1', '--output', file, '--confirm'], m), { code: 'GIFT_REVEAL_UNCONFIRMED' });
    assert.equal(m.calls.filter(call => call.options.method === 'POST').length, 1);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), changed);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('CLI distribution routes a gift request to the owner-only managed workflow', () => {
  const output = execFileSync(process.execPath, ['scripts/dist/cli.js', 'gift', '--help'], { encoding: 'utf8' });
  assert.match(JSON.parse(output).help, /gift quote <productId> <faceValue> --currency <ISO3>/);
});

test('packaged CLI stdout for intent, order and status never contains a view token', () => {
  const preload = join(here, 'fixtures', 'gift-fetch-preload.mjs');
  const runCli = (args, fixtures) => spawnSync(process.execPath, ['--import', preload, 'scripts/dist/cli.js', 'gift', ...args], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, ...buyer, TEST_GIFT_FIXTURES: JSON.stringify(fixtures) },
  });
  const transcripts = [
    runCli(['intent', 'Grab Food', '--country', 'SG', '--face-value', '50', '--currency', 'SGD'],
      [{ body: { products: [{ productId: 'grabfood-singapore', country: 'SG', faceValue: '50', faceCurrency: 'SGD' }], otherCurrencyProducts: [] } }]),
    runCli(['order', 'order1', '--with', 'usdc-base', '--confirm'],
      [{ body: { orderId: 'order1', status: 'awaiting_payment', paymentUrl: prefix + '/pay/paytoken', expiresAt, viewUrl: claimUrl } }]),
    runCli(['status', 'order1'], [{ body: ready }]),
  ];
  for (const r of transcripts) {
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.includes(viewToken), false);
    assert.equal(r.stdout.includes('/view/'), false);
    assert.equal(r.stderr.includes(viewToken), false);
  }
  assert.equal(JSON.parse(transcripts[0].stdout).status, 'confirm_product');
  assert.equal(JSON.parse(transcripts[2].stdout).claimable, true);
});

test('status reports issuer-authorized shortfall and excess in exact source units', async () => {
  const paid = { due: '1', received: '0.999999999999999999', remaining: '0.000000000000000001', excess: '0', canTopUp: true };
  const over = { due: '1', received: '1.1', remaining: '0', excess: '0.1', canTopUp: false };
  for (const funding of [paid, { ...paid, canTopUp: false }, over]) {
    const m = mock({ body: { orderId: 'order1', status: 'awaiting_payment', claimable: false, funding: { ...funding, internal: 'hidden' } } });
    assert.deepEqual((await runManagedGift(['status', 'order1'], m)).funding, funding);
  }
  for (const funding of [{ ...paid, remaining: '1' }, { ...paid, received: 0.5 }, { ...over, canTopUp: true }]) {
    const m = mock({ body: { orderId: 'order1', status: 'awaiting_payment', claimable: false, funding } });
    await assert.rejects(runManagedGift(['status', 'order1'], m), { code: 'GIFT_INVALID_RESPONSE' });
  }
});

test('gift intents clarify before an authenticated lookup and only present verified choices', async () => {
  const offline = { env: {}, request: () => assert.fail('clarification contacted a gateway') };
  for (const text of ['Netflix 礼品卡', 'Grab Food 礼品卡']) {
    assert.deepEqual(await runManagedGift(['intent', text], offline),
      { status: 'clarify', missing: ['country', 'faceValueAndCurrency'] });
    assert.deepEqual(await runManagedGift(['intent', text, '--country', 'US'], offline),
      { status: 'clarify', missing: ['faceValueAndCurrency'] });
  }
  const choice = { productId: 'grab-food-example', country: 'US', faceValue: '20', faceCurrency: 'USD' };
  const flags = ['--country', 'US', '--face-value', '20', '--currency', 'USD'];
  const m = mock({ body: { products: [choice, { ...choice, productId: 'grab-transport-example' }] } });
  assert.deepEqual(await runManagedGift(['intent', '我想买 Grab Food 礼品卡', ...flags], m),
    { status: 'confirm_product', products: [choice] });
  assert.deepEqual(m.calls.map(call => call.options.method), ['GET']);
  assert.equal(new URL(m.calls[0].url).searchParams.get('country'), 'US');
  // The Router may format the same face value differently ("20.00").
  assert.deepEqual(await runManagedGift(['intent', 'Netflix 礼品卡', ...flags],
    mock({ body: { products: [{ ...choice, productId: 'netflix-example', faceValue: '20.00' }] } })),
  { status: 'confirm_product', products: [{ ...choice, productId: 'netflix-example' }] });
  assert.deepEqual(await runManagedGift(['intent', 'Netflix 礼品卡', ...flags], mock({ body: { products: [] } })),
    { status: 'no_match', products: [] });
  for (const row of [{ productId: 'netflix-example', currency: 'USD' }, { ...choice, faceValue: '25' }, { ...choice, faceCurrency: 'SGD' }]) {
    await assert.rejects(runManagedGift(['intent', 'Netflix 礼品卡', ...flags], mock({ body: { products: [row] } })),
      { code: 'GIFT_INVALID_RESPONSE' });
  }
});

test('Singapore GrabFood in SGD is offered for a quote; a USD request for it asks which currency', async () => {
  const sgd = { productId: 'grabfood-singapore', country: 'SG', faceValue: '50', faceCurrency: 'SGD' };
  for (const brand of ['GrabFood', 'Grab Food', 'Grab-Food']) {
    const m = mock({ body: { products: [sgd, { ...sgd, productId: 'grabmart-singapore' }], otherCurrencyProducts: [] } });
    const result = await runManagedGift(['intent', brand, '--country', 'SG', '--face-value', '50', '--currency', 'SGD'], m);
    assert.deepEqual(result, { status: 'confirm_product', products: [sgd] });
    const q = new URL(m.calls[0].url).searchParams;
    assert.equal(q.get('faceCurrency'), 'SGD');
    assert.equal(q.get('faceValue'), '50');
    assert.equal(q.has('valueUsd'), false);
  }
  const other = { productId: 'grabfood-singapore', country: 'SG', otherFaceCurrency: 'SGD' };
  const m = mock({ body: { products: [], otherCurrencyProducts: [other] } });
  assert.deepEqual(await runManagedGift(['intent', 'Grab Food', '--country', 'SG', '--face-value', '50', '--currency', 'USD'], m), {
    status: 'face_currency_mismatch', products: [],
    otherCurrencyProducts: [{ productId: 'grabfood-singapore', country: 'SG', faceCurrency: 'SGD' }],
  });
});
