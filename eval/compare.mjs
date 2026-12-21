#!/usr/bin/env node
// node eval/compare.mjs eval/results/paired-before.json eval/results/paired-after.json eval/results/comparison.md
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";

const [before, after, output, scenario] = process.argv.slice(2);
if (!output) throw Error("Usage: node eval/compare.mjs BEFORE.json AFTER.json OUT.md [KNOWN_PACKAGE.json]");
const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
const a = read(before), b = read(after);
assert.ok(!a.simulateKnownPackage && !b.simulateKnownPackage, "请将模拟已知封装的结果作为第四个参数提供");
const identity = report => report.projects.map(p => [p.uuid, p.bomHash, p.pdfHash]);
assert.deepEqual(identity(a), identity(b), "项目或源文件不一致，不能对比");
assert.equal(a.replayHash, b.replayHash, "联网补查记录不一致。请分开报告缓存与补查效果");
assert.equal(a.cacheHash, b.cacheHash, "商城缓存已变更，请在同一份缓存上重跑");
assert.ok(b.cacheFiles > 0, "缺少商城缓存，不能评估查价");
const labels = {
  "bom-import": "BOM 行及原始字段",
  "bom": "BOM 原始文件查料",
  "bom-no-supplier": "BOM 隐去供应商编号",
  "bom-no-codes": "BOM 再隐去厂商型号",
  "pdf-value": "PDF 位号与标称值",
  "pdf-model": "PDF 位号与型号",
  "pdf-lookup": "PDF 查料（逐位号）",
  "bom-sku": "BOM 原始文件",
  "bom-no-supplier-sku": "BOM 隐去供应商编号",
  "bom-no-codes-sku": "BOM 再隐去厂商型号",
  "pdf-lookup-sku": "PDF 查料（逐位号）",
};
const esc = s => String(s).replace(/[\n\r|<>[\]]/g, " ");
const fmt = n => n == null ? "—" : n.toFixed(2);
const score = stats => !stats || !stats.expected ? "—" : (200 * stats.correct / (stats.expected + stats.proposed)).toFixed(1);
const link = file => encodeURI(path.relative(path.dirname(output), file).replaceAll("\\", "/"));
const lines = [
  "# 导入与查料评测 · " + b.projects.length + " 个开源项目",
  "",
  "已核对项目 UUID、PDF、原生 BOM 和 " + b.cacheFiles + " 份商品缓存的哈希。" +
    (b.replayHash ? "两版使用同一份联网抽测记录离线回放，记录哈希为 `" + b.replayHash + "`。" : "两次评测的输入一致，未联网补查。"), "",
  "精确率表示返回结果中符合判据的比例，召回率表示全部可评项中找对的比例。F1 为两者的调和平均，满分 100。所有项目合并计数，较大的项目占比更高。", "",
  "BOM 按行计，PDF 按位号计。型号和标称值分开评分。原理图中隐藏的型号也计入召回率分母。PDF 评测只给解析器传入 PDF，导出 BOM 仅用于核对。", "",
];
for (const sku of [false, true]) {
  lines.push("## " + (sku ? "严格核对原立创编号" : "识别与基本参数核对"), "",
    sku ? "只统计参考 BOM 带有效 C 编号的行或位号。编号必须完全相同，同规格其他料号也不计分。" :
    "查料以同一 C 编号、同一完整型号，或被动件的品类、标称值与可识别封装一致计分。无法确认封装不计分。此分数不能证明耐压、功率、容差、引脚或焊盘完全兼容。未返回结果也会降低召回率。",
    "", "| 任务 | 可评项 | 正确数 前 → 后 | 返回数 前 → 后 | 精确率 % 前 → 后 | 召回率 % 前 → 后 | F1 前 → 后 |",
    "|---|---:|---:|---:|---:|---:|---:|");
  for (const [key, label] of Object.entries(labels)) {
    if (sku !== key.endsWith("-sku")) continue;
    const x = a.summary[key], y = b.summary[key];
    if (!x && !y) continue;
    assert.ok(x && y, "缺少可对比的任务 " + key);
    assert.equal(x.expected, y.expected, "分母不一致 " + key);
    const pairs = ["correct", "proposed", "precision", "recall", "f1"].map((field,i) =>
      i < 2 ? x[field] + " → " + y[field] : fmt(x[field]) + " → " + fmt(y[field]));
    lines.push("| " + [label, y.expected, ...pairs].join(" | ") + " |");
  }
  lines.push("");
}
if (scenario) {
  const sim = read(scenario);
  assert.equal(sim.simulateKnownPackage, true, "第四个文件需用 --simulate-known-package 生成");
  assert.deepEqual(identity(b), identity(sim), "封装模拟的项目或文件不一致");
  assert.equal(b.replayHash, sim.replayHash, "封装模拟使用了不同的联网补查记录");
  assert.equal(b.cacheHash, sim.cacheHash, "封装模拟使用了不同的缓存");
  assert.deepEqual(b.summary.bom, sim.summary.bom, "封装模拟和优化后查料版本不一致");
  const count = sim.projects.filter(p => p.pdfChipPackage).length;
  const x = b.summary["pdf-lookup"], y = sim.summary["pdf-lookup"];
  assert.equal(x.expected, y.expected, "封装模拟的评测分母不一致");
  lines.push("## 单独模拟导入时已知常用封装", "",
    `以下只比较新版的两个设置。在 ${count} 个项目上，模拟用户选中该板最常用的贴片阻容封装。每板只取一个规格，按参考 BOM 的 R、C 位号数量统计，无法确定时保持自动估算。此实验借用了 BOM 信息，不能计入上方纯 PDF 分数。`, "",
    "| 新版 PDF 查料 | 通过基本核对 | 封装不符 | 精确率 % | 召回率 % | F1 |",
    "|---|---:|---:|---:|---:|---:|");
  for (const [label, report] of [["自动估算", b], ["[已知常用封装](" + link(scenario) + ")", sim]]) {
    const s = report.summary["pdf-lookup"];
    lines.push("| " + [label, s.correct, report.reasons["pdf-lookup"]?.package || 0,
      fmt(s.precision), fmt(s.recall), fmt(s.f1)].join(" | ") + " |");
  }
  lines.push("");
}
const why = b.reasons["pdf-lookup"] ?? {};
const raw = b.reasons.bom ?? {};
const rawStats = b.summary.bom;
const rawUnscored = b.reasons["bom-unscored"] ?? {};
const estimates = b.reasons["bom-estimates"] ?? {};
const sum = obj => Object.values(obj).reduce((x, y) => x + y, 0);
const verifiedEstimates = (estimates.code || 0) + (estimates.model || 0) + (estimates.nominal || 0);
lines.push("## 复核重点", "",
  `- 原始 BOM 共 ${rawStats.expected} 行可评。未返回候选 ${raw.miss || 0} 行，返回但未通过核对 ${rawStats.incorrect} 行，通过基本判据 ${rawStats.correct} 行（原编号 ${raw.code || 0}，完整型号 ${raw.model || 0}，基本参数 ${raw.nominal || 0}）。`,
  `- 返回的候选中有 ${sum(estimates)} 行因原型号冲突或未查到而标为估价，其中 ${verifiedEstimates} 行通过基本判据。另有 ${sum(rawUnscored)} 行缺少可核对的参考信息，未计入查料评分，其中 ${rawUnscored["returned-without-reference"] || 0} 行返回了候选。`,
  "- 精确率与召回率需要一起看。指定编号查不到时不自动换料，空贴以及编号与标称值冲突的行也可能被跳过。参考 BOM 中有编号或型号的空贴行仍计入分母。",
  "- PDF 查料有 " + (why.package || 0) + " 个封装不符，" + (why["unverified-footprint"] || 0) + " 个封装无法核实，" + (why.miss || 0) + " 个位号没有候选。优先核对图中未标明封装的阻容。",
  "- [优化前明细](" + link(before) + ") 与 [优化后明细](" + link(after) + ") 的 failures 数组可按项目、任务和位号查错，reasons 记录未命中、无法核实和错配原因。", "",
  "## 各项目 F1", "", "按 PDF 查料得分从低到高排列。项目名链接到开源广场，破折号表示没有可评参考项。", "",
  "| 项目 | BOM 行数 | 原始 BOM 查料 | 隐去两列查料 | PDF 标称值 | PDF 型号 | PDF 查料 前 → 后 |",
  "|---|---:|---:|---:|---:|---:|---:|");
const order = b.projects.map((_, i) => i).sort((i,j) =>
  parseFloat(score(b.projects[i].scores["pdf-lookup"])) - parseFloat(score(b.projects[j].scores["pdf-lookup"])));
for (const i of order) {
  const { name, url, scores: s } = b.projects[i];
  const title = /^https:\/\/oshwhub\.com\//.test(url) ? "[" + esc(name) + "](" + encodeURI(url).replaceAll(")", "%29") + ")" : esc(name);
  lines.push("| " + [title, s["bom-import"].expected, score(s.bom), score(s["bom-no-codes"]), score(s["pdf-value"]),
    score(s["pdf-model"]), score(a.projects[i].scores["pdf-lookup"]) + " → " + score(s["pdf-lookup"])].join(" | ") + " |");
}
fs.mkdirSync(path.dirname(output), { recursive: true });
fs.writeFileSync(output, lines.join("\n") + "\n");
console.log(output);

