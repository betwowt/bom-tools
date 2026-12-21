/**
 * Local LCSC lookup for the review desk.
 *
 * Order of resolution:
 *   1. local `.lcsc-cache` snapshot (search/detail pages captured by the CLI sourcing agent)
 *   2. optional CLI fallback (`node src/cli.js search/detail --json`) when a repo checkout + Node is available
 *
 * Keeping cache first makes board pricing instant/offline for boards that were already sourced,
 * while arbitrary user inputs can still trigger a live lookup through the same browser engine.
 */
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import type { PriceSource, PriceTier } from "../src/types";
import { isRecord } from "./record";
import { appDataDir, embeddedCliMode, resolveNodeBin } from "./runtime-env";
import {
  categoryMatchesKind,
  modelTokensFromQuery,
  nominalFromSpecs,
  parseByKind,
  packageMatchesHint,
  specMatchesExpectedValue,
  type ComponentKind,
} from "./component-kind";

export interface LookupPart {
  code: string;
  model: string;
  brand: string;
  packageName: string;
  category: string;
  description: string;
  specs: Record<string, string>;
  prices: PriceTier[];
  stock: number | null;
  stockText: string;
  moq: number | null;
  datasheet: string;
  url: string;
  source: "cache" | "cli" | "manual";
  estimateReason?: string;
  estimateKind?: "conflict" | "missing";
  retryQuery?: string;
}

interface RawRecord {
  [key: string]: unknown;
}

function str(value: unknown, fallback = ""): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return fallback;
}

function num(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const n = Number(value.replace(/,/g, ""));
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function normalizeCode(value: unknown): string {
  const code = str(value).trim().toUpperCase();
  return /^C[1-9]\d{0,9}$/.test(code) ? code : "";
}

export function normalizeModel(value: unknown): string {
  return str(value).trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
}

// Fuzzy search can discard punctuation. A part identifier cannot: e.g.
// 3.3 and 33, or suffixes "+" and "#", can designate different parts.
function modelKey(value: string): string {
  return value.trim().toUpperCase().replace(/\s+/g, "");
}

export function resolveRepoRoot(): string | undefined {
  const explicit = process.env.LCSC_REPO_DIR || process.env.LCSC_REPO_ROOT;
  const candidates: string[] = [];
  if (explicit) candidates.push(explicit);
  let cur = path.resolve(process.cwd());
  for (let i = 0; i < 8; i += 1) {
    candidates.push(cur);
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  // Packaged exe: <repo>/apps/desktop/release/<exe> or <repo>/apps/desktop
  try {
    let exeDir = path.dirname(process.execPath);
    for (let i = 0; i < 8; i += 1) {
      candidates.push(exeDir);
      const parent = path.dirname(exeDir);
      if (parent === exeDir) break;
      exeDir = parent;
    }
  } catch {
    // ignore
  }
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const dir = path.resolve(candidate);
    if (seen.has(dir)) continue;
    seen.add(dir);
    if (fs.existsSync(path.join(dir, "src", "cli.js")) && fs.existsSync(path.join(dir, "package.json"))) return dir;
  }
  return undefined;
}

/** Directory holding `.lcsc-cache` / `.lcsc-profile`: repo checkout when present, otherwise app data. */
export function cliWorkspaceDir(): string {
  return resolveRepoRoot() ?? appDataDir();
}

export interface CliInvocation {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  embedded: boolean;
}

/**
 * Resolve how to run the LCSC CLI. In the packaged app `process.execPath` is the SEA
 * backend exe which also embeds the CLI (`--lcsc-cli <args>`); development keeps using
 * repo `src/cli.js` through Node.
 */
export function resolveCliInvocation(
  args: string[],
  extraEnv: NodeJS.ProcessEnv = {},
): CliInvocation | null {
  const env = { ...process.env, ...extraEnv };
  if (embeddedCliMode()) {
    return {
      command: process.execPath,
      args: ["--lcsc-cli", ...args],
      cwd: cliWorkspaceDir(),
      env: { ...env, LCSC_EMBEDDED_CLI: "1" },
      embedded: true,
    };
  }
  const repoRoot = resolveRepoRoot();
  if (!repoRoot || !fs.existsSync(path.join(repoRoot, "src", "cli.js"))) return null;
  return {
    command: resolveNodeBin(),
    args: [path.join("src", "cli.js"), ...args],
    cwd: repoRoot,
    env,
    embedded: false,
  };
}

function normalizeLookupRecord(raw: RawRecord, source: "cache" | "cli"): LookupPart | null {
  const code = normalizeCode(raw.code ?? raw.productCode ?? raw.lcsc);
  const model = str(raw.model ?? raw.mpn).trim();
  if (!code && !model) return null;
  const specs: Record<string, string> = {};
  if (isRecord(raw.specs)) {
    for (const [k, v] of Object.entries(raw.specs)) {
      const value = str(v).trim();
      if (value && value !== "-") specs[k] = value;
    }
  }
  // Some English search cards have only "RES 10.2kΩ ±1% 100mW 0603".
  // Only accept an explicit unit in a category-specific description, never an
  // arbitrary number in the part number, stock, package or price.
  const description = str(raw.description);
  const category = str(raw.category);
  if (categoryMatchesKind(category, "resistor") && !specs["阻值"] && !specs["电阻值"]) {
    const resistance = description.match(/(?:^|\s)(\d+(?:\.\d+)?\s*[mMkKgG]?(?:Ω|ohms?))(?=\s|$|±)/i);
    if (resistance) specs["阻值"] = resistance[1];
  }
  const rawPrices = Array.isArray(raw.prices) ? raw.prices.filter(isRecord) : [];
  const prices: PriceTier[] = rawPrices
    .map((tier) => ({ min: Math.max(1, Math.round(num(tier.minQty ?? tier.min) ?? 1)), price: num(tier.price) ?? NaN }))
    .filter((tier) => Number.isFinite(tier.price));
  const stock = num(raw.stock);
  const stockText = str(raw.stockText) || (stock != null ? stock.toLocaleString("en-US") : "");
  return {
    code,
    model,
    brand: str(raw.brand),
    packageName: str(raw.packageName ?? raw.package),
    category,
    description,
    specs,
    prices,
    stock,
    stockText,
    moq: num(raw.moq),
    datasheet: str(raw.datasheet),
    url: str(raw.url),
    source,
  };
}

function extractJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const tryParse = (value: string): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(value) as unknown;
      return isRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  };
  const direct = tryParse(trimmed);
  if (direct) return direct;
  // CLI `--json` prints progress lines (engine/URL) to stdout before the pretty-printed object.
  // Try every top-level `{` from start to end; this avoids the old 50-brace scan that gave up inside nested JSON.
  const lines = trimmed.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].trimStart().startsWith("{")) continue;
    const parsed = tryParse(lines.slice(i).join("\n"));
    if (parsed) return parsed;
  }
  let idx = trimmed.length;
  while ((idx = trimmed.lastIndexOf("{", idx - 1)) >= 0) {
    const parsed = tryParse(trimmed.slice(idx));
    if (parsed) return parsed;
    if (idx === 0) break;
  }
  return null;
}

