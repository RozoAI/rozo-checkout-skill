/**
 * `rozo-checkout gift ...`: gift card purchases (beta, by invitation).
 *
 * Read-only commands (search, product, status, orders) and the two writes
 * (quote, buy) go through lib/gift.mjs. Neither write moves money: buy only
 * creates the order and prints the payment instruction the service returned.
 * There is no reveal command: the original buyer claims the card in the
 * browser with their Passkey.
 *
 * JSON output: {success:true, command, data:<server body>} with the server
 * fields unchanged (only a credential or card material, which the contract
 * never sends, would be removed). Failures: {success:false, command, error}.
 */

import fs from 'node:fs';
import readline from 'node:readline';

import { SkillError, formatFailure, redactDeep, EXIT_OK, EXIT_ERROR, EXIT_USAGE } from './lib/output.mjs';
import { CliError, CHAIN_ALIASES } from './lib/cli-args.mjs';
import { chainName } from './lib/amounts.mjs';
import { detectAddressFamily } from './lib/wallet-check.mjs';
import { assertNotBlacklisted, loadBlacklist } from './lib/blacklist.mjs';
import { SUPPORT_TEXT } from './lib/support.mjs';
import { readAllStdin } from './agent-checkout.mjs';
import {
  GIFT_TOKEN_ENV,
  GIFT_IDEMPOTENCY_KEY_RE,
  UUID_RE,
  PRODUCT_ID_RE,
  PACKAGE_ID_RE,
  COUNTRY_RE,
  QUERY_MAX,
  giftApi,
  giftCredentialPath,
  maskGiftCredential,
  validateGiftCredential,
  saveGiftCredential,
  deleteGiftCredential,
  readStoredGiftCredential,
  resolveGiftCredential,
  saveQuoteRecord,
  readQuoteRecord,
  resolveOrderKey,
  noteOrderForQuote,
  safeBody,
} from './lib/gift.mjs';

export const GIFT_SUBCOMMANDS = ['search', 'product', 'quote', 'buy', 'status', 'orders', 'login', 'logout', 'whoami'];

export const GIFT_HELP = `GIFT CARDS (beta, by invitation)
  Buy an approved gift card (for example US Netflix or US Steam) and pay with
  crypto. Availability and prices come from the service for each order.

  rozo-checkout gift login [--token-file <path>]
      Store your buyer credential (gb_live_…, created on the gift web page).
      Read from stdin or the file, never from the command line. Saved to
      ~/.rozo-checkout/gift-buyer-credential (mode 0600). ${GIFT_TOKEN_ENV}
      overrides the stored one.
  rozo-checkout gift whoami | gift logout
  rozo-checkout gift search [--query <text>] [--country US]
  rozo-checkout gift product <product_id>
  rozo-checkout gift quote --product <product_id> --package <package_id> --chain <chain> --token <symbol>
      Prices one package for one payment source. Show it to the user and get
      their yes before buying. An indicative quote cannot be ordered.
  rozo-checkout gift buy --quote <quote_id> [--idempotency-key <key>]
      Creates the order and prints the exact payment instruction. It does NOT
      send funds. Rerun the same command after an error: it reuses the saved
      idempotency key and returns the same order.
  rozo-checkout gift status <order_id>
  rozo-checkout gift orders
      Payment, payout, supplier settlement and fulfillment, shown separately.
      When the card is ready, the original buyer claims it on the claim page
      with their Passkey. This CLI never shows a card code.
  Add --json for machine-readable output.`;

/** True when argv names the gift command. */
export function isGiftArgv(argv) {
  const first = argv.find((a) => !a.startsWith('-'));
  return first === 'gift';
}

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

const BOOLEAN = new Set(['json', 'help']);
const VALUE = new Set(['query', 'country', 'product', 'package', 'chain', 'token', 'quote', 'idempotency-key', 'token-file']);
const ALLOWED = {
  search: new Set(['query', 'country']),
  product: new Set(),
  quote: new Set(['product', 'package', 'chain', 'token']),
  buy: new Set(['quote', 'idempotency-key']),
  status: new Set(),
  orders: new Set(),
  login: new Set(['token-file']),
  logout: new Set(),
  whoami: new Set(),
};

