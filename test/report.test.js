import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildReport, buildBomCsv, writeOutputs } from '../src/report.js';

function sampleResult() {
  return {
    project: '测试项目',
    generatedAt: '2026-01-01T00:00:00.000Z',
    engine: 'mock',
    notes: '示例备注',
    defaults: {},
    totals: { itemCount: 2, matched: 1, unmatched: 1, totalSubtotal: 3.39, currency: 'CNY' },
    items: [
      {
        id: 'ldo',
        name: 'LDO, 3.3V "主"',
        qty: 10,
        query: 'LDO 3.3V',
        category: '线性稳压器(LDO)',
        effectiveQuery: '线性稳压器(LDO) LDO 3.3V',
        constraints: [{ kind: 'param', text: '输出电压 3.3V' }],
        search: { flow: 'category-keyword', urls: ['u'], pages: 1, totalText: '自营结果数1500+', rowsSeen: 30, passedConstraints: 2, rejectedByConstraints: 28 },
        status: 'selected',
        selected: {
          code: 'C7434207',
          model: 'RT9013-33GB-MS',
          brand: 'MSKSEMI(美森科)',
          packageName: 'SOT-23-5',
          category: '线性稳压器(LDO)',
          url: 'https://item.szlcsc.com/8445383.html',
          datasheet: 'https://pdf.example/rt9013.pdf',
          prices: [{ minQty: 10, price: 0.33934 }],
          moq: 10,
          stock: 199280,
          stockText: '199,280',
          tags: ['RoHS', '扩展库'],
          specs: { 输出电压: '3.3V' },
          verified: true,
          datasheetInfo: {
            ok: true,
            url: 'https://pdf.example/rt9013.pdf',
            relativePath: 'datasheets/C7434207_RT9013-33GB-MS.pdf',
            totalPages: 9,
            foundCount: 1,
            totalChecks: 2,
            scanned: false,
            checks: [
              { label: '输出电压 3.3V', found: true, required: false, snippets: [{ page: 3, text: 'VOUT = 3.3V output voltage' }] },
              { label: '输出电流 500mA', found: false, required: true, snippets: [] },
            ],
          },
          pricing: { unitPrice: 0.33934, orderQty: 10, requestedQty: 10, tierMinQty: 10 },
          unitPrice: 0.33934,
          subtotal: 3.3934,
          score: 49.5,
          reasons: ['关键词命中 +12', '本项总价有优势 +14.6'],
          checks: [
            { label: '输出电压 3.3V', expected: '3.3V', actual: '3.3V', status: 'pass', reason: '满足' },
            { label: '输出电流 >=500mA', expected: '>=500mA', actual: '500mA', status: 'pass', reason: '满足' },
          ],
        },
        alternatives: [
          {
            code: 'C82942',
            model: 'ME6211C33M5G-N',
            brand: 'MICRONE(南京微盟)',
            packageName: 'SOT-23-5',
            url: 'https://item.szlcsc.com/84106.html',
            unitPrice: 0.3297,
            stock: 96380,
            stockText: '96,380',
            score: 46.96,
            datasheetInfo: { ok: true, foundCount: 1, totalChecks: 2, notFound: ['使能控制(EN/CE)'] },
          },
        ],
        trace: { verify: [{ code: 'C1', status: 'rejected', failed: ['封装 SOT-23-5（实际 SOT-89）'] }] },
      },
      {
        id: 'missing',
        name: '未匹配项',
        qty: 1,
        query: 'xyz',
        constraints: [],
        search: { flow: 'keyword', pages: 1, totalText: '自营结果数10', rowsSeen: 30, passedConstraints: 0, rejectedByConstraints: 30 },
        status: 'no_match',
        selected: null,
        alternatives: [],
        trace: {
          failureSummary: [{ label: '输出电压 3.3V', count: 30 }],
          nearest: [{ code: 'C9', model: 'M9', brand: 'B', packageName: 'SOT-23', reasons: ['输出电压 3.3V（实际 5V）'], unknown: [] }],
        },
      },
    ],
  };
}

test('buildReport 包含选型总表、约束核验、数据手册证据与未匹配分析', () => {
  const md = buildReport(sampleResult());
  assert.match(md, /# 立创商城找料报告 · 测试项目/);
  assert.match(md, /需求项：2（命中 1）/);
  assert.match(md, /\*\*合计估算：￥3\.39\*\*/);
  assert.match(md, /\[C7434207\]\(https:\/\/item\.szlcsc\.com\/8445383\.html\)/);
  assert.match(md, /命中 1\/2/);
  assert.match(md, /数据手册：`datasheets\/C7434207_RT9013-33GB-MS\.pdf`（9 页，命中 1\/2 项）/);
  assert.match(md, /输出电压 3\.3V — 第 3 页：“VOUT = 3\.3V output voltage”/);
  assert.match(md, /输出电流 500mA — 未在 PDF 文本中检出/);
  assert.match(md, /C82942 数据手册未见：使能控制\(EN\/CE\)/);
  assert.match(md, /核验淘汰记录/);
  assert.match(md, /封装 SOT-23-5（实际 SOT-89）/);
  assert.match(md, /主要卡点：输出电压 3\.3V（30 条）/);
  assert.match(md, /\| C9 \| M9 \| B \| SOT-23 \| 输出电压 3\.3V（实际 5V）/);
  assert.match(md, /未匹配/);
});

test('buildBomCsv 输出标准 CSV（含转义与未匹配行）', () => {
  const csv = buildBomCsv(sampleResult());
  const lines = csv.trim().split(/\r\n/);
  assert.equal(lines.length, 3);
  assert.ok(lines[0].startsWith('项ID,需求项,需求数量,下单数量,编号'));
  assert.match(lines[1], /^ldo,"LDO, 3\.3V ""主""",10,10,C7434207,RT9013-33GB-MS/);
  assert.match(lines[1], /datasheets\/C7434207_RT9013-33GB-MS\.pdf/);
  assert.match(lines[1], /数据手册命中 1\/2/);
  assert.match(lines[2], /^missing,未匹配项,1,,,,,,,,,,,,,,未匹配$/);
});

test('writeOutputs 写出 report.md / bom.csv（UTF-8 BOM）/ result.json', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lcsc-report-'));
  const paths = writeOutputs(sampleResult(), dir);
  assert.ok(fs.existsSync(paths.reportPath));
  assert.ok(fs.existsSync(paths.bomPath));
  assert.ok(fs.existsSync(paths.jsonPath));
  const bomRaw = fs.readFileSync(paths.bomPath, 'utf8');
  assert.equal(bomRaw.charCodeAt(0), 0xfeff);
  const parsed = JSON.parse(fs.readFileSync(paths.jsonPath, 'utf8'));
  assert.equal(parsed.project, '测试项目');
  assert.match(fs.readFileSync(paths.reportPath, 'utf8'), /分项明细/);
});
