import fs from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type {
  Candidate,
  CheckItem,
  Level,
  Origin,
  PriceSource,
  ReviewItem,
  SpecRow,
} from "../src/types";
import { isRecord } from "./record";
import { projectTmpDir } from "./paths";
import { parseKicadSource, parseSchematicPdf, type ParsedSource } from "./source-parser";
import { buildBomLookupQuery, inferComponentKind, inferredBomCategory, isNonPurchasableBomLine } from "./component-kind";

/* ------------------------------------------------------------------ */
/* Output shapes                                                       */
/* ------------------------------------------------------------------ */

export interface AdaptedCliResult {
  projectName: string;
  notes: string;
  generatedAt: string;
  items: ReviewItem[];
  warnings: string[];
}

export interface ProjectImportSources {
  dir?: string;
  projectJsonPath?: string;
  bomPath?: string;
  resultPath?: string;
  sourceType?: "kicad" | "schematic" | "bom" | "project" | "result";
  sourcePath?: string;
}

export interface LoadedProject {
  name: string;
  notes?: string;
  items: ReviewItem[];
  sources: ProjectImportSources;
  warnings: string[];
}

/* ------------------------------------------------------------------ */
/* Small coercion helpers                                              */
/* ------------------------------------------------------------------ */

const LEVELS: Level[] = ["L0", "L1", "L2", "L3", "L4", "L5"];

function text(value: unknown, fallback = ""): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return fallback;
}

function finiteNumber(value: unknown, fallback = 0): number {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) ? n : fallback;
}

function positiveInt(value: unknown, fallback: number): number {
  const n = Math.round(finiteNumber(value, fallback));
  return n > 0 ? n : fallback;
}

function asOrigin(value: unknown): Origin {
  return value === "domestic" || value === "overseas" || value === "unknown" ? value : "unknown";
}

function formatValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map(formatValue).filter(Boolean).join(" / ");
  if (value === null || value === undefined) return "—";
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function slug(value: string): string {
  return (
    value
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "item"
  );
}

/* ------------------------------------------------------------------ */
/* CLI result.json adapter                                             */
/* ------------------------------------------------------------------ */

/**
 * CLI `node src/cli.js find` result shape: { project, generatedAt, items: [{ id, name, selected, alternatives, ... }] }.
 * Distinguished from the review-desk import shape `{ items: ReviewItem[] }` by selected/alternatives/status on items.
 */
export function looksLikeCliResult(value: unknown): boolean {
  if (!isRecord(value) || !Array.isArray(value.items)) return false;
  if (typeof value.project !== "string" || value.project.trim() === "") return false;
  if (value.items.length === 0) return true;
  return value.items.some((item) => {
    if (!isRecord(item)) return false;
    return "selected" in item || "alternatives" in item || "constraints" in item || "search" in item;
  });
}

function mapPriceSource(rawCandidate: Record<string, unknown>, capturedAt: string): PriceSource | undefined {
  const rawPrices = Array.isArray(rawCandidate.prices) ? rawCandidate.prices.filter(isRecord) : [];
  const tiers = rawPrices
    .map((tier) => ({
      min: positiveInt(tier.minQty ?? tier.min, 1),
      price: finiteNumber(tier.price, NaN),
    }))
    .filter((tier) => Number.isFinite(tier.price) && tier.price >= 0);
  const pricing = isRecord(rawCandidate.pricing) ? rawCandidate.pricing : undefined;
  const unitFromPricing = pricing && Number.isFinite(Number(pricing.unitPrice)) ? Number(pricing.unitPrice) : undefined;
  const unitFromCandidate =
    rawCandidate.unitPrice !== undefined && Number.isFinite(Number(rawCandidate.unitPrice))
      ? Number(rawCandidate.unitPrice)
      : undefined;
  const unit = unitFromPricing ?? unitFromCandidate;
  if (tiers.length === 0 && unit === undefined) return undefined;
  const source: PriceSource = {
    source: "立创商城（CLI find）",
    capturedAt,
  };
  if (tiers.length > 0) source.tiers = tiers;
  if (unit !== undefined) source.unit = unit;
  if (pricing && typeof pricing.orderQty === "number") source.note = `CLI 下单量 ${pricing.orderQty}`;
  return source;
}