export function parseGiftArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (a === '-j') {
      flags.json = true;
      continue;
    }
    if (a === '-h') {
      flags.help = true;
      continue;
    }
    if (a.startsWith('--')) {
      let key = a.slice(2);
      let value;
      const eq = key.indexOf('=');
      if (eq !== -1) {
        value = key.slice(eq + 1);
        key = key.slice(0, eq);
      }
      if (BOOLEAN.has(key)) {
        flags[key] = value === undefined ? true : value !== 'false';
        continue;
      }
      if (VALUE.has(key)) {
        if (value === undefined) {
          value = argv[i + 1];
          if (value === undefined || value.startsWith('--')) throw new CliError('MISSING_VALUE', `--${key} needs a value.`);
          i++;
        }
        flags[key] = value;
        continue;
      }
      throw new CliError('UNKNOWN_FLAG', `Unknown option --${key}.`);
    }
    positional.push(a);
  }
  if (positional[0] !== 'gift') throw new CliError('USAGE', 'Expected: rozo-checkout gift <command>.');
  positional.shift();
  const sub = positional.shift();
  const json = Boolean(flags.json);
  if (flags.help || sub === undefined || sub === 'help') return { sub: 'help', json };
  if (!GIFT_SUBCOMMANDS.includes(sub)) {
    throw new CliError('UNKNOWN_COMMAND', `Unknown gift command "${sub}". Expected one of: ${GIFT_SUBCOMMANDS.join(', ')}.`);
  }
  for (const k of Object.keys(flags)) {
    if (BOOLEAN.has(k)) continue;
    if (!ALLOWED[sub].has(k)) throw new CliError('UNKNOWN_FLAG', `--${k} does not apply to gift ${sub}.`);
  }
  const opts = { sub, json };

  if (sub === 'login') {
    // A credential on the command line would sit in shell history and in the
    // process list. Refuse it without echoing it.
    if (positional.length) {
      throw new CliError(
        'CREDENTIAL_IN_ARGV',
        'Do not pass the credential on the command line. Pipe it in (… | rozo-checkout gift login) or use --token-file <path>.',
      );
    }
    if (flags['token-file'] !== undefined) opts.tokenFile = flags['token-file'];
    return opts;
  }
  if (sub === 'product' || sub === 'status') {
    if (positional.length !== 1) throw new CliError('USAGE', `gift ${sub} needs exactly one ${sub === 'product' ? 'product_id' : 'order_id'}.`);
  } else if (positional.length) {
    throw new CliError('USAGE', `gift ${sub} takes no positional arguments.`);
  }

  if (sub === 'search') {
    if (flags.query !== undefined) {
      const q = String(flags.query).trim();
      if (!q || q.length > QUERY_MAX) throw new CliError('BAD_VALUE', `--query must be 1 to ${QUERY_MAX} characters.`);
      opts.query = q;
    }
    if (flags.country !== undefined) {
      const c = String(flags.country).trim().toUpperCase();
      if (!COUNTRY_RE.test(c)) throw new CliError('BAD_VALUE', '--country must be a two-letter country code, e.g. US.');
      opts.country = c;
    }
  } else if (sub === 'product') {
    if (!PRODUCT_ID_RE.test(positional[0])) throw new CliError('BAD_VALUE', 'That is not a product id (e.g. netflix-usa).');
    opts.productId = positional[0];
  } else if (sub === 'quote') {
    const missing = ['product', 'package', 'chain', 'token'].filter((k) => flags[k] === undefined);
    if (missing.length) throw new CliError('MISSING_VALUE', `gift quote needs ${missing.map((k) => `--${k}`).join(', ')}.`);
    if (!PRODUCT_ID_RE.test(flags.product)) throw new CliError('BAD_VALUE', '--product is not a product id (e.g. netflix-usa).');
    if (!PACKAGE_ID_RE.test(flags.package)) {
      throw new CliError('BAD_VALUE', '--package is not a package id. Copy one from: rozo-checkout gift product <product_id>');
    }
    opts.productId = flags.product;
    opts.packageId = flags.package;
    opts.chainId = normalizeChain(flags.chain);
    opts.tokenSymbol = normalizeToken(flags.token);
  } else if (sub === 'buy') {
    if (flags.quote === undefined) throw new CliError('MISSING_VALUE', 'gift buy needs --quote <quote_id>.');
    if (!UUID_RE.test(flags.quote)) throw new CliError('BAD_VALUE', '--quote is not a quote id (a UUID from gift quote).');
    opts.quoteId = flags.quote.toLowerCase();
    if (flags['idempotency-key'] !== undefined) {
      if (!GIFT_IDEMPOTENCY_KEY_RE.test(flags['idempotency-key'])) {
        throw new CliError('BAD_IDEMPOTENCY_KEY', 'Idempotency key must be 8 to 128 of A-Z a-z 0-9 _ -');
      }
      opts.idempotencyKey = flags['idempotency-key'];
    }
  } else if (sub === 'status') {
    if (!UUID_RE.test(positional[0])) throw new CliError('BAD_VALUE', 'That is not an order id (a UUID from gift buy or gift orders).');
    opts.orderId = positional[0].toLowerCase();
  }
  return opts;
}

