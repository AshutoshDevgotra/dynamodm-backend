/**
 * Pure validation helpers for escrow payment verification (audit C1).
 * Kept separate from the router so the fail-closed rules are unit-testable.
 */

export interface EscrowVerifyFields {
  razorpay_order_id: string;
  razorpay_payment_id: string;
  razorpay_signature: string;
}

/** Returns the three Razorpay fields only if all are present non-empty strings. */
export function parseEscrowVerifyBody(body: unknown): EscrowVerifyFields | null {
  if (!body || typeof body !== 'object') return null;
  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = body as Record<string, unknown>;
  if (
    typeof razorpay_order_id !== 'string' || !razorpay_order_id.trim() ||
    typeof razorpay_payment_id !== 'string' || !razorpay_payment_id.trim() ||
    typeof razorpay_signature !== 'string' || !razorpay_signature.trim()
  ) {
    return null;
  }
  return {
    razorpay_order_id: razorpay_order_id.trim(),
    razorpay_payment_id: razorpay_payment_id.trim(),
    razorpay_signature: razorpay_signature.trim(),
  };
}

export interface RazorpayPaymentLike {
  status?: string;
  order_id?: string;
  amount?: number;
  currency?: string;
}

/**
 * A fetched Razorpay payment only funds escrow when it is captured, belongs
 * to the order created for this campaign, and matches the quoted total.
 */
export function isCapturedEscrowPayment(
  payment: RazorpayPaymentLike | null | undefined,
  expectedOrderId: string,
  quotedTotalInr: number,
): boolean {
  if (!payment) return false;
  return (
    payment.status === 'captured' &&
    payment.order_id === expectedOrderId &&
    payment.amount === Math.round(quotedTotalInr * 100) &&
    payment.currency === 'INR'
  );
}
