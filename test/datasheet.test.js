import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPattern, buildDatasheetChecks, checkDatasheetText, normalizePdfText } from '../src/lcsc/datasheet-check.js';

test('buildPattern：数值单位弹性匹配（空格/大小写/换算）', () => {
  const p33 = buildPattern('3.3V');
  assert.ok(p33.test('VOUT = 3.3V'));
  assert.ok(p33.test('output voltage 3.3 v'));
  assert.ok(p33.test('3300mV'));
  assert.equal(p33.test('13.3V'), false);
  assert.equal(p33.test('3.3V2'), false);

  const p500 = buildPattern('500mA');
  assert.ok(p500.test('500mA output current'));
  assert.ok(p500.test('500 mA'));
  assert.ok(p500.test('0.5 A'));
  assert.equal(p500.test('500mAh'), false);

  const p10k = buildPattern('10kΩ');
  assert.ok(p10k.test('10kΩ'));
  assert.ok(p10k.test('10 KΩ'));
  assert.ok(p10k.test('10,000Ω'));
  assert.ok(p10k.test('10000 ohm'));

  const pct = buildPattern('±1%');
  assert.ok(pct.test('±1%'));
  assert.ok(pct.test('1 %'));
  assert.equal(pct.test('10%'), false);

  const cap = buildPattern('100nF');
  assert.ok(cap.test('100 nF'));
  assert.ok(cap.test('0.1uF'));
  assert.ok(cap.test('100,000 pF'));
});

test('buildPattern：关系表达式与区间', () => {
  const p = buildPattern('>=500mA');
  assert.ok(p.test('500mA'));
  assert.equal(p.test('300mA'), false);

  const temp = buildPattern('-40℃~85℃');
  assert.ok(temp.test('-40°C to +85°C'));
  assert.ok(temp.test('-40℃至+85℃'));
  assert.ok(temp.test('工作温度：-40 ~ 85 °C'));
  assert.equal(temp.test('-20℃~+85℃'), false);

  const vRange = buildPattern('2.0V~3.6V');
  assert.ok(vRange.test('2.0V to 3.6V'));
  assert.ok(vRange.test('2-3.6V'));
});

test('buildPattern：封装/标识符字面匹配（容忍连字符缺失）', () => {
  assert.ok(buildPattern('SOT-23-5').test('Package: SOT-23-5'));
  assert.ok(buildPattern('SOT-23-5').test('Package: SOT23-5'));
  assert.ok(buildPattern('SOT-23-5').test('Package: SOT 23 5'));
  assert.equal(buildPattern('SOT-23-5').test('SOT-23-50'), false);

  assert.ok(buildPattern('0603').test('0603 10k'));
  assert.equal(buildPattern('0603').test('10603'), false);
  assert.ok(buildPattern('I2C').test('interface I2C/SPI'));
  assert.ok(buildPattern('X7R').test('dielectric X7R'));

  // 中文用户自定义检查按字面包含
  assert.ok(buildPattern('过流保护').test('具有过流保护和短路保护'));
  assert.equal(buildPattern('过流保护').test('使能控制'), false);
  assert.equal(buildPattern(''), null);
});

test('buildDatasheetChecks：合并自定义检查与约束自动检查', () => {
  const checks = buildDatasheetChecks(
    {
      datasheet_checks: [
        { label: '使能控制(EN)', expr: 'Enable', required: true },
        'X7R',
        { label: '含联系邮箱', regex: '[\\w.]+@[\\w.]+', flags: 'i' },
      ],
    },
    [
      { kind: 'param', param: '输出电压', expr: '=3.3V' },
      { kind: 'param', param: '输出电流', expr: '>=500mA' },
      { kind: 'param', param: '输出极性', expr: '正极' },
      { kind: 'package', alternatives: ['SOT-23-5'] },
      { kind: 'package', alternatives: ['0603', '0805'] },
    ],
  );
  const labels = checks.map((c) => c.label);
  assert.ok(labels.includes('使能控制(EN)'));
  assert.ok(labels.includes('X7R'));
  assert.ok(labels.includes('输出电压 =3.3V'));
  assert.ok(labels.includes('输出电流 >=500mA'));
  assert.ok(labels.includes('封装 SOT-23-5'));
  assert.equal(labels.some((l) => l.includes('输出极性')), false, '纯中文参数值不做自动 PDF 文本检查');
  assert.equal(labels.filter((l) => l.startsWith('封装')).length, 1, '多选封装不做自动检查');
  assert.equal(checks.find((c) => c.label === '使能控制(EN)').required, true);
});

test('checkDatasheetText：命中片段带页码，未命中/扫描件/必检项缺失', () => {
  const checks = buildDatasheetChecks(
    { datasheet_checks: [{ label: '使能控制(EN)', expr: 'Enable', required: true }, 'X7R'] },
    [
      { kind: 'param', param: '输出电压', expr: '=3.3V' },
      { kind: 'param', param: '输出电流', expr: '>=500mA' },
      { kind: 'param', param: '输出电流上限', expr: '>=2A' },
      { kind: 'package', alternatives: ['SOT-23-5'] },
    ],
  );
  const pages = [
    { num: 1, text: 'RT9013 LDO 1A max. Output 3.3 V, 500 mA, Package SOT23-5. Temp -40°C to +85°C. Absolute Maximum Ratings: VIN -0.3V to 6.5V, Operating Junction Temperature -40°C to +125°C.' },
    { num: 2, text: 'Pin 3: CE / EN — Enable pin. Quiescent current 60uA. Storage Temperature -65°C to +150°C. ESD Rating Human Body Model 2000V. Lead Temperature Soldering 260°C for 10 seconds.' },
  ];
  const res = checkDatasheetText({ pages, text: pages.map((p) => p.text).join('\n') }, checks);
  assert.equal(res.scanned, false);
  assert.equal(res.totalPages, 2);
  assert.equal(res.totalChecks, checks.length);

  const byLabel = Object.fromEntries(res.checks.map((c) => [c.label, c]));
  assert.equal(byLabel['使能控制(EN)'].found, true);
  assert.equal(byLabel['使能控制(EN)'].snippets[0].page, 2);
  assert.match(byLabel['使能控制(EN)'].snippets[0].text, /Enable pin/);
  assert.equal(byLabel['输出电压 =3.3V'].found, true);
  assert.equal(byLabel['输出电流 >=500mA'].found, true);
  assert.equal(byLabel['封装 SOT-23-5'].found, true);
  assert.equal(byLabel['X7R'].found, false);
  assert.equal(byLabel['输出电流上限 >=2A'].found, false);
  assert.ok(res.foundCount === res.total - 2);
  assert.deepEqual(res.missingRequired, []);
  assert.ok(res.notFound.includes('X7R'));

  // 必检项缺失 → missingRequired 列出
  const requiredMissing = checkDatasheetText({ pages }, checks.map((c) => ({ ...c, required: c.label === 'X7R' })));
  assert.deepEqual(requiredMissing.missingRequired, ['X7R']);

  // 无文本层（扫描件）
  const scanned = checkDatasheetText({ pages: [{ num: 1, text: 'tiny' }] }, checks);
  assert.equal(scanned.scanned, true);
  assert.equal(scanned.foundCount, 0);
  assert.equal(scanned.checks.every((c) => c.found === false), true);
});

test('normalizePdfText 归一化符号与空白', () => {
  assert.equal(normalizePdfText('3.3  V\u00a0 500　mA'), '3.3 V 500 mA');
  assert.equal(normalizePdfText('10µF ±10%'), '10uF ±10%');
  assert.equal(normalizePdfText('10Ω'), '10Ω');
});
