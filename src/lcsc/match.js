// 参数/约束解析、比较与候选评分。
// 约束表达式示例：
//   "3.3V"          等于（区间参数时表示落在区间内）
//   ">=500mA"       参数上限不低于 500mA（即器件能力至少 500mA）
//   "<=5.5V"        参数上限不高于 5.5V
//   "-40℃~85℃"     区间参数覆盖该区间
//   "过流保护"       非数值参数按包含匹配（忽略大小写/空白）
//   "±1%"           容差与百分比数值比较

import { cleanText } from './url.js';
import { parseStock, priceInfoFor } from './parse.js';

const UNIT_ALIASES = new Map([
  ['V', ['V', 1]], ['mV', ['V', 1e-3]], ['kV', ['V', 1e3]],
  ['A', ['A', 1]], ['mA', ['A', 1e-3]], ['uA', ['A', 1e-6]], ['nA', ['A', 1e-9]],
  ['Ω', ['Ω', 1]], ['ohm', ['Ω', 1]], ['mΩ', ['Ω', 1e-3]], ['kΩ', ['Ω', 1e3]], ['MΩ', ['Ω', 1e6]],
  ['kohm', ['Ω', 1e3]], ['Mohm', ['Ω', 1e6]],
  ['F', ['F', 1]], ['mF', ['F', 1e-3]], ['uF', ['F', 1e-6]], ['nF', ['F', 1e-9]], ['pF', ['F', 1e-12]],
  ['H', ['H', 1]], ['mH', ['H', 1e-3]], ['uH', ['H', 1e-6]], ['nH', ['H', 1e-9]],
  ['Hz', ['Hz', 1]], ['kHz', ['Hz', 1e3]], ['MHz', ['Hz', 1e6]], ['GHz', ['Hz', 1e9]],
  ['W', ['W', 1]], ['mW', ['W', 1e-3]], ['kW', ['W', 1e3]],
  ['℃', ['℃', 1]], ['°C', ['℃', 1]],
  ['%', ['%', 1]],
  ['s', ['s', 1]], ['ms', ['s', 1e-3]], ['us', ['s', 1e-6]], ['ns', ['s', 1e-9]],
  ['KB', ['B', 1024]], ['MB', ['B', 1024 * 1024]], ['GB', ['B', 1024 * 1024 * 1024]],
  ['B', ['B', 1]], ['bit', ['bit', 1]], ['Bit', ['bit', 1]], ['kbit', ['bit', 1e3]], ['Kbit', ['bit', 1e3]], ['Mbit', ['bit', 1e6]],
  ['dB', ['dB', 1]],
  ['mm', ['mm', 1]], ['cm', ['mm', 10]], ['um', ['mm', 1e-3]],
  ['pcs', ['pcs', 1]],
]);

// 大小写不敏感的兜底（只收无冲突的别名）
const LOWER_UNIT_ALIASES = new Map();
for (const [unit, spec] of UNIT_ALIASES) {
  const key = unit.toLowerCase().replace(/ω/g, 'ω');
  if (!LOWER_UNIT_ALIASES.has(key)) LOWER_UNIT_ALIASES.set(key, spec);
}

function normalizeUnitText(text) {
  return String(text ?? '')
    .replace(/[\u00b5\u03bc]/g, 'u') // µ / μ → u
    .replace(/Ω/g, 'Ω')
    .replace(/ω/g, 'ω');
}

/**
 * 解析带单位的数值："3.3V" / "500mA" / "10kΩ" / "±1%" / "-40℃" / "100mV@(100mA)"。
 * @returns {{value:number, num:number, unit:string, dim:string}|null}
 */
