#!/usr/bin/env node
/**
 * rozo-checkout — the npx-runnable front end.
 *
 * This file is ORCHESTRATION ONLY. Every check that protects money lives in
 * the same flows the standalone scripts use (quote / create-order / status /
 * send-evm / send-sol), which are imported here and run through capture() so
 * their results come back as values instead of exiting the process.
 *
 * Consequences worth stating plainly:
 *   - the CLI cannot skip a gate, because it does not implement any
 *   - --send still goes through preflight, the confirmation record, the
 *     blacklist, the expiry margins, the spend caps and claimSend, unchanged
 *   - the deposit address is still withheld until the confirm phase
 */

// Must precede the Solana imports: it filters their optional-native warning.
import './lib/quiet-deps.mjs';

import readline from 'node:readline';
import { createRequire } from 'node:module';

import { capture, formatFailure, redactDeep, publicHash, EXIT_OK, EXIT_ERROR, EXIT_USAGE } from './lib/output.mjs';
import {
  parseCliArgs,
  CliError,
  HELP,
  PICKER_OPTIONS,
  pickerOptionsFor,
  resolvePickerChoice,
} from './lib/cli-args.mjs';
import { chainFamily, chainName, isSatsUnit, isNativeSource, decimalsFor, toAtomic } from './lib/amounts.mjs';
import { fetchNativeBalances, fetchNativeBalance, assessNative, formatNativeHeld } from './lib/native.mjs';
import { formatAtomic } from './lib/gas.mjs';
import {
  detectAddressFamily,
  fetchWalletOptions,
  markPickerOptions,
  isProvablyShort,
} from './lib/wallet-check.mjs';
import { readPrefs, savePrefs } from './lib/prefs.mjs';
import { assertNotBlacklisted, loadBlacklist } from './lib/blacklist.mjs';
import { extractLinkId, isRozoPaymentId } from './lib/ids.mjs';
import { formatDeadline, minutesRemaining, settlementWatchSeconds } from './lib/expiry.mjs';
import { planSignability } from './lib/key-source.mjs';
import { applyDotenv } from './lib/dotenv.mjs';
import { SUPPORT_TEXT, BULK_HINT_TEXT, maskEmail } from './lib/support.mjs';

import { run as runQuote } from './quote.mjs';
import { run as runCreateOrder } from './create-order.mjs';
import { run as runCreateBitrefill } from './create-bitrefill-order.mjs';
import { run as runStatus } from './status.mjs';
import { run as runReceipt } from './receipt.mjs';
import { run as runResume } from './resume.mjs';
import { run as runSendEvm } from './send-evm.mjs';
import { run as runSendSol } from './send-sol.mjs';
import { parseX402Args, isX402Argv, X402_HELP } from './lib/x402-args.mjs';
import { runTopup, runPay, runBalance, parseHeaderFlags } from './x402.mjs';
import {
  AC_HELP,
  NOT_AVAILABLE,
  gateOn as agentCheckoutOn,
  isAgentCheckoutArgv,
  parseAgentCheckoutArgs,
} from './lib/agent-checkout.mjs';
import { buildReport, classifyAttempt, isUuid, reportingEnabled, sendReport } from './lib/client-report.mjs';
import { loadDirectory, merchantsPayload, NO_EXTRA_ACCOUNT, PAY_HERE_HOW_TO, SERVICES_JSON_URL } from './lib/merchants.mjs';
import { runBind, runBindingStatus, runRequest, runRequestStatus, readAllStdin } from './agent-checkout.mjs';
import { isGiftArgv, runGiftCommand } from './gift.mjs';

class SkillErrorLike extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const VERSION = (() => {
  try {
    return createRequire(import.meta.url)('../../package.json').version;
  } catch {
    return '0.0.0';
  }
})();

// ---------------------------------------------------------------------------
// Presentation
// ---------------------------------------------------------------------------

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code, s) => (useColor ? `[${code}m${s}[0m` : s);
const bold = (s) => c('1', s);
const dim = (s) => c('2', s);
const green = (s) => c('32', s);
const yellow = (s) => c('33', s);
const red = (s) => c('31', s);

const out = (s = '') => process.stdout.write(`${s}\n`);


function printJson(payload) {
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
}

function printError(payload) {
  const e = payload?.error || {};
  out(`${red('✗')} ${bold(e.code || 'ERROR')}`);
  if (payload?.refusedBy === 'service') out(`  ${dim(`The service answered (HTTP ${e.httpStatus ?? '4xx'}):`)}`);
  if (e.message) out(`  ${e.message}`);
  if (e.hint) out(`  ${dim(`hint: ${e.hint}`)}`);
  if (payload?.guidance) out(`  ${yellow(payload.guidance)}`);
}

/** How to reach ROZO. Shown at order creation and whenever an order is not clean. */
function printSupport() {
  out(`  ${dim(SUPPORT_TEXT)}`);
}

/** One-line pointer to the bulk/agent docs, shown only under a settled receipt. */
function printBulkHint() {
  out(`  ${dim(BULK_HINT_TEXT)}`);
}

/** Money-detected results must never be shown as an ordinary failure. */
function printMoneyWarning(payload) {
  if (!payload?.moneyDetected) return;
  out();
  out(red(bold('  A payment for this order has already been detected.')));
  out(red('  Do NOT pay again and do NOT create a new order for this link.'));
  out(`  linkId:        ${payload.linkId ?? '(unknown)'}`);
  out(`  rozoPaymentId: ${payload.rozoPaymentId ?? '(unknown)'}`);
  out(red('  Keep those identifiers and have a human reconcile the payment.'));
}

// ---------------------------------------------------------------------------
// Flow helpers
// ---------------------------------------------------------------------------

/**
 * What the current pay attempt left behind, for the client result report.
 * Every audited flow runs through step(), so its last failure code and the
 * order id are captured here; cmdPay adds the few facts only it knows
 * (cancelled, confirmed on chain, settled). Never addresses or amounts.
 */
let attemptTrace = {};

function noteFailure(payload) {
  const code = payload?.error?.code;
  if (code) attemptTrace.code = code;
}

/** Run one of the audited flows and hand back its payload plus exit code. */
async function step(fn, argv) {
  const result = await capture(() => fn(argv));
  const p = result.payload;
  if (isUuid(p?.rozoPaymentId) && !attemptTrace.rozoPaymentId) attemptTrace.rozoPaymentId = p.rozoPaymentId;
  if (!p?.success) noteFailure(p);
  return result;
}

/**
 * The single exit point of a pay attempt: run it, then send at most one
 * report. The report never changes the exit code, the output or a thrown
 * error, and is skipped entirely unless reporting is switched on.
 */
async function withReport(flow, fn, { dryRun = false } = {}) {
  // A dry run is never a pay attempt, however early it fails.
  attemptTrace = { flow, ...(dryRun ? { skip: true } : {}) };
  let exitCode;
  let thrown = null;
  try {
    exitCode = await fn();
  } catch (err) {
    thrown = err;
    if (err instanceof CliError) attemptTrace.skip = true;
    else if (err?.code) attemptTrace.code = err.code;
    exitCode = EXIT_ERROR;
  }
  if (reportingEnabled()) {
    try {
      const c = classifyAttempt(attemptTrace, exitCode);
      const report = c && buildReport({ ...c, flow, rozoPaymentId: attemptTrace.rozoPaymentId, version: VERSION });
      if (report) await sendReport(report);
    } catch {
      // Reporting must never affect the payment command.
    }
  }
  if (thrown) throw thrown;
  return exitCode;
}

function targetToArgs(target) {
  // `status` accepts either identifier; the flow decides what to do with it.
  if (isRozoPaymentId(target)) return ['--rozo-payment-id', target];
  const { linkId } = extractLinkId(target);
  return ['--link-id', linkId];
}

