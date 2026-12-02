import { open, unlink } from 'node:fs/promises';
import { parseArgs } from 'node:util';

import { resolvePreset } from './lib/cli-args.mjs';
import { SkillError } from './lib/output.mjs';

const ORIGIN = 'https://apiserver.mpprouter.dev';
const PREFIX = '/v1/bitrefill/managed';
const ID = /^[A-Za-z0-9_-]{1,100}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const FACE_VALUE = /^(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/;
const CURRENCY = /^[A-Z]{3}$/;
const USDC = /^(?:0|[1-9]\d{0,11})(?:\.\d{1,6})?$/;

export const GIFT_HELP = `Managed gift cards (allowlisted buyers)
  gift intent <brand-or-request> [--country <ISO2>] [--face-value <amount> --currency <ISO3>]
  gift search <name>
  gift quote <productId> <faceValue> --currency <ISO3> --request-id <uuid>
  gift order <quoteId> --with <token-chain> --confirm
  gift status <orderId>
  gift reveal <orderId> --output <new-private-file> --confirm

The face value is in the card's own currency (e.g. 50 SGD); it is never read as USD.
The quote reserves one unpaid invoice. Use the same request UUID when retrying.
The order returns a hosted deposit link. A reveal consumes delivery once.
Each buyer needs their own ROZO_BITREFILL_OWNER_KEY in the process environment
(it is not read from .env). Add --json if desired.`;

/** Exact decimal compare in 6-decimal fixed point ("20" equals "20.00"). */
function units(value) {
  const s = String(value);
  if (!/^\d{1,12}(?:\.\d{1,6})?$/.test(s)) return null;
  const [whole, fraction = ''] = s.split('.');
  return BigInt(whole + fraction.padEnd(6, '0'));
}

function sameDecimal(a, b) {
  const x = units(a), y = units(b);
  return x !== null && x === y;
}

function invalid(message) {
  throw new SkillError('GIFT_INVALID_ARGUMENT', message);
}

function invalidResponse() {
  throw new SkillError('GIFT_INVALID_RESPONSE', 'Unexpected managed checkout response.');
}

function validId(value) {
  return typeof value === 'string' && ID.test(value);
}

function fundingView(record, status) {
  if (record == null) return {};
  const { due, received, remaining, excess, canTopUp } = record;
  const values = [due, received, remaining, excess];
  if (typeof canTopUp !== 'boolean' || !values.every(value =>
    typeof value === 'string' && /^\d{1,30}(?:\.\d{1,18})?$/.test(value))) invalidResponse();
  const [expected, paid, short, over] = values.map(value => {
    const [whole, fraction = ''] = value.split('.');
    return BigInt(whole + fraction.padEnd(18, '0'));
  });
  if (expected <= 0n || short !== (expected > paid ? expected - paid : 0n) ||
      over !== (paid > expected ? paid - expected : 0n) ||
      (canTopUp && (status !== 'awaiting_payment' || paid === 0n || short === 0n))) invalidResponse();
  return { funding: { due, received, remaining, excess, canTopUp } };
}

function link(value, path) {
  if (typeof value !== 'string' || !value.startsWith(ORIGIN + PREFIX + path)) invalidResponse();
  const token = value.slice((ORIGIN + PREFIX + path).length);
  if (!validId(token)) invalidResponse();
  return value;
}

// Only recognized fields from this fixed origin reach the transcript. In
// particular, status and deposit instructions can never return a provider URL.
export async function runManagedGift(argv, { env = process.env, request = fetch } = {}) {
  if (argv.length === 0 || argv.includes('--help')) return { help: GIFT_HELP };
  const [command, ...args] = argv;
  const actions = {
    intent: ['country', 'value-usd', 'face-value', 'currency'], search: [], quote: ['request-id', 'currency'], order: ['with', 'confirm'],
    status: [], reveal: ['output', 'confirm'],
  };
  if (!Object.hasOwn(actions, command)) invalid(GIFT_HELP);
  const options = { json: { type: 'boolean' } };
  for (const name of actions[command]) options[name] = { type: name === 'confirm' ? 'boolean' : 'string' };
  const { positionals, values } = parseArgs({ args, options, allowPositionals: true });
  if (positionals.length !== (command === 'quote' ? 2 : 1)) invalid(GIFT_HELP);
  const [target, quoteFace] = positionals;
  if (['search', 'intent'].includes(command) ? (!target.trim() || target.length > 100) : !validId(target)) invalid(GIFT_HELP);
  let intentQuery, faceValue, faceCurrency;
  if (command === 'intent') {
    const country = values.country;
    if (values['value-usd'] !== undefined && (values.currency !== undefined || values['face-value'] !== undefined)) invalid(GIFT_HELP);
    faceValue = values['value-usd'] ?? values['face-value'];
    faceCurrency = values['value-usd'] === undefined ? values.currency : 'USD';
    if (faceCurrency !== undefined && !CURRENCY.test(faceCurrency)) invalid(GIFT_HELP);
    if (country !== undefined && !/^[A-Z]{2}$/.test(country)) invalid(GIFT_HELP);
    if (faceValue !== undefined && (!FACE_VALUE.test(faceValue) || Number(faceValue) <= 0)) invalid(GIFT_HELP);
    // "50" without a currency is ambiguous: ask, never assume USD.
    const missing = [...(!country ? ['country'] : []), ...(!faceValue || !faceCurrency ? ['faceValueAndCurrency'] : [])];
    if (missing.length) return { status: 'clarify', missing };
    const netflix = /netflix/i.test(target), grabFood = /grab[ -]*food/i.test(target);
    if (netflix && grabFood) invalid('Choose one brand per gift request.');
    intentQuery = netflix ? 'netflix' : grabFood ? 'grab food' : target.trim().toLowerCase();
  }
  if (command === 'quote') {
    if (!UUID.test(values['request-id'] ?? '') || !FACE_VALUE.test(quoteFace) || Number(quoteFace) <= 0) invalid(GIFT_HELP);
    if (values.currency === undefined) return { status: 'clarify', missing: ['faceCurrency'] };
    if (!CURRENCY.test(values.currency)) invalid(GIFT_HELP);
  }

  const key = env.ROZO_BITREFILL_OWNER_KEY;
  if (!key) throw new SkillError('GIFT_OWNER_AUTH_REQUIRED', 'This buyer needs an allowlisted owner credential.');
  async function requestOk(path, method = 'GET', body, extra = {}) {
    let response;
    try {
      response = await request(ORIGIN + PREFIX + path, {
        method,
        headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', ...extra },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'error', signal: AbortSignal.timeout(25000),
      });
    } catch {
      throw new SkillError('GIFT_REQUEST_UNCONFIRMED', 'Router response unavailable. Check status before taking further action.');
    }
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      const code = data?.error?.code ?? data?.code ?? data?.error;
      const safe = typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(code);
      throw new SkillError(safe ? code : 'GIFT_REQUEST_FAILED', 'Managed checkout returned HTTP ' + response.status + '.');
    }
    return response;
  }
  async function api(...args) {
    return (await requestOk(...args)).json().catch(invalidResponse);
  }

  if (command === 'intent') {
    const country = values.country;
    const params = new URLSearchParams({ q: intentQuery, country, faceValue, faceCurrency });
    const data = await api('/products?' + params);
    if (!Array.isArray(data?.products)) invalidResponse();
    const brandMatches = row => intentQuery !== 'grab food' || /^grab[ _-]*food(?:[ _-]|$)/i.test(row.productId);
    const products = data.products.map(row => {
      if (!validId(row?.productId) || row.country !== country || row.faceCurrency !== faceCurrency ||
          !sameDecimal(row.faceValue, faceValue)) invalidResponse();
      return { productId: row.productId, country, faceValue, faceCurrency };
    }).filter(brandMatches);
    const others = data.otherCurrencyProducts ?? [];
    if (!Array.isArray(others)) invalidResponse();
    const otherCurrencyProducts = others.map(row => {
      if (!validId(row?.productId) || row.country !== country || typeof row.otherFaceCurrency !== 'string' ||
          !CURRENCY.test(row.otherFaceCurrency) || row.otherFaceCurrency === faceCurrency) invalidResponse();
      return { productId: row.productId, country, faceCurrency: row.otherFaceCurrency };
    }).filter(brandMatches);
    // The card exists but in another face currency: ask the buyer which they
    // mean. Never convert the amount between currencies.
    if (!products.length && otherCurrencyProducts.length) return { status: 'face_currency_mismatch', products, otherCurrencyProducts };
    return { status: products.length ? 'confirm_product' : 'no_match', products, ...(otherCurrencyProducts.length ? { otherCurrencyProducts } : {}) };
  }
  if (command === 'search') {
    const data = await api('/products?q=' + encodeURIComponent(target));
    if (!Array.isArray(data?.products)) invalidResponse();
    return { products: data.products.map(row => {
      if (!validId(row?.productId)) invalidResponse();
      return { productId: row.productId };
    }) };
  }
  if (command === 'quote') {
    const faceCurrency = values.currency;
    const q = await api(
      '/quotes', 'POST', { productId: target, faceValue: quoteFace, faceCurrency }, { 'Idempotency-Key': values['request-id'] },
    );
    const { quoteId, productId, faceValue: face, invoiceAmount, fee, total, expiresAt } = q ?? {};
    // Three separate amounts: the card in its own currency, the supplier's
    // locked USDC price, and the buyer's USDC total = price + fee exactly.
    if (!validId(quoteId) || productId !== target || q.faceCurrency !== faceCurrency || !sameDecimal(face, quoteFace) ||
        q.invoiceCurrency !== 'USDC' || q.totalCurrency !== 'USDC' ||
        ![invoiceAmount, fee, total].every(v => typeof v === 'string' && USDC.test(v)) ||
        units(total) !== units(invoiceAmount) + units(fee) ||
        !(Date.parse(expiresAt) > Date.now())) invalidResponse();
    return {
      quoteId, productId,
      faceValue: face, faceCurrency,
      supplierQuote: { amount: invoiceAmount, currency: 'USDC' },
      serviceFee: { amount: fee, currency: 'USDC' },
      total: { amount: total, currency: 'USDC' },
      expiresAt,
    };
  }
  if (command === 'order') {
    if (!values.confirm || !values.with) invalid(GIFT_HELP);
    const { chainId, tokenSymbol } = resolvePreset(values.with);
    const { orderId, paymentUrl, expiresAt, status } = await api('/orders', 'POST', { quoteId: target, chainId, tokenSymbol });
    if (orderId !== target || !validId(status)) invalidResponse();
    if (status !== 'awaiting_payment') return { orderId, status };
    if (!(Date.parse(expiresAt) > Date.now())) invalidResponse();
    return { orderId, status, expiresAt, paymentUrl: link(paymentUrl, '/pay/') };
  }

  const orderPath = '/orders/' + target;
  if (command === 'reveal' && (!values.confirm || !values.output)) invalid(GIFT_HELP);
  const record = await api(orderPath);
  const { orderId, status, viewUrl, funding, claimable } = record ?? {};
  if (orderId !== target || !validId(status) || typeof claimable !== 'boolean' || claimable !== Boolean(viewUrl)) invalidResponse();
  // viewUrl carries the one-time view token. It is used only inside this
  // process for the reveal request and is never returned or printed.
  if (viewUrl) link(viewUrl, orderPath + '/view/');
  if (command === 'status') {
    const face = CURRENCY.test(record.faceCurrency ?? '') && units(record.faceValue) !== null
      ? { faceValue: record.faceValue, faceCurrency: record.faceCurrency } : {};
    return {
      orderId, status, ...face, ...fundingView(funding, status), claimable,
      ...(claimable ? { next: 'The buyer can save the card privately with: rozo-checkout gift reveal ' + orderId +
        ' --output <new-private-file> --confirm (consumes the one-time claim).' } : {}),
    };
  }
  if (!claimable) throw new SkillError('GIFT_NOT_CLAIMABLE', 'Check order status for delivery.');

  // Obtain an exclusive file descriptor before consuming the one-time claim.
  // Never print the merchant code, PIN, link or response body.
  const output = await open(values.output, 'wx', 0o600);
  let written = false, failure;
  try {
    let response;
    try {
      response = await request(viewUrl, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
        body: '{}', redirect: 'error', signal: AbortSignal.timeout(25000),
      });
    } catch {
      response = null;
    }
    if (response && response.status >= 400 && response.status < 500) {
      // A refused claim (not the owner, already revealed, no longer claimable)
      // consumed nothing for this request; leave no empty file behind.
      const data = await response.json().catch(() => ({}));
      const code = data?.error?.code ?? data?.code ?? data?.error;
      failure = new SkillError(typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(code) ? code : 'GIFT_NOT_CLAIMABLE',
        'The claim was refused (HTTP ' + response.status + '). Nothing was saved. Check order status.');
    } else if (!response || !response.ok) {
      failure = new SkillError('GIFT_REVEAL_UNCONFIRMED',
        'Router response unavailable. The one-time claim may have been consumed. Check order status; ' +
        'if it shows delivered, contact Rozo support with order ID ' + orderId + '.');
    } else {
      const bytes = new Uint8Array(await response.arrayBuffer());
      let data;
      try { data = JSON.parse(new TextDecoder().decode(bytes)); } catch { /* Preserve an unrecognized claim below. */ }
      const recognized = data?.redemption && typeof data.redemption === 'object' && !Array.isArray(data.redemption);
      // From here on the claim is consumed: keep the file even if writing fails.
      written = true;
      await output.writeFile(recognized ? JSON.stringify(data.redemption) + '\n' : bytes);
      await output.sync();
      if (!recognized) failure = new SkillError('GIFT_REVEAL_UNCONFIRMED',
        'The claim was consumed but its format was not recognized. The raw response is in the private file. ' +
        'Keep it private and contact Rozo support with order ID ' + orderId + '.');
    }
  } catch {
    failure = new SkillError('GIFT_REVEAL_UNCONFIRMED',
      'The one-time claim may have been consumed. Check the private file and order status. ' +
      'If the file is empty or incomplete, contact Rozo support with order ID ' + orderId + '. Keep the file private.');
  } finally {
    await output.close();
    if (!written) await unlink(values.output).catch(() => {});
  }
  if (failure) throw failure;
  return { orderId, saved: true };
}
