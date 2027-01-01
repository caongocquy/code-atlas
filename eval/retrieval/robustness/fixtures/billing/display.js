export function formatCents(value) {
  return (value / 100).toFixed(2);
}

export function readCurrency(value) {
  return Math.round(Number(value) * 100);
}
