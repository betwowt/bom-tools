// Generate the online sample report after --paired --replay.
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
const root = process.argv[2] || "eval/results";
const read = file => JSON.parse(fs.readFileSync(path.join(root,file + ".json"),"utf8"));
const base = read("v2-main"), live = read("v2-live");
const codes = read("live/summary"), bom = read("retry/summary"), pdf = read("retry-pdf/summary");
assert.equal(codes.planned, codes.results.length, "编号抽查未完成");
assert.ok(live.replayHash && !base.replayHash);
assert.equal(live.cacheHash,base.cacheHash);
const boardFiles = report => report.projects.map(p => [p.uuid,p.pdfHash,p.bomHash]);
assert.deepEqual(boardFiles(live),boardFiles(base));
const key = f => JSON.stringify([f.dir,f.ref,f.wanted]);
const missed = data => data.failures.filter(f => f.suite === "bom" && f.why === "miss" && f.wanted?.[0]);
const remaining = new Set(missed(live).map(key));
const recovered = missed(base).filter(f=>!remaining.has(key(f)));
const matched = codes.results.filter(x=>x.found);
const recoveredCodes = new Set(recovered.map(f=>f.wanted[0]));
const blocked = matched.filter(x=>!recoveredCodes.has(x.code));
const codeset = new Set(codes.results.flatMap(x=>x.dirs));
const pct = value => value == null ? "—" : value.toFixed(2)+"%";
const diff = (field, metric, fmt = x => x) => {
  const a = base.summary[field], b = live.summary[field];
  assert.equal(a.expected,b.expected);
  return fmt(a[metric]) + " → " + fmt(b[metric]);
};
const lines = [
  "# 立创商城联网补查结果", "",
  `本次使用已登录的立创会话。先在 ${base.cacheFiles} 份固定商品缓存上运行新版，再加入本轮真实商城返回记录。两次评测均使用相同的 ${base.projects.length} 个项目和相同版本的匹配逻辑。PDF 只能使用 PDF 导入时发起的查询，BOM 只能使用 BOM 分支记录。每次回放按搜索词和页码匹配，未查询的商品没有补录。`, "",
  "## 联网抽测", "",
  `- 覆盖 ${codeset.size} 个项目，共查 ${codes.results.length} 个此前未命中的 C 编号。商城返回 ${matched.length} 个相同编号的商品，其中 ${matched.filter(x=>x.priced).length} 个有价格。${recoveredCodes.size} 个编号通过软件核对，恢复 ${recovered.length} 行原始 BOM。多个项目可共用同一编号。`,
  `- 有 ${blocked.length} 个相同编号的商品仍因参数或封装等问题未通过核对。${blocked.map(x=>x.code).join("、")}`,
  "- 对单独缺少编号的 BOM 和 PDF 做了下列查料抽测。返回候选仍需对照原生 BOM 验证。", "",
  "| 来源 | 去重查询组 | 返回候选 | 触发第二次搜索 | 第二次搜索新增命中 |", "|---|---:|---:|---:|---:|",
];
for (const [label, data] of [["BOM 参数搜索",bom],["PDF 未命中组",pdf]]) {
  const rows = data.results;
  lines.push("| "+[label,rows.length,rows.filter(r=>r.part).length,rows.filter(r=>r.attempts.length>1).length,rows.filter(r=>r.part?.retryQuery).length].join(" | ")+" |");
}
lines.push("", "换词和翻页只改变召回候选的方式，仍须满足原型号、封装和电气参数约束。缺少原型号时给出的参数估价单独标记。不可将联网首轮命中或估价计作二次搜索的新增原型号。", "",
  "## 新版固定缓存 → 新版加联网抽测记录", "",
  "| 任务 | 可评 | 通过核对 | 返回 | 精确率 | 召回率 | F1 |", "|---|---:|---:|---:|---:|---:|---:|");
for (const [id,title] of Object.entries({"bom":"原始 BOM","bom-no-supplier":"隐去供应商编号","bom-no-codes":"再隐去厂商型号","pdf-lookup":"PDF 逐位号","bom-sku":"原始 BOM 严格核对 C 编号","pdf-lookup-sku":"PDF 严格核对 C 编号"})) {
  lines.push("| "+[title,live.summary[id].expected,diff(id,"correct"),diff(id,"proposed"),diff(id,"precision",pct),diff(id,"recall",pct),diff(id,"f1")].join(" | ")+" |");
}
const stats=live.reasons["bom-estimate-kind"]||{};
lines.push("",
  `原始 BOM 有 ${live.reasons.bom.miss} 行未返回候选。通过基本核对的候选含 ${stats.conflict||0} 行型号冲突估价与 ${stats.missing||0} 行原型号未命中估价。PDF 有 ${live.reasons["pdf-lookup"].package} 个封装不符，${live.reasons["pdf-lookup"]["unverified-footprint"]} 个封装无法确认，${live.reasons["pdf-lookup"].miss} 个位号没有候选。`,
  "", "基本核对计同一 C 编号、同一完整型号，或被动件品类、标称值和可核实的封装一致。严格核对仅计原 C 编号。分数不代表下单兼容性，联网抽测未覆盖全部缺料，不能外推完整在线准确率。AI 建议不进入评分。",
  "", "[50 项固定缓存对比](v2-main.md) · [另 9 项对比](v2-extra.md) · [编号抽查](live/summary.json) · [BOM 搜索](retry/summary.json) · [PDF 搜索](retry-pdf/summary.json) · [联网回放明细](v2-live.json)",
  "", "联网记录 SHA-256 为 `"+live.replayHash+"`。","");
fs.writeFileSync(path.join(root,"v2-live.md"),lines.join("\n"));