async function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await new Promise((resolve) => rl.question(question, resolve));
  } finally {
    rl.close();
  }
}

/**
 * Validate an address the user offered for the optional balance check, and
 * refuse a compromised one. Returns null when the address is unusable, since
 * the whole feature is optional.
 */
function vetPayerAddress(address) {
  const family = detectAddressFamily(address);
  if (!family) {
    out(`  ${yellow('That does not look like an EVM, Solana or Stellar address. Skipping the check.')}`);
    return null;
  }
  try {
    assertNotBlacklisted([{ address, family, role: 'wallet address' }], loadBlacklist());
  } catch (err) {
    out(`  ${red('✗')} ${err.message}`);
    return null;
  }
  return family;
}

/**
 * Ask for a wallet address to check balances against. Entirely optional: a
 * blank answer, an unusable address or a failed lookup all fall through to the
 * plain list.
 */
async function askPayerAddress(saved) {
  const savedMask = saved?.lastPayerAddress ? maskAddress(saved.lastPayerAddress) : null;
  const prompt = savedMask
    ? `  Wallet address [${savedMask}, Enter to reuse, 'n' for none]: `
    : "  Wallet address you'll pay from (optional — checks balances; Enter to skip): ";

  const answer = String(await ask(prompt)).trim();
  if (/^n(o)?$/i.test(answer)) return null;
  const address = answer || saved?.lastPayerAddress || null;
  if (!address) return null;

  // A remembered address is re-vetted exactly like a freshly typed one.
  const family = vetPayerAddress(address);
  return family ? { address, family } : null;
}

/**
 * Interactive coin picker, shown only when the caller is on a terminal and
 * gave no coin. Grouped by coin so the list reads as three short blocks
 * rather than eleven flat lines. When a wallet address is supplied, rows are
 * annotated with what that wallet appears to hold and affordable ones sort
 * first — a hint only; the payment still comes from whichever wallet the user
 * actually opens.
 */
async function pickSource({ invoiceUsd, saved, fresh, isOffered }) {
  const payer = await askPayerAddress(fresh ? null : saved);
  // Native coins appear only when this invoice's quote offers them.
  const options = pickerOptionsFor(isOffered);

  let marked = options.map((o) => ({ ...o, mark: 'unchecked', balanceUsd: null }));
  let checked = null;
  if (payer) {
    out(dim('  Checking balances…'));
    const [result, native] = await Promise.all([
      fetchWalletOptions({ address: payer.address, usdRequired: invoiceUsd }),
      payer.family === 'evm' || payer.family === 'solana'
        ? fetchNativeBalances({ address: payer.address, family: payer.family, isOffered })
        : Promise.resolve([]),
    ]);
    if (result.ok || native.some((n) => n.ok)) {
      marked = markPickerOptions(options, { ...result, family: payer.family, native });
      checked = result;
    }
    if (!result.ok) {
      out(`  ${yellow(`Could not check stablecoin balances (${result.reason}).`)}`);
    }
  }

  out();
  out(`  ${bold('Which coin do you want to pay with?')}`);
  // A remembered coin is only the default when it is on this invoice's list.
  const remembered = fresh ? null : saved?.lastPreset ?? null;
  const savedPreset = options.some((o) => o.preset === remembered) ? remembered : null;
  let group = null;
  for (const o of marked) {
    const heading = o.group ?? o.token;
    if (heading !== group) {
      group = heading;
      out();
      out(`  ${dim(heading)}`);
      if (heading === 'Native coins') {
        out(`  ${dim('exact amount and price set when the order is created; price locked about 1 hour')}`);
      }
    }
    const badge =
      o.mark === 'affordable'
        ? green(`✓ $${Number(o.balanceUsd ?? 0).toFixed(2)} available`)
        : o.mark === 'held'
          ? green(`✓ ${o.held} held`) + dim(' (plus gas needed)')
          : o.mark === 'insufficient'
            ? dim(o.note ? `✗ ${o.note}` : '✗ insufficient')
            : dim('— not checked');
    const star = savedPreset === o.preset ? bold(' (last used)') : '';
    out(`    ${String(o.number).padStart(2)}. ${(o.label ?? o.chain).padEnd(18)} ${badge}${star}`);
  }
  out();

  const defaultChoice = savedPreset ? ` [Enter for ${savedPreset}]` : '';
  for (let attempt = 0; attempt < 3; attempt++) {
    const answer = String(await ask(`  Number 1-${options.length}${defaultChoice}: `)).trim();
    const raw = answer || savedPreset;
    if (!raw) {
      out(`  ${yellow('Type the number of a coin.')}`);
      continue;
    }
    try {
      const choice = resolvePickerChoice(raw, options);
      if (isNativeSource(choice.chainId, choice.tokenSymbol) && typeof isOffered === 'function' &&
          !isOffered(choice.chainId, choice.tokenSymbol)) {
        out(`  ${yellow(`${choice.tokenSymbol} on ${chainName(choice.chainId)} is not offered for this invoice. Choose another coin.`)}`);
        continue;
      }
      if (checked && isProvablyShort(choice, checked)) {
        out(`  ${yellow('That wallet appears not to hold enough for this invoice.')}`);
        out(`  ${dim('You can still choose it — you may be paying from a different wallet.')}`);
      }
      // Echo the shortcut so the next run can skip this step.
      out(`  ${dim(`→ same as: --with ${choice.preset}`)}`);
      out();
      return {
        chainId: choice.chainId,
        tokenSymbol: choice.tokenSymbol,
        preset: choice.preset,
        payer,
      };
    } catch (err) {
      out(`  ${yellow(err.message)}`);
    }
  }
  throw new CliError('BAD_CHOICE', 'No valid choice after three attempts.');
}

async function askYesNo(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await new Promise((resolve) => rl.question(question, resolve));
    return /^(y|yes)$/i.test(String(answer).trim());
  } finally {
    rl.close();
  }
}

/**
 * Service fee and total, as the router stated them and the CLI verified them
 * (checkPricing): invoice + serviceFee == callerPays, fee within the cap.
 */
