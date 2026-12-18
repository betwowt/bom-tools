// 把浏览器里抽到的原始 JSON 规范化为统一结构：库存、价格梯度、标签、起订量。

const clean = (value) =>
  String(value ?? '')
    .replace(/[\u200b\u200c\u200d\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

const STOCK_MULTIPLIERS = {
  '': 1,
  k: 1e3,
  kk: 1e6,
  m: 1e6,
  w: 1e4,
  '万': 1e4,
  '亿': 1e8,
};

/**
 * 把立创的库存文本转成数字：
 * "14K+" → 14000（近似下界），"2KK+" → 2000000，"50" → 50（精确），"1.2M+" → 1200000。
 * @returns {{value:number, approx:boolean, text:string}|null}
 */
export function parseStock(text) {
  const raw = clean(text).replace(/,/g, '');
  if (!raw) return null;
  const m = raw.match(/^(\d+(?:\.\d+)?)\s*(kk|k|m|w|万|亿)?\s*(\+)?$/i);
  if (!m) return null;
  const suffix = (m[2] || '').toLowerCase();
  const mult = STOCK_MULTIPLIERS[suffix] ?? 1;
  const value = Math.round(parseFloat(m[1]) * mult);
  return { value, approx: Boolean(suffix || m[3]), text: clean(text) };
}

/** 统一价格梯度：[{minQty, price, originalPrice?}]，按 minQty 升序、过滤非法项。 */
export function normalizePrices(prices) {
  if (!Array.isArray(prices)) return [];
  const out = [];
  for (const tier of prices) {
    if (!tier || typeof tier !== 'object') continue;
    const minQty = Number(tier.minQty);
    const price = Number(tier.price);
    if (!Number.isFinite(minQty) || minQty <= 0 || !Number.isFinite(price) || price < 0) continue;
    const item = { minQty: Math.round(minQty), price };
    if (Number.isFinite(Number(tier.originalPrice))) item.originalPrice = Number(tier.originalPrice);
    out.push(item);
  }
  out.sort((a, b) => a.minQty - b.minQty);
  return out;
}

function uniqueStrings(list) {
  const seen = new Set();
  const out = [];
  for (const value of list || []) {
    const text = clean(value);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

function normalizeSpecs(specs) {
  const out = {};
  if (!specs || typeof specs !== 'object') return out;
  for (const [key, value] of Object.entries(specs)) {
    const k = clean(key);
    const v = clean(value);
    if (k && v && k !== '编号' && k !== '品牌' && k !== '封装' && k !== '类目' && k !== '现货') out[k] = v;
  }
  return out;
}

export function normalizeRow(raw) {
  const stockText = clean(raw.stockText);
  const stockInfo = parseStock(stockText);
  const prices = normalizePrices(raw.prices);
  const moq = Number.isFinite(Number(raw.moq)) && Number(raw.moq) > 0 ? Math.round(Number(raw.moq)) : prices[0]?.minQty ?? null;
  return {
    code: clean(raw.code).toUpperCase(),
    model: clean(raw.model),
    url: clean(raw.url),
    brand: clean(raw.brand),
    packageName: clean(raw.packageName).replace(/\s+/g, ''),
    category: clean(raw.category),
    description: clean(raw.description),
    specs: normalizeSpecs(raw.specs),
    prices,
    moq,
    stock: stockInfo ? stockInfo.value : null,
    stockApprox: stockInfo ? stockInfo.approx : false,
    stockText,
    packText: clean(raw.packText),
    tags: uniqueStrings(raw.tags),
    datasheet: clean(raw.datasheet),
    verified: Boolean(raw.verified),
    source: raw.source || 'search',
  };
}

export function normalizeSearchPayload(payload) {
  const rawRows = Array.isArray(payload?.rows) ? payload.rows : [];
  return {
    url: clean(payload?.url),
    title: clean(payload?.title),
    totalText: clean(payload?.totalText),
    captcha: Boolean(payload?.captcha),
    rows: rawRows.map((row) => normalizeRow({ ...row, source: 'search' })),
  };
}

export function normalizeDetailPayload(payload) {
  const stockValue = Number(payload?.stock);
  const row = normalizeRow({
    ...payload,
    stockText: clean(payload?.stockText) || (Number.isFinite(stockValue) ? String(stockValue) : ''),
    source: 'detail',
    verified: true,
  });
  // 详情页的库存数字来自 JSON-LD / 页面“现货：”文本，是精确值
  if (Number.isFinite(stockValue) && stockValue >= 0) {
    row.stock = stockValue;
    row.stockApprox = false;
  }
  row.ldPrice = Number.isFinite(Number(payload?.ldPrice)) ? Number(payload.ldPrice) : null;
  row.availability = clean(payload?.availability);
  return row;
}

/**
 * 同一编号可能出现多次（普通商品卡片 + 立推卡片），保留信息最全的一张。
 */
export function dedupeRows(rows) {
  const byCode = new Map();
  for (const row of rows) {
    const key = row.code || `${row.model}|${row.url}`;
    const prev = byCode.get(key);
    if (!prev) {
      byCode.set(key, { ...row, tags: [...row.tags] });
      continue;
    }
    const prevScore = (prev.url ? 2 : 0) + (prev.prices.length ? 2 : 0) + (prev.stock > 0 ? 1 : 0) + (prev.tags.includes('立推') ? -1 : 0);
    const nextScore = (row.url ? 2 : 0) + (row.prices.length ? 2 : 0) + (row.stock > 0 ? 1 : 0) + (row.tags.includes('立推') ? -1 : 0);
    const winner = nextScore > prevScore ? row : prev;
    const loser = winner === row ? prev : row;
    winner.tags = uniqueStrings([...(winner.tags || []), ...(loser.tags || [])]);
    winner.moq = winner.moq ?? loser.moq;
    byCode.set(key, winner);
  }
  return [...byCode.values()];
}

/**
 * 求 qty 数量下的单价：
 * - 起订量 orderQty = max(qty, moq, 价格表首档起订数)
 * - 单价取满足 minQty <= orderQty 的最高档
 * @returns {{unitPrice:number|null, tier:object|null, orderQty:number, requestedQty:number}}
 */
export function unitPriceAt(prices, qty, moq = null) {
  const requestedQty = Math.max(1, Math.round(Number(qty) || 1));
  const tiers = normalizePrices(prices);
  if (!tiers.length) return { unitPrice: null, tier: null, orderQty: requestedQty, requestedQty };
  const firstQty = tiers[0].minQty || 1;
  const minMoq = Number.isFinite(Number(moq)) && Number(moq) > 0 ? Number(moq) : 1;
  const orderQty = Math.max(requestedQty, minMoq, firstQty);
  let tier = tiers[0];
  for (const candidate of tiers) {
    if (candidate.minQty <= orderQty) tier = candidate;
    else break;
  }
  return { unitPrice: tier.price, tier, orderQty, requestedQty };
}

/** 计算候选在该数量下的价格与评分所需的标准化单价。 */
export function priceInfoFor(candidate, qty) {
  return unitPriceAt(candidate.prices, qty, candidate.moq);
}
