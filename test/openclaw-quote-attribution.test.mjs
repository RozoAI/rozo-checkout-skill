import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { capture } from '../scripts/src/lib/output.mjs';
import { run as runQuote } from '../scripts/src/quote.mjs';
import { parseCliArgs } from '../scripts/src/lib/cli-args.mjs';
import { buildOpenClawQuoteAttribution, quoteInvoice, createInvoice } from '../scripts/src/lib/api.mjs';

const id = '3f2b8c1e-9a4d-4b7e-8c21-0d5e6f7a8b9c';
const installId = () => id;

test('only explicit opt-in sources attach anonymous quote identity', () => {
  for (const utmSource of ['openclaw', 'openclaw-first-touch']) {
    assert.deepEqual(buildOpenClawQuoteAttribution({ utmSource, env: {}, installId }),
      { utm_source: utmSource, install_id: id });
  }
  for (const utmSource of [undefined, 'skill', 'youtube', 'clawhub', 'bad']) {
    assert.equal(buildOpenClawQuoteAttribution({ utmSource, env: {}, installId: () => {
      throw new Error('ordinary quote must not look up identity');
    } }), undefined);
  }
});

test('respects anonymous identity opt-out and explicit source precedence', () => {
  assert.equal(buildOpenClawQuoteAttribution({ utmSource: 'openclaw', env: { ROZO_CHECKOUT_ANON_ID: 'off' }, installId }), undefined);
  assert.equal(buildOpenClawQuoteAttribution({ utmSource: 'youtube', env: { ROZO_CHECKOUT_UTM_SOURCE: 'openclaw' }, installId }), undefined);
  assert.equal(buildOpenClawQuoteAttribution({ utmSource: 'openclaw', env: {}, installId: () => 'invalid' }), undefined);
});

test('quote wire stays unchanged when anonymous attribution opted out', async () => {
  const old = process.env.ROZO_CHECKOUT_ANON_ID;
  process.env.ROZO_CHECKOUT_ANON_ID = 'off';
  const prev = globalThis.fetch;
  let body;
  globalThis.fetch = async (url, opts) => {
    body = JSON.parse(opts.body);
    return new Response('{}', { status: 200 });
  };
  try {
    await quoteInvoice({ linkId: 'test-placeholder', utmSource: 'openclaw' });
    assert.deepEqual(body, { payment_id: 'test-placeholder' });
  } finally {
    globalThis.fetch = prev;
    if (old === undefined) delete process.env.ROZO_CHECKOUT_ANON_ID;
    else process.env.ROZO_CHECKOUT_ANON_ID = old;
  }
});

test('explicit quote and create wire use the same anonymous install, not a credential on quote', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rozo-claw-test-'));
  const old = { ...process.env };
  const prev = globalThis.fetch;
  const bodies = [];
  try {
    process.env.ROZO_CHECKOUT_STATE_DIR = path.join(root, 'state');
    process.env.ROZO_CHECKOUT_ANON_ID = 'on';
    process.env.OPENROUTER_API_KEY = 'synthetic-fixture-do-not-use';
    globalThis.fetch = async (_url, opts) => {
      bodies.push(JSON.parse(opts.body));
      return new Response('{}', { status: 200 });
    };
    await quoteInvoice({ linkId: 'test-placeholder', utmSource: 'openclaw' });
    await createInvoice({ linkId: 'test-placeholder', source: {chainId: 56, tokenSymbol: 'USDT'}, quoteReceipt: 'synthetic-receipt', utmSource: 'openclaw' });
    assert.match(bodies[0].attribution.install_id, /^[0-9a-f-]{36}$/);
    assert.deepEqual(bodies[0].attribution, {
      utm_source: 'openclaw', install_id: bodies[1].attribution.install_id,
    });
    assert.ok(!JSON.stringify(bodies[0]).includes('synthetic-fixture'));
    assert.equal(bodies[1].attribution.utm_source, 'openclaw');
    assert.equal(bodies[1].quoteReceipt, 'synthetic-receipt');
  } finally {
    globalThis.fetch = prev;
    for (const key of ['ROZO_CHECKOUT_STATE_DIR','ROZO_CHECKOUT_ANON_ID','OPENROUTER_API_KEY']) {
      if (old[key] === undefined) delete process.env[key];
      else process.env[key] = old[key];
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('quote wrapper uses explicit flag from CLI parser, leaving generic env label overridden', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rozo-claw-wrapper-'));
  const old = { ...process.env };
  const prev = globalThis.fetch;
  let body;
  try {
    process.env.ROZO_CHECKOUT_STATE_DIR = path.join(root, 'state');
    process.env.ROZO_CHECKOUT_ANON_ID = 'on';
    process.env.ROZO_CHECKOUT_UTM_SOURCE = 'youtube';
    globalThis.fetch = async (_url, opts) => {
      body = JSON.parse(opts.body);
      return new Response(JSON.stringify({
        linkId: 'paymentSession_mock_openclaw', merchant: 'OpenRouter, Inc',
        invoice: { amount: '10', currency: 'USD' }, quoteReceipt: 'synthetic-receipt',
      }), { status: 200 });
    };
    const opts = parseCliArgs(['quote', 'paymentSession_mock_openclaw', '--utm-source', 'openclaw']);
    await capture(() => runQuote(['--url', opts.target, '--utm-source', opts.utmSource]));
    assert.equal(body.attribution.utm_source, 'openclaw');
    assert.match(body.attribution.install_id, /^[0-9a-f-]{36}$/);
    await capture(() => runQuote(['--url', opts.target, '--utm-source', 'youtube']));
    assert.equal(body.attribution, undefined);
  } finally {
    globalThis.fetch = prev;
    for (const key of ['ROZO_CHECKOUT_STATE_DIR','ROZO_CHECKOUT_ANON_ID','ROZO_CHECKOUT_UTM_SOURCE']) {
      if (old[key] === undefined) delete process.env[key];
      else process.env[key] = old[key];
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});
