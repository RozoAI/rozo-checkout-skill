/**
 * The service's own refusal of a quote or an order, shown as the service
 * worded it.
 *
 * Per-order limits (minimums, maximums, per-coin caps) belong to the service.
 * The CLI does not keep its own copy of them: it sends the request and, when
 * quote-invoice or create-invoice answers 4xx, shows the service's `message`
 * verbatim, with its `code` and `hint` when present, and states that nothing
 * was created or paid by that request. A rate limit (429) is not a refusal of
 * the order and keeps its ordinary error path.
 */

/** Words shown under every refusal; the refused request created nothing. */
export const REFUSAL_GUIDANCE =
  'The service refused this request; nothing was created or paid by it. Follow the message above.';

/** The router's `hint` (top level or under `error`), if it is a short string. */
function hintOf(body) {
  const raw = body?.hint ?? (body?.error && typeof body.error === 'object' ? body.error.hint : undefined);
  return typeof raw === 'string' && raw.trim() && raw.length <= 200 ? raw.trim() : null;
}

/**
 * The refusal carried by `err` (a SkillError thrown by the HTTP client), or
 * null when `err` is not a 4xx answer from the service.
 *
 * @returns {{httpStatus:number, code:string, message:string, hint:string|null} | null}
 */
export function routerRefusalOf(err) {
  const status = err?.details?.httpStatus;
  if (!Number.isInteger(status) || status < 400 || status > 499 || status === 429) return null;
  return {
    httpStatus: status,
    code: err.code,
    message: err.message,
    hint: hintOf(err.details?.body),
  };
}

/**
 * The payload a flow emits for a refusal: the service's words, unchanged,
 * and an explicit "nothing was created or paid".
 */
export function refusalPayload(refusal, { step, linkId = null, advice = null } = {}) {
  return {
    success: false,
    step,
    error: {
      code: refusal.code,
      message: refusal.message,
      ...(refusal.hint ? { hint: refusal.hint } : {}),
      httpStatus: refusal.httpStatus,
    },
    refusedBy: 'service',
    nothingCreated: true,
    nothingPaid: true,
    linkId,
    guidance: advice ? `${REFUSAL_GUIDANCE} ${advice}` : REFUSAL_GUIDANCE,
  };
}
