import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "../apps/desktop/node_modules/esbuild/lib/main.js";

// Run the actual TypeScript import + lookup modules with a tiny, isolated catalog.
const tmp = fs.mkdtempSync(path.resolve(".tmp-import-test-"));
const repo = process.env.LCSC_REPO_DIR;
after(() => {
  if (repo == null) delete process.env.LCSC_REPO_DIR;
  else process.env.LCSC_REPO_DIR = repo;
  fs.rmSync(tmp, { recursive: true, force: true });
});
process.env.LCSC_REPO_DIR = tmp;
fs.mkdirSync(path.join(tmp, "src"));
fs.mkdirSync(path.join(tmp, ".lcsc-cache"));
fs.writeFileSync(path.join(tmp, "src", "cli.js"), "");
fs.writeFileSync(path.join(tmp, "package.json"), "{}");
const rows = [
  { code: "C1001", model: "AO3400A", category: "MOSFET", packageName: "SOT-23" },
  { code: "C1002", model: "CJ2301", category: "MOSFET", packageName: "SOT-23" },
  { code: "C1003", model: "ABC3.3", category: "LDO", packageName: "SOT-23" },
  { code: "C2001", model: "NO-SPECS", category: "贴片电阻", packageName: "0603" },
  { code: "C2002", model: "RES-102", category: "Chip Resistor", packageName: "0603", description: "RES 10.2kΩ ±1% 100mW 0603" },
  { code: "C2003", model: "RES-A", category: "贴片电阻", packageName: "0603", specs: { 阻值: "50000Ω" } },
  { code: "C2004", model: "RES-B", category: "贴片电阻", packageName: "0402", specs: { 阻值: "50kΩ" } },
  { code: "C3001", model: "CAP-A", category: "贴片电容", packageName: "0603", specs: { 容值: "0.1uF", 额定电压: "16V", 精度: "±5%" } },
  { code: "C4001", model: "X-12", category: "无源晶振", packageName: "SMD3225-4P", specs: { 频率: "12MHz" } },
];
fs.writeFileSync(path.join(tmp, ".lcsc-cache", "search-demo.json"), JSON.stringify({ data: { rows } }));
const bundle = path.join(tmp, "imports.mjs");
await build({
  stdin: {
    resolveDir: path.resolve("apps/desktop/control"),
    contents: ["project-import", "quote-input", "lcsc-lookup", "component-kind", "ambiguity"].map(n => 'export * from "./' + n + '";').join("\n"),
  },
  outfile: bundle, bundle: true, platform: "node", format: "esm", packages: "external",
});
const { itemsFromBomCsv, loadProjectFromPaths, quoteInput, lookupPart, analyzeAmbiguity, CatalogAccessError, catalogRow, packageMatchesHint, specMatchesExpectedValue } =
  await import(pathToFileURL(bundle).href);
const lookup = input => lookupPart({ ...input, allowCli: false });
const bom = line => itemsFromBomCsv("BOM.csv", "Designator,Footprint,Value,Manufacturer Part,Supplier Part\n" + line)[0];
const resolve = line => lookup(quoteInput(bom(line)).lookup);