function spawnCli(args: string[], timeoutMs = 90000): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  const invocation = resolveCliInvocation(args);
  if (!invocation) {
    return Promise.resolve({
      ok: false,
      stdout: "",
      stderr: embeddedCliMode() ? "内置查价 CLI 不可用" : "未找到 LCSC 仓库目录（src/cli.js）",
    });
  }
  const { promise, resolve } = Promise.withResolvers<{ ok: boolean; stdout: string; stderr: string }>();
  let child;
  try {
    child = spawn(invocation.command, invocation.args, {
      cwd: invocation.cwd,
      env: invocation.env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    resolve({ ok: false, stdout: "", stderr: error instanceof Error ? error.message : String(error) });
    return promise;
  }
  let stdout = "";
  let stderr = "";
  let settled = false;
  const finish = (res: { ok: boolean; stdout: string; stderr: string }): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    resolve(res);
  };
  const timer = setTimeout(() => {
    try {
      child.kill();
    } catch {
      // ignore
    }
    finish({ ok: false, stdout, stderr: `${stderr}\n超时（${Math.round(timeoutMs / 1000)}s）`.trim() });
  }, timeoutMs);
  child.stdout?.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  child.on("error", (error) => finish({ ok: false, stdout, stderr: error.message }));
  child.on("close", (code) => finish({ ok: code === 0, stdout, stderr }));
  return promise;
}

class LcscCacheIndex {
  private loadedAt = 0;
  private cacheDir = "";
  private byCode = new Map<string, LookupPart>();
  private byModel = new Map<string, LookupPart>();
  private byValue = new Map<string, LookupPart[]>();
  private byQuery = new Map<string, LookupPart[]>();
  private rows: LookupPart[] = [];
  /** Lowercased haystack per rows[] entry (precomputed once; searchRows is hot). */
  private hays: string[] = [];
  private searchMemo = new Map<string, LookupPart[]>();