function adaptCandidate(
  raw: Record<string, unknown>,
  itemId: string,
  index: number,
  generatedAt: string,
  qtyPerBoard: number,
): Candidate {
  const brand = text(raw.brand).trim() || "未知品牌";
  const mpn = text(raw.model).trim();
  const lcsc = text(raw.code).trim();
  const packageName = text(raw.packageName).trim();
  const stockText = text(raw.stockText).trim();
  const rawStock = finiteNumber(raw.stock, NaN);
  const stockFromText = finiteNumber(stockText.replace(/[^\d.]/g, ""), NaN);
  const hasApproxUnit = /[kKmM万亿]/i.test(stockText);
  const stock = Math.max(
    0,
    Math.round(
      Number.isFinite(rawStock) && (hasApproxUnit || !Number.isFinite(stockFromText))
        ? rawStock
        : Number.isFinite(stockFromText)
          ? stockFromText
          : Number.isFinite(rawStock)
            ? rawStock
            : 0,
    ),
  );
  const moqValue = raw.moq !== undefined ? positiveInt(raw.moq, 1) : undefined;

  const price = mapPriceSource(raw, generatedAt.slice(0, 10) || new Date().toISOString().slice(0, 10));
  const parts = [
    {
      brand,
      mpn,
      lcsc,
      qtyPerBoard,
      ...(price ? { price } : {}),
      ...(packageName ? { package: packageName } : {}),
    },
  ];

  const dsInfo = isRecord(raw.datasheetInfo) ? raw.datasheetInfo : undefined;
  const dsChecks = dsInfo && Array.isArray(dsInfo.checks) ? dsInfo.checks.filter(isRecord) : [];
  const checks: CheckItem[] = [];
  const verify: string[] = [];
  const risks: string[] = [];

  for (const dc of dsChecks) {
    const label = text(dc.label).trim() || "数据手册检查";
    const found = dc.found === true;
    const snippets = Array.isArray(dc.snippets) ? dc.snippets.filter(isRecord) : [];
    const firstSnippet = snippets[0];
    const check: CheckItem = { label, status: found ? "pass" : "warn" };
    if (firstSnippet && firstSnippet.page !== undefined) check.page = `PDF 第 ${formatValue(firstSnippet.page)} 页`;
    if (found) {
      check.note = firstSnippet ? text(firstSnippet.text).replace(/\s+/g, " ").slice(0, 150) : "PDF 文本中命中";
    } else {
      check.note = dc.required === true ? "必检项未在 PDF 文本中检出，需人工核对" : "PDF 文本中未检出，需人工核对";
      verify.push(`核对数据手册：${label}（未检出）`);
      risks.push(`数据手册未检出：${label}`);
    }
    checks.push(check);
  }

  if (!dsInfo || dsInfo.ok !== true) {
    const dsUrl = text(raw.datasheet).trim();
    if (dsUrl) verify.push("下载并核对企业数据手册");
    risks.push("数据手册未完成核验");
  }

  const constraintChecks = Array.isArray(raw.checks) ? raw.checks.filter(isRecord) : [];
  const specs: SpecRow[] = constraintChecks.slice(0, 12).map((check) => ({
    label: text(check.label).trim() || "约束核验",
    orig: formatValue(check.expected),
    cand: formatValue(check.actual),
    same: check.status === "pass",
  }));
  if (specs.length === 0 && isRecord(raw.specs)) {
    for (const [label, value] of Object.entries(raw.specs).slice(0, 8)) {
      specs.push({ label, orig: "—", cand: formatValue(value) });
    }
  }

  const tags = Array.isArray(raw.tags) ? raw.tags.map((tag) => text(tag)).filter(Boolean) : [];
  const strategyHits = tags.filter((tag) =>
    ["基础库", "扩展库", "RoHS", "立创现货", "数据手册"].includes(tag),
  );
  if (stock > 0 && !strategyHits.includes("立创现货")) strategyHits.push("有库存");
  if (stock <= 0) {
    risks.push("页面显示零库存");
  } else if (tags.includes("扩展库")) {
    strategyHits.push("扩展库");
  }

  if (raw.verifyError) risks.push(`详情核验提示：${text(raw.verifyError).slice(0, 120)}`);
  const verifyError = raw.verifyError === undefined || raw.verifyError === null || raw.verifyError === "" ? false : true;
  if (verifyError && !risks.some((risk) => risk.startsWith("详情核验"))) {
    risks.push("详情页核验未完成");
  }
  if (risks.length === 0) risks.push("暂无显著风险，请按数据手册与实测复核");

  const reasons = Array.isArray(raw.reasons) ? raw.reasons.map((reason) => text(reason)).filter(Boolean) : [];
  const score = Number.isFinite(Number(raw.score)) ? Number(raw.score) : undefined;
  const rationale =
    [score !== undefined ? `评分 ${score}` : "", ...reasons].filter(Boolean).join("；") ||
    text(raw.description).slice(0, 160) ||
    "CLI find 匹配（类目 / 关键词 / 约束）";

  const description = text(raw.description).replace(/\s+/g, " ").trim();
  const rawLevels = Array.isArray(raw.levels) ? raw.levels.filter((level): level is Level => LEVELS.includes(level as Level)) : [];
  const priority =
    raw.priority === "priority" || raw.priority === "suggest" || raw.priority === "sample" || raw.priority === "keep"
      ? raw.priority
      : index === 0
        ? "priority"
        : "suggest";

  const stockNoteBits = [
    stockText ? `页面库存 ${stockText}` : "",
    moqValue !== undefined ? `起订量 ${moqValue}` : "",
    text(raw.packText),
  ].filter(Boolean);

  const datasheetBits: string[] = [];
  if (dsInfo) {
    datasheetBits.push(`数据手册 · ${dsInfo.ok === true ? "已下载" : "未完成核验"}`);
    if (Number.isFinite(Number(dsInfo.totalPages))) datasheetBits.push(`${Number(dsInfo.totalPages)} 页`);
    if (typeof dsInfo.relativePath === "string" && dsInfo.relativePath) datasheetBits.push(dsInfo.relativePath);
  } else if (text(raw.datasheet)) {
    datasheetBits.push("数据手册链接可用（未下载核验）");
  }

  return {
    id: `${itemId}-c${index + 1}`,
    brand,
    mpn,
    lcsc,
    origin: asOrigin(raw.origin),
    package: packageName || text(raw.packText),
    levels: rawLevels,
    priority,
    changeNote: description ? description.slice(0, 180) : "CLI find 匹配（类目 / 关键词 / 约束）",
    parts,
    stock,
    stockNote: stockNoteBits.length > 0 ? stockNoteBits.join(" · ") : undefined,
    moq: moqValue,
    checks,
    verify,
    strategyHits: Array.from(new Set(strategyHits)),
    rationale,
    risks: Array.from(new Set(risks)).slice(0, 8),
    specs,
    datasheetNote: datasheetBits.length > 0 ? datasheetBits.join(" · ") : undefined,
  };
}

