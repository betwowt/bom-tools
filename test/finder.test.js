import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeRow, normalizeDetailPayload } from '../src/lcsc/parse.js';
import { findParts, buildSearchQuery } from '../src/agent/finder.js';

function makeRow(overrides = {}) {
  return normalizeRow({
    code: 'C100',
    model: 'PART-A',
    url: 'https://item.szlcsc.com/1.html',
    brand: 'ST(意法半导体)',
    packageName: 'SOT-23-5',
    category: '线性稳压器(LDO)',
    description: '固定输出 LDO',
    specs: { 输出电压: '3.3V', 输出电流: '500mA', 输出极性: '正极' },
    prices: [
      { minQty: 10, price: 0.3 },
      { minQty: 100, price: 0.25 },
    ],
    moq: 10,
    stock: 50000,
    stockText: '50K+',
    tags: ['RoHS', '扩展库'],
    ...overrides,
  });
}

function detailOf(row, overrides = {}) {
  return normalizeDetailPayload({
    url: row.url,
    code: row.code,
    model: row.model,
    brand: row.brand,
    packageName: row.packageName,
    category: row.category,
    description: row.description,
    specs: row.specs,
    prices: row.prices,
    moq: row.moq,
    stock: row.stock,
    stockText: row.stockText,
    tags: row.tags,
    datasheet: row.datasheet,
    ...overrides,
  });
}

function mockSession({ rows = [], details = {}, categoryPage = null, category = null, failFor = null } = {}) {
  const calls = { searchRows: [], detailPage: [], categoryPage: [], resolveCategory: [] };
  return {
    calls,
    async searchRows(query, pages) {
      calls.searchRows.push(query);
      if (failFor && failFor(query)) throw new Error('立创商城要求登录后才能访问该页（已跳转到 https://passport.jlc.com/login…）');
      const list = typeof rows === 'function' ? rows(query) : rows;
      return {
        rows: list,
        trace: [{ page: 1, url: `https://so.szlcsc.com/global.html?k=${encodeURIComponent(query)}`, rows: list.length, totalText: '自营结果数100' }],
      };
    },
    async detailPage(url) {
      calls.detailPage.push(url);
      const d = typeof details === 'function' ? details(url) : details[url];
      if (!d) throw new Error(`mock 没有 ${url} 的详情`);
      return d;
    },
    async resolveCategory(name) {
      calls.resolveCategory.push(name);
      return typeof category === 'function' ? category(name) : category;
    },
    async categoryPage(url) {
      calls.categoryPage.push(url);
      return typeof categoryPage === 'function' ? categoryPage(url) : categoryPage;
    },
  };
}

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `lcsc-finder-${prefix}-`));
}

const baseOpts = (session) => ({
  session,
  logger: () => {},
  outDir: tmpDir('out'),
  cacheDir: tmpDir('cache'),
  datasheetEnabled: false,
  engineName: 'mock',
});

test('buildSearchQuery：描述性关键词拼上类目名，型号/料号保持原样', () => {
  assert.equal(buildSearchQuery('LDO 3.3V 500mA', ['线性稳压器(LDO)']), '线性稳压器(LDO) LDO 3.3V 500mA');
  assert.equal(buildSearchQuery('STM32F103C8T6', ['单片机(MCU/MPU/SOC)']), 'STM32F103C8T6');
  assert.equal(buildSearchQuery('C8734', ['单片机(MCU/MPU/SOC)']), 'C8734');
  assert.equal(buildSearchQuery('线性稳压器(LDO) 3.3V', ['线性稳压器(LDO)']), '线性稳压器(LDO) 3.3V');
  assert.equal(buildSearchQuery('', ['贴片电阻']), '贴片电阻');
  assert.equal(buildSearchQuery('10kΩ 0603', []), '10kΩ 0603');
});

