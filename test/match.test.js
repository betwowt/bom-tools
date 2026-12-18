import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeRow } from '../src/lcsc/parse.js';
import {
  parseQuantity,
  parseInterval,
  checkConstraint,
  collectConstraints,
  evaluateCandidate,
  scoreCandidate,
  rankPool,
} from '../src/lcsc/match.js';

test('parseQuantity 单位换算与容差', () => {
  assert.deepEqual(parseQuantity('3.3V'), { value: 3.3, num: 3.3, unit: 'V', dim: 'V' });
  assert.equal(parseQuantity('500mA').value, 0.5);
  assert.equal(parseQuantity('500mA').dim, 'A');
  assert.equal(parseQuantity('10kΩ').value, 10000);
  assert.equal(parseQuantity('10KΩ').value, 10000);
  assert.ok(Math.abs(parseQuantity('100nF').value - 1e-7) < 1e-18);
  assert.equal(parseQuantity('±1%').value, 1);
  assert.equal(parseQuantity('-40℃').value, -40);
  assert.equal(parseQuantity('+85℃').value, 85);
  assert.equal(parseQuantity('2.0至3.6V'), null);
  assert.equal(parseQuantity('ARM Cortex-M3'), null);
});

test('parseInterval 解析区间与单值', () => {
  const range = parseInterval('-40℃~+85℃');
  assert.equal(range.lo, -40);
  assert.equal(range.hi, 85);
  assert.equal(range.hasRange, true);

  const cn = parseInterval('2.0至3.6V');
  assert.equal(cn.lo, 2);
  assert.equal(cn.hi, 3.6);
  assert.equal(cn.dim, 'V');

  const single = parseInterval('3.3V');
  assert.equal(single.lo, 3.3);
  assert.equal(single.hi, 3.3);
  assert.equal(single.hasRange, false);
});

test('checkConstraint 等值/范围/单位换算/文本包含', () => {
  assert.equal(checkConstraint('3.3V', '3.3V').ok, true);
  assert.equal(checkConstraint('3.30 V', '3.3V').ok, true);
  assert.equal(checkConstraint('3.3V', '3.3V').status, 'pass');
  assert.equal(checkConstraint('5V', '3.3V').ok, false);

  // 区间参数：要求值落在参数范围内
  assert.equal(checkConstraint('2V~3.6V', '3.3V').ok, true);
  assert.equal(checkConstraint('2V~3.6V', '5V').ok, false);

  // 关系运算按参数上限（能力）比较
  assert.equal(checkConstraint('500mA', '>=500mA').ok, true);
  assert.equal(checkConstraint('300mA', '>=500mA').ok, false);
  assert.equal(checkConstraint('0.5A', '>=500mA').ok, true);
  assert.equal(checkConstraint('5.5V', '<=5.5V').ok, true);
  assert.equal(checkConstraint('20V', '<=5.5V').ok, false);
  assert.equal(checkConstraint('1.2A', '>1A').ok, true);
  assert.equal(checkConstraint('1A', '>1A').ok, false);
  assert.equal(checkConstraint('100mA', '<200mA').ok, true);

  // 区间覆盖
  assert.equal(checkConstraint('-40℃~+85℃', '-40℃~85℃').ok, true);
  assert.equal(checkConstraint('0℃~70℃', '-40℃~85℃').ok, false);
  assert.equal(checkConstraint('-40℃至+85℃', '-40℃~85℃').ok, true);

  // 容差
  assert.equal(checkConstraint('±1%', '±1%').ok, true);
  assert.equal(checkConstraint('±1%', '1%').ok, true);
  assert.equal(checkConstraint('±5%', '±1%').ok, false);

  // 非数值按包含匹配
  assert.equal(checkConstraint('过流保护；使能控制；短路保护', '过流保护').ok, true);
  assert.equal(checkConstraint('固定', '固定').ok, true);
  assert.equal(checkConstraint('可调', '固定').ok, false);

  // 缺失/占位值
  assert.equal(checkConstraint('-', '3.3V').status, 'unknown');
  assert.equal(checkConstraint('', '3.3V').status, 'unknown');
});

function makeCandidate(overrides = {}) {
  return normalizeRow({
    code: 'C100',
    model: 'PART-1',
    url: 'https://item.szlcsc.com/1.html',
    brand: 'ST(意法半导体)',
    packageName: 'SOT-23-5',
    category: '线性稳压器(LDO)',
    description: '固定输出 LDO',
    specs: { 输出电压: '3.3V', 输出电流: '500mA', 输出极性: '正极' },
    prices: [
      { minQty: 10, price: 0.33934 },
      { minQty: 100, price: 0.27322 },
    ],
    moq: 10,
    stockText: '199K+',
    tags: ['RoHS', '扩展库'],
    ...overrides,
  });
}

