// 找料 Agent：需求 →（分类优先）搜索 → 约束筛选 → 详情核验 → 数据手册下载与核验 → 评分排序 → 选型结果。
// 每一步都留下可审计的 trace：从哪里进入、搜了什么、多少行、为何淘汰、详情/数据手册核验结果。

import fs from 'node:fs';
import path from 'node:path';
import { cleanText } from '../lcsc/url.js';
import { dedupeRows, priceInfoFor } from '../lcsc/parse.js';
import { collectConstraints, evaluateCandidate, scoreCandidate, rankPool, describeConstraint } from '../lcsc/match.js';
import { buildDatasheetChecks, checkDatasheetText } from '../lcsc/datasheet-check.js';
import { downloadDatasheet, extractPdf, datasheetUrls } from '../lcsc/datasheet.js';
import { round4 } from '../util.js';

const toArray = (value) => {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
};

const unique = (list) => [...new Set(list.map(cleanText).filter(Boolean))];

function normalizeReference(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') {
    const text = cleanText(raw);
    return text ? { query: text } : null;
  }
  if (typeof raw !== 'object') return null;
  const query = cleanText(raw.query || raw.model || raw.mpn || '');
  const code = cleanText(raw.code || raw.lcsc || '');
  if (!query && !code) return null;
  return {
    query,
    code,
    brand: cleanText(raw.brand || ''),
    package: cleanText(raw.package || ''),
  };
}

export function normalizeItem(item, index, defaults = {}) {
  if (!item || typeof item !== 'object') throw new Error(`第 ${index + 1} 个需求项格式不正确`);
  const name = cleanText(item.name || item.title || item.id || `需求 ${index + 1}`);
  const query = cleanText(item.query || item.keyword || item.search || '');
  const category = item.category ?? item.categories ?? null;
  if (!query && !category) throw new Error(`需求项「${name}」缺少 query（搜索关键词/型号）或 category（类目）`);
  const qtyRaw = Number(item.qty ?? item.quantity ?? 1);
  return {
    id: cleanText(item.id || `item-${index + 1}`),
    name,
    query,
    category,
    qty: Number.isFinite(qtyRaw) && qtyRaw > 0 ? Math.round(qtyRaw) : 1,
    params: item.params && typeof item.params === 'object' ? item.params : {},
    package: item.package ?? item.packages,
    brand: item.brand ?? item.brands,
    require_tags: item.require_tags ?? item.requireTags ?? item.tags,
    stock_min: item.stock_min ?? item.stockMin,
    max_unit_price: item.max_unit_price ?? item.maxUnitPrice,
    moq_max: item.moq_max ?? item.moqMax,
    exclude_keywords: item.exclude_keywords,
    exclude_brands: item.exclude_brands,
    prefer: item.prefer ?? item.prefer_tags ?? [],
    prefer_brands: item.prefer_brands ?? item.preferBrands ?? [],
    pages: Math.max(1, Math.min(5, Number(item.pages ?? defaults.pages ?? 1) || 1)),
    max_results: Math.max(1, Number(item.max_results ?? defaults.max_results ?? 3) || 3),
    verify: item.verify ?? defaults.verify ?? true,
    max_verify: Math.max(0, Number(item.max_verify ?? defaults.max_verify ?? 4) || 0),
    datasheet: item.datasheet,
    require_datasheet: item.require_datasheet ?? item.requireDatasheet,
    datasheet_checks: item.datasheet_checks,
    reference: normalizeReference(item.reference ?? item.original ?? item.baseline),
    note: cleanText(item.note || ''),
  };
}

export function normalizeProject(input) {
  if (!input || typeof input !== 'object') throw new Error('项目文件必须是 JSON 对象');
  const rawItems = Array.isArray(input.items) ? input.items : Array.isArray(input.requirements) ? input.requirements : null;
  if (!rawItems || !rawItems.length) throw new Error('项目文件缺少 items（需求项数组）');
  const defaults = {
    max_results: 3,
    verify: true,
    max_verify: 4,
    pages: 1,
    stock_min: null,
    prefer: [],
    prefer_brands: [],
    exclude_keywords: [],
    exclude_brands: [],
    datasheet: true,
    require_datasheet: false,
    datasheet_checks: [],
    datasheet_auto_checks: true,
    ...(input.defaults && typeof input.defaults === 'object' ? input.defaults : {}),
  };
  const items = rawItems.map((item, index) => normalizeItem(item, index, defaults));
  const seen = new Set();
  for (const item of items) {
    if (seen.has(item.id)) throw new Error(`需求项 id 重复：${item.id}`);
    seen.add(item.id);
  }
  return {
    name: cleanText(input.name || input.project || '未命名项目'),
    notes: cleanText(input.notes || ''),
    defaults,
    items,
  };
}