  private load(): void {
    const workspace = cliWorkspaceDir();
    const cacheDir = path.join(workspace, ".lcsc-cache");
    if (!fs.existsSync(cacheDir)) return;
    let dirMtime = 0;
    try {
      dirMtime = fs.statSync(cacheDir).mtimeMs;
    } catch {
      dirMtime = 0;
    }
    if (this.loadedAt && this.cacheDir === cacheDir && dirMtime <= this.loadedAt) return;
    this.byCode.clear();
    this.byModel.clear();
    this.byQuery.clear();
    this.byValue.clear();
    this.rows = [];
    this.hays = [];
    this.searchMemo.clear();
    this.cacheDir = cacheDir;
    let files: string[] = [];
    try {
      files = fs.readdirSync(cacheDir).filter((name) => name.endsWith(".json"));
    } catch {
      return;
    }
    // Details are richer than search cards, so process search first and let details overwrite.
    const ordered = files.sort((a, b) => {
      const aDetail = a.startsWith("detail-") ? 1 : 0;
      const bDetail = b.startsWith("detail-") ? 1 : 0;
      return aDetail - bDetail;
    });
    for (const file of ordered) {
      let entry: unknown;
      try {
        entry = JSON.parse(fs.readFileSync(path.join(cacheDir, file), "utf8"));
      } catch {
        continue;
      }
      if (!isRecord(entry) || !isRecord(entry.data)) continue;
      const data = entry.data;
      if (file.startsWith("detail-")) {
        const part = normalizeLookupRecord(data, "cache");
        if (!part) continue;
        this.addPart(part, true);
      } else if (file.startsWith("search-")) {
        const url = str(entry.url ?? data.url);
        let query = "";
        try {
          query = new URL(url).searchParams.get("k") || "";
        } catch {
          query = "";
        }
        const rows = Array.isArray(data.rows) ? data.rows.filter(isRecord) : [];
        const parts: LookupPart[] = [];
        for (const row of rows) {
          const part = normalizeLookupRecord(row, "cache");
          if (!part) continue;
          parts.push(part);
          this.addPart(part, false);
        }
        if (query && parts.length > 0) this.byQuery.set(query.trim().toLowerCase(), parts);
      }
    }
    this.loadedAt = Date.now();
  }

  private addPart(part: LookupPart, prefer: boolean): void {
    const code = normalizeCode(part.code);
    const model = modelKey(part.model);
    if (code) {
      const prev = this.byCode.get(code);
      if (!prev || prefer || prev.source !== "cache" || part.prices.length > prev.prices.length) {
        this.byCode.set(code, part);
      }
    }
    if (model) {
      const prev = this.byModel.get(model);
      if (!prev || prefer || part.prices.length > prev.prices.length) {
        this.byModel.set(model, part);
      }
    }
    for (const kind of ["resistor", "capacitor", "inductor", "crystal"] as const) {
      if (!categoryMatchesKind(part.category, kind)) continue;
      const value = nominalFromSpecs(kind, part.specs);
      if (value == null) continue;
      const key = kind + ":" + value.toPrecision(10);
      const group = this.byValue.get(key) ?? [];
      group.push(part);
      this.byValue.set(key, group);
    }
    this.rows.push(part);
    this.hays.push(
      `${part.model} ${part.brand} ${part.packageName} ${part.category} ${part.description} ${Object.values(part.specs).join(" ")}`.toLowerCase(),
    );
  }

  findValue(kind: ComponentKind, value: number): LookupPart[] {
    this.load();
    return this.byValue.get(kind + ":" + value.toPrecision(10)) ?? [];
  }

  findCode(codeRaw: string): LookupPart | null {
    this.load();
    const code = normalizeCode(codeRaw);
    return code ? this.byCode.get(code) ?? null : null;
  }

  findModel(modelRaw: string): LookupPart | null {
    this.load();
    const key = modelKey(modelRaw);
    return key ? this.byModel.get(key) ?? null : null;
  }

  findQuery(queryRaw: string): LookupPart[] | null {
    this.load();
    const key = queryRaw.trim().toLowerCase();
    if (!key) return null;
    return this.byQuery.get(key) ?? null;
  }

  searchRows(queryRaw: string): LookupPart[] {
    this.load();
    const q = queryRaw.trim().toLowerCase();
    if (!q) return [];
    const memo = this.searchMemo.get(q);
    if (memo) return memo;
    const tokens = q.split(/[\s,，]+/).filter((t) => t.length >= 2).map((t) => ({ raw: t, norm: normalizeModel(t) }));
    const scored = new Map<string, { part: LookupPart; score: number }>();
    for (let i = 0; i < this.rows.length; i += 1) {
      const hay = this.hays[i] ?? "";
      const part = this.rows[i];
      let score = 0;
      for (const token of tokens) {
        if (hay.includes(token.raw)) score += 1;
        if (token.norm && normalizeModel(part.model).includes(token.norm)) score += 2;
      }
      if (score <= 0) continue;
      const key = normalizeCode(part.code) || normalizeModel(part.model);
      const prev = scored.get(key);
      if (!prev || score > prev.score) scored.set(key, { part, score });
    }
    const ranked = [...scored.values()].sort((a, b) => b.score - a.score).map((entry) => entry.part);
    this.searchMemo.set(q, ranked);
    return ranked;
  }
}