test('分类+关键词流程：详情核验淘汰卡片参数不实的候选，选下一名', async () => {
  const cardA = makeRow({ code: 'C1', model: 'A', url: 'https://item.szlcsc.com/1.html', brand: 'ST(意法半导体)', prices: [{ minQty: 10, price: 0.2 }] });
  const cardB = makeRow({ code: 'C2', model: 'B', url: 'https://item.szlcsc.com/2.html', brand: 'OTHER', prices: [{ minQty: 10, price: 0.3 }] });
  const session = mockSession({
    rows: [cardA, cardB],
    details: {
      // 搜索卡片写着 500mA，但详情页参数是 300mA → 细节核验应淘汰 A
      [cardA.url]: detailOf(cardA, { specs: { 输出电压: '3.3V', 输出电流: '300mA', 输出极性: '正极' } }),
      [cardB.url]: detailOf(cardB),
    },
  });
  const project = {
    name: '测试项目',
    defaults: { max_results: 1, max_verify: 3, prefer: ['ST'] },
    items: [
      {
        id: 'ldo',
        name: '3.3V LDO',
        category: '线性稳压器(LDO)',
        query: 'LDO 3.3V 500mA',
        qty: 10,
        params: { 输出电压: '3.3V', 输出电流: '>=500mA' },
        package: 'SOT-23-5',
        stock_min: 1000,
      },
    ],
  };
  const result = await findParts(project, baseOpts(session));
  assert.deepEqual(session.calls.searchRows, ['线性稳压器(LDO) LDO 3.3V 500mA']);
  const item = result.items[0];
  assert.equal(item.status, 'selected');
  assert.equal(item.selected.code, 'C2');
  assert.equal(item.selected.verified, true);
  assert.equal(item.selected.pricing.unitPrice, 0.3);
  assert.equal(item.selected.pricing.orderQty, 10);
  assert.equal(item.search.flow, 'category-keyword');
  assert.equal(item.selected.checks.every((c) => c.status === 'pass'), true);

  // 核验轨迹记录了 A 被详情页淘汰
  const rejected = item.trace.verify.find((v) => v.code === 'C1');
  assert.equal(rejected.status, 'rejected');
  assert.match(rejected.failed.join(' '), /输出电流/);
  assert.deepEqual(session.calls.detailPage.slice(0, 2), [cardA.url, cardB.url]);
  assert.equal(result.totals.matched, 1);
  assert.equal(result.totals.totalSubtotal, 3);
});

test('详情核验发现缺失参数（strict unknown）也淘汰', async () => {
  const card = makeRow({ code: 'C5', model: 'E', url: 'https://item.szlcsc.com/5.html', specs: { 输出电压: '3.3V' } });
  const session = mockSession({
    rows: [card],
    details: { [card.url]: detailOf(card, { specs: { 输出电压: '3.3V' } }) },
  });
  const project = {
    name: '缺参数测试',
    items: [{ id: 'x', name: 'LDO', query: 'LDO', params: { 输出电压: '3.3V', 输出电流: '>=500mA' } }],
  };
  const result = await findParts(project, baseOpts(session));
  assert.equal(result.items[0].status, 'verification_failed');
  assert.equal(result.items[0].selected, null);
  const rec = result.items[0].trace.verify[0];
  assert.equal(rec.status, 'rejected');
  assert.match(rec.failed[0], /输出电流/);
});

test('纯分类浏览：分类页可用时走 category-page，不调用关键词搜索', async () => {
  const row = makeRow({ code: 'C439', model: 'R10K', category: '贴片电阻', packageName: '0603', specs: { 阻值: '10kΩ', 精度: '±1%' }, tags: ['基础库'] });
  const session = mockSession({
    category: { id: '439', name: '贴片电阻', url: 'https://list.szlcsc.com/catalog/439.html' },
    categoryPage: { captcha: false, rows: [row], totalText: '', title: '贴片电阻' },
    details: { [row.url]: detailOf(row) },
  });
  const project = {
    name: '分类页测试',
    defaults: { max_results: 1 },
    items: [{ id: 'r', name: '10k 电阻', category: '贴片电阻', qty: 10, params: { 阻值: '10kΩ' }, package: '0603' }],
  };
  const result = await findParts(project, baseOpts(session));
  assert.equal(session.calls.categoryPage[0], 'https://list.szlcsc.com/catalog/439.html');
  assert.equal(session.calls.searchRows.length, 0);
  assert.equal(result.items[0].search.flow, 'category-page');
  assert.equal(result.items[0].status, 'selected');
  assert.equal(result.items[0].selected.code, 'C439');
});

