/** Same-board PDF vs native EDA BOM. The default PDF test uses only the PDF. */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { itemsFromBomCsv, loadProjectFromPaths } from "../apps/desktop/control/project-import";
import { lookupPart, cliWorkspaceDir, type LookupPart } from "../apps/desktop/control/lcsc-lookup";
import { recordings } from "./replay";
import { quoteInput } from "../apps/desktop/control/quote-input";
import type { ReviewItem } from "../apps/desktop/src/types";
import { blankTsvColumns, parseGtTsv, splitRefs, type GtRow } from "./ground-truth";

function arg(name: string, fallback: string) {
  const i = process.argv.indexOf("--" + name);
  return i < 0 ? fallback : process.argv[i + 1];
}
const replayRoot = arg("replay", "");
const replay = replayRoot ? recordings(replayRoot) : undefined;
const roots = arg("data", "eval/data/validation,eval/data/validation2").split(",");
const limit = Number(arg("limit", "50"));
const offset = Number(arg("offset", "0"));
if (!Number.isSafeInteger(limit) || limit <= 0 || !Number.isSafeInteger(offset) || offset < 0) throw Error("Invalid --limit or --offset");
// Supplemental scenario only. Supply one board-level hint, like the upload
// dialog, and mark these results so they cannot be mistaken for PDF-only scores.
const simulateKnownPackage = process.argv.includes("--simulate-known-package");
const output = arg("out", simulateKnownPackage ? "eval/results/known-package.json" : "eval/results/paired.json");
// Optional paired observations for a cycle. They are produced AFTER lookup
// and do not feed the importer, the catalog search, or the scoring oracle.
const audit: object[] | undefined = process.argv.includes("--audit") ? [] : undefined;
function mostCommonPackage(rows: GtRow[]): string | undefined {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const pkg = row.footprint.match(/^(?:[RC]|RES_|CAP_)?(0201|0402|0603|0805|1206)(?!\d)/i)?.[1];
    if (!pkg) continue;
    const count = row.refs.filter(ref => /^[RC]\d+$/.test(ref)).length;
    if (count) counts.set(pkg, (counts.get(pkg) ?? 0) + count);
  }
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
}
const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const model = (s: string) => s.trim().toUpperCase().replace(/\s/g, "");
const code = (r: GtRow) => /^C[1-9]\d{0,9}$/.test(r.supplierPart) ? r.supplierPart : "";
const key = (s: string) => splitRefs(s).sort().join(",");