/** 构造搜索关键词：带分类的描述性需求拼上类目名，具体型号/料号保持原样（用类目约束过滤）。 */
export function buildSearchQuery(query, categories = []) {
  if (!categories.length) return query;
  const cat = categories[0];
  if (!query) return cat;
  if (query.toLowerCase().includes(cat.toLowerCase())) return query;
  const looksLikeModel = !/\s/.test(query) && /[A-Za-z]/.test(query) && /\d/.test(query);
  if (looksLikeModel) return query;
  return `${cat} ${query}`;
}

function compactCheck(check) {
  return { label: check.label, status: check.status, expected: check.expected, actual: check.actual, reason: check.reason };
}

function mergeCandidate(row, detail) {
  return {
    ...row,
    url: row.url || detail.url,
    detailUrl: detail.url || row.url,
    code: detail.code || row.code,
    model: detail.model || row.model,
    brand: detail.brand || row.brand,
    packageName: detail.packageName || row.packageName,
    category: detail.category || row.category,
    description: detail.description || row.description,
    specs: { ...row.specs, ...detail.specs },
    prices: detail.prices.length ? detail.prices : row.prices,
    moq: detail.moq ?? row.moq,
    stock: detail.stock != null ? detail.stock : row.stock,
    stockApprox: detail.stock != null ? false : row.stockApprox,
    stockText: detail.stockText || row.stockText,
    packText: detail.packText || row.packText,
    tags: [...new Set([...(row.tags || []), ...(detail.tags || [])])],
    datasheet: detail.datasheet || row.datasheet,
    verified: true,
    availability: detail.availability || '',
  };
}

async function verifyDatasheet(candidate, item, constraints, { outDir, cacheDir, defaults, logger = () => {} }) {
  const checks = buildDatasheetChecks(item, constraints, defaults);
  const blankChecks = () =>
    checks.map((c) => ({ label: c.label, source: c.source, required: Boolean(c.required), found: false, snippets: [] }));
  const emptyResult = (error) => ({
    ok: false,
    error: error || '数据手册不可用',
    url: datasheetUrls(candidate)[0] || '',
    file: '',
    relativePath: '',
    bytes: 0,
    totalPages: 0,
    checks: blankChecks(),
    foundCount: 0,
    totalChecks: checks.length,
    notFound: checks.map((c) => c.label),
    missingRequired: checks.filter((c) => c.required).map((c) => c.label),
    scanned: false,
    textLength: 0,
  });

  const dir = path.join(outDir, 'datasheets');
  const dsCache = cacheDir ? path.join(cacheDir, 'datasheets') : null;
  const dl = await downloadDatasheet(candidate, { dir, cacheDir: dsCache, logger });
  if (!dl.ok) return emptyResult(dl.error || '下载失败');

  const relativePath = path.relative(outDir, dl.path).split(path.sep).join('/');
  let pdf;
  try {
    pdf = await extractPdf(fs.readFileSync(dl.path));
  } catch (error) {
    const failed = emptyResult(`PDF 文本解析失败：${error.message}`);
    return { ...failed, file: dl.path, relativePath, bytes: dl.bytes, url: dl.url };
  }
  const checked = checkDatasheetText(pdf, checks);
  return {
    ok: true,
    url: dl.url,
    file: dl.path,
    relativePath,
    bytes: dl.bytes,
    cached: Boolean(dl.cached),
    totalPages: pdf.totalPages,
    ...checked,
  };
}

