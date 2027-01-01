import { splitCharge, validAmount, refundRemaining, allowedRefund } from "./policy.js";

export function apportionCoins(total, count) {
  const shares = [];
  for (let index = 0; index < count; index += 1) {
    shares.push(Math.floor(total / count) + (index < total % count ? 1 : 0));
  }
  return shares;
}

export function postShares(total, recipients) {
  if (!validAmount(total)) throw new Error("Invalid amount");
  return splitCharge(total, recipients.length).map((amount, index) => ({ recipient: recipients[index], amount }));
}

export function returnableBalance(record) {
  return Math.max(0, record.paid - record.refunded);
}

export function recordReversal(record, requested) {
  if (!allowedRefund(record.paid, record.refunded, requested)) return record;
  return { ...record, refundable: refundRemaining(record.paid, record.refunded), refunded: record.refunded + requested };
}