test("BOM distinguishes capacitor footprints from embedded and explicit LCSC codes", () => {
  assert.equal(bom("C1,C1206,1nF,,").origLcsc, "");
  assert.equal(bom("C1,C1812_2,1nF,,").origLcsc, "");
  assert.equal(bom("C1,C0603,1nF,,C1206").origLcsc, "C1206");
  assert.equal(bom("U1,lib:C82942_SOT-23-5,IC,,").origLcsc, "C82942");
  assert.equal(bom("R1-R6,R0603,5K1,,").qty, 6);
  assert.equal(quoteInput(bom("C1,C0603,DNP,CAP-A,C3001")).skip, true);
});
test("native TSV path and UTF-16LE preserve the correct per-row value and refs", async () => {
  const file = path.join(tmp, "bom.tsv");
  fs.writeFileSync(file, "\uFEFF位号\tComment\tValue\t封装\t供应商编号\r\nC1,C2\tCAP\t1uF\tC0402\tC123\r\nU1\tCJ2301 S1\t\tSOT-23\t", "utf16le");
  const { items } = await loadProjectFromPaths({ dir: file, sourceType: "bom" });
  assert.deepEqual(items.map(i => [i.origValue, i.qty, i.origLcsc]), [["1uF", 2, "C123"], ["CJ2301 S1", 1, ""]]);
});
test("no fallback from a missing C-number, similar model, or package alone", async () => {
  assert.equal(await resolve("U1,SOT-23,IC,AO3400A,C9999"), null);
  assert.equal(await resolve("Q1,SOT-23,S8050,,"), null);
  assert.equal(await resolve("Q1,SOT-23,CJ2301 S1,,"), null);
  assert.equal(await resolve("U1,SOT-23,ABC33,,"), null);
  assert.equal((await resolve("U1,SOT-23,ABC3.3,,")).code, "C1003");
  assert.equal(packageMatchesHint("SSOP-8", "SOP-8"), false);
  assert.equal(packageMatchesHint("SOT-23-5", "SOT-23"), false);
});
test("nominal index requires real evidence, uses units, package and description", async () => {
  assert.equal((await resolve("R1,R0603,50 kΩ,,")).code, "C2003");
  assert.equal((await resolve("R1,R0603,10K2,,")).code, "C2002");
  assert.equal((await resolve("R1,R0402,50K,,")).code, "C2004");
  assert.equal(await resolve("R1,R0603,90K,,"), null);
  assert.equal(await resolve("R1,R0603,90K,RES-A,C2003"), null);
  assert.equal((await resolve("C1,R0603,100nF/16V(5%),,")).code, "C3001");
  assert.equal(await resolve("C1,C0603,100nF/25V,,"), null);
  assert.equal(await resolve("C1,C0603,100nF ±1%,,"), null);
  assert.equal(await resolve("C1,C0603,10uF,CAP-A,"), null);
  assert.equal(specMatchesExpectedValue("inductor", "22uH/20A", { 电感值: "22uH", 额定电流: "3A" }), false);
});
test("contradictory MPN without C-number yields a labelled estimate, preserving the source", async () => {
  const item = bom("R1,R0603,50k,RES-B,");
  const part = await lookup(quoteInput(item).lookup);
  assert.equal(part.code, "C2003");
  assert.match(part.estimateReason, /RES-B.*估价/);
  assert.equal(item.origMpn, "RES-B");
  assert.equal(item.origLcsc, "");
  assert.equal(await resolve("R1,R0603,50k,RES-B,C2004"), null);
});
test("crystals require matching frequency and package dimensions", async () => {
  assert.equal((await resolve("X1,CRYSTAL-SMD_4P-L3.2-W2.5,12MHz,,")).code, "C4001");
  assert.equal(await resolve("X1,CRYSTAL-SMD_4P-L3.2-W2.5,24MHz,,"), null);
  assert.equal(await resolve("X1,CRYSTAL-SMD_4P-L2.0-W1.6,12MHz,,"), null);
  assert.equal(await resolve("X1,OSC-SMD_4P-L3.2-W2.5,12MHz,,"), null);
});

