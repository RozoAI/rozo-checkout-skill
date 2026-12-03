#!/usr/bin/env node
/**
 * quote.js — steps 1-2 of the flow. READ-ONLY: creates nothing, moves nothing.
 *
 *   node scripts/dist/quote.js --url "https://payments.coinbase.com/payment-links/pl_..."
 *   node scripts/dist/quote.js --url "<url>" --chain 900 --token USDT
 *
 * Prints one JSON object. Exit 0 on a payable quote, 1 on refusal, 2 on usage.
 *
 * The returned `quoteReceipt` is short-lived (about 60 seconds). Do not stash
 * it for later — create-order.js takes its own fresh quote.
 */

import { parseArgs, emit, fail, usage, EXIT_ERROR, SkillError } from './lib/output.mjs';
import { extractLinkId } from './lib/ids.mjs';
import { quoteInvoice, snapshotFromQuote } from './lib/api.mjs';
import {
  SUPPORTED_SOURCES,
  NATIVE_COINS,
  isSupportedSource,
  isNativeSource,
  nativeOfferFor,
  chainName,
} from './lib/amounts.mjs';
import { parseDeadline } from './lib/expiry.mjs';
import { ZEC_BETA_PARAM, ZEC_SHIELDED_MAX_USD, isZecSource, zecShieldedOfferFor } from './lib/zec.mjs';
import { checkQuotePricing } from './lib/guards.mjs';

function derivePayable(snapshot, now) {
  const cb = snapshot.coinbase;
  if (!cb) {
    return { payable: false, code: 'LINK_NO_LONGER_PAYABLE', reason: 'No Coinbase state in the quote.' };
  }
  if (snapshot.protocolVersion === 'v3' && cb.status && cb.status !== 'PAYMENT_SESSION_STATUS_CREATED') {
    return {
      payable: false,
      code: 'LINK_NO_LONGER_PAYABLE',
      reason: `Payment Session status is ${cb.status}; only PAYMENT_SESSION_STATUS_CREATED is payable.`,
    };
  }
  if (cb.usageCount !== null && cb.usageCount !== undefined) {
    const max = cb.maxUsage ?? 1;
    if (Number(cb.usageCount) >= Number(max)) {
      return {
        payable: false,
        code: 'LINK_NO_LONGER_PAYABLE',
        reason: `This payment link has already been used (${cb.usageCount}/${max}).`,
      };
    }
  }
  const exp = parseDeadline(cb.preApprovalExpiry);
  if (exp === null) {
    return {
      payable: false,
      code: 'EXPIRY_UNPARSABLE',
      reason: 'The Coinbase expiry is missing or unparsable; refusing to treat it as payable.',
    };
  }
  if (exp <= now) {
    return {
      payable: false,
      code: 'LINK_NO_LONGER_PAYABLE',
      reason: `This payment link expired at ${new Date(exp).toISOString()}. Ask for a fresh one.`,
    };
  }
  return { payable: true, code: null, reason: null, expiryMs: exp };
}

