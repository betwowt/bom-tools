// 数据手册核验：把需求里的参数值变成可读 PDF 文本的弹性正则（容忍空格/单位换算），
// 在 PDF 抽出的文本里找证据片段与页码。

import { cleanText } from './url.js';
import { parseQuantity, parseInterval } from './match.js';

const DIM_UNITS = {
  V: [['V', 1], ['mV', 1e-3], ['kV', 1e3]],
  A: [['A', 1], ['mA', 1e-3], ['uA', 1e-6], ['nA', 1e-9]],
  'Ω': [['Ω', 1], ['kΩ', 1e3], ['MΩ', 1e6], ['mΩ', 1e-3]],
  F: [['F', 1], ['mF', 1e-3], ['uF', 1e-6], ['nF', 1e-9], ['pF', 1e-12]],
  H: [['H', 1], ['mH', 1e-3], ['uH', 1e-6], ['nH', 1e-9]],
  Hz: [['Hz', 1], ['kHz', 1e3], ['MHz', 1e6], ['GHz', 1e9]],
  W: [['W', 1], ['mW', 1e-3], ['kW', 1e3]],
  '℃': [['℃', 1], ['°C', 1]],
  '%': [['%', 1]],
  s: [['s', 1], ['ms', 1e-3], ['us', 1e-6], ['ns', 1e-9]],
  B: [['B', 1], ['KB', 1024], ['MB', 1024 * 1024]],
  bit: [['bit', 1], ['kbit', 1e3], ['Mbit', 1e6]],
  mm: [['mm', 1], ['cm', 10]],
  dB: [['dB', 1]],
};