// Independent, intentionally limited oracle. Never call production inference,
// package matching or nominal-value parsing to judge their own answers.
const families = {
  R: { name: /电阻|分流器|resistor/i, spec: /^(?:标称)?(?:电)?阻值/, unit: /(?:ohms?|Ω|欧姆?|R)$/i },
  C: { name: /电容|capacitor/i, spec: /^(?:标称)?(?:电)?容值/, unit: /F$/i },
  L: { name: /电感|inductor/i, spec: /^电感[量值]/, unit: /H$/i },
  X: { name: /晶振|振荡器|crystal|oscillator/i, spec: /^(?:标称)?频率$/, unit: /Hz$/i },
};
type Family = keyof typeof families;
function nominal(k: Family, s: string): number | undefined {
  const token = s.trim().replace(/[µμ]/g, "u").replace(/^(\d+(?:\.\d+)?)\s+(?=[kKmMΩunpRFH])/, "$1")
    .split(/[\s±/（(,]/)[0];
  const n = token.replace(families[k].unit, "");
  const m = n.match(/^(\d+(?:\.\d+)?)([kKMmGgRrpnu]?)(\d*)$/);
  if (!m || (m[3] && m[1].includes("."))) return;
  if (k === "X" && n === token) return;
  if (k === "R" && n === token && /^(?:0201|0402|0603|0805|1206|1210|1812|2010|2512)$/.test(n)) return;
  if (k === "R" ? /[pnu]/.test(m[2]) : k === "X" ? /[pnumrR]/.test(m[2]) :
    /[kKMgGrR]/.test(m[2]) || (n === token && !/[pnu]/.test(m[2]))) return;
  const scale: Record<string, number> = { "": 1, k: 1e3, K: 1e3, M: 1e6, m: 1e-3, g: 1e9, G: 1e9, R: 1, r: 1, p: 1e-12, n: 1e-9, u: 1e-6 };
  const val = Number(m[1] + (m[3] ? "." + m[3] : "")) * scale[m[2]];
  return Number(val.toPrecision(10));
}
function passive(r: GtRow) {
  // Use the printed unit and the reference BOM's own footprint for
  // nonstandard designators (e.g. CV9). Never consult parsed PDF output.
  const prefix = r.refs[0]?.match(/^(R|C|L|Y|X|XTAL)\d+$/)?.[1];
  let k = (prefix === "Y" || prefix === "XTAL" ? "X" : prefix) as Family | undefined;
  if (!k && /^(?:CRYSTAL|OSC|XTAL)/i.test(r.footprint)) k = "X";
  if (!k && /^(?:R\d{4}|RES[-_])/i.test(r.footprint)) k = "R";
  if (!k && /^(?:C\d{4}|CAP[-_])/i.test(r.footprint)) k = "C";
  if (!k && /^(?:L\d{4}|IND[-_])/i.test(r.footprint)) k = "L";
  if (!k) return;
  const value = nominal(k, r.value);
  if (value !== undefined) return { k, value };
}
function material(r: GtRow, part: LookupPart | null): string {
  if (!part) return "miss";
  if (code(r) && part.code === code(r)) return "code";
  if (r.mpn && model(part.model) === model(r.mpn)) return "model";
  const p = passive(r);
  if (!p) return "different-part";
  const family = families[p.k];
  if (!family.name.test(part.category)) return "category";
  const spec = Object.entries(part.specs).find(([name]) => family.spec.test(name));
  // Compare both versions against the same original card text, even when
  // the older lookup did not populate a structured field.
  const resistance = p.k === "R" ? part.description.match(/\b(\d+(?:\.\d+)?[mkMG]?(?:Ω|ohms?))(?=\s|$|±)/i)?.[1] : undefined;
  const actualValue = spec?.[1] || resistance;
  if (!actualValue || nominal(p.k, actualValue) !== p.value) return "value-or-no-spec";
  if (/^HC-49S_/i.test(r.footprint)) return /^HC-49S$/i.test(part.packageName) ? "nominal" : "package";
  const pkg = r.footprint.match(/(?:^|[^0-9])(0201|0402|0603|0805|1206|1210|1812|2010|2512|3225|2520|2016|3215|5032)(?!\d)/)?.[1];
  if (!pkg || /^(?:IND|L)-SMD_L/i.test(r.footprint)) {
    const dims = r.footprint.match(/(?:[-_])L(\d+(?:\.\d+)?)-W(\d+(?:\.\d+)?)/i);
    const actual = part.packageName.match(/(\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)mm/i);
    const crystal = r.footprint.match(/(?:Crystal|OSC)_SMD_(\d{4})-/i);
    if (p.k === "X" && crystal) return part.packageName.split(/\D+/).includes(crystal[1]) ? "nominal" : "package";
    if (p.k === "X" && dims) {
      const size = String(Math.round(+dims[1] * 10)) + Math.round(+dims[2] * 10);
      return part.packageName.split(/\D+/).includes(size) ? "nominal" : "package";
    }
    if (dims && actual) return +dims[1] === +actual[1] && +dims[2] === +actual[2] ? "nominal" : "package";
    return "unverified-footprint";
  }
  if (!part.packageName.split(/\D+/).includes(pkg)) return "package";
  return "nominal";
}

type Counts = { expected: number; proposed: number; correct: number };
type Scores = Record<string, Counts>;
const scores: Scores = {};
const failures: object[] = [];
const reasons: Record<string, Record<string, number>> = {};
const projects: object[] = [];
const seen = new Set<string>();
const excluded: object[] = [];
const cacheDir = path.join(cliWorkspaceDir(), ".lcsc-cache");
const cache = fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir).filter(x => /^(search|detail)-.*\.json$/.test(x)).sort() : [];
const cacheHash = hash(cache.map(x => x + hash(fs.readFileSync(path.join(cacheDir, x)))).join("\n"));

