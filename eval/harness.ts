/**
 * Accuracy evaluation harness for PDF / BOM import + LCSC matching.
 *
 * Data source: eval/data/oshwhub/<project>/ produced by tools/oshwhub-download.mjs and
 * tools/oshwhub-eda-export.mjs (real 立创EDA专业版 BOM TSV + schematic PDF + public BOM rows).
 */
import fs from "node:fs";
import path from "node:path";
import { PDFParse } from "pdf-parse";
import { itemsFromBomCsv } from "../apps/desktop/control/project-import";
import { parseSchematicPdf } from "../apps/desktop/control/source-parser";
import {
  categoryMatchesKind,
  isNonPurchasableBomLine,
  footprintPackageHint,
  inferComponentKind,
  packageMatchesHint,
  parseCapacitanceFarads,
  parseInductanceHenries,
  parseResistanceOhms,
  specMatchesExpectedValue,
  type ComponentKind,
} from "../apps/desktop/control/component-kind";
import { lookupPart, normalizeModel, type LookupPart } from "../apps/desktop/control/lcsc-lookup";
import type { ReviewItem } from "../apps/desktop/src/types";

function arg(name: string, fallback?: string): string | undefined {
  const argv = process.argv.slice(2);
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const next = argv[i + 1];
  if (!next || next.startsWith("--")) return "true";
  return next;
}

const dataRaw = String(arg("data", "eval/data/oshwhub"));
const dataDirs = dataRaw.split(",").map((d) => path.resolve(d.trim())).filter(Boolean);
const dataDir = dataDirs[0];
const projectDataDir = (p: { dataDir?: string }) => p.dataDir || dataDir;
const outFile = path.resolve(String(arg("out", "eval/results/report.json")));
const limitProjects = Number(arg("limit", "999"));
const allowCli = arg("live", "false") === "true";
const onlyDir = arg("only", "");
const suites = new Set(
  String(arg("suites", "bom,pdf"))
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
);



/* ------------------------------------------------------------------ */
/* Ground truth parsing                                                */
/* ------------------------------------------------------------------ */

import { parseGtTsv, splitRefs, blankTsvColumns, type GtRow } from "./ground-truth";
import { quoteInput } from "../apps/desktop/control/quote-input";

function normalizeValueText(raw: string): string {
  return String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[µμ]/g, "u")
    .replace(/[Ωω]/g, "ohm")
    .replace(/\s+/g, "");
}

function looksLikeModelString(raw: string): boolean {
  const t = String(raw ?? "").trim();
  if (t.length < 4 || t.length > 40) return false;
  if (!/[A-Za-z]/.test(t) || !/\d/.test(t)) return false;
  if (/\s/.test(t)) return false;
  // Passive values (10k, 100nF, 4.7uH, 24MHz) are not model numbers.
  if (/^\d+(?:\.\d+)?[pnumkKMmGg]?[fFhHΩω]?\/?.*$/.test(t) && /^[\d.]/.test(t)) {
    const front = t.split(/[\s/±]/)[0];
    if (parseResistanceOhms(front) != null || parseCapacitanceFarads(front) != null || parseInductanceHenries(front) != null) {
      return false;
    }
  }
  if (/^\d+(?:\.\d+)?(?:MHz|kHz|Hz)$/i.test(t)) return false;
  return true;
}

function validLcscCode(raw: string): string {
  const t = String(raw ?? "").trim().toUpperCase();
  return /^C[1-9]\d{0,9}$/.test(t) ? t : "";
}