// Small text PDF with the same outline structure as an EDA Pro export.
// No BOM or private project files are required for this regression test.
function pdfFixture(indexed, override, refsOverride) {
  const labels = override || [
    ["R1", 50, 400], ["0603", 50, 360], ["10k", 50, 370],
    ["R2", 50, 380], ["0402", 50, 342], ["22k", 50, 352],
    ["R3", 130, 400], ["10k", 130, 390], ["CV9", 220, 300], ["100nF", 220, 290],
    ["U1", 300, 300], ["CJ2301 S1", 300, 220], ["U2", 310, 230], ["AO3400A", 310, 210],
    ["U3", 400, 230], ["GPIO_42", 400, 210], ["TP1", 200, 150], ["GND", 200, 130],
  ];
  const stream = labels.map(([s,x,y]) => "BT /F 8 Tf " + x + " " + y + " Td (" + s + ") Tj ET").join("\n");
  const refs = refsOverride || ["R1","R2","R3","CV9","U1","U2","U3","TP1"];
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R " + (indexed ? "/Outlines 6 0 R" : "") + " >>",
    "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 600] /Contents 4 0 R /Resources << /Font << /F 5 0 R >> >> >>",
    "<< /Length " + stream.length + " >>\nstream\n" + stream + "\nendstream",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Type /Outlines /First 7 0 R /Last 7 0 R >>",
    "<< /Title (Componentt) /Parent 6 0 R /First 8 0 R /Last 8 0 R >>",
    "<< /Title (Parts) /Parent 7 0 R /First 9 0 R /Last " + (8 + refs.length) + " 0 R >>",
    ...refs.map((ref,i) => "<< /Title (" + ref + ") /Parent 8 0 R " + (i < refs.length-1 ? "/Next " + (10+i) + " 0 R" : "") + " >>"),
  ];
  let text = "%PDF-1.4\n";
  const xref = ["0000000000 65535 f "];
  objects.forEach((obj,i) => {
    xref.push(String(text.length).padStart(10, "0") + " 00000 n ");
    text += (i+1) + " 0 obj\n" + obj + "\nendobj\n";
  });
  const pos = text.length;
  text += "xref\n0 " + xref.length + "\n" + xref.join("\n") + "\ntrailer\n<< /Size " + xref.length + " /Root 1 0 R >>\nstartxref\n" + pos + "\n%%EOF\n";
  const file = path.join(tmp, indexed ? "eda.pdf" : "generic.pdf");
  fs.writeFileSync(file, text);
  return file;
}
test("indexed PDF retains drawing order, separates footprints and keeps full models", async () => {
  const { items } = await loadProjectFromPaths({ dir: pdfFixture(true), pdfChipPackage: "0805" });
  const byRef = Object.fromEntries(items.map(item => [item.refs, item]));
  assert.equal(byRef.R1.origValue, "10k");
  assert.equal(byRef.R1.origPackage, "0603");
  assert.equal(byRef.R2.origValue, "22k");
  assert.equal(byRef.R2.origPackage, "0402");
  assert.equal(byRef.R3.origPackage, "0805");
  assert.ok(byRef.R3.tags.includes("阻容估算"));
  assert.equal(byRef.CV9.origValue, "100nF");
  assert.equal(byRef.U1.origMpn, "CJ2301 S1");
  assert.equal(byRef.U2.origMpn, "AO3400A");
  assert.equal(items.some(i => /GPIO|GND/.test(i.origMpn)), false);
});
test("PDF without an outline retains geometric parsing", async () => {
  const { items } = await loadProjectFromPaths({ dir: pdfFixture(false) });
  assert.ok(items.some(i => i.origMpn === "AO3400A"));
  assert.ok(items.some(i => i.origValue === "10k"));
});

test("PDF chip estimates use repeated labels, board context and MLCC capacity", async () => {
  const parse = async (labels, preferred) => (await loadProjectFromPaths({
    dir: pdfFixture(true, labels), pdfChipPackage: preferred,
  })).items;
  const labels = [["R1",30,410],["10k",30,400],["0805",30,390],["R2",90,410],["0805",90,400],
    ["22k",90,390],["R3",150,410],["33k",150,400],["CV9",300,410],["22uF",300,400]];
  const items = await parse(labels);
  const byRef = ref => items.find(x => x.refs === ref);
  assert.equal(byRef("R1").origPackage,"0805");
  assert.equal(byRef("R3").origPackage,"0805");
  assert.ok(byRef("R3").tags.includes("阻容估算"));
  assert.equal((await parse(labels,"0402")).find(x=>x.refs==="R3").origPackage,"0402");
  const cap = await parse(labels.slice(-2));
  assert.equal(cap[0].origPackage,"0805");
  assert.equal((await parse(labels.slice(-2),"0603"))[0].origPackage,"0603");
});