async function main(argv) {
  const args = parseArgs(argv);
  const url = args.url || args._[0];
  if (!url || url === true) {
    usage('Required: --url "<coinbase payment link or paymentSession url/id>"');
  }

  const { linkId, kind } = extractLinkId(String(url));

  // Optional source choice: validated locally so the caller gets a clean list
  // instead of a server error. Lightning is included here on purpose — it is
  // supported but lives outside the server's SUPPORTED_SOURCE payload.
  let chosenSource = null;
  if (args.chain || args.token) {
    const chainId = String(args.chain ?? '').trim();
    const tokenSymbol = String(args.token ?? '').trim().toUpperCase();
    if (!chainId || !tokenSymbol) {
      usage('--chain and --token must be given together, e.g. --chain 900 --token USDT');
    }
    if (!isSupportedSource(chainId, tokenSymbol)) {
      throw new SkillError(
        'UNSUPPORTED_SOURCE',
        `${tokenSymbol} on ${chainName(chainId)} is not a supported source.`,
        { supported: SUPPORTED_SOURCES },
      );
    }
    chosenSource = { chainId, tokenSymbol };
  }

  const now = Date.now();
  // The beta opt-in is read-only here: it only makes the router SAY whether
  // shielded ZEC is on offer. create-order sends it again, only for ZEC.
  const quote = await quoteInvoice({ url: String(url), beta: ZEC_BETA_PARAM,
    utmSource: typeof args['utm-source'] === 'string' ? args['utm-source'] : undefined });
  const snapshot = snapshotFromQuote(quote);
  const payability = derivePayable(snapshot, now);

  // Native coins on offer for THIS invoice: listed by the router's
  // supportedSources and inside the native USD bounds. Never assumed.
  const nativeOffered = Object.values(NATIVE_COINS)
    .map((c) => ({
      chainId: c.chainId,
      tokenSymbol: c.symbol,
      chain: chainName(c.chainId),
      offer: nativeOfferFor({
        chainId: c.chainId,
        tokenSymbol: c.symbol,
        supportedSources: quote?.supportedSources,
        nativeMinUsd: quote?.nativeMinUsd,
        callerPaysUsd: snapshot.callerPays ?? snapshot.original,
      }),
    }))
    .filter((c) => c.offer.ok)
    .map((c) => ({ chainId: c.chainId, tokenSymbol: c.tokenSymbol, chain: c.chain, minUsd: c.offer.minUsd }));
  // Shielded ZEC on offer for THIS invoice (Beta): the router must list ZEC,
  // flag shielded as available, and the invoice must sit inside the beta bounds.
  const zecOffer = zecShieldedOfferFor({
    supportedSources: quote?.supportedSources,
    sourceMeta: quote?.sourceMeta,
    callerPaysUsd: snapshot.callerPays ?? snapshot.original,
  });
  const zecShielded = {
    offered: zecOffer.ok,
    code: zecOffer.code,
    reason: zecOffer.reason,
    requiredConfirmations: zecOffer.requiredConfirmations,
    maxUsd: ZEC_SHIELDED_MAX_USD,
    note: 'ZEC (Beta) is paid from a shielded wallet, exact amount in one transaction; the CLI shows the address, amount and payment URI and never sends. Underpayments are not refunded automatically.',
  };
  const zecRequested = chosenSource && isZecSource(chosenSource.chainId, chosenSource.tokenSymbol) ? zecOffer : null;
  const nativeRequested = chosenSource && isNativeSource(chosenSource.chainId, chosenSource.tokenSymbol)
    ? nativeOfferFor({
        ...chosenSource,
        supportedSources: quote?.supportedSources,
        nativeMinUsd: quote?.nativeMinUsd,
        callerPaysUsd: snapshot.callerPays ?? snapshot.original,
      })
    : null;

  // Amounts the user is about to be shown: the invoice, the fee and the total
  // must add up, and the fee must be explicit and within the cap.
  const pricing = checkQuotePricing(snapshot);

  const payload = {
    success: payability.payable,
    step: 'quote',
    linkId: snapshot.linkId ?? linkId,
    linkKind: kind,
    protocolVersion: snapshot.protocolVersion,
    merchant: snapshot.merchant,
    invoice: {
      amount: snapshot.original,
      fiat: snapshot.fiat,
    },
    // No discount on this line. callerPays is the total to pay: the invoice
    // amount plus the Rozo service fee the router states (serviceFee, feeBps).
    callerPays: pricing.ok ? pricing.pricing.callerPays : snapshot.callerPays,
    serviceFee: pricing.ok ? pricing.pricing.serviceFee : (snapshot.serviceFee ?? null),
    feeBps: pricing.ok ? pricing.pricing.feeBps : (snapshot.feeBps ?? null),
    discountPolicy: 'none: callerPays is the invoice amount plus the stated service fee',
    coinbase: snapshot.coinbase,
    coinbaseExpiryIso: payability.expiryMs ? new Date(payability.expiryMs).toISOString() : null,
    chosenSource,
    supportedSources: SUPPORTED_SOURCES,
    // The router's own per-invoice list ({ chainId: [symbols] }), verbatim,
    // and the native coins it makes payable for this invoice.
    routerSupportedSources:
      quote?.supportedSources && typeof quote.supportedSources === 'object' ? quote.supportedSources : null,
    nativeOffered,
    zecShielded,
    nativeNote:
      'Native coins are exact-out: the coin amount is fixed at order creation and its price is ' +
      'locked only until quoteExpiresAt. ETH, BNB and SOL: OpenRouter invoices of up to 10,000 ' +
      'credits (about $10,500); POL: up to $3,500; native ETH on Ethereum needs $1.',
    quoteReceipt: quote?.quoteReceipt ?? null,
    quoteReceiptTtlSeconds: 60,
    quoteReceiptNote:
      'Short-lived (~60s). create-order.js takes its own fresh quote; do not carry this over.',
    snapshot,
    nextStep: payability.payable
      ? 'create-order.js --url <url> --chain <chainId> --token <SYMBOL>'
      : null,
  };

  if (!payability.payable) {
    payload.error = { code: payability.code, message: payability.reason };
    emit(payload, EXIT_ERROR);
  }
  if (nativeRequested && !nativeRequested.ok) {
    payload.success = false;
    payload.nextStep = null;
    payload.error = { code: nativeRequested.code, message: nativeRequested.reason };
    emit(payload, EXIT_ERROR);
  }
  if (zecRequested && !zecRequested.ok) {
    payload.success = false;
    payload.nextStep = null;
    payload.error = { code: zecRequested.code, message: zecRequested.reason };
    emit(payload, EXIT_ERROR);
  }
  if (zecRequested) payload.nextStep = 'create-order.js --url <url> --chain 9133 --token ZEC --shielded';

  if (!pricing.ok) {
    payload.success = false;
    payload.nextStep = null;
    payload.error = { code: pricing.code, message: pricing.reason };
    emit(payload, EXIT_ERROR);
  }

  emit(payload);
}

/**
 * Entry point for both the standalone script and the CLI. The standalone
 * bundle (scripts/bin) calls this and lets emit() exit; the CLI calls it
 * inside capture() and gets the payload back. Same flow, same checks.
 */
export async function run(argv = process.argv.slice(2)) {
  return main(argv);
}