export function parseQuantity(input) {
  if (input == null) return null;
  const rawText = cleanText(input);
  if (/[~～至]/.test(rawText)) return null; // 区间交给 parseInterval
  let text = normalizeUnitText(rawText).replace(/^±/, '');
  const m = text.match(/^([+-]?\d+(?:\.\d+)?)\s*([A-Za-zµμΩω°℃%]*)/);
  if (!m) return null;
  const num = parseFloat(m[1]);
  if (!Number.isFinite(num)) return null;
  const unitRaw = m[2] || '';
  let spec = UNIT_ALIASES.get(unitRaw) || UNIT_ALIASES.get(normalizeUnitText(unitRaw));
  if (!spec) {
    const lower = normalizeUnitText(unitRaw).toLowerCase();
    if (lower === 'ω') spec = ['Ω', 1];
    else if (lower === 'kω') spec = ['Ω', 1e3];
    else if (lower === 'mω') spec = ['Ω', 1e-3];
    else if (lower === '°c') spec = ['℃', 1];
    else spec = LOWER_UNIT_ALIASES.get(lower) || null;
  }
  if (!spec) {
    // 未知单位：按不区分的单位字符串处理（数值不缩放）
    const dim = normalizeUnitText(unitRaw).toLowerCase();
    return { value: num, num, unit: unitRaw, dim };
  }
  const [dim, scale] = spec;
  return { value: num * scale, num, unit: unitRaw, dim };
}

function nearlyEqual(a, b) {
  const scale = Math.max(Math.abs(a), Math.abs(b), 1e-12);
  return Math.abs(a - b) <= 1e-6 * scale;
}

/**
 * 解析单值或区间："3.3V" → {lo:3.3, hi:3.3, hasRange:false}
 * "2.0至3.6V" / "-40℃~+85℃" → {lo, hi, hasRange:true}
 */
export function parseInterval(expr) {
  const text = normalizeUnitText(cleanText(expr));
  const parts = text.split(/\s*(?:~|～|至)\s*/);
  if (parts.length === 2) {
    const left = parseQuantity(parts[0]);
    const right = parseQuantity(parts[1]);
    if (left && right) {
      if (left.dim && right.dim && left.dim !== right.dim) return null;
      let lo = left.value;
      let hi = right.value;
      // 如 "2.0至3.6V"：左侧无单位时与右侧同单位（已按比例 1 解析，无需换算）
      if (lo > hi) [lo, hi] = [hi, lo];
      return { lo, hi, dim: left.dim || right.dim || '', hasRange: true };
    }
  }
  const single = parseQuantity(text);
  if (!single) return null;
  return { lo: single.value, hi: single.value, dim: single.dim, hasRange: false };
}

function normText(value) {
  return cleanText(value)
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/±/g, '')
    .replace(/[（]/g, '(')
    .replace(/[）]/g, ')');
}

/**
 * 判断实际参数值是否满足约束表达式。
 * @returns {{ok:boolean, status:'pass'|'fail'|'unknown', reason:string}}
 */
export function checkConstraint(actualRaw, exprRaw) {
  const actual = cleanText(actualRaw);
  const expr = cleanText(exprRaw);
  if (!actual || actual === '-') {
    return { ok: false, status: 'unknown', reason: `页面未给出参数值（要求 ${expr}）` };
  }
  if (!expr) return { ok: true, status: 'pass', reason: '未指定约束' };

  const opMatch = expr.match(/^(>=|<=|>|<|==|=|~|contains\s*[:：]?)\s*(.+)$/i);
  let op = '=';
  let rhs = expr;
  if (opMatch) {
    op = opMatch[1].toLowerCase();
    rhs = opMatch[2].trim();
    if (op === '==') op = '=';
    if (op.startsWith('contains')) op = '=';
  }

  const actualInterval = parseInterval(actual);
  const reqInterval = parseInterval(rhs);
  if (actualInterval && reqInterval) {
    if (actualInterval.dim && reqInterval.dim && actualInterval.dim !== reqInterval.dim) {
      // 数值但单位类别不同，退化为文本相等判断（例如 "5V" vs "5"）
      const ok = normText(actual) === normText(rhs);
      return { ok, status: ok ? 'pass' : 'fail', reason: ok ? '文本相同' : `${actual} 与 ${expr} 单位不一致` };
    }
    let ok = false;
    switch (op) {
      case '=':
      case '~':
        if (reqInterval.hasRange) {
          ok = actualInterval.lo <= reqInterval.lo + Math.abs(reqInterval.lo) * 1e-6 &&
            actualInterval.hi >= reqInterval.hi - Math.abs(reqInterval.hi) * 1e-6 ||
            nearlyEqual(actualInterval.lo, reqInterval.lo) && nearlyEqual(actualInterval.hi, reqInterval.hi);
        } else {
          ok = actualInterval.lo - Math.abs(reqInterval.lo) * 1e-6 <= reqInterval.lo + 1e-12 &&
            reqInterval.lo <= actualInterval.hi + Math.abs(actualInterval.hi) * 1e-6 + 1e-12;
        }
        break;
      case '>=':
        ok = actualInterval.hi >= reqInterval.hi - Math.abs(reqInterval.hi) * 1e-6;
        break;
      case '>':
        ok = actualInterval.hi > reqInterval.hi && !nearlyEqual(actualInterval.hi, reqInterval.hi);
        break;
      case '<=':
        ok = actualInterval.hi <= reqInterval.hi + Math.abs(reqInterval.hi) * 1e-6;
        break;
      case '<':
        ok = actualInterval.hi < reqInterval.hi && !nearlyEqual(actualInterval.hi, reqInterval.hi);
        break;
      default:
        ok = false;
    }
    return { ok, status: ok ? 'pass' : 'fail', reason: ok ? '满足' : `${actual} 不满足 ${expr}` };
  }

  // 非数值（或数值解析失败）：等值/包含
  if (op === '=' || op === '~') {
    const a = normText(actual);
    const b = normText(rhs);
    const ok = a === b || a.includes(b);
    return { ok, status: ok ? 'pass' : 'fail', reason: ok ? '满足' : `${actual} 不匹配 ${expr}` };
  }
  return { ok: false, status: 'fail', reason: `${actual} 无法按数值比较 ${expr}` };
}

