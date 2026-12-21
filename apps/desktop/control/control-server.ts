import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename as pathBasename, dirname as pathDirname, extname as pathExtname, join as pathJoin } from "node:path";
import type { Plugin, ViteDevServer } from "vite";
import { isRecord } from "./record";
import { DECISION_LABEL, initialBrandDictionary, initialCommonParts, initialItems, initialProject } from "../src/data";
import {
  adaptCliResult,
  cleanLocalPath,
  findWorkspaceRoot,
  loadProjectFromPaths,
  looksLikeCliResult,
  type ProjectImportSources,
} from "./project-import";
import { runDefaultStrategy } from "./strategy";
import { categoryMatchesKind, inferredBomCategory } from "./component-kind";
import { quoteInput } from "./quote-input";
import { analyzeAmbiguity } from "./ambiguity";
import { createAgentRuntime, type AgentTestOptions } from "./agent-runtime";
import { controlAppWindow, type NativeWindowAction } from "./native-window";
import {
  CatalogAccessError,
  deleteCachedParts,
  hasCachedPart,
  lookupPart,
  normalizeModel,
  searchCandidates,
  toPriceSource,
  type LookupPart,
} from "./lcsc-lookup";
import { projectTmpDir, safeFileToken } from "./paths";
import { checkSystem, installSystemComponent, openLoginWindow } from "./system-check";
import {
  activeCandidateOf,
  buildProjectDiff,
  cloneReviewItems,
  compareMaterial,
  materialSnapshot,
  nextVersionName,
  partsCostPerBoard,
} from "./version-diff";
import { DEFAULT_STRATEGY_LABEL } from "../src/types";
import type {
  ActivityEntry,
  BrandDictionary,
  Candidate,
  CheckItem,
  CommonPart,
  ControlState,
  Decision,
  Level,
  MaterialComparison,
  MaterialSnapshot,
  Origin,
  PartRef,
  PriceSource,
  ProjectDiff,
  ProjectState,
  ReviewItem,
  SpecRow,
  TaobaoRef,
  VersionInfo,
} from "../src/types";

const VIEWS = ["review", "versions", "change", "common", "chat", "settings"] as const;
const LEVELS: Level[] = ["L0", "L1", "L2", "L3", "L4", "L5"];
const ALL_DECISIONS: Decision[] = [
  "undecided",
  "suggested",
  "adopted_verified",
  "adopted_pending",
  "keep",
  "hold",
  "ignored",
];
const HUMAN_DECISIONS: Decision[] = ["adopted_verified", "adopted_pending", "keep", "hold", "ignored"];
const MAX_ACTIVITY = 80;
const MAX_AGENT_MESSAGES = 120;
const MAX_BODY = 24 * 1024 * 1024;

type LiveActor = "agent" | "human";

interface HandlerContext {
  req: IncomingMessage;
  res: ServerResponse;
  path: string;
  method: string;
  actor: LiveActor;
  actorName: string;
  state: ControlState;
  labels: Record<string, string>;
  broadcast: () => void;
  pushActivity: (actor: LiveActor | "seed", actorName: string, action: string, summary: string) => void;
}

/* ------------------------------------------------------------------ */
/* Untrusted input helpers (unknown -> typed)                          */
/* ------------------------------------------------------------------ */

function asString(value: unknown, fallback = ""): string {
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  return fallback;
}

function asNumber(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) ? n : fallback;
}

function asPositiveInt(value: unknown, fallback: number): number {
  const n = Math.round(asNumber(value, fallback));
  return n > 0 ? n : fallback;
}

function asOrigin(value: unknown, fallback: Origin): Origin {
  return value === "domestic" || value === "overseas" || value === "unknown" ? value : fallback;
}

function normalizePrice(value: unknown): PriceSource | undefined {
  if (!isRecord(value)) return undefined;
  const source = asString(value.source);
  const capturedAt = asString(value.capturedAt);
  if (!source && !capturedAt && value.unit === undefined && !Array.isArray(value.tiers)) return undefined;
  const price: PriceSource = { source, capturedAt };
  if (typeof value.unit === "number" && Number.isFinite(value.unit)) price.unit = value.unit;
  if (Array.isArray(value.tiers)) {
    price.tiers = value.tiers.filter(isRecord).map((tier) => ({
      min: asNumber(tier.min, 1),
      price: asNumber(tier.price, 0),
    }));
  }
  if (typeof value.note === "string") price.note = value.note;
  return price;
}

function normalizePart(value: unknown, defaultQty: number): PartRef {
  const p = isRecord(value) ? value : {};
  return {
    brand: asString(p.brand),
    mpn: asString(p.mpn),
    lcsc: asString(p.lcsc),
    qtyPerBoard: p.qtyPerBoard !== undefined ? asPositiveInt(p.qtyPerBoard, defaultQty) : defaultQty,
    price: normalizePrice(p.price),
    package: typeof p.package === "string" ? p.package : undefined,
  };
}

function normalizeLevels(value: unknown): Level[] {
  if (!Array.isArray(value)) return [];
  return value.filter((level): level is Level => typeof level === "string" && LEVELS.includes(level as Level));
}

function normalizeChecks(value: unknown): CheckItem[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isRecord).map((c) => {
    const status = c.status === "pass" || c.status === "warn" ? c.status : "unknown";
    const item: CheckItem = { label: asString(c.label), status };
    if (typeof c.page === "string") item.page = c.page;
    if (typeof c.note === "string") item.note = c.note;
    return item;
  });
}

function normalizeSpecs(value: unknown): SpecRow[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isRecord).map((s) => {
    const row: SpecRow = { label: asString(s.label), orig: asString(s.orig), cand: asString(s.cand) };
    if (typeof s.same === "boolean") row.same = s.same;
    return row;
  });
}

function normalizeTaobaoRef(value: unknown): TaobaoRef | undefined {
  if (!isRecord(value)) return undefined;
  return { price: asNumber(value.price, 0), note: asString(value.note), when: asString(value.when) };
}

function normalizeCandidate(raw: unknown, itemId: string, index: number): Candidate {
  const c = isRecord(raw) ? raw : {};
  const priority =
    c.priority === "priority" || c.priority === "suggest" || c.priority === "sample" || c.priority === "keep"
      ? c.priority
      : "suggest";
  return {
    id: asString(c.id) || `${itemId}-c${index + 1}`,
    brand: asString(c.brand, "待确认") || "待确认",
    mpn: asString(c.mpn),
    lcsc: asString(c.lcsc),
    origin: asOrigin(c.origin, "unknown"),
    package: asString(c.package),
    levels: normalizeLevels(c.levels),
    priority,
    changeNote: asString(c.changeNote),
    parts: Array.isArray(c.parts) ? c.parts.map((p) => normalizePart(p, 1)) : [],
    stock: Math.max(0, Math.round(asNumber(c.stock, 0))),
    stockNote: typeof c.stockNote === "string" ? c.stockNote : undefined,
    moq: c.moq !== undefined ? asPositiveInt(c.moq, 1) : undefined,
    checks: normalizeChecks(c.checks),
    verify: Array.isArray(c.verify) ? c.verify.map((v) => asString(v)).filter(Boolean) : [],
    strategyHits: Array.isArray(c.strategyHits) ? c.strategyHits.map((h) => asString(h)).filter(Boolean) : [],
    rationale: asString(c.rationale),
    risks: Array.isArray(c.risks) ? c.risks.map((r) => asString(r)).filter(Boolean) : [],
    specs: normalizeSpecs(c.specs),
    taobaoRef: normalizeTaobaoRef(c.taobaoRef),
    datasheetNote: typeof c.datasheetNote === "string" ? c.datasheetNote : undefined,
  };
}

function normalizeItem(raw: unknown, existing: ReviewItem | undefined): ReviewItem {
  const r = isRecord(raw) ? raw : {};
  const id = asString(r.id) || (existing ? existing.id : "");
  if (!id) throw new Error("item.id 必填");
  const qtyDefault = r.qty !== undefined ? asPositiveInt(r.qty, existing?.qty ?? 1) : existing?.qty ?? 1;
  const base: ReviewItem = existing
    ? structuredClone(existing)
    : {
        id,
        refs: asString(r.refs),
        qty: qtyDefault,
        fnLabel: asString(r.fnLabel),
        category: asString(r.category, "未分类"),
        origBrand: asString(r.origBrand),
        origMpn: asString(r.origMpn),
        origLcsc: asString(r.origLcsc),
        origOrigin: asOrigin(r.origOrigin, "unknown"),
        origPackage: asString(r.origPackage),
        origParts: [],
        decision: "suggested",
        candidates: [],
      };
  const merged: ReviewItem = {
    ...base,
    id,
    refs: r.refs !== undefined ? asString(r.refs) : base.refs,
    qty: qtyDefault,
    qtyLabel: typeof r.qtyLabel === "string" ? r.qtyLabel : base.qtyLabel,
    fnLabel: r.fnLabel !== undefined ? asString(r.fnLabel) : base.fnLabel,
    category: r.category !== undefined ? asString(r.category) : base.category,
    origBrand: r.origBrand !== undefined ? asString(r.origBrand) : base.origBrand,
    origMpn: r.origMpn !== undefined ? asString(r.origMpn) : base.origMpn,
    origLcsc: r.origLcsc !== undefined ? asString(r.origLcsc) : base.origLcsc,
    origOrigin: r.origOrigin !== undefined ? asOrigin(r.origOrigin, base.origOrigin) : base.origOrigin,
    origPackage: r.origPackage !== undefined ? asString(r.origPackage) : base.origPackage,
    origNote: typeof r.origNote === "string" ? r.origNote : base.origNote,
    origQuery: typeof r.origQuery === "string" ? r.origQuery : base.origQuery,
    origValue:
      r.origValue !== undefined ? asString(r.origValue) : base.origValue,
    origSpecs:
      isRecord(r.origSpecs)
        ? Object.fromEntries(
            Object.entries(r.origSpecs)
              .map(([k, v]) => [k, asString(v)] as const)
              .filter(([k, v]) => k && v),
          )
        : base.origSpecs,
    origStock:
      r.origStock !== undefined ? Math.max(0, Math.round(asNumber(r.origStock, base.origStock ?? 0))) : base.origStock,
    origMoq:
      r.origMoq !== undefined ? asPositiveInt(r.origMoq, base.origMoq ?? 1) : base.origMoq,
    sourceType: (() => {
      const raw = r.sourceType;
      if (raw === "kicad" || raw === "schematic" || raw === "bom" || raw === "project" || raw === "result") return raw;
      return base.sourceType;
    })(),
    note: typeof r.note === "string" ? r.note : base.note,
    keepReason: typeof r.keepReason === "string" ? r.keepReason : base.keepReason,
    commonPart: typeof r.commonPart === "string" ? r.commonPart : base.commonPart,
    tags: Array.isArray(r.tags) ? r.tags.map((t) => asString(t)).filter(Boolean) : base.tags,
    origParts: Array.isArray(r.origParts)
      ? r.origParts.map((p) => normalizePart(p, qtyDefault))
      : base.origParts,
    candidates: Array.isArray(r.candidates)
      ? r.candidates.map((c, i) => normalizeCandidate(c, id, i))
      : base.candidates,
    selectedCandidateId:
      typeof r.selectedCandidateId === "string" ? r.selectedCandidateId : base.selectedCandidateId,
    // needsReview / lastAgentUpdate are owned by the server, never trusted from input
    needsReview: existing?.needsReview,
    lastAgentUpdate: existing?.lastAgentUpdate,
  };
  if (typeof r.decision === "string" && (ALL_DECISIONS as string[]).includes(r.decision)) {
    merged.decision = r.decision as Decision;
  }
  if (!merged.candidates.some((c) => c.id === merged.selectedCandidateId)) {
    merged.selectedCandidateId = merged.candidates[0]?.id;
  }
  return merged;
}

function normalizeCommonPart(raw: unknown, existing?: CommonPart): CommonPart {
  const r = isRecord(raw) ? raw : {};
  const base: CommonPart = existing ?? {
    id: "",
    lcsc: "",
    brand: "",
    mpn: "",
    origin: "unknown",
    category: "未分类",
    scenarioTags: [],
    specs: "",
    package: "",
    rank: "可用",
    priceText: "—",
    stockText: "—",
    usedIn: "Agent 提交",
    note: "",
  };
  const rank =
    r.rank === "首选" || r.rank === "可用" || r.rank === "备选" ? r.rank : base.rank;
  const merged: CommonPart = {
    ...base,
    lcsc: asString(r.lcsc, base.lcsc).trim(),
    brand: asString(r.brand, base.brand).trim() || "待识别",
    mpn: asString(r.mpn, base.mpn).trim() || "待确认",
    origin: r.origin !== undefined ? asOrigin(r.origin, base.origin) : base.origin,
    category: asString(r.category, base.category) || "未分类",
    scenarioTags: Array.isArray(r.scenarioTags)
      ? r.scenarioTags.map((t) => asString(t)).filter(Boolean)
      : base.scenarioTags,
    specs: asString(r.specs, base.specs),
    package: asString(r.package, base.package) || "—",
    rank,
    priceText: asString(r.priceText, base.priceText),
    stockText: asString(r.stockText, base.stockText),
    usedIn: asString(r.usedIn, base.usedIn),
    note: r.note === undefined ? base.note : asString(r.note),
  };
  merged.id = asString(r.id) || base.id || `cp-agent-${crypto.randomUUID().slice(0, 8)}`;
  if (!merged.lcsc && !merged.mpn) throw new Error("常用料至少需要 lcsc 或 mpn");
  return merged;
}

function clampText(value: string, max: number): string {
  const text = value.replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
}

function cleanBrandList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    const label = asString(raw).replace(/\s+/g, " ").trim().slice(0, 80);
    if (!label) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(label);
    if (out.length >= 300) break;
  }
  return out;
}

function normalizeBrandDictionary(value: unknown, fallback?: BrandDictionary): BrandDictionary {
  const raw = isRecord(value) ? value : {};
  const domestic = cleanBrandList(raw.domestic);
  const overseas = cleanBrandList(raw.overseas);
  if (domestic === null && overseas === null) {
    return structuredClone(fallback ?? initialBrandDictionary);
  }
  return {
    domestic: domestic ?? [],
    overseas: overseas ?? [],
    updatedAt: asString(raw.updatedAt).trim() || nowIso(),
  };
}

let activeBrandDictionary: BrandDictionary = structuredClone(initialBrandDictionary);

function brandAliases(entry: string): string[] {
  const whole = entry.trim().toLowerCase();
  if (!whole) return [];
  const aliases = new Set<string>([whole]);
  for (const part of whole.split(/[\/|,，;；]+/).map((s) => s.trim()).filter(Boolean)) {
    aliases.add(part);
    for (const token of part.split(/\s+/).filter(Boolean)) aliases.add(token);
  }
  return [...aliases];
}

function brandMatchesEntry(brand: string, entry: string): boolean {
  const b = brand.trim().toLowerCase();
  if (!b) return false;
  const compactB = b.replace(/[^a-z0-9\u4e00-\u9fff]+/g, "");
  const bTokens = b.split(/[^a-z0-9\u4e00-\u9fff]+/).filter(Boolean);
  for (const alias of brandAliases(entry)) {
    const compactA = alias.replace(/[^a-z0-9\u4e00-\u9fff]+/g, "");
    if (!compactA) continue;
    if (compactB === compactA || bTokens.includes(alias)) return true;
    if (compactA.length >= 4 && compactB.includes(compactA)) return true;
    if (compactB.length >= 4 && compactA.includes(compactB)) return true;
  }
  return false;
}

function formatCommonPriceText(part: LookupPart): string {
  const tiers = [...part.prices].sort((a, b) => a.min - b.min);
  const prices = tiers.map((tier) => tier.price).filter((value) => Number.isFinite(value));
  if (prices.length === 0) return "—";
  const low = Math.min(...prices);
  const high = Math.max(...prices);
  const fmt = (value: number) => String(Number(value.toFixed(4)));
  if (low === high) {
    const tier = tiers.find((item) => item.price === low);
    return `￥${fmt(low)}${tier && tier.min > 1 ? ` @${tier.min}` : ""}`;
  }
  return `￥${fmt(low)}–${fmt(high)}`;
}

function formatCommonStockText(part: LookupPart): string {
  if (part.stock != null) {
    if (part.stock === 0) return "零库存";
    return part.stock.toLocaleString("en-US");
  }
  return part.stockText.trim() || "—";
}

function commonPartDraftFromLookup(part: LookupPart, input: { lcsc?: string; mpn?: string }): CommonPart {
  const lcsc = normalizeLookupCode(part.code) || normalizeLookupCode(input.lcsc ?? "");
  const mpn = part.model.trim() || asString(input.mpn).trim() || lcsc;
  if (!lcsc && !mpn) throw new Error("立创商城未返回可用编号或型号");
  const brand = part.brand.trim() || "未知品牌";
  const category = part.category.trim() || "未分类";
  const packageName = part.packageName.trim() || "—";
  const specPairs = Object.entries(part.specs)
    .map(([label, value]) => [label.trim(), asString(value).trim()] as const)
    .filter(([label, value]) => Boolean(label && value));
  const summary = specPairs
    .slice(0, 5)
    .map(([label, value]) => `${label} ${clampText(value, 36)}`)
    .join(" · ");
  const specs =
    clampText([category, summary].filter(Boolean).join(" · "), 190) ||
    clampText(part.description, 160) ||
    "立创商城快照";
  const tags = [
    category,
    ...specPairs.slice(0, 2).map(([label, value]) => `${label} ${clampText(value, 24)}`),
  ].filter((tag) => tag && tag !== "未分类");
  const scenarioTags = [...new Set(tags)].slice(0, 4);
  if (scenarioTags.length === 0) scenarioTags.push("常用料");
  const idBase = (lcsc || mpn).replace(/[^A-Za-z0-9]+/g, "-").toLowerCase() || "part";
  return {
    id: `cp-${idBase}`,
    lcsc,
    brand,
    mpn,
    origin: inferOriginFromBrand(part.brand || brand),
    category,
    scenarioTags,
    specs,
    package: packageName,
    rank: "可用",
    priceText: formatCommonPriceText(part),
    stockText: formatCommonStockText(part),
    usedIn: "手动添加",
    note: part.source === "cache" ? "数据来自本地缓存" : "数据来自立创实时查询",
  };
}