function normalizeChain(raw) {
  const s = String(raw).trim().toLowerCase();
  if (/^\d{1,12}$/.test(s)) return s;
  if (CHAIN_ALIASES[s]) return CHAIN_ALIASES[s];
  throw new CliError('BAD_VALUE', `Unknown --chain "${raw}". Use a chain id (e.g. 8453) or a name (base, solana, stellar, …).`);
}

function normalizeToken(raw) {
  const s = String(raw).trim().toUpperCase();
  if (!/^[A-Z0-9.]{2,12}$/.test(s)) throw new CliError('BAD_VALUE', `--token must be a token symbol such as USDC or USDT.`);
  return s;
}

// ---------------------------------------------------------------------------
// Presentation
// ---------------------------------------------------------------------------

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code, s) => (useColor ? `\u001b[${code}m${s}\u001b[0m` : s);
const bold = (s) => c('1', s);
const dim = (s) => c('2', s);
const green = (s) => c('32', s);
const yellow = (s) => c('33', s);
const red = (s) => c('31', s);
const out = (s = '') => process.stdout.write(`${s}\n`);
const printJson = (v) => process.stdout.write(`${JSON.stringify(v, null, 2)}\n`);

const money = (m) => (m && m.amount !== undefined && m.amount !== null ? `${m.amount} ${m.currency ?? ''}`.trim() : '?');
const show = (v) => (v === undefined || v === null || v === '' ? '?' : String(v));

function printFailure(payload) {
  const e = payload.error || {};
  out(`${red('✗')} ${bold(e.code || 'ERROR')}`);
  if (e.message) out(`  ${e.message}`);
  const d = e.details || {};
  if (d.message) out(`  service: ${d.message}`);
  if (d.reason) out(`  reason: ${d.reason}`);
  if (d.case_reason) out(`  case: ${d.case_reason}`);
  if (d.fields?.length) out(`  fields: ${d.fields.join(', ')}`);
  if (d.allowed) {
    for (const [k, v] of Object.entries(d.allowed)) {
      const list = Array.isArray(v) ? v.map((x) => (typeof x === 'object' ? JSON.stringify(x) : String(x))).join(', ') : JSON.stringify(v);
      out(`  allowed ${k}: ${list}`);
    }
  }
  if (d.retryAfterSeconds) out(dim(`  Retry after ${d.retryAfterSeconds}s.`));
  if (d.idempotencyKey) out(dim(`  Idempotency key ${d.idempotencyKey} (saved; a rerun reuses it)`));
  if (d.order_id) out(`  order ${d.order_id}`);
}

