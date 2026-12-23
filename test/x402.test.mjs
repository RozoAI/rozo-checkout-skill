/**
 * x402 payer: challenge parsing, option selection, and the full pay flow
 * against a local mock server that plays both the paid endpoint and the Rozo
 * /v1/x402/* API. Nothing leaves 127.0.0.1.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ---------------------------------------------------------------------------
// Mock server
// ---------------------------------------------------------------------------

const state = {
  routes: {},
  calls: [],
};

function resetServer() {
  state.routes = {};
  state.calls = [];
}

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const key = `${req.method} ${req.url.split('?')[0]}`;
    state.calls.push({ key, headers: req.headers, body });
    const route = state.routes[key];
    if (!route) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'NOT_FOUND' }));
      return;
    }
    const step = Array.isArray(route) ? route.shift() ?? route.at(-1) : route;
    const r = typeof step === 'function' ? step(req, body) : step;
    if (Array.isArray(route) && route.length === 0) state.routes[key] = [step];
    res.writeHead(r.status, { 'content-type': 'application/json', ...(r.headers ?? {}) });
    res.end(r.body === undefined ? '' : typeof r.body === 'string' ? r.body : JSON.stringify(r.body));
  });
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const ORIGIN = `http://127.0.0.1:${server.address().port}`;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rozo-x402-'));
process.env.ROZO_CHECKOUT_STATE_DIR = path.join(tmp, 'state');
process.env.ROZO_CHECKOUT_X402_BASE = `${ORIGIN}/v1/x402`;
delete process.env.ROZO_CHECKOUT_X402_KEY;

const x402 = await import('../scripts/src/lib/x402.mjs');
const flows = await import('../scripts/src/x402.mjs');
const { parseX402Args, isX402Argv } = await import('../scripts/src/lib/x402-args.mjs');
const { redact } = await import('../scripts/src/lib/output.mjs');
const { keyPath } = await import('../scripts/src/lib/x402-key.mjs');

test.after(() => {
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const noSleep = async () => {};
const TEST_KEY = 'ak_test_0123456789abcdef';
const SELLER_EVM = '0x1111111111111111111111111111111111111111';
const SELLER_SOL = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';

function v2Requirement(overrides = {}) {
  return {
    scheme: 'exact',
    network: x402.NETWORK_BASE,
    amount: '10000', // 0.01 USDC
    asset: x402.USDC_ASSET[x402.NETWORK_BASE],
    payTo: SELLER_EVM,
    maxTimeoutSeconds: 60,
    extra: { name: 'USD Coin', version: '2' },
    ...overrides,
  };
}

function v2Challenge(accepts, extra = {}) {
  return {
    x402Version: 2,
    resource: { url: `${ORIGIN}/paid`, description: 'test', mimeType: 'application/json' },
    accepts,
    ...extra,
  };
}

function b64(obj) {
  return Buffer.from(JSON.stringify(obj)).toString('base64');
}

function withKey(fn) {
  return async () => {
    process.env.ROZO_CHECKOUT_X402_KEY = TEST_KEY;
    try {
      await fn();
    } finally {
      delete process.env.ROZO_CHECKOUT_X402_KEY;
    }
  };
}

/** Paid endpoint: 402 without a payment header, 200 + PAYMENT-RESPONSE with one. */
function paidEndpoint({ challenge, headerName = 'payment-signature', okBody = { result: 'paid content' } }) {
  return (req) => {
    if (!req.headers[headerName]) {
      return { status: 402, headers: { 'payment-required': b64(challenge) }, body: {} };
    }
    return {
      status: 200,
      headers: {
        'payment-response': b64({
          success: true,
          transaction: '0x' + 'ab'.repeat(32),
          network: x402.NETWORK_BASE,
          payer: '0x2222222222222222222222222222222222222222',
        }),
      },
      body: okBody,
    };
  };
}

// ---------------------------------------------------------------------------
// Pure parsing
// ---------------------------------------------------------------------------

test('parseChallenge: v2 PAYMENT-REQUIRED header', () => {
  const ch = v2Challenge([v2Requirement()]);
  const parsed = x402.parseChallenge({
    status: 402,
    getHeader: (n) => (n === 'payment-required' ? b64(ch) : null),
    bodyText: '',
  });
  assert.equal(parsed.x402Version, 2);
  assert.equal(parsed.source, 'header');
  assert.equal(parsed.accepts.length, 1);
  assert.equal(parsed.resource.url, `${ORIGIN}/paid`);
});

test('parseChallenge: a v1 JSON body is read (error text kept) but never selected for payment', () => {
  const body = JSON.stringify({
    x402Version: 1,
    error: 'X-PAYMENT header is required',
    accepts: [
      { scheme: 'exact', network: 'base', maxAmountRequired: '5000', asset: x402.USDC_ASSET[x402.NETWORK_BASE], payTo: SELLER_EVM },
    ],
  });
  const parsed = x402.parseChallenge({ status: 402, getHeader: () => null, bodyText: body });
  assert.equal(parsed.x402Version, 1);
  assert.equal(parsed.source, 'body');
  assert.equal(parsed.error, 'X-PAYMENT header is required');
  assert.throws(
    () => x402.selectRequirement(parsed, { budgetAtomic: 1_000_000n }),
    (e) => e.code === 'X402_UNSUPPORTED_VERSION' && /version 2 only/.test(e.message) && e.details.x402Version === 1,
  );
  // A body with no version is treated as v1 and refused the same way.
  const unversioned = x402.parseChallenge({ status: 402, getHeader: () => null, bodyText: JSON.stringify({ accepts: [v2Requirement()] }) });
  assert.throws(() => x402.selectRequirement(unversioned, { budgetAtomic: 1_000_000n }), (e) => e.code === 'X402_UNSUPPORTED_VERSION');
});

