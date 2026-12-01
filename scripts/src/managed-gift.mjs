import { open } from 'node:fs/promises';
import { parseArgs } from 'node:util';

import { resolvePreset } from './lib/cli-args.mjs';
import { SkillError } from './lib/output.mjs';

const ORIGIN = 'https://apiserver.mpprouter.dev';
const PREFIX = '/v1/bitrefill/managed';
const ID = /^[A-Za-z0-9_-]{1,100}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

export const GIFT_HELP = `Managed gift cards (allowlisted buyers)
  gift intent <brand-or-request> [--country <ISO2>] [--face-value <amount> --currency <ISO3>]
  gift search <name>
  gift quote <productId> <faceValueUsd> --request-id <uuid>
  gift order <quoteId> --with <token-chain> --confirm
  gift status <orderId>
  gift reveal <orderId> --output <new-private-file> --confirm

The quote reserves one unpaid invoice. Use the same request UUID when retrying.
The order returns a hosted deposit link. A reveal consumes delivery once.
Each buyer needs their own ROZO_BITREFILL_OWNER_KEY. Add --json if desired.`;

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
    intent: ['country', 'value-usd', 'face-value', 'currency'], search: [], quote: ['request-id'], order: ['with', 'confirm'],
    status: [], reveal: ['output', 'confirm'],
  };
  if (!Object.hasOwn(actions, command)) invalid(GIFT_HELP);
  const options = { json: { type: 'boolean' } };
  for (const name of actions[command]) options[name] = { type: name === 'confirm' ? 'boolean' : 'string' };
  const { positionals, values } = parseArgs({ args, options, allowPositionals: true });
  if (positionals.length !== (command === 'quote' ? 2 : 1)) invalid(GIFT_HELP);
  const [target, valueUsd] = positionals;
  if (['search', 'intent'].includes(command) ? (!target.trim() || target.length > 100) : !validId(target)) invalid(GIFT_HELP);
  let intentQuery, faceValue, faceCurrency;
  if (command === 'intent') {
    const country = values.country;
    if (values['value-usd'] !== undefined && (values.currency !== undefined || values['face-value'] !== undefined)) invalid(GIFT_HELP);
    faceValue = values['value-usd'] ?? values['face-value'];
    faceCurrency = values['value-usd'] === undefined ? values.currency : 'USD';
    if (faceCurrency !== undefined && !/^[A-Z]{3}$/.test(faceCurrency)) invalid(GIFT_HELP);
    if (country !== undefined && !/^[A-Z]{2}$/.test(country)) invalid(GIFT_HELP);
    if (faceValue !== undefined && (!/^(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/.test(faceValue) || Number(faceValue) <= 0)) invalid(GIFT_HELP);
    const missing = [...(!country ? ['country'] : []), ...(!faceValue || !faceCurrency ? ['faceValueAndCurrency'] : [])];
    if (missing.length) return { status: 'clarify', missing };
    const netflix = /netflix/i.test(target), grabFood = /grab[ -]*food/i.test(target);
    if (netflix && grabFood) invalid('Choose one brand per gift request.');
    intentQuery = netflix ? 'netflix' : grabFood ? 'grab food' : target.trim().toLowerCase();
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
      if (!validId(row?.productId) || faceCurrency !== 'USD' || row.currency !== 'USD' || row.country !== country || row.valueUsd !== faceValue) invalidResponse();
      return { productId: row.productId, country, currency: 'USD', valueUsd: faceValue };
    }).filter(brandMatches);
    const unsupported = data.unsupportedProducts ?? [];
    if (!Array.isArray(unsupported)) invalidResponse();
    const unsupportedProducts = unsupported.map(row => {
      if (!validId(row?.productId) || row.country !== country || typeof row.unsupportedFaceCurrency !== 'string' ||
          !/^[A-Z]{3}$/.test(row.unsupportedFaceCurrency) || row.unsupportedFaceCurrency === 'USD') invalidResponse();
      return { productId: row.productId, country, unsupportedFaceCurrency: row.unsupportedFaceCurrency };
    }).filter(brandMatches);
    if (!products.length && unsupportedProducts.length) return { status: 'unsupported_face_currency', products, unsupportedProducts };
    return { status: products.length ? 'confirm_product' : 'no_match', products, ...(unsupportedProducts.length ? { unsupportedProducts } : {}) };
  }
  if (command === 'search') {
    const data = await api('/products?q=' + encodeURIComponent(target));
    if (!Array.isArray(data?.products)) invalidResponse();
    return { products: data.products.map(({ productId, currency }) => {
      if (!validId(productId) || currency !== 'USD') invalidResponse();
      return { productId, currency };
    }) };
  }
  if (command === 'quote') {
    if (!UUID.test(values['request-id'] ?? '') || !/^(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/.test(valueUsd) || Number(valueUsd) <= 0) invalid(GIFT_HELP);
    const { quoteId, productId, valueUsd: face, invoiceAmount, fee, total, expiresAt } = await api(
      '/quotes', 'POST', { productId: target, valueUsd }, { 'Idempotency-Key': values['request-id'] },
    );
    if (!validId(quoteId) || productId !== target || Number(face) !== Number(valueUsd) ||
        ![invoiceAmount, fee, total].every(v => /^(?:0|[1-9]\d*)(?:\.\d{1,6})?$/.test(String(v))) ||
        !(Date.parse(expiresAt) > Date.now())) invalidResponse();
    return { quoteId, productId, valueUsd: face, invoiceAmount, fee, total, expiresAt };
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
  const { orderId, status, viewUrl, funding } = await api(orderPath);
  if (orderId !== target || !validId(status)) invalidResponse();
  if (viewUrl) link(viewUrl, orderPath + '/view/');
  if (command === 'status') return { orderId, status, ...fundingView(funding, status), ...(viewUrl ? { viewUrl } : {}) };
  if (!viewUrl) throw new SkillError('GIFT_NOT_CLAIMABLE', 'Check order status for delivery.');

  // Obtain an exclusive file descriptor before consuming the one-time claim.
  // Never print the merchant code, PIN, link or response body.
  const output = await open(values.output, 'wx', 0o600);
  try {
    const response = await requestOk(viewUrl.slice((ORIGIN + PREFIX).length), 'POST', {});
    const bytes = new Uint8Array(await response.arrayBuffer());
    let data;
    try { data = JSON.parse(new TextDecoder().decode(bytes)); } catch { /* Preserve an unrecognized claim below. */ }
    if (!data?.redemption || typeof data.redemption !== 'object' || Array.isArray(data.redemption)) {
      await output.writeFile(bytes);
      await output.sync();
      invalidResponse();
    }
    await output.writeFile(JSON.stringify(data.redemption) + '\n');
    await output.sync();
  } catch {
    throw new SkillError('GIFT_REVEAL_UNCONFIRMED',
      'The one-time claim may have been consumed. Check the private file and order status. ' +
      'If the file is empty or incomplete, contact Rozo support with order ID ' + orderId + '. Keep the file private.');
  } finally {
    await output.close();
  }
  return { orderId, saved: true };
}