function printProduct(p, { packages = false } = {}) {
  const status = p.purchase_status === 'buyable' ? green('buyable') : yellow(show(p.purchase_status));
  out(`  ${bold(show(p.product_id).padEnd(16))} ${show(p.brand).padEnd(10)} ${show(p.country)} ${show(p.face_currency)}  ${status}  ${dim(`inventory ${show(p.inventory_status)}`)}`);
  if (!packages) return;
  out();
  out(`  ${bold('Packages')} ${dim('(face value; pass the package_id to gift quote)')}`);
  for (const pkg of Array.isArray(p.packages) ? p.packages : []) {
    out(`    ${show(pkg.package_id).padEnd(24)} ${show(pkg.face_amount)} ${show(p.face_currency)}`);
  }
  const pairs = p.purchase_schema?.properties?.source?.['x-allowed-pairs'];
  if (Array.isArray(pairs) && pairs.length) {
    out();
    out(`  ${bold('Pay with')} ${dim('(--chain <chainId> --token <symbol>)')}`);
    out(`    ${pairs.map((x) => `${x.tokenSymbol} on ${chainName(x.chainId)} (${x.chainId})`).join('\n    ')}`);
  }
}

function printQuote(q) {
  const payable = q.status === 'payable';
  out();
  out(`  Quote     ${payable ? green(bold('payable')) : yellow(bold(show(q.status)))}${q.reason ? dim(`  (${q.reason})`) : ''}`);
  if (q.quote_id) out(`  Quote id  ${q.quote_id}`);
  out(`  Product   ${show(q.product_id)}  ${show(q.package_id)}`);
  out(`  Face      ${money(q.face)}`);
  out(`  Supplier  ${money(q.supplier)}`);
  out(`  Fee       ${money(q.service_fee)}${Number.isInteger(q.service_fee?.bps) ? dim(` (${q.service_fee.bps / 100}% service fee)`) : ''}`);
  out(`  Total     ${bold(money(q.total))}`);
  out(`  Pay with  ${show(q.source?.tokenSymbol)} on ${chainName(q.source?.chainId)} (${show(q.source?.chainId)})`);
  out(`  Expires   ${show(q.expires_at)}`);
  if (q.network_fee_note) out(`  ${dim(q.network_fee_note)}`);
  out();
  if (payable && q.quote_id) {
    out(`  Show this quote to the user and get their yes. Then:`);
    out(`    rozo-checkout gift buy --quote ${q.quote_id}`);
    out(dim('  Ordering moves no money; it returns the exact payment instruction.'));
  } else {
    out(yellow('  Indicative only: this price cannot be ordered. Try again later or choose another package.'));
  }
  out();
}

function paymentReceivedLabel(o) {
  switch (o.payment_status) {
    case 'received':
      return green(`yes${o.paid ? ` (${money(o.paid)})` : ''}`);
    case 'awaiting_funds':
      return yellow('not yet (awaiting funds)');
    case 'review_required':
      return red('under review');
    case 'expired':
      return yellow('expired unpaid');
    default:
      return show(o.payment_status);
  }
}

function printOrder(o, { full = true } = {}) {
  const payoutStatus = o.payout?.status;
  out(`  Order     ${bold(show(o.order_id))}  ${show(o.brand)} ${show(o.country)}  ${show(o.package_id)}`);
  if (full) {
    out(`  Face      ${money(o.face)}   Total ${money(o.total)}${o.service_fee ? dim(` (fee ${money(o.service_fee)})`) : ''}`);
  }
  out(`  Payment received     ${paymentReceivedLabel(o)}`);
  out(`  Payout started       ${payoutStatus === 'started' || payoutStatus === 'completed' ? green('yes') : dim('no')}`);
  out(`  Payout completed     ${payoutStatus === 'completed' ? green('yes') : dim('no')}${o.payout?.tx_hash ? dim(`  tx ${o.payout.tx_hash}`) : ''}`);
  const s = o.supplier_settlement?.status;
  out(`  Supplier settlement  ${s === 'paid' ? green(s) : s === 'unknown' ? yellow(s) : show(s)}`);
  const f = o.fulfillment_status;
  out(`  Fulfillment          ${f === 'ready_to_claim' || f === 'completed' ? green(f) : f === 'review_required' ? red(f) : show(f)}`);
  if (o.case_reason) out(`  Case                 ${o.case_reason}`);
  printNextAction(o.next_action, o);
}