let index: LcscCacheIndex | null = null;
function getIndex(): LcscCacheIndex {
  if (!index) index = new LcscCacheIndex();
  return index;
}

export class CatalogAccessError extends Error {}
function checkAccess(res: {ok: boolean; stderr: string; stdout: string}, captcha = false) {
  if (captcha || (!res.ok && /安全验证|验证码|滑块/.test(res.stderr + res.stdout))) {
    throw new CatalogAccessError("商城要求安全验证。请在可见浏览器中完成验证后继续。");
  }
  if (!res.ok && /要求登录|需要登录|未登录|login_required|passport\.(?:jlc|szlcsc)/i.test(res.stderr + res.stdout)) {
    throw new CatalogAccessError("立创登录已失效，请重新登录后继续查价。");
  }
}

async function cliDetail(code: string, silent: boolean): Promise<LookupPart | null> {
  const res = await spawnCli(["detail", code, "--json", "--engine", "edge", ...(silent ? ["--silent"] : [])]);
  checkAccess(res);
  if (!res.ok) return null;
  const data = extractJsonObject(res.stdout);
  if (!data) return null;
  const part = normalizeLookupRecord(data, "cli");
  if (!part) return null;
  if (!part.code) part.code = normalizeCode(code);
  return part;
}

async function cliSearch(query: string, limit = 8, silent = true, page = 1): Promise<LookupPart[]> {
  const args = ["search", query, "--limit", String(limit), "--json", "--engine", "edge", "--page", String(page)];
  if (silent) args.push("--silent");
  const res = await spawnCli(args);
  checkAccess(res);
  if (!res.ok) return [];
  const data = extractJsonObject(res.stdout);
  if (data?.captcha) checkAccess(res, true);
  if (!data || !Array.isArray(data.rows)) return [];
  const parts: LookupPart[] = [];
  for (const row of data.rows) {
    if (!isRecord(row)) continue;
    const part = normalizeLookupRecord(row, "cli");
    if (part) parts.push(part);
  }
  return parts;
}

export interface LookupQuery {
  lcsc?: string;
  mpn?: string;
  query?: string;
  allowCli?: boolean;
  /** 静默模式（无头浏览器，不弹窗口）；默认 true。 */
  silent?: boolean;
  /** BOM-derived context used to reject unrelated cache/search hits. */
  expectKind?: ComponentKind;
  packageHint?: string;
  valueHint?: string;
  /** Original footprint, including non-chip mounting style and dimensions. */
  footprint?: string;
  /** Only BOM imports permit a separately labelled estimate on contradictory MPN data. */
  estimateQuery?: string;
}

const GENERIC_QUERY_TOKENS: Record<string, true> = {
  贴片电阻: true,
  电阻: true,
  贴片电容: true,
  电容: true,
  "贴片电容(mlcc)": true,
  固态电容: true,
  可调电容: true,
  "电流采样电阻/分流器": true,
  电感: true,
  贴片电感: true,
  功率电感: true,
  无源晶振: true,
  晶振: true,
  发光二极管: true,
  "发光二极管/led": true,
  二极管: true,
  连接器: true,
  开关: true,
  保险丝: true,
  按键: true,
  磁珠: true,
  贴片: true,
};
const CHIP_PACKAGE_TOKEN_RE = /^(0201|0402|0603|0805|1206|1210|1812|2010|2512)$/;

function querySpecificTokens(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[\s,，;；]+/)
    .map((token) => token.trim())
    .filter((token) => token.length >= 2)
    .filter((token) => !GENERIC_QUERY_TOKENS[token] && !CHIP_PACKAGE_TOKEN_RE.test(token));
}

function normalizeMatchText(raw: string): string {
  return String(raw ?? "")
    .toLowerCase()
    .replace(/[µμ]/g, "u")
    .replace(/[Ωω]/g, "ω")
    .replace(/\s+/g, "");
}

function partHaystack(part: LookupPart): { lower: string; norm: string; modelNorm: string } {
  const lower = `${part.model} ${part.brand} ${part.packageName} ${part.category} ${part.description} ${Object.values(part.specs ?? {}).join(" ")}`.toLowerCase();
  return {
    lower,
    norm: normalizeMatchText(lower),
    modelNorm: normalizeModel(part.model),
  };
}