test('collectConstraints + evaluateCandidate 搜索卡片初筛与详情严格核验', () => {
  const candidate = makeCandidate();
  const constraints = collectConstraints(
    {
      params: { 输出电压: '3.3V', 输出电流: '>=500mA' },
      package: ['SOT-23-5'],
      category: '线性稳压器',
      brand: 'ST',
      require_tags: ['RoHS'],
      stock_min: 1000,
      max_unit_price: 0.5,
      exclude_keywords: ['TPS'],
    },
    {},
  );
  const evalSearch = evaluateCandidate(candidate, constraints, { qty: 10, strict: false });
  assert.equal(evalSearch.ok, true);
  assert.equal(evalSearch.strictOk, true);
  assert.equal(evalSearch.unknown.length, 0);
  assert.equal(evalSearch.pricing.orderQty, 10);
  assert.equal(evalSearch.pricing.unitPrice, 0.33934);

  // 搜索卡片缺少参数：非严格时记为待核验，严格核验视为失败
  const missing = makeCandidate({ specs: { 输出电压: '3.3V' } });
  const evalMissing = evaluateCandidate(missing, constraints, { qty: 10, strict: false });
  assert.equal(evalMissing.ok, true);
  assert.equal(evalMissing.strictOk, false);
  assert.equal(evalMissing.unknown.length, 1);
  const evalStrict = evaluateCandidate(missing, constraints, { qty: 10, strict: true });
  assert.equal(evalStrict.ok, false);
  assert.match(evalStrict.failed[0].reason, /无法确认/);

  // 价格约束按 qty 对应的下单价：qty=1 起订 10 个时单价仍是 0.33934
  const cheapLimit = collectConstraints({ params: { 输出电压: '3.3V' }, max_unit_price: 0.3 }, {});
  const evalPrice = evaluateCandidate(candidate, cheapLimit, { qty: 10, strict: true });
  assert.equal(evalPrice.ok, false);
  assert.ok(evalPrice.failed.some((f) => f.kind === 'max_unit_price'));

  // 排除词命中
  const excluded = collectConstraints({ params: { 输出电压: '3.3V' }, exclude_keywords: ['LDO'] }, {});
  assert.equal(evaluateCandidate(candidate, excluded, { qty: 10, strict: true }).ok, false);

  // 标签：基础库不存在于该候选
  const basic = collectConstraints({ params: { 输出电压: '3.3V' }, require_tags: ['基础库'] }, {});
  assert.equal(evaluateCandidate(candidate, basic, { qty: 10, strict: true }).ok, false);

  // 类目强制：不匹配的类目被淘汰
  const wrongCat = makeCandidate({ category: '贴片电阻' });
  assert.equal(evaluateCandidate(wrongCat, constraints, { qty: 10, strict: true }).ok, false);
});

test('scoreCandidate：关键词/偏好/库别/数据手册加分', () => {
  const candidate = makeCandidate({
    code: 'C200',
    model: 'RT9013-33GB-MS',
    specs: { 输出电压: '3.3V', 输出电流: '500mA' },
    tags: ['基础库', 'RoHS'],
    stock: 100000,
    stockText: '100K+',
  });
  const scored = scoreCandidate(candidate, {
    query: 'LDO 3.3V 500mA SOT-23-5',
    preferTags: ['基础库', 'RoHS'],
    preferBrands: ['ST'],
    datasheetInfo: { ok: true, foundCount: 3, totalChecks: 4, missingRequired: [] },
  });
  assert.ok(scored.score > 30, `score=${scored.score}`);
  assert.ok(scored.reasons.some((r) => r.includes('基础库')));
  assert.ok(scored.reasons.some((r) => r.includes('偏好品牌 ST')));
  assert.ok(scored.reasons.some((r) => r.includes('数据手册命中 3/4')));

  // 未知参数惩罚
  const withUnknown = scoreCandidate(candidate, { query: 'LDO', unknownCount: 3 });
  const without = scoreCandidate(candidate, { query: 'LDO', unknownCount: 0 });
  assert.equal(without.score - withUnknown.score, 3);
});

test('rankPool 按本项下单总价（单价 × 下单量）给价格分并排序', () => {
  const cheapUnitHighMoq = makeCandidate({
    code: 'C-A',
    prices: [{ minQty: 20, price: 0.2125 }],
    moq: 20,
    stockText: '21K+',
  });
  const higherUnitLowMoq = makeCandidate({
    code: 'C-B',
    prices: [{ minQty: 10, price: 0.33934 }],
    moq: 10,
    stockText: '199K+',
  });
  const entries = [cheapUnitHighMoq, higherUnitLowMoq].map((candidate) => {
    const evaluation = evaluateCandidate(
      candidate,
      collectConstraints({ params: { 输出电压: '3.3V' } }, {}),
      { qty: 10, strict: true },
    );
    return {
      candidate,
      evaluation,
      pricing: evaluation.pricing,
      unknown: [],
      scoreInfo: { score: 30, reasons: ['基础分'] },
    };
  });
  // C-A 单价便宜但起订 20 个：本项总价 4.25；C-B 起订 10 个：总价 3.3934
  const ranked = rankPool(entries, { qty: 10 });
  assert.equal(ranked[0].candidate.code, 'C-B');
  assert.ok(ranked[0].cost < ranked[1].cost);
  assert.ok(ranked[0].score > ranked[1].score);
  assert.ok(ranked[0].scoreReasons.some((r) => r.includes('本项总价有优势')));
});