function printNextAction(next, order) {
  const type = next?.type;
  if (type === 'pay') {
    const p = next.payment || {};
    out();
    out(`  ${bold('Pay exactly:')}`);
    out(`    Amount    ${bold(`${show(p.amount)} ${show(p.tokenSymbol)}`)}`);
    out(`    Chain     ${bold(chainName(p.chainId))} (chainId ${show(p.chainId)})`);
    out(`    Token     ${show(p.tokenSymbol)}  contract ${show(p.tokenAddress)}`);
    out(`    Address   ${bold(show(p.receiverAddress))}`);
    if (p.memo !== undefined && p.memo !== null && p.memo !== '') out(`    Memo      ${bold(String(p.memo))}  ${red('(required)')}`);
    out(`    Pay by    ${bold(show(next.pay_by))}`);
    out();
    out(dim('  This command does not send funds. Pay from your own wallet, exactly once, before the time above.'));
    out(dim('  The amount includes the source network and bridge fee. Copy the address from this block.'));
    out(dim(`  Then: rozo-checkout gift status ${show(order?.order_id)}`));
  } else if (type === 'open_owner_claim_page') {
    out();
    out(`  ${green(bold('Ready to claim:'))} ${next.url}`);
    out(dim('  Only the original buyer can claim there, with their Passkey. This CLI never shows the card code.'));
  } else if (type === 'wait') {
    out(dim(`  Next: wait${Number.isInteger(next.poll_after_seconds) ? `, check again in ${next.poll_after_seconds}s` : ''}.`));
  } else if (type === 'requote') {
    out(yellow('  Next: get a new quote with rozo-checkout gift quote.'));
  } else if (type === 'contact_support') {
    out(red('  Next: contact support with this order id. Do not pay again.'));
    out(dim(`  ${SUPPORT_TEXT}`));
  } else if (type) {
    out(dim(`  Next: ${type}`));
  }
}

// ---------------------------------------------------------------------------
// Checks on server answers
// ---------------------------------------------------------------------------

/**
 * Never show payment instructions that point at a compromised wallet. Fails
 * closed when the vendored list cannot be loaded.
 */
function assertPayInstructionSafe(order) {
  if (order?.next_action?.type !== 'pay') return;
  const p = order.next_action.payment || {};
  let blacklist;
  try {
    blacklist = loadBlacklist();
  } catch (err) {
    throw new SkillError('BLACKLIST_UNAVAILABLE', `Compromised-address list unusable: ${err.message} Payment instructions withheld.`, {
      order_id: order.order_id,
    });
  }
  const family = detectAddressFamily(p.receiverAddress);
  if (!family) return;
  try {
    assertNotBlacklisted([{ address: p.receiverAddress, family, role: 'payment address' }], blacklist);
  } catch (err) {
    throw new SkillError(err.code || 'BLACKLIST_HIT', `${err.message} Payment instructions withheld; do not pay this order. ${SUPPORT_TEXT}`, {
      order_id: order.order_id,
    });
  }
}

