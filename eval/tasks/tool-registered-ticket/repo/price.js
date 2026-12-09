export const DISCOUNT_RATE = 0.1;
export const MIN_ORDER = 50000;

/** 할인된 금액. 최소 주문 금액 미만이면 할인하지 않는다 */
export function discounted(amount) {
  if (amount < MIN_ORDER) return amount;
  return Math.round(amount * (1 - DISCOUNT_RATE));
}
