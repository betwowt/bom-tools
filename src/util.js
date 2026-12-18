export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function round2(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

export function round4(value) {
  return Math.round((Number(value) + Number.EPSILON) * 10000) / 10000;
}

export function formatMoney(value) {
  if (value == null || !Number.isFinite(Number(value))) return '—';
  const num = Number(value);
  const fixed = num >= 1 ? num.toFixed(2) : num.toFixed(4);
  return `￥${fixed.replace(/\.?0+$/, (m) => (m.includes('.') ? '' : m))}`;
}

/** 单价保留原始精度（立创阶梯价常有 6 位小数），仅去掉多余的 0。 */
export function formatPrice(value) {
  if (value == null || !Number.isFinite(Number(value))) return '—';
  const s = Number(value).toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
  return `￥${s}`;
}

export function truncate(text, max = 80) {
  const s = String(text ?? '');
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}
