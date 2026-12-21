import test from "node:test";
import assert from "node:assert/strict";
import { assess, assertDisjoint, triage } from "../eval/cycle-report.mjs";

const suites = ["bom", "bom-no-supplier", "bom-no-codes", "pdf-lookup"];
function sample() {
  const audit = suites.flatMap(suite => ["code", "miss"].map((why, row) => ({
    dir:"board", suite, row, ref:"C1", expectedCode:"C" + (2000 + row),
    code:row ? undefined : "C2000", via:"参数", why
  })));
  const summary = Object.fromEntries([...suites, ...suites.map(s => s + "-sku"), "bom-import"]
    .map(suite => [suite, {expected:2, correct:1, proposed:1, incorrect:0}]));
  return {audit, report:{summary, projects:[{dir:"board", scores:summary}], failures:[]}};
}
const evaluate = (a,b) => assess(a.report,b.report,a.audit,b.audit);
function change(b, suite, why, code) {
  const row = b.audit.find(r => r.suite === suite && r.row === 1);
  Object.assign(row, {why, code});
  const correct = ["code", "nominal", "model"].includes(why);
  Object.assign(b.report.summary[suite], {correct:correct ? 2 : 1, proposed:2, incorrect:correct ? 0 : 1});
  Object.assign(b.report.summary[suite + "-sku"], {correct:why === "code" ? 2 : 1, proposed:2});
  return row;
}
test("a repeat run has no gains, even with repeated reference names", () => {
  const b = sample();
  const result = evaluate(sample(), b);
  assert.equal(result.status, "FLAT");
  assert.equal(result.changes.length, 0);
  assert.match(triage(b.report, b.audit), /miss · 参数/);
});
test("an exact recovered code counts once, matched by native row", () => {
  const b = sample();
  change(b, "bom", "code", "C2001");
  const result = evaluate(sample(), b);
  assert.equal(result.status, "GAIN");
  assert.equal(result.changes.length, 1);
  assert.equal(result.changes[0].before.row, 1);
});
test("same model cannot hide a substituted explicit supplier code", () => {
  const b = sample();
  change(b, "bom", "model", "C3000");
  const result = evaluate(sample(), b);
  assert.equal(result.status, "BLOCK");
  assert.ok(result.blocks.some(x => x.includes("指定编号")));
});
test("new PDF errors block a precision drop, estimate-only gains need review", () => {
  const b = sample();
  change(b, "pdf-lookup", "package", "C3000");
  assert.equal(evaluate(sample(), b).status, "BLOCK");
  change(b, "pdf-lookup", "nominal", "C3000").estimate = "missing";
  assert.equal(evaluate(sample(), b).status, "REVIEW");
});
test("losing a strict code is reported even when basic F1 stays flat", () => {
  const b = sample();
  const row = b.audit.find(r => r.suite === "pdf-lookup");
  Object.assign(row, {why:"nominal", code:"C2222"});
  b.report.summary["pdf-lookup-sku"].correct = 0;
  assert.equal(evaluate(sample(), b).status, "BLOCK");
});
test("a changed reference or a reused project invalidates the comparison", () => {
  const b = sample();
  b.audit[1].expectedCode = "C44";
  assert.throws(() => evaluate(sample(), b), /参考/);
  const x = {uuid:"aa", pdfHash:"a", bomHash:"b"};
  const y = {uuid:"bb", pdfHash:"c", bomHash:"d"};
  assertDisjoint([x],[y]);
  for (const key of Object.keys(x)) assert.throws(() => assertDisjoint([x], [{...y, [key]:x[key]}]), /重复/);
  assert.throws(() => assertDisjoint([], [x,x]), /重复/);
});
