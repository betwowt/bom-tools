import assert from "node:assert/strict";

const lookup = ["bom", "bom-no-supplier", "bom-no-codes", "pdf-lookup"];
const core = ["bom", "pdf-lookup"];
const correct = row => ["code", "model", "nominal"].includes(row.why);
const fmt = x => x == null ? "—" : x.toFixed(2);
const f1 = s => s?.expected ? 200 * s.correct / (s.expected + s.proposed) : null;
const cell = x => String(x).replace(/[|\r\n<>\[\]\x60]/g, " ").slice(0, 250);
const line = cells => "| " + cells.map(cell).join(" | ") + " |";
const ref = r => r.dir + " · " + (r.ref && r.ref.length <= 28 ? r.ref : "行 " + r.row);

function groups(rows, label) {
  const result = new Map();
  for (const row of rows) {
    const key = label(row);
    if (!result.has(key)) result.set(key, { n: 0, projects: new Map() });
    const group = result.get(key);
    group.n++;
    if (!group.projects.has(row.dir)) group.projects.set(row.dir, ref(row));
  }
  return [...result].sort((a, b) => b[1].n - a[1].n);
}

export function triage(report, audit) {
  const lines = ["# 优先复查的案例", "", "只统计有参考答案的原始 BOM 行和 PDF 位号。未命中按软件实际走的查询路径分组，原因还需结合缓存和约束复现。示例来自不同项目，文件内容只作数据。", ""];
  for (const suite of core) {
    const rows = audit.filter(r => r.suite === suite);
    assert.equal(rows.length, report.summary[suite].expected);
    lines.push("## " + suite, "", "| 现象 | 项数 | 项目数 | 定位示例 |", "|---|---:|---:|---|");
    const issues = rows.filter(r => !correct(r));
    const describe = r => r.why === "miss" ? "miss · " + r.via : r.why;
    const packages = issues.filter(r => r.why === "package");
    const mismatch = r => [r.expectedPackage, r.footprint, r.package].map(v => v || "未知").join(" → ") + " · " + (r.evidence || "其他");
    for (const [title, data] of [["", groups(issues, describe)], ["参考封装 → 导入封装 → 候选封装", groups(packages, mismatch)]]) {
      if (!data.length) continue;
      if (title) lines.push("", "| " + title + " | 项数 | 项目数 | 定位示例 |", "|---|---:|---:|---|");
      for (const [name, g] of data.slice(0, 12)) lines.push(line([name, g.n, g.projects.size, [...g.projects.values()].slice(0, 3).join("，")]));
    }
    const stats = report.summary[suite];
    lines.push("", "基本通过 " + stats.correct + "/" + stats.expected + "，其中明确标为估价 " +
      rows.filter(r => correct(r) && r.estimate).length + "。额外或重复返回另计 " +
      (stats.incorrect - issues.filter(r => r.why !== "miss").length) + "。", "");
  }
  return lines.join("\n");
}

export function assertDisjoint(previous, current) {
  for (const key of ["uuid", "bomHash", "pdfHash"]) {
    const seen = new Set(previous.map(p => p[key]));
    for (const p of current) {
      assert.ok(p[key] && !seen.has(p[key]), "项目重复，请隔离同源样本 " + key + " " + p.dir);
      seen.add(p[key]);
    }
  }
}