function normalizePackage(raw: string): string {
  return String(raw ?? "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, "");
}

function parseCrystalHz(raw: string): number | null {
  const m = String(raw ?? "").trim().match(/^(\d+(?:\.\d+)?)\s*(GHz|MHz|kHz|Hz)$/i);
  if (!m) return null;
  const unit = m[2].toLowerCase();
  const mult = unit === "ghz" ? 1e9 : unit === "mhz" ? 1e6 : unit === "khz" ? 1e3 : 1;
  return Number(m[1]) * mult;
}

function parseValueByKind(kind: ComponentKind, raw: string | undefined): number | null {
  if (!raw) return null;
  if (kind === "resistor") return parseResistanceOhms(raw);
  if (kind === "capacitor") return parseCapacitanceFarads(raw);
  if (kind === "inductor") return parseInductanceHenries(raw);
  if (kind === "crystal") return parseCrystalHz(raw);
  return null;
}

function valuesEquivalent(kind: ComponentKind, a: string, b: string): boolean {
  const pa = parseValueByKind(kind, a);
  const pb = parseValueByKind(kind, b);
  if (pa != null && pb != null) {
    const scale = Math.max(Math.abs(pa), Math.abs(pb), 1e-18);
    return Math.abs(pa - pb) <= scale * 1e-6;
  }
  return normalizeValueText(a) === normalizeValueText(b);
}

/* ------------------------------------------------------------------ */
/* Lookup pipeline replication (mirrors POST /api/project/quote)       */
/* ------------------------------------------------------------------ */

interface LookupOutcome {
  status: "matched" | "no-result" | "skipped-exact-code" | "skipped-nonpart" | "error";
  part?: LookupPart;
  error?: string;
  query?: string;
  kind?: ComponentKind;
}

async function quoteItem(item: ReviewItem, opts: { allowCli: boolean }): Promise<LookupOutcome> {
  const { lookup, skip } = quoteInput(item);
  if (skip) return { status: "skipped-nonpart", query: "", kind: "unknown" };
  const { expectKind: hintsKind, query: searchQuery, lcsc: lookupCode, mpn: lookupMpn } = lookup;
  if (!lookupMpn && !lookupCode && !searchQuery) {
    return { status: "no-result", query: "", kind: hintsKind, error: "no-lookup-input" };
  }
  try {
    const part = await lookupPart({
      ...lookup,
      allowCli: opts.allowCli,
      silent: true,
    });
    if (!part) {
      return {
        status: "no-result",
        query: searchQuery || lookupCode || lookupMpn,
        kind: hintsKind,
        error: allowCli ? "lookup-null" : "lookup-null-offline",
      };
    }
    return { status: "matched", part, query: searchQuery || lookupCode || lookupMpn, kind: hintsKind };
  } catch (error) {
    return {
      status: "error",
      query: searchQuery || lookupCode || lookupMpn,
      kind: hintsKind,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function partMatchesGt(part: LookupPart, gt: GtRow): { ok: boolean; reason?: string; detail?: string } {
  const code = String(part.code ?? "").trim().toUpperCase();
  const expectedCode = validLcscCode(gt.supplierPart);
  const expectedKind = inferComponentKind(gt.designator, gt.footprint, gt.comment);
  const expectedPkg = footprintPackageHint(gt.footprint);
  const expectedModel = gt.mpn || (looksLikeModelString(gt.comment) ? gt.comment : "");
  if (expectedCode && code === expectedCode) return { ok: true };
  if (expectedModel && normalizeModel(part.model) === normalizeModel(expectedModel)) return { ok: true };
  if (["resistor", "capacitor", "inductor", "crystal"].includes(expectedKind)) {
    // When the BOM has no supplier code, any equivalent passive part (same family,
    // package and electrical value) is a valid match even if it is a different LCSC code.
    if (!categoryMatchesKind(part.category, expectedKind)) {
      return { ok: false, reason: "wrong-kind", detail: `want ${expectedKind}, got ${part.category}` };
    }
    if (!packageMatchesHint(part.packageName, expectedPkg)) {
      return { ok: false, reason: "wrong-package", detail: `want ${expectedPkg}, got ${part.packageName}` };
    }
    if (expectedKind !== "crystal" && !specMatchesExpectedValue(expectedKind, gt.comment, part.specs)) {
      const specVal = Object.entries(part.specs ?? {})
        .filter(([k]) => /阻值|容值|电感/.test(k))
        .map(([, v]) => v)
        .join(",");
      return { ok: false, reason: "wrong-value", detail: `want ${gt.comment}, got ${specVal || "?"}` };
    }
    return { ok: true };
  }
  if (expectedCode) {
    return { ok: false, reason: "wrong-code", detail: `want ${expectedCode}, got ${code || part.model || "?"}` };
  }
  if (expectedModel) {
    return { ok: false, reason: "wrong-model", detail: `want ${expectedModel}, got ${part.model}` };
  }
  if (!categoryMatchesKind(part.category, expectedKind)) {
    return { ok: false, reason: "wrong-kind", detail: `want ${expectedKind}, got ${part.category}` };
  }
  if (!packageMatchesHint(part.packageName, expectedPkg)) {
    return { ok: false, reason: "wrong-package", detail: `want ${expectedPkg}, got ${part.packageName}` };
  }
  if (expectedKind === "resistor" || expectedKind === "capacitor" || expectedKind === "inductor") {
    if (!specMatchesExpectedValue(expectedKind, gt.comment, part.specs)) {
      const specVal = Object.entries(part.specs ?? {})
        .filter(([k]) => /阻值|容值|电感/.test(k))
        .map(([, v]) => v)
        .join(",");
      return { ok: false, reason: "wrong-value", detail: `want ${gt.comment}, got ${specVal || "?"}` };
    }
  }
  return { ok: true };
}

/* ------------------------------------------------------------------ */
/* Metrics                                                             */
/* ------------------------------------------------------------------ */

class Counter {
  private map = new Map<string, number>();
  add(key: string, n = 1): void {
    this.map.set(key, (this.map.get(key) ?? 0) + n);
  }
  get(key: string): number {
    return this.map.get(key) ?? 0;
  }
  obj(): Record<string, number> {
    return Object.fromEntries([...this.map.entries()].sort((a, b) => b[1] - a[1]));
  }
}

interface SuiteResult {
  suite: string;
  projects: number;
  metrics: Record<string, number>;
  rates: Record<string, number>;
  failures: Array<Record<string, unknown>>;
  perProject: Array<Record<string, unknown>>;
}

function rate(num: number, den: number): number {
  return den > 0 ? Number((num / den).toFixed(4)) : 1;
}

function finalize(
  suite: string,
  projects: number,
  metrics: Record<string, number>,
  rateDefs: Record<string, [number, number]>,
  failures: Array<Record<string, unknown>>,
  perProject: Array<Record<string, unknown>>,
): SuiteResult {
  const rates: Record<string, number> = {};
  for (const [name, [n, d]] of Object.entries(rateDefs)) rates[name] = rate(n, d);
  return { suite, projects, metrics, rates, failures: failures.slice(0, 80), perProject };
}

/* ------------------------------------------------------------------ */
/* BOM evaluation                                                      */
/* ------------------------------------------------------------------ */

async function evalBomProjects(
  projects: Array<{ dir: string; name: string; dataDir?: string }>,
  variant: "raw" | "no-supplier" | "no-codes",
): Promise<SuiteResult> {
  const suite = `bom-${variant}`;
  const failures: Array<Record<string, unknown>> = [];
  const perProject: Array<Record<string, unknown>> = [];
  let totalImported = 0;
  let totalGt = 0;
  let goldenRowsMatched = 0;
  const fields = { refs: 0, qty: 0, value: 0, mpn: 0, lcsc: 0, package: 0 };
  let goldenRows = 0;
  let queryBuilt = 0;
  let queryNeeded = 0;
  let exactCodeRows = 0;
  let exactCodeCorrect = 0;
  let lcscCheckedRows = 0;
  let activeRows = 0;
  let nonPurchasableRows = 0;
  let activeMatched = 0;
  let activeCorrect = 0;
  let activeSkippedNoCache = 0;
  const reasons = new Counter();

  for (const project of projects) {
    const dir = path.join(projectDataDir(project), project.dir);
    const tsvPath = fs.existsSync(path.join(dir, "bom-eda.tsv"))
      ? path.join(dir, "bom-eda.tsv")
      : path.join(dir, "bom.csv");
    if (!fs.existsSync(tsvPath)) continue;
    let text = fs.readFileSync(tsvPath, "utf8");
    const gtRows = parseGtTsv(text);
    if (gtRows.length === 0) continue;
    if (variant === "no-supplier") text = blankTsvColumns(text, ["Supplier Part"]);
    if (variant === "no-codes") text = blankTsvColumns(text, ["Supplier Part", "Manufacturer Part"]);

    let items: ReviewItem[];
    try {
      items = itemsFromBomCsv(path.basename(tsvPath), text);
    } catch (error) {
      failures.push({ dir: project.dir, problem: "bom-parse-threw", error: String(error) });
      continue;
    }
    totalGt += gtRows.length;
    totalImported += items.length;

    const gtByRefKey = new Map<string, GtRow>();
    for (const gt of gtRows) {
      const key = [...gt.refs].sort().join(",");
      if (key && !gtByRefKey.has(key)) gtByRefKey.set(key, gt);
    }

    const projectSummary = {
      dir: project.dir,
      name: project.name,
      gt: gtRows.length,
      imported: items.length,
      fieldOk: { refs: 0, qty: 0, value: 0, mpn: 0, lcsc: 0, package: 0 },
      exactCode: 0,
      active: 0,
      matched: 0,
      valid: 0,
    };

    for (const item of items) {
      const refKey = splitRefs(item.refs).sort().join(",");
      const gt = gtByRefKey.get(refKey);
      if (!gt) {
        failures.push({ dir: project.dir, problem: "row-not-in-gt", refs: item.refs, value: item.origValue });
        continue;
      }
      goldenRowsMatched += 1;
      goldenRows += 1;
      const okRefs = splitRefs(item.refs).sort().join(",") === [...gt.refs].sort().join(",");
      const okQty = item.qty === gt.qty;
      const okValue = normalizeValueText(item.origValue ?? "") === normalizeValueText(gt.comment);
      const okMpn = normalizeModel(item.origMpn ?? "") === normalizeModel(gt.mpn);
      const expectedLcsc = validLcscCode(gt.supplierPart);
      const okLcsc = (item.origLcsc ?? "").toUpperCase() === expectedLcsc;
      if (expectedLcsc) lcscCheckedRows += 1;
      const okPackage = normalizePackage(item.origPackage ?? "") === normalizePackage(gt.footprint);
      if (okRefs) {
        fields.refs += 1;
        projectSummary.fieldOk.refs += 1;
      }
      if (okQty) {
        fields.qty += 1;
        projectSummary.fieldOk.qty += 1;
      }
      if (okValue) {
        fields.value += 1;
        projectSummary.fieldOk.value += 1;
      }
      if (okMpn) {
        fields.mpn += 1;
        projectSummary.fieldOk.mpn += 1;
      }
      if (okLcsc) {
        if (expectedLcsc) {
          fields.lcsc += 1;
          projectSummary.fieldOk.lcsc += 1;
        }
      }
      if (okPackage) {
        fields.package += 1;
        projectSummary.fieldOk.package += 1;
      }
      if (!okValue && failures.length < 120) {
        failures.push({
          dir: project.dir,
          problem: "value-mismatch",
          refs: item.refs,
          imported: item.origValue,
          expected: gt.comment,
        });
      }
      if (variant === "raw" && !okLcsc && failures.length < 120) {
        failures.push({
          dir: project.dir,
          problem: gt.supplierPart ? "lcsc-mismatch" : "lcsc-spurious",
          refs: item.refs,
          imported: item.origLcsc,
          expected: gt.supplierPart,
          value: gt.comment,
        });
      }

      const nonPurchasableItem =
        item.sourceType === "bom" &&
        isNonPurchasableBomLine({
          refs: item.refs,
          value: item.origValue,
          mpn: item.origMpn,
          lcsc: item.origLcsc,
          packageName: item.origPackage,
        });
      const needsValueLookup = !nonPurchasableItem && !item.origLcsc && !item.origMpn;
      if (needsValueLookup) {
        queryNeeded += 1;
        if (item.origQuery?.trim()) queryBuilt += 1;
      }

      // Rows whose parsed LCSC code exactly matches ground truth resolve through the deterministic code path.
      if (okLcsc && item.origLcsc) {
        exactCodeRows += 1;
        exactCodeCorrect += 1;
        projectSummary.exactCode += 1;
        continue;
      }

      const outcome = await quoteItem(item, { allowCli });
      if (outcome.status === "skipped-nonpart") {
        nonPurchasableRows += 1;
        if (failures.length < 120) {
          // not a failure; count only in metrics
        }
        continue;
      }
      activeRows += 1;
      projectSummary.active += 1;
      if (outcome.status === "no-result") {
        if (!allowCli && /offline/.test(outcome.error ?? "")) activeSkippedNoCache += 1;
        reasons.add(`no-result:${outcome.error ?? ""}`);
        if (failures.length < 120) {
          failures.push({
            dir: project.dir,
            problem: "no-match",
            refs: item.refs,
            value: item.origValue,
            mpn: item.origMpn,
            lcsc: item.origLcsc,
            query: outcome.query,
            error: outcome.error,
          });
        }
        continue;
      }
      if (outcome.status === "error") {
        reasons.add(`error:${String(outcome.error).slice(0, 60)}`);
        continue;
      }
      if (outcome.status === "matched" && outcome.part) {
        activeMatched += 1;
        projectSummary.matched += 1;
        const verdict = partMatchesGt(outcome.part, gt);
        if (verdict.ok) {
          activeCorrect += 1;
          projectSummary.valid += 1;
        } else {
          reasons.add(`invalid:${verdict.reason}`);
          if (failures.length < 120) {
            failures.push({
              dir: project.dir,
              problem: verdict.reason ?? "invalid-match",
              refs: item.refs,
              value: gt.comment,
              footprint: gt.footprint,
              expectedCode: gt.supplierPart,
              expectedMpn: gt.mpn,
              matchedCode: outcome.part.code,
              matchedModel: outcome.part.model,
              matchedPackage: outcome.part.packageName,
              matchedCategory: outcome.part.category,
              detail: verdict.detail,
              query: outcome.query,
            });
          }
        }
      }
    }
    perProject.push(projectSummary);
  }

  const metrics: Record<string, number> = {
    totalGt: totalGt,
    totalImported: totalImported,
    goldenRowsMatched,
    fieldRefsOk: fields.refs,
    fieldQtyOk: fields.qty,
    fieldValueOk: fields.value,
    fieldMpnOk: fields.mpn,
    fieldLcscOk: fields.lcsc,
    fieldPackageOk: fields.package,
    queryNeeded,
    queryBuilt,
    exactCodeRows,
    exactCodeCorrect,
    nonPurchasableRows,
    activeRows,
    activeMatched,
    activeCorrect,
    activeSkippedNoCache,
    ...Object.fromEntries(Object.entries(reasons.obj()).map(([k, v]) => [`reason_${k}`, v])),
  };
  const rateDefs: Record<string, [number, number]> = {
    rowCoverage: [goldenRowsMatched, totalGt],
    refsAccuracy: [fields.refs, goldenRows],
    qtyAccuracy: [fields.qty, goldenRows],
    valueAccuracy: [fields.value, goldenRows],
    mpnAccuracy: [fields.mpn, goldenRows],
    lcscAccuracy: [fields.lcsc, lcscCheckedRows],
    packageAccuracy: [fields.package, goldenRows],
    queryBuiltRate: [queryBuilt, queryNeeded],
    activeMatchRate: [activeMatched, activeRows],
    activeValidRate: [activeCorrect, activeMatched],
    activeCorrectRate: [activeCorrect, activeRows],
  };
  return finalize(suite, perProject.length, metrics, rateDefs, failures, perProject);
}

function extractableCodesCount(rows: GtRow[], pdfTextNorm: string): number {
  const codes = new Set<string>();
  for (const row of rows) {
    const code = row.supplierPart.toUpperCase();
    if (/^C[1-9]\d{0,9}$/.test(code) && pdfTextNorm.includes(code)) codes.add(code);
  }
  return codes.size;
}

/* ------------------------------------------------------------------ */
/* PDF evaluation                                                      */
/* ------------------------------------------------------------------ */

function isPassiveKind(kind: ComponentKind): boolean {
  return kind === "resistor" || kind === "capacitor" || kind === "inductor" || kind === "crystal";
}

async function readPdfRawText(filePath: string): Promise<string> {
  try {
    const parser = new PDFParse({ data: fs.readFileSync(filePath) });
    try {
      const result = await parser.getText();
      return (result.pages || []).map((p) => String(p.text || "")).join("\n");
    } finally {
      await parser.destroy?.();
    }
  } catch {
    return "";
  }
}

async function evalPdfProjects(
  projects: Array<{ dir: string; name: string; boards?: number; dataDir?: string }>,
): Promise<SuiteResult[]> {
  const failures: Array<Record<string, unknown>> = [];
  const perProject: Array<Record<string, unknown>> = [];

  let expectedMpns = 0;
  let mpnExtractableMatched = 0;
  let mpnExact = 0;
  let mpnPartial = 0;
  let mpnSpurious = 0;
  let mpnQtyChecked = 0;
  let mpnQtyOk = 0;
  let extractedMpnTotal = 0;

  let expectedPassiveRefs = 0;
  let extractedPassiveRefs = 0;
  let passiveRefCorrect = 0;
  let passiveRefWrongValue = 0;
  let passiveRefWrongKind = 0;
  let passiveRefUnknown = 0;
  let passiveRefDuplicate = 0;

  let pdfMpnLookup = 0;
  let pdfMpnLookupOk = 0;
  let pdfMpnLookupNoMatch = 0;
  let pdfMpnLookupWrong = 0;
  let pdfPassiveLookup = 0;
  let pdfPassiveLookupOk = 0;
  let pdfPassiveLookupSemanticOk = 0;
  let pdfPassiveLookupNoMatch = 0;
  let pdfPassiveLookupWrongKind = 0;
  let pdfPassiveLookupWrongPackage = 0;
  let pdfPassiveLookupWrongValue = 0;

  for (const project of projects) {
    const dir = path.join(projectDataDir(project), project.dir);
    const pdfPath = path.join(dir, "schematic.pdf");
    const bomPath = fs.existsSync(path.join(dir, "bom-eda.tsv"))
      ? path.join(dir, "bom-eda.tsv")
      : path.join(dir, "bom.csv");
    if (!fs.existsSync(pdfPath) || !fs.existsSync(bomPath)) continue;
    const gtRows = parseGtTsv(fs.readFileSync(bomPath, "utf8")).filter((r) => r.refs.length > 0);
    if (gtRows.length === 0) continue;

    let parsed;
    try {
      parsed = await parseSchematicPdf(pdfPath);
    } catch (error) {
      failures.push({ dir: project.dir, problem: "pdf-parse-threw", error: String(error) });
      continue;
    }
    const pdfTextNorm = normalizeModel(await readPdfRawText(pdfPath));

    const gtMpnByNorm = new Map<string, GtRow>();
    const gtByRef = new Map<string, { row: GtRow; kind: ComponentKind }>();
    const expectedPassiveRefSet = new Set<string>();
    for (const row of gtRows) {
      const n = normalizeModel(row.mpn);
      if (n) gtMpnByNorm.set(n, row);
      else if (looksLikeModelString(row.comment)) {
        const cn = normalizeModel(row.comment);
        if (cn && !gtMpnByNorm.has(cn)) gtMpnByNorm.set(cn, row);
      }
      const kind = inferComponentKind(row.designator, row.footprint, row.comment);
      for (const ref of row.refs) {
        if (!gtByRef.has(ref)) gtByRef.set(ref, { row, kind });
        if (isPassiveKind(kind) && parseValueByKind(kind, row.comment) != null) expectedPassiveRefSet.add(ref);
      }
    }
    // Only BOM MPNs whose characters actually exist in the PDF text layer can be extracted;
    // EasyEDA schematics hide many IC values (symbol only shows reference + pins).
    const extractableRows = new Set<GtRow>();
    for (const row of gtRows) {
      const model = row.mpn || (looksLikeModelString(row.comment) ? row.comment : "");
      const norm = normalizeModel(model);
      const code = validLcscCode(row.supplierPart);
      if ((norm.length >= 4 && pdfTextNorm.includes(norm)) || (code && pdfTextNorm.includes(code))) {
        extractableRows.add(row);
      }
    }
    const matchedExtractableRows = new Set<GtRow>();
    expectedMpns += extractableRows.size;
    expectedPassiveRefs += expectedPassiveRefSet.size;

    const summary = {
      dir: project.dir,
      name: project.name,
      gtRows: gtRows.length,
      extractedMpn: 0,
      mpnExact: 0,
      mpnPartial: 0,
      mpnSpurious: 0,
      extractedPassiveRefs: 0,
      passiveCorrect: 0,
      passiveWrongValue: 0,
      passiveWrongKind: 0,
      passiveUnknown: 0,
    };

    const matchedMpnNorms = new Set<string>();
    const seenPassiveRefs = new Set<string>();
    const extractedMpnItems = parsed.items.filter((it) => Boolean(it.origMpn));
    const extractedPassiveItems = parsed.items.filter(
      (it) => !it.origMpn && !it.origLcsc && Boolean(it.origValue),
    );

    for (const item of extractedMpnItems) {
      const token = normalizeModel(item.origMpn);
      extractedMpnTotal += 1;
      summary.extractedMpn += 1;
      let exactRow: GtRow | undefined = gtMpnByNorm.get(token);
      if (!exactRow && /^C[1-9]\d{0,9}$/.test(item.origMpn.toUpperCase())) {
        exactRow = gtRows.find((r) => r.supplierPart === item.origMpn.toUpperCase());
      }
      if (exactRow) {
        mpnExact += 1;
        summary.mpnExact += 1;
        matchedMpnNorms.add(normalizeModel(exactRow.mpn));
        if (extractableRows.has(exactRow)) matchedExtractableRows.add(exactRow);
        if (exactRow.qty > 0) {
          mpnQtyChecked += 1;
          if (item.qty === exactRow.qty) mpnQtyOk += 1;
          else if (failures.length < 120) {
            failures.push({
              dir: project.dir,
              problem: "pdf-mpn-qty",
              mpn: item.origMpn,
              qty: item.qty,
              expectedQty: exactRow.qty,
            });
          }
        }
      } else {
        const partial = [...gtMpnByNorm.keys()].some(
          (m) => m && (m.includes(token) || token.includes(m)) && Math.min(m.length, token.length) >= 4,
        );
        if (partial) {
          mpnPartial += 1;
          summary.mpnPartial += 1;
          if (failures.length < 120) {
            failures.push({ dir: project.dir, problem: "pdf-mpn-partial", token: item.origMpn, qty: item.qty });
          }
        } else {
          mpnSpurious += 1;
          summary.mpnSpurious += 1;
          if (failures.length < 120) {
            failures.push({ dir: project.dir, problem: "pdf-mpn-spurious", token: item.origMpn });
          }
        }
      }

      // Matching evaluation for PDF MPN items.
      {
        pdfMpnLookup += 1;
        const outcome = await quoteItem(item, { allowCli });
        if (outcome.status !== "matched" || !outcome.part) {
          pdfMpnLookupNoMatch += 1;
          if (failures.length < 120) {
            failures.push({
              dir: project.dir,
              problem: "pdf-mpn-no-match",
              token: item.origMpn,
              error: outcome.error,
            });
          }
        } else if (exactRow) {
          const verdict = partMatchesGt(outcome.part, exactRow);
          if (verdict.ok) pdfMpnLookupOk += 1;
          else {
            pdfMpnLookupWrong += 1;
            if (failures.length < 120) {
              failures.push({
                dir: project.dir,
                problem: `pdf-mpn-${verdict.reason}`,
                token: item.origMpn,
                expectedMpn: exactRow.mpn,
                expectedCode: exactRow.supplierPart,
                matchedCode: outcome.part.code,
                matchedModel: outcome.part.model,
              });
            }
          }
        } else {
          // Token itself is partial/spurious: cannot verify against ground truth; count wrong.
          pdfMpnLookupWrong += 1;
        }
      }
    }

    mpnExtractableMatched += matchedExtractableRows.size;
    for (const item of extractedPassiveItems) {
      const kind = inferComponentKind(item.refs, item.origPackage, item.origValue ?? "");
      const groupRefs = splitRefs(item.refs);
      let groupMatches = 0;
      let groupTotal = 0;
      const majorityRefs: string[] = [];
      for (const ref of groupRefs) {
        extractedPassiveRefs += 1;
        summary.extractedPassiveRefs += 1;
        if (seenPassiveRefs.has(ref)) {
          passiveRefDuplicate += 1;
          groupTotal += 1;
          continue;
        }
        seenPassiveRefs.add(ref);
        groupTotal += 1;
        const gtEntry = gtByRef.get(ref);
        if (!gtEntry) {
          passiveRefUnknown += 1;
          summary.passiveUnknown += 1;
          groupTotal += 0;
          continue;
        }
        if (!isPassiveKind(gtEntry.kind)) {
          passiveRefWrongKind += 1;
          summary.passiveWrongKind += 1;
          continue;
        }
        if (gtEntry.kind !== kind || !valuesEquivalent(gtEntry.kind, gtEntry.row.comment, item.origValue ?? "")) {
          passiveRefWrongValue += 1;
          summary.passiveWrongValue += 1;
          if (failures.length < 120) {
            failures.push({
              dir: project.dir,
              problem: "pdf-passive-wrong-value",
              ref,
              extracted: item.origValue,
              expected: gtEntry.row.comment,
              expectedRefs: gtEntry.row.designator,
            });
          }
          continue;
        }
        passiveRefCorrect += 1;
        summary.passiveCorrect += 1;
        groupMatches += 1;
        majorityRefs.push(ref);
      }

      if (majorityRefs.length === 0) continue;
      // Expected GT row for this group (by majority ref).
      const gtRow = gtByRef.get(majorityRefs[0])?.row;
      if (!gtRow) continue;
      pdfPassiveLookup += 1;
      const outcome = await quoteItem(item, { allowCli });
      if (outcome.status !== "matched" || !outcome.part) {
        pdfPassiveLookupNoMatch += 1;
        if (failures.length < 120) {
          failures.push({
            dir: project.dir,
            problem: "pdf-passive-no-match",
            ref: item.refs.slice(0, 60),
            value: item.origValue,
            package: item.origPackage,
            query: outcome.query,
            error: outcome.error,
          });
        }
        continue;
      }
      const part = outcome.part;
      const expectedKind = gtEntryKindFor(gtByRef, majorityRefs[0]);
      const expectedPkgHint = footprintPackageHint(gtRow.footprint);
      if (!categoryMatchesKind(part.category, expectedKind)) {
        pdfPassiveLookupWrongKind += 1;
        if (failures.length < 120) {
          failures.push({
            dir: project.dir,
            problem: "pdf-passive-wrong-kind",
            ref: item.refs.slice(0, 50),
            value: item.origValue,
            expectedKind,
            matchedCategory: part.category,
            matchedModel: part.model,
          });
        }
        continue;
      }
      const valOk = specMatchesExpectedValue(expectedKind, gtRow.comment, part.specs);
      const pkgOk = packageMatchesHint(part.packageName, expectedPkgHint);
      if (valOk) pdfPassiveLookupSemanticOk += 1;
      if (!valOk) {
        pdfPassiveLookupWrongValue += 1;
        if (failures.length < 120) {
          failures.push({
            dir: project.dir,
            problem: "pdf-passive-wrong-value-match",
            ref: item.refs.slice(0, 50),
            value: item.origValue,
            expectedValue: gtRow.comment,
            matchedCode: part.code,
            matchedModel: part.model,
          });
        }
      } else if (!pkgOk) {
        pdfPassiveLookupWrongPackage += 1;
        if (failures.length < 120) {
          failures.push({
            dir: project.dir,
            problem: "pdf-passive-wrong-package",
            ref: item.refs.slice(0, 50),
            value: item.origValue,
            guessedPackage: item.origPackage,
            expectedFootprint: gtRow.footprint,
            expectedPkgHint,
            matchedCode: part.code,
            matchedPackage: part.packageName,
            matchedModel: part.model,
            query: outcome.query,
          });
        }
      } else {
        pdfPassiveLookupOk += 1;
      }
    }

    perProject.push(summary);
  }

  const metrics: Record<string, number> = {
    expectedMpns,
    mpnExtractableMatched,
    extractedMpnTotal,
    mpnExact,
    mpnPartial,
    mpnSpurious,
    mpnQtyChecked,
    mpnQtyOk,
    expectedPassiveRefs,
    extractedPassiveRefs,
    passiveRefCorrect,
    passiveRefWrongValue,
    passiveRefWrongKind,
    passiveRefUnknown,
    passiveRefDuplicate,
    pdfMpnLookup,
    pdfMpnLookupOk,
    pdfMpnLookupNoMatch,
    pdfMpnLookupWrong,
    pdfPassiveLookup,
    pdfPassiveLookupOk,
    pdfPassiveLookupSemanticOk,
    pdfPassiveLookupNoMatch,
    pdfPassiveLookupWrongKind,
    pdfPassiveLookupWrongPackage,
    pdfPassiveLookupWrongValue,
  };
  const rateDefs: Record<string, [number, number]> = {
    mpnRecall: [mpnExtractableMatched, expectedMpns],
    mpnPrecision: [mpnExact, extractedMpnTotal],
    mpnExactOrPartialRate: [mpnExact + mpnPartial, extractedMpnTotal],
    mpnQtyAccuracy: [mpnQtyOk, mpnQtyChecked],
    passiveRefPrecision: [passiveRefCorrect, extractedPassiveRefs],
    passiveRefRecall: [passiveRefCorrect, expectedPassiveRefs],
    pdfMpnMatchSuccess: [pdfMpnLookupOk, pdfMpnLookup],
    pdfPassiveMatchSuccess: [pdfPassiveLookupOk, pdfPassiveLookup],
    pdfPassiveSemanticMatch: [pdfPassiveLookupSemanticOk, pdfPassiveLookup],
  };
  const parseResult = finalize("pdf-parse", perProject.length, metrics, rateDefs, failures, perProject);
  return [parseResult];
}

function gtEntryKindFor(
  map: Map<string, { row: GtRow; kind: ComponentKind }>,
  ref: string,
): ComponentKind {
  return map.get(ref)?.kind ?? "unknown";
}

/* ------------------------------------------------------------------ */
/* Main                                                                */
/* ------------------------------------------------------------------ */

async function main() {
  const allProjects: Array<{ dir: string; name: string; uuid: string; path: string; dataDir: string }> = [];
  for (const dirRoot of dataDirs) {
    const idxPath = path.join(dirRoot, "index.json");
    if (!fs.existsSync(idxPath)) continue;
    const idx = JSON.parse(fs.readFileSync(idxPath, "utf8")) as Array<{
      dir: string;
      name: string;
      uuid: string;
      path: string;
    }>;
    for (const p of idx) allProjects.push({ ...p, dataDir: dirRoot });
  }
  if (allProjects.length === 0) {
    throw new Error(`missing index.json under ${dataDirs.join(", ")} — run tools/oshwhub-download.mjs first`);
  }
  const projects = allProjects
    .filter((p) => (onlyDir ? p.dir === onlyDir : true))
    .slice(0, limitProjects);

  const results: SuiteResult[] = [];
  if (suites.has("bom")) {
    for (const variant of ["raw", "no-supplier", "no-codes"] as const) {
      const res = await evalBomProjects(projects, variant);
      results.push(res);
      const r = res.rates;
      console.log(
        `[bom-${variant}] projects=${res.projects} rows=${res.metrics.goldenRowsMatched}/${res.metrics.totalGt} ` +
          `value=${r.valueAccuracy} mpn=${r.mpnAccuracy} lcsc=${r.lcscAccuracy} pkg=${r.packageAccuracy} ` +
          `query=${r.queryBuiltRate} active=${res.metrics.activeRows} match=${r.activeMatchRate} valid=${r.activeCorrectRate}`,
      );
    }
  }
  if (suites.has("pdf")) {
    // Single-board projects only: multi-board exports currently contain just one schematic board.
    const pdfProjects: Array<{ dir: string; name: string; boards?: number; dataDir?: string }> = [];
    for (const p of projects) {
      const metaPath = path.join(projectDataDir(p), p.dir, "eda-meta.json");
      const pdfPath = path.join(projectDataDir(p), p.dir, "schematic.pdf");
      if (!fs.existsSync(metaPath) || !fs.existsSync(pdfPath)) continue;
      const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      if (Number(meta.boards) !== 1) continue;
      pdfProjects.push({ ...p, boards: meta.boards });
    }
    const res = await evalPdfProjects(pdfProjects);
    results.push(...res);
    for (const r of res) {
      const rt = r.rates;
      console.log(
        `[${r.suite}] projects=${r.projects} mpnRecall=${rt.mpnRecall} mpnPrecision=${rt.mpnPrecision} ` +
          `passivePrecision=${rt.passiveRefPrecision} passiveRecall=${rt.passiveRefRecall} ` +
          `mpnMatch=${rt.pdfMpnMatchSuccess} passiveSemantic=${rt.pdfPassiveSemanticMatch} passiveAll=${rt.pdfPassiveMatchSuccess}`,
      );
    }
  }

  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(results, null, 2));
  console.log(`report -> ${outFile}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