for (const root of roots) {
  const index = JSON.parse(fs.readFileSync(path.join(root, "index.json"), "utf8"));
  for (const project of index) {
    if (projects.length >= limit) break;
    const { dir, uuid, url, name } = project;
    const base = path.join(root, dir);
    const pdf = path.join(base, "schematic.pdf");
    const bom = path.join(base, "bom-eda.tsv");
    const meta = path.join(base, "eda-meta.json");
    if (seen.has(uuid) || ![pdf, bom, meta].every(f => fs.existsSync(f)) ||
        JSON.parse(fs.readFileSync(meta, "utf8")).boards !== 1) {
      excluded.push({ dir, reason: "duplicate, missing export or multiple boards" });
      continue;
    }
    const raw = fs.readFileSync(bom, "utf8");
    const rows = parseGtTsv(raw);
    if (!rows.length || !rows.some(r => r.refs.length)) {
      excluded.push({ dir, reason: "empty reference BOM" });
      continue;
    }
    seen.add(uuid);
    if (seen.size <= offset) continue;
    const local: Scores = {};
    const pdfChipPackage = simulateKnownPackage ? mostCommonPackage(rows) : undefined;
    projects.push({ dir, uuid, url, name, root, pdfChipPackage, pdfHash: hash(fs.readFileSync(pdf)), bomHash: hash(raw), scores: local });
    const check = (suite: string, expected: boolean, proposed: boolean, correct: boolean, ref: string, why: string, detail: object) => {
      for (const map of [scores, local]) {
        const c = map[suite] ??= { expected: 0, proposed: 0, correct: 0 };
        c.expected += Number(expected);
        c.proposed += Number(proposed);
        c.correct += Number(correct);
      }
      const tally = reasons[suite] ??= {};
      tally[why] = (tally[why] || 0) + 1;
      if (!correct) failures.push({ dir, suite, ref, why, ...detail });
    };
    const quote = async (item?: ReviewItem) => {
      if (!item) return null;
      const { skip, lookup } = quoteInput(item);
      const live = item.sourceType === "schematic" ? replay?.pdf : replay?.bom;
      return skip ? null : lookupPart({ ...lookup, allowCli: !!live }, live);
    };
    const checkQuote = (suite: string, ref: string, row: GtRow, part: LookupPart | null, item?: ReviewItem) => {
      if (!code(row) && !row.mpn && !passive(row)) {
        const reason = part ? "returned-without-reference" : "no-reference";
        const unscored = reasons[suite + "-unscored"] ??= {};
        unscored[reason] = (unscored[reason] || 0) + 1;
        return;
      }
      const why = material(row, part);
      if (audit) {
        const input = item && quoteInput(item);
        const via = !input ? "无导入项" : input.skip ? "主动跳过" : input.lookup.lcsc ? "C 编号" :
          input.lookup.mpn ? "型号" : input.lookup.query ? "参数" : "无查询词";
        audit.push({ dir, suite, ref, row: row.no, why, via, code: part?.code, expectedCode: code(row) || undefined,
          estimate: part?.estimateReason ? part.estimateKind ?? "conflict" : undefined, retry: part?.retryQuery,
          footprint: item?.origPackage || undefined, package: part?.packageName || undefined,
          expectedPackage: row.footprint || undefined,
          evidence: item?.tags?.includes("图中标注封装") ? "图中标注" : item?.tags?.includes("阻容估算") ? "推断" : undefined });
      }
      if (part?.estimateReason) {
        const estimates = reasons[suite + "-estimates"] ??= {};
        estimates[why] = (estimates[why] || 0) + 1;
        const kinds = reasons[suite + "-estimate-kind"] ??= {};
        const key = part.estimateKind ?? "conflict";
        kinds[key] = (kinds[key] || 0) + 1;
      }
      const detail = { wanted: [code(row), row.mpn, row.value, row.footprint], got: part && [part.code, part.model, part.packageName] };
      check(suite, true, !!part, ["code", "model", "nominal"].includes(why), ref, why, detail);
      if (code(row)) check(suite + "-sku", true, !!part, why === "code", ref, why, detail);
    };

    for (const [suite, mask] of [
      ["bom", []], ["bom-no-supplier", ["Supplier Part"]], ["bom-no-codes", ["Supplier Part", "Manufacturer Part"]],
    ] as const) {
      const input = mask.length ? blankTsvColumns(raw, [...mask]) : raw;
      let items: ReviewItem[] = [];
      try {
        items = itemsFromBomCsv("BOM.csv", input);
      } catch (e) {
        failures.push({ dir, suite, why: String(e) });
      }
      // Some boards repeat U3 or X1. Preserve occurrences in file order.
      const byRef = new Map<string, ReviewItem[]>();
      for (const item of items) {
        const ref = key(item.refs);
        const list = byRef.get(ref) ?? [];
        list.push(item);
        byRef.set(ref, list);
      }
      for (const row of rows) {
        const ref = key(row.designator);
        const item = byRef.get(ref)?.shift();
        if (suite === "bom") {
          const ok = !!item && item.qty === row.qty && (item.origValue || "") === row.value &&
            item.origLcsc === code(row) && (!row.mpn || item.origMpn === row.mpn) && item.origPackage === row.footprint;
          check("bom-import", true, !!item, ok, ref, ok ? "ok" : "fields", { row: row.no });
        }
        checkQuote(suite, ref, row, await quote(item), item);
      }
      if (suite === "bom") for (const [ref, remaining] of byRef) {
        for (const item of remaining) check("bom-import", false, true, false, ref, "extra", { value: item.origValue });
      }
    }

    const gt = new Map<string, GtRow>();
    const ambiguous = new Set<string>();
    for (const row of rows) for (const ref of row.refs) {
      if (gt.has(ref)) ambiguous.add(ref);
      gt.set(ref, row);
    }
    for (const ref of ambiguous) {
      gt.delete(ref);
      excluded.push({ dir, ref, reason: "duplicate BOM ref, PDF only" });
    }
    const values = new Map<string, ReviewItem>();
    const models = new Map<string, ReviewItem>();
    const quotes = new Map<ReviewItem, LookupPart | null>();
    // Count each returned quote once per assigned ref, including duplicate
    // assignments and false positives outside the BOM.
    const predicted = new Set<string>();
    let items: ReviewItem[] = [];
    try {
      items = (await loadProjectFromPaths({ dir: pdf, sourceType: "schematic", pdfChipPackage })).items;
    } catch (e) {
      failures.push({ dir, suite: "pdf", why: String(e) }); // Keep every reference in the denominator.
    }
    for (const item of items) {
      quotes.set(item, await quote(item));
      const isValue = !item.origMpn && !item.origLcsc;
      const dest = isValue ? values : models;
      for (const ref of splitRefs(item.refs)) {
        if (ambiguous.has(ref)) continue;
        if (quotes.get(item)) {
          if (!gt.has(ref) || predicted.has(ref)) {
            check("pdf-lookup", false, true, false, ref, gt.has(ref) ? "duplicate" : "extra", {});
          }
          predicted.add(ref);
        }
        if (dest.has(ref)) check(isValue ? "pdf-value" : "pdf-model", false, true, false, ref, "duplicate", {});
        else dest.set(ref, item);
      }
    }
    for (const ref of new Set([...gt.keys(), ...values.keys(), ...models.keys()])) {
      const r = gt.get(ref);
      const p = r && passive(r);
      const v = values.get(ref), m = models.get(ref);
      if (p || v) {
        const ok = !!p && !!v && nominal(p.k, v.origValue || "") === p.value;
        check("pdf-value", !!p, !!v, ok, ref, ok ? "ok" : !v ? "miss" : !p ? "extra" : "wrong-value",
          { wanted: r?.value, got: v?.origValue });
      }
      const expectedModel = !!r?.mpn && !p;
      if (expectedModel || m) {
        const ok = expectedModel && !!m && (model(m.origMpn) === model(r!.mpn) || (!!m.origLcsc && m.origLcsc === code(r!)));
        check("pdf-model", expectedModel, !!m, ok, ref, ok ? "ok" : !m ? "miss" : !expectedModel ? "extra" : "wrong-model",
          { wanted: r?.mpn, got: m?.origMpn || m?.origLcsc });
      }
      const item = m && quotes.get(m) ? m : v ?? m;
      if (r) checkQuote("pdf-lookup", ref, r, item && quotes.get(item) || null, item);
    }
    console.log("[" + projects.length + "] " + dir);
  }
}
function ratio(n: number, d: number) {
  return d ? +(100 * n / d).toFixed(2) : null;
}
const summary = Object.fromEntries(Object.entries(scores).map(([suite, s]) => [suite, {
  ...s, incorrect: s.proposed - s.correct, precision: ratio(s.correct, s.proposed),
  recall: ratio(s.correct, s.expected), f1: ratio(2 * s.correct, s.proposed + s.expected),
}]));
console.table(summary);
fs.mkdirSync(path.dirname(output), { recursive: true });
fs.writeFileSync(output, JSON.stringify({ simulateKnownPackage, replayHash: replay?.hash, cacheHash, cacheFiles: cache.length, summary, reasons, projects, excluded, failures }, null, 2));
if (!projects.length || projects.length < limit) throw Error("Insufficient paired projects: " + projects.length + "/" + limit);
if (audit) fs.writeFileSync(output + ".audit.json", JSON.stringify(audit));

