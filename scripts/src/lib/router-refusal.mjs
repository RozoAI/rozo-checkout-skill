/**
 * The service's own refusal of a quote or an order, shown as the service
 * worded it.
 *
 * Per-order limits (minimums, maximums, per-coin caps) belong to the service.
 * The CLI does not keep its own copy of them: it sends the request and, when
 * quote-invoice or create-invoice answers 4xx, shows the service's `message`
 * verbatim, with its `code` and `hint` when present, and the full response
 * body under `error.details.body`. A rate limit (429) is not a refusal of
 * the order and keeps its ordinary error path.
 *
 * "Nothing was created or paid" is claimed ONLY for a plain refusal: a 400,
 * 403 or 422 whose body names no order, payment, deposit or status. Anything
 * else (a 409, or a body that mentions an existing order or a payment state)
 * may describe money already sent, so the CLI says to check the existing
 * order before paying again and passes along any order id it finds. When
 * unsure, it does not claim that nothing was paid.
 */

/** Words shown under a plain refusal; the refused request created nothing. */
export const REFUSAL_GUIDANCE =
  'The service refused this request; nothing was created or paid by it. Follow the message above.';

/** Words shown under any other refusal: it may concern an existing order. */
export const EXISTING_ORDER_GUIDANCE =
  'The service refused this request. Check the existing order before paying again.';

/** Statuses that can be a plain refusal. 409 (conflict) never is. */
const PLAIN_STATUSES = new Set([400, 403, 422]);

/**
 * Keys that point at an order, a payment or a deposit. Their presence anywhere
 * in the body (except the echoed request input) means the refusal is not plain.
 */
const ORDER_KEYS = new Set([
  'rozopaymentid', 'rozo_payment_id', 'paymentid', 'payment_id', 'intentid', 'intent_id',
  'orderid', 'order_id', 'existingorder', 'existing_order', 'existing', 'order', 'payment',
  'status', 'orderstatus', 'paymentstatus', 'payment_status', 'deposit', 'depositaddress',
  'receiveraddress', 'txhash', 'tx_hash', 'amountreceived', 'confirmedat', 'moneydetected',
  'paid', 'funded', 'retryable', 'confirmed', 'paymentlink',
]);
/** Echoes of what the caller sent; they name no order. */
const INPUT_ECHO_KEYS = new Set(['normalized_input', 'link_id_detected']);

function mentionsOrder(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 6) return false;
  if (Array.isArray(value)) return value.some((v) => mentionsOrder(v, depth + 1));
  for (const [k, v] of Object.entries(value)) {
    const key = k.toLowerCase();
    if (INPUT_ECHO_KEYS.has(key)) continue;
    if (ORDER_KEYS.has(key) && v !== null && v !== undefined && v !== false && v !== '') return true;
    if (mentionsOrder(v, depth + 1)) return true;
  }
  return false;
}

/** An order id the body carries (top level, `existing`, `existingOrder`, `error`), or null. */
function orderIdOf(body) {
  if (!body || typeof body !== 'object') return null;
  for (const src of [body, body.existing, body.existingOrder, body.error]) {
    const id = src && typeof src === 'object' ? (src.rozoPaymentId ?? src.rozo_payment_id) : null;
    if (typeof id === 'string' && id) return id;
  }
  return null;
}

/** The router's `hint` (top level or under `error`), if it is a short string. */
function hintOf(body) {
  const raw = body?.hint ?? (body?.error && typeof body.error === 'object' ? body.error.hint : undefined);
  return typeof raw === 'string' && raw.trim() && raw.length <= 200 ? raw.trim() : null;
}

/**
 * The refusal carried by `err` (a SkillError thrown by the HTTP client), or
 * null when `err` is not a 4xx answer from the service.
 *
 * @returns {{httpStatus:number, code:string, message:string, hint:string|null,
 *            body:any, plain:boolean, rozoPaymentId:string|null} | null}
 */
export function routerRefusalOf(err) {
  const status = err?.details?.httpStatus;
  if (!Number.isInteger(status) || status < 400 || status > 499 || status === 429) return null;
  const body = err.details?.body ?? null;
  const parsed = body !== null && typeof body === 'object';
  return {
    httpStatus: status,
    code: err.code,
    message: err.message,
    hint: parsed ? hintOf(body) : null,
    body,
    // Unparsable body: we cannot see what it says, so it is not plain.
    plain: PLAIN_STATUSES.has(status) && parsed && !mentionsOrder(body),
    rozoPaymentId: parsed ? orderIdOf(body) : null,
  };
}

/**
 * The payload a flow emits for a refusal: the service's words, unchanged, the
 * full body, and "nothing was created or paid" only for a plain refusal.
 */
export function refusalPayload(refusal, { step, linkId = null, advice = null } = {}) {
  const base = {
    success: false,
    step,
    error: {
      code: refusal.code,
      message: refusal.message,
      ...(refusal.hint ? { hint: refusal.hint } : {}),
      httpStatus: refusal.httpStatus,
      details: { body: refusal.body },
    },
    refusedBy: 'service',
    linkId,
  };
  if (refusal.plain) {
    return {
      ...base,
      nothingCreated: true,
      nothingPaid: true,
      guidance: advice ? `${REFUSAL_GUIDANCE} ${advice}` : REFUSAL_GUIDANCE,
    };
  }
  return {
    ...base,
    ...(refusal.rozoPaymentId ? { rozoPaymentId: refusal.rozoPaymentId } : {}),
    guidance:
      EXISTING_ORDER_GUIDANCE +
      (refusal.rozoPaymentId ? ` Run: rozo-checkout status ${refusal.rozoPaymentId}` : '') +
      (advice ? ` ${advice}` : ''),
  };
}
