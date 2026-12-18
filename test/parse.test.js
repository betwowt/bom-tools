import test from 'node:test';
import assert from 'node:assert/strict';
import { parseStock, normalizePrices, unitPriceAt, dedupeRows, normalizeRow, normalizeDetailPayload } from '../src/lcsc/parse.js';
import { findCategory, filterCategories, normalizeCategoryName } from '../src/lcsc/categories.js';

test('parseStock 解析立创库存显示（K/KK/M/千分位/精确值）', () => {
  assert.deepEqual(parseStock('14K+'), { value: 14000, approx: true, text: '14K+' });
  assert.equal(parseStock('2KK+').value, 2000000);
  assert.deepEqual(parseStock('50'), { value: 50, approx: false, text: '50' });
  assert.equal(parseStock('1.2M+').value, 1200000);
  assert.equal(parseStock('1,234').value, 1234);
  assert.equal(parseStock('208K+').value, 208000);
  assert.equal(parseStock('—'), null);
  assert.equal(parseStock(''), null);
});

test('normalizePrices 按起订量升序并过滤非法档位', () => {
  const out = normalizePrices([
    { minQty: 100, price: 0.27 },
    { minQty: 10, price: 0.33 },
    { minQty: 0, price: 9 },
    { minQty: 50, price: -1 },
    { minQty: '20', price: '0.3', originalPrice: 0.35 },
  ]);
  assert.deepEqual(out, [
    { minQty: 10, price: 0.33 },
    { minQty: 20, price: 0.3, originalPrice: 0.35 },
    { minQty: 100, price: 0.27 },
  ]);
});

test('unitPriceAt 按起订量与阶梯取单价', () => {
  const prices = [
    { minQty: 10, price: 0.33934 },
    { minQty: 100, price: 0.27322 },
    { minQty: 300, price: 0.24016 },
  ];
  const at1 = unitPriceAt(prices, 1);
  assert.equal(at1.orderQty, 10);
  assert.equal(at1.unitPrice, 0.33934);
  assert.equal(at1.requestedQty, 1);

  assert.equal(unitPriceAt(prices, 100).unitPrice, 0.27322);
  assert.equal(unitPriceAt(prices, 300).unitPrice, 0.24016);
  assert.equal(unitPriceAt(prices, 10000).unitPrice, 0.24016);

  const resistors = [
    { minQty: 100, price: 0.0101 },
    { minQty: 1000, price: 0.0079 },
  ];
  const r = unitPriceAt(resistors, 50, 100);
  assert.equal(r.orderQty, 100);
  assert.equal(r.unitPrice, 0.0101);

  const moq = unitPriceAt(prices, 10, 20);
  assert.equal(moq.orderQty, 20);

  const empty = unitPriceAt([], 5);
  assert.equal(empty.unitPrice, null);
  assert.equal(empty.orderQty, 5);
});

test('dedupeRows 保留信息更全的卡片并合并标签', () => {
  const plain = normalizeRow({ code: 'C1', model: 'X', prices: [{ minQty: 1, price: 1 }], stockText: '100', tags: ['爆款'] });
  const richer = normalizeRow({
    code: 'C1',
    model: 'X',
    url: 'https://item.szlcsc.com/1.html',
    prices: [{ minQty: 1, price: 1 }],
    stockText: '100',
    tags: ['立推'],
  });
  const out = dedupeRows([plain, richer]);
  assert.equal(out.length, 1);
  assert.equal(out[0].url, 'https://item.szlcsc.com/1.html');
  assert.ok(out[0].tags.includes('立推'));
  assert.ok(out[0].tags.includes('爆款'));
});

test('normalizeDetailPayload 使用详情页精确库存', () => {
  const detail = normalizeDetailPayload({
    code: 'C7434207',
    model: 'RT9013-33GB-MS',
    specs: { 输出电压: '3.3V' },
    prices: [{ minQty: 10, price: 0.33934 }],
    stock: 199280,
    stockText: '199,280',
    moq: 10,
    tags: ['扩展库'],
  });
  assert.equal(detail.stock, 199280);
  assert.equal(detail.stockApprox, false);
  assert.equal(detail.moq, 10);
  assert.equal(detail.specs['输出电压'], '3.3V');
  assert.equal(detail.verified, true);
});

test('findCategory 精确/包含匹配分类；filterCategories 关键词过滤', () => {
  const cats = [
    { id: '387', name: '线性稳压器(LDO)', count: 65468, url: 'https://list.szlcsc.com/catalog/387.html' },
    { id: '321', name: '稳压二极管', count: 62928, url: 'https://list.szlcsc.com/catalog/321.html' },
    { id: '439', name: '贴片电阻', count: 1006906, url: 'https://list.szlcsc.com/catalog/439.html' },
  ];
  assert.equal(normalizeCategoryName(' 线性稳压器（LDO） '), '线性稳压器ldo');
  assert.equal(findCategory(cats, '线性稳压器(LDO)').id, '387');
  assert.equal(findCategory(cats, '线性稳压器（ldo）').id, '387');
  assert.equal(findCategory(cats, 'LDO').id, '387');
  assert.equal(findCategory(cats, '贴片电阻').id, '439');
  assert.equal(findCategory(cats, '不存在的类目'), null);
  assert.deepEqual(filterCategories(cats, '稳压').map((c) => c.id), ['387', '321']);
  assert.equal(filterCategories(cats, '').length, 3);
});
