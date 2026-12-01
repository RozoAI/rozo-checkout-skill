import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { runManagedGift } from '../scripts/src/managed-gift.mjs';

const prefix = 'https://apiserver.mpprouter.dev/v1/bitrefill/managed';
const buyer = { ROZO_BITREFILL_OWNER_KEY: 'local-test-buyer' };
const requestId = '26f5c6bc-1e79-4897-8bde-6c9b013b59ad';
const expiresAt = '2099-01-01T00:00:00.000Z';
const claimUrl = prefix + '/orders/order1/view/token';
function mock(...fixtures) {
  const calls = [];
  async function request(url, options) {
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, 'Bearer local-test-buyer');
    assert.ok(url.startsWith(prefix + '/'));
    calls.push({ url, options });
    const next = fixtures.shift();
    assert.ok(next, 'unexpected network call');
    return Response.json(next.body, { status: next.status || 200 });
  }
  return { calls, request, env: buyer };
}
test('search, reserve a quote and obtain the hosted deposit page after confirmation', async () => {
  const m = mock(
    { body: { products: [{ productId: 'steam-usa', currency: 'USD', internal: 'hidden' }] } },
    { body: { quoteId: 'order1', productId: 'steam-usa', valueUsd: '20', invoiceAmount: '20.10',
      fee: '0.20', total: '20.30', expiresAt } },
    { body: { orderId: 'order1', status: 'awaiting_payment', paymentUrl: prefix + '/pay/token',
      source: { upstream: 'hidden' }, expiresAt } },
  );
  assert.deepEqual(await runManagedGift(['search', 'steam'], m), {
    products: [{ productId: 'steam-usa', currency: 'USD' }],
  });
  const quote = await runManagedGift(['quote', 'steam-usa', '20', '--request-id', requestId], m);
  assert.equal(quote.total, '20.30');
  assert.equal(m.calls[1].options.headers['Idempotency-Key'], requestId);
  assert.deepEqual(JSON.parse(m.calls[1].options.body), { productId: 'steam-usa', valueUsd: '20' });
  await assert.rejects(runManagedGift(['order', 'order1', '--with', 'usdc-base'], m));
  assert.equal(m.calls.length, 2);
  const order = await runManagedGift(['order', 'order1', '--with', 'usdc-base', '--confirm'], m);
  assert.deepEqual(order, { orderId: 'order1', status: 'awaiting_payment', expiresAt, paymentUrl: prefix + '/pay/token' });
  assert.deepEqual(JSON.parse(m.calls[2].options.body), { quoteId: 'order1', chainId: '8453', tokenSymbol: 'USDC' });
});
test('never return an upstream checkout or follow a foreign or cross-order reveal URL', async () => {
  const m = mock({ body: { orderId: 'order1', status: 'awaiting_payment', expiresAt,
    paymentUrl: 'https://bitrefill.com/invoice/sensitive' } });
  await assert.rejects(runManagedGift(['order', 'order1', '--with', 'usdc-base', '--confirm'], m), { code: 'GIFT_INVALID_RESPONSE' });
  for (const viewUrl of [claimUrl.replace('order1/', 'order2/'), claimUrl.replace('apiserver.mpprouter.dev', 'example.org')]) {
    const m = mock({ body: { orderId: 'order1', status: 'ready', viewUrl } });
    await assert.rejects(runManagedGift(['reveal', 'order1', '--confirm', '--output', '/unused'], m), { code: 'GIFT_INVALID_RESPONSE' });
    assert.equal(m.calls.length, 1);
  }
});
test('redemption requires explicit opt-in and writes only to an exclusive mode-600 file', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'gift-test-'));
  const file = join(folder, 'mine.json');
  try {
    const status = { body: { orderId: 'order1', status: 'ready', viewUrl: claimUrl, redemption: 'never-print' } };
    const m = mock(status, status, { body: { redemption: { code: 'mock-code' } } }, status);
    await assert.rejects(runManagedGift(['reveal', 'order1', '--output', file], m));
    assert.equal(m.calls.length, 0);
    assert.deepEqual(await runManagedGift(['status', 'order1'], m), { orderId: 'order1', status: 'ready', viewUrl: claimUrl });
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
test('keeps an unrecognized successful claim private for recovery', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gift-recovery-'));
  try {
    const file = join(dir, 'claim');
    const changed = { delivery: { message: 'fixture' } };
    const m = mock({ body: { orderId: 'order1', status: 'ready', viewUrl: claimUrl } }, { body: changed });
    await assert.rejects(runManagedGift(['reveal', 'order1', '--output', file, '--confirm'], m), { code: 'GIFT_REVEAL_UNCONFIRMED' });
    assert.equal(m.calls.filter(call => call.options.method === 'POST').length, 1);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), changed);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('lost claim response gives an order-scoped recovery message without repeating the claim', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gift-lost-'));
  const m = mock({ body: { orderId: 'order1', status: 'ready', viewUrl: claimUrl } });
  try {
    await assert.rejects(runManagedGift(['reveal', 'order1', '--output', join(dir, 'out'), '--confirm'], m),
      err => err.code === 'GIFT_REVEAL_UNCONFIRMED' && err.message.includes('order1') && !err.message.includes('token'));
    assert.equal(m.calls.filter(call => call.options.method === 'POST').length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test('CLI distribution routes a gift request to the owner-only managed workflow', () => {
  const output = execFileSync(process.execPath, ['scripts/dist/cli.js', 'gift', '--help'], { encoding: 'utf8' });
  assert.match(JSON.parse(output).help, /gift quote/);
});

test('status reports issuer-authorized shortfall and excess in exact source units', async () => {
  const paid = { due: '1', received: '0.999999999999999999', remaining: '0.000000000000000001', excess: '0', canTopUp: true };
  const over = { due: '1', received: '1.1', remaining: '0', excess: '0.1', canTopUp: false };
  for (const funding of [paid, { ...paid, canTopUp: false }, over]) {
    const m = mock({ body: { orderId: 'order1', status: 'awaiting_payment', funding: { ...funding, internal: 'hidden' } } });
    assert.deepEqual((await runManagedGift(['status', 'order1'], m)).funding, funding);
  }
  for (const funding of [{ ...paid, remaining: '1' }, { ...paid, received: 0.5 }, { ...over, canTopUp: true }]) {
    const m = mock({ body: { orderId: 'order1', status: 'awaiting_payment', funding } });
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
  const choice = { productId: 'grab-food-example', country: 'US', currency: 'USD', valueUsd: '20' };
  const flags = ['--country', 'US', '--value-usd', '20'];
  const m = mock({ body: { products: [choice, { ...choice, productId: 'grab-transport-example' }] } });
  assert.deepEqual(await runManagedGift(['intent', '我想买 Grab Food 礼品卡', ...flags], m),
    { status: 'confirm_product', products: [choice] });
  assert.deepEqual(m.calls.map(call => call.options.method), ['GET']);
  assert.equal(new URL(m.calls[0].url).searchParams.get('country'), 'US');
  assert.deepEqual(await runManagedGift(['intent', 'Netflix 礼品卡', ...flags], mock({ body: { products: [] } })),
    { status: 'no_match', products: [] });
  await assert.rejects(runManagedGift(['intent', 'Netflix 礼品卡', ...flags],
    mock({ body: { products: [{ productId: 'netflix-example', currency: 'USD' }] } })), { code: 'GIFT_INVALID_RESPONSE' });
});

test('Singapore GrabFood reports verified SGD face currency without presenting a quote', async () => {
  const row = { productId: 'grabfood-singapore', country: 'SG', unsupportedFaceCurrency: 'SGD' };
  for (const brand of ['GrabFood', 'Grab Food', 'Grab-Food']) {
    const m = mock({ body: { products: [], unsupportedProducts: [row,
      { ...row, productId: 'grabmart-singapore' }, { ...row, productId: 'grab-transport-singapore' }] } });
    const result = await runManagedGift(['intent', brand, '--country', 'SG', '--face-value', '20', '--currency', 'SGD'], m);
    assert.deepEqual(result, { status: 'unsupported_face_currency', products: [], unsupportedProducts: [row] });
    assert.equal(m.calls.length, 1);
    assert.equal(m.calls[0].options.method, 'GET');
    const q = new URL(m.calls[0].url).searchParams;
    assert.equal(q.get('faceCurrency'), 'SGD');
    assert.equal(q.has('valueUsd'), false);
  }
});