test("PDF reads package labels printed before a reference", async () => {
  const labels = [
    ["R1", 30, 410], ["10k", 30, 400],
    ["R0805", 172.4, 395], ["R2", 140, 410], ["1%", 140, 392], ["5.1k", 140, 400],
    ["R3", 250, 410], ["22k", 250, 400],
  ];
  const { items } = await loadProjectFromPaths({ dir: pdfFixture(true, labels, ["R1", "R2", "R3"]) });
  const byRef = Object.fromEntries(items.map(item => [item.refs, item]));
  assert.equal(byRef.R2.origValue, "5.1k");
  assert.equal(byRef.R2.origPackage, "0805");
  assert.ok(byRef.R2.tags.includes("图中标注封装"));
  assert.equal(byRef.R3.origPackage, "0603");
});

test("PDF does not steal the previous symbol's trailing package", async () => {
  const labels = [
    ["R1", 30, 410], ["10k", 30, 400], ["0402", 30, 390],
    ["R2", 40, 410], ["22k", 40, 400],
    ["R3", 150, 410], ["33k", 150, 400],
  ];
  const { items } = await loadProjectFromPaths({ dir: pdfFixture(true, labels, ["R1", "R2", "R3"]) });
  const byRef = Object.fromEntries(items.map(item => [item.refs, item]));
  assert.equal(byRef.R1.origPackage, "0402");
  assert.equal(byRef.R2.origPackage, "0603");
});

test("PDF kind estimates accept a two-thirds package majority", async () => {
  const row = (ref, value, pkg, x) => {
    const out = [[ref, x, 400], [value, x, 390]];
    if (pkg) out.push([pkg, x, 380]);
    return out;
  };
  const labels = [
    ...row("R1", "10k", "0402", 30),
    ...row("R2", "20k", "0402", 90),
    ...row("R3", "30k", "0402", 150),
    ...row("R4", "40k", "0402", 210),
    ...row("R5", "50k", "0402", 270),
    ...row("R6", "60k", "0603", 330),
    ...row("R7", "70k", "0603", 390),
    ...row("R8", "80k", null, 450),
  ];
  const refs = ["R1", "R2", "R3", "R4", "R5", "R6", "R7", "R8"];
  const { items } = await loadProjectFromPaths({ dir: pdfFixture(true, labels, refs) });
  assert.equal(items.find(item => item.refs === "R8").origPackage, "0402");

  const split = [
    ...row("R1", "10k", "0402", 30),
    ...row("R2", "20k", "0402", 90),
    ...row("R3", "30k", "0402", 150),
    ...row("R4", "40k", "0603", 210),
    ...row("R5", "50k", "0603", 270),
    ...row("R6", "60k", null, 330),
  ];
  const splitItems = (await loadProjectFromPaths({
    dir: pdfFixture(true, split, ["R1", "R2", "R3", "R4", "R5", "R6"]),
  })).items;
  assert.equal(splitItems.find(item => item.refs === "R6").origPackage, "0603");
});

test("PDF imports header models but rejects adjacent net and hole labels", async () => {
  const labels = [
    ["H1", 50, 400], ["PZ254V-11-04P", 50, 360],
    ["H2", 150, 380], ["+3/5V", 180, 372],
    ["H3", 250, 360], ["Mounting", 250, 320],
    ["H4", 350, 340], ["GND", 350, 300],
    ["H5", 450, 320], ["SERVO1", 480, 312],
    ["H6", 550, 300], ["SERVO12", 580, 292],
    ["H7", 450, 120], ["AD9833", 450, 80],
    ["R1", 300, 120], ["10k", 300, 110],
  ];
  const { items } = await loadProjectFromPaths({
    dir: pdfFixture(true, labels, ["H1", "H2", "H3", "H4", "H5", "H6", "H7", "R1"]),
  });
  assert.equal(items.find(item => item.refs === "H1")?.origMpn, "PZ254V-11-04P");
  assert.equal(items.find(item => item.refs === "H7")?.origMpn, "AD9833");
  assert.equal(items.some(item => /3\/5V|Mounting|GND|SERVO/.test(item.origMpn || "")), false);
  assert.equal(items.some(item => /^(?:H2|H3|H4|H5|H6)(?:,|$)/.test(item.refs || "")), false);
});