function toArray(value) {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

function normKey(value) {
  return cleanText(value)
    .toLowerCase()
    .replace(/[\s]+/g, '')
    .replace(/[×]/g, 'x')
    .replace(/[（]/g, '(')
    .replace(/[）]/g, ')');
}

export function brandMatches(actualBrand, wanted) {
  const brand = normKey(actualBrand);
  const want = normKey(wanted);
  return Boolean(brand && want && brand.includes(want));
}

export function packageMatches(actualPackage, wanted) {
  const pkg = normKey(actualPackage).replace(/[()]/g, '');
  const want = normKey(wanted).replace(/[()]/g, '');
  return Boolean(pkg && want && pkg.includes(want));
}

export function hasTag(candidate, rawTag) {
  const tag = cleanText(rawTag);
  if (!tag) return false;
  const tags = candidate.tags || [];
  if (tag === '立创现货' || tag === '现货') return Number(candidate.stock) > 0;
  if (tag === 'SMT基础库') return tags.includes('基础库');
  if (tag === 'SMT扩展库') return tags.includes('扩展库');
  if (tag === '数据手册') return tags.includes('数据手册') || Boolean(candidate.datasheet);
  const want = normKey(tag);
  return tags.some((t) => normKey(t) === want || normKey(t).includes(want));
}

const SPEC_FIELDS = {
  '封装': (c) => c.packageName,
  '品牌': (c) => c.brand,
  '类目': (c) => c.category,
  '型号': (c) => c.model,
  '编号': (c) => c.code,
  '商品封装': (c) => c.packageName,
  '商品目录': (c) => c.category,
};

export function lookupSpec(candidate, param) {
  const key = cleanText(param);
  const specs = candidate.specs || {};
  if (Object.prototype.hasOwnProperty.call(specs, key)) return specs[key];
  if (SPEC_FIELDS[key]) return SPEC_FIELDS[key](candidate) || '';
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(specs)) {
    if (k.toLowerCase() === lower) return v;
  }
  return '';
}