test('纯分类浏览：分类页触发安全验证时回退到分类名关键词搜索', async () => {
  const row = makeRow({ code: 'C440', model: 'R10K', category: '贴片电阻', packageName: '0603', specs: { 阻值: '10kΩ' }, tags: ['基础库'] });
  const session = mockSession({
    category: { id: '439', name: '贴片电阻', url: 'https://list.szlcsc.com/catalog/439.html' },
    categoryPage: { captcha: true, rows: [], totalText: '' },
    rows: [row],
    details: { [row.url]: detailOf(row) },
  });
  const project = {
    name: '回退测试',
    defaults: { max_results: 1 },
    items: [{ id: 'r', name: '10k 电阻', category: '贴片电阻', qty: 10, params: { 阻值: '10kΩ' } }],
  };
  const result = await findParts(project, baseOpts(session));
  assert.equal(session.calls.categoryPage.length, 1);
  assert.deepEqual(session.calls.searchRows, ['贴片电阻']);
  assert.equal(result.items[0].search.flow, 'category-keyword-fallback');
  assert.equal(result.items[0].status, 'selected');
});

test('无候选满足约束：返回 no_match，带主要卡点与最接近候选', async () => {
  const row1 = makeRow({ code: 'C1', model: 'A', specs: { 输出电压: '5V', 输出电流: '500mA' } });
  const row2 = makeRow({ code: 'C2', model: 'B', packageName: 'SOT-89', specs: { 输出电压: '3.3V', 输出电流: '500mA' } });
  const session = mockSession({ rows: [row1, row2] });
  const project = {
    name: '无匹配测试',
    defaults: { max_results: 1 },
    items: [{ id: 'x', name: 'LDO', query: 'LDO 3.3V', params: { 输出电压: '3.3V', 输出电流: '>=500mA' }, package: 'SOT-23-5' }],
  };
  const result = await findParts(project, baseOpts(session));
  const item = result.items[0];
  assert.equal(item.status, 'no_match');
  assert.equal(item.selected, null);
  assert.equal(item.search.passedConstraints, 0);
  assert.equal(item.trace.failureSummary.length >= 1, true);
  assert.ok(item.trace.failureSummary.some((f) => f.label.includes('输出电压 3.3V')));
  assert.ok(item.trace.nearest.length >= 1);
  assert.ok(item.trace.nearest[0].reasons.length >= 1);
});

test('单个需求项登录失败不中断其他需求项', async () => {
  const row = makeRow({ code: 'C7', model: 'OK', url: 'https://item.szlcsc.com/7.html' });
  const session = mockSession({
    rows: (query) => (query.startsWith('B') ? [row] : [row]),
    details: { [row.url]: detailOf(row) },
    failFor: (query) => query.startsWith('A'),
  });
  const project = {
    name: '隔离测试',
    defaults: { max_results: 1 },
    items: [
      { id: 'a', name: '项A', query: 'AAA', params: {} },
      { id: 'b', name: '项B', query: 'BBB', params: {} },
    ],
  };
  const result = await findParts(project, baseOpts(session));
  assert.equal(result.items.length, 2);
  assert.equal(result.items[0].status, 'login_required');
  assert.match(result.items[0].error, /要求登录/);
  assert.equal(result.items[1].status, 'selected');
  assert.equal(result.totals.matched, 1);
  assert.equal(result.totals.unmatched, 1);
});

test('无效项目文件给出清晰报错', async () => {
  await assert.rejects(() => findParts({ name: '空' }, baseOpts(mockSession())), /缺少 items/);
  const session = mockSession();
  const project = { name: 'x', items: [{ name: '缺 query', qty: 1 }] };
  await assert.rejects(() => findParts(project, baseOpts(session)), /缺少 query/);
});