function materialize(entry, item) {
  const c = entry.candidate;
  const pricing = entry.pricing || priceInfoFor(c, item.qty);
  const unitPrice = pricing.unitPrice;
  const subtotal = unitPrice != null ? round4(unitPrice * pricing.orderQty) : null;
  return {
    code: c.code,
    model: c.model,
    brand: c.brand,
    packageName: c.packageName,
    category: c.category,
    description: c.description,
    url: c.url,
    detailUrl: c.detailUrl || c.url,
    datasheet: c.datasheet || '',
    prices: c.prices,
    moq: c.moq,
    stock: c.stock,
    stockText: c.stockText || (c.stock != null ? String(c.stock) : ''),
    stockApprox: Boolean(c.stockApprox),
    packText: c.packText,
    tags: c.tags,
    specs: c.specs,
    verified: Boolean(c.verified),
    datasheetInfo: c.datasheetInfo || null,
    pricing: {
      unitPrice,
      orderQty: pricing.orderQty,
      requestedQty: pricing.requestedQty,
      tierMinQty: pricing.tier?.minQty ?? null,
    },
    unitPrice,
    subtotal,
    score: entry.score,
    reasons: entry.scoreReasons || entry.scoreInfo?.reasons || [],
    checks: (entry.evaluation?.checks || []).map(compactCheck),
    verifyError: c.verifyError || '',
  };
}

function normalizeModel(text) {
  return cleanText(text).toUpperCase().replace(/[^A-Z0-9]/g, '');
}

async function resolveReference(item, { session, defaults, outDir, cacheDir, datasheetEnabled, logger = () => {} }) {
  const ref = item.reference;
  if (!ref) return null;
  let row = null;
  if (ref.code) row = await session.searchByCode(ref.code).catch(() => null);
  if (!row && ref.query) {
    const { rows } = await session.searchRows(ref.query, 1);
    const target = normalizeModel(ref.query);
    row = rows.find((entry) => normalizeModel(entry.model) === target)
      || rows.find((entry) => normalizeModel(entry.model).startsWith(target))
      || null;
  }
  if (!row) {
    logger(`  ○ 原方案基线未在立创搜到：${ref.query || ref.code}`);
    return null;
  }
  let merged = row;
  let verified = false;
  if (row.url) {
    try {
      merged = mergeCandidate(row, await session.detailPage(row.url));
      verified = true;
    } catch (error) {
      merged = { ...row, verifyError: error.message };
    }
  }
  const constraints = collectConstraints(item, defaults);
  if (verified && datasheetEnabled && item.datasheet !== false && defaults.datasheet !== false) {
    try {
      merged.datasheetInfo = await verifyDatasheet(merged, item, constraints, { outDir, cacheDir, defaults, logger });
    } catch (error) {
      merged.datasheetInfo = null;
    }
  }
  const evaluation = evaluateCandidate(merged, constraints, { qty: item.qty, strict: false });
  const candidate = materialize(
    { candidate: merged, evaluation, pricing: evaluation.pricing, score: 0, scoreReasons: ['原方案基线'] },
    item,
  );
  candidate.role = 'reference';
  candidate.verified = verified;
  logger(`  ★ 原方案基线 ${candidate.code} ${candidate.model}｜￥${candidate.unitPrice}｜库存 ${candidate.stockText || candidate.stock}`);
  return candidate;
}

function nearestRejected(rejected) {
  return rejected
    .map((e) => ({
      code: e.candidate.code,
      model: e.candidate.model,
      brand: e.candidate.brand,
      packageName: e.candidate.packageName,
      price: e.candidate.prices?.[0]?.price ?? null,
      stockText: e.candidate.stockText,
      reasons: e.evaluation.failed.map((f) => `${f.label}（实际 ${f.actual}）`),
      unknown: e.evaluation.unknown.map((f) => f.label),
    }))
    .sort((a, b) => a.reasons.length - b.reasons.length || a.unknown.length - b.unknown.length)
    .slice(0, 3);
}

