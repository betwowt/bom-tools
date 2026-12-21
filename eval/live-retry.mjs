// Serializable online audit of the same lookupPart code as desktop quoting.
// Only use reports from public projects. No input from the reference columns
// is supplied to lookupPart. Re-import each source row to build its query.
import fs from "node:fs";
import path from "node:path";
import { build } from "../apps/desktop/node_modules/esbuild/lib/main.js";
import { EdgeEngine } from "../src/browser/edge-engine.js";
import { LcscSession } from "../src/lcsc/session.js";
import { FileCache } from "../src/lcsc/cache.js";
import { searchUrl } from "../src/lcsc/url.js";
import { requireLogin } from "./login.mjs";

const [input, out = "eval/results/retry", limit = "24"] = process.argv.slice(2);
if (!input || !Number.isSafeInteger(+limit) || +limit < 1) throw Error("Usage: node eval/live-retry.mjs REPORT.json OUT_DIR LIMIT");
const data = JSON.parse(fs.readFileSync(input,"utf8"));
await build({
  stdin:{resolveDir:path.resolve("apps/desktop/control"), contents:["project-import","lcsc-lookup","quote-input"]
    .map(name => 'export * from "./'+name+'";').join("\n")},
  outfile:".tmp-eval/live-modules.mjs", format:"esm", packages:"external", platform:"node",bundle:true
});
const fromPdf = process.argv.includes("--pdf");
const { loadProjectFromPaths, itemsFromBomCsv, quoteInput, lookupPart, catalogRow } = await import("../.tmp-eval/live-modules.mjs");
const plan = new Map();
for (const p of data.projects) {
  const items = fromPdf
    ? (await loadProjectFromPaths({dir:path.join(p.root,p.dir,"schematic.pdf"),sourceType:"schematic"})).items
    : itemsFromBomCsv("BOM.csv",fs.readFileSync(path.join(p.root,p.dir,"bom-eda.tsv"),"utf8"));
  for (const item of items) {
    const {skip,lookup} = quoteInput(item);
    const key = lookup.lcsc || lookup.mpn || lookup.query;
    if (skip || !key || plan.has(key) || (!fromPdf && (lookup.lcsc || lookup.mpn || !lookup.packageHint ||
      !["resistor","capacitor","inductor","crystal"].includes(lookup.expectKind))) ||
      await lookupPart({...lookup, allowCli:false})) continue;
    plan.set(key, {lookup,dir:p.dir,refs:item.refs});
    if (fromPdf) break;
  }
}
requireLogin();
const engine = new EdgeEngine({headless:true});
const cache = new FileCache({dir:path.join(out,"cache"),ttlMs:Infinity});
const session = new LcscSession({engine,cache,minDelayMs:1800});
const results = [];
fs.mkdirSync(out, {recursive:true});
try {
  for (const {lookup,dir,refs} of [...plan.values()].slice(0, +limit)) {
    const attempts = [];
    const part = await lookupPart(lookup,{
      async search(query, count, _silent, pageNumber = 1){
        const page = await session.searchPage(searchUrl(query,pageNumber));
        if (page.captcha) throw Error("商城要求安全验证，停止后续查询");
        attempts.push({query,pageNumber,rows:page.rows.length});
        return page.rows.slice(0,count).map(catalogRow).filter(Boolean);
      },
      async detail(code){
        const row = await session.searchByCode(code);
        if (!row) return null;
        return catalogRow(await session.resolveDetail(code));
      }
    });
    results.push({dir,refs,lookup,attempts,part});
    console.log(results.length,lookup.lcsc || lookup.mpn || lookup.query,attempts.length,part?.code);
    fs.writeFileSync(path.join(out,"summary.json"), JSON.stringify({available:plan.size,results}, null,2));
  }
} finally { await engine.close(); }