/* ------------------------------------------------------------------ */
/* HTTP helpers                                                        */
/* ------------------------------------------------------------------ */

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(data);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > MAX_BODY) throw new Error("请求体过大（上限 8MB）");
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error("请求体不是合法 JSON");
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

function isHumanDecided(item: ReviewItem): boolean {
  return HUMAN_DECISIONS.includes(item.decision);
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function contentFingerprint(item: ReviewItem): string {
  const clone: Record<string, unknown> = { ...item };
  delete clone.decision;
  delete clone.needsReview;
  delete clone.lastAgentUpdate;
  return stableStringify(clone);
}

function activeCandidate(item: ReviewItem): Candidate | undefined {
  return item.candidates.find((c) => c.id === item.selectedCandidateId) ?? item.candidates[0];
}

function itemNotFound(id: string): never {
  const err = new Error(`找不到物料组 ${id}`) as Error & { status?: number };
  err.status = 404;
  throw err;
}

function inferOriginFromBrand(brand: string, dict: BrandDictionary = activeBrandDictionary): Origin {
  if (!brand.trim()) return "unknown";
  if (dict.domestic.some((entry) => brandMatchesEntry(brand, entry))) return "domestic";
  if (dict.overseas.some((entry) => brandMatchesEntry(brand, entry))) return "overseas";
  if (/[\u4e00-\u9fff]/.test(brand)) return "domestic";
  return "overseas";
}

function defaultItemSearchQuery(item: ReviewItem): string {
  const fromNote = item.origNote?.match(/需求关键词[：:]\s*([^；;\n]+)/)?.[1]?.trim();
  if (fromNote) return fromNote;
  if (item.origMpn) return [item.origMpn, item.origPackage].filter(Boolean).join(" ");
  if (item.origValue) return [item.origValue, item.origPackage].filter(Boolean).join(" ");
  return [
    item.fnLabel,
    item.category && item.category !== "未分类" ? item.category : "",
    item.origPackage,
  ]
    .filter(Boolean)
    .join(" ");
}

function openExternalUrl(url: string): boolean {
  if (process.env.LCSC_NO_OPEN === "1") return false;
  try {
    let child;
    if (process.platform === "win32") {
      child = spawn(process.env.ComSpec || "cmd.exe", ["/d", "/c", "start", "", `"${url}"`], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
    } else {
      child = spawn(process.platform === "darwin" ? "open" : "xdg-open", [url], {
        detached: true,
        stdio: "ignore",
      });
    }
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function lookupPricesToBody(part: LookupPart): Record<string, unknown>[] {
  return (part.prices || []).map((tier) => ({ minQty: tier.min, price: tier.price }));
}

function manualPartFromBody(body: Record<string, unknown>): LookupPart | null {
  const raw = isRecord(body.manual) ? body.manual : body;
  const mpn = asString(raw.mpn).trim();
  const lcsc = normalizeLookupCode(asString(raw.lcsc));
  if (!mpn && !lcsc) return null;
  const price = Number(raw.price);
  const specs: Record<string, string> = {};
  if (isRecord(raw.specs)) {
    for (const [key, value] of Object.entries(raw.specs)) {
      const v = asString(value).trim();
      if (key && v) specs[key] = v;
    }
  } else if (typeof raw.specs === "string") {
    for (const line of raw.specs.split(/\r?\n/)) {
      const idx = line.search(/[=:：]/);
      if (idx <= 0) continue;
      const key = line.slice(0, idx).trim();
      const value = line.slice(idx + 1).trim();
      if (key && value) specs[key] = value;
    }
  }
  return {
    code: lcsc,
    model: mpn,
    brand: asString(raw.brand).trim() || "手动录入",
    packageName: asString(raw.package).trim(),
    category: "",
    description: "",
    specs,
    prices: Number.isFinite(price) && price > 0 ? [{ min: 1, price }] : [],
    stock: raw.stock !== undefined && Number.isFinite(Number(raw.stock)) ? Number(raw.stock) : null,
    stockText: raw.stock !== undefined ? String(raw.stock) : "",
    moq: raw.moq !== undefined && Number.isFinite(Number(raw.moq)) ? Number(raw.moq) : null,
    datasheet: "",
    url: "",
    source: "manual",
  };
}

function normalizeLookupCode(value: string): string {
  const upper = value.trim().toUpperCase();
  return /^C[1-9]\d{0,9}$/.test(upper) ? upper : "";
}

function baselineCandidateFromLookup(item: ReviewItem, part: LookupPart): Candidate {
  const capturedAt = nowIso().slice(0, 10);
  const brand = part.brand || item.origBrand || "未知品牌";
  const mpn = part.model || item.origMpn || item.origValue || "";
  const lcsc = part.code || item.origLcsc || "";
  const packageName = part.packageName || item.origPackage || "";
  const price = toPriceSource(part, capturedAt);
  const candidate = normalizeCandidate(
    {
      id: `${item.id}-orig`,
      brand,
      mpn,
      lcsc,
      package: packageName,
      origin: inferOriginFromBrand(brand),
      levels: ["L0"],
      priority: "priority",
      changeNote: "立创查价原方案基线",
      parts: [
        {
          brand,
          mpn,
          lcsc,
          qtyPerBoard: item.qty,
          package: packageName,
          price,
        },
      ],
      stock: part.stock ?? 0,
      stockText: part.stockText,
      moq: part.moq ?? undefined,
      tags: [],
      checks: [],
      verify: [],
      strategyHits: ["原方案基线"],
      rationale: `立创商城${part.source === "cache" ? "本地缓存" : "实时查询"}价格基线；可点击「调整此料」比较替代料。`,
      risks: [],
      specs: Object.entries(part.specs).map(([label, value]) => ({
        label,
        orig: value,
        cand: value,
        same: true,
      })),
      datasheetNote: part.datasheet ? "立创详情页提供数据手册链接" : undefined,
    },
    item.id,
    item.candidates.length,
  );
  candidate.id = `${item.id}-orig`;
  return candidate;
}

/** 重新查价时只刷新原方案基线候选的价格/库存/规格，保留人工决策和其他替代候选。 */
function refreshBaselineCandidateFromLookup(item: ReviewItem, part: LookupPart): boolean {
  const idx = item.candidates.findIndex(
    (candidate) =>
      candidate.id === `${item.id}-orig` || candidate.strategyHits.includes("原方案基线"),
  );
  if (idx < 0) return false;
  const old = item.candidates[idx];
  const fresh = baselineCandidateFromLookup(item, part);
  item.candidates[idx] = {
    ...old,
    id: old.id,
    brand: fresh.brand,
    mpn: fresh.mpn,
    lcsc: fresh.lcsc,
    origin: fresh.origin,
    package: fresh.package,
    parts: fresh.parts,
    stock: fresh.stock,
    ...(fresh.moq !== undefined ? { moq: fresh.moq } : {}),
    specs: fresh.specs,
    rationale: fresh.rationale,
    ...(fresh.datasheetNote !== undefined ? { datasheetNote: fresh.datasheetNote } : {}),
  };
  return true;
}

function adjustCandidateFromLookup(
  item: ReviewItem,
  part: LookupPart,
  boardQty: number,
  source: "manual" | "agent",
): { candidate: Candidate; comparison: MaterialComparison } {
  const capturedAt = nowIso().slice(0, 10);
  const brand = part.brand || "未知品牌";
  const mpn = part.model || "";
  const lcsc = part.code || "";
  const packageName = part.packageName || "";
  const price = toPriceSource(part, capturedAt);
  const rawCandidate: Record<string, unknown> = {
    brand,
    mpn,
    lcsc,
    package: packageName,
    origin: inferOriginFromBrand(brand),
    levels: [],
    priority: "suggest",
    changeNote: source === "agent" ? "Agent 单料自动建议（限本物料）" : "单料调整候选（立创查价/用户输入）",
    parts: [
      {
        brand,
        mpn,
        lcsc,
        qtyPerBoard: item.qty,
        package: packageName,
        price,
      },
    ],
    stock: part.stock ?? 0,
    stockText: part.stockText,
    moq: part.moq ?? undefined,
    tags: [],
    strategyHits: [source === "agent" ? "Agent 单料" : "单料调整"],
    rationale:
      source === "agent"
        ? `Agent 针对 ${item.refs} 单颗物料检索得到的候选；仅作用于当前物料，需人工确认后应用。`
        : `用户输入物料解析结果（${part.source === "manual" ? "手动录入" : "立创商城"}）；仅作用于当前物料。`,
    risks: [],
    specs: Object.entries(part.specs).map(([label, value]) => ({ label, orig: value, cand: value, same: true })),
  };
  const provisional = normalizeCandidate(rawCandidate, item.id, item.candidates.length);
  // If the user typed the same LCSC/MPN as an existing candidate, update that candidate rather than duplicating.
  const existing = item.candidates.find(
    (cand) =>
      (lcsc && cand.lcsc && cand.lcsc.toUpperCase() === lcsc) ||
      (mpn && cand.mpn && cand.mpn.toUpperCase() === mpn.toUpperCase()),
  );
  if (existing) provisional.id = existing.id;
  else provisional.id = `${item.id}-adj-${Date.now().toString(36).slice(-5)}`;

  const comparison = compareMaterial(item, provisional, boardQty);
  provisional.levels = comparison.levels;
  provisional.specs = comparison.specs.map((spec) => ({
    label: spec.label,
    orig: spec.orig,
    cand: spec.cand,
    same: !spec.changed,
  }));
  provisional.checks = comparison.specs.slice(0, 12).map((spec) => ({
    label: spec.label,
    status: spec.changed ? "warn" : "pass",
    note: spec.changed ? `${spec.orig} → ${spec.cand}` : spec.cand,
  }));
  provisional.verify = [
    ...(comparison.packageChanged ? [`核对封装/焊盘：${comparison.original.package || "—"} → ${comparison.candidate.package || "—"}`] : []),
    ...(comparison.sameModel ? [] : ["核对引脚定义、供电范围与外围电路"]),
    "按数据手册复核关键参数与温漂/容差",
  ];
  provisional.risks = comparison.warnings.length
    ? comparison.warnings
    : ["暂无显著风险，请按数据手册与实测复核"];
  return { candidate: provisional, comparison };
}

/* ------------------------------------------------------------------ */
/* Built-in AI Agent: automatic LCSC sourcing suggestions             */
/* ------------------------------------------------------------------ */

function autoSourceCategoryKey(value: string): string {
  return String(value ?? "")
    .replace(/[（(].*?[)）]/g, "")
    .replace(/\s+/g, "")
    .trim()
    .toLowerCase();
}

function autoSourcePackageKey(value: string): string {
  return String(value ?? "")
    .replace(/[（(].*?[)）]/g, "")
    .replace(/\s+/g, "")
    .trim()
    .toUpperCase();
}

function autoSourceUnitPrice(part: LookupPart, demand: number): number | null {
  const tiers = part.prices
    .map((tier) => ({ min: Math.max(1, Math.round(tier.min ?? 1)), price: Number(tier.price) }))
    .filter((tier) => Number.isFinite(tier.price))
    .sort((a, b) => a.min - b.min);
  if (tiers.length === 0) return null;
  let unit = tiers[0].price;
  for (const tier of tiers) if (demand >= tier.min) unit = tier.price;
  return Number.isFinite(unit) ? unit : null;
}

function normalizeSpecValue(value: unknown): string {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "")
    .replace(/℃/g, "°c")
    .replace(/μ/g, "u");
}

const SPEC_MEASURE_RE =
  /\d+(?:\.\d+)?\s*(?:kv|mv|uv|v|ka|ma|ua|na|a|kw|mw|uw|w|kω|mω|ω|kohm|mohm|ohm|ghz|mhz|khz|hz|uf|nf|pf|f|mh|uh|nh|h|ms|us|ns|s|%|℃|°c|db|mm|cm|m|bit|byte|kb|mb|gb)/i;

function specValuesEquivalent(a: string, b: string): boolean {
  if (a === b) return true;
  // Measured numeric values (5mΩ vs 15mΩ, 3.3V vs 5V) must match exactly; never accept substring matches.
  // Interface names such as I2C still fall through to token matching (I2C ⊆ I2C；SMBus).
  if (SPEC_MEASURE_RE.test(a) || SPEC_MEASURE_RE.test(b) || /^[±+-]?\d+(?:\.\d+)?$/.test(a) || /^[±+-]?\d+(?:\.\d+)?$/.test(b)) {
    return false;
  }
  const as = a.split(/[;；,，/]/).filter(Boolean);
  const bs = b.split(/[;；,，/]/).filter(Boolean);
  if (as.length > 1 || bs.length > 1) {
    return as.every((token) => bs.includes(token)) || bs.every((token) => as.includes(token));
  }
  return a.length >= 3 && b.length >= 3 && (a.includes(b) || b.includes(a));
}

function maxVoltageValue(raw: unknown): number | null {
  const text = String(raw ?? "").replace(/μ/g, "u");
  const re = /(\d+(?:\.\d+)?)\s*(k?V|mV)/gi;
  let max: number | null = null;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    let value = Number(match[1]);
    const unit = match[2].toLowerCase();
    if (!Number.isFinite(value)) continue;
    if (unit === "kv") value *= 1000;
    else if (unit === "mv") value /= 1000;
    max = max == null ? value : Math.max(max, value);
  }
  return max;
}

function autoSourceSpecMatch(item: ReviewItem, part: LookupPart): { same: number; total: number; ratio: number } {
  const orig = item.origSpecs ?? {};
  const cand = part.specs ?? {};
  let same = 0;
  let total = 0;
  for (const [label, origRaw] of Object.entries(orig)) {
    if (!(label in cand)) continue;
    const a = normalizeSpecValue(origRaw);
    const b = normalizeSpecValue(cand[label]);
    if (!a || !b) continue;
    total += 1;
    if (specValuesEquivalent(a, b)) same += 1;
  }
  return { same, total, ratio: total > 0 ? same / total : 0 };
}

/** Value-defining fields: a different number/type changes the part, so these are hard mismatches. */
const AUTO_SOURCE_HARD_SPEC_LABEL =
  /^(阻值|容值|电感值|感值|输出电压|输出极性|输出类型|程序存储容量|存储容量|CPU内核|CPU位数|接口类型|放大器数|通道数|触点形式)$/;
/** Upper-limit ratings: a cheaper substitute must not have a lower max voltage rating than the original. */
const AUTO_SOURCE_VOLTAGE_RATING_LABEL = /^(工作电压|最大电源宽度|漏源电压|直流反向耐压|反向耐压|反向截止电压|栅源电压)/;

function autoSourceHardSpecMismatch(item: ReviewItem, part: LookupPart): boolean {
  const cand = part.specs ?? {};
  for (const [label, origRaw] of Object.entries(item.origSpecs ?? {})) {
    if (!(label in cand)) continue;
    const origVal = normalizeSpecValue(origRaw);
    const candVal = normalizeSpecValue(cand[label]);
    if (!origVal || !candVal) continue;
    if (AUTO_SOURCE_HARD_SPEC_LABEL.test(label) && !specValuesEquivalent(origVal, candVal)) return true;
    if (AUTO_SOURCE_VOLTAGE_RATING_LABEL.test(label)) {
      const origMax = maxVoltageValue(origRaw);
      const candMax = maxVoltageValue(cand[label]);
      if (origMax != null && candMax != null && candMax + 1e-9 < origMax) return true;
    }
  }
  return false;
}

function isAutoSourcePassive(item: ReviewItem): boolean {
  if (/电流采样电阻|分流器/.test(item.category)) return false;
  return /贴片电阻|贴片电容|固态电容|可调电容|发光二极管|测试点|保险丝/.test(item.category);
}

function autoSourceQueries(item: ReviewItem): string[] {
  const specsValues = Object.entries(item.origSpecs ?? {})
    .slice(0, 6)
    .map(([, value]) => String(value ?? "").trim())
    .filter(Boolean);
  const queries = [
    `${item.category} ${item.origMpn || ""} ${item.origPackage || ""}`,
    specsValues.length > 0 ? [item.category, ...specsValues].join(" ") : "",
    `${item.fnLabel} ${item.origPackage || ""}`,
    `${item.category} ${item.origPackage || ""}`,
  ];
  return Array.from(new Set(queries.map((query) => query.replace(/\s+/g, " ").trim()).filter(Boolean)));
}

interface AutoSourcePick {
  part: LookupPart;
  unit: number;
  query: string;
  sameModel: boolean;
  spec: { same: number; total: number; ratio: number };
}

async function searchAutoSourceAlternative(
  item: ReviewItem,
  boardQty: number,
  reference: Candidate | undefined,
  silent = true,
): Promise<AutoSourcePick | null> {
  if (!item.origMpn && !item.origLcsc && !item.origValue) return null;
  const demand = Math.max(1, item.qty * Math.max(1, boardQty));
  const origModel = normalizeModel(item.origMpn);
  const origCat = autoSourceCategoryKey(item.category);
  const origPkg = autoSourcePackageKey(item.origPackage);
  const origBrand = String(item.origBrand ?? "").trim().toLowerCase();
  const currentCost = reference ? partsCostPerBoard(reference.parts, boardQty) : null;
  const existingCodes = new Set(item.candidates.map((cand) => cand.lcsc.trim().toUpperCase()).filter(Boolean));
  const existingBrandModels = new Set(
    item.candidates.map((cand) => `${String(cand.brand).trim().toLowerCase()}|${normalizeModel(cand.mpn)}`),
  );
  const seen = new Set<string>();
  const picks: AutoSourcePick[] = [];
  // Deleting one item's cache removes its original record from .lcsc-cache. In that case fuzzy
  // searchRows hits from other categories must not suppress live lookup for every query.
  const originalCached = hasCachedPart({ lcsc: item.origLcsc, mpn: item.origMpn });

  const evaluateRows = (rows: LookupPart[], query: string): void => {
    for (const part of rows) {
      const code = part.code.trim().toUpperCase();
      const model = normalizeModel(part.model);
      if (!/^C[1-9]\d{0,9}$/.test(code) || !model || seen.has(code)) continue;
      seen.add(code);
      if (existingCodes.has(code)) continue;
      const brand = String(part.brand ?? "").trim().toLowerCase();
      if (model === origModel && brand === origBrand) continue;
      if (existingBrandModels.has(`${brand}|${model}`)) continue;
      if (origCat && part.category && autoSourceCategoryKey(part.category) !== origCat) continue;
      if (origPkg && part.packageName && autoSourcePackageKey(part.packageName) !== origPkg) continue;
      const sameModel = !!origModel && model === origModel;
      const spec = autoSourceSpecMatch(item, part);
      if (!sameModel) {
        if (spec.total === 0 && Object.keys(item.origSpecs ?? {}).length >= 2) continue;
        // Generic/foreign models must agree with at least 75% of comparable datasheet parameters.
        if (spec.total > 0 && spec.ratio < 0.75) continue;
        if (autoSourceHardSpecMismatch(item, part)) continue;
      }
      const unit = autoSourceUnitPrice(part, demand);
      if (unit == null) continue;
      const altCost = unit * Math.max(1, item.qty);
      if (currentCost != null && altCost >= currentCost - 1e-9) continue;
      picks.push({ part, unit, query, sameModel, spec });
    }
  };

  for (const query of autoSourceQueries(item)) {
    let rows: LookupPart[] = [];
    try {
      rows = await searchCandidates(query, 30, originalCached ? { silent } : { liveOnly: true, silent });
    } catch {
      continue;
    }
    evaluateRows(rows, query);
  }

  if (picks.length === 0) return null;
  picks.sort((a, b) => {
    if (a.sameModel !== b.sameModel) return a.sameModel ? -1 : 1;
    if (Math.abs(a.spec.ratio - b.spec.ratio) > 1e-9) return b.spec.ratio - a.spec.ratio;
    const aStock = (a.part.stock ?? 0) >= demand ? 1 : 0;
    const bStock = (b.part.stock ?? 0) >= demand ? 1 : 0;
    if (aStock !== bStock) return bStock - aStock;
    if (Math.abs(a.unit - b.unit) > 1e-9) return a.unit - b.unit;
    return a.part.code.localeCompare(b.part.code);
  });
  return picks[0];
}

function writeVersionArtifacts(
  root: string | undefined,
  projectName: string,
  from: string,
  to: string,
  diff: unknown,
  items: ReviewItem[],
  boardQty: number,
): { snapshotPath?: string; diffPath?: string; tmpDir?: string } {
  if (!root) return {};
  try {
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) return {};
    const tmpDir = projectTmpDir(root);
    const versionsDir = pathJoin(tmpDir, "versions");
    fs.mkdirSync(versionsDir, { recursive: true });
    const diffPath = path.join(
      tmpDir,
      `diff-${safeFileToken(from)}-to-${safeFileToken(to)}.json`,
    );
    const snapshotPath = path.join(versionsDir, `${safeFileToken(to)}.json`);
    fs.writeFileSync(
      diffPath,
      JSON.stringify({ project: projectName, from, to, boardQty, diff }, null, 2) + "\n",
      "utf8",
    );
    fs.writeFileSync(
      snapshotPath,
      JSON.stringify({ project: projectName, version: to, baseline: from, boardQty, items }, null, 2) + "\n",
      "utf8",
    );
    return { diffPath, snapshotPath, tmpDir };
  } catch {
    return {};
  }
}

function csvCell(value: unknown): string {
  const text = value === undefined || value === null ? "" : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function buildProjectBomCsv(items: ReviewItem[], boardQty: number): string {
  const header = [
    "itemId",
    "refs",
    "qty",
    "fnLabel",
    "category",
    "origBrand",
    "origMpn",
    "origLcsc",
    "origPackage",
    "activeBrand",
    "activeMpn",
    "activeLcsc",
    "activePackage",
    "unitPrice",
    "costPerBoard",
    "stock",
    "decision",
    "source",
  ];
  const rows: string[] = [header.join(",")];
  for (const item of items) {
    const cand = activeCandidateOf(item);
    const parts = cand?.parts.length ? cand.parts : item.origParts;
    const cost = partsCostPerBoard(parts, boardQty);
    const unit = cost != null ? cost / Math.max(1, item.qty) : null;
    rows.push(
      [
        item.id,
        item.refs,
        item.qty,
        item.fnLabel,
        item.category,
        item.origBrand,
        item.origMpn,
        item.origLcsc,
        item.origPackage,
        cand?.brand || item.origBrand,
        cand?.mpn || item.origMpn,
        cand?.lcsc || item.origLcsc,
        cand?.package || item.origPackage,
        unit != null ? Number(unit.toFixed(6)) : "",
        cost != null ? Number(cost.toFixed(6)) : "",
        cand ? cand.stock : item.origStock ?? "",
        item.decision,
        item.sourceType ?? "",
      ]
        .map(csvCell)
        .join(","),
    );
  }
  return `\uFEFF${rows.join("\r\n")}\r\n`;
}

function buildProjectReportMarkdown(input: {
  project: ProjectState;
  items: ReviewItem[];
  boardQty: number;
  diff?: ProjectDiff | null;
}): string {
  const { project, items, boardQty, diff } = input;
  let originalTotal = 0;
  let activeTotal = 0;
  let priced = 0;
  for (const item of items) {
    const origCost =
      partsCostPerBoard(item.origParts, boardQty) ??
      (item.candidates[0] ? partsCostPerBoard(item.candidates[0].parts, boardQty) : null);
    const activeCost = materialSnapshot(item, boardQty).costPerBoard;
    if (origCost != null) {
      originalTotal += origCost;
      priced += 1;
    }
    if (activeCost != null) activeTotal += activeCost;
  }
  const lines: string[] = [
    `# ${project.name} · 找料报告`,
    "",
    `- 版本：${project.version}`,
    `- 板数：${boardQty}`,
    `- 导出时间：${nowIso()}`,
    `- 物料组：${items.length} 组（已报价 ${priced} 组）`,
    `- 原方案整板估算：￥${originalTotal.toFixed(4)} /板（${boardQty} 板 ￥${(originalTotal * boardQty).toFixed(2)}）`,
    `- 当前方案整板估算：￥${activeTotal.toFixed(4)} /板（${boardQty} 板 ￥${(activeTotal * boardQty).toFixed(2)}）`,
  ];
  if (diff) {
    lines.push(
      `- 版本差异：${diff.from} → ${diff.to}，${diff.changes.length} 项变更${
        diff.summary.deltaPerBoard != null
          ? `，每板成本${diff.summary.deltaPerBoard > 0 ? "增加" : diff.summary.deltaPerBoard < 0 ? "降低" : "不变"} ￥${Math.abs(
              diff.summary.deltaPerBoard,
            ).toFixed(4)}`
          : ""
      }`,
    );
  }
  lines.push(
    "",
    "## 物料明细",
    "",
    "| 位号 | 数量 | 功能 | 原型号 / LCSC | 当前候选 / LCSC | 封装 | 每板成本 | 库存 | 决策 |",
    "|---|---:|---|---|---|---|---:|---:|---|",
  );
  for (const item of items) {
    const cand = activeCandidateOf(item);
    const parts = cand?.parts.length ? cand.parts : item.origParts;
    const cost = partsCostPerBoard(parts, boardQty);
    const esc = (v: string) => v.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
    lines.push(
      `| ${esc(item.refs)} | ${item.qty} | ${esc(item.fnLabel)} | ${esc(
        `${item.origMpn || "—"}${item.origLcsc ? ` (${item.origLcsc})` : ""}`,
      )} | ${esc(
        `${cand ? `${cand.brand} ${cand.mpn}` : "—"}${cand?.lcsc ? ` (${cand.lcsc})` : ""}`,
      )} | ${esc(cand?.package || item.origPackage || "—")} | ${
        cost == null ? "—" : `￥${cost.toFixed(4)}`
      } | ${cand ? cand.stock.toLocaleString("en-US") : item.origStock ?? "—"} | ${esc(item.decision)} |`,
    );
  }
  lines.push(
    "",
    "## 说明",
    "",
    "- 成本为按当前板数套用立创价格阶梯后的物料估算，不含贴片费、损耗、税运。",
    "- 无 MPN/LCSC 的物料不会自动报价，显示为 —。",
  );
  return `${lines.join("\n")}\n`;
}

/* ------------------------------------------------------------------ */
/* Control engine (used by Vite dev server and packaged app server)    */
/* ------------------------------------------------------------------ */

export interface ControlEngineOptions {
  /** Packaged app: exit after the last UI EventSource disconnects. */
  autoExitOnUiClose?: boolean;
  /** Grace period before exiting when no UI remains connected. */
  exitGraceMs?: number;
  /** Packaged app: exit if no UI ever connects after launch. */
  noUiTimeoutMs?: number;
  onUiConnected?: () => void;
  onAllClientsGone?: () => void;
  onNoUiConnected?: () => void;
  /** Packaged app: 持久化上次打开的项目/评审状态，下次启动自动恢复。 */
  sessionFile?: string;
}

export interface ControlEngine {
  injectUiToken(html: string): string;
  /** Returns true when the request was an /api/* request and has been handled. */
  handleApi(req: IncomingMessage, res: ServerResponse): Promise<boolean>;
  close(): void;
}

export function createControlEngine(options: ControlEngineOptions = {}): ControlEngine {
  const uiToken = crypto.randomBytes(24).toString("hex");
  let state: ControlState | null = null;
  let seed: ControlState | null = null;
  const labels: Record<string, string> = DECISION_LABEL ?? {};
  const sseClients = new Set<ServerResponse>();
  const uiClients = new Set<ServerResponse>();
  const heartbeats = new Map<ServerResponse, ReturnType<typeof setInterval>>();
  let exitTimer: ReturnType<typeof setTimeout> | null = null;
  let noUiTimer: ReturnType<typeof setTimeout> | null = null;
  let uiConnectedNotified = false;
  const sessionFile = options.sessionFile;
  let persistTimer: ReturnType<typeof setTimeout> | null = null;
  const agentRuntime = createAgentRuntime({ cwd: process.cwd() });

  const clearExitTimer = () => {
    if (exitTimer) {
      clearTimeout(exitTimer);
      exitTimer = null;
    }
  };

  const scheduleExitIfNoUi = () => {
    if (!options.autoExitOnUiClose || uiClients.size > 0) return;
    clearExitTimer();
    exitTimer = setTimeout(() => {
      exitTimer = null;
      if (uiClients.size === 0) options.onAllClientsGone?.();
    }, options.exitGraceMs ?? 4000);
    exitTimer.unref?.();
  };

  if (options.autoExitOnUiClose && options.noUiTimeoutMs && options.noUiTimeoutMs > 0) {
    noUiTimer = setTimeout(() => {
      noUiTimer = null;
      if (uiClients.size === 0) options.onNoUiConnected?.();
    }, options.noUiTimeoutMs);
    noUiTimer.unref?.();
  }

  const broadcast = () => {
    if (!state) return;
    schedulePersist();
    const payload = `data: ${JSON.stringify(state)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(payload);
      } catch {
        sseClients.delete(client);
        if (uiClients.delete(client)) scheduleExitIfNoUi();
      }
    }
  };

  const pushActivity = (
    actor: LiveActor | "seed",
    actorName: string,
    action: string,
    summary: string,
  ) => {
    if (!state) return;
    const entry: ActivityEntry = {
      id: crypto.randomUUID(),
      at: nowIso(),
      actor,
      actorName,
      action,
      summary,
    };
    state.activity = [entry, ...state.activity].slice(0, MAX_ACTIVITY);
  };

  const pushAgentMessage = (
    role: "user" | "assistant" | "system" | "error",
    text: string,
    meta?: string,
  ) => {
    if (!state) return;
    const message = text.trim();
    if (!message) return;
    const entry = {
      id: crypto.randomUUID(),
      at: nowIso(),
      role,
      text: message.slice(0, 6000),
      ...(meta ? { meta } : {}),
    };
    state.agentMessages = [...(state.agentMessages ?? []), entry].slice(-MAX_AGENT_MESSAGES);
    broadcast();
  };

  const agentContextSummary = (): string => {
    const live = state;
    if (!live) return "";
    let originalPerBoard = 0;
    let activePerBoard = 0;
    let priced = 0;
    const lines: string[] = [];
    for (const item of live.items) {
      const cand = activeCandidateOf(item);
      const origCost = partsCostPerBoard(item.origParts, live.boardQty);
      const activeCost = cand ? partsCostPerBoard(cand.parts, live.boardQty) : origCost;
      if (origCost != null || activeCost != null) {
        originalPerBoard += origCost ?? activeCost ?? 0;
        activePerBoard += activeCost ?? origCost ?? 0;
        priced += 1;
      }
      if (lines.length < 120) {
        const refs = item.refsShort ?? item.refs;
        const demand = item.origMpn || item.origLcsc || item.origQuery || item.category;
        if (cand) {
          const priceNote =
            activeCost != null && activeCost > 0 ? `，当前估算 ￥${activeCost.toFixed(4)}/板` : "";
          lines.push(
            `- ${refs} ×${item.qty}：${item.fnLabel}；原需求 ${demand}；当前候选 ${cand.brand} ${cand.mpn} (${cand.lcsc})${priceNote}；决策=${item.decision}`,
          );
        } else {
          lines.push(`- ${refs} ×${item.qty}：${item.fnLabel}；原需求 ${demand}；尚未查价/无候选；决策=${item.decision}`);
        }
      }
    }
    const activity = live.activity.slice(0, 6).map((a) => `- ${a.actorName}：${a.summary}`);
    return [
      `项目：${live.project.name} · 版本 ${live.project.version} · 板数 ${live.boardQty}`,
      `物料 ${live.items.length} 组；已报价 ${priced} 组；整板估算 ￥${activePerBoard.toFixed(4)}/板（原方案 ￥${originalPerBoard.toFixed(4)}/板，${live.boardQty} 板合计 ￥${(activePerBoard * live.boardQty).toFixed(2)}）`,
      `条数较多时以下仅列前 ${lines.length} 组：`,
      ...lines,
      live.activity.length > 0 ? `最近操作：\n${activity.join("\n")}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  };

  interface VersionSnapshot {
    version: string;
    createdAt: string;
    note?: string;
    boardQty: number;
    items: ReviewItem[];
  }
  const versionSnapshots = new Map<string, VersionSnapshot>();
  const captureSnapshot = (version: string, items: ReviewItem[], boardQty: number, note?: string): void => {
    versionSnapshots.set(version, {
      version,
      createdAt: nowIso(),
      note,
      boardQty,
      items: cloneReviewItems(items),
    });
  };

  interface PersistedSession {
    schemaVersion: 1;
    savedAt: string;
    state: ControlState;
    versionSnapshots: VersionSnapshot[];
  }

  function persistSessionNow(): void {
    if (!sessionFile || !state) return;
    try {
      const payload: PersistedSession = {
        schemaVersion: 1,
        savedAt: nowIso(),
        // 重启后不会真的有 Agent 在运行，避免界面一直停在“运行中”。
        state: { ...state, agentRunning: false },
        versionSnapshots: [...versionSnapshots.values()],
      };
      fs.mkdirSync(pathDirname(sessionFile), { recursive: true });
      const tmp = `${sessionFile}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(payload)}\n`, "utf8");
      fs.renameSync(tmp, sessionFile);
    } catch (err) {
      console.error(`[control] 保存上次项目失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function schedulePersist(): void {
    if (!sessionFile) return;
    if (persistTimer) clearTimeout(persistTimer);
    persistTimer = setTimeout(() => {
      persistTimer = null;
      persistSessionNow();
    }, 200);
    persistTimer.unref?.();
  }

  const restoreSession = (): ControlState | null => {
    if (!sessionFile) return null;
    try {
      if (!fs.existsSync(sessionFile)) return null;
      const raw = JSON.parse(fs.readFileSync(sessionFile, "utf8")) as unknown;
      if (!isRecord(raw) || raw.schemaVersion !== 1 || !isRecord(raw.state)) return null;
      const saved = raw.state as unknown as ControlState;
      if (
        !isRecord(saved.project) ||
        typeof saved.project.name !== "string" ||
        !Array.isArray(saved.items) ||
        !Array.isArray(saved.library) ||
        !Array.isArray(saved.project.versions)
      ) {
        return null;
      }
      const restored: ControlState = {
        ...saved,
        brandDict: normalizeBrandDictionary(saved.brandDict, initialBrandDictionary),
        boardQty:
          Number.isFinite(saved.boardQty) && saved.boardQty > 0
            ? Math.max(1, Math.min(9999, Math.round(saved.boardQty)))
            : 100,
        view: (VIEWS as readonly string[]).includes(saved.view) ? saved.view : "review",
        selectedId:
          typeof saved.selectedId === "string" && saved.items.some((item) => item.id === saved.selectedId)
            ? saved.selectedId
            : (saved.items[0]?.id ?? null),
        verifyChecks: isRecord(saved.verifyChecks)
          ? (saved.verifyChecks as Record<string, boolean>)
          : {},
        rules: {
          onlyKey:
            isRecord(saved.rules) && typeof saved.rules.onlyKey === "boolean" ? saved.rules.onlyKey : true,
          ignorePassives:
            isRecord(saved.rules) && typeof saved.rules.ignorePassives === "boolean"
              ? saved.rules.ignorePassives
              : true,
        },
        silentLookup: typeof saved.silentLookup === "boolean" ? saved.silentLookup : true,
        activity: Array.isArray(saved.activity) ? saved.activity : [],
        agentMessages: Array.isArray(saved.agentMessages) ? saved.agentMessages : [],
        agentRunning: false,
      };
      if (Array.isArray(raw.versionSnapshots)) {
        for (const snap of raw.versionSnapshots) {
          if (
            isRecord(snap) &&
            typeof snap.version === "string" &&
            Array.isArray(snap.items) &&
            typeof snap.boardQty === "number"
          ) {
            versionSnapshots.set(snap.version, {
              version: snap.version,
              createdAt: typeof snap.createdAt === "string" ? snap.createdAt : nowIso(),
              ...(typeof snap.note === "string" ? { note: snap.note } : {}),
              boardQty: snap.boardQty,
              items: snap.items as ReviewItem[],
            });
          }
        }
      }
      if (!versionSnapshots.has(restored.project.version)) {
        captureSnapshot(restored.project.version, restored.items, restored.boardQty, "恢复上次项目");
      }
      return restored;
    } catch (err) {
      console.error(`[control] 恢复上次项目失败：${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  };

  const resolveProjectDiff = (toParam?: string, fromParam?: string): ProjectDiff => {
    const live = state;
    if (!live) throw new Error("控制服务尚未就绪");
    const to = toParam?.trim() || live.project.version;
    let from = fromParam?.trim() || "";
    if (!versionSnapshots.has(to) && to === live.project.version) {
      captureSnapshot(to, live.items, live.boardQty, "当前工作区状态");
    }
    const toSnap = versionSnapshots.get(to);
    if (!toSnap) {
      const err = new Error(`找不到版本快照 ${to}`) as Error & { status?: number };
      err.status = 404;
      throw err;
    }
    if (!from) {
      if (live.project.baseline && versionSnapshots.has(live.project.baseline) && live.project.baseline !== to) {
        from = live.project.baseline;
      } else {
        const idx = live.project.versions.findIndex((v) => v.name === to);
        for (let i = idx - 1; i >= 0; i -= 1) {
          if (versionSnapshots.has(live.project.versions[i].name)) {
            from = live.project.versions[i].name;
            break;
          }
        }
      }
    }
    if (!from) from = to;
    const fromSnap = versionSnapshots.get(from);
    if (!fromSnap) {
      const err = new Error(`找不到版本快照 ${from}`) as Error & { status?: number };
      err.status = 404;
      throw err;
    }
    return buildProjectDiff({
      project: live.project.name,
      from,
      to,
      boardQty: live.boardQty,
      fromItems: fromSnap.items,
      toItems: toSnap.items,
    });
  };

  const initState = () => {
    if (state) return;
    const seedData: ControlState = {
      project: structuredClone(initialProject),
      items: structuredClone(initialItems),
      library: structuredClone(initialCommonParts),
      brandDict: structuredClone(initialBrandDictionary),
      boardQty: 100,
      view: "review",
      selectedId: "u9",
      verifyChecks: {},
      rules: { onlyKey: true, ignorePassives: true },
      silentLookup: true,
      activity: [],
      agentMessages: [],
      agentRunning: false,
    };
    seed = structuredClone(seedData);
    const restored = restoreSession();
    if (restored) {
      state = restored;
      activeBrandDictionary = state.brandDict;
      return;
    }
    state = structuredClone(seedData);
    activeBrandDictionary = state.brandDict;
    pushActivity("seed", "桌面原型", "seed", "载入 RevD-CN 评审快照（25 组关键料 / 10 项常用料）");
    captureSnapshot(seed.project.version, seed.items, seed.boardQty, "种子快照");
  };
  initState();

  const requireHuman = (ctx: HandlerContext, message: string): void => {
    if (ctx.actor !== "human") {
      const err = new Error(message) as Error & { status?: number };
      err.status = 403;
      throw err;
    }
  };

  const parseBoardQtyInput = (value: unknown): number | undefined => {
    if (value === undefined || value === null || value === "") return undefined;
    const qty = Math.round(asNumber(value, NaN));
    if (!Number.isFinite(qty) || qty < 1 || qty > 9999) throw new Error("boardQty 必须在 1–9999 之间");
    return qty;
  };

  const versionEntryFor = (
    name: string,
    items: ReviewItem[],
    statusLabel: string,
    dir: string,
    note: string,
  ): VersionInfo => {
    const lcscCount = items.reduce(
      (count, item) => count + item.candidates.filter((candidate) => candidate.lcsc).length,
      0,
    );
    return {
      id: `v-${Date.now()}-${crypto.randomUUID().slice(0, 4)}`,
      name,
      dir,
      date: nowIso().slice(0, 10),
      status: statusLabel,
      keyParts: items.length,
      lcscCount,
      costNote: items.length > 0 ? `${items.length} 项 · 待评审` : "空白项目",
      note,
    };
  };

  const applyLoadedProject = (
    loaded: { name: string; notes?: string; items: ReviewItem[]; sources: ProjectImportSources; warnings?: string[] },
    opts: { version?: string; root?: string; statusLabel: string; sourceNote: string; boardQty?: number },
  ): { needsReview: number; sameProject: boolean; sameVersion: boolean } => {
    const st = state!;
    const now = nowIso();
    const projectName = loaded.name.trim() || "未命名项目";
    const existing = st.project;
    const sameProject = existing.source === "imported" && existing.name === projectName;
    const versionName = opts.version?.trim() || (sameProject ? existing.version : "RevA");
    const sameVersion = sameProject && existing.version === versionName;
    let nextItems = structuredClone(loaded.items);
    let needsReview = 0;

    if (sameVersion) {
      const oldById = new Map(st.items.map((item) => [item.id, item]));
      nextItems = nextItems.map((item) => {
        const old = oldById.get(item.id);
        if (!old) return item;
        const merged = { ...item };
        if (
          old.selectedCandidateId &&
          merged.candidates.some((candidate) => candidate.id === old.selectedCandidateId)
        ) {
          merged.selectedCandidateId = old.selectedCandidateId;
        }
        if (isHumanDecided(old)) {
          merged.decision = old.decision;
          if (contentFingerprint(merged) !== contentFingerprint(old)) {
            merged.needsReview = true;
            merged.lastAgentUpdate = now;
            needsReview += 1;
          } else {
            merged.needsReview = old.needsReview;
            merged.lastAgentUpdate = old.lastAgentUpdate;
          }
        }
        return merged;
      });
    }

    const root = opts.root ?? (sameProject ? existing.root ?? "" : "");
    const dirName = root ? pathBasename(root) : "";
    const entry = versionEntryFor(versionName, nextItems, opts.statusLabel, dirName, opts.sourceNote);
    const versions = sameProject
      ? [...existing.versions.filter((version) => version.name !== versionName), entry]
      : [entry];

    if (!sameProject) {
      st.activity = [];
      versionSnapshots.clear();
    }
    st.project = {
      name: projectName,
      version: versionName,
      ...(sameProject && existing.baseline ? { baseline: existing.baseline } : {}),
      ...(root ? { root } : {}),
      source: "imported",
      importedAt: now,
      versions,
    };
    st.items = nextItems;
    st.view = "review";
    if (!sameVersion) {
      st.verifyChecks = {};
      st.selectedId = nextItems[0]?.id ?? null;
    } else if (!st.selectedId || !nextItems.some((item) => item.id === st.selectedId)) {
      st.selectedId = nextItems[0]?.id ?? null;
    }
    if (opts.boardQty !== undefined) st.boardQty = opts.boardQty;
    if (!versionSnapshots.has(versionName)) {
      captureSnapshot(versionName, st.items, st.boardQty, opts.sourceNote);
    }
    return { needsReview, sameProject, sameVersion };
  };

  const resolveActor = (req: IncomingMessage): { actor: LiveActor; actorName: string } => {
    const token = req.headers["x-ui-token"];
    if (typeof token === "string" && token === uiToken) {
      return { actor: "human", actorName: "我（评审人）" };
    }
    const rawName = req.headers["x-agent-name"];
    const name = typeof rawName === "string" && rawName.trim() ? rawName.trim().slice(0, 48) : "外部 Agent";
    return { actor: "agent", actorName: name };
  };

  const handleItemUpsert = (ctx: HandlerContext, raw: unknown) => {
    const st = ctx.state;
    const rr = isRecord(raw) ? raw : {};
    const rawId = asString(rr.id);
    const existingIndex = st.items.findIndex((i) => i.id === rawId);
    const existing = existingIndex >= 0 ? st.items[existingIndex] : undefined;
    const merged = normalizeItem(raw, existing);
    const rawDecision =
      typeof rr.decision === "string" && (ALL_DECISIONS as string[]).includes(rr.decision)
        ? (rr.decision as Decision)
        : undefined;
    const now = nowIso();
    let needsReview = false;
    let ignoredDecision = false;

    if (existing) {
      if (isHumanDecided(existing)) {
        merged.decision = existing.decision;
        if (rawDecision !== undefined && rawDecision !== existing.decision) ignoredDecision = true;
        const changed = contentFingerprint(merged) !== contentFingerprint(existing);
        if (changed) {
          needsReview = true;
          merged.needsReview = true;
          merged.lastAgentUpdate = now;
        } else {
          merged.needsReview = existing.needsReview;
          merged.lastAgentUpdate = existing.lastAgentUpdate ?? now;
        }
      } else {
        merged.decision =
          rawDecision === "suggested" || rawDecision === "undecided" ? rawDecision : existing.decision;
        merged.needsReview = existing.needsReview ?? false;
        merged.lastAgentUpdate = now;
      }
      st.items[existingIndex] = merged;
      return { created: false, needsReview, ignoredDecision };
    }

    merged.decision =
      rawDecision === "suggested" || rawDecision === "undecided" ? rawDecision : "suggested";
    merged.needsReview = false;
    merged.lastAgentUpdate = now;
    st.items.push(merged);
    return { created: true, needsReview: false, ignoredDecision: false };
  };

  const handleLibraryUpsert = (raw: unknown) => {
    const st = state!;
    const rr = isRecord(raw) ? raw : {};
    const rawId = asString(rr.id);
    const rawLcsc = asString(rr.lcsc);
    const existingIdx = st.library.findIndex(
      (cp) => (rawId && cp.id === rawId) || (rawLcsc && cp.lcsc === rawLcsc),
    );
    const merged = normalizeCommonPart(raw, existingIdx >= 0 ? st.library[existingIdx] : undefined);
    if (existingIdx >= 0) {
      st.library[existingIdx] = merged;
      return { created: false, part: merged };
    }
    st.library.push(merged);
    return { created: true, part: merged };
  };

  const beginAutoSource = (options: { scope?: "key" | "all"; force?: boolean; ask?: string } = {}) => {
    const st = state!;
    if (st.agentRunning) {
      const err = new Error("AI 正在运行中，请等待当前任务结束后再试") as Error & { status?: number };
      err.status = 409;
      throw err;
    }
    const scope = options.scope === "all" ? "all" : "key";
    const force = options.force === true;
    const targets = st.items.filter((item) => {
      if (!force && item.candidates.length > 1) return false;
      if (item.needsReview || HUMAN_DECISIONS.includes(item.decision)) return false;
      if (scope === "key" && isAutoSourcePassive(item)) return false;
      if (!item.origMpn && !item.origLcsc && !item.origValue) return false;
      return true;
    });
    if (targets.length === 0) {
      pushAgentMessage(
        "system",
        "自动找料：目前没有待检索的关键物料（已有替代候选或已人工决策）。可先导入/查价，或点“重新查价”后再试。",
        "AI 自动找料",
      );
      return { accepted: false, queued: 0, summary: "没有待处理的关键物料" };
    }
    st.agentRunning = true;
    if (options.ask) pushAgentMessage("user", options.ask, "你");
    pushAgentMessage(
      "system",
      `AI Agent 自动找料开始：检查 ${targets.length} 项待决策关键料，逐项在立创商城本地缓存/搜索中检索价格更低的同规格候选；只生成候选建议，不会替人采纳或修改人工决策。`,
      "AI 自动找料",
    );
    pushActivity("agent", "AI Agent", "source-start", `自动找料启动：${targets.length} 项关键料`);
    broadcast();
    const total = targets.length;
    void (async () => {
      let checked = 0;
      let added = 0;
      let skipped = 0;
      let failed = 0;
      try {
        for (const snapshot of targets) {
          const live = st.items.find((item) => item.id === snapshot.id);
          if (!live) {
            skipped += 1;
            continue;
          }
          if (
            live.needsReview ||
            HUMAN_DECISIONS.includes(live.decision) ||
            (!force && live.candidates.length > 1)
          ) {
            skipped += 1;
            continue;
          }
          checked += 1;
          const reference = activeCandidateOf(live) ?? live.candidates[0];
          try {
            const pick = await searchAutoSourceAlternative(live, st.boardQty, reference, st.silentLookup !== false);
            const current = st.items.find((item) => item.id === snapshot.id);
            if (!current) {
              skipped += 1;
              continue;
            }
            if (
              !pick ||
              current.needsReview ||
              HUMAN_DECISIONS.includes(current.decision) ||
              (!force && current.candidates.length > 1)
            ) {
              skipped += 1;
              pushAgentMessage(
                "system",
                `[${checked}/${total}] ${current.refs} ${current.fnLabel}：暂未找到更低价且可直换/同封装候选，保留原方案`,
                "AI 自动找料",
              );
              continue;
            }
            const { candidate } = adjustCandidateFromLookup(current, pick.part, st.boardQty, "agent");
            // Same model from another brand shares the original MPN; keep it as a distinct candidate row/id.
            if (current.candidates.some((existing) => existing.id === candidate.id)) {
              candidate.id = `${current.id}-auto-${crypto.randomUUID().slice(0, 6)}`;
            }
            candidate.changeNote = "AI 自动找料建议（全板待决策关键料）";
            candidate.strategyHits = ["AI 自动找料"];
            candidate.rationale = `AI 自动找料：在立创商城按关键词「${pick.query}」检索到 ${candidate.brand} ${candidate.mpn}（${candidate.lcsc}）；当前作为候选建议，需人工核对后应用。`;
            candidate.risks = Array.from(
              new Set([...(candidate.risks ?? []), "AI 自动搜出候选，需人工核对关键参数、封装与数据手册"]),
            );
            current.candidates = [...current.candidates, candidate];
            current.selectedCandidateId = candidate.id;
            if (current.decision === "undecided" || current.decision === "suggested") {
              current.decision = "suggested";
            }
            current.lastAgentUpdate = nowIso();
            added += 1;
            pushAgentMessage(
              "system",
              `[${checked}/${total}] ${current.refs} ${current.fnLabel} → ${candidate.brand} ${candidate.mpn}（${candidate.lcsc}），已新增候选，请人工核对`,
              "AI 自动找料",
            );
            pushActivity(
              "agent",
              "AI Agent",
              "source-candidate",
              `${current.refs} ${current.origMpn || current.fnLabel} → ${candidate.brand} ${candidate.mpn}（候选待确认）`,
            );
            broadcast();
          } catch (err) {
            failed += 1;
            const detail = err instanceof Error ? err.message : String(err);
            pushAgentMessage(
              "error",
              `[${checked}/${total}] ${live.refs} ${live.fnLabel} 自动检索失败：${detail}`,
              "AI 自动找料",
            );
            if (err instanceof CatalogAccessError) break;
          }
        }
        const summary =
          `AI Agent 自动找料完成：检查 ${checked} 项，新增候选 ${added} 项，跳过/无更低价替代 ${skipped} 项` +
          `${failed > 0 ? `，查询失败 ${failed} 项` : ""}。` +
          `${added > 0 ? "请在评审表逐项核对关键参数、封装与数据手册，再采纳/保留；AI 不会替人做决定。" : "本次没有新增候选，可尝试换用「调整此料」手工搜索或检查本地查价缓存。"}`;
        pushAgentMessage("assistant", summary, "AI 自动找料");
        pushActivity("agent", "AI Agent", "source-done", summary.slice(0, 180));
      } finally {
        st.agentRunning = false;
        broadcast();
      }
    })();
    return { accepted: true, queued: total, summary: `已开始自动找料：${total} 项待检索` };
  };

  const route = async (ctx: HandlerContext, body: unknown): Promise<void> => {
    const st = ctx.state;
    const { res, path, method, actor, actorName } = ctx;
    const b: Record<string, unknown> = isRecord(body) ? body : {};
    const segments = path.split("/").filter(Boolean); // ["api", ...]

    if (method === "GET" && path === "/api/state") {
      sendJson(res, 200, { state: st });
      return;
    }
    if (method === "GET" && path === "/api/activity") {
      sendJson(res, 200, { activity: st.activity });
      return;
    }
    if (method === "GET" && path === "/api/summary") {
      const adopted = st.items.filter(
        (i) => (i.decision === "adopted_verified" || i.decision === "adopted_pending") && activeCandidate(i),
      );
      sendJson(res, 200, {
        project: st.project,
        counts: {
          items: st.items.length,
          adopted: adopted.length,
          needsReview: st.items.filter((i) => i.needsReview).length,
          library: st.library.length,
        },
        ui: { view: st.view, selectedId: st.selectedId, boardQty: st.boardQty },
        items: st.items.map((i) => {
          const cand = activeCandidate(i);
          return {
            id: i.id,
            refs: i.refs,
            fnLabel: i.fnLabel,
            decision: i.decision,
            needsReview: !!i.needsReview,
            selectedCandidateId: i.selectedCandidateId,
            candidateCount: i.candidates.length,
            candidate: cand ? { id: cand.id, brand: cand.brand, mpn: cand.mpn, lcsc: cand.lcsc } : null,
            lastAgentUpdate: i.lastAgentUpdate ?? null,
          };
        }),
      });
      return;
    }

    if (method === "GET" && path === "/api/system/check") {
      const result = await checkSystem();
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (method === "POST" && path === "/api/system/install") {
      requireHuman(ctx, "安装运行依赖由评审人在界面发起。");
      const component = asString(b.component).trim();
      const summary = await installSystemComponent(component);
      pushActivity(actor, actorName, "system-install", summary);
      pushAgentMessage("system", summary, "运行环境");
      ctx.broadcast();
      sendJson(res, 200, { ok: true, component, summary });
      return;
    }

    if (method === "POST" && path === "/api/system/login/open") {
      requireHuman(ctx, "打开立创登录窗口由评审人在界面发起。");
      const result = await openLoginWindow();
      pushActivity(actor, actorName, "login-open", result.summary);
      pushAgentMessage("system", result.summary, "登录检测");
      ctx.broadcast();
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (method === "POST" && path === "/api/window") {
      requireHuman(ctx, "桌面窗口控制由评审人在界面操作。");
      const actionRaw = asString(b.action).trim();
      const allowed: NativeWindowAction[] = ["minimize", "toggle-max", "close", "drag"];
      if (!allowed.includes(actionRaw as NativeWindowAction)) throw new Error("不支持的窗口操作");
      const result = await controlAppWindow(actionRaw as NativeWindowAction);
      sendJson(res, 200, { ok: result.ok, ...(result.message ? { message: result.message } : {}) });
      return;
    }

    if (method === "GET" && path === "/api/agent/status") {
      const status = await agentRuntime.status();
      sendJson(res, 200, { ok: true, ...status, running: st.agentRunning });
      return;
    }

    if (method === "GET" && path === "/api/agent/config") {
      sendJson(res, 200, { ok: true, config: agentRuntime.publicConfig() });
      return;
    }

    if (method === "POST" && path === "/api/agent/config") {
      requireHuman(ctx, "AI Agent 设置由评审人在界面修改。");
      const patch = isRecord(b.config) ? b.config : b;
      const cfg = agentRuntime.updateConfig(patch);
      sendJson(res, 200, { ok: true, config: cfg });
      return;
    }

    if (method === "POST" && segments.length === 4 && segments[1] === "items" && segments[3] === "analyze") {
      requireHuman(ctx, "请在物料详情中发起单行 AI 核对。");
      const id = decodeURIComponent(segments[2]);
      const item = st.items.find(row => row.id === id);
      if (!item) itemNotFound(id);
      if (st.agentRunning) throw new Error("AI 正在运行，请稍后再试。");
      st.agentRunning = true;
      ctx.broadcast();
      try {
        const result = await analyzeAmbiguity(item, activeCandidate(item) ?? undefined,
          asString(b.question), prompt => agentRuntime.reviewMaterial(prompt));
        sendJson(res, 200, { ok: true, ...result });
      } finally {
        st.agentRunning = false;
        ctx.broadcast();
      }
      return;
    }

    if (method === "POST" && path === "/api/agent/test") {
      requireHuman(ctx, "AI Agent 连接测试由评审人在界面触发。");
      if (st.agentRunning) {
        const err = new Error("AI 正在运行中，请等待当前任务结束后再测试连接") as Error & { status?: number };
        err.status = 409;
        throw err;
      }
      const options: AgentTestOptions = {};
      if (typeof b.piModel === "string") options.piModel = b.piModel;
      const label = "PI-agent";
      st.agentRunning = true;
      pushAgentMessage("system", `开始测试 ${label} 连接…`, "agent-test");
      let result;
      try {
        result = await agentRuntime.test(options);
      } finally {
        st.agentRunning = false;
      }
      if (result.ok) {
        pushAgentMessage("system", `${label} 连接测试通过（${result.latencyMs} ms）：${result.message}`, "agent-test");
      } else {
        pushAgentMessage("error", `${label} 连接测试失败（${result.latencyMs} ms）：${result.message}`, "agent-test");
      }
      ctx.broadcast();
      sendJson(res, 200, result);
      return;
    }

    if (method === "POST" && path === "/api/agent/source") {
      requireHuman(ctx, "AI 自动找料由评审人在界面发起。");
      const scopeRaw = asString(b.scope).trim();
      const scope = scopeRaw === "all" ? "all" : "key";
      const force = b.force === true;
      const result = beginAutoSource({ scope, force });
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (method === "POST" && path === "/api/agent/chat") {
      requireHuman(ctx, "AI 对话由评审人在界面发起。");
      const message = asString(b.message).trim();
      if (!message) throw new Error("请输入要问 AI 的内容");
      if (message.length > 4000) throw new Error("消息过长（上限 4000 字）");
      const autoCommand = message.replace(/[。．.!！\s]+/g, "");
      if (/^(请|帮我)?(开启|开始|运行|执行|发起)?(ai)?自动找料$/i.test(autoCommand)) {
        const result = beginAutoSource({ scope: "key", ask: message });
        pushAgentMessage("system", result.summary, "AI 自动找料");
        sendJson(res, 200, { ok: true, accepted: result.accepted, queued: result.queued });
        return;
      }
      if (st.agentRunning) {
        const err = new Error("AI 正在运行中，请等待当前回复完成") as Error & { status?: number };
        err.status = 409;
        throw err;
      }
      st.agentRunning = true;
      pushAgentMessage("user", message, "你");
      sendJson(res, 200, { ok: true, accepted: true });
      void (async () => {
        try {
          const result = await agentRuntime.chat(message, agentContextSummary(), (note) => {
            pushAgentMessage("system", note, "agent");
          });
          pushAgentMessage("assistant", result.text, result.meta);
          pushActivity("agent", "AI Agent", "chat", `AI 对话回复（${result.provider}）`);
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          pushAgentMessage("error", `AI Agent 调用失败：${detail}`, "agent");
          pushActivity("agent", "AI Agent", "chat-error", `AI 对话失败：${detail.slice(0, 160)}`);
        } finally {
          if (state) state.agentRunning = false;
          broadcast();
        }
      })();
      return;
    }

    if (method === "POST" && path === "/api/agent/clear") {
      requireHuman(ctx, "清空 AI 对话由评审人在界面操作。");
      if (st.agentRunning) {
        const err = new Error("AI 正在运行中，无法清空对话") as Error & { status?: number };
        err.status = 409;
        throw err;
      }
      st.agentMessages = [];
      ctx.broadcast();
      sendJson(res, 200, { ok: true, state: st });
      return;
    }

    if (method === "POST" && path === "/api/reset") {
      if (!seed) throw new Error("种子状态尚未载入");
      const fresh = structuredClone(seed);
      st.project = fresh.project;
      st.items = fresh.items;
      st.library = fresh.library;
      st.brandDict = fresh.brandDict;
      activeBrandDictionary = st.brandDict;
      st.boardQty = fresh.boardQty;
      st.view = fresh.view;
      st.selectedId = fresh.selectedId;
      st.verifyChecks = fresh.verifyChecks;
      st.rules = fresh.rules;
      st.activity = [];
      st.agentMessages = [];
      st.agentRunning = false;
      versionSnapshots.clear();
      captureSnapshot(st.project.version, st.items, st.boardQty, "重置为示例项目");
      pushActivity(
        actor,
        actorName,
        "reset",
        `重置为种子快照（${st.items.length} 组关键料 / ${st.library.length} 项常用料）`,
      );
      ctx.broadcast();
      sendJson(res, 200, { ok: true, state: st });
      return;
    }

    if (method === "POST" && path === "/api/project/new") {
      requireHuman(ctx, "新建/导入本地项目由评审人在界面操作；外部 Agent 请使用 /api/import/result 提交分析结果。");
      const projectName = asString(b.name).trim();
      if (!projectName) throw new Error("项目名称必填");
      const versionName = asString(b.version).trim() || "RevA";
      const cleanedRoot = cleanLocalPath(b.dir);
      const boardQty = parseBoardQtyInput(b.boardQty);
      const now = nowIso();
      const entry = versionEntryFor(
        versionName,
        [],
        "空白项目 · 待分析",
        cleanedRoot ? pathBasename(cleanedRoot) : "",
        "新建空白项目；等待外部 Agent 分析或导入结果",
      );
      st.project = {
        name: projectName,
        version: versionName,
        ...(cleanedRoot ? { root: cleanedRoot } : {}),
        source: "imported",
        importedAt: now,
        versions: [entry],
      };
      st.items = [];
      st.selectedId = null;
      st.view = "review";
      st.verifyChecks = {};
      st.activity = [];
      versionSnapshots.clear();
      if (boardQty !== undefined) st.boardQty = boardQty;
      captureSnapshot(versionName, [], st.boardQty, "新建空白项目");
      const summary = `新建项目：${projectName} · ${versionName}`;
      pushActivity(actor, actorName, "project-new", summary);
      ctx.broadcast();
      sendJson(res, 200, { ok: true, summary, project: st.project, state: st });
      return;
    }

    if (method === "POST" && path === "/api/project/open") {
      requireHuman(ctx, "打开本地项目/结果文件由评审人在界面操作；外部 Agent 请使用 /api/import/result 提交分析结果。");
      const dirRaw = asString(b.dir).trim();
      const resultRaw = asString(b.resultPath).trim();
      if (!dirRaw && !resultRaw) throw new Error("请填写项目目录、原理图/KiCad/BOM 文件或分析结果文件路径");
      const nameOverride = asString(b.name).trim();
      const version = asString(b.version).trim() || undefined;
      const boardQty = parseBoardQtyInput(b.boardQty);
      const sourceTypeRaw = asString(b.sourceType).trim();
      const sourceType =
        sourceTypeRaw === "kicad" || sourceTypeRaw === "schematic" || sourceTypeRaw === "bom" || sourceTypeRaw === "auto"
          ? (sourceTypeRaw as "auto" | "kicad" | "schematic" | "bom")
          : undefined;
      const loaded = await loadProjectFromPaths({
        dir: dirRaw || undefined,
        pdfChipPackage: asString(b.pdfChipPackage),
        resultPath: resultRaw || undefined,
        nameHint: nameOverride || undefined,
        versionHint: version,
        sourceType,
      });
      if (nameOverride) loaded.name = nameOverride;
      const sources = loaded.sources;
      const sourceNames = [
        sources.resultPath ? `result: ${pathBasename(sources.resultPath)}` : "",
        sources.projectJsonPath ? "project.json" : "",
        sources.sourceType === "kicad" && sources.sourcePath ? `KiCad: ${pathBasename(sources.sourcePath)}` : "",
        sources.sourceType === "schematic" && sources.sourcePath ? `原理图: ${pathBasename(sources.sourcePath)}` : "",
        sources.bomPath ? `BOM: ${pathBasename(sources.bomPath)}` : "",
      ].filter(Boolean);
      const statusLabel = sources.resultPath
        ? "分析结果已导入"
        : sources.sourceType === "kicad"
          ? "KiCad 原理图已解析 · 待查价"
          : sources.sourceType === "schematic"
            ? "原理图 PDF 已解析 · 待查价"
            : sources.sourceType === "bom" || sources.bomPath
              ? "BOM 已解析 · 待查价"
              : sources.projectJsonPath
                ? "需求已导入 · 待分析"
                : "本地项目已导入";
      const rootPath = sources.dir ?? (sources.sourcePath ? pathDirname(sources.sourcePath) : undefined);
      const applied = applyLoadedProject(loaded, {
        version,
        root: rootPath,
        statusLabel,
        sourceNote: sourceNames.join(" · ") || "本地项目导入",
        boardQty,
      });
      const summary = `打开项目：${st.project.name} · ${st.project.version} · ${st.items.length} 项${
        applied.needsReview ? `（其中 ${applied.needsReview} 项待复审）` : ""
      }`;
      pushActivity(actor, actorName, "project-open", summary);
      ctx.broadcast();
      sendJson(res, 200, {
        ok: true,
        summary,
        project: st.project,
        warnings: loaded.warnings,
        sources: loaded.sources,
        state: st,
      });
      return;
    }

    if (method === "POST" && path === "/api/project/upload") {
      requireHuman(ctx, "上传/导入原理图或 BOM 由评审人在界面操作；外部 Agent 请使用 /api/import/result 提交分析结果。");
      const rawName = pathBasename(asString(b.filename).trim());
      if (!rawName) throw new Error("请选择要导入的文件");
      const ext = pathExtname(rawName).toLowerCase();
      if (![".pdf", ".csv", ".tsv", ".json", ".kicad_sch", ".kicad_pro"].includes(ext)) {
        throw new Error("仅支持原理图 PDF、BOM CSV/TSV、KiCad .kicad_sch/.kicad_pro、project.json 或 result.json");
      }
      const base64 = asString(b.contentBase64).replace(/^data:[^,]*,/, "");
      if (!base64) throw new Error("文件内容为空");
      const buffer = Buffer.from(base64, "base64");
      if (buffer.length === 0) throw new Error("文件内容为空");
      if (buffer.length > 16 * 1024 * 1024) throw new Error("文件过大（上限 16MB），可改用本地路径导入");
      const workspaceRoot = findWorkspaceRoot() ?? process.cwd();
      const projectsRoot = pathJoin(workspaceRoot, "projects");
      fs.mkdirSync(projectsRoot, { recursive: true });
      const stem = safeFileToken(pathBasename(rawName, ext)).slice(0, 48) || "uploaded-project";
      let projectDir = pathJoin(projectsRoot, stem);
      for (let n = 2; fs.existsSync(projectDir); n += 1) {
        projectDir = pathJoin(projectsRoot, `${stem}-${n}`);
      }
      fs.mkdirSync(projectDir, { recursive: true });
      const savedPath = pathJoin(projectDir, rawName);
      fs.writeFileSync(savedPath, buffer);
      pushAgentMessage("system", `正在解析上传文件 ${rawName}…`, "导入");
      const nameOverride = asString(b.name).trim();
      const version = asString(b.version).trim() || undefined;
      const boardQty = parseBoardQtyInput(b.boardQty);
      let loaded;
      try {
        loaded = await loadProjectFromPaths({
          dir: savedPath,
          pdfChipPackage: asString(b.pdfChipPackage),
          nameHint: nameOverride || undefined,
          versionHint: version,
        });
      } catch (err) {
        fs.rmSync(projectDir, { recursive: true, force: true });
        pushAgentMessage("error", `解析 ${rawName} 失败：${err instanceof Error ? err.message : String(err)}`, "导入");
        throw err;
      }
      if (nameOverride) loaded.name = nameOverride;
      const sources = loaded.sources;
      const statusLabel =
        sources.sourceType === "result"
          ? "分析结果已导入"
          : sources.sourceType === "kicad"
            ? "KiCad 原理图已解析 · 待查价"
            : sources.sourceType === "schematic"
              ? "原理图 PDF 已解析 · 待查价"
              : sources.bomPath || sources.sourceType === "bom"
                ? "BOM 已解析 · 待查价"
                : sources.projectJsonPath
                  ? "需求已导入 · 待分析"
                  : "文件已导入";
      const applied = applyLoadedProject(loaded, {
        version,
        root: projectDir,
        statusLabel,
        sourceNote: `导入文件: ${rawName}`,
        boardQty,
      });
      const summary = `已导入 ${rawName}：${st.project.name} · 解析出 ${st.items.length} 组物料${
        applied.needsReview ? `（${applied.needsReview} 项待复审）` : ""
      }`;
      pushActivity(actor, actorName, "project-upload", summary);
      pushAgentMessage(
        "system",
        `${summary}${loaded.warnings?.length ? `；${loaded.warnings.length} 条提示（见导入结果）` : ""}`,
        "导入",
      );
      ctx.broadcast();
      sendJson(res, 200, {
        ok: true,
        summary,
        uploadPath: savedPath,
        projectDir,
        project: st.project,
        warnings: loaded.warnings,
        sources,
        state: st,
      });
      return;
    }

    if (method === "GET" && path === "/api/project/diff") {
      const url = new URL(ctx.req.url ?? "/api/project/diff", "http://127.0.0.1");
      const diff = resolveProjectDiff(
        url.searchParams.get("to")?.trim() || undefined,
        url.searchParams.get("from")?.trim() || undefined,
      );
      sendJson(res, 200, { ok: true, diff });
      return;
    }

    if (method === "POST" && path === "/api/project/quote") {
      const force = b.force === true;
      const silentLookup = typeof b.silent === "boolean" ? b.silent : st.silentLookup !== false;
      let priced = 0;
      let skipped = 0;
      const quotedIds: string[] = [];
      let liveChecked = false;
      let interrupted = "";
      let retriesFound = 0;
      const failed: { id: string; refs: string; query: string; reason: string }[] = [];
      const capturedAt = nowIso().slice(0, 10);
      pushAgentMessage(
        "system",
        `开始立创查价（${silentLookup ? "静默模式" : "可见浏览器模式"}）：共 ${st.items.length} 组物料（优先本地缓存，缺失项实时查立创）…`,
        "查价",
      );
      for (const item of st.items) {
        const { skip, valueDefined, lookup } = quoteInput(item);
        if (skip) {
          item.category = "非采购件";
          skipped += 1;
          quotedIds.push(item.id);
          continue;
        }
        const previousCategory = item.category;
        const { expectKind: hintsKind, query: searchQuery, lcsc: lookupCode, mpn: lookupMpn } = lookup;
        const hintedCategory = inferredBomCategory(hintsKind, item.origPackage);
        if (item.sourceType === "bom") {
          item.category = hintedCategory ?? "未分类";
        }
        if (valueDefined && searchQuery) item.origQuery = searchQuery;
        if (!lookupMpn && !lookupCode && !searchQuery) {
          failed.push({ id: item.id, refs: item.refs, query: item.fnLabel, reason: "未标注 MPN/LCSC/搜索词" });
          continue;
        }
        const hasPrice =
          item.candidates.some((cand) => cand.parts.some((part) => Boolean(part.price))) ||
          item.origParts.some((part) => Boolean(part.price));
        const categoryStale = valueDefined && !categoryMatchesKind(previousCategory, hintsKind);
        const cacheMissing =
          !force &&
          (valueDefined
            ? categoryStale
            : Boolean(lookupCode || lookupMpn) && !hasCachedPart({ lcsc: lookupCode, mpn: lookupMpn }));
        if (hasPrice && !force && !cacheMissing) {
          skipped += 1;
          continue;
        }
        // Local hits require no browser. Before the first network fallback,
        // verify the same profile as the CLI. Stop the batch on a login redirect.
        let part = await lookupPart({ ...lookup, allowCli: false });
        if (!part || part.estimateKind === "missing") {
          try {
            if (!liveChecked) {
              const check = await checkSystem();
              if (!check.liveReady || check.loginWindowOpen) {
                throw new CatalogAccessError(check.loginWindowOpen ? "请关闭登录窗口后继续。" : check.summary);
              }
              liveChecked = true;
            }
            part = await lookupPart({ ...lookup, allowCli: true, silent: silentLookup });
          } catch (err) {
            if (!(err instanceof CatalogAccessError)) throw err;
            interrupted = err.message;
            break;
          }
        }
        if (!part) {
          failed.push({
            id: item.id,
            refs: item.refs,
            query: searchQuery || lookupCode || lookupMpn,
            reason: "没有找到可核实的匹配，请核对编号、型号、封装和参数",
          });
          continue;
        }
        if (part.retryQuery) retriesFound++;
        if (part.estimateReason) {
          const flag = part.estimateKind === "missing" ? "未命中原型号" : "原型号冲突";
          const estimate = baselineCandidateFromLookup(item, part);
          estimate.id = `${item.id}-estimate`;
          estimate.priority = "suggest";
          estimate.levels = [];
          estimate.strategyHits = ["参数估价"];
          estimate.rationale = part.estimateReason;
          estimate.risks = [part.estimateReason];
          estimate.changeNote = flag + "，仅供估价";
          estimate.specs = compareMaterial(item, estimate, st.boardQty).specs;
          const old = item.candidates.findIndex(c => c.id === estimate.id);
          if (old < 0) item.candidates.push(estimate);
          else {
            const previous = item.candidates[old];
            if (previous.lcsc !== estimate.lcsc && item.decision !== "undecided" && item.decision !== "suggested") {
              item.needsReview = true;
            }
            item.candidates[old] = { ...estimate, checks: previous.checks, verify: previous.verify };
          }
          item.tags = [...(item.tags ?? []).filter(t => t !== "原型号冲突" && t !== "未命中原型号"), flag];
          if (item.candidates.length === 1) item.selectedCandidateId = estimate.id;
          priced += 1;
          continue;
        }
        if (item.tags?.some(t => t === "原型号冲突" || t === "未命中原型号")) {
          item.tags = item.tags.filter(t => t !== "原型号冲突" && t !== "未命中原型号");
          const estimateId = `${item.id}-estimate`;
          if (item.decision === "undecided" || item.decision === "suggested") {
            item.candidates = item.candidates.filter(c => c.id !== estimateId);
            if (item.selectedCandidateId === estimateId) item.selectedCandidateId = undefined;
          } else item.needsReview = true;
        }
        const price = toPriceSource(part, capturedAt);
        if (valueDefined) {
          item.origBrand = part.brand || item.origBrand || "";
          item.origMpn = part.model || "";
          item.origLcsc = part.code || "";
          item.origPackage = item.origPackage || part.packageName || "";
          item.origSpecs = {
            ...(item.origValue ? { Value: item.origValue } : {}),
            ...(item.origPackage ? { Footprint: item.origPackage } : {}),
            ...part.specs,
          };
        } else {
          item.origBrand = item.origBrand || part.brand || "";
          item.origMpn = item.origMpn || part.model || "";
          item.origLcsc = item.origLcsc || part.code || "";
          item.origPackage = item.origPackage || part.packageName || "";
          item.origSpecs = { ...(item.origSpecs ?? {}), ...part.specs };
        }
        if (part.stock != null) item.origStock = part.stock;
        if (part.moq != null) item.origMoq = part.moq;
        if (item.sourceType === "bom") {
          item.category = hintedCategory ?? (part.category || "未分类");
        } else if (item.category === "未分类" && part.category) {
          item.category = part.category;
        }
        if (/^PDF 解析/.test(item.fnLabel)) {
          const kind = part.category || "解析型号";
          const brandBit = item.origBrand ? `${item.origBrand} ` : "";
          item.fnLabel = `${brandBit}${part.model || part.code || item.origMpn || item.origLcsc} · ${kind}`;
        }
        const basePart: PartRef = {
          brand: item.origBrand,
          mpn: item.origMpn,
          lcsc: item.origLcsc,
          qtyPerBoard: item.qty,
          package: item.origPackage,
          price,
        };
        if (item.origParts.length === 0) item.origParts = [basePart];
        else {
          item.origParts[0] = { ...item.origParts[0], ...basePart };
        }
        if (item.candidates.length === 0) {
          const baseline = baselineCandidateFromLookup(item, part);
          item.candidates = [baseline];
          item.selectedCandidateId = baseline.id;
        } else {
          refreshBaselineCandidateFromLookup(item, part);
        }
        priced += 1;
        quotedIds.push(item.id);
      }
      // Quoting only enriches original material metadata (price/package/specs); keep the
      // current version baseline in sync so version diffs only show actual material swaps.
      const baseSnap = versionSnapshots.get(st.project.version);
      if (baseSnap && quotedIds.length > 0) {
        const quotedSet = new Set(quotedIds);
        baseSnap.items = baseSnap.items.map((snapItem) => {
          if (!quotedSet.has(snapItem.id)) return snapItem;
          const current = st.items.find((i) => i.id === snapItem.id);
          if (!current) return snapItem;
          const hadCandidates = snapItem.candidates.length > 0;
          const nextSnap: ReviewItem = {
            ...snapItem,
            origBrand: current.origBrand,
            origMpn: current.origMpn,
            origLcsc: current.origLcsc,
            origPackage: current.origPackage,
            origSpecs: current.origSpecs ? { ...current.origSpecs } : undefined,
            origStock: current.origStock,
            origMoq: current.origMoq,
            origParts: structuredClone(current.origParts),
          };
          if (!hadCandidates) {
            nextSnap.candidates = current.candidates.length > 0 ? [structuredClone(current.candidates[0])] : [];
            nextSnap.selectedCandidateId = nextSnap.candidates[0]?.id;
          } else {
            const snapIdx = nextSnap.candidates.findIndex(
              (candidate) =>
                candidate.id === `${snapItem.id}-orig` || candidate.strategyHits.includes("原方案基线"),
            );
            const currentBaseline = current.candidates.find(
              (candidate) =>
                candidate.id === `${current.id}-orig` || candidate.strategyHits.includes("原方案基线"),
            );
            if (snapIdx >= 0 && currentBaseline) {
              nextSnap.candidates = nextSnap.candidates.map((candidate, i) =>
                i === snapIdx ? structuredClone(currentBaseline) : candidate,
              );
            }
          }
          return nextSnap;
        });
      }
      let originalTotal = 0;
      let activeTotal = 0;
      let pricedItems = 0;
      for (const item of st.items) {
        const origCost =
          partsCostPerBoard(item.origParts, st.boardQty) ??
          (item.candidates[0] ? partsCostPerBoard(item.candidates[0].parts, st.boardQty) : null);
        const activeCost = materialSnapshot(item, st.boardQty).costPerBoard;
        if (origCost != null) {
          originalTotal += origCost;
          pricedItems += 1;
        }
        if (activeCost != null) activeTotal += activeCost;
      }
      const unpricedItems = st.items.filter(
        (item) =>
          partsCostPerBoard(item.origParts, st.boardQty) == null &&
          materialSnapshot(item, st.boardQty).costPerBoard == null,
      ).length;
      const board = {
        originalPerBoard: Math.round((originalTotal + Number.EPSILON) * 10000) / 10000,
        activePerBoard: Math.round((activeTotal + Number.EPSILON) * 10000) / 10000,
        pricedItems,
        totalItems: st.items.length,
        unpricedItems,
        boardQty: st.boardQty,
      };
      const estimates = st.items.filter(item => item.tags?.some(t => t === "原型号冲突" || t === "未命中原型号")).length;
      const baseSummary = `立创查价：新报价 ${priced} 项${retriesFound ? `，二次检索命中 ${retriesFound} 项` : ""}${estimates ? `，参数估价待核对 ${estimates} 项` : ""}${skipped ? `，跳过 ${skipped} 项` : ""}${
        failed.length ? `，未匹配 ${failed.length} 项` : ""
      }；整板估算 ￥${board.originalPerBoard.toFixed(4)}/板（${st.boardQty} 板 ￥${(
        board.originalPerBoard * st.boardQty
      ).toFixed(2)}）`;
      let quotePath: string | undefined;
      const root = st.project.root;
      if (!interrupted && root && fs.existsSync(root) && fs.statSync(root).isDirectory()) {
        try {
          const tmpDir = projectTmpDir(root);
          fs.mkdirSync(tmpDir, { recursive: true });
          const target = pathJoin(tmpDir, `quote-${safeFileToken(st.project.version)}.json`);
          const snapshot = {
            project: st.project.name,
            version: st.project.version,
            boardQty: st.boardQty,
            generatedAt: nowIso(),
            summary: baseSummary,
            board,
            priced,
            skipped,
            failed,
            items: st.items.map((item) => {
              const cand = activeCandidate(item);
              return {
                id: item.id,
                refs: item.refs,
                fnLabel: item.fnLabel,
                qty: item.qty,
                category: item.category,
                origBrand: item.origBrand,
                origMpn: item.origMpn,
                origLcsc: item.origLcsc,
                origOrigin: item.origOrigin,
                origPackage: item.origPackage,
                origStock: item.origStock ?? null,
                origMoq: item.origMoq ?? null,
                origSpecs: item.origSpecs ?? {},
                origCostPerBoard: partsCostPerBoard(item.origParts, st.boardQty),
                origParts: item.origParts,
                selectedCandidateId: item.selectedCandidateId ?? null,
                candidate: cand
                  ? {
                      id: cand.id,
                      brand: cand.brand,
                      mpn: cand.mpn,
                      lcsc: cand.lcsc,
                      origin: cand.origin,
                      package: cand.package,
                      stock: cand.stock,
                      moq: cand.moq ?? null,
                      costPerBoard: partsCostPerBoard(cand.parts, st.boardQty),
                      parts: cand.parts,
                      specs: cand.specs,
                    }
                  : null,
              };
            }),
          };
          fs.writeFileSync(target, JSON.stringify(snapshot, null, 2) + "\n", "utf8");
          quotePath = target;
        } catch {
          quotePath = undefined;
        }
      }
      const summary = interrupted ? `查价已暂停，保留本次已查到的 ${priced} 项。${interrupted}` : quotePath
        ? `${baseSummary}；查价数据已保存至 .lcsc-tmp/${pathBasename(quotePath)}`
        : baseSummary;
      pushActivity(actor, actorName, "quote", summary);
      pushAgentMessage(interrupted ? "error" : "system", summary, "查价");
      if (failed.length > 0) {
        pushAgentMessage(
          "error",
          `查价未匹配 ${failed.length} 组：${failed
            .slice(0, 12)
            .map((f) => `${f.refs}（${f.reason}）`)
            .join("；")}${failed.length > 12 ? " 等" : ""}`,
          "查价",
        );
      }
      ctx.broadcast();
      sendJson(res, 200, { ok: true, summary, priced, skipped, failed, board, quotePath, interrupted, retriesFound, silent: silentLookup, state: st });
      return;
    }

    if (
      method === "POST" &&
      segments.length === 4 &&
      segments[1] === "items" &&
      segments[3] === "open-search"
    ) {
      const itemId = decodeURIComponent(segments[2]);
      const item = st.items.find((i) => i.id === itemId);
      if (!item) itemNotFound(itemId);
      const query = asString(b.query).trim() || defaultItemSearchQuery(item);
      if (!query) throw new Error(`物料 ${item.refs} 没有可用于搜索的型号/关键词`);
      const url = `https://so.szlcsc.com/global.html?k=${encodeURIComponent(query)}`;
      const inApp = b.inApp === true;
      const opened = inApp ? false : openExternalUrl(url);
      pushActivity(
        actor,
        actorName,
        "open-search",
        inApp
          ? `在软件内打开立创商城搜索：${item.refs}「${query}」`
          : `打开立创商城搜索：${item.refs}「${query}」${opened ? "" : "（未自动拉起浏览器，请复制链接）"}`,
      );
      ctx.broadcast();
      sendJson(res, 200, { ok: true, itemId, query, url, opened, inApp });
      return;
    }

    if (
      method === "POST" &&
      segments.length === 4 &&
      segments[1] === "items" &&
      segments[3] === "compare"
    ) {
      const itemId = decodeURIComponent(segments[2]);
      const item = st.items.find((i) => i.id === itemId);
      if (!item) itemNotFound(itemId);
      const lcsc = asString(b.lcsc).trim() || undefined;
      const mpn = asString(b.mpn).trim() || undefined;
      const query = asString(b.query).trim() || undefined;
      const directManual = b.direct === true && isRecord(b.manual);
      let part: LookupPart | null = directManual
        ? null
        : await lookupPart({ lcsc, mpn, query, silent: st.silentLookup !== false });
      if (!part && isRecord(b.manual)) part = manualPartFromBody(b);
      if (!part) {
        throw new Error(
          `未在本地缓存或立创查询到「${lcsc || mpn || query || "所填物料"}」；请核对编号/型号，或展开手动填写品牌、封装、单价与参数。`,
        );
      }
      const { candidate, comparison } = adjustCandidateFromLookup(item, part, st.boardQty, "manual");
      sendJson(res, 200, {
        ok: true,
        itemId,
        source: part.source,
        candidate,
        comparison,
      });
      return;
    }

    if (
      method === "POST" &&
      segments.length === 4 &&
      segments[1] === "items" &&
      segments[3] === "agent-adjust"
    ) {
      if (Array.isArray(b.items)) {
        throw new Error("Agent 自动调整限单物料：一次只能调整当前路径中的一个物料");
      }
      const itemId = decodeURIComponent(segments[2]);
      const item = st.items.find((i) => i.id === itemId);
      if (!item) itemNotFound(itemId);
      const explicitLcsc = asString(b.lcsc).trim();
      const explicitMpn = asString(b.mpn).trim();
      let part: LookupPart | null = null;
      let queryUsed = "";
      if (explicitLcsc || explicitMpn) {
        part = await lookupPart({ lcsc: explicitLcsc, mpn: explicitMpn, silent: st.silentLookup !== false });
        queryUsed = explicitLcsc || explicitMpn;
      }
      if (!part) {
        const current = activeCandidateOf(item);
        const originalCode = (current?.lcsc || item.origLcsc).toUpperCase();
        const originalModel = (current?.mpn || item.origMpn).toUpperCase();
        const queries = [
          asString(b.query).trim(),
          defaultItemSearchQuery(item),
          `${item.fnLabel} ${item.origPackage || ""}`.trim(),
        ].filter((q, idx, arr) => q && arr.indexOf(q) === idx);
        for (const query of queries) {
          const rows = await searchCandidates(query, 12, { silent: st.silentLookup !== false });
          const samePackage = rows.filter(
            (row) =>
              (row.prices?.length ?? 0) > 0 &&
              !(originalCode && row.code && row.code.toUpperCase() === originalCode) &&
              !(originalModel && row.model && row.model.toUpperCase() === originalModel) &&
              (!item.origPackage || !row.packageName || row.packageName.toUpperCase().includes(item.origPackage.toUpperCase()) || item.origPackage.toUpperCase().includes(row.packageName.toUpperCase())),
          );
          const anyPackage = rows.filter(
            (row) =>
              (row.prices?.length ?? 0) > 0 &&
              !(originalCode && row.code && row.code.toUpperCase() === originalCode) &&
              !(originalModel && row.model && row.model.toUpperCase() === originalModel),
          );
          const picked = samePackage[0] || anyPackage[0];
          if (picked) {
            part = picked;
            queryUsed = query;
            break;
          }
        }
      }
      if (part) {
        const { candidate, comparison } = adjustCandidateFromLookup(item, part, st.boardQty, "agent");
        sendJson(res, 200, {
          ok: true,
          scope: "single-item",
          itemId,
          queryUsed,
          source: part.source,
          candidate,
          comparison,
          summary: `Agent 单料结果：${item.refs} 建议 ${candidate.brand} ${candidate.mpn}（仅本物料，供人工确认）`,
        });
        return;
      }
      const current = activeCandidateOf(item);
      const alternative = item.candidates
        .filter((cand) => cand.id !== current?.id)
        .sort((a, b) => {
          const pa = a.parts[0]?.price?.tiers?.[0]?.price ?? Number.POSITIVE_INFINITY;
          const pb = b.parts[0]?.price?.tiers?.[0]?.price ?? Number.POSITIVE_INFINITY;
          return pa - pb;
        })[0];
      if (alternative) {
        const comparison = compareMaterial(item, alternative, st.boardQty);
        sendJson(res, 200, {
          ok: true,
          scope: "single-item",
          itemId,
          queryUsed: "现有候选",
          source: "existing-candidate",
          candidate: alternative,
          comparison,
          summary: `Agent 单料结果：${item.refs} 从现有候选中选取 ${alternative.brand} ${alternative.mpn}`,
        });
        return;
      }
      throw new Error(
        `Agent 未找到 ${item.refs}（${item.origMpn || item.fnLabel}）的可用单料替代结果；可调整搜索关键词后重试，或让外部 Agent 按单料流程提交候选。`,
      );
    }

    if (
      method === "POST" &&
      segments.length === 4 &&
      segments[1] === "items" &&
      segments[3] === "apply-adjust"
    ) {
      const itemId = decodeURIComponent(segments[2]);
      const item = st.items.find((i) => i.id === itemId);
      if (!item) itemNotFound(itemId);
      let rawCandidate: Record<string, unknown> | null = isRecord(b.candidate) ? b.candidate : null;
      if (!rawCandidate) {
        const lcsc = asString(b.lcsc).trim() || undefined;
        const mpn = asString(b.mpn).trim() || undefined;
        const query = asString(b.query).trim() || undefined;
        let part = await lookupPart({ lcsc, mpn, query, silent: st.silentLookup !== false });
        if (!part && isRecord(b.manual)) part = manualPartFromBody(b);
        if (!part) throw new Error("apply-adjust 需要 candidate，或可查询的 lcsc/mpn/query/manual 字段");
        rawCandidate = adjustCandidateFromLookup(item, part, st.boardQty, "manual").candidate as unknown as Record<string, unknown>;
      }
      const incoming = normalizeCandidate(rawCandidate, item.id, item.candidates.length);
      if (!incoming.mpn && !incoming.lcsc) throw new Error("候选至少需要 mpn 或 lcsc");
      const matchIdx = item.candidates.findIndex(
        (cand) =>
          cand.id === incoming.id ||
          (incoming.lcsc && cand.lcsc && cand.lcsc.toUpperCase() === incoming.lcsc.toUpperCase()) ||
          (incoming.mpn && cand.mpn && cand.mpn.toUpperCase() === incoming.mpn.toUpperCase()),
      );
      let finalCandidate: Candidate;
      if (matchIdx >= 0) {
        incoming.id = item.candidates[matchIdx].id;
        finalCandidate = { ...item.candidates[matchIdx], ...incoming };
        item.candidates[matchIdx] = finalCandidate;
      } else {
        let id = incoming.id;
        let suffix = item.candidates.length + 1;
        while (item.candidates.some((cand) => cand.id === id)) id = `${item.id}-c${suffix++}`;
        incoming.id = id;
        finalCandidate = incoming;
        item.candidates.push(finalCandidate);
      }
      const comparison = compareMaterial(item, finalCandidate, st.boardQty);
      item.selectedCandidateId = finalCandidate.id;
      if (typeof b.note === "string" && b.note.trim()) item.note = b.note.trim();
      const summary = `单料调整：${item.refs} 当前 → ${finalCandidate.brand} ${finalCandidate.mpn}${
        comparison.priceDeltaPerBoard != null
          ? `（每板${comparison.priceDeltaPerBoard >= 0 ? "省" : "贵"} ￥${Math.abs(
              comparison.priceDeltaPerBoard,
            ).toFixed(4)}）`
          : ""
      }`;
      pushActivity(actor, actorName, "apply-adjust", summary);
      ctx.broadcast();
      sendJson(res, 200, { ok: true, summary, candidate: finalCandidate, comparison, item, state: st });
      return;
    }

    if (method === "POST" && path === "/api/project/submit-version") {
      requireHuman(ctx, "提交新版本由评审人在界面确认；外部 Agent 可提交候选后由评审人复核并提交。");
      const oldVersion = st.project.version;
      if (!versionSnapshots.has(oldVersion)) {
        captureSnapshot(oldVersion, st.items, st.boardQty, "提交前当前版本状态");
      }
      const baseSnap = versionSnapshots.get(oldVersion);
      if (!baseSnap) throw new Error(`找不到当前版本 ${oldVersion} 的基线快照`);
      const existingVersions = st.project.versions.map((v) => v.name);
      const requested = asString(b.version).trim();
      if (requested && existingVersions.includes(requested)) {
        throw new Error(`版本 ${requested} 已存在，请换一个版本标签`);
      }
      const newVersion = requested || nextVersionName(oldVersion, existingVersions);
      if (newVersion === oldVersion) throw new Error("新版本标签不能与当前版本相同");
      const diff = buildProjectDiff({
        project: st.project.name,
        from: oldVersion,
        to: newVersion,
        boardQty: st.boardQty,
        fromItems: baseSnap.items,
        toItems: st.items,
      });
      if (diff.changes.length === 0) {
        throw new Error("当前没有可提交的物料修改：请先做单料调整、切换候选或应用策略");
      }
      const now = nowIso();
      const costNote =
        diff.summary.costBeforePerBoard != null && diff.summary.costAfterPerBoard != null
          ? `整板 ￥${diff.summary.costBeforePerBoard.toFixed(4)} → ￥${diff.summary.costAfterPerBoard.toFixed(4)}/板`
          : `${diff.changes.length} 项物料变更`;
      const note =
        asString(b.note).trim() ||
        `由 ${oldVersion} 提交：${diff.changes.length} 项变更（改料 ${diff.summary.changedItems}）`;
      const versionEntry: VersionInfo = {
        id: `v-${Date.now()}-${crypto.randomUUID().slice(0, 4)}`,
        name: newVersion,
        dir: st.project.root ? pathBasename(st.project.root) : "",
        date: now.slice(0, 10),
        status: "新版本已提交",
        keyParts: st.items.length,
        lcscCount: st.items.reduce(
          (count, item) =>
            count +
            item.candidates.filter((cand) => cand.lcsc).length +
            item.origParts.filter((part) => part.lcsc).length,
          0,
        ),
        costNote,
        note,
      };
      st.project = {
        ...st.project,
        version: newVersion,
        baseline: oldVersion,
        versions: [...st.project.versions, versionEntry],
      };
      captureSnapshot(newVersion, st.items, st.boardQty, note);
      const artifacts = writeVersionArtifacts(
        st.project.root,
        st.project.name,
        oldVersion,
        newVersion,
        diff,
        st.items,
        st.boardQty,
      );
      const summary = `提交新版本：${oldVersion} → ${newVersion} · ${diff.changes.length} 项物料变更${
        diff.summary.deltaPerBoard != null
          ? ` · 每板成本${diff.summary.deltaPerBoard > 0 ? "增加" : diff.summary.deltaPerBoard < 0 ? "降低" : "不变"} ￥${Math.abs(
              diff.summary.deltaPerBoard,
            ).toFixed(4)}`
          : ""
      }`;
      pushActivity(actor, actorName, "submit-version", summary);
      ctx.broadcast();
      sendJson(res, 200, {
        ok: true,
        summary,
        version: newVersion,
        from: oldVersion,
        to: newVersion,
        diff,
        artifacts,
        state: st,
      });
      return;
    }

    if (method === "POST" && path === "/api/project/reveal") {
      requireHuman(ctx, "打开输出文件夹由评审人在界面操作。");
      const root = st.project.root;
      if (!root) throw new Error("当前项目没有绑定本地项目目录，无法打开 .lcsc-tmp");
      if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
        throw new Error(`项目目录不存在：${root}`);
      }
      const tmpDir = projectTmpDir(root);
      fs.mkdirSync(tmpDir, { recursive: true });
      let opened = false;
      if (process.env.LCSC_NO_OPEN !== "1") {
        try {
          const child =
            process.platform === "win32"
              ? spawn("explorer.exe", [tmpDir], { detached: true, stdio: "ignore", windowsHide: true })
              : spawn(process.platform === "darwin" ? "open" : "xdg-open", [tmpDir], {
                  detached: true,
                  stdio: "ignore",
                });
          child.on("error", () => {});
          child.unref();
          opened = true;
        } catch {
          opened = false;
        }
      }
      sendJson(res, 200, { ok: true, path: tmpDir, opened });
      return;
    }

    if (method === "POST" && path === "/api/project/export") {
      const kind = asString(b.kind).trim();
      const root = st.project.root;
      if (!root) {
        throw new Error("当前项目没有绑定本地目录，无法写入 .lcsc-tmp；请通过项目目录或源文件路径打开项目。");
      }
      if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
        throw new Error(`项目目录不存在：${root}`);
      }
      const tmpDir = projectTmpDir(root);
      fs.mkdirSync(tmpDir, { recursive: true });
      const version = asString(b.version).trim() || st.project.version;
      const stamp = safeFileToken(version);

      if (kind === "diff") {
        const diff = resolveProjectDiff(
          asString(b.to).trim() || undefined,
          asString(b.from).trim() || undefined,
        );
        const diffPath = pathJoin(
          tmpDir,
          `diff-${safeFileToken(diff.from)}-to-${safeFileToken(diff.to)}.json`,
        );
        fs.writeFileSync(
          diffPath,
          JSON.stringify(
            { project: st.project.name, from: diff.from, to: diff.to, boardQty: st.boardQty, diff },
            null,
            2,
          ) + "\n",
          "utf8",
        );
        const summary = `差异已写入项目临时目录：${diffPath}`;
        pushActivity(actor, actorName, "export-diff", summary);
        ctx.broadcast();
        sendJson(res, 200, { ok: true, kind, dir: tmpDir, path: diffPath, diff });
        return;
      }

      if (kind === "change-order-md" || kind === "change-order-json") {
        const content = asString(b.content);
        if (!content.trim()) throw new Error("change-order 导出需要非空 content");
        const ext = kind.endsWith("md") ? "md" : "json";
        const filePath = pathJoin(tmpDir, `change-order-${stamp}.${ext}`);
        fs.writeFileSync(filePath, content.endsWith("\n") ? content : `${content}\n`, "utf8");
        const summary = `变更单已写入项目临时目录：${filePath}`;
        pushActivity(actor, actorName, "export-change-order", summary);
        ctx.broadcast();
        sendJson(res, 200, { ok: true, kind, dir: tmpDir, path: filePath });
        return;
      }

      if (kind === "report") {
        let diff: ProjectDiff | null = null;
        try {
          diff = resolveProjectDiff();
        } catch {
          diff = null;
        }
        const reportPath = pathJoin(tmpDir, `report-${stamp}.md`);
        const bomPath = pathJoin(tmpDir, `bom-${stamp}.csv`);
        const jsonPath = pathJoin(tmpDir, `result-${stamp}.json`);
        fs.writeFileSync(
          reportPath,
          buildProjectReportMarkdown({ project: st.project, items: st.items, boardQty: st.boardQty, diff }),
          "utf8",
        );
        fs.writeFileSync(bomPath, buildProjectBomCsv(st.items, st.boardQty), "utf8");
        fs.writeFileSync(
          jsonPath,
          JSON.stringify(
            {
              project: st.project.name,
              version: st.project.version,
              boardQty: st.boardQty,
              generatedAt: nowIso(),
              items: st.items,
              diff,
            },
            null,
            2,
          ) + "\n",
          "utf8",
        );
        const summary = `报告 / BOM / 结果已写入项目临时目录：${tmpDir}`;
        pushActivity(actor, actorName, "export-report", summary);
        ctx.broadcast();
        sendJson(res, 200, {
          ok: true,
          kind,
          dir: tmpDir,
          path: reportPath,
          files: { reportPath, bomPath, jsonPath },
        });
        return;
      }

      throw new Error(`不支持的导出类型：${kind || "(空)"}`);
    }

    if (method === "POST" && path === "/api/ui") {
      let changed = false;
      if (b.view !== undefined) {
        if (typeof b.view !== "string" || !(VIEWS as readonly string[]).includes(b.view)) {
          throw new Error(`view 必须是 ${VIEWS.join(" / ")}`);
        }
        if (st.view !== b.view) {
          st.view = b.view as ControlState["view"];
          changed = true;
        }
      }
      if (b.selectedId !== undefined) {
        const next = b.selectedId === null ? null : asString(b.selectedId);
        if (next !== null && !st.items.some((i) => i.id === next)) throw new Error(`找不到 selectedId=${next}`);
        if (st.selectedId !== next) {
          st.selectedId = next;
          changed = true;
        }
      }
      if (b.boardQty !== undefined) {
        const qty = Math.round(asNumber(b.boardQty, NaN));
        if (!Number.isFinite(qty) || qty < 1 || qty > 9999) throw new Error("boardQty 必须在 1–9999 之间");
        if (st.boardQty !== qty) {
          st.boardQty = qty;
          changed = true;
        }
      }
      if (isRecord(b.rules)) {
        if (typeof b.rules.onlyKey === "boolean" && st.rules.onlyKey !== b.rules.onlyKey) {
          st.rules.onlyKey = b.rules.onlyKey;
          changed = true;
        }
        if (
          typeof b.rules.ignorePassives === "boolean" &&
          st.rules.ignorePassives !== b.rules.ignorePassives
        ) {
          st.rules.ignorePassives = b.rules.ignorePassives;
          changed = true;
        }
      }
      if (typeof b.silentLookup === "boolean" && st.silentLookup !== b.silentLookup) {
        st.silentLookup = b.silentLookup;
        changed = true;
      }
      if (changed) {
        if (actor === "agent") {
          pushActivity(
            actor,
            actorName,
            "ui",
            `切换界面：view=${st.view}${st.selectedId ? ` · 选中 ${st.selectedId}` : ""} · 板数 ${st.boardQty}`,
          );
        }
        ctx.broadcast();
      }
      sendJson(res, 200, { ok: true, state: st });
      return;
    }

    if (method === "POST" && path === "/api/import/result") {
      if (looksLikeCliResult(b)) {
        const adapted = adaptCliResult(b);
        if (adapted.items.length === 0 && !Array.isArray(b.library)) {
          throw new Error("result.json 中没有物料项");
        }
        const existing = st.project;
        const sameProject = existing.source === "imported" && existing.name === adapted.projectName.trim();
        const versionName = asString(b.version).trim() || (sameProject ? existing.version : "RevA");
        const rootRaw = asString(b.root).trim() || asString(b.dir).trim();
        const root = rootRaw ? cleanLocalPath(rootRaw) : sameProject ? existing.root ?? "" : "";
        const boardQty = parseBoardQtyInput(b.boardQty);
        const loaded = {
          name: adapted.projectName,
          notes: adapted.notes,
          items: adapted.items,
          sources: {} as ProjectImportSources,
          warnings: adapted.warnings,
        };
        const applied = applyLoadedProject(loaded, {
          version: versionName,
          root,
          statusLabel: "CLI 结果已导入",
          sourceNote: "CLI find result.json",
          boardQty,
        });
        let libAdded = 0;
        let libUpdated = 0;
        if (Array.isArray(b.library)) {
          for (const raw of b.library) {
            const result = handleLibraryUpsert(raw);
            if (result.created) libAdded += 1;
            else libUpdated += 1;
          }
        }
        const summary = `导入 CLI 找料结果：${st.project.name} · ${st.project.version} · ${st.items.length} 项${
          applied.needsReview ? `，其中 ${applied.needsReview} 项待复审` : ""
        }${adapted.warnings.length ? `（${adapted.warnings.length} 条提示）` : ""}`;
        pushActivity(actor, actorName, "project-import", summary);
        ctx.broadcast();
        sendJson(res, 200, {
          ok: true,
          summary,
          mode: "cli-result",
          project: st.project,
          warnings: adapted.warnings,
          stats: {
            added: adapted.items.length,
            updated: applied.sameVersion ? adapted.items.length : 0,
            needsReview: applied.needsReview,
            ignoredDecisions: 0,
            libAdded,
            libUpdated,
          },
          state: st,
        });
        return;
      }
      const incomingItems = Array.isArray(b.items) ? b.items : [];
      const incomingLibrary = Array.isArray(b.library) ? b.library : [];
      if (incomingItems.length === 0 && incomingLibrary.length === 0) {
        throw new Error("items 或 library 不能为空");
      }
      let added = 0;
      let updated = 0;
      let needsReview = 0;
      let ignoredDecisions = 0;
      for (const raw of incomingItems) {
        const result = handleItemUpsert(ctx, raw);
        if (result.created) added += 1;
        else updated += 1;
        if (result.needsReview) needsReview += 1;
        if (result.ignoredDecision) ignoredDecisions += 1;
      }
      let libAdded = 0;
      let libUpdated = 0;
      for (const raw of incomingLibrary) {
        const result = handleLibraryUpsert(raw);
        if (result.created) libAdded += 1;
        else libUpdated += 1;
      }
      const summary = `导入评审结果：新增 ${added} 项、更新 ${updated} 项${
        needsReview ? `，其中 ${needsReview} 项已保留原人工决策并标记「待复审」` : ""
      }${ignoredDecisions ? `，忽略 ${ignoredDecisions} 项 Agent 决策（决策归评审人）` : ""}${
        libAdded + libUpdated ? `；常用料 +${libAdded}/更新 ${libUpdated}` : ""
      }`;
      pushActivity(actor, actorName, "import-result", summary);
      ctx.broadcast();
      sendJson(res, 200, {
        ok: true,
        summary,
        stats: { added, updated, needsReview, ignoredDecisions, libAdded, libUpdated },
        state: st,
      });
      return;
    }

    if (method === "POST" && path === "/api/strategy/run") {
      requireHuman(ctx, "运行策略由评审人在界面操作；外部 Agent 请直接导入计算结果。");
      const requested = isRecord(b) ? asString(b.strategy).trim() : "";
      if (requested && requested !== "default" && requested !== DEFAULT_STRATEGY_LABEL) {
        throw new Error(`暂只支持默认策略：${DEFAULT_STRATEGY_LABEL}`);
      }
      const lockedIds = new Set(
        st.items.filter((item) => isHumanDecided(item)).map((item) => item.id),
      );
      const result = runDefaultStrategy(st.items, st.boardQty, {
        lockedIds,
        ignorePassive: st.rules.onlyKey || st.rules.ignorePassives,
      });
      st.items = result.items;
      pushActivity(actor, actorName, "strategy-run", result.summary);
      ctx.broadcast();
      sendJson(res, 200, {
        ok: true,
        summary: result.summary,
        stats: result.stats,
        state: st,
      });
      return;
    }

    if (method === "POST" && path === "/api/items") {
      const raw = isRecord(b.item) ? b.item : b;
      const result = handleItemUpsert(ctx, raw);
      const itemId = asString((isRecord(raw) ? raw : {}).id);
      const merged = st.items.find((i) => i.id === itemId);
      if (!merged) throw new Error("写入物料组失败");
      const summary = result.created
        ? `Agent 新增物料组 ${merged.refs}（${merged.fnLabel}）`
        : `Agent 更新物料组 ${merged.refs}${result.needsReview ? "（已保留原人工决策，标待复审）" : ""}`;
      pushActivity(actor, actorName, "upsert-item", summary);
      ctx.broadcast();
      sendJson(res, 200, { ok: true, summary, result, state: st });
      return;
    }

    if (
      method === "POST" &&
      segments.length === 5 &&
      segments[1] === "items" &&
      segments[3] === "cache" &&
      segments[4] === "delete"
    ) {
      requireHuman(ctx, "删除物料缓存由评审人在界面操作。");
      const itemId = decodeURIComponent(segments[2]);
      const item = st.items.find((i) => i.id === itemId);
      if (!item) itemNotFound(itemId);
      const parts: Array<{ lcsc?: string; mpn?: string }> = [];
      if (item.origLcsc || item.origMpn) parts.push({ lcsc: item.origLcsc, mpn: item.origMpn });
      for (const part of item.origParts) {
        if (part.lcsc || part.mpn) parts.push({ lcsc: part.lcsc, mpn: part.mpn });
      }
      for (const cand of item.candidates) {
        for (const part of cand.parts) {
          if (part.lcsc || part.mpn) parts.push({ lcsc: part.lcsc, mpn: part.mpn });
        }
      }
      const removed = deleteCachedParts(parts);
      if (!removed.dir) throw new Error("未找到 .lcsc-cache 缓存目录，无法删除缓存");
      const deleted = removed.deletedFiles.length;
      const label = item.origMpn || item.origLcsc || item.fnLabel || item.refs;
      const summary =
        deleted > 0
          ? `已删除 ${item.refs}（${label}）的 ${deleted} 个缓存文件；下次查价/自动找料将实时查询`
          : `${item.refs}（${label}）没有可删除的本地缓存`;
      if (deleted > 0) {
        pushActivity(actor, actorName, "delete-cache", summary);
        ctx.broadcast();
      }
      sendJson(res, 200, {
        ok: true,
        summary,
        deleted,
        deletedFiles: removed.deletedFiles,
        state: st,
      });
      return;
    }

    if (method === "POST" && segments.length === 4 && segments[1] === "items" && segments[3] === "candidates") {
      const itemId = decodeURIComponent(segments[2]);
      const item = st.items.find((i) => i.id === itemId);
      if (!item) itemNotFound(itemId);
      const rawCand = isRecord(b.candidate) ? b.candidate : b;
      if (!isRecord(rawCand)) throw new Error("candidate 必填");
      const cand = normalizeCandidate(rawCand, item.id, item.candidates.length);
      if (!cand.mpn && !cand.lcsc) throw new Error("candidate 至少需要 mpn 或 lcsc");
      const idx = item.candidates.findIndex((c) => c.id === cand.id);
      if (idx >= 0) item.candidates[idx] = { ...item.candidates[idx], ...cand };
      else item.candidates.push(cand);
      if (!item.selectedCandidateId || b.select === true) item.selectedCandidateId = cand.id;
      let flagged = false;
      if (actor === "agent" && isHumanDecided(item)) {
        item.needsReview = true;
        item.lastAgentUpdate = nowIso();
        flagged = true;
      } else if (actor === "agent") {
        item.lastAgentUpdate = nowIso();
      }
      if (isRecord(b.itemPatch)) {
        const patch = b.itemPatch;
        if (typeof patch.refs === "string") item.refs = patch.refs;
        if (patch.qty !== undefined) item.qty = asPositiveInt(patch.qty, item.qty);
        if (typeof patch.fnLabel === "string") item.fnLabel = patch.fnLabel;
        if (typeof patch.category === "string") item.category = patch.category;
        if (typeof patch.note === "string") item.note = patch.note;
      }
      const summary = `${actor === "human" ? "人工" : "Agent"}${idx >= 0 ? "更新" : "新增"}候选：${item.refs} ← ${cand.brand} ${cand.mpn}${
        flagged ? "（已保留原人工决策，标待复审）" : ""
      }`;
      pushActivity(actor, actorName, "candidate", summary);
      ctx.broadcast();
      sendJson(res, 200, { ok: true, summary, candidate: cand, item, state: st });
      return;
    }

    if (method === "POST" && segments.length === 4 && segments[1] === "items" && segments[3] === "select-candidate") {
      const itemId = decodeURIComponent(segments[2]);
      const item = st.items.find((i) => i.id === itemId);
      if (!item) itemNotFound(itemId);
      const candidateId = asString(b.candidateId);
      const cand = item.candidates.find((c) => c.id === candidateId);
      if (!cand) throw new Error(`找不到候选 ${candidateId}`);
      item.selectedCandidateId = candidateId;
      let flagged = false;
      if (actor === "agent" && isHumanDecided(item)) {
        item.needsReview = true;
        item.lastAgentUpdate = nowIso();
        flagged = true;
      }
      const summary = `${actor === "human" ? "人工" : "Agent"}切换主候选：${item.refs} → ${cand.brand} ${cand.mpn}${
        flagged ? "（原人工决策保留，标待复审）" : ""
      }`;
      pushActivity(actor, actorName, "select-candidate", summary);
      ctx.broadcast();
      sendJson(res, 200, { ok: true, summary, state: st });
      return;
    }

    if (method === "POST" && path === "/api/items/decision-bulk") {
      if (actor !== "human") {
        sendJson(res, 403, {
          error: "人工决策由评审人所有：Agent 不能批量设置采用/保留/待验证。",
        });
        return;
      }
      const decision = asString(b.decision).trim() || "adopted_verified";
      if (decision !== "adopted_verified") {
        throw new Error("一键通过仅支持 decision=adopted_verified（采用·已验证）");
      }
      if (!Array.isArray(b.itemIds)) throw new Error("itemIds 必须是物料 id 数组");
      const ids = new Set(b.itemIds.map((id) => asString(id).trim()).filter(Boolean));
      if (ids.size === 0) throw new Error("没有可一键通过的物料");
      let applied = 0;
      let skipped = 0;
      for (const item of st.items) {
        if (!ids.has(item.id)) continue;
        const cand = activeCandidateOf(item);
        const explicitKeep =
          item.decision === "keep" || item.decision === "hold" || item.decision === "ignored";
        if (!cand || explicitKeep || (item.decision === "adopted_verified" && !item.needsReview)) {
          skipped += 1;
          continue;
        }
        item.decision = "adopted_verified";
        item.needsReview = false;
        applied += 1;
      }
      if (applied === 0) throw new Error("所选物料没有可一键采用的当前候选");
      const summary = `一键通过：${applied} 组物料标为「采用·已验证」${
        skipped > 0 ? `，跳过 ${skipped} 组（无候选或已采用）` : ""
      }`;
      pushActivity("human", actorName, "decision-bulk", summary);
      ctx.broadcast();
      sendJson(res, 200, { ok: true, summary, applied, skipped, state: st });
      return;
    }

    if (method === "POST" && segments.length === 4 && segments[1] === "items" && segments[3] === "decision") {
      if (actor !== "human") {
        sendJson(res, 403, {
          error: "人工决策由评审人所有：Agent 只能提交候选与建议，不能设置采用/保留/待验证。",
        });
        return;
      }
      const itemId = decodeURIComponent(segments[2]);
      const item = st.items.find((i) => i.id === itemId);
      if (!item) itemNotFound(itemId);
      const decision = asString(b.decision) as Decision;
      if (!ALL_DECISIONS.includes(decision)) throw new Error(`未知 decision=${decision}`);
      item.decision = decision;
      item.needsReview = false;
      if (typeof b.note === "string") item.note = b.note;
      const label = labels[decision] ?? decision;
      pushActivity("human", actorName, "decision", `人工决策：${item.refs} → ${label}`);
      ctx.broadcast();
      sendJson(res, 200, { ok: true, state: st });
      return;
    }

    if (method === "POST" && path === "/api/verify") {
      if (actor !== "human") {
        sendJson(res, 403, { error: "验证清单由评审人核对，Agent 不得代勾。" });
        return;
      }
      const key = asString(b.key);
      if (!key) throw new Error("key 必填");
      if (b.checked === true) st.verifyChecks[key] = true;
      else delete st.verifyChecks[key];
      ctx.broadcast();
      sendJson(res, 200, { ok: true, state: st });
      return;
    }

    if (method === "POST" && path === "/api/brand-dict") {
      requireHuman(ctx, "品牌来源字典由评审人在界面管理。");
      const raw = isRecord(b.brandDict) ? b.brandDict : b;
      if (!Array.isArray(raw.domestic) || !Array.isArray(raw.overseas)) {
        throw new Error("brandDict 需要包含 domestic 和 overseas 数组");
      }
      const dict = normalizeBrandDictionary(raw, st.brandDict);
      st.brandDict = dict;
      activeBrandDictionary = dict;
      pushActivity(
        actor,
        actorName,
        "brand-dict",
        `更新品牌来源字典：国产 ${dict.domestic.length} 项 / 海外 ${dict.overseas.length} 项`,
      );
      ctx.broadcast();
      sendJson(res, 200, { ok: true, brandDict: dict, state: st });
      return;
    }

    if (method === "GET" && path === "/api/library/lookup") {
      const url = new URL(ctx.req.url ?? "/api/library/lookup", "http://127.0.0.1");
      const lcsc = normalizeLookupCode(url.searchParams.get("lcsc") ?? "");
      const mpn = (url.searchParams.get("mpn") ?? "").trim();
      if (!lcsc && !mpn) throw new Error("请输入立创编号（C 开头，如 C82942）或型号 MPN");
      const part = await lookupPart({
        lcsc: lcsc || undefined,
        mpn: mpn || undefined,
        query: mpn || lcsc || undefined,
        allowCli: true,
        silent: st.silentLookup !== false,
      });
      if (!part) {
        throw new Error(`未在本地缓存或立创商城查到「${lcsc || mpn}」，请核对编号或型号后重试`);
      }
      sendJson(res, 200, {
        ok: true,
        draft: commonPartDraftFromLookup(part, { lcsc, mpn }),
        source: part.source,
      });
      return;
    }

    if (method === "POST" && path === "/api/library") {
      const raw = isRecord(b.part) ? b.part : b;
      const result = handleLibraryUpsert(raw);
      pushActivity(
        actor,
        actorName,
        "library",
        `${actor === "human" ? "人工" : "Agent"}${result.created ? "加入" : "更新"}常用料：${result.part.brand} ${result.part.mpn}（${result.part.lcsc}）`,
      );
      ctx.broadcast();
      sendJson(res, 200, { ok: true, part: result.part, state: st });
      return;
    }

    if (method === "DELETE" && segments.length === 3 && segments[1] === "library") {
      const id = decodeURIComponent(segments[2]);
      const idx = st.library.findIndex((cp) => cp.id === id);
      if (idx < 0) {
        sendJson(res, 404, { error: `找不到常用料 ${id}` });
        return;
      }
      const [removed] = st.library.splice(idx, 1);
      pushActivity(
        actor,
        actorName,
        "library",
        `${actor === "human" ? "人工" : "Agent"}移除常用料：${removed.brand} ${removed.mpn}（${removed.lcsc}）`,
      );
      ctx.broadcast();
      sendJson(res, 200, { ok: true, state: st });
      return;
    }

    sendJson(res, 404, { error: `未知接口：${method} ${path}` });
  };

  const injectUiToken = (html: string) =>
    html.replace("</head>", `  <meta name="ui-token" content="${uiToken}" />\n</head>`);

  const handleApi = async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const method = req.method ?? "GET";
    const url = req.url ?? "/";
    if (!url.startsWith("/api/")) return false;
    const parsed = new URL(url, "http://127.0.0.1");
    const pathname = parsed.pathname;

    if (method === "GET" && pathname === "/api/events") {
      const isUi = parsed.searchParams.get("ui") === "1";
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("Connection", "keep-alive");
      res.setHeader("X-Accel-Buffering", "no");
      res.flushHeaders?.();
      res.write("retry: 1500\n\n");
      res.write(`data: ${JSON.stringify(state)}\n\n`);
      sseClients.add(res);
      if (isUi) {
        uiClients.add(res);
        if (noUiTimer) {
          clearTimeout(noUiTimer);
          noUiTimer = null;
        }
        clearExitTimer();
        if (!uiConnectedNotified) {
          uiConnectedNotified = true;
          options.onUiConnected?.();
        }
      }
      const heartbeat = setInterval(() => {
        try {
          res.write(`: ping ${Date.now()}\n\n`);
        } catch {
          // closed clients are cleaned on request close
        }
      }, 15000);
      heartbeats.set(res, heartbeat);
      req.on("close", () => {
        clearInterval(heartbeat);
        heartbeats.delete(res);
        sseClients.delete(res);
        if (isUi) {
          uiClients.delete(res);
          scheduleExitIfNoUi();
        }
      });
      return true;
    }

    try {
      const { actor, actorName } = resolveActor(req);
      let body: unknown = {};
      if (method === "POST" || method === "PUT" || method === "PATCH") {
        body = await readJson(req);
      }
      const ctx: HandlerContext = {
        req,
        res,
        path: pathname,
        method,
        actor,
        actorName,
        state: state!,
        labels,
        broadcast,
        pushActivity,
      };
      await route(ctx, body);
    } catch (err) {
      const status =
        err instanceof Error && "status" in err && typeof err.status === "number" ? err.status : 400;
      sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  };

  return {
    injectUiToken,
    handleApi,
    close() {
      if (persistTimer) {
        clearTimeout(persistTimer);
        persistTimer = null;
        persistSessionNow();
      }
      agentRuntime.close();
      clearExitTimer();
      if (noUiTimer) {
        clearTimeout(noUiTimer);
        noUiTimer = null;
      }
      for (const [client, heartbeat] of heartbeats) {
        clearInterval(heartbeat);
        try {
          client.end();
        } catch {
          // already closed
        }
      }
      heartbeats.clear();
      sseClients.clear();
      uiClients.clear();
    },
  };
}

export function createAgentControlPlugin(): Plugin {
  const engine = createControlEngine();
  return {
    name: "lcsc-agent-control",
    apply: "serve",
    transformIndexHtml(html: string) {
      return engine.injectUiToken(html);
    },
    configureServer(server: ViteDevServer) {
      server.httpServer?.once("close", () => engine.close());
      server.middlewares.use((req, res, next) => {
        void engine.handleApi(req, res).then(
          (handled) => {
            if (!handled) next();
          },
          (err) => {
            if (!res.headersSent) {
              sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
            }
          },
        );
      });
    },
  };
}