function requireCredential() {
  const { credential, source } = resolveGiftCredential();
  if (!credential) {
    throw new SkillError('UNAUTHENTICATED', 'No buyer credential. Create one on the gift web page, then run: rozo-checkout gift login');
  }
  return { credential, source };
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async function readTokenInput(opts) {
  if (opts.tokenFile !== undefined) {
    let st;
    try {
      st = fs.statSync(opts.tokenFile);
    } catch {
      throw new SkillError('TOKEN_FILE_UNREADABLE', 'Could not read the --token-file.');
    }
    if (!st.isFile() || st.size > 4096) throw new SkillError('TOKEN_FILE_UNREADABLE', '--token-file must be a small regular file.');
    return fs.readFileSync(opts.tokenFile, 'utf8');
  }
  if (!process.stdin.isTTY) return readAllStdin();
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  try {
    process.stdout.write('Buyer credential (input hidden): ');
    rl._writeToOutput = () => {};
    const answer = await new Promise((resolve) => rl.question('', resolve));
    process.stdout.write('\n');
    return answer;
  } finally {
    rl.close();
  }
}

const commands = {
  async search(opts) {
    const { credential } = resolveGiftCredential();
    const { json } = await giftApi('GET', '/v1/catalog', { query: { query: opts.query, country: opts.country }, credential });
    return { data: safeBody(json) };
  },

  async product(opts) {
    const { credential } = resolveGiftCredential();
    const { json } = await giftApi('GET', `/v1/catalog/${encodeURIComponent(opts.productId)}`, { credential });
    return { data: safeBody(json) };
  },

  async quote(opts) {
    const { credential } = requireCredential();
    const { json } = await giftApi('POST', '/v1/quotes', {
      credential,
      body: { product_id: opts.productId, package_id: opts.packageId, source: { chainId: opts.chainId, tokenSymbol: opts.tokenSymbol } },
    });
    const data = safeBody(json);
    saveQuoteRecord(data);
    return { data };
  },

  async buy(opts) {
    const seen = readQuoteRecord(opts.quoteId);
    if (seen && seen.status !== 'payable') {
      throw new SkillError('QUOTE_INDICATIVE', 'This quote is indicative and can never be ordered. Get a payable quote with gift quote.');
    }
    const { credential } = requireCredential();
    // The key is on disk before the request leaves, so a lost answer is
    // retried with the same key and returns the same order.
    const { key, reused } = resolveOrderKey({ quoteId: opts.quoteId, explicit: opts.idempotencyKey });
    let res;
    try {
      res = await giftApi('POST', '/v1/orders', {
        credential,
        idempotencyKey: key,
        body: { quote_id: opts.quoteId, payment_method: 'wallet', delivery: { channel: 'chat' } },
      });
    } catch (err) {
      if (err instanceof SkillError) {
        err.details = { ...(err.details || {}), idempotencyKey: key, quote_id: opts.quoteId };
        if (err.details.lostResponse) {
          err.message =
            `${err.message} The order may have been created. Rerun the same command: it reuses idempotency key ${key} ` +
            'and returns the same order. Do not pay anything until you see the order.';
        }
      }
      throw err;
    }
    const data = safeBody(res.json);
    noteOrderForQuote(opts.quoteId, data.order_id);
    assertPayInstructionSafe(data);
    return { data, extra: { httpStatus: res.status, idempotencyKey: key, idempotencyKeyReused: reused } };
  },

  async status(opts) {
    const { credential } = requireCredential();
    const { json } = await giftApi('GET', `/v1/orders/${encodeURIComponent(opts.orderId)}`, { credential });
    const data = safeBody(json);
    assertPayInstructionSafe(data);
    return { data };
  },

  async orders() {
    const { credential } = requireCredential();
    const { json } = await giftApi('GET', '/v1/orders', { credential });
    const data = safeBody(json);
    for (const o of Array.isArray(data.orders) ? data.orders : []) assertPayInstructionSafe(o);
    return { data };
  },

  async login(opts) {
    const credential = validateGiftCredential(await readTokenInput(opts));
    // Verify before saving: a credential the service refuses is never stored.
    const { json } = await giftApi('GET', '/v1/orders', { credential });
    const storedAt = saveGiftCredential(credential);
    return {
      data: {
        stored: true,
        verified: true,
        credentialMasked: maskGiftCredential(credential),
        storedAt,
        orders: Array.isArray(json?.orders) ? json.orders.length : null,
        envOverride: Boolean(process.env[GIFT_TOKEN_ENV]),
      },
    };
  },

  async logout() {
    const removed = deleteGiftCredential();
    return { data: { removed, path: giftCredentialPath(), envOverride: Boolean(process.env[GIFT_TOKEN_ENV]) } };
  },

  async whoami() {
    const stored = readStoredGiftCredential();
    const { credential, source } = resolveGiftCredential();
    return {
      data: {
        loggedIn: Boolean(credential),
        source,
        credentialMasked: credential ? maskGiftCredential(credential) : null,
        stored: Boolean(stored),
        path: giftCredentialPath(),
      },
    };
  },
};

function render(sub, data, extra = {}) {
  out();
  if (sub === 'search') {
    const items = Array.isArray(data.items) ? data.items : [];
    if (!items.length) out('  No gift cards match.');
    for (const p of items) printProduct(p);
    out();
    out(dim('  Next: rozo-checkout gift product <product_id>'));
  } else if (sub === 'product') {
    printProduct(data, { packages: true });
    out();
    out(dim(`  Next: rozo-checkout gift quote --product ${show(data.product_id)} --package '<package_id>' --chain 8453 --token USDC`));
  } else if (sub === 'quote') {
    printQuote(data);
    return;
  } else if (sub === 'buy') {
    out(extra.httpStatus === 200 ? dim('  Existing order for this quote (nothing new was created).') : green('  Order created.'));
    printOrder(data);
    out(dim(`  Idempotency key ${extra.idempotencyKey}${extra.idempotencyKeyReused ? ' (reused)' : ''}`));
  } else if (sub === 'status') {
    printOrder(data);
  } else if (sub === 'orders') {
    const orders = Array.isArray(data.orders) ? data.orders : [];
    if (!orders.length) out('  No gift orders yet.');
    orders.forEach((o, i) => {
      if (i) out();
      printOrder(o, { full: false });
    });
  } else if (sub === 'login') {
    out(`  ${green('Saved')} buyer credential ${data.credentialMasked} to ${data.storedAt} (mode 0600). Verified with the service.`);
    if (data.envOverride) out(yellow(`  ${GIFT_TOKEN_ENV} is set and takes precedence over the saved credential.`));
  } else if (sub === 'logout') {
    out(data.removed ? `  Removed ${data.path}.` : '  No saved buyer credential.');
    if (data.envOverride) out(yellow(`  ${GIFT_TOKEN_ENV} is still set in this environment.`));
  } else if (sub === 'whoami') {
    out(data.loggedIn ? `  Buyer credential ${data.credentialMasked} (from ${data.source === 'env' ? GIFT_TOKEN_ENV : data.path})` : '  Not logged in. Run: rozo-checkout gift login');
  }
  out();
}

/** Run `gift ...` and return the exit code. */
export async function runGiftCommand(argv, { version } = {}) {
  const wantsJson = argv.includes('--json') || argv.includes('-j');
  let opts;
  try {
    opts = parseGiftArgs(argv);
  } catch (err) {
    const payload = { success: false, command: 'gift', error: redactDeep(formatFailure(err)).error };
    if (wantsJson) printJson(payload);
    else {
      printFailure(payload);
      out(dim('\n  rozo-checkout gift --help for usage.'));
    }
    return EXIT_USAGE;
  }
  if (opts.sub === 'help') {
    if (opts.json) printJson({ success: true, command: 'gift help', help: GIFT_HELP, ...(version ? { version } : {}) });
    else out(GIFT_HELP);
    return EXIT_OK;
  }
  const command = `gift ${opts.sub}`;
  let result;
  try {
    result = await commands[opts.sub](opts);
  } catch (err) {
    const failure = { success: false, command, error: redactDeep(formatFailure(err)).error };
    if (opts.json) printJson(failure);
    else printFailure(failure);
    return err instanceof CliError ? EXIT_USAGE : EXIT_ERROR;
  }
  if (opts.json) {
    printJson({ success: true, command, ...(result.extra || {}), data: result.data });
    return EXIT_OK;
  }
  render(opts.sub, result.data, result.extra);
  return EXIT_OK;
}