function adaptCliItem(raw: Record<string, unknown>, index: number, generatedAt: string): ReviewItem {
  const rawId = text(raw.id).trim();
  const id = rawId || `req-${index + 1}`;
  const fnLabel = text(raw.name).trim() || id;
  const qty = positiveInt(raw.qty, 1);
  const category = text(raw.category).trim() || "未分类";
  const query = text(raw.query).trim();
  const status = text(raw.status).trim();
  const note = text(raw.note).trim();
  const constraintsText = Array.isArray(raw.constraints)
    ? raw.constraints
        .map((constraint) => (isRecord(constraint) ? text(constraint.text).trim() : text(constraint).trim()))
        .filter(Boolean)
        .join("；")
    : "";

  const reference = isRecord(raw.reference) ? raw.reference : null;
  const rawCandidates: Record<string, unknown>[] = [];
  if (reference) rawCandidates.push(reference);
  if (isRecord(raw.selected)) rawCandidates.push(raw.selected);
  if (Array.isArray(raw.alternatives)) {
    for (const alt of raw.alternatives) {
      if (isRecord(alt)) rawCandidates.push(alt);
    }
  }

  const seen = new Set<string>();
  const candidates: Candidate[] = [];
  for (const rawCandidate of rawCandidates) {
    const candidate = adaptCandidate(rawCandidate, id, candidates.length, generatedAt, qty);
    const key = `${candidate.lcsc}|${candidate.mpn}`;
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push(candidate);
  }

  const origBrand = text(raw.origBrand) || text(raw.originalBrand) || (reference ? text(reference.brand) : "");
  const origMpn = text(raw.origMpn) || text(raw.originalModel) || text(raw.origModel) || (reference ? text(reference.model) : "");
  const origLcsc = text(raw.origLcsc) || (reference ? text(reference.code) : "");
  const origPackage = text(raw.origPackage) || (reference ? text(reference.packageName) : "");
  const refPrice = reference
    ? mapPriceSource(reference, generatedAt.slice(0, 10) || new Date().toISOString().slice(0, 10))
    : undefined;
  const refSpecsRaw =
    reference && isRecord(reference.specs)
      ? reference.specs
      : isRecord(raw.selected) && isRecord(raw.selected.specs)
        ? raw.selected.specs
        : null;
  const origSpecs = refSpecsRaw
    ? Object.fromEntries(
        Object.entries(refSpecsRaw)
          .map(([key, value]) => [key, formatValue(value)] as const)
          .filter(([key, value]) => key && value),
      )
    : undefined;
  const origStock = reference ? finiteNumber(reference.stock, NaN) : NaN;
  const origMoq = reference && reference.moq !== undefined ? positiveInt(reference.moq, 1) : undefined;
  const origBits = [
    query ? `需求关键词：${query}` : "",
    constraintsText ? `约束：${constraintsText}` : "",
  ].filter(Boolean);
  const noteBits = [note, status && status !== "selected" ? `CLI 状态：${status}` : ""].filter(Boolean);

  return {
    id,
    refs: text(raw.refs).trim() || id,
    qty,
    fnLabel,
    category,
    origBrand,
    origMpn,
    origLcsc,
    origOrigin: "unknown",
    origPackage,
    origParts:
      origMpn || origLcsc
        ? [
            {
              brand: origBrand,
              mpn: origMpn,
              lcsc: origLcsc,
              qtyPerBoard: qty,
              ...(origPackage ? { package: origPackage } : {}),
              ...(refPrice ? { price: refPrice } : {}),
            },
          ]
        : [],
    origNote: origBits.join("；") || undefined,
    ...(origSpecs && Object.keys(origSpecs).length > 0 ? { origSpecs } : {}),
    ...(Number.isFinite(origStock) ? { origStock: Math.max(0, Math.round(origStock)) } : {}),
    ...(origMoq ? { origMoq } : {}),
    decision: candidates.length > 0 ? "suggested" : "undecided",
    note: noteBits.join("；") || undefined,
    candidates,
    selectedCandidateId: candidates[0]?.id,
    sourceType: "result",
  };
}

/** Convert CLI `result.json` into review-desk ReviewItems (selected = candidate 1, alternatives = rest). */
export function adaptCliResult(value: unknown): AdaptedCliResult {
  if (!looksLikeCliResult(value)) {
    throw new Error("不是 CLI find 生成的 result.json（需要 project + items[].selected/alternatives）");
  }
  const result = value as Record<string, unknown>;
  const now = new Date().toISOString();
  const generatedAt = text(result.generatedAt).trim() || now;
  const projectName = text(result.project).trim() || "未命名项目";
  const notes = text(result.notes).trim();
  const rawItems = Array.isArray(result.items) ? result.items.filter(isRecord) : [];
  const items: ReviewItem[] = [];
  const warnings: string[] = [];
  const usedIds = new Set<string>();

  rawItems.forEach((raw, index) => {
    const item = adaptCliItem(raw, index, generatedAt);
    let id = item.id;
    let suffix = 2;
    while (usedIds.has(id)) {
      id = `${item.id}-${suffix}`;
      suffix += 1;
    }
    item.id = id;
    item.candidates = item.candidates.map((cand) => ({ ...cand, id: `${id}-c${cand.id.split("-c").pop()}` }));
    item.selectedCandidateId = item.candidates[0]?.id;
    usedIds.add(id);
    if (item.candidates.length === 0) {
      warnings.push(`${item.fnLabel}：没有可用候选${item.note ? `（${item.note}）` : ""}`);
    }
    items.push(item);
  });

  return { projectName, notes, generatedAt, items, warnings };
}

/* ------------------------------------------------------------------ */
/* project.json → placeholder items                                    */
/* ------------------------------------------------------------------ */