function pieceMatches(piece: string, hay: { lower: string; norm: string; modelNorm: string }): boolean {
  const p = normalizeMatchText(piece);
  if (!p) return false;
  if (hay.lower.includes(piece.toLowerCase()) || hay.norm.includes(p)) return true;
  const norm = normalizeModel(piece);
  if (norm.length >= 2 && (hay.modelNorm.includes(norm) || hay.norm.includes(norm))) return true;
  return false;
}

function queryMatchInfo(part: LookupPart, query: string): { matchedTokens: number; totalTokens: number; matchedPieces: number } {
  const tokens = querySpecificTokens(query);
  if (tokens.length === 0) return { matchedTokens: 0, totalTokens: 0, matchedPieces: 0 };
  const hay = partHaystack(part);
  let matchedTokens = 0;
  let matchedPieces = 0;
  for (const token of tokens) {
    const whole = pieceMatches(token, hay);
    const pieces = token.split(/[-/]+/).map((p) => p.trim()).filter((p) => p.length >= 2);
    let anyPiece = false;
    if (pieces.length > 1) {
      for (const piece of pieces) {
        if (pieceMatches(piece, hay)) {
          matchedPieces += 1;
          anyPiece = true;
        }
      }
    }
    if (whole || anyPiece) matchedTokens += 1;
  }
  return { matchedTokens, totalTokens: tokens.length, matchedPieces };
}