function printFeeLines(payload, currency) {
  const fee = payload.serviceFee;
  if (fee !== undefined && fee !== null && Number(fee) > 0) {
    const pct = Number.isInteger(payload.feeBps) ? ` ${dim(`(${payload.feeBps / 100}% Rozo service fee)`)}` : '';
    out(`  Fee       ${fee} ${currency}${pct}`);
  }
  out(`  You pay   ${bold(`${payload.callerPays} ${currency}`)} ${dim('(invoice + fee; no discount on this route)')}`);
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async function cmdQuote(opts) {
  // Reading a payment link is a network round trip that has been measured at
  // 25s+. Without a line here the first output is the merchant block, and the
  // wait is indistinguishable from a hung process.
  if (!opts.json) out(dim('  Reading the payment link…'));
  const { payload, exitCode } = await step(runQuote, ['--url', opts.target, ...(opts.utmSource ? ['--utm-source', opts.utmSource] : [])]);
  if (opts.json) {
    printJson(payload);
    return exitCode;
  }
  if (!payload.success) {
    printError(payload);
    return exitCode;
  }
  out();
  out(`  ${bold(payload.merchant ?? 'Unknown merchant')}`);
  out(`  Invoice   ${bold(`${payload.invoice?.amount} ${payload.invoice?.fiat?.currency ?? 'USD'}`)}`);
  printFeeLines(payload, payload.invoice?.fiat?.currency ?? 'USD');
  out(`  Expires   ${payload.coinbaseExpiryIso ?? 'unknown'}`);
  const natives = (payload.nativeOffered ?? []).map((n) => presetFor(n.chainId, n.tokenSymbol)).filter(Boolean);
  if (natives.length) {
    out(`  Native    ${natives.join(', ')} ${dim('(exact-out; price locked about 1 hour)')}`);
  }
  out();
  out(dim('  Next: rozo-checkout pay <link> --with usdt-solana'));
  out();
  return exitCode;
}

async function cmdStatus(opts) {
  const argv = [...targetToArgs(opts.target)];
  // Without --timeout, status picks the window (600s, or a Lightning invoice's
  // remaining validity) once it knows what kind of order this is.
  if (opts.timeout !== undefined) argv.push('--timeout', String(opts.timeout));
  if (opts.provider) argv.push('--provider', opts.provider);
  if (opts.watch) argv.push('--watch');
  if (!opts.json) out(dim('  Checking payment status… (no money moves)'));
  const { payload, exitCode } = await step(runStatus, argv);
  if (opts.json) {
    printJson(payload);
    return exitCode;
  }
  if (payload.error) {
    printError(payload);
    printSupport();
    return exitCode;
  }
  out();
  out(`  State   ${stateLabel(payload.state)}`);
  if (payload.detail) out(`  ${dim(payload.detail)}`);
  if (payload.expiry?.expiresIn && !payload.terminal) {
    out(`  Expires in ${payload.expiry.expiresIn}`);
  }
  if (payload.expiry?.priceLockExpiresIn && !payload.terminal && payload.state === 'awaiting_deposit') {
    out(`  Price locked for ${payload.expiry.priceLockExpiresIn} ${dim('(native coin: do not send after this)')}`);
  }
  if (payload.payin?.txHash) out(`  Pay-in  ${payload.payin.txHash}`);
  if (payload.guidance) out(`  ${payload.escalate ? red(payload.guidance) : dim(payload.guidance)}`);
  printMoneyWarning(payload);
  if (payload.support) printSupport();
  out();
  return exitCode;
}

const LAYER_LABEL = {
  confirmed: green('confirmed'),
  detected: yellow('detected'),
  pending: yellow('pending'),
  none: dim('none'),
  unknown: yellow('unknown'),
};

async function cmdReceipt(opts) {
  const argv = targetToArgs(opts.target);
  if (opts.provider) argv.push('--provider', opts.provider);
  if (!opts.json) out(dim('  Reading the order… (no money moves)'));
  const { payload, exitCode } = await step(runReceipt, argv);
  if (opts.json) {
    printJson(payload);
    return exitCode;
  }
  if (payload.error) {
    printError(payload);
    printSupport();
    return exitCode;
  }
  const r = payload.receipt;
  out();
  out(`  Outcome    ${outcomeLabel(r.paymentOutcome)}  ${dim(`(${r.state})`)}`);
  out(`  Your payment       ${LAYER_LABEL[r.sourcePayment.status] ?? r.sourcePayment.status}` +
    (r.sourcePayment.txHash ? `  ${r.sourcePayment.txHash}` : ''));
  if (r.sourcePayment.localSend && r.sourcePayment.status !== 'confirmed') {
    out(dim(`                     this machine sent it (${r.sourcePayment.localSend.status})` +
      (r.sourcePayment.localSend.txHash ? `: ${r.sourcePayment.localSend.txHash}` : '')));
  }
  out(`  Merchant invoice   ${LAYER_LABEL[r.merchantSettlement.status] ?? r.merchantSettlement.status}` +
    (r.merchantSettlement.coinbaseStatus ? `  ${dim(r.merchantSettlement.coinbaseStatus)}` : ''));
  out(`  Service delivered  ${LAYER_LABEL.unknown}`);
  if (r.merchantSettlement.status === 'confirmed') out(`  ${dim(r.serviceDelivery.note)}`);
  out();
  out(`  Next: ${r.nextAction.type === 'contact_support' ? red(r.nextAction.message) : r.nextAction.message}`);
  if (payload.support) printSupport();
  if (r.paymentOutcome === 'settled') printBulkHint();
  out();
  return exitCode;
}

/**
 * Pick an unpaid order back up. Read-only: the flow decides whether the order
 * is still payable; this only renders it and, like pay, asks before the full
 * deposit address is released.
 */
async function cmdResume(opts) {
  if (!opts.json) out(dim('  Reading the order… (no money moves)'));
  const first = await step(runResume, [opts.target]);
  let payload = first.payload;
  let exitCode = first.exitCode;

  if (payload.resumable && !opts.json) {
    out();
    out(`  Order     ${payload.rozoPaymentId}  ${dim('(unpaid)')}`);
    out(`  You send  ${bold(payload.display?.amount)} on ${bold(payload.display?.chain)}`);
    out(`  To        ${payload.display?.payToMasked} ${dim('(full address shown after you confirm)')}`);
    if (payload.display?.hasMemo) {
      out(`  Memo      ${payload.display.receiverMemoMasked} ${dim(`(${payload.display.memoType})`)}`);
    }
    if (payload.display?.native) {
      if (payload.expiry?.expiresIn) out(`  Price     locked for ${bold(payload.expiry.expiresIn)} more ${dim('(do not send after that)')}`);
    } else if (payload.expiry?.expiresIn) {
      out(`  Expires   in ${bold(payload.expiry.expiresIn)}`);
    }
    if (payload.paymentLink) out(`  Pay page  ${payload.paymentLink}`);
    out();
  }

  if (payload.resumable) {
    let go = opts.yes;
    if (!go && !opts.json && process.stdin.isTTY) {
      go = await askYesNo(`  ${bold('Show the deposit details to pay this now?')} [y/N] `);
    }
    if (go) {
      const second = await step(runResume, [opts.target, '--confirm', '--confirm-plan', payload.planId]);
      payload = second.payload;
      exitCode = second.exitCode;
    }
  }

  if (opts.json) {
    printJson(payload);
    return exitCode;
  }
  if (payload.error) {
    printError(payload);
    printMoneyWarning(payload);
    printSupport();
    out();
    return exitCode;
  }
  if (!payload.resumable) {
    out();
    out(`  State   ${stateLabel(payload.state)}`);
    out(`  ${payload.message}`);
    out();
    return exitCode;
  }
  if (payload.deposit) {
    printDeposit(payload.deposit, opts);
    out(dim(`  Then: rozo-checkout status ${payload.rozoPaymentId} --watch`));
    out();
  } else {
    out(dim('  Deposit details withheld. Open the pay page above, or re-run with --yes.'));
    out();
  }
  return exitCode;
}

function outcomeLabel(outcome) {
  if (outcome === 'settled') return green(bold(outcome));
  if (outcome === 'needs_attention' || outcome === 'unknown') return red(bold(outcome));
  if (outcome === 'expired_unfunded') return yellow(bold(outcome));
  return bold(outcome);
}

function presetFor(chainId, tokenSymbol) {
  const hit = PICKER_OPTIONS.find(
    (o) => o.chainId === String(chainId) && o.tokenSymbol === String(tokenSymbol).toUpperCase(),
  );
  return hit ? hit.preset : null;
}

function stateLabel(state) {
  if (state === 'settled') return green(bold(state));
  if (['underpaid', 'stuck_after_payment', 'unknown'].includes(state)) return red(bold(state));
  if (['expired_unfunded', 'invoice_expired', 'deadline_unknown'].includes(state)) return yellow(bold(state));
  return bold(state);
}

async function cmdPay(opts) {
  let sendResult = null;

  const saved = opts.fresh ? null : readPrefs();
  let chosenPreset = null;
  let payer = null;

  // The invoice amount drives the balance check, so quote before picking.
  let invoiceUsd = null;
  // Native coins this invoice's quote offers (none known until quoted).
  let isOffered = null;
  if (opts.bitrefill) {
    // No quote step: the invoice fixes the USDC amount Bitrefill must receive.
    invoiceUsd = Number(opts.bitrefill.amount);
  } else if (!opts.source || opts.payer) {
    if (!opts.json) out(dim('  Reading the payment link…'));
    const q = await step(runQuote, ['--url', opts.target, ...(opts.utmSource ? ['--utm-source', opts.utmSource] : [])]);
    if (!q.payload.success) {
      if (opts.json) printJson(q.payload);
      else printError(q.payload);
      return q.exitCode;
    }
    invoiceUsd = Number(q.payload.invoice?.amount);
    const offered = new Set((q.payload.nativeOffered ?? []).map((n) => `${n.chainId}:${n.tokenSymbol}`));
    // Shielded ZEC (Beta) is offered per invoice, like a native coin.
    if (q.payload.zecShielded?.offered === true) offered.add('9133:ZEC');
    isOffered = (chainId, tokenSymbol) => offered.has(`${chainId}:${String(tokenSymbol).toUpperCase()}`);
  }

  // No coin given. On a terminal we ask; for a script or an agent this stays a
  // hard error — silently defaulting to some chain would be a way to lose money
  // on a network the caller never chose.
  if (!opts.source) {
    if (!process.stdin.isTTY || opts.json) {
      throw new CliError(
        'MISSING_PRESET',
        'No coin specified. Pass --with (e.g. --with usdt-solana), or run this on a ' +
          'terminal to choose from a list. There is no default.',
      );
    }
    const picked = await pickSource({ invoiceUsd, saved, fresh: opts.fresh, isOffered });
    // The ZEC row is the shielded one; this CLI makes no transparent ZEC orders.
    const pickedZec = String(picked.chainId) === '9133';
    opts.source = { chainId: picked.chainId, tokenSymbol: picked.tokenSymbol, ...(pickedZec ? { shielded: true } : {}) };
    if (pickedZec) opts.shielded = true;
    chosenPreset = picked.preset;
    payer = picked.payer;
  } else if (opts.payer) {
    // Non-interactive: an explicit coin plus an explicit wallet is the one
    // case where a provable shortfall should fail early rather than after a
    // deposit address has been printed.
    const family = detectAddressFamily(opts.payer);
    if (!family) {
      throw new CliError('BAD_PAYER_ADDRESS', 'That is not a recognisable EVM, Solana or Stellar address.');
    }
    assertNotBlacklisted([{ address: opts.payer, family, role: 'wallet address' }], loadBlacklist());
    if (isNativeSource(opts.source.chainId, opts.source.tokenSymbol)) {
      // The balance service does not cover native coins, and the coin amount
      // is only known once the order exists. Here only an empty wallet is a
      // provable shortfall; the full comparison runs after the order is priced.
      const n = await fetchNativeBalance({ chainId: opts.source.chainId, address: opts.payer });
      const short = `${opts.payer.slice(0, 6)}…${opts.payer.slice(-4)}`;
      if (n.ok && n.balanceAtomic === 0n) {
        throw new SkillErrorLike(
          'INSUFFICIENT_BALANCE',
          `${short} holds no ${opts.source.tokenSymbol} on ${chainName(opts.source.chainId)}. Choose ` +
            'another coin, or omit --payer to proceed anyway from a different wallet.',
        );
      }
      if (!opts.json) {
        out(`  ${dim(n.ok
          ? `Payer ${short} holds ${formatNativeHeld(n)}; checked against the exact amount once the order is priced.`
          : `Payer ${short}: ${opts.source.tokenSymbol} balance not checked (${n.reason}).`)}`);
      }
      payer = { address: opts.payer, family };
    } else {
      const result = await fetchWalletOptions({ address: opts.payer, usdRequired: invoiceUsd });
      if (isProvablyShort(opts.source, result)) {
        throw new SkillErrorLike(
          'INSUFFICIENT_BALANCE',
          `${opts.payer.slice(0, 6)}…${opts.payer.slice(-4)} does not appear to hold enough ` +
            `${opts.source.tokenSymbol} for a $${invoiceUsd} invoice. Choose another coin, or ` +
            'omit --payer to proceed anyway from a different wallet.',
        );
      }
      if (!result.ok && !opts.json) {
        out(`  ${yellow(`Could not check balances (${result.reason}). Continuing.`)}`);
      } else if (result.ok && !opts.json) {
        // Say so when the wallet CAN pay, not only when it cannot. A check that
        // is silent on success is indistinguishable from a check that never ran,
        // which is the wrong impression to leave right before someone commits
        // money. "Not checked" is also a distinct, useful answer: the balance
        // service only covers some chains, so absence of a row is not a verdict.
        const hit = (result.options ?? []).find(
          (o) =>
            o.chainId === String(opts.source.chainId) &&
            o.tokenSymbol === String(opts.source.tokenSymbol).toUpperCase(),
        );
        const short = `${opts.payer.slice(0, 6)}…${opts.payer.slice(-4)}`;
        if (hit?.balanceUsd != null) {
          out(`  ${dim(`Payer ${short} holds about $${hit.balanceUsd} of ${opts.source.tokenSymbol} — enough for this invoice.`)}`);
        } else {
          out(`  ${dim(`Payer ${short}: balance not reported for this coin, so it was not verified.`)}`);
        }
      }
      payer = { address: opts.payer, family };
    }
  }

  const { chainId, tokenSymbol } = opts.source;
  const createFlow = opts.bitrefill ? runCreateBitrefill : runCreateOrder;
  const utmArgs = [
    ...(opts.utmSource ? ['--utm-source', opts.utmSource] : []),
    ...(opts.email ? ['--email', opts.email] : []),
  ];
  const baseArgs = opts.bitrefill
    ? [
        '--invoice-id', opts.bitrefill.invoiceId,
        '--to', opts.bitrefill.address,
        '--amount', opts.bitrefill.amount,
        ...(opts.bitrefill.expiresAt ? ['--expires-at', opts.bitrefill.expiresAt] : []),
        '--chain', chainId,
        '--token', tokenSymbol,
        ...utmArgs,
      ]
    : ['--url', opts.target, '--chain', chainId, '--token', tokenSymbol, ...(opts.shielded ? ['--shielded'] : []), ...utmArgs];

  // --- 0. Mode B preflight: can this machine actually sign? ----------------
  // Resolving the key source is local and cheap, but it used to happen inside
  // the send script — i.e. after the order existed and after the CLI had
  // already printed "Sending…". A user with no key configured watched a
  // payment tool claim it was sending, then fail, with no way to tell whether
  // money had moved. Answer the question before either of those.
  //
  // This only PLANS the source (which file or env var would be used); it never
  // loads or decrypts key material. That still happens in the send script,
  // once, at signing time.
  // --dry-run is included deliberately: it resolves a key source too (it
  // reports which one it "would sign with"), so without this it fails just as
  // late, only with a quieter label.
  if (opts.send) {
    const family = chainFamily(chainId);
    // Stellar and Lightning have no --send path at all; that case is reported
    // further down as SEND_UNSUPPORTED_CHAIN, which says something clearer
    // than "no key found" would.
    if (family === 'evm' || family === 'solana') {
      // Throws NO_KEY_SOURCE (or a keyfile-specific code) with the exact
      // remedy for this chain. Nothing has been created yet, so there is no
      // order left expiring behind the failure.
      planSignability({
        family,
        keyfile: opts.keyfile,
        envFile: opts.envFile,
        applyEnvFile: applyDotenv,
      });
    }
  }

  // --- 1. create the order; the deposit address is withheld at this point ---
  if (!opts.json) out(dim('  Creating a one-time order… (no money moves)'));
  const created = await step(createFlow, baseArgs);
  if (!created.payload.success) {
    if (opts.json) printJson(created.payload);
    else {
      printError(created.payload);
      printMoneyWarning(created.payload);
      printSupport();
    }
    return created.exitCode;
  }

  const p = created.payload;
  const rozoPaymentId = p.rozoPaymentId;

  // Remember the setup for next time: address, coin and when. Never a key,
  // never a balance, never anything about the invoice.
  savePrefs({
    lastPayerAddress: payer?.address,
    lastAddressFamily: payer?.family,
    lastPreset: chosenPreset || presetFor(chainId, tokenSymbol),
  });

  if (!opts.json) {
    out();
    out(`  ${bold(p.merchant ?? 'Unknown merchant')}`);
    out(`  Invoice   ${bold(`${p.invoice?.amount} ${p.invoice?.currency ?? 'USD'}`)}`);
    if (p.provider !== 'bitrefill') printFeeLines(p, p.invoice?.currency ?? 'USD');
    if (p.provider === 'bitrefill') {
      out(`  Bitrefill ${p.bitrefill?.invoiceId} ${dim(`→ ${p.bitrefill?.amount} USDC on Base to ${p.bitrefill?.addressMasked}`)}`);
    }
    out(`  You send  ${bold(p.display?.amount)} on ${bold(p.display?.chain)}${p.display?.shielded ? dim(' (from a shielded balance, Beta)') : ''}`);
    out(`  To        ${p.display?.payToMasked} ${dim('(full address shown after you confirm)')}`);
    if (p.display?.hasMemo) {
      out(`  Memo      ${p.display.receiverMemoMasked} ${dim(`(${p.display.memoType})`)}`);
    }
    const deadline = formatDeadline(p.expiry?.effectiveDeadlineIso);
    if (p.display?.shielded) {
      out(`  Price     ${bold(`locked ${deadline ?? `for ${p.expiry?.expiresIn ?? '?'}`}`)}`);
      out(`  ${dim('Pay the exact amount in one transaction before then. Underpayments are not refunded automatically.')}`);
      out(`  ${dim(`Merchant is paid after ${p.display.requiredConfirmations ?? 1} confirmation${p.display.requiredConfirmations === 2 ? 's' : ''} (about 75 s each).`)}`);
    } else if (p.display?.native) {
      // Native coins are exact-out: the deadline that matters is the price lock.
      out(`  Price     ${bold(`locked ${deadline ?? `for ${p.expiry?.expiresIn ?? '?'}`}`)}`);
      out(`  ${dim('Send exactly this amount before then. After that, do not send it: start a new order.')}`);
      out(`  ${dim('The coin amount includes an FX spread on top of the service fee.')}`);
    } else {
      out(`  Expires   ${bold(deadline ?? `in ${p.expiry?.expiresIn ?? '?'}`)}`);
      out(`  ${dim('After that this order cannot be used and a new one must be created.')}`);
    }
    // Say plainly which of the two situations this is. The API's `reused` flag
    // answers "did an order already exist", which flips to true on the confirm
    // call for the very order this run just made — accurate, and confusing to
    // read across two adjacent steps. The user only needs to know whether a
    // second order was created. One never is.
    out(
      p.reused
        ? `  ${dim(`Reusing existing unpaid order ${p.rozoPaymentId} — nothing new was created.`)}`
        : `  ${dim(`Order created: ${p.rozoPaymentId}`)}`,
    );
    out(`  ${dim('An order you never fund simply expires and costs nothing.')}`);
    if (opts.email) {
      out(
        p.reused
          ? `  ${dim(`Contact   ${maskEmail(opts.email)} was not attached: this order already existed.`)}`
          : `  ${dim(`Contact   ${maskEmail(opts.email)}, so ROZO can reach you if this payment needs attention.`)}`,
      );
    }
    printSupport();
    out();
    out(dim(`  The amount you send includes bridge and network fees, so it is`));
    out(dim(`  normally larger than the invoice.`));
    for (const w of p.confirmation?.warnings ?? []) out(dim(`  · ${w}`));
    out();
  }

  // --- 1b. native coin: now that the amount is fixed, compare the payer ----
  // A native payment also spends the same coin on gas, so "enough" means the
  // amount plus a gas headroom. Only "holds less than the amount" is provable,
  // and that is fatal only in the non-interactive --payer case (same rule as
  // stablecoins); everything else is a warning.
  if (payer && p.display?.native && p.display?.coinAmount) {
    const n = await fetchNativeBalance({ chainId, address: payer.address });
    if (n.ok) {
      let amountAtomic = null;
      try {
        amountAtomic = toAtomic(p.display.coinAmount, decimalsFor(chainId, tokenSymbol));
      } catch {
        amountAtomic = null;
      }
      if (amountAtomic !== null) {
        const verdict = assessNative({ balanceAtomic: n.balanceAtomic, headroomAtomic: n.headroomAtomic, amountAtomic });
        const short = `${payer.address.slice(0, 6)}…${payer.address.slice(-4)}`;
        const need = `${p.display.coinAmount} ${tokenSymbol} plus about ${formatAtomic(n.headroomAtomic, n.decimals)} ${tokenSymbol} for gas`;
        if (verdict.mark === 'insufficient' && opts.payer && !chosenPreset) {
          const payload = formatFailure({
            code: 'INSUFFICIENT_BALANCE',
            message:
              `${short} holds ${formatNativeHeld(n)}; this order needs ${need}. Nothing was sent. ` +
              'The unfunded order simply expires. Choose another coin, or omit --payer to pay from a different wallet.',
          });
          noteFailure(payload);
          if (opts.json) printJson(payload);
          else printError(payload);
          return EXIT_ERROR;
        }
        if (!opts.json) {
          if (verdict.mark === 'affordable') {
            out(`  ${dim(`Payer ${short} holds ${formatNativeHeld(n)}: enough for ${need}.`)}`);
          } else {
            out(`  ${yellow(`Payer ${short} holds ${formatNativeHeld(n)}, but this order needs ${need}.`)}`);
          }
          out();
        }
      }
    }
  }

  // --- 2. binding confirmation -------------------------------------------
  if (!opts.yes) {
    if (!process.stdin.isTTY) {
      const payload = formatFailure({
        code: 'CONFIRMATION_REQUIRED',
        message:
          'Not running on a terminal, so the payment cannot be confirmed interactively. ' +
          'Re-run with --yes once you have reviewed the amount and destination.',
      });
      noteFailure(payload);
      if (opts.json) printJson(payload);
      else printError(payload);
      return EXIT_ERROR;
    }
    const ok = await askYesNo(`  ${bold('Pay this?')} [y/N] `);
    if (!ok) {
      attemptTrace.abandoned = true;
      out(dim('  Cancelled. The order was not funded and will simply expire.'));
      out();
      return EXIT_OK;
    }
  }

  // --- 3. confirm phase: releases the full deposit block -------------------
  if (!opts.json) out(dim('  Confirming and releasing the deposit details… (no money moves yet)'));
  const confirmed = await step(createFlow, [...baseArgs, '--confirm', '--confirm-plan', p.confirmation.planId]);
  if (!confirmed.payload.success) {
    if (opts.json) printJson(confirmed.payload);
    else {
      printError(confirmed.payload);
      printMoneyWarning(confirmed.payload);
      printSupport();
    }
    return confirmed.exitCode;
  }
  const deposit = confirmed.payload.deposit;
  // The confirm run always sees this order as reused, so its
  // contactEmailProvided is always false. Whether the email was attached was
  // decided by the create run above; report that one.
  confirmed.payload.contactEmailProvided = Boolean(p.contactEmailProvided);

  // Deliberately does NOT echo confirmed.payload.reused. That flag is true here
  // for the order this same run created seconds ago, so surfacing it reads as
  // "wait, which order is this?". The invariant the user cares about is stated
  // instead, and it is always true: confirming never creates a second order.
  if (!opts.json) {
    out(`  ${dim(`Confirming order ${rozoPaymentId} — no second order was created.`)}`);
  }

  // --- 4a. Mode B: hand off to the audited send flow ----------------------
  if (opts.send) {
    const family = chainFamily(deposit.chainId);
    const sender = family === 'evm' ? runSendEvm : family === 'solana' ? runSendSol : null;
    if (!sender) {
      const payload = formatFailure({
        code: 'SEND_UNSUPPORTED_CHAIN',
        message:
          `--send is not available for ${deposit.chain}. Pay the deposit below from your own ` +
          'wallet instead.',
      });
      noteFailure(payload);
      if (opts.json) printJson(payload);
      else {
        printError(payload);
        printDeposit(deposit, opts);
      }
      return EXIT_ERROR;
    }

    const sendArgs = ['--rozo-payment-id', rozoPaymentId];
    if (opts.dryRun) sendArgs.push('--dry-run');
    else sendArgs.push('--send');
    if (opts.rpc) sendArgs.push('--rpc', opts.rpc);
    if (opts.keyfile) sendArgs.push('--keyfile', opts.keyfile);
    if (opts.envFile) sendArgs.push('--env-file', opts.envFile);

    if (!opts.json) out(dim(opts.dryRun ? '  Preparing (dry run)…' : '  Sending…'));
    const sent = await step(sender, sendArgs);
    sendResult = sent.payload;
    if (opts.dryRun) attemptTrace.skip = true;
    else if (sent.payload.success && sent.exitCode === EXIT_OK) attemptTrace.sendConfirmed = true;
    else if (sent.exitCode === 3) attemptTrace.sendUnconfirmed = true;
    if (opts.json) {
      if (!sent.payload.success) {
        printJson({ success: false, step: 'pay', order: confirmed.payload, send: sent.payload });
        return sent.exitCode;
      }
    } else if (!sent.payload.success) {
      printError(sent.payload);
      printMoneyWarning(sent.payload);
      printSupport();
      return sent.exitCode;
    } else if (opts.dryRun) {
      if (sent.payload.keySource) out(`  ${dim(`would sign with ${sent.payload.keySource}`)}`);
      out(`  ${green('✓')} Dry run only — nothing was signed or broadcast.`);
      out();
      return sent.exitCode;
    } else {
      if (sent.payload.sent?.keySource) {
        out(`  ${dim(`signing with ${sent.payload.sent.keySource}`)}`);
      }
      out(`  ${green('✓')} Sent. tx ${sent.payload.txHash}`);
      out();
      savePrefs({ lastPreset: chosenPreset || presetFor(chainId, tokenSymbol) });
    }
    if (sent.exitCode !== EXIT_OK && sent.exitCode !== 3) return sent.exitCode;
  } else if (!opts.json) {
    // --- 4b. Mode A: the user pays from their own wallet ------------------
    printDeposit(deposit, opts);
  }

  if (!opts.watch) {
    if (opts.json) {
      printJson({ success: true, step: 'pay', order: confirmed.payload, send: sendResult });
    }
    return EXIT_OK;
  }

  // --- 5. poll to settlement ---------------------------------------------
  if (!opts.json) out(dim('  Waiting for settlement… (Ctrl-C to stop; the payment continues)'));
  const watched = await step(runStatus, [
    '--rozo-payment-id',
    rozoPaymentId,
    '--watch',
    '--timeout',
    String(settlementWatchSeconds(opts, deposit)),
  ]);
  if (watched.payload?.state === 'settled') attemptTrace.settled = true;
  if (opts.json) {
    printJson({
      success: Boolean(watched.payload?.success),
      step: 'pay',
      order: confirmed.payload,
      send: sendResult,
      status: watched.payload,
    });
    return watched.exitCode;
  }
  out();
  out(`  State   ${stateLabel(watched.payload.state)}`);
  if (watched.payload.detail) out(`  ${dim(watched.payload.detail)}`);
  if (watched.payload.guidance) {
    out(`  ${watched.payload.escalate ? red(watched.payload.guidance) : dim(watched.payload.guidance)}`);
  }
  printMoneyWarning(watched.payload);
  if (watched.payload.state !== 'settled') printSupport();
  else printBulkHint();
  out();
  return watched.exitCode;
}

/** The full address belongs here and only here — it must be copy-pastable. */
function printDeposit(deposit, opts) {
  if (opts.json) return;
  out(`  ${bold('Send exactly:')}`);
  out();
  if (deposit.lnInvoice) {
    out(`    Amount   ${bold(`${deposit.amount} ${isSatsUnit(deposit.amountUnit) ? 'sats' : deposit.tokenSymbol}`)}`);
    out(`    BOLT11   ${deposit.lnInvoice}`);
    const validMin = minutesRemaining(deposit.expiresAt);
    if (validMin !== null) {
      out(`    Valid    ${bold(validMin < 1 ? 'under 1 more minute' : `${validMin} more minutes`)}`);
    }
  } else if (deposit.shielded) {
    // Shielded ZEC: the payment URI IS the QR content. Printed verbatim so a
    // wallet can scan or paste it; address and amount are repeated for a
    // manual send. No memo line: it travels inside the URI.
    out(`    Amount   ${bold(`${deposit.amount} ${deposit.tokenSymbol}`)}  ${dim('(exact, one transaction)')}`);
    out(`    Chain    ${bold(`${deposit.chain}, shielded (Beta)`)}`);
    out(`    Address  ${bold(deposit.receiverAddress)}`);
    out(`    URI      ${deposit.paymentUri}`);
    out(`             ${dim('(scan or paste this in Zashi or another shielded wallet; it carries the memo)')}`);
    if (deposit.expiresIn) out(`    Price    locked for ${bold(deposit.expiresIn)} more`);
    const lock = formatDeadline(deposit.quoteExpiresAt);
    if (lock) out(`             ${dim(`(${lock})`)}`);
    out(`    Settles  after ${bold(`${deposit.requiredConfirmations ?? 1} confirmation${deposit.requiredConfirmations === 2 ? 's' : ''}`)} ${dim('(about 75 s each)')}`);
  } else {
    out(`    Amount   ${bold(`${deposit.amount} ${deposit.tokenSymbol}`)}`);
    out(`    Chain    ${bold(deposit.chain)}`);
    out(`    Address  ${bold(deposit.receiverAddress)}`);
    if (deposit.receiverMemo) {
      // Naming the type matters: a numeric-looking memo sent as MEMO_ID does
      // not match, and the payment is lost.
      out(
        `    Memo     ${bold(deposit.receiverMemo)}  ` +
          `${red(`(required, ${deposit.receiverMemoType})`)}`,
      );
    }
    if (deposit.native) {
      // Exact-out: the price lock is the deadline the payer must beat.
      if (deposit.expiresIn) out(`    Price    locked for ${bold(deposit.expiresIn)} more`);
      const lock = formatDeadline(deposit.quoteExpiresAt);
      if (lock) out(`             ${dim(`(${lock})`)}`);
    } else if (deposit.expiresIn) {
      out(`    Expires  in ${bold(deposit.expiresIn)}`);
    }
  }
  out();
  const unit = isSatsUnit(deposit.amountUnit) ? 'sats' : deposit.tokenSymbol;
  const where = deposit.lnInvoice ? 'over Lightning' : `on ${deposit.chain}`;
  out(
    `  Make sure the wallet you pay from holds at least ` +
      `${bold(`${deposit.amount} ${unit}`)} ${where}.`,
  );
  if (deposit.shielded) {
    out(dim('  Pay from a shielded balance, exactly this amount, in one transaction. Underpayments are'));
    out(dim('  not refunded automatically. After the price lock ends, do not send: start a new order.'));
  }
  if (deposit.native) {
    out(dim(`  Plus a little ${deposit.tokenSymbol} for the network fee. The amount that arrives must be`));
    out(dim('  exactly the amount above: from an exchange, check its withdrawal fee is not taken from it.'));
    out(dim('  After the price lock ends, do not send: start a new order.'));
  }
  out(dim('  Copy the address from this block; do not retype it.'));
  out(dim('  Send it exactly once.'));
  out();
}

// ---------------------------------------------------------------------------
// x402 payer
// ---------------------------------------------------------------------------

/** Redact everything except the paid response body, which is the user's own data. */
function x402Printable(payload) {
  const { body, ...rest } = payload;
  if (rest.payment?.settlement?.transaction) {
    rest.payment = {
      ...rest.payment,
      settlement: { ...rest.payment.settlement, transaction: publicHash(rest.payment.settlement.transaction) },
    };
  }
  const safe = redactDeep(rest);
  return body === undefined ? safe : { ...safe, body };
}

async function cmdX402(opts) {
  if (opts.sub === 'help') {
    if (opts.json) printJson({ success: true, help: X402_HELP, version: VERSION });
    else out(X402_HELP);
    return EXIT_OK;
  }
  let payload;
  try {
    if (opts.sub === 'balance') payload = await runBalance();
    else if (opts.sub === 'topup') payload = await runTopup({ amountUsd: opts.amount, coin: opts.coin });
    else {
      payload = await runPay({
        url: opts.url,
        method: opts.method,
        headers: parseHeaderFlags(opts.headers),
        body: opts.body,
        maxUsd: opts.maxUsd,
        prefer: opts.prefer,
        idempotencyKey: opts.idempotencyKey,
        confirmPlan: opts.confirmPlan,
        dryRun: opts.dryRun,
      });
      if (payload?.dryRun) attemptTrace.skip = true;
      else if (payload?.success && payload?.paid) attemptTrace.paid = true;
      else if (!payload?.success) noteFailure(payload);
    }
  } catch (err) {
    const failure = formatFailure(err);
    if (opts.json) printJson(failure);
    else {
      printError(failure);
      if (failure.error?.details?.idempotencyKey && failure.error.code !== 'X402_PAYER_DISABLED') {
        out(`  ${dim(`idempotencyKey ${failure.error.details.idempotencyKey} (reuse it with --idempotency-key to avoid a second charge)`)}`);
      }
    }
    if (err?.code) attemptTrace.code = err.code;
    return err?.code === 'BAD_VALUE' || err?.code === 'BAD_PRESET' ? EXIT_USAGE : EXIT_ERROR;
  }

  const printable = x402Printable(payload);
  if (opts.json) {
    printJson(printable);
    return payload.success ? EXIT_OK : EXIT_ERROR;
  }

  if (opts.sub === 'balance') {
    out();
    out(`  Balance  ${bold(`$${printable.balanceUsd ?? '?'}`)}`);
    if (printable.pendingUsd) out(`  Pending  $${printable.pendingUsd}`);
    if (printable.limits) out(`  Limits   ${dim(JSON.stringify(printable.limits))}`);
    out(`  Key      ${printable.key.masked} ${dim(`(${printable.key.source})`)}`);
    out();
    return EXIT_OK;
  }

  if (opts.sub === 'topup') {
    const d = printable.deposit;
    out();
    if (printable.keyCreated) {
      out(`  ${green('New x402 agent key')} ${printable.keyCreated.keyMasked}, stored in ${printable.keyCreated.storedAt}`);
      out(`  ${dim('Keep that file private: it owns your x402 balance.')}`);
      out();
    }
    out(`  ${bold('Send exactly:')}`);
    out();
    if (d.lnInvoice) {
      if (d.amount) out(`    Amount   ${bold(String(d.amount))}`);
      out(`    BOLT11   ${payload.deposit.lnInvoice}`);
    } else {
      // runTopup refuses a deposit without a positive amount, so it is always set.
      out(`    Amount   ${bold(`${d.amount} ${d.token ?? ''}`.trim())}`);
      if (d.chain) out(`    Chain    ${bold(String(d.chain))}`);
      // Full address from the live response, never retyped.
      out(`    Address  ${bold(payload.deposit.address)}`);
      // Stellar memos arrive with memoType MEMO_TEXT set by runTopup; the type
      // is printed because a numeric-looking memo sent as MEMO_ID is lost.
      if (d.memo) out(`    Memo     ${bold(String(d.memo))}  ${red(`(required${d.memoType ? `, ${d.memoType}` : ''})`)}`);
    }
    if (d.expiresAt) out(`    Expires  ${d.expiresAt}`);
    if (d.orderId) out(`    Order    ${d.orderId}`);
    out();
    out(dim(`  ${printable.note}`));
    out(dim('  Then: rozo-checkout x402 balance'));
    out();
    return EXIT_OK;
  }

  // pay: summary to stderr, response body to stdout so it pipes cleanly.
  const err = (s = '') => process.stderr.write(`${s}\n`);
  if (printable.dryRun) {
    const p = printable.plan;
    err(`  Would pay ${bold(`${p.amountUsd} USDC`)} on ${p.networkLabel} to ${p.payTo} (budget ${p.budgetUsd}).`);
    err(dim(`  After approval, repeat with --confirm-plan ${p.confirmPlan} --idempotency-key ${p.idempotencyKey}`));
    return EXIT_OK;
  }
  if (printable.paid) {
    const p = printable.payment;
    err(`  ${green('Paid')} ${p.amountUsd} USDC on ${p.networkLabel} → HTTP ${printable.status}`);
    if (p.settlement?.transaction) err(dim(`  tx ${p.settlement.transaction}`));
    err(dim(`  After approval, repeat with --confirm-plan ${p.confirmPlan} --idempotency-key ${p.idempotencyKey}`));
  } else {
    err(dim(`  HTTP ${printable.status}, no payment needed.`));
  }
  if (printable.note) err(yellow(`  ${printable.note}`));
  const body = payload.body;
  process.stdout.write(typeof body === 'string' ? body : JSON.stringify(body, null, 2));
  process.stdout.write('\n');
  return payload.success ? EXIT_OK : EXIT_ERROR;
}

// ---------------------------------------------------------------------------
// Agent Checkout (beta, off unless ROZO_AGENT_CHECKOUT_BETA=1)
// ---------------------------------------------------------------------------

/** Read the bind code without echoing it (TTY) or from piped stdin. */
async function readBindCode() {
  if (!process.stdin.isTTY) return (await readAllStdin()).trim();
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  try {
    process.stdout.write('Bind code (input hidden): ');
    rl._writeToOutput = () => {};
    const answer = await new Promise((resolve) => rl.question('', resolve));
    process.stdout.write('\n');
    return answer.trim();
  } finally {
    rl.close();
  }
}

function printSpendRequest(r) {
  if (!r) return;
  out(`  Request   ${bold(r.displayRef || r.spendRequestId || '?')}${r.displayRef && r.spendRequestId ? dim(`  (${r.spendRequestId})`) : ''}`);
  out(`  Status    ${bold(r.status || '?')}`);
  if (r.statusText) out(`            ${r.statusText}`);
  if (r.merchantDisplay) out(`  Merchant  ${r.merchantDisplay}${r.merchantVerified ? ' (verified)' : ''}`);
  if (r.invoiceAmount) out(`  Invoice   ${r.invoiceAmount} ${r.invoiceCurrency || ''}`.trimEnd());
  if (r.feeUsdc) out(`  Fee       ${r.feeUsdc} USDC`);
  if (r.totalDebitUsdc) out(`  Total     ${r.totalDebitUsdc} USDC`);
  if (r.approvalExpiresAt) out(`  Approve by ${r.approvalExpiresAt}`);
}

async function cmdAgentCheckout(argv) {
  const wantsJson = argv.includes('--json');
  if (!agentCheckoutOn()) {
    if (wantsJson) printJson({ success: false, error: { code: 'NOT_AVAILABLE', message: NOT_AVAILABLE } });
    else out(NOT_AVAILABLE);
    return EXIT_ERROR;
  }
  let opts;
  try {
    opts = parseAgentCheckoutArgs(argv);
  } catch (err) {
    const payload = formatFailure(err);
    if (wantsJson) printJson(payload);
    else {
      printError(payload);
      out(dim('\n  rozo-checkout --help for usage.'));
    }
    return EXIT_USAGE;
  }
  if (opts.help) {
    if (opts.json) printJson({ success: true, help: AC_HELP, version: VERSION });
    else out(AC_HELP);
    return EXIT_OK;
  }
  const flows = {
    bind: () => runBind(opts, { readCode: readBindCode }),
    'binding-status': () => runBindingStatus(opts),
    request: () => runRequest(opts),
    'request-status': () => runRequestStatus(opts),
  };
  let payload;
  try {
    payload = redactDeep(await flows[opts.command]());
  } catch (err) {
    // The whole failure, code included, goes through redaction.
    const failure = redactDeep(formatFailure(err));
    if (opts.json) printJson(failure);
    else {
      printError(failure);
      const d = failure.error.details || {};
      if (d.spendRequestId) out(`  Existing request: ${d.displayRef || ''} ${d.spendRequestId}`.trimEnd());
      if (d.idempotencyKey) out(dim(`  Idempotency key ${d.idempotencyKey}`));
      if (d.retryAfterSeconds) out(dim(`  Retry after ${d.retryAfterSeconds}s.`));
    }
    return EXIT_ERROR;
  }
  if (opts.json) {
    printJson(payload);
    return EXIT_OK;
  }
  out();
  if (opts.command === 'bind') {
    out(`  ${green('Claimed')} credential ${payload.credentialMasked}  fingerprint ${bold(payload.fingerprint || '?')}`);
    out(`  Saved to ${payload.storedAt} (mode 0600)`);
    if (payload.confirmExpiresAt) out(`  Confirm before ${payload.confirmExpiresAt}`);
    out(`  ${yellow(payload.note)}`);
    if (payload.tip) out(dim(`  ${payload.tip}`));
  } else if (opts.command === 'binding-status') {
    out(`  Binding   ${bold(payload.status || '?')}  fingerprint ${payload.fingerprint || '?'}  credential ${payload.credentialMasked}`);
    if (payload.statusText) out(`  ${payload.statusText}`);
  } else if (opts.command === 'request') {
    printSpendRequest(payload.request);
    out(dim(`  Idempotency key ${payload.idempotencyKey}${payload.idempotencyKeyReused ? ' (reused)' : ''}`));
    if (payload.replay) out(dim('  Same request as before (replay).'));
    out(`  ${yellow(payload.note)}`);
    if (payload.request?.spendRequestId) out(dim(`  Then: rozo-checkout request-status ${payload.request.spendRequestId}`));
  } else {
    printSpendRequest(payload.request);
  }
  out();
  return EXIT_OK;
}

// ---------------------------------------------------------------------------
// merchants: read-only view of the public service directory

async function cmdMerchants(opts) {
  const payload = merchantsPayload(await loadDirectory(), opts.find);
  if (opts.json) {
    printJson(payload);
    return EXIT_OK;
  }
  const source =
    payload.source === 'live'
      ? `live from ${SERVICES_JSON_URL}`
      : `bundled list as of ${payload.snapshotAsOf} (live directory ${payload.fallbackReason || 'unavailable'})`;
  const row = (v) => `  ${bold(v.name.padEnd(20))} ${v.site.padEnd(32)} ${dim(v.blurb)}`;
  out();
  if (opts.find !== undefined) {
    if (payload.found) {
      out(row(payload.merchant));
      out(`  ${payload.merchant.payableWithThisCli ? green(payload.merchant.howToPay) : yellow(payload.merchant.howToPay)}`);
    } else {
      out(`  "${opts.find}": ${payload.message}.`);
      if (payload.candidates) out(`  Candidates: ${payload.candidates.join(', ')}`);
      else out(dim('  Check with: rozo-checkout quote <payment-link>'));
    }
  } else {
    out(`  ${bold('Pay with this CLI')}`);
    out(dim(`  ${PAY_HERE_HOW_TO}`));
    for (const v of payload.payableWithThisCli) out(row(v));
    out();
    out(`  ${bold('Pay on the web checkout')}`);
    out(dim(`  Open ${payload.directoryUrl}/<slug> and paste the payment link the service gives you.`));
    for (const v of payload.payOnWebCheckout) out(row(v));
    out();
    out(dim(`  ${payload.count} services. ${NO_EXTRA_ACCOUNT} Coins accepted: ${payload.payWithUrl}`));
  }
  out(dim(`  Source: ${source}`));
  out();
  return EXIT_OK;
}

// ---------------------------------------------------------------------------

async function main() {
  if (isAgentCheckoutArgv(process.argv.slice(2))) {
    return cmdAgentCheckout(process.argv.slice(2));
  }
  // Gift cards (beta, by invitation): never sends funds, never shows a card code.
  if (isGiftArgv(process.argv.slice(2))) {
    return runGiftCommand(process.argv.slice(2), { version: VERSION });
  }
  if (isX402Argv(process.argv.slice(2))) {
    let x402opts;
    try {
      x402opts = parseX402Args(process.argv.slice(2));
    } catch (err) {
      const payload = formatFailure(err);
      if (process.argv.includes('--json')) printJson(payload);
      else {
        printError(payload);
        out(dim('\n  rozo-checkout x402 --help for usage.'));
      }
      return EXIT_USAGE;
    }
    if (x402opts.sub === 'pay') return withReport('x402', () => cmdX402(x402opts), { dryRun: Boolean(x402opts.dryRun) });
    return cmdX402(x402opts);
  }
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof CliError) {
      const payload = formatFailure(err);
      if (process.argv.includes('--json')) printJson(payload);
      else {
        printError(payload);
        out(dim('\n  rozo-checkout --help for usage.'));
      }
      return EXIT_USAGE;
    }
    throw err;
  }

  switch (opts.command) {
    case 'help': {
      // Agent Checkout is listed only when its beta gate is on.
      const help = agentCheckoutOn() ? `${HELP}\n\n${AC_HELP}` : HELP;
      if (opts.json) printJson({ success: true, help, version: VERSION });
      else out(help);
      return EXIT_OK;
    }
    case 'version':
      if (opts.json) printJson({ success: true, version: VERSION });
      else out(VERSION);
      return EXIT_OK;
    case 'quote':
      return cmdQuote(opts);
    case 'status':
      return cmdStatus(opts);
    case 'receipt':
      return cmdReceipt(opts);
    case 'resume':
      return cmdResume(opts);
    case 'merchants':
      return cmdMerchants(opts);
    case 'pay':
      try {
        return await withReport(opts.bitrefill ? 'bitrefill' : 'coinbase', () => cmdPay(opts), {
          dryRun: Boolean(opts.dryRun),
        });
      } catch (err) {
        // A usage problem discovered after parsing (no coin, on a non-TTY)
        // should still exit 2, like every other usage error.
        if (err instanceof CliError) {
          const payload = formatFailure(err);
          if (opts.json) printJson(payload);
          else {
            printError(payload);
            out(dim('\n  rozo-checkout --help for usage.'));
          }
          return EXIT_USAGE;
        }
        throw err;
      }
    default:
      out(HELP);
      return EXIT_USAGE;
  }
}

main()
  .then((code) => process.exit(code ?? EXIT_OK))
  .catch((err) => {
    const payload = formatFailure(err);
    if (process.argv.includes('--json')) printJson(payload);
    else {
      printError(payload);
      printSupport();
    }
    process.exit(EXIT_ERROR);
  });