export function itemsFromProjectJson(value: unknown): { name: string; notes: string; items: ReviewItem[] } {
  if (!isRecord(value) || !Array.isArray(value.items)) {
    throw new Error("project.json 格式不正确（需要 name + items 数组）");
  }
  const name = text(value.name).trim() || "未命名项目";
  const notes = text(value.notes).trim();
  const usedIds = new Set<string>();
  const items: ReviewItem[] = [];

  value.items.forEach((raw, index) => {
    if (!isRecord(raw)) return;
    let id = text(raw.id).trim() || slug(text(raw.name) || `item-${index + 1}`);
    let suffix = 2;
    while (usedIds.has(id)) {
      id = `${text(raw.id).trim() || slug(text(raw.name) || `item-${index + 1}`)}-${suffix}`;
      suffix += 1;
    }
    usedIds.add(id);
    const fnLabel = text(raw.name).trim() || id;
    const qty = positiveInt(raw.qty, 1);
    const category = Array.isArray(raw.category)
      ? raw.category.map((entry) => text(entry)).filter(Boolean).join(" / ")
      : text(raw.category).trim();
    const query = text(raw.query).trim();
    const params: string[] = [];
    if (isRecord(raw.params)) {
      for (const [key, entry] of Object.entries(raw.params)) {
        params.push(`${key}=${formatValue(entry)}`);
      }
    }
    if (raw.package !== undefined) {
      params.push(`封装=${Array.isArray(raw.package) ? raw.package.map((entry) => formatValue(entry)).join(" / ") : formatValue(raw.package)}`);
    }
    if (raw.stock_min !== undefined) params.push(`库存≥${formatValue(raw.stock_min)}`);
    if (raw.max_unit_price !== undefined) params.push(`单价≤￥${formatValue(raw.max_unit_price)}`);
    if (raw.datasheet_checks !== undefined) {
      const labels = Array.isArray(raw.datasheet_checks)
        ? raw.datasheet_checks.map((entry) => (isRecord(entry) ? text(entry.label).trim() : text(entry).trim())).filter(Boolean)
        : [];
      if (labels.length > 0) params.push(`手册检查：${labels.join(" / ")}`);
    }
    const infoBits = [
      query ? `需求关键词：${query}` : "",
      category ? `类目：${category}` : "",
      params.length > 0 ? `约束：${params.join("；")}` : "",
    ].filter(Boolean);
    items.push({
      id,
      refs: text(raw.refs).trim() || id,
      qty,
      fnLabel,
      category: category || "未分类",
      origBrand: "",
      origMpn: "",
      origLcsc: "",
      origOrigin: "unknown",
      origPackage: "",
      origParts: [],
      origNote: infoBits.join("；") || undefined,
      decision: "undecided",
      note: text(raw.note).trim() || undefined,
      candidates: [],
    });
  });

  return { name, notes, items };
}

/* ------------------------------------------------------------------ */
/* BOM CSV → placeholder items                                         */
/* ------------------------------------------------------------------ */

function parseCsv(textInput: string, delimiter = ","): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  const input = textInput.replace(/^\uFEFF/, "");
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      field = "";
      if (row.some((cell) => cell.trim() !== "")) rows.push(row);
      row = [];
    } else if (ch !== "\r") {
      field += ch;
    }
  }
  row.push(field);
  if (row.some((cell) => cell.trim() !== "")) rows.push(row);
  return rows;
}

function detectCsvDelimiter(textInput: string): string {
  const input = textInput.replace(/^\uFEFF/, "");
  const candidates = [",", ";", "\t"];
  const counts = new Map(candidates.map((delimiter) => [delimiter, 0]));
  let inQuotes = false;
  let started = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === '"') {
      if (inQuotes && input[i + 1] === '"') {
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
      started = true;
      continue;
    }
    if (!started) {
      if (ch === "\r" || ch === "\n") continue;
      started = true;
    }
    if (!inQuotes && (ch === "\r" || ch === "\n")) break;
    if (inQuotes) continue;
    const count = counts.get(ch);
    if (count !== undefined) counts.set(ch, count + 1);
  }
  let delimiter = ",";
  let maxCount = 0;
  for (const candidate of candidates) {
    const count = counts.get(candidate) ?? 0;
    if (count > maxCount) {
      delimiter = candidate;
      maxCount = count;
    }
  }
  return delimiter;
}

const BOM_ALIASES: Record<string, string[]> = {
  refs: [
    "references",
    "reference",
    "designators",
    "designator",
    "refs",
    "ref",
    "位号",
    "元件位号",
    "设计标号",
    "项id",
    "项 id",
  ],
  value: ["value", "值", "comment", "val", "名称", "元件名称", "需求项"],
  manufacturer: ["manufacturer", "mfr", "brand", "品牌", "厂商", "厂家", "制造商"],
  mpn: [
    "mpn",
    "manufacturer part number",
    "manufacturer part",
    "part number",
    "part no",
    "型号",
    "制造商型号",
    "物料型号",
    "原型号",
  ],
  // 特定别名排在前面：KiCad 中文 BOM 同时有「编号」（行号）与「供应商编号」时，
  // 优先匹配「供应商编号」；旧版导出 BOM 只有「编号」时仍可作为 LCSC 编号读取。
  lcsc: [
    "lcsc",
    "lcsc part",
    "lcsc part number",
    "lcsc part #",
    "lcsc part no",
    "lcsc编号",
    "立创编号",
    "立创料号",
    "立创商城编号",
    "商品编号",
    "供应商编号",
    "供应商料号",
    "供应商零件编号",
    "supplier part",
    "supplier part number",
    "supplier part no",
    "supplier no",
    "supplier code",
    "编号",
  ],
  footprint: ["footprint", "package", "封装", "封装/焊盘", "焊盘"],
  qty: ["qty", "quantity", "数量", "需求数量", "下单数量", "用量", "每板数量"],
  dnp: ["dnp", "do not populate", "do not fit", "dnf", "不贴", "不焊接", "不安装"],
  description: ["description", "desc", "描述", "说明", "备注", "注释"],
};

function normalizeHeader(value: string): string {
  return value.trim().replace(/^\uFEFF/, "").toLowerCase().replace(/[\s_-]+/g, " ");
}

function findBomColumn(header: string[], aliases: string[]): number {
  let found = -1;
  let bestRank = Number.POSITIVE_INFINITY;
  header.forEach((cell, index) => {
    const rank = aliases.indexOf(cell);
    if (rank >= 0 && rank < bestRank) {
      found = index;
      bestRank = rank;
    }
  });
  return found;
}

