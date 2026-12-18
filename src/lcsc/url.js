// 立创商城 URL 构造（搜索页、详情页）。

export const SEARCH_BASE = 'https://so.szlcsc.com/global.html';
export const ITEM_HOST = 'https://item.szlcsc.com';

export function cleanText(value) {
  return String(value ?? '')
    .replace(/[\u200b\u200c\u200d\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function searchUrl(query, page = 1) {
  const url = new URL(SEARCH_BASE);
  url.searchParams.set('k', String(query));
  if (Number(page) > 1) url.searchParams.set('page', String(page));
  return url.toString();
}

// 已知商品在 item.szlcsc.com 的详情页地址（搜索结果会带上）
export function isItemUrl(url) {
  return /item\.szlcsc\.com\/\d+\.html/.test(String(url || ''));
}

export function isLcscCode(value) {
  return /^C[1-9]\d{0,9}$/i.test(String(value || '').trim());
}