test('selectRequirement: the amount is read from "amount" only, never maxAmountRequired', () => {
  // A v2 entry carrying only the v1 field has no amount the signer would settle.
  const onlyV1Field = { ...v2Requirement(), amount: undefined, maxAmountRequired: '5000' };
  assert.equal(x402.classifyRequirement(onlyV1Field).supported, false);
  assert.match(x402.classifyRequirement(onlyV1Field).reason, /missing or invalid amount/);
  assert.throws(
    () => x402.selectRequirement(v2Challenge([onlyV1Field]), { budgetAtomic: 1_000_000n }),
    (e) => e.code === 'X402_UNSUPPORTED',
  );
  // Both present and disagreeing: the budget is checked against `amount`.
  const both = v2Requirement({ amount: '2000000', maxAmountRequired: '1' });
  assert.throws(
    () => x402.selectRequirement(v2Challenge([both]), { budgetAtomic: 1_000_000n }),
    (e) => e.code === 'X402_OVER_BUDGET' && e.details.askedUsd === '2.00',
  );
  assert.equal(x402.selectRequirement(v2Challenge([both]), { budgetAtomic: 2_000_000n }).amountAtomic, 2_000_000n);
  // v1 short network names are not mapped any more.
  assert.equal(x402.classifyRequirement(v2Requirement({ network: 'base' })).supported, false);
});

test('parseChallenge: 402 without requirements is X402_BAD_CHALLENGE', () => {
  assert.throws(
    () => x402.parseChallenge({ status: 402, getHeader: () => null, bodyText: '<html>pay</html>' }),
    (e) => e.code === 'X402_BAD_CHALLENGE',
  );
  assert.throws(
    () => x402.parseChallenge({ status: 402, getHeader: () => 'not-base64-json', bodyText: '{}' }),
    (e) => e.code === 'X402_BAD_CHALLENGE',
  );
});

test('selectRequirement: only exact USDC on Base is payable', () => {
  const ch = {
    x402Version: 2,
    accepts: [
      v2Requirement({ network: 'eip155:1' }),
      v2Requirement({ asset: '0xdAC17F958D2ee523a2206206994597C13D831ec7' }), // USDT
      v2Requirement({ scheme: 'upto' }),
    ],
  };
  assert.throws(() => x402.selectRequirement(ch, { budgetAtomic: 10_000_000n }), (e) => e.code === 'X402_UNSUPPORTED');
});

test('selectRequirement: cheapest Base option within budget, Solana skipped even if cheaper or preferred, over budget refused', () => {
  const ch = {
    x402Version: 2,
    accepts: [
      v2Requirement({ amount: '20000' }),
      v2Requirement({ amount: '18000' }),
      v2Requirement({ network: x402.NETWORK_SOLANA, asset: x402.USDC_ASSET[x402.NETWORK_SOLANA], payTo: SELLER_SOL, amount: '15000' }),
    ],
  };
  const picked = x402.selectRequirement(ch, { budgetAtomic: 1_000_000n });
  assert.equal(picked.network, x402.NETWORK_BASE);
  assert.equal(picked.amountUsd, '0.018');
  assert.equal(x402.selectRequirement(ch, { budgetAtomic: 1_000_000n, prefer: 'solana' }).network, x402.NETWORK_BASE);
  assert.equal(x402.selectRequirement(ch, { budgetAtomic: 1_000_000n, prefer: 'base' }).network, x402.NETWORK_BASE);
  assert.throws(
    () => x402.selectRequirement(ch, { budgetAtomic: 10_000n }),
    (e) => e.code === 'X402_OVER_BUDGET' && e.details.askedUsd === '0.018',
  );
});

test('classifyRequirement: Solana USDC is recognized but unsupported, "coming later"', () => {
  const c = x402.classifyRequirement(
    v2Requirement({ network: x402.NETWORK_SOLANA, asset: x402.USDC_ASSET[x402.NETWORK_SOLANA], payTo: SELLER_SOL }),
  );
  assert.equal(c.supported, false);
  assert.equal(c.network, x402.NETWORK_SOLANA);
  assert.match(c.reason, /Solana payment leg is coming later/);
});