function normalizeLcscCode(value: string): string {
  const trimmed = value.trim();
  if (/^C[1-9]\d{0,9}$/i.test(trimmed)) return trimmed.toUpperCase();
  const match = trimmed.match(/(?:^|[^A-Za-z0-9])(C[1-9]\d{0,9})(?![0-9A-Za-z])/i);
  return match ? match[1].toUpperCase() : "";
}

/**
 * KiCad bridges and 立创EDA footprints often embed the LCSC code as prefix:
 * `C82942_SOT-23-5_L3.0-W1.7-P0.95-LS2.8-BL`, `C7519_SOT-23-6_...`, `C2681529_CONN-SMD_...`.
 * Recover it when the supplier-part column is blank so lookup resolves by exact code.
 */
function lcscCodeFromFootprint(footprint: string): string {
  const cleaned = footprint.includes(":") ? footprint.split(":").slice(1).join(":") : footprint;
  // C1206 / C1210 / C1812 are capacitor footprints, including "_2" variants.
  const match = cleaned.trim().match(/^(C[1-9]\d{2,9})(?=[-_])/i);
  if (match && /^C(?:1206|1210|1808|1812|1825|2010|2220|2225|2512|2520|3216|3225|4532)$/i.test(match[1])) return "";
  return match ? match[1].toUpperCase() : "";
}

function countDesignators(refs: string): number {
  let count = 0;
  for (const raw of refs.split(/[,\s，、;；]+/)) {
    const token = raw.trim().toUpperCase();
    if (!token) continue;
    const range = token.match(/^([A-Z]+)(\d+)(?:[-~]([A-Z]*)(\d+))$/);
    if (range) {
      const prefix = range[1];
      const start = Number(range[2]);
      const endPrefix = range[3] || prefix;
      const end = Number(range[4]);
      if (endPrefix === prefix && Number.isFinite(start) && Number.isFinite(end) && end >= start && end - start <= 500) {
        count += end - start + 1;
        continue;
      }
    }
    count += 1;
  }
  return Math.max(1, count);
}

export function itemsFromBomCsv(filename: string, csvText: string): ReviewItem[] {
  const normalizedText = csvText.replace(/^\uFEFF/, "");
  const delimiter = detectCsvDelimiter(normalizedText);
  const rows = parseCsv(normalizedText, delimiter);
  if (rows.length < 2) throw new Error(`BOM 文件为空：${filename}`);
  const header = rows[0].map(normalizeHeader);
  const column: Record<string, number> = {};
  for (const [logical, aliases] of Object.entries(BOM_ALIASES)) {
    const index = findBomColumn(header, aliases);
    if (index >= 0) column[logical] = index;
  }
  if (column.refs === undefined && column.mpn === undefined && column.lcsc === undefined && column.value === undefined) {
    throw new Error(`无法识别 BOM 表头（需要 References/Value/MPN/LCSC 等列）：${filename}`);
  }
  // 立创EDA Professional exports both Comment and Value columns; Value is often blank while
  // Comment carries the component value. Keep every matching column as a per-row fallback.
  const valueColumnCandidates: number[] = [];
  for (const alias of BOM_ALIASES.value) {
    header.forEach((cell, index) => {
      if (cell === alias && !valueColumnCandidates.includes(index)) valueColumnCandidates.push(index);
    });
  }
  const cell = (row: string[], key: string): string => {
    if (key === "value" && valueColumnCandidates.length > 0) {
      for (const index of valueColumnCandidates) {
        const entry = (row[index] ?? "").trim();
        if (entry) return entry;
      }
      return "";
    }
    const index = column[key];
    return index === undefined ? "" : (row[index] ?? "").trim();
  };
  const usedIds = new Set<string>();
  const items: ReviewItem[] = [];
  rows.slice(1).forEach((row, index) => {
    if (!row.some((entry) => entry.trim() !== "")) return;
    const dnp = cell(row, "dnp").toLowerCase();
    if (["1", "true", "yes", "x", "dnp", "dnt", "dnf", "是", "不贴", "不安装"].includes(dnp)) return;
    const refs = cell(row, "refs") || `#${index + 1}`;
    const value = cell(row, "value");
    const manufacturer = cell(row, "manufacturer");
    const supplierPart = cell(row, "lcsc");
    const footprintRaw = cell(row, "footprint");
    const lcsc = normalizeLcscCode(supplierPart) || lcscCodeFromFootprint(footprintRaw);
    const mpn = cell(row, "mpn") || (supplierPart && !lcsc && !/^(?:-|N\/A|无)$/i.test(supplierPart) ? supplierPart : "");
    const description = cell(row, "description");
    if (!value && !mpn && !lcsc && !description) return;
    let id = `bom-${slug(refs)}`;
    let suffix = 2;
    while (usedIds.has(id)) {
      id = `bom-${slug(refs)}-${suffix}`;
      suffix += 1;
    }
    usedIds.add(id);
    const packageName = footprintRaw.replace(/^[\w.-]+:(?=[A-Za-z0-9])/, "");
    const qtyText = cell(row, "qty");
    const refCount = countDesignators(refs);
    const qty = qtyText ? positiveInt(qtyText, 1) : refCount;
    const fnLabel = value || description || mpn || lcsc || refs;
    const kind = inferComponentKind(refs, packageName, value);
    const nonPurchasable = isNonPurchasableBomLine({ refs, value: value || description, mpn, lcsc, packageName });
    const inferredCategory = nonPurchasable ? "非采购件" : inferredBomCategory(kind, packageName);
    const origQuery =
      !nonPurchasable && value && !mpn && !lcsc
        ? buildBomLookupQuery({ refs, packageName, value })
        : undefined;
    items.push({
      id,
      refs,
      qty,
      fnLabel,
      category: inferredCategory ?? "未分类",
      origBrand: manufacturer,
      origMpn: mpn,
      origLcsc: lcsc,
      origOrigin: "unknown",
      origPackage: packageName,
      origParts:
        mpn || lcsc || manufacturer
          ? [
              {
                brand: manufacturer,
                mpn,
                lcsc,
                qtyPerBoard: qty,
                ...(packageName ? { package: packageName } : {}),
              },
            ]
          : [],
      origNote: description || undefined,
      origValue: value || undefined,
      origQuery,
      origSpecs: {
        ...(value ? { Value: value } : {}),
        ...(packageName ? { Footprint: packageName } : {}),
        ...(description ? { Description: description } : {}),
      },
      decision: "undecided",
      candidates: [],
      sourceType: "bom",
    });
  });
  if (items.length === 0) throw new Error(`BOM 中没有可导入的物料行：${filename}`);
  return items;
}

