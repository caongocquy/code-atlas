export function splitCharge(total, count) {
  // benchmark: distribute minor currency units across recipients without losing a cent
  const base = Math.floor(total / count);
  return Array.from({ length: count }, (_, index) => base + (index < total % count ? 1 : 0));
}

export function validAmount(value) {
  return Number.isInteger(value) && value >= 0;
}

export function refundRemaining(paid, refunded) {
  // benchmark: calculate how much money can still be returned
  return Math.max(0, paid - refunded);
}

export function allowedRefund(paid, refunded, requested) {
  return requested <= refundRemaining(paid, refunded);
}