function normalizePackageToken(raw: string): string {
  return String(raw ?? "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, "")
    .replace(/_/g, "-");
}

function scorePart(
  part: LookupPart,
  input: LookupQuery,
  query: string,
  kind: ComponentKind,
  passiveValueMode: boolean,
): number {
  let score = 0;
  if (query) {
    const info = queryMatchInfo(part, query);
    score += info.matchedTokens * 4 + info.matchedPieces * 2;
    if (info.totalTokens > 0 && info.matchedTokens === info.totalTokens) score += 4;
  }
  if (input.packageHint) {
    const hint = normalizePackageToken(input.packageHint);
    const pkg = normalizePackageToken(part.packageName);
    if (pkg === hint) score += 8;
    else if (pkg.startsWith(hint) || pkg.includes(hint)) score += 3;
  }
  if (kind !== "unknown" && categoryMatchesKind(part.category, kind)) score += 2;
  if (input.valueHint?.trim()) {
    const specText = normalizeMatchText(Object.values(part.specs ?? {}).join(" "));
    const expected = normalizeMatchText(input.valueHint);
    if (specText && expected && specText.includes(expected)) score += 5;
  }
  if (passiveValueMode) {
    // When several parts meet the electrical constraints, prefer a widely
    // available part with a complete data card over an arbitrary search hit.
    if (part.stock != null && part.stock > 0) score += Math.min(7, Math.log10(part.stock + 1));
    score += Math.min(2, Object.keys(part.specs).length / 2);
    if (part.category === "无源晶振") score += 2;
  }
  if (part.prices.length > 0) score += 1;
  return score;
}

/** Use the same verification rules with the desktop CLI or a serial evaluation session. */
export interface CatalogSearch {
  search: (query: string, limit: number, silent: boolean, page?: number) => Promise<LookupPart[]>;
  detail: (code: string, silent: boolean) => Promise<LookupPart | null>;
}
export function catalogRow(raw: RawRecord) { return normalizeLookupRecord(raw, "cli"); }

// A family or suffix match is evidence for a person reviewing ambiguity.
// Never let it satisfy an exact model lookup or contribute a price.
export function relatedModels(model?: string): LookupPart[] {
  const base = model?.trim().split(/_(?:T?SSOP|SOP|SOIC|QFN|BGA|SOT|DIP|LQFP)[-_]?\d/i)[0] || "";
  if (base.length < 5 || !/\d/.test(base) || !/[a-z]/i.test(base)) return [];
  const key = modelKey(base);
  return getIndex().searchRows(base).filter(row => {
    const name = modelKey(row.model);
    return name !== modelKey(model || "") && (name === key || (name.startsWith(key) && /^[-/(,]/.test(name.slice(key.length))));
  }).slice(0, 4);
}

function alternateValue(kind: ComponentKind, value: number, size?: string) {
  const units: [number, string][] = kind === "resistor" ? [[1e6, "MΩ"], [1e3, "kΩ"], [1, "Ω"], [0.001, "mΩ"]]
    : kind === "capacitor" ? [[1e-6, "uF"], [1e-9, "nF"], [1e-12, "pF"]]
    : kind === "inductor" ? [[1e-3, "mH"], [1e-6, "uH"], [1e-9, "nH"]]
    : [[1e6, "MHz"], [1e3, "kHz"], [1, "Hz"]];
  const [scale, unit] = units.find(([scale]) => value >= scale || (value === 0 && scale === 1)) ?? units[units.length - 1];
  return [Number((value / scale).toPrecision(10)) + unit, size].filter(Boolean).join(" ");
}

export async function lookupPart(input: LookupQuery, live: CatalogSearch = { search: cliSearch, detail: cliDetail }): Promise<LookupPart | null> {
  const codeRaw = str(input.lcsc).trim();
  const code = normalizeCode(codeRaw);
  const mpn = str(input.mpn).trim();
  const query = str(input.query).trim();
  const silent = input.silent !== false;
  const idx = getIndex();
  const kind = input.expectKind ?? "unknown";
  const nominal = parseByKind(kind, input.valueHint || "");
  const passiveValueMode = nominal != null;
  const queryTokens = query ? querySpecificTokens(query) : [];
  const modelTokens = query ? modelTokensFromQuery(query) : [];
  const modelNorms = modelTokens.map(normalizeModel).filter((token) => token.length >= 3);
  const accept = (part: LookupPart): boolean => {
    if (!categoryMatchesKind(part.category, kind)) return false;
    if (!packageMatchesHint(part.packageName, input.packageHint)) return false;
    if (!specMatchesExpectedValue(kind, input.valueHint, part.specs)) return false;
    if (passiveValueMode) {
      const fp = input.footprint || "";
      if (/(?:[-_]TH\b|[-_]TH_|插件|THT)/i.test(fp) && !/插件|直插|through hole|DIP|THT/i.test(part.packageName + part.category)) return false;
      if (kind === "crystal") {
        const active = /有源晶振|振荡器|oscillator/i.test(part.category);
        if ((/有源晶振/.test(query) && !active) || (/无源晶振/.test(query) && active)) return false;
      }
      const caseSize = fp.match(/CASE-[A-Z]_(\d{2})(\d{2})/i);
      if (caseSize) {
        if (!/钽|tantalum/i.test(part.category)) return false;
        const size = part.packageName.match(/([\d.]+)[x×]([\d.]+)/i);
        if (!size || Number(caseSize[1]) / 10 !== Number(size[1]) || Number(caseSize[2]) / 10 !== Number(size[2])) return false;
      }
      if (/ARRAY|排阻|排容/i.test(fp) && !/ARRAY|排阻|排容|网络电阻/i.test(part.category)) return false;
      if (/(?:SMD|CASE-[A-Z])/i.test(fp) && /插件|直插|through hole|DIP|THT/i.test(part.packageName + part.category)) return false;
      const diameter = fp.match(/(?:^|_)BD([\d.]+)/i);
      if (diameter) {
        const actual = part.packageName.match(/D([\d.]+)/i);
        if (!actual || Number(actual[1]) !== Number(diameter[1])) return false;
      }
      const dim = fp.match(/(?:^|_)L([\d.]+)-W([\d.]+)/i);
      if (dim && !input.packageHint && !diameter) {
        const size = part.packageName.match(/([\d.]+)[x×]([\d.]+)/i);
        if (!size || Number(dim[1]) !== Number(size[1]) || Number(dim[2]) !== Number(size[2])) return false;
      }
      return true;
    }
    // A model-like token in the query (e.g. "ME6217C33M5G") must match the part model;
    // never accept a same-package hit such as AO3400A just because "SOT-23" matched.
    if (modelNorms.length > 0) {
      const partModel = normalizeModel(part.model);
      if (!modelNorms.some((token) => partModel === token || partModel.startsWith(token) || partModel.endsWith(token))) {
        return false;
      }
    }
    if (!query || queryTokens.length === 0) return true;
    return queryMatchInfo(part, query).matchedTokens > 0;
  };
  const pickBest = (rows: LookupPart[]): LookupPart | null => {
    const accepted = rows.filter(accept);
    if (accepted.length === 0) return null;
    let best = accepted[0];
    let bestScore = Number.NEGATIVE_INFINITY;
    for (const part of accepted) {
      const score = scorePart(part, input, query, kind, passiveValueMode);
      if (score > bestScore) {
        best = part;
        bestScore = score;
      }
    }
    return best;
  };

  // Preserve an explicit identifier. If the catalog contradicts a populated
  // BOM value, leave the conflict for review instead of pricing a replacement.
  const verified = (part: LookupPart | null) => {
    if (!part || nominal == null) return part;
    if (nominalFromSpecs(kind, part.specs) != null && !specMatchesExpectedValue(kind, input.valueHint, part.specs)) return null;
    if (input.packageHint && /^\d{4}$/.test(input.packageHint) && part.packageName &&
        !packageMatchesHint(part.packageName, input.packageHint)) return null;
    return part;
  };

  // A full LCSC part URL or C-number is authoritative.
  const urlCode = codeRaw.match(/[?&]code=([^&]+)/i)?.[1] || codeRaw.match(/\/(C[1-9]\d{0,9})\.html/i)?.[1] || "";
  const effectiveCode = code || normalizeCode(urlCode);
  if (effectiveCode) {
    const cached = idx.findCode(effectiveCode);
    if (cached || input.allowCli === false) return verified(cached);
    const detail = await live.detail(effectiveCode, silent);
    if (detail?.code === effectiveCode) return verified(detail);
    // A model search may still show the original C-number. Never accept
    // another C-number even if the model text matches.
    const retry = mpn || effectiveCode;
    const rows = await live.search(retry, 30, silent);
    const part = verified(rows.find(row => row.code === effectiveCode) ?? null);
    return part && { ...part, retryQuery: retry };
  }

  const importedModel = input.expectKind !== undefined && !passiveValueMode ? input.valueHint?.trim() : "";
  const identifier = mpn || importedModel;
  if (identifier) {
    const cached = idx.findModel(identifier);
    let exact = cached;
    let retryQuery = "";
    if (!exact && input.allowCli !== false && normalizeModel(identifier)) {
      const alternative = identifier.replace(/[\s()（）,，/_]+/g, " ").trim().split(" ")[0];
      const retry = alternative.length >= 5 && alternative !== identifier ? alternative
        : [identifier, input.packageHint].filter(Boolean).join(" ");
      for (let attempt = 0; attempt < 2; attempt++) {
        const term = attempt ? retry : identifier;
        const page = attempt && term === identifier ? 2 : 1;
        const rows = await live.search(term, 30, silent, page);
        exact = rows.find(row => modelKey(row.model) === modelKey(identifier)) ?? null;
        if (!exact) {
          if (retry === identifier && rows.length < 30) break;
          continue;
        }
        if (attempt) retryQuery = term + (page > 1 ? " (第 2 页)" : "");
        const detail = exact.code ? await live.detail(exact.code, silent) : null;
        if (detail && detail.code === exact.code && modelKey(detail.model) === modelKey(identifier)) exact = detail;
        break;
      }
    }
    const checked = verified(exact);
    if (checked) return retryQuery ? { ...checked, retryQuery } : checked;
    if (!input.estimateQuery || !input.packageHint || nominal == null || !mpn) return null;
    // Never turn a value-only alternative into the original purchase SKU.
    const estimate = await lookupPart({ ...input, mpn: "", query: input.estimateQuery, estimateQuery: undefined }, live);
    return estimate && {
      ...estimate,
      estimateKind: exact ? "conflict" : "missing",
      estimateReason: `原型号 ${mpn} ${exact ? "的目录参数与 BOM 不符" : "未查到精确结果"}，按 ${input.valueHint} / ${input.packageHint} 估价，请核对。`,
    };
  }
  if (nominal != null) {
    const matched = pickBest(idx.findValue(kind, nominal));
    if (matched || input.allowCli === false || !query) return matched;
    const first = pickBest(await live.search(query, 30, silent));
    if (first) return first;
    const retry = alternateValue(kind, nominal, input.packageHint);
    if (retry.toLowerCase() === query.toLowerCase()) return null;
    const second = pickBest(await live.search(retry, 30, silent));
    return second && { ...second, retryQuery: retry };
  }
  if (modelNorms.length > 0) {
    // Exact model lookup is authoritative even when the BOM only carried it inside a
    // contextual query like "SOT-23 ME6217C33M5G".
    for (const token of modelTokens) {
      const cached = idx.findModel(token);
      if (cached) return cached;
    }
  }
  if (query) {
    const cachedRows = idx.findQuery(query);
    if (cachedRows && cachedRows.length > 0) {
      const matched = pickBest(cachedRows);
      if (matched) return matched;
    }
    const scored = idx.searchRows(query);
    if (scored.length > 0) {
      const matched = pickBest(scored);
      if (matched) return matched;
    }
  }
  if (input.allowCli === false) return null;

  if (modelTokens.length > 0) {
    for (const token of modelTokens) {
      const rows = await live.search(token, 30, silent);
      const target = modelKey(token);
      const exact = rows.find((row) => modelKey(row.model) === target);
      if (exact) {
        const detail = exact.code ? await live.detail(exact.code, silent) : null;
        return detail && detail.code === exact.code && modelKey(detail.model) === target ? detail : exact;
      }
    }
  }
  return query ? pickBest(await live.search(query, 30, silent)) : null;
}

export interface SearchCandidatesOptions {
  /** 跳过本地缓存，强制实时调用 CLI 搜索。 */
  liveOnly?: boolean;
  /** 静默模式（无头浏览器，不弹窗口）；默认 true。 */
  silent?: boolean;
}

/** 当前物料的原始型号/编号是否还存在于本地抓取缓存中。 */
export function hasCachedPart(input: { lcsc?: string; mpn?: string }): boolean {
  const idx = getIndex();
  const code = normalizeCode(input.lcsc ?? "");
  if (code) return !!idx.findCode(code);
  const mpn = str(input.mpn).trim();
  if (mpn && idx.findModel(mpn)) return true;
  return false;
}

export interface DeleteCachedPartsResult {
  dir: string | null;
  deletedFiles: string[];
}

/** 删除与给定型号/LCSC 编号相关的 search-*.json / detail-*.json 缓存文件（共享的搜索页缓存也会一并失效）。 */
export function deleteCachedParts(parts: Array<{ lcsc?: string; mpn?: string }>): DeleteCachedPartsResult {
  const workspace = cliWorkspaceDir();
  const cacheDir = path.join(workspace, ".lcsc-cache");
  if (!fs.existsSync(cacheDir) || !fs.statSync(cacheDir).isDirectory()) {
    return { dir: null, deletedFiles: [] };
  }
  const codes = new Set<string>();
  const models = new Set<string>();
  const rawTerms = new Set<string>();
  for (const part of parts) {
    const code = normalizeCode(part.lcsc ?? "");
    if (code) {
      codes.add(code);
      rawTerms.add(code.toLowerCase());
    }
    const mpn = str(part.mpn).trim();
    if (mpn) {
      const model = normalizeModel(mpn);
      if (model) models.add(model);
      rawTerms.add(mpn.toLowerCase());
    }
  }
  if (codes.size === 0 && models.size === 0 && rawTerms.size === 0) {
    return { dir: cacheDir, deletedFiles: [] };
  }

  const deletedFiles: string[] = [];
  for (const entry of fs.readdirSync(cacheDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const isDetail = entry.name.startsWith("detail-");
    const isSearch = entry.name.startsWith("search-");
    if (!isDetail && !isSearch) continue;
    const filePath = path.join(cacheDir, entry.name);
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch {
      continue;
    }
    if (!isRecord(parsed) || !isRecord(parsed.data)) continue;
    const data = parsed.data;
    let matched = false;
    if (isDetail) {
      const code = normalizeCode(data.code);
      const model = normalizeModel(data.model);
      matched = (!!code && codes.has(code)) || (!!model && models.has(model));
    } else {
      const rows = Array.isArray(data.rows) ? data.rows : [];
      for (const row of rows) {
        if (!isRecord(row)) continue;
        const code = normalizeCode(row.code);
        const model = normalizeModel(row.model);
        if ((!!code && codes.has(code)) || (!!model && models.has(model))) {
          matched = true;
          break;
        }
      }
      if (!matched) {
        const rawUrl = str(parsed.url || data.url).trim();
        if (rawUrl) {
          try {
            const query = (new URL(rawUrl).searchParams.get("k") ?? "").toLowerCase();
            for (const term of rawTerms) {
              if (term && query.includes(term)) {
                matched = true;
                break;
              }
            }
          } catch {
            // ignore malformed cache urls
          }
        }
      }
    }
    if (!matched) continue;
    try {
      fs.rmSync(filePath, { force: true });
      deletedFiles.push(entry.name);
    } catch {
      // cache is best-effort; leave file if locked
    }
  }
  if (deletedFiles.length > 0) index = null;
  return { dir: cacheDir, deletedFiles };
}

export async function searchCandidates(
  query: string,
  limit = 8,
  options: SearchCandidatesOptions = {},
): Promise<LookupPart[]> {
  const q = query.trim();
  if (!q) return [];
  if (!options.liveOnly) {
    const idx = getIndex();
    const cached = idx.findQuery(q);
    if (cached && cached.length > 0) return cached.slice(0, limit);
    const scored = idx.searchRows(q);
    if (scored.length > 0) return scored.slice(0, limit);
  }
  return (await cliSearch(q, limit, options.silent !== false)).slice(0, limit);
}

export function toPriceSource(part: LookupPart, capturedAt: string): PriceSource | undefined {
  if (!part.prices || part.prices.length === 0) return undefined;
  const tiers = [...part.prices].sort((a, b) => a.min - b.min);
  const sourceLabel =
    part.source === "cache"
      ? "立创商城（本地抓取缓存）"
      : part.source === "manual"
        ? "手动填写"
        : "立创商城（CLI 实时查询）";
  return {
    tiers,
    unit: tiers[0].price,
    source: sourceLabel,
    capturedAt,
  };
}

export function lookupSummary(): { repoRoot: string | null; cacheDir: string | null } {
  const repoRoot = resolveRepoRoot() ?? null;
  const cacheDir = path.join(cliWorkspaceDir(), ".lcsc-cache");
  return { repoRoot, cacheDir: fs.existsSync(cacheDir) ? cacheDir : null };
}
