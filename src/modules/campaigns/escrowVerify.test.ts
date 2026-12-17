import { parseEscrowVerifyBody, isCapturedEscrowPayment } from './escrowVerify';

describe('escrow verify validation (audit C1)', () => {
  it('rejects an empty body instead of skipping verification', () => {
    expect(parseEscrowVerifyBody({})).toBeNull();
    expect(parseEscrowVerifyBody(undefined)).toBeNull();
    expect(parseEscrowVerifyBody(null)).toBeNull();
  });

  it('rejects partial or non-string fields', () => {
    expect(parseEscrowVerifyBody({ razorpay_order_id: 'order_1' })).toBeNull();
    expect(parseEscrowVerifyBody({
      razorpay_order_id: 'order_1',
      razorpay_payment_id: 'pay_1',
      razorpay_signature: '',
    })).toBeNull();
    expect(parseEscrowVerifyBody({
      razorpay_order_id: 123,
      razorpay_payment_id: 'pay_1',
      razorpay_signature: 'sig',
    })).toBeNull();
  });

  it('accepts and trims a complete body', () => {
    expect(parseEscrowVerifyBody({
      razorpay_order_id: ' order_1 ',
      razorpay_payment_id: 'pay_1',
      razorpay_signature: 'sig',
    })).toEqual({
      razorpay_order_id: 'order_1',
      razorpay_payment_id: 'pay_1',
      razorpay_signature: 'sig',
    });
  });

  it('only funds escrow for a captured payment matching order and quote', () => {
    const payment = { status: 'captured', order_id: 'order_1', amount: 50000000, currency: 'INR' };
    expect(isCapturedEscrowPayment(payment, 'order_1', 500000)).toBe(true);
    expect(isCapturedEscrowPayment({ ...payment, status: 'authorized' }, 'order_1', 500000)).toBe(false);
    expect(isCapturedEscrowPayment(payment, 'order_other', 500000)).toBe(false);
    expect(isCapturedEscrowPayment({ ...payment, amount: 100 }, 'order_1', 500000)).toBe(false);
    expect(isCapturedEscrowPayment({ ...payment, currency: 'USD' }, 'order_1', 500000)).toBe(false);
    expect(isCapturedEscrowPayment(null, 'order_1', 500000)).toBe(false);
  });
});