/* ------------------------------------------------------------------ */
/* Paths / files                                                       */
/* ------------------------------------------------------------------ */

export function cleanLocalPath(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  let value = raw.trim();
  if (!value) return undefined;
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    value = value.slice(1, -1).trim();
  }
  value = value.replace(/%([^%]+)%/g, (match, name: string) => process.env[name] ?? match);
  if (!value) return undefined;
  if (isAbsolute(value)) return resolve(value);
  const workspaceRoot = findWorkspaceRoot();
  return resolve(workspaceRoot ?? process.cwd(), value);
}

function statSafe(filePath: string): fs.Stats | undefined {
  try {
    return fs.statSync(filePath);
  } catch {
    return undefined;
  }
}

function readJsonFile(filePath: string): unknown {
  const stat = statSafe(filePath);
  if (!stat || !stat.isFile()) throw new Error(`文件不存在：${filePath}`);
  if (stat.size > 50 * 1024 * 1024) throw new Error(`文件过大（>50MB）：${filePath}`);
  const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
  try {
    return JSON.parse(raw) as unknown;
  } catch (err) {
    throw new Error(`JSON 解析失败：${filePath}（${err instanceof Error ? err.message : String(err)}）`);
  }
}

function readTextFile(filePath: string): string {
  const stat = statSafe(filePath);
  if (!stat || !stat.isFile()) throw new Error(`文件不存在：${filePath}`);
  if (stat.size > 20 * 1024 * 1024) throw new Error(`文件过大（>20MB）：${filePath}`);
  const bytes = fs.readFileSync(filePath);
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("gb18030").decode(bytes);
  }
}

/** Locate the LCSC-找料软件 workspace from cwd / exe location (for auto-discovering results/<project>/result.json). */
export function findWorkspaceRoot(): string | undefined {
  const starts = [process.cwd(), dirname(process.execPath)];
  for (const start of starts) {
    let dir = resolve(start);
    for (let depth = 0; depth < 6; depth += 1) {
      if (
        fs.existsSync(join(dir, "src", "cli.js")) &&
        fs.existsSync(join(dir, "apps", "desktop"))
      ) {
        return dir;
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return undefined;
}

type JsonKind = "cli-result" | "project-json" | "unknown";

function classifyJson(value: unknown): JsonKind {
  if (looksLikeCliResult(value)) return "cli-result";
  if (isRecord(value) && Array.isArray(value.items)) {
    const looksLikeReviewDesk = value.items.some(
      (item) => isRecord(item) && Array.isArray(item.candidates) && typeof item.refs === "string",
    );
    if (!looksLikeReviewDesk) return "project-json";
  }
  return "unknown";
}

function findResultInDir(dir: string): string | undefined {
  const tmpDir = projectTmpDir(dir);
  const scanDir = (target: string): string | undefined => {
    if (!statSafe(target)?.isDirectory()) return undefined;
    const files = fs
      .readdirSync(target)
      .filter((name) => /^result(?:[._-].*)?\.json$/i.test(name))
      .map((name) => join(target, name))
      .filter((file) => statSafe(file)?.isFile())
      .sort((a, b) => (statSafe(b)?.mtimeMs ?? 0) - (statSafe(a)?.mtimeMs ?? 0));
    return files[0];
  };
  const direct = [
    join(tmpDir, "result.json"),
    join(dir, "result.json"),
    join(dir, "sourcing", "result.json"),
  ];
  for (const candidate of direct) {
    if (statSafe(candidate)?.isFile()) return candidate;
  }
  return (
    scanDir(tmpDir) ??
    scanDir(join(dir, "sourcing")) ??
    findResultUnderResultsDir(dir)
  );
}

function findResultUnderResultsDir(dir: string): string | undefined {
  const resultsDir = join(dir, "results");
  if (!statSafe(resultsDir)?.isDirectory()) return undefined;
  const files: string[] = [];
  for (const entry of fs.readdirSync(resultsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidate = join(resultsDir, entry.name, "result.json");
    if (statSafe(candidate)?.isFile()) files.push(candidate);
  }
  files.sort((a, b) => (statSafe(b)?.mtimeMs ?? 0) - (statSafe(a)?.mtimeMs ?? 0));
  return files[0];
}

function findBomInDir(dir: string): string | undefined {
  const candidates = [
    join(dir, "bom.csv"),
    join(dir, "BOM.csv"),
    join(dir, "bom.tsv"),
    join(dir, "BOM.tsv"),
    join(dir, "docs", "bom.csv"),
    join(dir, "docs", "BOM.csv"),
  ];
  return candidates.find((candidate) => statSafe(candidate)?.isFile());
}

/** Mirrors src/cli.js slugify(): CLI writes results/<slug(name)>/result.json. */
function cliResultSlug(value: string): string {
  return (
    value
      .replace(/[^\p{L}\p{N}_-]+/gu, "-")
      .replace(/^-+|-+$/g, "") || "project"
  );
}

function findWorkspaceResult(names: Array<string | undefined>): string | undefined {
  const root = findWorkspaceRoot();
  if (!root) return undefined;
  const tried = new Set<string>();
  for (const rawName of names) {
    const name = rawName?.trim();
    if (!name) continue;
    for (const dirName of [name, cliResultSlug(name)]) {
      if (!dirName || tried.has(dirName)) continue;
      tried.add(dirName);
      const candidate = join(root, "results", dirName, "result.json");
      if (statSafe(candidate)?.isFile()) return candidate;
    }
  }
  return undefined;
}

function findKicadInDir(dir: string): string | undefined {
  const direct = fs.readdirSync(dir, { withFileTypes: true });
  const preferred = direct
    .filter((entry) => entry.isFile() && /\.(kicad_pro|kicad_sch)$/i.test(entry.name))
    .map((entry) => join(dir, entry.name))
    .sort((a, b) => {
      const aPro = a.toLowerCase().endsWith(".kicad_pro") ? 0 : 1;
      const bPro = b.toLowerCase().endsWith(".kicad_pro") ? 0 : 1;
      return aPro - bPro;
    });
  if (preferred.length > 0) return preferred[0];
  // KiCad projects often nest the schematic in project/ or a sub-sheet directory.
  for (const entry of direct) {
    if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "LCSC") continue;
    const nested = findKicadInDir(join(dir, entry.name));
    if (nested) return nested;
  }
  return undefined;
}

function findSchematicPdfInDir(dir: string): string | undefined {
  const skipDir = new Set([".git", "node_modules", "LCSC", "datasheets", "results", ".lcsc-tmp"]);
  const walk = (current: string, depth: number): string[] => {
    if (depth > 2) return [];
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return [];
    }
    const files: string[] = [];
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        if (depth < 2 && !entry.name.startsWith(".") && !skipDir.has(entry.name)) {
          files.push(...walk(full, depth + 1));
        }
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".pdf")) {
        files.push(full);
      }
    }
    return files;
  };
  const pdfs = walk(dir, 0);
  if (pdfs.length === 0) return undefined;
  return (
    pdfs.find((file) => /sch|原理图|schematic/i.test(basename(file))) ||
    pdfs.find((file) => !/datasheet|规格书|手册/i.test(basename(file))) ||
    pdfs[0]
  );
}

