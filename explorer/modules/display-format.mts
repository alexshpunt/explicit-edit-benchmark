/** Percentage text with one decimal place, e.g. 0.9967 becomes "99.7%". */
export function percentText(value: number | null | undefined) {
  return value == null ? "—" : `${(value * 100).toFixed(1)}%`;
}

export function formatNumber(value: number, decimals: number) {
  return decimals ? value.toFixed(decimals) : Math.round(value).toLocaleString();
}