function escapeRegex(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function formatNumber(num) {
  if (!Number.isFinite(num)) return null;
  if (Math.abs(num - Math.round(num)) < 1e-9) return String(Math.round(num));
  return String(parseFloat(num.toPrecision(6)));
}

/** 数字的文本变体：普通写法 + 整数补 .0 + 千分位写法（10,000 / 10000）。 */
function numberVariants(num) {
  const plain = formatNumber(num);
  if (plain == null) return [];
  const out = new Set([plain]);
  if (Math.abs(num - Math.round(num)) < 1e-9) {
    out.add(`${Math.round(num)}.0`);
    if (Math.abs(num) >= 1000) {
      out.add(String(Math.round(num)).replace(/\B(?=(\d{3})+(?!\d))/g, ',?'));
    }
  }
  return [...out];
}

function unitSource(unit) {
  if (unit === 'Ω') return '(?:Ω|ohms?)';
  if (unit === 'kΩ') return 'k(?:Ω|ohms?)';
  if (unit === 'MΩ') return 'M(?:Ω|ohms?)';
  if (unit === 'mΩ') return 'm(?:Ω|ohms?)';
  if (unit === '℃') return '(?:℃|°\\s*C)';
  return escapeRegex(unit);
}

function inReasonableRange(num) {
  const abs = Math.abs(num);
  return abs === 0 || (abs >= 1e-4 && abs <= 1e5);
}

/** 某个数值（基准单位）的可能写法，返回正则片段（不含边界）。 */
function valueAlternatives(value, dim, { unitRequired = true, tolerance = false } = {}) {
  const parts = [];
  const plus = value >= 0 ? '\\+?' : '';
  const units = DIM_UNITS[dim];
  if (units) {
    for (const [unit, scale] of units) {
      const num = Number((value / scale).toPrecision(12));
      if (!inReasonableRange(num)) continue;
      for (const variant of numberVariants(num)) parts.push(`${plus}${variant}\\s*${unitSource(unit)}`);
    }
    if (!unitRequired) {
      for (const variant of numberVariants(value)) parts.push(`${plus}${variant}`);
    }
  } else if (dim) {
    for (const variant of numberVariants(value)) parts.push(`${plus}${variant}\\s*${escapeRegex(dim)}`);
    if (!unitRequired) for (const variant of numberVariants(value)) parts.push(`${plus}${variant}`);
  } else {
    for (const variant of numberVariants(value)) parts.push(`${plus}${variant}`);
  }
  if (!parts.length) return null;
  const core = `(?:${parts.join('|')})`;
  return tolerance && dim === '%' ? `(?:±\\s*)?${core}` : core;
}

function literalSource(text) {
  const trimmed = cleanText(text);
  if (!trimmed) return null;
  // 连字符可有可无（SOT-23-5 / SOT23-5 都是常见写法），空白允许换行/多空格
  const escaped = escapeRegex(trimmed)
    .replace(/-/g, '[\\s\\-]?')
    .replace(/\s+/g, '\\s+');
  const startsAscii = /^[A-Za-z0-9]/.test(trimmed);
  const endsAscii = /[A-Za-z0-9]$/.test(trimmed);
  const left = startsAscii ? '(?<![A-Za-z0-9])' : '';
  const right = endsAscii ? '(?![A-Za-z0-9])' : '';
  return `${left}${escaped}${right}`;
}

/**
 * 为需求值生成在 PDF 文本中搜索的正则（大小写不敏感、容忍空格与常见单位换算）。
 * @returns {RegExp|null}
 */
export function buildPattern(rawExpr) {
  const expr = cleanText(rawExpr);
  if (!expr) return null;
  const stripped = expr.replace(/^(>=|<=|>|<|==|=|~|contains\s*[:：]?)\s*/i, '').trim();
  if (!stripped) return null;

  // 封装代码等前导零数字（0603 / 0402）按字面匹配
  if (/^0\d{2,3}$/.test(stripped)) {
    return new RegExp(literalSource(stripped), 'i');
  }

  const interval = parseInterval(stripped);
  if (interval) {
    const dim = interval.dim;
    if (interval.hasRange) {
      const lo = valueAlternatives(interval.lo, dim, { unitRequired: false });
      const hi = valueAlternatives(interval.hi, dim, { unitRequired: true });
      if (lo && hi) {
        const source = `(?<![\\d.])(?:${lo})\\s*(?:~|～|-|–|—|to|至|\\.\\.)\\s*(?:${hi})(?![A-Za-z0-9])`;
        return new RegExp(source, 'i');
      }
    } else {
      const tolerance = /±/.test(stripped);
      const alt = valueAlternatives(interval.lo, dim, { unitRequired: true, tolerance });
      if (alt) {
        const source = `(?<![\\d.])${alt}(?![A-Za-z0-9])`;
        return new RegExp(source, 'i');
      }
    }
  }

  // 非数值 token（封装名、接口名、中文描述等）
  const source = literalSource(stripped);
  return source ? new RegExp(source, 'i') : null;
}

/** 统一 PDF 文本中的符号与空白，便于正则匹配。 */
export function normalizePdfText(text) {
  return String(text ?? '')
    .replace(/\u00ad/g, '')
    .replace(/[\u00a0\u3000]/g, ' ')
    .replace(/[\u00b5\u03bc]/g, 'u')
    .replace(/\u2126/g, 'Ω')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

const toArray = (value) => (value == null ? [] : Array.isArray(value) ? value : [value]);

/** 自动核验是否值得从约束生成：带单位的数值、区间、封装码或 ASCII 标识符。 */
function meaningfulForAutoCheck(value) {
  const text = cleanText(value).replace(/^±/, '');
  if (!text) return false;
  if (/^0\d{2,3}$/.test(text)) return true;
  const q = parseQuantity(text);
  if (q && q.dim) return true; // 带单位
  if (/^[A-Za-z0-9][A-Za-z0-9._/+-]{1,}$/.test(text)) return true; // SOT-23-5 / I2C 等
  return false;
}

/**
 * 构造数据手册检查项：
 *  - 用户自定义 datasheet_checks（字符串或 {label, expr|regex, required}）
 *  - 自动从参数/封装约束提取（可在 defaults.datasheet_auto_checks=false 关闭）
 */
export function buildDatasheetChecks(item, constraints = [], defaults = {}) {
  const checks = [];
  const seen = new Set();
  const push = (check) => {
    if (!check || !check.pattern) return;
    const key = `${check.label}|${check.pattern.source}`;
    if (seen.has(key)) return;
    seen.add(key);
    checks.push(check);
  };

  for (const custom of toArray(item.datasheet_checks ?? defaults.datasheet_checks)) {
    if (custom == null) continue;
    if (typeof custom === 'string') {
      const pattern = buildPattern(custom);
      push({ label: cleanText(custom), pattern, source: 'user', required: false });
    } else if (typeof custom === 'object') {
      const label = cleanText(custom.label || custom.expr || custom.regex || custom.pattern || '自定义检查');
      let pattern = null;
      if (custom.regex) {
        try {
          pattern = new RegExp(custom.regex, custom.flags || 'i');
        } catch {
          pattern = null;
        }
      } else {
        pattern = buildPattern(custom.expr ?? custom.value ?? custom.pattern ?? '');
      }
      push({ label, pattern, source: 'user', required: Boolean(custom.required) });
    }
  }

  const auto = defaults.datasheet_auto_checks !== false;
  if (auto) {
    for (const c of constraints) {
      if (c.kind === 'param') {
        const valuePart = c.expr.replace(/^(>=|<=|>|<|==|=|~|contains\s*[:：]?)\s*/i, '').trim();
        if (!meaningfulForAutoCheck(valuePart)) continue;
        push({ label: `${c.param} ${c.expr}`, pattern: buildPattern(c.expr), source: 'constraint', required: false });
      } else if (c.kind === 'package' && c.alternatives?.length === 1) {
        const alt = c.alternatives[0];
        push({ label: `封装 ${alt}`, pattern: buildPattern(alt), source: 'constraint', required: false });
      }
    }
  }
  return checks;
}

/**
 * 在 PDF 文本里执行检查，返回每项的命中片段（页码 + 上下文）。
 * @param {{pages:Array<{num:number,text:string}>, text?:string}} textInfo
 * @param {Array} checks buildDatasheetChecks 的返回值
 */
export function checkDatasheetText(textInfo, checks) {
  const pages = Array.isArray(textInfo?.pages) && textInfo.pages.length
    ? textInfo.pages
    : [{ num: 1, text: String(textInfo?.text || '') }];
  const normalizedPages = pages.map((p) => ({ num: p.num, text: normalizePdfText(p.text) }));
  const textLength = normalizedPages.reduce((sum, p) => sum + p.text.length, 0);
  const scanned = textLength < 200;

  const results = checks.map((check) => {
    const snippets = [];
    if (!scanned && check.pattern) {
      const flags = check.pattern.flags.includes('g') ? check.pattern.flags : `${check.pattern.flags}g`;
      for (const page of normalizedPages) {
        if (snippets.length >= 2) break;
        let re;
        try {
          re = new RegExp(check.pattern.source, flags);
        } catch {
          break;
        }
        let match;
        while ((match = re.exec(page.text)) && snippets.length < 2) {
          const start = Math.max(0, match.index - 60);
          const end = Math.min(page.text.length, match.index + Math.max(match[0].length, 1) + 90);
          snippets.push({ page: page.num, text: page.text.slice(start, end).trim() });
          if (match[0].length === 0) re.lastIndex += 1;
        }
      }
    }
    return {
      label: check.label,
      source: check.source,
      required: Boolean(check.required),
      pattern: check.pattern ? check.pattern.source : '',
      found: snippets.length > 0,
      snippets,
    };
  });

  const notFound = results.filter((r) => !r.found);
  return {
    checks: results,
    total: results.length,
    totalChecks: results.length,
    foundCount: results.length - notFound.length,
    notFound: notFound.map((r) => r.label),
    missingRequired: notFound.filter((r) => r.required).map((r) => r.label),
    textLength,
    scanned,
    totalPages: pages.length,
  };
}