function summarizeFailures(rejected) {
  const counts = new Map();
  for (const e of rejected) {
    for (const f of e.evaluation.failed) counts.set(f.label, (counts.get(f.label) || 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([label, count]) => ({ label, count }));
}

async function findItem(item, ctx) {
  const { session, defaults, logger = () => {}, outDir, cacheDir, datasheetEnabled = true } = ctx;
  const constraints = collectConstraints(item, defaults);
  const categories = toArray(item.category).map(cleanText).filter(Boolean);
  let rawRows = [];
  let searchTrace = [];
  let effectiveQuery = '';
  let flow = 'keyword';

  // 1) 纯分类浏览（没有关键词）：先尝试分类页
  if (categories.length && !item.query) {
    const catName = categories[0];
    let cat = null;
    try {
      cat = await session.resolveCategory(catName);
    } catch (error) {
      logger(`  分类目录不可用（${String(error.message).split('\n')[0]}）`);
    }
    if (cat) {
      try {
        for (let page = 1; page <= item.pages; page += 1) {
          const url = page === 1 ? cat.url : `${cat.url}?page=${page}`;
          const data = await session.categoryPage(url);
          if (data.captcha) {
            logger('  分类页触发安全验证，回退到「分类名 + 关键词」搜索');
            break;
          }
          if (!data.rows.length) break;
          searchTrace.push({ page, url, rows: data.rows.length, totalText: data.title || '', flow: 'category-page' });
          rawRows.push(...data.rows);
          if (data.rows.length < 30) break;
        }
      } catch (error) {
        logger(`  分类页抓取失败（${String(error.message).split('\n')[0]}），回退关键词搜索`);
      }
      if (rawRows.length) {
        flow = 'category-page';
        effectiveQuery = cat.name;
      }
    }
    if (!rawRows.length) {
      flow = 'category-keyword-fallback';
      effectiveQuery = categories[0];
    }
  }

  // 2) 关键词搜索（带分类时把类目名拼进关键词，并在约束里强制类目）
  if (!rawRows.length) {
    if (!effectiveQuery) effectiveQuery = buildSearchQuery(item.query, categories);
    if (!effectiveQuery) effectiveQuery = categories[0] || item.query;
    if (categories.length && item.query && flow === 'keyword') flow = 'category-keyword';
    const { rows, trace } = await session.searchRows(effectiveQuery, item.pages);
    rawRows = rows;
    for (const entry of trace) searchTrace.push({ ...entry, flow });
  }

  const uniqueRows = dedupeRows(rawRows).filter((row) => row.code);
  const evaluated = uniqueRows.map((candidate) => ({
    candidate,
    evaluation: evaluateCandidate(candidate, constraints, { qty: item.qty, strict: false }),
  }));
  const rejected = evaluated.filter((e) => !e.evaluation.ok);
  const pool = evaluated.filter((e) => e.evaluation.ok);
  const searchInfo = {
    flow,
    query: effectiveQuery,
    urls: searchTrace.map((t) => t.url),
    pages: searchTrace.length,
    totalText: searchTrace[0]?.totalText || '',
    rowsSeen: uniqueRows.length,
    passedConstraints: pool.length,
    rejectedByConstraints: rejected.length,
  };
  const baseResult = {
    id: item.id,
    name: item.name,
    note: item.note,
    qty: item.qty,
    query: item.query,
    category: item.category ?? null,
    effectiveQuery,
    constraints: constraints.map((c) => ({ kind: c.kind, text: describeConstraint(c) })),
    search: searchInfo,
  };
  logger(
    `  入口：${flow}${effectiveQuery ? `「${effectiveQuery}」` : ''}｜${searchInfo.pages} 页 / ${searchInfo.rowsSeen} 条结果（${searchInfo.totalText || '结果数未知'}），初筛通过 ${pool.length}，淘汰 ${rejected.length}`,
  );

  if (!pool.length) {
    const failureSummary = summarizeFailures(rejected);
    return {
      ...baseResult,
      status: 'no_match',
      selected: null,
      alternatives: [],
      trace: { search: searchTrace, failureSummary, nearest: nearestRejected(rejected) },
    };
  }

  const preferTags = unique([...toArray(defaults.prefer), ...toArray(item.prefer)]);
  const preferBrands = unique([...toArray(defaults.prefer_brands), ...toArray(item.prefer_brands)]);
  const scoreCtx = { query: item.query || effectiveQuery, preferTags, preferBrands };
  const entries = pool.map(({ candidate, evaluation }) => ({
    candidate,
    evaluation,
    pricing: evaluation.pricing,
    unknown: evaluation.unknown,
    scoreInfo: scoreCandidate(candidate, { ...scoreCtx, unknownCount: evaluation.unknown.length }),
  }));
  // 核验队列：搜索卡片已完全确认的优先，再按基础分 / 库存排序
  entries.sort((a, b) => {
    const aStrict = a.evaluation.strictOk ? 1 : 0;
    const bStrict = b.evaluation.strictOk ? 1 : 0;
    if (aStrict !== bStrict) return bStrict - aStrict;
    if (b.scoreInfo.score !== a.scoreInfo.score) return b.scoreInfo.score - a.scoreInfo.score;
    return Number(b.candidate.stock || 0) - Number(a.candidate.stock || 0);
  });

  const maxResults = item.max_results;
  const maxVerify = item.max_verify;
  const verifyTrace = [];
  const confirmed = [];
  let verifyTried = 0;
  const datasheetsOn = datasheetEnabled && item.datasheet !== false && defaults.datasheet !== false;
  const requireDatasheet = Boolean(item.require_datasheet ?? defaults.require_datasheet ?? false);

  if (item.verify) {
    const queue = entries.slice();
    while (queue.length && confirmed.length < maxResults && verifyTried < maxVerify) {
      const entry = queue.shift();
      const row = entry.candidate;
      if (!row.url) {
        verifyTrace.push({ code: row.code, status: 'skipped', reason: '搜索结果没有详情页链接' });
        if (entry.evaluation.strictOk) confirmed.push({ candidate: row, evaluation: entry.evaluation, verified: false });
        continue;
      }
      verifyTried += 1;
      try {
        const detail = await session.detailPage(row.url);
        const merged = mergeCandidate(row, detail);
        const strictEval = evaluateCandidate(merged, constraints, { qty: item.qty, strict: true });
        if (!strictEval.ok) {
          verifyTrace.push({
            code: row.code,
            url: row.url,
            status: 'rejected',
            failed: strictEval.failed.map((f) => `${f.label}（实际 ${f.actual}）`),
          });
          continue;
        }
        if (datasheetsOn) {
          merged.datasheetInfo = await verifyDatasheet(merged, item, constraints, { outDir, cacheDir, defaults, logger });
          const info = merged.datasheetInfo;
          if (info.missingRequired?.length) {
            verifyTrace.push({
              code: row.code,
              url: row.url,
              status: 'rejected',
              failed: [`数据手册缺少必检项：${info.missingRequired.join('、')}`],
            });
            continue;
          }
          if (requireDatasheet && !info.ok) {
            verifyTrace.push({
              code: row.code,
              url: row.url,
              status: 'rejected',
              failed: [`要求提供数据手册，但${info.error || '无法获取或解析'}`],
            });
            continue;
          }
          logger(
            info.ok
              ? `  数据手册 ${path.basename(info.file)}（${info.totalPages} 页）：命中 ${info.foundCount}/${info.totalChecks}${
                  info.scanned ? '（疑似扫描件/无文本层）' : ''
                }`
              : `  数据手册不可用：${info.error}`,
          );
        }
        confirmed.push({ candidate: merged, evaluation: strictEval, verified: true });
        verifyTrace.push({ code: row.code, url: row.url, status: 'verified' });
      } catch (error) {
        verifyTrace.push({ code: row.code, url: row.url, status: 'error', reason: error.message });
        // 详情页抓取失败：若搜索卡片本身已完全满足约束，保留为“未核验”候选
        if (entry.evaluation.strictOk) {
          confirmed.push({ candidate: { ...row, verified: false, verifyError: error.message }, evaluation: entry.evaluation, verified: false });
        }
      }
    }
  } else {
    for (const entry of entries.slice(0, maxResults)) {
      confirmed.push({ candidate: entry.candidate, evaluation: entry.evaluation, verified: false });
    }
  }

  if (!confirmed.length) {
    return {
      ...baseResult,
      status: 'verification_failed',
      selected: null,
      alternatives: [],
      trace: {
        search: searchTrace,
        rejectedByConstraints: rejected.length,
        verify: verifyTrace,
        nearest: nearestRejected(rejected),
        note: '通过搜索卡片初筛的候选，在详情页/数据手册核验时全部未通过或抓取失败',
      },
    };
  }

  const finalPool = confirmed.map((c) => ({
    candidate: c.candidate,
    evaluation: c.evaluation,
    pricing: c.evaluation.pricing,
    unknown: [],
    verified: c.verified,
    scoreInfo: scoreCandidate(c.candidate, {
      ...scoreCtx,
      unknownCount: 0,
      datasheetInfo: c.candidate.datasheetInfo || null,
    }),
  }));
  const ranked = rankPool(finalPool, { qty: item.qty, ...scoreCtx });
  const selected = materialize(ranked[0], item);
  const alternatives = ranked.slice(1, maxResults).map((e) => materialize(e, item));

  return {
    ...baseResult,
    status: selected.verified ? 'selected' : 'selected_unverified',
    selected,
    alternatives,
    trace: {
      search: searchTrace,
      rejectedByConstraints: rejected.length,
      verify: verifyTrace,
      verifyTried,
      verifyBudgetExhausted: verifyTried >= maxVerify && confirmed.length < maxResults,
    },
  };
}

function computeTotals(results) {
  let total = 0;
  let matched = 0;
  for (const item of results) {
    if (!item.selected) continue;
    matched += 1;
    if (item.selected.subtotal != null) total += item.selected.subtotal;
  }
  return {
    itemCount: results.length,
    matched,
    unmatched: results.length - matched,
    totalSubtotal: Math.round(total * 100) / 100,
    currency: 'CNY',
  };
}

/**
 * 运行找料 Agent。
 * @param {object} projectInput project.json 内容
 * @param {{session:object, logger?:Function, only?:string[], engineName?:string, outDir?:string, cacheDir?:string, datasheetEnabled?:boolean}} opts
 */
export async function findParts(projectInput, opts = {}) {
  const project = normalizeProject(projectInput);
  const { session, logger = () => {}, only = null, outDir = path.resolve('results', '_default'), cacheDir = path.resolve('.lcsc-cache'), datasheetEnabled = true } = opts;
  if (!session) throw new Error('findParts 需要 session');
  const wanted = Array.isArray(only) && only.length ? new Set(only) : null;
  const startedAt = new Date().toISOString();
  const results = [];
  for (const item of project.items) {
    if (wanted && !wanted.has(item.id) && !wanted.has(item.name)) continue;
    logger(`\n▶ [${item.id}] ${item.name} — ${item.query ? `搜索「${item.query}」` : ''}${item.category ? `分类「${toArray(item.category).join(' / ')}」` : ''}`);
    let result;
    try {
      result = await findItem(item, { ...opts, session, logger, outDir, cacheDir, datasheetEnabled, defaults: project.defaults });
    } catch (error) {
      const message = error?.message || String(error);
      const login = /要求登录/.test(message);
      logger(`  ✗ ${login ? '需要登录立创商城' : '该需求项处理失败'}：${message.split('\n')[0]}`);
      let constraints = [];
      try {
        constraints = collectConstraints(item, project.defaults).map((c) => ({ kind: c.kind, text: describeConstraint(c) }));
      } catch {
        /* ignore */
      }
      result = {
        id: item.id,
        name: item.name,
        note: item.note,
        qty: item.qty,
        query: item.query,
        category: item.category ?? null,
        constraints,
        search: { flow: 'error', urls: [], pages: 0, rowsSeen: 0, passedConstraints: 0, rejectedByConstraints: 0 },
        status: login ? 'login_required' : 'error',
        error: message,
        selected: null,
        alternatives: [],
        trace: { note: message },
      };
    }
    if (item.reference && result.status !== 'login_required') {
      try {
        const baseline = await resolveReference(item, { session: opts.session, defaults: project.defaults, outDir, cacheDir, datasheetEnabled, logger });
        if (baseline) {
          result.reference = baseline;
          result.origMpn = baseline.model;
          result.origBrand = baseline.brand;
          result.origLcsc = baseline.code;
          result.origPackage = baseline.packageName;
        }
      } catch (error) {
        result.referenceError = error?.message || String(error);
        logger(`  ○ 原方案基线获取失败：${result.referenceError.split('\n')[0]}`);
      }
    }
    results.push(result);
    if (result.selected) {
      const s = result.selected;
      const ds = s.datasheetInfo?.ok ? `｜数据手册命中 ${s.datasheetInfo.foundCount}/${s.datasheetInfo.totalChecks}` : '';
      logger(
        `  ✓ 选用 ${s.code} ${s.model}${s.verified ? '（详情已核验）' : '（未核验详情）'}｜￥${s.unitPrice} × ${s.pricing.orderQty} = ￥${s.subtotal}｜库存 ${s.stockText || s.stock}｜评分 ${s.score}${ds}`,
      );
    } else {
      logger(`  ✗ 未匹配：${result.status}`);
    }
  }
  return {
    project: project.name,
    notes: project.notes,
    generatedAt: startedAt,
    engine: opts.engineName || session.engine?.name || '',
    defaults: project.defaults,
    items: results,
    totals: computeTotals(results),
  };
}