test("retry normalizes units but still rejects the wrong package and voltage", async () => {
  const terms = [];
  const input = quoteInput(bom("C1,C0402,2n2/16V,,")).lookup;
  const cap = (code, pkg, volts) => catalogRow({code, category:"贴片电容", packageName:pkg,
    specs:{容值:"2.2nF",额定电压:volts}});
  const got = await lookupPart(input, {
    async search(q) {
      terms.push(q);
      if (terms.length === 1) return [cap("C7700","0603","50V")];
      return [cap("C7701","0402","6.3V"),cap("C7702","0402","25V")];
    },
  });
  assert.equal(got.code,"C7702");
  assert.deepEqual(terms,["贴片电容 0402 2.2nF","2.2nF 0402"]);
  assert.equal(got.retryQuery,terms[1]);
});

test("code fallback uses the MPN only to recover the specified code", async () => {
  const input = quoteInput(bom("U4,SOT-23,XYZ330,XYZ330,C6300")).lookup;
  const calls = [];
  const live = { async detail(){return null;}, async search(q){calls.push(q);return [catalogRow({code:"C6301",model:"XYZ330"})];} };
  assert.equal(await lookupPart(input,live), null);
  assert.deepEqual(calls,["XYZ330"]);
  live.search = async () => [catalogRow({code:"C6300",model:"XYZ330"})];
  assert.equal((await lookupPart(input,live)).retryQuery,"XYZ330");
});

test("an MPN found on the second page still has to match the full suffix", async () => {
  const pages = [];
  const target = "ZX3210-LF";
  const part = await lookupPart({mpn:target}, {
    async search(q,limit,silent,page){
      pages.push(page);
      const similar = catalogRow({model:target+"-Z",code:"C8811"});
      return page===1 ? Array(30).fill(similar) : [similar,catalogRow({model:target,code:"C8812"})];
    },async detail(){return null;}
  });
  assert.equal(part.code,"C8812");
  assert.deepEqual(pages,[1,2]);
});

test("missing MPN may give a labelled estimate but never changes the original model", async () => {
  const item = bom("R1,R0603,50K,UNKNOWN-MPN,");
  const estimate = await lookup(quoteInput(item).lookup);
  assert.equal(estimate.code,"C2003");
  assert.equal(estimate.estimateKind,"missing");
  assert.equal(item.origMpn,"UNKNOWN-MPN");
  assert.equal(await resolve("R1,R0402,50K,UNKNOWN-MPN,C99991"),null);
});

test("authentication challenge stops retries without reporting a missing part", async () => {
  let calls = 0;
  await assert.rejects(lookupPart({mpn:"ZZ3300",packageHint:"SOIC-8"}, {
    async search(){calls++;throw new CatalogAccessError("登录已失效");}
  }), CatalogAccessError);
  assert.equal(calls,1);
});

test("AI review uses row-only evidence, allows only a known search term and cannot write decisions", async () => {
  const item = bom("C1,C0603,22pF,CAP-A,C3001");
  item.note = "PRIVATE_NOTE";
  const before = structuredClone(item);
  const result = await analyzeAmbiguity(item,undefined,"核对容值",async prompt=>{
    assert.match(prompt,/22pF/);
    assert.match(prompt,/0.1uF/);
    assert.doesNotMatch(prompt,/PRIVATE_NOTE/);
    return JSON.stringify({finding:"标称值冲突",check:"核对容值",searchIndex:0,decision:"adopted_verified",query:"C8888"});
  });
  assert.equal(result.query,"C3001");
  assert.deepEqual(before,item);
  const invalid = await analyzeAmbiguity(item,undefined,"",async ()=>'{"finding":"未知","check":"核对","searchIndex":999}');
  assert.equal(invalid.query,undefined);
  const unsupported = await analyzeAmbiguity(item,undefined,"",async ()=> '{"finding":"C7777","check":"无","searchIndex":1}');
  assert.doesNotMatch(unsupported.finding,/C7777/);
  await assert.rejects(analyzeAmbiguity(item,undefined,"",async ()=>"not JSON"),/格式/);
});