/** 把需求项转成约束列表（与默认值合并）。 */
export function collectConstraints(item, defaults = {}) {
  const constraints = [];
  const params = item.params && typeof item.params === 'object' ? item.params : {};
  for (const [param, rawExpr] of Object.entries(params)) {
    for (const expr of toArray(rawExpr)) {
      const e = cleanText(expr);
      if (e) constraints.push({ kind: 'param', param: cleanText(param), expr: e });
    }
  }
  const anyOf = (kind, values) => {
    const list = toArray(values).map(cleanText).filter(Boolean);
    if (list.length) constraints.push({ kind, alternatives: list });
  };
  anyOf('package', item.package ?? item.packages);
  anyOf('category', item.category ?? item.categories);
  anyOf('brand', item.brand ?? item.brands);

  for (const tag of toArray(item.require_tags ?? item.requireTags)) {
    const t = cleanText(tag);
    if (t) constraints.push({ kind: 'tag', expr: t });
  }

  const stockMin = item.stock_min ?? defaults.stock_min;
  if (stockMin != null && Number.isFinite(Number(stockMin))) {
    constraints.push({ kind: 'stock_min', value: Number(stockMin) });
  }
  const maxUnit = item.max_unit_price ?? item.maxUnitPrice ?? defaults.max_unit_price;
  if (maxUnit != null && Number.isFinite(Number(maxUnit))) {
    constraints.push({ kind: 'max_unit_price', value: Number(maxUnit) });
  }
  const moqMax = item.moq_max ?? item.moqMax;
  if (moqMax != null && Number.isFinite(Number(moqMax))) {
    constraints.push({ kind: 'moq_max', value: Number(moqMax) });
  }
  for (const kw of [...toArray(defaults.exclude_keywords), ...toArray(item.exclude_keywords)]) {
    const k = cleanText(kw);
    if (k) constraints.push({ kind: 'exclude_keyword', expr: k });
  }
  for (const b of [...toArray(defaults.exclude_brands), ...toArray(item.exclude_brands)]) {
    const k = cleanText(b);
    if (k) constraints.push({ kind: 'exclude_brand', expr: k });
  }
  return constraints;
}

export function describeConstraint(c) {
  switch (c.kind) {
    case 'param': return `${c.param} ${c.expr}`;
    case 'package': return `封装 ∈ ${c.alternatives.join(' / ')}`;
    case 'category': return `类目 ∈ ${c.alternatives.join(' / ')}`;
    case 'brand': return `品牌 ∈ ${c.alternatives.join(' / ')}`;
    case 'tag': return `要求标签 ${c.expr}`;
    case 'stock_min': return `库存 ≥ ${c.value}`;
    case 'max_unit_price': return `单价 ≤ ￥${c.value}`;
    case 'moq_max': return `起订量 ≤ ${c.value}`;
    case 'exclude_keyword': return `排除关键词 ${c.expr}`;
    case 'exclude_brand': return `排除品牌 ${c.expr}`;
    default: return c.kind;
  }
}

/**
 * 按约束检查候选。strict=true 用于已核验详情（缺失参数视为不满足）。
 * @returns {{ok:boolean, checks:Array, failed:Array, unknown:Array, pricing:object}}
 */
