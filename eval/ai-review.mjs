// Optional PI checks. Send only the row, question and local catalog evidence.
// Human labels in other fields of the file stay out of the model prompt.
import fs from "node:fs";
import path from "node:path";
import { build } from "../apps/desktop/node_modules/esbuild/lib/main.js";

const dryRun = process.argv.includes("--dry-run");
if (dryRun === process.argv.includes("--live")) throw Error("Use --dry-run for validation or --live to call the configured PI model.");
const outIndex = process.argv.indexOf("--out");
const output = outIndex < 0 ? "eval/results/v2-ai.json" : process.argv[outIndex + 1];
if (!output || output.startsWith("--")) throw Error("Missing --out file");
if (!dryRun && fs.existsSync(output)) throw Error("已有结果，请用 --out 指定新文件 " + output);
const casesIndex = process.argv.indexOf("--cases");
const samples = casesIndex < 0 ? [
  {line:"C3,C0603,22pF,CC0603KRX7R9BB104,C14663",question:"核对容值"},
  {line:"C37,C0603,4.7uF,CL05A475MP5NRNC,C23733",question:"核对封装"},
  {line:"U44,,MP1584EN,MP1584EN,",question:"能否确定完整订货后缀"},
] : JSON.parse(fs.readFileSync(process.argv[casesIndex+1], "utf8").replace(/^\uFEFF/, ""));
if (!Array.isArray(samples) || !samples.length || !samples.every(s =>
  typeof s?.line === "string" && s.line.trim() && !/[\r\n]/.test(s.line) &&
  typeof s.question === "string" && s.question.trim())) throw Error("Invalid cases. Supply an array of {line, question}.");
fs.mkdirSync(".tmp-eval", {recursive:true});
await build({
  stdin: { resolveDir:path.resolve("apps/desktop/control"),
    contents:["agent-runtime","ambiguity","project-import"].map(n=>'export * from "./'+n+'";').join("\n") },
  outfile:".tmp-eval/ai-review.mjs",bundle:true,platform:"node",format:"esm",packages:"external"
});
const {createAgentRuntime, analyzeAmbiguity, itemsFromBomCsv} = await import("../.tmp-eval/ai-review.mjs");
const items = samples.map(({line}) => {
  const rows = itemsFromBomCsv("BOM.csv","Designator,Footprint,Value,Manufacturer Part,Supplier Part\n"+line);
  if (rows.length !== 1) throw Error("Each sample must contain one BOM item.");
  return rows[0];
});
if (dryRun) {
  console.log("已解析 " + items.length + " 个样例。未调用模型，未写结果。");
  process.exit(0);
}
const runtime = createAgentRuntime({cwd:process.cwd()});
const results = [];
fs.mkdirSync(path.dirname(output),{recursive:true});
try {
  for(const [i,{line,question}] of samples.entries()) {
    const item = items[i];
    const response = await analyzeAmbiguity(item,undefined,question,p=>runtime.reviewMaterial(p));
    results.push({line,question,response});
    fs.writeFileSync(output,JSON.stringify(results,null,2));
    console.log(item.refs,response.finding);
  }
} finally { runtime.close(); }