/* ------------------------------------------------------------------ */
/* Public loader                                                       */
/* ------------------------------------------------------------------ */

export async function loadProjectFromPaths(input: {
  dir?: string;
  resultPath?: string;
  nameHint?: string;
  versionHint?: string;
  sourceType?: "auto" | "kicad" | "schematic" | "bom";
  pdfChipPackage?: string;
}): Promise<LoadedProject> {
  const dirInput = cleanLocalPath(input.dir);
  const resultInput = cleanLocalPath(input.resultPath);
  if (!dirInput && !resultInput) {
    throw new Error("请填写项目目录、原理图/KiCad/BOM 文件或分析结果文件路径");
  }
  const forceSource = input.sourceType && input.sourceType !== "auto" ? input.sourceType : undefined;

  let projectJsonData: unknown;
  let projectJsonPath: string | undefined;
  let bomText: string | undefined;
  let bomPath: string | undefined;
  let resultData: unknown;
  let resultPath: string | undefined;
  let sourceDir: string | undefined;
  let kicadInput: string | undefined;
  let schematicPdfInput: string | undefined;

  const assignFile = (filePath: string, purpose: "auto" | "result"): void => {
    const lower = filePath.toLowerCase();
    if (lower.endsWith(".csv") || lower.endsWith(".tsv")) {
      bomText = readTextFile(filePath);
      bomPath = filePath;
      return;
    }
    if (lower.endsWith(".pdf")) {
      schematicPdfInput = filePath;
      return;
    }
    if (lower.endsWith(".kicad_sch") || lower.endsWith(".kicad_pro")) {
      kicadInput = filePath;
      return;
    }
    if (lower.endsWith(".json") || purpose === "result") {
      const data = readJsonFile(filePath);
      const kind = classifyJson(data);
      if (kind === "cli-result") {
        if (purpose === "result" || !resultData) {
          resultData = data;
          resultPath = filePath;
        }
      } else if (kind === "project-json") {
        if (!projectJsonData) {
          projectJsonData = data;
          projectJsonPath = filePath;
        }
      } else {
        throw new Error(
          `无法识别 JSON 内容（需要 CLI find 生成的 result.json，或 project.json）：${filePath}`,
        );
      }
      return;
    }
    throw new Error(`不支持的文件类型（支持 .json / .csv / .tsv / .kicad_sch / .kicad_pro / .pdf）：${filePath}`);
  };

  if (dirInput) {
    const stat = statSafe(dirInput);
    if (!stat) throw new Error(`路径不存在：${dirInput}`);
    if (stat.isFile()) {
      assignFile(dirInput, "auto");
    } else if (stat.isDirectory()) {
      sourceDir = dirInput;
      if (!forceSource || forceSource === "bom") {
        const bomCandidate = findBomInDir(dirInput);
        if (bomCandidate) {
          bomText = readTextFile(bomCandidate);
          bomPath = bomCandidate;
        } else if (forceSource === "bom") {
          throw new Error(`目录中没有找到 bom.csv / BOM.csv / docs/BOM.csv：${dirInput}`);
        }
      }
      if (!forceSource || forceSource === "kicad") {
        kicadInput = findKicadInDir(dirInput);
        if (forceSource === "kicad" && !kicadInput) {
          throw new Error(`目录中没有找到 .kicad_pro / .kicad_sch 原理图文件：${dirInput}`);
        }
      }
      if (!forceSource || forceSource === "schematic") {
        schematicPdfInput = findSchematicPdfInDir(dirInput);
        if (forceSource === "schematic" && !schematicPdfInput) {
          throw new Error(`目录中没有找到原理图 PDF：${dirInput}`);
        }
      }
      if (!forceSource) {
        const projectJsonCandidate = join(dirInput, "project.json");
        if (statSafe(projectJsonCandidate)?.isFile()) {
          assignFile(projectJsonCandidate, "auto");
        }
        const resultCandidate = findResultInDir(dirInput);
        if (resultCandidate) {
          try {
            const data = readJsonFile(resultCandidate);
            if (classifyJson(data) === "cli-result") {
              resultData = data;
              resultPath = resultCandidate;
            }
          } catch (err) {
            throw new Error(
              `读取目录中的结果文件失败：${resultCandidate}（${err instanceof Error ? err.message : String(err)}）`,
            );
          }
        }
        if (!resultData) {
          const workspaceResult = findWorkspaceResult([
            input.nameHint,
            isRecord(projectJsonData) ? text(projectJsonData.name) : undefined,
            basename(dirInput),
          ]);
          if (workspaceResult) {
            const data = readJsonFile(workspaceResult);
            if (classifyJson(data) === "cli-result") {
              resultData = data;
              resultPath = workspaceResult;
            }
          }
        }
      }
    }
  }

  if (resultInput && !forceSource) {
    const resultStat = statSafe(resultInput);
    if (!resultStat) throw new Error(`分析结果文件不存在：${resultInput}`);
    if (resultStat.isDirectory()) {
      const candidate = findResultInDir(resultInput);
      if (!candidate) throw new Error(`目录中没有 .lcsc-tmp/result*.json / result.json / 旧版 sourcing/result*.json：${resultInput}`);
      assignFile(candidate, "result");
    } else {
      assignFile(resultInput, "result");
    }
  }

  let parsedSource: ParsedSource | undefined;
  let parsedSourcePath: string | undefined;
  if (forceSource === "kicad") {
    if (!kicadInput) throw new Error("未提供 KiCad 原理图/工程路径（.kicad_sch / .kicad_pro / 含 .kicad_sch 的目录）");
    parsedSource = parseKicadSource(kicadInput);
    parsedSourcePath = kicadInput;
  } else if (forceSource === "schematic") {
    if (!schematicPdfInput) throw new Error("未提供原理图 PDF 路径（.pdf / 含 PDF 的目录）");
    parsedSource = await parseSchematicPdf(schematicPdfInput, input.pdfChipPackage);
    parsedSourcePath = schematicPdfInput;
  } else if (forceSource === "bom") {
    if (!bomText || !bomPath) throw new Error(`没有读取到 BOM CSV：${dirInput || resultInput || ""}`);
  } else if (!resultData && !projectJsonData && !bomText) {
    if (kicadInput) {
      parsedSource = parseKicadSource(kicadInput);
      parsedSourcePath = kicadInput;
    } else if (schematicPdfInput) {
      parsedSource = await parseSchematicPdf(schematicPdfInput, input.pdfChipPackage);
      parsedSourcePath = schematicPdfInput;
    }
  }

  const sources: ProjectImportSources = {
    ...(sourceDir ? { dir: sourceDir } : {}),
    ...(projectJsonPath ? { projectJsonPath, sourceType: "project" as const, sourcePath: projectJsonPath } : {}),
    ...(bomPath ? { bomPath, sourceType: "bom" as const, sourcePath: bomPath } : {}),
    ...(resultPath ? { resultPath, sourceType: "result" as const, sourcePath: resultPath } : {}),
    ...(parsedSource && parsedSourcePath
      ? { sourceType: parsedSource.sourceType, sourcePath: parsedSourcePath }
      : {}),
  };

  const warnings: string[] = [];
  const projectParsed = projectJsonData ? itemsFromProjectJson(projectJsonData) : undefined;
  const bomItems = bomText && bomPath ? itemsFromBomCsv(bomPath, bomText) : undefined;
  const adapted = resultData ? adaptCliResult(resultData) : undefined;

  if (parsedSource) {
    warnings.push(...parsedSource.warnings);
    const baseName = basename(parsedSource.sourcePath).replace(/\.[^.]+$/, "");
    return {
      name:
        input.nameHint?.trim() ||
        baseName ||
        (sourceDir ? basename(sourceDir) : "") ||
        "未命名项目",
      items: parsedSource.items,
      sources,
      warnings,
    };
  }

  if (adapted) {
    warnings.push(...adapted.warnings);
    const items = adapted.items.map((item) => ({ ...item }));
    const existingIds = new Set(items.map((item) => item.id));
    if (projectParsed) {
      for (const requirement of projectParsed.items) {
        if (!existingIds.has(requirement.id)) {
          items.push(requirement);
          existingIds.add(requirement.id);
        }
      }
    }
    return {
      name: adapted.projectName || projectParsed?.name || (sourceDir ? basename(sourceDir) : "") || "未命名项目",
      notes: adapted.notes || projectParsed?.notes,
      items,
      sources,
      warnings,
    };
  }

  if (projectParsed && projectParsed.items.length > 0) {
    warnings.push(
      `仅读取到 project.json（${projectParsed.items.length} 项需求），尚未找到 CLI 分析结果；` +
        "请运行 node src/cli.js find <project.json>（默认输出到项目目录 .lcsc-tmp/）生成 result.json 后再导入。",
    );
    return {
      name: projectParsed.name || (sourceDir ? basename(sourceDir) : "") || "未命名项目",
      notes: projectParsed.notes,
      items: projectParsed.items,
      sources,
      warnings,
    };
  }

  if (bomItems) {
    warnings.push(
      `已从 BOM 解析 ${bomItems.length} 组物料；可在「立创查价」后估算整板价格，或选择单颗物料调整。`,
    );
    return {
      name:
        input.nameHint?.trim() ||
        (sourceDir ? basename(sourceDir) : basename(bomPath ?? "").replace(/\.[^.]+$/, "")) ||
        "未命名项目",
      items: bomItems,
      sources,
      warnings,
    };
  }

  if (projectParsed) {
    return {
      name: projectParsed.name || (sourceDir ? basename(sourceDir) : "") || "未命名项目",
      notes: projectParsed.notes,
      items: [],
      sources,
      warnings: ["project.json 中没有 items 需求项。"],
    };
  }

  throw new Error(
    "未找到可导入内容：请提供项目目录（含 result.json / project.json / BOM.csv / KiCad .kicad_sch / 原理图 PDF）或直接提供 .csv / .kicad_sch / .kicad_pro / .pdf / result.json 文件",
  );
}