export function evaluateCandidate(candidate, constraints, opts = {}) {
  const { qty = 1, strict = false } = opts;
  const pricing = priceInfoFor(candidate, qty);
  const checks = [];
  const failed = [];
  const unknown = [];
  const push = (constraint, status, actual, reason) => {
    const check = {
      kind: constraint.kind,
      label: describeConstraint(constraint),
      expected: constraint.expr ?? (constraint.alternatives ? constraint.alternatives.join(' | ') : constraint.value),
      actual: actual ?? '',
      status,
      reason: reason || '',
    };
    checks.push(check);
    if (status === 'fail') failed.push(check);
    else if (status === 'unknown') unknown.push(check);
  };

  for (const c of constraints) {
    switch (c.kind) {
      case 'param': {
        const actual = lookupSpec(candidate, c.param);
        const result = checkConstraint(actual, c.expr);
        if (result.status === 'unknown') push(c, 'unknown', actual || '—', result.reason);
        else push(c, result.status, actual, result.reason);
        break;
      }
      case 'package': {
        if (!candidate.packageName) {
          push(c, 'unknown', '—', '页面未给出封装');
          break;
        }
        const ok = c.alternatives.some((alt) => packageMatches(candidate.packageName, alt));
        push(c, ok ? 'pass' : 'fail', candidate.packageName, ok ? '满足' : `封装 ${candidate.packageName} 不在允许列表`);
        break;
      }
      case 'category': {
        if (!candidate.category) {
          push(c, 'unknown', '—', '页面未给出类目');
          break;
        }
        const cat = normKey(candidate.category);
        const ok = c.alternatives.some((alt) => cat.includes(normKey(alt)));
        push(c, ok ? 'pass' : 'fail', candidate.category, ok ? '满足' : `类目 ${candidate.category} 不匹配`);
        break;
      }
      case 'brand': {
        if (!candidate.brand) {
          push(c, 'unknown', '—', '页面未给出品牌');
          break;
        }
        const ok = c.alternatives.some((alt) => brandMatches(candidate.brand, alt));
        push(c, ok ? 'pass' : 'fail', candidate.brand, ok ? '满足' : `品牌 ${candidate.brand} 不匹配`);
        break;
      }
      case 'tag': {
        const ok = hasTag(candidate, c.expr);
        push(c, ok ? 'pass' : 'fail', (candidate.tags || []).join('、') || '—', ok ? '满足' : `缺少 ${c.expr}`);
        break;
      }
      case 'stock_min': {
        const stock = Number(candidate.stock);
        if (candidate.stock == null || !Number.isFinite(stock)) {
          push(c, 'unknown', candidate.stockText || '—', '页面未给出库存');
          break;
        }
        const ok = stock >= c.value;
        const approxNote = candidate.stockApprox ? '（近似下界）' : '';
        push(c, ok ? 'pass' : 'fail', `${candidate.stockText || stock}${approxNote}`, ok ? '满足' : `库存 ${candidate.stockText || stock} 低于 ${c.value}`);
        break;
      }
      case 'max_unit_price': {
        if (pricing.unitPrice == null) {
          push(c, 'unknown', '—', '页面未给出价格');
          break;
        }
        const ok = pricing.unitPrice <= c.value + 1e-9;
        push(c, ok ? 'pass' : 'fail', `￥${pricing.unitPrice}（${pricing.orderQty} 个档）`, ok ? '满足' : `单价 ￥${pricing.unitPrice} 高于 ￥${c.value}`);
        break;
      }
      case 'moq_max': {
        if (candidate.moq == null) {
          push(c, 'unknown', '—', '页面未给出起订量');
          break;
        }
        const ok = candidate.moq <= c.value;
        push(c, ok ? 'pass' : 'fail', `${candidate.moq}`, ok ? '满足' : `起订量 ${candidate.moq} 高于 ${c.value}`);
        break;
      }
      case 'exclude_keyword': {
        const hay = [candidate.model, candidate.brand, candidate.packageName, candidate.category, candidate.description, ...Object.values(candidate.specs || {})]
          .join(' ')
          .toLowerCase();
        const hit = hay.includes(c.expr.toLowerCase());
        push(c, hit ? 'fail' : 'pass', hit ? `包含 ${c.expr}` : '未包含', hit ? '命中排除词' : '满足');
        break;
      }
      case 'exclude_brand': {
        const hit = brandMatches(candidate.brand, c.expr);
        push(c, hit ? 'fail' : 'pass', candidate.brand || '—', hit ? `命中排除品牌 ${c.expr}` : '满足');
        break;
      }
      default:
        break;
    }
  }

  // 搜索卡片缺少的参数记为“待核验”；详情页核验时 unknown 视为不通过
  const effectiveFailed = strict
    ? [...failed, ...unknown.map((u) => ({ ...u, status: 'fail', reason: `无法确认：${u.reason}` }))]
    : failed;
  return {
    ok: effectiveFailed.length === 0,
    strictOk: failed.length === 0 && unknown.length === 0,
    checks,
    failed: strict ? effectiveFailed : failed,
    unknown,
    pricing,
  };
}

/** 把查询拆成用于相关度打分的词。 */
export function tokenizeQuery(query) {
  return [...new Set(cleanText(query).toLowerCase().split(/[\s,;，；]+/).map((t) => t.trim()).filter(Boolean))];
}

/**
 * 候选评分（不含价格项，价格分数在候选池确定后加）。
 * ctx: { query, preferTags, preferBrands, unknownCount }
 */