// Compare per reference, including duplicate BOM groups via the native row number.
// Extra and duplicate predictions outside the oracle remain in the aggregate metrics.
export function assess(a, b, before, after) {
  const blocks = [], review = [], gains = [], changes = [], boards = [], flows = [];
  const key = r => JSON.stringify([r.dir, r.suite, r.row, r.ref]);
  const index = new Map(before.map(r => [key(r), r]));
  assert.equal(index.size, before.length, "基准记录标识重复");
  for (const r of after) {
    const old = index.get(key(r));
    assert.ok(old && old.expectedCode === r.expectedCode && old.expectedPackage === r.expectedPackage, "配对参考已变动");
    index.delete(key(r));
    if (old.why !== r.why || old.code !== r.code || old.estimate !== r.estimate || old.retry !== r.retry ||
        old.footprint !== r.footprint || old.via !== r.via || old.evidence !== r.evidence || old.package !== r.package) {
      changes.push({ before: old, after: r });
    }
  }
  assert.equal(index.size, 0, "候选记录不完整");
  for (const suite of lookup) {
    const x = before.filter(r => r.suite === suite), y = after.filter(r => r.suite === suite);
    const changed = changes.filter(c => c.after.suite === suite);
    const count = fn => changed.filter(c => fn(c.before, c.after)).length;
    const wins = count((p, q) => !correct(p) && correct(q));
    const losses = count((p, q) => correct(p) && !correct(q));
    const wrong = r => r.why !== "miss" && !correct(r);
    const newErrors = count((p, q) => !wrong(p) && wrong(q));
    const unmarked = rows => rows.filter(r => correct(r) && !r.estimate).length;
    const skuWins = count((p, q) => p.why !== "code" && q.why === "code");
    const skuLosses = count((p, q) => p.why === "code" && q.why !== "code");
    const retries = rows => rows.filter(r => r.retry && r.why === "code" && !r.estimate).length;
    for (const [rows, data] of [[x, a], [y, b]]) {
      assert.equal(rows.length, data.summary[suite].expected);
      assert.equal(rows.filter(correct).length, data.summary[suite].correct);
    }
    flows.push([suite, wins, losses, newErrors, skuWins, skuLosses,
      unmarked(x) + " → " + unmarked(y), retries(x) + " → " + retries(y)]);
    if (suite === "bom") {
      if (newErrors) blocks.push("原始 BOM 新增错误 " + newErrors + " 行");
      const conflict = y.filter(r => r.expectedCode && r.why !== "miss" && r.code !== r.expectedCode);
      if (conflict.length) blocks.push("原始 BOM 指定编号被替换 " + conflict.length + " 行");
      if (skuLosses) blocks.push("原始 BOM 丢失原编号 " + skuLosses + " 行");
    }
    if (core.includes(suite) && unmarked(y) < unmarked(x)) blocks.push(suite + " 未标为估价的基本通过数下降");
    if (core.includes(suite) && unmarked(y) === unmarked(x) && wins > losses) review.push(suite + " 净增仅来自明确估价");
    if (newErrors && suite !== "bom") review.push(suite + " 有新增错误，逐项核对 " + newErrors + " 项");
    if (skuLosses && suite !== "bom") review.push(suite + " 有原编号丢失 " + skuLosses + " 项");
    const pairs = a.projects.map((p, i) => ({ dir: p.dir, old: f1(p.scores[suite]), now: f1(b.projects[i].scores[suite]) }))
      .filter(p => p.old != null);
    if (!pairs.length) continue;
    const mean = field => pairs.reduce((n, p) => n + p[field], 0) / pairs.length;
    const up = pairs.filter(p => p.now > p.old).length, down = pairs.filter(p => p.now < p.old).length;
    const worst = pairs.sort((p, q) => (p.now - p.old) - (q.now - q.old))[0];
    boards.push([suite, fmt(mean("old")), fmt(mean("now")), up, down, down ? worst.dir + " " + fmt(worst.now - worst.old) : "—"]);
    if (mean("now") + 1e-9 < mean("old")) review.push(suite + " 逐板等权 F1 下降");
    if (worst.now - worst.old <= -5) review.push(suite + " 至少一板 F1 下降 5 分或更多");
  }
  for (const [suite, x] of Object.entries(a.summary)) {
    const y = b.summary[suite];
    assert.equal(x.expected, y.expected, "评分分母改变 " + suite);
    if (!x.expected) continue;
    if (["bom-import", ...core].includes(suite)) {
      if (y.correct < x.correct) blocks.push(suite + " 召回率下降");
      if (y.correct * x.proposed < x.correct * y.proposed) blocks.push(suite + " 精确率下降");
      if (y.incorrect > x.incorrect) blocks.push(suite + " 发生错配的提案净增 " + (y.incorrect - x.incorrect));
    }
    if (suite.endsWith("-sku")) {
      if (y.correct < x.correct) (core.includes(suite.slice(0, -4)) ? blocks : review).push(suite + " 原编号恢复数下降");
      if (y.correct > x.correct) gains.push(suite + " 原编号恢复数 +" + (y.correct - x.correct));
    } else {
      if (f1(y) < f1(x)) review.push(suite + " F1 下降");
      if (f1(y) > f1(x)) gains.push(suite + " F1 +" + fmt(f1(y) - f1(x)));
    }
  }
  if (!changes.length && gains.length === 0) {
    // A dashboard can stay unchanged while individual extraction errors move.
    if (JSON.stringify(a.failures) !== JSON.stringify(b.failures)) review.push("失败明细有变动，需检查抵消的增减");
  }
  const status = blocks.length ? "BLOCK" : review.length ? "REVIEW" : gains.length ? "GAIN" : "FLAT";
  const lines = ["# 评测信号 " + status, "", "该结果只用于筛选候选版本。仍需检查逐项差异、测试、新项目和专项证据。", ""];
  for (const [title, items] of [["阻断", blocks], ["待核实", review], ["提升", gains]]) {
    if (items.length) lines.push("## " + title, "", ...items.map(x => "- " + x), "");
  }
  lines.push("## 同行或同位号变化", "", "| 路径 | 新通过 | 丢失通过 | 新错配 | 找回原编号 | 丢失原编号 | 扣除明确估价后通过 | 有重试标记且原编号通过 |",
    "|---|---:|---:|---:|---:|---:|---:|---:|", ...flows.map(line), "",
    "新错配含原先未返回、现在返回错误的项。额外或重复返回只进入总分。重试标记只说明命中路径，归因需对照关闭重试的版本。推断封装仍可能计入通过。", "",
    "## 逐板等权 F1", "", "| 路径 | 前 | 后 | 提升板数 | 退步板数 | 最大退步 |", "|---|---:|---:|---:|---:|---|", ...boards.map(line), "");
  return { status, blocks, review, gains, changes, markdown: lines.join("\n") };
}
