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
import { resolveNodeBin } from "./runtime-env";
import {
  categoryMatchesKind,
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
    category: str(raw.category),
    description: str(raw.description),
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
  const repoRoot = resolveRepoRoot();
  if (!repoRoot) return Promise.resolve({ ok: false, stdout: "", stderr: "未找到 LCSC 仓库目录" });
  const nodeBin = resolveNodeBin();
  const { promise, resolve } = Promise.withResolvers<{ ok: boolean; stdout: string; stderr: string }>();
  let child;
  try {
    child = spawn(nodeBin, [path.join("src", "cli.js"), ...args], {
      cwd: repoRoot,
      env: process.env,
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
  private byQuery = new Map<string, LookupPart[]>();
  private rows: LookupPart[] = [];

  private load(): void {
    const repoRoot = resolveRepoRoot();
    if (!repoRoot) return;
    const cacheDir = path.join(repoRoot, ".lcsc-cache");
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
    this.rows = [];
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
    const model = normalizeModel(part.model);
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
    this.rows.push(part);
  }

  findCode(codeRaw: string): LookupPart | null {
    this.load();
    const code = normalizeCode(codeRaw);
    return code ? this.byCode.get(code) ?? null : null;
  }

  findModel(modelRaw: string): LookupPart | null {
    this.load();
    const key = normalizeModel(modelRaw);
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
    const tokens = q.split(/[\s,，]+/).filter((t) => t.length >= 2);
    const scored = new Map<string, { part: LookupPart; score: number }>();
    for (const part of this.rows) {
      const hay = `${part.model} ${part.brand} ${part.packageName} ${part.category} ${part.description} ${Object.values(part.specs).join(" ")}`.toLowerCase();
      let score = 0;
      for (const token of tokens) {
        if (hay.includes(token)) score += 1;
        if (normalizeModel(part.model).includes(normalizeModel(token))) score += 2;
      }
      if (score <= 0) continue;
      const key = normalizeCode(part.code) || normalizeModel(part.model);
      const prev = scored.get(key);
      if (!prev || score > prev.score) scored.set(key, { part, score });
    }
    return [...scored.values()].sort((a, b) => b.score - a.score).map((entry) => entry.part);
  }
}

let index: LcscCacheIndex | null = null;
function getIndex(): LcscCacheIndex {
  if (!index) index = new LcscCacheIndex();
  return index;
}

async function cliDetail(code: string): Promise<LookupPart | null> {
  const res = await spawnCli(["detail", code, "--json"]);
  if (!res.ok) return null;
  const data = extractJsonObject(res.stdout);
  if (!data) return null;
  const part = normalizeLookupRecord(data, "cli");
  if (!part) return null;
  if (!part.code) part.code = normalizeCode(code);
  return part;
}

async function cliSearch(query: string, limit = 8): Promise<LookupPart[]> {
  const res = await spawnCli(["search", query, "--limit", String(limit), "--json"]);
  if (!res.ok) return [];
  const data = extractJsonObject(res.stdout);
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
  /** BOM-derived context used to reject unrelated cache/search hits. */
  expectKind?: ComponentKind;
  packageHint?: string;
  valueHint?: string;
}

const GENERIC_QUERY_TOKENS: Record<string, true> = {
  贴片电阻: true,
  电阻: true,
  贴片电容: true,
  电容: true,
  电感: true,
  贴片电感: true,
  无源晶振: true,
  晶振: true,
  发光二极管: true,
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
    .split(/[\s,，]+/)
    .map((token) => token.trim())
    .filter((token) => token.length >= 2)
    .filter((token) => !GENERIC_QUERY_TOKENS[token] && !CHIP_PACKAGE_TOKEN_RE.test(token));
}

function matchesQuerySpecificToken(part: LookupPart, query: string): boolean {
  const tokens = querySpecificTokens(query);
  if (tokens.length === 0) return true;
  const hay = `${part.model} ${part.brand} ${part.packageName} ${part.category} ${part.description} ${Object.values(part.specs ?? {}).join(" ")}`.toLowerCase();
  const modelNorm = normalizeModel(part.model);
  return tokens.some((token) => {
    if (hay.includes(token)) return true;
    const norm = normalizeModel(token);
    return Boolean(norm) && modelNorm.includes(norm);
  });
}

/** Resolve a user/agent supplied LCSC code or MPN to a priced part record. */
export async function lookupPart(input: LookupQuery): Promise<LookupPart | null> {
  const codeRaw = str(input.lcsc).trim();
  const code = normalizeCode(codeRaw);
  const mpn = str(input.mpn).trim();
  const query = str(input.query).trim();
  const idx = getIndex();
  const contextual = Boolean(
    (input.expectKind && input.expectKind !== "unknown") || input.packageHint || input.valueHint,
  );
  const accept = (part: LookupPart): boolean =>
    categoryMatchesKind(part.category, input.expectKind ?? "unknown") &&
    packageMatchesHint(part.packageName, input.packageHint) &&
    specMatchesExpectedValue(input.expectKind ?? "unknown", input.valueHint, part.specs) &&
    (!contextual || !query || matchesQuerySpecificToken(part, query));

  // A full LCSC part URL or C-number.
  const urlCode = codeRaw.match(/[?&]code=([^&]+)/i)?.[1] || codeRaw.match(/\/(C[1-9]\d{0,9})\.html/i)?.[1] || "";
  const effectiveCode = code || normalizeCode(urlCode);
  if (effectiveCode) {
    const cached = idx.findCode(effectiveCode);
    if (cached) return cached;
  }
  if (mpn) {
    const cached = idx.findModel(mpn);
    if (cached) return cached;
    if (!effectiveCode) {
      // A pasted LCSC code in the MPN box is common in manual adjustment.
      const looksCode = normalizeCode(mpn);
      if (looksCode) {
        const codeCached = idx.findCode(looksCode);
        if (codeCached) return codeCached;
      }
    }
  }
  if (query) {
    const cachedRows = idx.findQuery(query);
    if (cachedRows && cachedRows.length > 0) {
      const matched = cachedRows.find(accept);
      if (matched) return matched;
    }
    const scored = idx.searchRows(query).filter(accept);
    if (scored.length > 0) return scored[0];
  }
  if (input.allowCli === false) return null;

  // Live fallback via repository CLI (uses Playwright/Edge + the same login profile).
  if (effectiveCode) {
    const detail = await cliDetail(effectiveCode);
    if (detail) return detail;
  }
  const searchTerm = mpn || query || (effectiveCode ? effectiveCode : "");
  if (searchTerm) {
    const rows = (await cliSearch(searchTerm)).filter(accept);
    if (rows.length > 0) {
      if (mpn) {
        const exact = rows.find((row) => normalizeModel(row.model) === normalizeModel(mpn));
        if (exact) {
          const detail = exact.code ? await cliDetail(exact.code).catch(() => null) : null;
          return detail ?? exact;
        }
      }
      if (effectiveCode) {
        const exact = rows.find((row) => normalizeCode(row.code) === effectiveCode);
        if (exact) {
          const detail = exact.code ? await cliDetail(exact.code).catch(() => null) : null;
          return detail ?? exact;
        }
      }
      if (query) return rows[0];
      if (mpn) {
        const partial = rows.find((row) => normalizeModel(row.model).includes(normalizeModel(mpn)));
        if (partial) {
          const detail = partial.code ? await cliDetail(partial.code).catch(() => null) : null;
          return detail ?? partial;
        }
      }
    }
  }
  return null;
}

export interface SearchCandidatesOptions {
  /** 跳过本地缓存，强制实时调用 CLI 搜索。 */
  liveOnly?: boolean;
}

/** 当前物料的原始型号/编号是否还存在于本地抓取缓存中。 */
export function hasCachedPart(input: { lcsc?: string; mpn?: string }): boolean {
  const idx = getIndex();
  const code = normalizeCode(input.lcsc ?? "");
  if (code && idx.findCode(code)) return true;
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
  const repoRoot = resolveRepoRoot();
  if (!repoRoot) return { dir: null, deletedFiles: [] };
  const cacheDir = path.join(repoRoot, ".lcsc-cache");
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
  return (await cliSearch(q, limit)).slice(0, limit);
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
  const repoRoot = resolveRepoRoot();
  if (!repoRoot) return { repoRoot: null, cacheDir: null };
  const cacheDir = path.join(repoRoot, ".lcsc-cache");
  return { repoRoot, cacheDir: fs.existsSync(cacheDir) ? cacheDir : null };
}