export function scoreCandidate(candidate, ctx = {}) {
  const { query = '', preferTags = [], preferBrands = [], unknownCount = 0, datasheetInfo = null } = ctx;
  let score = 0;
  const reasons = [];

  const model = cleanText(candidate.model).toLowerCase();
  const specsHay = Object.entries(candidate.specs || {}).map(([k, v]) => `${k}:${v}`).join(' ').toLowerCase();
  const catHay = `${candidate.category || ''} ${candidate.packageName || ''}`.toLowerCase();
  const descHay = `${candidate.description || ''} ${candidate.brand || ''}`.toLowerCase();

  let relevance = 0;
  const hits = [];
  for (const token of tokenizeQuery(query)) {
    let hit = 0;
    if (model.includes(token)) hit = 6;
    else if (specsHay.includes(token)) hit = 4;
    else if (catHay.includes(token)) hit = 2;
    else if (descHay.includes(token)) hit = 2;
    if (hit) hits.push(token);
    relevance += hit;
  }
  relevance = Math.min(relevance, 30);
  if (relevance > 0) {
    score += relevance;
    reasons.push(`关键词命中 ${hits.join('、')} +${relevance}`);
  }

  const tagWeights = { '基础库': 12, '立创现货': 6, '现货': 6, 'RoHS': 3, '数据手册': 2, 'SMT补贴': 1 };
  for (const tag of preferTags) {
    if (!hasTag(candidate, tag)) continue;
    const weight = tagWeights[tag] ?? 3;
    score += weight;
    reasons.push(`偏好 ${tag} +${weight}`);
  }
  for (const brand of preferBrands) {
    if (!brandMatches(candidate.brand, brand)) continue;
    score += 10;
    reasons.push(`偏好品牌 ${brand} +10`);
  }

  const stock = Number(candidate.stock || 0);
  if (stock > 0) score += Math.min(12, Math.log10(1 + stock) * 2.4);

  if (unknownCount > 0) score -= Math.min(6, unknownCount);

  if (datasheetInfo) {
    if (datasheetInfo.ok) {
      score += 2;
      reasons.push('数据手册已下载 +2');
    }
    if (datasheetInfo.foundCount > 0) {
      const bonus = Math.min(6, datasheetInfo.foundCount * 1.5);
      score += bonus;
      reasons.push(`数据手册命中 ${datasheetInfo.foundCount}/${datasheetInfo.totalChecks} 项 +${bonus.toFixed(1)}`);
    }
    if (datasheetInfo.missingRequired?.length) {
      score -= 10;
      reasons.push('数据手册缺少必检项 -10');
    }
  }

  return { score: Math.round(score * 100) / 100, reasons };
}

/** 在候选池内追加价格分（按本项下单总价：单价 × 下单量，越便宜越高，最便宜 +15）并返回最终排序。 */
export function rankPool(pool, ctx = {}) {
  const priced = pool.map((entry) => {
    const candidate = entry.candidate || entry;
    const pricing = entry.pricing || priceInfoFor(candidate, ctx.qty || 1);
    const cost = pricing.unitPrice != null && Number.isFinite(pricing.unitPrice) ? pricing.unitPrice * pricing.orderQty : null;
    return { entry, price: pricing.unitPrice, cost };
  });
  const validCosts = priced.map((p) => p.cost).filter((c) => Number.isFinite(c) && c >= 0);
  const costMin = validCosts.length ? Math.min(...validCosts) : null;

  const ranked = priced.map(({ entry, price, cost }) => {
    const candidate = entry.candidate || entry;
    const base = entry.scoreInfo || scoreCandidate(candidate, { ...ctx, unknownCount: entry.unknown?.length || 0 });
    let score = base.score;
    const reasons = [...base.reasons];
    if (cost != null) {
      if (cost <= 0) {
        score += 15;
        reasons.push('本项总价 +15');
      } else if (costMin != null && costMin >= 0) {
        const bonus = 15 * Math.min(1, costMin / cost);
        score += bonus;
        if (bonus >= 0.5) reasons.push(`本项总价有优势 +${bonus.toFixed(1)}`);
      }
    }
    return { ...entry, baseScore: base.score, score: Math.round(score * 100) / 100, scoreReasons: reasons, pricing: entry.pricing, price, cost };
  });

  ranked.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const aStock = Number(a.candidate?.stock ?? a.stock ?? 0);
    const bStock = Number(b.candidate?.stock ?? b.stock ?? 0);
    if (bStock !== aStock) return bStock - aStock;
    const aCost = Number(a.cost);
    const bCost = Number(b.cost);
    if (Number.isFinite(aCost) && Number.isFinite(bCost) && aCost !== bCost) return aCost - bCost;
    return String(a.candidate?.code || a.code).localeCompare(String(b.candidate?.code || b.code));
  });
  return ranked;
}

export { parseStock };