test('selectRequirement: Solana-only endpoint is X402_UNSUPPORTED with a "coming later" hint', () => {
  const ch = {
    x402Version: 2,
    accepts: [v2Requirement({ network: x402.NETWORK_SOLANA, asset: x402.USDC_ASSET[x402.NETWORK_SOLANA], payTo: SELLER_SOL })],
  };
  assert.throws(
    () => x402.selectRequirement(ch, { budgetAtomic: 10_000_000n }),
    (e) => e.code === 'X402_UNSUPPORTED' && /Base \(eip155:8453/.test(e.message) && /Solana payment leg is coming later/.test(e.message),
  );
});

test('usdToAtomic / formatUsdc round trip and reject junk', () => {
  assert.equal(x402.usdToAtomic('1.00'), 1_000_000n);
  assert.equal(x402.usdToAtomic('0.000001'), 1n);
  assert.equal(x402.formatUsdc(1_500_000n), '1.50');
  assert.throws(() => x402.usdToAtomic('-1'), (e) => e.code === 'BAD_VALUE');
  assert.throws(() => x402.usdToAtomic('1e3'), (e) => e.code === 'BAD_VALUE');
});

test('extractSignature tolerates field-name drift and encodes a raw payload', () => {
  assert.equal(x402.extractSignature({ paymentSignature: 'abc' }), 'abc');
  assert.equal(x402.extractSignature({ 'PAYMENT-SIGNATURE': 'def' }), 'def');
  const encoded = x402.extractSignature({ paymentPayload: { x402Version: 2 } });
  assert.deepEqual(x402.decodeBase64Json(encoded), { x402Version: 2 });
  assert.equal(x402.extractSignature({}), null);
});

test('topup presets: USDC/USDT only, native coins and Lightning refused with a checkout pointer', () => {
  assert.equal(x402.resolveTopupPreset('USDT-Solana').token, 'USDT');
  assert.deepEqual(x402.resolveTopupPreset('usdt-arbitrum'), { preset: 'usdt-arbitrum', chain: '42161', token: 'USDT' });
  assert.deepEqual(x402.resolveTopupPreset('usdc-arbitrum'), { preset: 'usdc-arbitrum', chain: '42161', token: 'USDC' });
  for (const p of Object.values(x402.TOPUP_PRESETS)) assert.ok(['USDC', 'USDT'].includes(p.token));
  for (const coin of ['btc-lightning', 'eth-ethereum', 'eth-base', 'eth-arbitrum', 'bnb-bnb', 'sol-solana', 'POL-polygon']) {
    assert.throws(
      () => x402.resolveTopupPreset(coin),
      (e) => e.code === 'X402_TOPUP_SOURCE_UNSUPPORTED' && /USDC and USDT only/.test(e.message) && /rozo-checkout pay/.test(e.message),
      coin,
    );
  }
  assert.throws(() => x402.resolveTopupPreset('doge-dogecoin'), (e) => e.code === 'BAD_PRESET');
});

test('agent keys are redacted from any output text', () => {
  assert.equal(redact(`key is ${TEST_KEY}`), 'key is ak_<redacted>');
  assert.equal(x402.maskKey(TEST_KEY), 'ak_…cdef');
});

// ---------------------------------------------------------------------------
// Args
// ---------------------------------------------------------------------------

test('parseX402Args: pay with repeated headers, body and budget', () => {
  const argv = ['x402', 'pay', 'https://api.example.test/x', '--method', 'post', '--body', '{"q":1}', '--header', 'A: 1', '--header', 'B: 2', '--max-usd', '0.25', '--json'];
  assert.equal(isX402Argv(argv), true);
  const o = parseX402Args(argv);
  assert.equal(o.sub, 'pay');
  assert.equal(o.method, 'POST');
  assert.deepEqual(o.headers, ['A: 1', 'B: 2']);
  assert.equal(o.maxUsd, '0.25');
  assert.equal(o.json, true);
});

test('parseX402Args: topup needs a coin; bad idempotency key refused; unknown sub refused', () => {
  assert.throws(() => parseX402Args(['x402', 'topup', '20']), (e) => e.code === 'MISSING_PRESET');
  assert.equal(parseX402Args(['x402', 'topup', '20', '--with', 'usdt-solana']).coin, 'usdt-solana');
  assert.throws(() => parseX402Args(['x402', 'pay', 'https://x.test', '--idempotency-key', 'nope']), (e) => e.code === 'BAD_VALUE');
  assert.throws(() => parseX402Args(['x402', 'withdraw']), (e) => e.code === 'UNKNOWN_COMMAND');
  assert.equal(isX402Argv(['pay', 'pl_123']), false);
});

test('parseHeaderFlags refuses to let the caller set the payment header', () => {
  assert.deepEqual(flows.parseHeaderFlags(['Authorization: Bearer x']), { Authorization: 'Bearer x' });
  assert.throws(() => flows.parseHeaderFlags(['PAYMENT-SIGNATURE: forged']), (e) => e.code === 'BAD_VALUE');
  assert.throws(() => flows.parseHeaderFlags(['no colon']), (e) => e.code === 'BAD_VALUE');
});

// ---------------------------------------------------------------------------
// Pay flow against the mock server
// ---------------------------------------------------------------------------

test('pay: 402 -> /sign (key, accepts, budget, idempotencyKey) -> replay with PAYMENT-SIGNATURE -> 200', withKey(async () => {
  resetServer();
  const challenge = v2Challenge([v2Requirement()]);
  state.routes['POST /paid'] = paidEndpoint({ challenge });
  state.routes['POST /v1/x402/sign'] = { status: 200, body: { paymentSignature: 'SIGNED-PAYLOAD', paymentId: 'xp_1' } };

  const out = await flows.runPay(
    { url: `${ORIGIN}/paid`, method: 'POST', body: '{"q":"hello"}', headers: { 'X-Seller-Key': 'seller-secret' }, maxUsd: '0.05' },
    { sleep: noSleep, uuid: () => '11111111-2222-4333-8444-555555555555' },
  );

  assert.equal(out.success, true);
  assert.equal(out.paid, true);
  assert.equal(out.status, 200);
  assert.deepEqual(out.body, { result: 'paid content' });
  assert.equal(out.payment.amountUsd, '0.01');
  assert.equal(out.payment.network, x402.NETWORK_BASE);
  assert.equal(out.payment.paymentId, 'xp_1');
  assert.equal(out.payment.settlement.transaction, '0x' + 'ab'.repeat(32));

  const keys = state.calls.map((c) => c.key);
  assert.deepEqual(keys, ['POST /paid', 'POST /v1/x402/sign', 'POST /paid']);

  const sign = state.calls[1];
  assert.equal(sign.headers.authorization, `Bearer ${TEST_KEY}`);
  const signBody = JSON.parse(sign.body);
  assert.equal(signBody.idempotencyKey, '11111111-2222-4333-8444-555555555555');
  assert.equal(signBody.budget, '0.05');
  assert.equal(signBody.maxAmountUsd, '0.05');
  assert.equal(signBody.x402Version, 2);
  assert.deepEqual(signBody.accepts, [challenge.accepts[0]]);
  // Rozo never sees the request body or the seller's credentials.
  assert.doesNotMatch(sign.body, /hello|seller-secret/);

  const replay = state.calls[2];
  assert.equal(replay.headers['payment-signature'], 'SIGNED-PAYLOAD');
  assert.equal(replay.body, '{"q":"hello"}');
  assert.equal(replay.headers['x-seller-key'], 'seller-secret');
  // The agent key never goes to the seller.
  assert.equal(replay.headers.authorization, undefined);
  assert.doesNotMatch(JSON.stringify(replay.headers), /ak_test/);
}));

test('pay: an x402 v1 challenge is refused locally; Rozo is never asked to sign', withKey(async () => {
  resetServer();
  state.routes['GET /v1paid'] = {
    status: 402,
    body: {
      x402Version: 1,
      accepts: [{ scheme: 'exact', network: 'base', maxAmountRequired: '1000', asset: x402.USDC_ASSET[x402.NETWORK_BASE], payTo: SELLER_EVM }],
    },
  };
  state.routes['POST /v1/x402/sign'] = { status: 200, body: { paymentSignature: 'V1SIG' } };
  await assert.rejects(
    flows.runPay({ url: `${ORIGIN}/v1paid` }, { sleep: noSleep }),
    (e) => e.code === 'X402_UNSUPPORTED_VERSION' && /Nothing was charged/.test(e.message),
  );
  assert.deepEqual(state.calls.map((c) => c.key), ['GET /v1paid']);
}));

test('pay: transient /sign failures are retried with the SAME idempotencyKey', withKey(async () => {
  resetServer();
  state.routes['GET /paid'] = paidEndpoint({ challenge: v2Challenge([v2Requirement()]) });
  state.routes['POST /v1/x402/sign'] = [
    { status: 502, body: { error: 'BAD_GATEWAY' } },
    { status: 500, body: { error: 'INTERNAL' } },
    { status: 200, body: { paymentSignature: 'SIG-AFTER-RETRY' } },
  ];
  const out = await flows.runPay({ url: `${ORIGIN}/paid` }, { sleep: noSleep });
  assert.equal(out.paid, true);
  assert.equal(out.payment.signAttempts, 3);
  const signCalls = state.calls.filter((c) => c.key === 'POST /v1/x402/sign').map((c) => JSON.parse(c.body));
  assert.equal(signCalls.length, 3);
  const keys = new Set(signCalls.map((b) => b.idempotencyKey));
  assert.equal(keys.size, 1, 'every retry must carry the same idempotencyKey');
  assert.equal(state.calls.at(-1).headers['payment-signature'], 'SIG-AFTER-RETRY');
}));

test('pay: retries are bounded and the error carries the idempotencyKey to reuse', withKey(async () => {
  resetServer();
  state.routes['GET /paid'] = paidEndpoint({ challenge: v2Challenge([v2Requirement()]) });
  state.routes['POST /v1/x402/sign'] = { status: 502, body: { error: 'BAD_GATEWAY' } };
  await assert.rejects(
    flows.runPay({ url: `${ORIGIN}/paid`, idempotencyKey: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' }, { sleep: noSleep }),
    (e) => e.details.idempotencyKey === 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' && e.details.attempts === 1 + flows.SIGN_RETRIES,
  );
  assert.equal(state.calls.filter((c) => c.key === 'POST /v1/x402/sign').length, 1 + flows.SIGN_RETRIES);
  // never replayed without a signature
  assert.equal(state.calls.filter((c) => c.key === 'GET /paid').length, 1);
}));

test('pay: --idempotency-key from a previous run is sent unchanged', withKey(async () => {
  resetServer();
  state.routes['GET /paid'] = paidEndpoint({ challenge: v2Challenge([v2Requirement()]) });
  state.routes['POST /v1/x402/sign'] = { status: 200, body: { paymentSignature: 'S' } };
  await flows.runPay({ url: `${ORIGIN}/paid`, idempotencyKey: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' }, { sleep: noSleep });
  const body = JSON.parse(state.calls.find((c) => c.key === 'POST /v1/x402/sign').body);
  assert.equal(body.idempotencyKey, 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
}));

test('pay: 503 from /sign is the friendly "x402 payer not enabled yet", not retried', withKey(async () => {
  resetServer();
  state.routes['GET /paid'] = paidEndpoint({ challenge: v2Challenge([v2Requirement()]) });
  state.routes['POST /v1/x402/sign'] = { status: 503, body: { error: 'X402_PAYER_OFF' } };
  await assert.rejects(
    flows.runPay({ url: `${ORIGIN}/paid` }, { sleep: noSleep }),
    (e) => e.code === 'X402_PAYER_DISABLED' && /x402 payer not enabled/.test(e.message),
  );
  assert.equal(state.calls.filter((c) => c.key === 'POST /v1/x402/sign').length, 1);
}));

test('balance and topup: 503 is the same friendly message', withKey(async () => {
  resetServer();
  state.routes['GET /v1/x402/balance'] = { status: 503, body: {} };
  state.routes['POST /v1/x402/topup'] = { status: 503, body: {} };
  await assert.rejects(flows.runBalance(), (e) => e.code === 'X402_PAYER_DISABLED');
  await assert.rejects(flows.runTopup({ amountUsd: '20', coin: 'usdt-solana' }), (e) => e.code === 'X402_PAYER_DISABLED');
}));

test('pay: a non-402 response passes through and nothing is signed', withKey(async () => {
  resetServer();
  state.routes['GET /free'] = { status: 200, body: { free: true } };
  const out = await flows.runPay({ url: `${ORIGIN}/free` }, { sleep: noSleep });
  assert.equal(out.paid, false);
  assert.deepEqual(out.body, { free: true });
  assert.equal(state.calls.length, 1);
}));

test('pay: seller rejects the payment (402 on replay) -> X402_PAYMENT_REJECTED, no second sign', withKey(async () => {
  resetServer();
  const challenge = v2Challenge([v2Requirement()]);
  state.routes['GET /paid'] = { status: 402, headers: { 'payment-required': b64({ ...challenge, error: 'invalid_signature' }) }, body: {} };
  state.routes['POST /v1/x402/sign'] = { status: 200, body: { paymentSignature: 'BAD' } };
  await assert.rejects(
    flows.runPay({ url: `${ORIGIN}/paid` }, { sleep: noSleep }),
    (e) => e.code === 'X402_PAYMENT_REJECTED' && /invalid_signature/.test(e.message),
  );
  assert.equal(state.calls.filter((c) => c.key === 'POST /v1/x402/sign').length, 1);
}));

test('pay: over budget is refused before Rozo is asked to sign', withKey(async () => {
  resetServer();
  state.routes['GET /paid'] = paidEndpoint({ challenge: v2Challenge([v2Requirement({ amount: '2000000' })]) });
  await assert.rejects(flows.runPay({ url: `${ORIGIN}/paid`, maxUsd: '1.00' }, { sleep: noSleep }), (e) => e.code === 'X402_OVER_BUDGET');
  assert.equal(state.calls.some((c) => c.key === 'POST /v1/x402/sign'), false);
}));

test('pay: a blacklisted payTo is refused before Rozo is asked to sign', withKey(async () => {
  resetServer();
  state.routes['GET /paid'] = paidEndpoint({
    challenge: v2Challenge([v2Requirement({ payTo: '0x5772FBe7a7817ef7F586215CA8b23b8dD22C8897' })]),
  });
  await assert.rejects(flows.runPay({ url: `${ORIGIN}/paid` }, { sleep: noSleep }), (e) => e.code === 'BLACKLIST_HIT');
  assert.equal(state.calls.some((c) => c.key === 'POST /v1/x402/sign'), false);
}));

test('pay: --dry-run reads the challenge and signs nothing', async () => {
  resetServer();
  state.routes['GET /paid'] = paidEndpoint({ challenge: v2Challenge([v2Requirement()]) });
  const out = await flows.runPay({ url: `${ORIGIN}/paid`, dryRun: true }, { sleep: noSleep });
  assert.equal(out.dryRun, true);
  assert.equal(out.plan.amountUsd, '0.01');
  assert.equal(state.calls.length, 1);
});

test('CLI previews by default; only approved terms or an explicit mandate can sign', withKey(async () => {
  resetServer();
  const url = `${ORIGIN}/paid`;
  const args = ['x402', 'pay', url];
  const previewArgs = parseX402Args(args);
  assert.equal(previewArgs.dryRun, true);
  assert.throws(() => parseX402Args([...args, '--preauthorized=off', '--max-usd', '1']), /true or false/);
  assert.throws(() => parseX402Args(['x402', 'topup', '1', '--with', 'usdc-solana', '--dry-run']), /only to x402 pay/);
  assert.equal(parseX402Args([...args, '--max-usd', '1']).dryRun, true);
  assert.throws(() => parseX402Args([...args, '--preauthorized']), /explicit --max-usd/);
  assert.equal(parseX402Args([...args, '--preauthorized', '--max-usd', '1']).dryRun, false);
  state.routes['GET /paid'] = paidEndpoint({ challenge: v2Challenge([v2Requirement()]) });
  const preview = await flows.runPay(previewArgs, { sleep: noSleep });
  assert.equal(state.calls.some(c => c.key === 'POST /v1/x402/sign'), false);
  const flags = ['--confirm-plan', preview.plan.confirmPlan, '--idempotency-key', preview.plan.idempotencyKey];
  const approved = parseX402Args([...args, ...flags]);
  assert.equal(approved.dryRun, false);
  assert.equal(parseX402Args([...args, ...flags, '--dry-run']).dryRun, true);
  assert.throws(() => parseX402Args([...args, '--confirm-plan', preview.plan.confirmPlan]), /idempotency-key/);
  for (const changed of [{ headers: { 'x-account': 'another-customer' } }, { maxUsd: '9.99' }]) {
    await assert.rejects(flows.runPay({ ...approved, ...changed }, { sleep: noSleep }), { code: 'X402_PLAN_CHANGED' });
    assert.equal(state.calls.some(c => c.key === 'POST /v1/x402/sign'), false);
  }
  for (const changes of [{ amount: '11000' }, { payTo: '0x2222222222222222222222222222222222222222' }]) {
    state.routes['GET /paid'] = paidEndpoint({ challenge: v2Challenge([v2Requirement(changes)]) });
    await assert.rejects(flows.runPay(approved, { sleep: noSleep }), { code: 'X402_PLAN_CHANGED' });
    assert.equal(state.calls.some(c => c.key === 'POST /v1/x402/sign'), false);
  }
  state.routes['GET /paid'] = paidEndpoint({ challenge: v2Challenge([v2Requirement()]) });
  state.routes['POST /v1/x402/sign'] = { status: 200, body: { paymentSignature: 'SIGNED', paymentId: 'xp_mock' } };
  assert.equal((await flows.runPay(approved, { sleep: noSleep })).paid, true);
  assert.equal(state.calls.filter(c => c.key === 'POST /v1/x402/sign').length, 1);
}));

test('bundled CLI requires a second, matching call before charging x402', withKey(async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const run = promisify(execFile);
  const args = ['scripts/dist/cli.js', 'x402', 'pay', `${ORIGIN}/paid`, '--json'];
  resetServer();
  state.routes['GET /paid'] = paidEndpoint({ challenge: v2Challenge([v2Requirement()]) });
  state.routes['POST /v1/x402/sign'] = { status: 200, body: { paymentSignature: 'SIGNED' } };
  const { plan, dryRun } = JSON.parse((await run(process.execPath, args)).stdout);
  const denied = await run(process.execPath, [...args, '--preauthorized', 'false', '--max-usd', '1']);
  assert.equal(JSON.parse(denied.stdout).dryRun, true);
  assert.equal(dryRun, true);
  assert.equal(state.calls.some(c => c.key === 'POST /v1/x402/sign'), false);
  const options = ['--confirm-plan', plan.confirmPlan, '--idempotency-key', plan.idempotencyKey];
  state.routes['GET /paid'] = paidEndpoint({ challenge: v2Challenge([v2Requirement({ amount: '9000' })]) });
  await assert.rejects(run(process.execPath, [...args, ...options]), e => JSON.parse(e.stdout).error.code === 'X402_PLAN_CHANGED');
  assert.equal(state.calls.some(c => c.key === 'POST /v1/x402/sign'), false);
  state.routes['GET /paid'] = paidEndpoint({ challenge: v2Challenge([v2Requirement()]) });
  assert.equal(JSON.parse((await run(process.execPath, [...args, ...options])).stdout).paid, true);
  assert.equal(state.calls.filter(c => c.key === 'POST /v1/x402/sign').length, 1);
}));

test('pay without a key explains how to get one', async () => {
  resetServer();
  state.routes['GET /paid'] = paidEndpoint({ challenge: v2Challenge([v2Requirement()]) });
  await assert.rejects(flows.runPay({ url: `${ORIGIN}/paid` }, { sleep: noSleep }), (e) => e.code === 'X402_NO_KEY' && /x402 topup/.test(e.message));
});

// ---------------------------------------------------------------------------
// Topup and balance
// ---------------------------------------------------------------------------

test('topup: creates a key once (0600 file), then sends {amount, token, chain} with it', async () => {
  resetServer();
  fs.rmSync(keyPath(), { force: true });
  state.routes['POST /v1/x402/keys'] = { status: 200, body: { key: 'ak_new_9876543210fedcba' } };
  state.routes['POST /v1/x402/topup'] = {
    status: 200,
    body: { orderId: 'ord_1', depositAddress: SELLER_SOL, payAmount: '20', creditUsd: '19.80', expiresAt: '2026-10-10T12:00:00Z' },
  };

  const out = await flows.runTopup({ amountUsd: '20', coin: 'usdt-solana' });
  assert.equal(out.keyCreated.keyMasked, 'ak_…dcba');
  assert.equal(out.deposit.address, SELLER_SOL);
  assert.equal(out.deposit.amount, '20');
  assert.equal(out.deposit.creditUsd, '19.80');
  assert.doesNotMatch(JSON.stringify(out), /ak_new_9876543210fedcba/);

  const stat = fs.statSync(keyPath());
  assert.equal(stat.mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(keyPath(), 'utf8').trim(), 'ak_new_9876543210fedcba');

  const topupCall = state.calls.find((c) => c.key === 'POST /v1/x402/topup');
  assert.deepEqual(JSON.parse(topupCall.body), { amount: '20', token: 'USDT', chain: '900', source: { chainId: '900', tokenSymbol: 'USDT' } });
  assert.equal(topupCall.headers.authorization, 'Bearer ak_new_9876543210fedcba');

  // Second topup reuses the stored key; no second /keys call.
  await flows.runTopup({ amountUsd: '5', coin: 'usdc-arbitrum' });
  assert.equal(state.calls.filter((c) => c.key === 'POST /v1/x402/keys').length, 1);
  const second = JSON.parse(state.calls.filter((c) => c.key === 'POST /v1/x402/topup')[1].body);
  assert.deepEqual(second, { amount: '5', token: 'USDC', chain: '42161', source: { chainId: '42161', tokenSymbol: 'USDC' } });

  // A native coin or sats is refused locally: no request reaches the router.
  const before = state.calls.length;
  await assert.rejects(flows.runTopup({ amountUsd: '5', coin: 'sol-solana' }), (e) => e.code === 'X402_TOPUP_SOURCE_UNSUPPORTED');
  await assert.rejects(flows.runTopup({ amountUsd: '5', coin: 'btc-lightning' }), (e) => e.code === 'X402_TOPUP_SOURCE_UNSUPPORTED');
  assert.equal(state.calls.length, before);
  fs.rmSync(keyPath(), { force: true });
});

test('topup: malformed and zero amounts refused locally', async () => {
  await assert.rejects(flows.runTopup({ amountUsd: '1e2', coin: 'usdt-solana' }), (e) => e.code === 'BAD_VALUE');
  await assert.rejects(flows.runTopup({ amountUsd: '0', coin: 'usdt-solana' }), (e) => e.code === 'BAD_VALUE');
});

test('topup: the range is the service\'s; its refusal message reaches the user verbatim', withKey(async () => {
  resetServer();
  const message = 'Top-up must be between $5 and $500.';
  state.routes['POST /v1/x402/topup'] = {
    status: 400,
    body: { ok: false, code: 'X402_TOPUP_AMOUNT_OUT_OF_RANGE', error: { code: 'X402_TOPUP_AMOUNT_OUT_OF_RANGE', message } },
  };
  await assert.rejects(
    flows.runTopup({ amountUsd: '4.99', coin: 'usdt-solana' }),
    (e) => e.code === 'X402_TOPUP_AMOUNT_OUT_OF_RANGE' && e.message === message,
  );
  assert.ok(state.calls.some((c) => c.key === 'POST /v1/x402/topup'), 'the request went to the service');
}));

test('topup: a blacklisted deposit address from the server is refused', withKey(async () => {
  resetServer();
  state.routes['POST /v1/x402/topup'] = {
    status: 200,
    body: { orderId: 'ord_2', depositAddress: 'AEEtekA2EBYVy3e5Xx8fD3GkjWSoCsLvLzdD6pZTgHiH', payAmount: '20', token: 'USDC', chain: '900' },
  };
  await assert.rejects(flows.runTopup({ amountUsd: '20', coin: 'usdc-solana' }), (e) => e.code === 'BLACKLIST_HIT');
}));

test('balance: sends the key, returns balance fields', withKey(async () => {
  resetServer();
  state.routes['GET /v1/x402/balance'] = { status: 200, body: { balanceUsd: '19.80', limits: { perPaymentUsd: '5', dailyUsd: '100' } } };
  const out = await flows.runBalance();
  assert.equal(out.balanceUsd, '19.80');
  assert.equal(out.limits.dailyUsd, '100');
  assert.equal(state.calls[0].headers.authorization, `Bearer ${TEST_KEY}`);
}));

test('pay: replay failing after signing keeps the idempotencyKey (no silent second charge)', withKey(async () => {
  resetServer();
  const challenge = v2Challenge([v2Requirement()]);
  state.routes['POST /v1/x402/sign'] = { status: 200, body: { paymentSignature: 'S', paymentId: 'xp_9' } };
  // First call answers 402; every paid replay dies at the network layer.
  let n = 0;
  const realFetch = globalThis.fetch;
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith('/paid')) {
      n += 1;
      if (n > 1) throw new TypeError('socket hang up');
      return new Response('{}', { status: 402, headers: { 'payment-required': b64(challenge) } });
    }
    return realFetch(url, init);
  };
  await assert.rejects(
    flows.runPay({ url: `${ORIGIN}/paid`, idempotencyKey: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' }, { sleep: noSleep, fetchImpl }),
    (e) =>
      e.code === 'X402_REPLAY_FAILED' &&
      e.details.idempotencyKey === 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' &&
      e.details.paymentId === 'xp_9' &&
      e.details.signed === true,
  );
  assert.equal(n, 3, 'one unpaid call plus exactly two paid replays');
}));

test('pay: the request URL (query may hold seller credentials) is never sent to Rozo', withKey(async () => {
  resetServer();
  // v2 challenge in a JSON body with no top-level resource
  state.routes['GET /noresource'] = (req) =>
    req.headers['payment-signature']
      ? { status: 200, body: { ok: true } }
      : { status: 402, body: { x402Version: 2, accepts: [v2Requirement({ amount: '1000' })] } };
  state.routes['POST /v1/x402/sign'] = { status: 200, body: { paymentSignature: 'S' } };
  await flows.runPay({ url: `${ORIGIN}/noresource?api_key=seller-secret-123` }, { sleep: noSleep });
  const sign = state.calls.find((c) => c.key === 'POST /v1/x402/sign');
  assert.doesNotMatch(sign.body, /seller-secret-123|api_key/);
  assert.equal('resource' in JSON.parse(sign.body), false);
}));

test('topup: router response shape (paymentId + deposit.{chainId,tokenSymbol,address,amount}) is read', withKey(async () => {
  resetServer();
  state.routes['POST /v1/x402/topup'] = {
    status: 200,
    body: { ok: true, paymentId: 'pay_1', expiresAt: '2026-10-10T12:00:00Z', deposit: { chainId: '900', tokenSymbol: 'USDT', address: SELLER_SOL, memo: null, amount: '20' }, creditUsd: '19.80' },
  };
  const out = await flows.runTopup({ amountUsd: '20', coin: 'usdt-solana' });
  assert.equal(out.deposit.orderId, 'pay_1');
  assert.equal(out.deposit.address, SELLER_SOL);
  assert.equal(out.deposit.amount, '20');
  assert.equal(out.deposit.creditUsd, '19.80');
  assert.equal(out.deposit.chain, '900');
}));

test('topup: a deposit for a different coin than requested is withheld', withKey(async () => {
  resetServer();
  // e.g. a router that ignored the requested source and fell back to Base USDC
  state.routes['POST /v1/x402/topup'] = {
    status: 200,
    body: { paymentId: 'pay_2', deposit: { chainId: '8453', tokenSymbol: 'USDC', address: SELLER_EVM, amount: '20' } },
  };
  await assert.rejects(
    flows.runTopup({ amountUsd: '20', coin: 'usdt-solana' }),
    (e) => e.code === 'X402_TOPUP_MISMATCH' && !JSON.stringify(e).includes(SELLER_EVM),
  );
}));

const STELLAR_HUB = 'G' + 'A'.repeat(55);

test('topup: a Stellar deposit without its memo is withheld (address never returned)', withKey(async () => {
  for (const memo of [undefined, null, '', '   ', 12345]) {
    resetServer();
    state.routes['POST /v1/x402/topup'] = {
      status: 200,
      body: { paymentId: 'pay_s1', deposit: { chainId: '1500', tokenSymbol: 'USDC', address: STELLAR_HUB, amount: '20', ...(memo === undefined ? {} : { memo }) } },
    };
    await assert.rejects(
      flows.runTopup({ amountUsd: '20', coin: 'usdc-stellar' }),
      (e) => e.code === 'DEPOSIT_MEMO_REQUIRED' && /address is withheld/.test(e.message) && !JSON.stringify({ m: e.message, d: e.details }).includes(STELLAR_HUB),
      `memo ${JSON.stringify(memo)}`,
    );
  }
}));

test('topup: a Stellar deposit always states memo type MEMO_TEXT, even for a numeric-looking memo', withKey(async () => {
  for (const memoType of [undefined, 'text', 'MEMO_TEXT']) {
    resetServer();
    state.routes['POST /v1/x402/topup'] = {
      status: 200,
      body: { paymentId: 'pay_s2', deposit: { chainId: '1500', tokenSymbol: 'USDC', address: STELLAR_HUB, amount: '20', memo: '65371582', ...(memoType ? { memoType } : {}) } },
    };
    const out = await flows.runTopup({ amountUsd: '20', coin: 'usdc-stellar' });
    assert.equal(out.deposit.address, STELLAR_HUB);
    assert.equal(out.deposit.memo, '65371582');
    assert.equal(out.deposit.memoType, 'MEMO_TEXT');
  }
  // A different stated type is refused rather than overwritten.
  resetServer();
  state.routes['POST /v1/x402/topup'] = {
    status: 200,
    body: { paymentId: 'pay_s3', deposit: { chainId: '1500', tokenSymbol: 'USDC', address: STELLAR_HUB, amount: '20', memo: '65371582', memoType: 'MEMO_ID' } },
  };
  await assert.rejects(
    flows.runTopup({ amountUsd: '20', coin: 'usdc-stellar' }),
    (e) => e.code === 'DEPOSIT_MEMO_TYPE' && !e.message.includes(STELLAR_HUB),
  );
  // An address misplaced into memoType is not echoed either.
  resetServer();
  state.routes['POST /v1/x402/topup'] = {
    status: 200,
    body: { paymentId: 'pay_s4', deposit: { chainId: '1500', tokenSymbol: 'USDC', address: STELLAR_HUB, amount: '20', memo: '65371582', memoType: STELLAR_HUB } },
  };
  await assert.rejects(
    flows.runTopup({ amountUsd: '20', coin: 'usdc-stellar' }),
    (e) => e.code === 'DEPOSIT_MEMO_TYPE' && !JSON.stringify({ m: e.message, d: e.details }).includes(STELLAR_HUB),
  );
}));

test('bundled CLI topup prints the Stellar memo with MEMO_TEXT, and no address when the memo is missing', withKey(async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const run = promisify(execFile);
  const args = ['scripts/dist/cli.js', 'x402', 'topup', '20', '--with', 'usdc-stellar'];
  resetServer();
  state.routes['POST /v1/x402/topup'] = {
    status: 200,
    body: { paymentId: 'pay_c1', deposit: { chainId: '1500', tokenSymbol: 'USDC', address: STELLAR_HUB, amount: '20', memo: '65371582' } },
  };
  const ok = (await run(process.execPath, args)).stdout;
  assert.match(ok, /Amount\s+20 USDC/);
  assert.match(ok, /Memo\s+65371582\s+\(required, MEMO_TEXT\)/);
  assert.ok(ok.includes(STELLAR_HUB));

  resetServer();
  state.routes['POST /v1/x402/topup'] = {
    status: 200,
    body: { paymentId: 'pay_c2', deposit: { chainId: '1500', tokenSymbol: 'USDC', address: STELLAR_HUB, amount: '20' } },
  };
  await assert.rejects(run(process.execPath, args), (e) => {
    const all = `${e.stdout}${e.stderr}`;
    return /DEPOSIT_MEMO_REQUIRED|requires a memo/.test(all) && !all.includes(STELLAR_HUB);
  });
}));

test('topup: a missing, zero, negative or unparsable deposit amount is withheld', withKey(async () => {
  for (const amount of [undefined, null, '', '0', '0.00', '-5', 'abc', '1e2', SELLER_SOL]) {
    resetServer();
    state.routes['POST /v1/x402/topup'] = {
      status: 200,
      body: { paymentId: 'pay_a1', deposit: { chainId: '900', tokenSymbol: 'USDT', address: SELLER_SOL, ...(amount === undefined ? {} : { amount }) } },
    };
    await assert.rejects(
      flows.runTopup({ amountUsd: '20', coin: 'usdt-solana' }),
      (e) => e.code === 'DEPOSIT_INCOMPLETE' && /address is withheld/.test(e.message) && !e.message.includes(SELLER_SOL),
      `amount ${JSON.stringify(amount)}`,
    );
  }
}));

test('pay: a 503 X402_RETRY is retried with the same key; X402_PAYER_SHADOW is "not enabled yet"', withKey(async () => {
  resetServer();
  state.routes['GET /paid'] = paidEndpoint({ challenge: v2Challenge([v2Requirement()]) });
  state.routes['POST /v1/x402/sign'] = [
    { status: 503, body: { ok: false, code: 'X402_RETRY', error: { code: 'X402_RETRY', message: 'Transient signing conflict.' } } },
    { status: 200, body: { ok: true, header: 'PAYMENT-SIGNATURE', paymentSignature: 'S2', paymentId: 'p' } },
  ];
  const out = await flows.runPay({ url: `${ORIGIN}/paid` }, { sleep: noSleep });
  assert.equal(out.payment.signAttempts, 2);
  const keys = state.calls.filter((c) => c.key === 'POST /v1/x402/sign').map((c) => JSON.parse(c.body).idempotencyKey);
  assert.equal(new Set(keys).size, 1);

  resetServer();
  state.routes['GET /paid'] = paidEndpoint({ challenge: v2Challenge([v2Requirement()]) });
  state.routes['POST /v1/x402/sign'] = { status: 503, body: { ok: false, code: 'X402_PAYER_SHADOW', error: { code: 'X402_PAYER_SHADOW', message: 'shadow' } } };
  await assert.rejects(flows.runPay({ url: `${ORIGIN}/paid` }, { sleep: noSleep }), (e) => e.code === 'X402_PAYER_DISABLED' && e.details.serverCode === 'X402_PAYER_SHADOW');
}));

test('balance: router field names become limits', withKey(async () => {
  resetServer();
  state.routes['GET /v1/x402/balance'] = { status: 200, body: { ok: true, mode: 'on', status: 'active', balanceUsd: '9.5', perTxLimitUsd: '5', dailyLimitUsd: '100', spentTodayUsd: '0.5', payToAllowlist: null } };
  const out = await flows.runBalance();
  assert.equal(out.limits.perPaymentUsd, '5');
  assert.equal(out.limits.dailyUsd, '100');
  assert.equal(out.mode, 'on');
}));
