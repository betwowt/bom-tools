/**
 * Source parsing for the review desk: KiCad schematic / PDF schematic / BOM.
 * The goal of this first stage is to extract the original material models (MPN/LCSC/value)
 * into ReviewItem placeholders before price lookup or single-material adjustment.
 */
import fs from "node:fs";
import path from "node:path";
import type { ReviewItem, SpecRow } from "../src/types";

interface PdfTextResult {
  pages?: { text?: string }[];
  text?: string;
}

interface PdfParserLike {
  getText(): Promise<PdfTextResult>;
  destroy?(): Promise<void>;
}

type PdfParserCtor = new (options: { data: Uint8Array }) => PdfParserLike;

/**
 * The standalone exe runs the server as a single SEA bundle without node_modules,
 * so pdf.js cannot load @napi-rs/canvas or its worker file from disk. Provide the
 * minimal DOM classes it touches at module init, and hand it the bundled worker.
 */
function ensurePdfDomGlobals(): void {
  const g = globalThis as Record<string, unknown>;
  if (typeof g.DOMMatrix === "undefined") {
    g.DOMMatrix = class DOMMatrix {
      a = 1;
      b = 0;
      c = 0;
      d = 1;
      e = 0;
      f = 0;
      m11 = 1;
      m12 = 0;
      m13 = 0;
      m14 = 0;
      m21 = 0;
      m22 = 1;
      m23 = 0;
      m24 = 0;
      m31 = 0;
      m32 = 0;
      m33 = 1;
      m34 = 0;
      m41 = 0;
      m42 = 0;
      m43 = 0;
      m44 = 1;
      is2D = true;
      isIdentity = true;
      multiply(): this {
        return this;
      }
      multiplySelf(): this {
        return this;
      }
      preMultiplySelf(): this {
        return this;
      }
      inverse(): this {
        return this;
      }
      invertSelf(): this {
        return this;
      }
      translate(): this {
        return this;
      }
      translateSelf(): this {
        return this;
      }
      scale(): this {
        return this;
      }
      scaleSelf(): this {
        return this;
      }
      rotate(): this {
        return this;
      }
      rotateSelf(): this {
        return this;
      }
      transformPoint(point: unknown): unknown {
        return point;
      }
      toFloat32Array(): Float32Array {
        return new Float32Array([1, 0, 0, 1, 0, 0]);
      }
    };
  }
  if (typeof g.ImageData === "undefined") {
    g.ImageData = class ImageData {
      width: number;
      height: number;
      data: Uint8ClampedArray;
      constructor(width = 0, height = 0) {
        this.width = width;
        this.height = height;
        this.data = new Uint8ClampedArray(Math.max(0, width * height * 4));
      }
    };
  }
  if (typeof g.Path2D === "undefined") {
    g.Path2D = class Path2D {
      addPath(): void {}
      closePath(): void {}
      moveTo(): void {}
      lineTo(): void {}
      bezierCurveTo(): void {}
      quadraticCurveTo(): void {}
      arc(): void {}
      arcTo(): void {}
      ellipse(): void {}
      rect(): void {}
    };
  }
}

let pdfParserCtorPromise: Promise<PdfParserCtor> | null = null;

function loadPdfParserCtor(): Promise<PdfParserCtor> {
  if (!pdfParserCtorPromise) {
    pdfParserCtorPromise = (async () => {
      ensurePdfDomGlobals();
      const [pdfParseModule, workerModule] = await Promise.all([
        import("pdf-parse"),
        // @ts-expect-error pdfjs worker is plain ESM without bundled type declarations
        import("pdfjs-dist/legacy/build/pdf.worker.mjs"),
      ]);
      const g = globalThis as Record<string, unknown>;
      if (!g.pdfjsWorker && workerModule && typeof workerModule === "object") {
        g.pdfjsWorker = workerModule;
      }
      return pdfParseModule.PDFParse as unknown as PdfParserCtor;
    })();
  }
  return pdfParserCtorPromise;
}

export interface ParsedSource {
  sourceType: "kicad" | "schematic";
  sourcePath: string;
  items: ReviewItem[];
  warnings: string[];
  stats: { components: number; groups: number; mpnCount: number; lcscCount: number };
}

function text(value: unknown, fallback = ""): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return fallback;
}

function slug(value: string): string {
  return (
    value
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "item"
  );
}

function stripFootprintLib(value: string): string {
  const v = value.trim();
  if (!v) return "";
  const idx = v.indexOf(":");
  return idx >= 0 ? v.slice(idx + 1) : v;
}

function emptyOrigin(): ReviewItem["origOrigin"] {
  return "unknown";
}

/* ------------------------------------------------------------------ */
/* S-expression helpers (KiCad .kicad_sch)                             */
/* ------------------------------------------------------------------ */

type SExpr = string | SExpr[];

interface SString {
  value: string;
}

type SToken = string | SString;

function tokenizeSexpr(input: string): SToken[] {
  const tokens: SToken[] = [];
  let i = 0;
  const n = input.length;
  while (i < n) {
    const ch = input[i];
    if (ch === "(" || ch === ")") {
      tokens.push(ch);
      i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '"') {
      let value = "";
      i += 1;
      while (i < n) {
        const c = input[i];
        if (c === "\\" && i + 1 < n) {
          const next = input[i + 1];
          value += next === "n" ? "\n" : next === "t" ? "\t" : next;
          i += 2;
          continue;
        }
        if (c === '"') {
          i += 1;
          break;
        }
        value += c;
        i += 1;
      }
      tokens.push({ value });
      continue;
    }
    let atom = "";
    while (i < n && !/[\s()]/.test(input[i])) {
      atom += input[i];
      i += 1;
    }
    if (atom) tokens.push(atom);
  }
  return tokens;
}

function parseSexprTokens(tokens: SToken[]): SExpr[] {
  let i = 0;
  const parseList = (): SExpr[] => {
    const list: SExpr[] = [];
    while (i < tokens.length) {
      const tok = tokens[i];
      if (tok === ")") {
        i += 1;
        break;
      }
      if (tok === "(") {
        i += 1;
        list.push(parseList());
      } else if (typeof tok === "object") {
        i += 1;
        list.push(tok.value);
      } else {
        i += 1;
        list.push(tok);
      }
    }
    return list;
  };
  const roots: SExpr[] = [];
  while (i < tokens.length) {
    const tok = tokens[i];
    if (tok === "(") {
      i += 1;
      roots.push(parseList());
    } else {
      i += 1;
    }
  }
  return roots;
}

function headOf(node: SExpr): string {
  return Array.isArray(node) && typeof node[0] === "string" ? node[0] : "";
}

function collectProperties(symbol: SExpr[]): Record<string, string> {
  const props: Record<string, string> = {};
  for (const child of symbol) {
    if (!Array.isArray(child) || headOf(child) !== "property") continue;
    const key = typeof child[1] === "string" ? child[1].trim().toLowerCase() : "";
    const value = typeof child[2] === "string" ? child[2].trim() : "";
    if (key) props[key] = value;
  }
  return props;
}

function findReference(symbol: SExpr[], props: Record<string, string>): string {
  const direct =
    props.reference ||
    props["reference"] ||
    props.ref ||
    "";
  if (/^[A-Za-z]+\d/.test(direct) && !direct.startsWith("#")) return direct;
  // KiCad 7+ stores the annotated reference inside (instances ... (reference "U1")).
  for (const child of symbol) {
    if (!Array.isArray(child)) continue;
    if (headOf(child) === "instances") {
      const found = findKeyValue(child, "reference");
      if (found && /^[A-Za-z]+\d/.test(found) && !found.startsWith("#")) return found;
    }
  }
  return "";
}

function findKeyValue(node: SExpr, key: string): string {
  if (!Array.isArray(node)) return "";
  if (headOf(node) === key) {
    for (let i = 1; i < node.length; i += 1) {
      if (typeof node[i] === "string") return node[i];
    }
  }
  for (const child of node) {
    if (!Array.isArray(child)) continue;
    const value = findKeyValue(child, key);
    if (value) return value;
  }
  return "";
}

function boolFlag(symbol: SExpr[], key: string): string {
  for (const child of symbol) {
    if (Array.isArray(child) && headOf(child) === key && typeof child[1] === "string") return child[1].toLowerCase();
  }
  return "";
}

function propertyByAliases(props: Record<string, string>, names: string[]): string {
  for (const name of names) {
    const key = name.toLowerCase().replace(/[\s_-]+/g, "");
    for (const [k, v] of Object.entries(props)) {
      if (k.replace(/[\s_-]+/g, "") === key && v) return v;
    }
  }
  return "";
}

interface KicadComponent {
  ref: string;
  value: string;
  mpn: string;
  lcsc: string;
  manufacturer: string;
  footprint: string;
  description: string;
  libId: string;
}

function extractKicadComponents(filePath: string): KicadComponent[] {
  const raw = fs.readFileSync(filePath, "utf8");
  const roots = parseSexprTokens(tokenizeSexpr(raw));
  const components: KicadComponent[] = [];
  const seenRefs = new Set<string>();

  const visit = (node: SExpr): void => {
    if (!Array.isArray(node)) return;
    const head = headOf(node);
    if (head === "lib_symbols") return;
    if (head === "symbol") {
      const hasLibId = node.some((child) => Array.isArray(child) && headOf(child) === "lib_id");
      if (hasLibId) {
        const libIdNode = node.find((child): child is SExpr[] => Array.isArray(child) && headOf(child) === "lib_id");
        const libId = libIdNode && typeof libIdNode[1] === "string" ? libIdNode[1] : "";
        const props = collectProperties(node);
        const ref = findReference(node, props);
        const skip =
          !ref ||
          ref.startsWith("#") ||
          libId.toLowerCase().startsWith("power:") ||
          boolFlag(node, "in_bom") === "no" ||
          boolFlag(node, "dnp") === "yes" ||
          props["in_bom"] === "no" ||
          props["dnp"] === "yes";
        if (!skip && !seenRefs.has(ref)) {
          seenRefs.add(ref);
          const value = props.value || "";
          const mpn = propertyByAliases(props, [
            "mpn",
            "manufacturer part number",
            "manufacturer part",
            "part number",
            "partnumber",
            "mfr part number",
            "mfr part",
            "料号",
            "型号",
            "制造商型号",
          ]);
          const lcsc = propertyByAliases(props, [
            "lcsc",
            "lcsc part",
            "lcsc part number",
            "lcsc part number",
            "lcsc编号",
            "立创编号",
            "jlcpcb part",
            "jlcpcb part number",
          ]);
          const manufacturer = propertyByAliases(props, [
            "manufacturer",
            "mfr",
            "brand",
            "厂商",
            "品牌",
            "制造商",
          ]);
          const description = propertyByAliases(props, [
            "description",
            "desc",
            "描述",
            "功能",
            "comment",
          ]);
          if (!mpn && !lcsc && !value) return;
          components.push({
            ref,
            value,
            mpn,
            lcsc,
            manufacturer,
            footprint: stripFootprintLib(props.footprint || ""),
            description,
            libId,
          });
        }
      }
    }
    for (const child of node) {
      if (Array.isArray(child)) visit(child);
    }
  };

  for (const root of roots) visit(root);
  return components;
}

function collectKicadFiles(inputPath: string): string[] {
  const stat = fs.statSync(inputPath);
  if (stat.isFile()) return inputPath.toLowerCase().endsWith(".kicad_sch") ? [inputPath] : [];
  const found: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > 3) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "LCSC") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".kicad_sch")) {
        found.push(full);
      }
    }
  };
  walk(inputPath, 0);
  return found;
}

export function parseKicadSource(inputPath: string): ParsedSource {
  const resolved = path.resolve(inputPath);
  if (!fs.existsSync(resolved)) throw new Error(`KiCad 路径不存在：${resolved}`);
  const files = collectKicadFiles(resolved);
  if (files.length === 0) {
    throw new Error(`目录/文件中没有找到 .kicad_sch 原理图：${resolved}`);
  }
  const components: KicadComponent[] = [];
  for (const file of files) {
    components.push(...extractKicadComponents(file));
  }
  const warnings: string[] = [];
  if (components.length === 0) {
    throw new Error(`KiCad 原理图中没有解析到物料（需要带 Reference/Value/Footprint 的放置符号）：${resolved}`);
  }

  const groups = new Map<string, KicadComponent[]>();
  for (const comp of components) {
    const key = comp.lcsc
      ? `lcsc:${comp.lcsc.toUpperCase()}`
      : comp.mpn
        ? `mpn:${comp.mpn.toUpperCase()}`
        : `val:${comp.value.toUpperCase()}|${comp.footprint.toUpperCase()}`;
    const list = groups.get(key) ?? [];
    list.push(comp);
    groups.set(key, list);
  }

  const usedIds = new Set<string>();
  const items: ReviewItem[] = [];
  let mpnCount = 0;
  let lcscCount = 0;
  let groupIndex = 0;
  for (const group of groups.values()) {
    groupIndex += 1;
    const first = group[0];
    const refs = group.map((c) => c.ref).join(",");
    let id = `kicad-${slug(first.mpn || first.value || first.ref)}-${groupIndex}`;
    while (usedIds.has(id)) id = `${id}-${groupIndex}`;
    usedIds.add(id);
    const hasCode = Boolean(first.mpn || first.lcsc);
    if (first.mpn) mpnCount += 1;
    if (first.lcsc) lcscCount += 1;
    if (!hasCode) {
      // Pure passive values still become rows; price lookup will report them as unpriced.
      warnings.push(`KiCad 元件 ${refs}（${first.value || "Value 为空"}）未标注 MPN/LCSC，仅按 Value/Footprint 建行，未自动查价。`);
    }
    const specs: Record<string, string> = {};
    if (first.value) specs["Value"] = first.value;
    if (first.footprint) specs["Footprint"] = first.footprint;
    if (first.manufacturer) specs["Manufacturer"] = first.manufacturer;
    if (first.description) specs["Description"] = first.description;
    if (first.libId) specs["Symbol"] = first.libId;
    items.push({
      id,
      refs,
      qty: group.length,
      fnLabel: first.description || first.value || first.mpn || first.lcsc || `元件 ${refs}`,
      category: "未分类",
      origBrand: first.manufacturer,
      origMpn: first.mpn,
      origLcsc: first.lcsc,
      origOrigin: emptyOrigin(),
      origPackage: first.footprint,
      origParts:
        first.mpn || first.lcsc
          ? [
              {
                brand: first.manufacturer,
                mpn: first.mpn,
                lcsc: first.lcsc,
                qtyPerBoard: group.length,
                ...(first.footprint ? { package: first.footprint } : {}),
              },
            ]
          : [],
      origValue: first.value || undefined,
      origSpecs: Object.keys(specs).length ? specs : undefined,
      origNote: `KiCad 原理图解析${first.value ? ` · Value=${first.value}` : ""}${
        first.footprint ? ` · Footprint=${first.footprint}` : ""
      }${!hasCode ? " · 未标注 MPN/LCSC，暂未自动查价" : ""}`,
      decision: "undecided",
      candidates: [],
      sourceType: "kicad",
    });
  }

  warnings.push(`已从 ${files.length} 个 .kicad_sch 解析 ${components.length} 个放置元件，归并为 ${items.length} 组物料（${mpnCount} 组有 MPN / ${lcscCount} 组有 LCSC）。`);
  return {
    sourceType: "kicad",
    sourcePath: resolved,
    items,
    warnings,
    stats: { components: components.length, groups: items.length, mpnCount, lcscCount },
  };
}

/* ------------------------------------------------------------------ */
/* PDF schematic text → candidate MPN tokens                           */
/* ------------------------------------------------------------------ */

const KNOWN_NOISE = new Set([
  "VCC",
  "VDD",
  "VSS",
  "GND",
  "AGND",
  "DGND",
  "PGND",
  "VBUS",
  "USB",
  "SWD",
  "SPI",
  "UART",
  "I2C",
  "MCU",
  "ADC",
  "DAC",
  "PWM",
  "PCB",
  "NC",
  "DNP",
  "LED",
  "RGB",
  "GND1",
  "GND2",
  "SYS",
  "PWR",
]);

const REFDES_RE =
  /^(R|C|L|U|Q|D|J|K|X|Y|F|S|SW|LED|CN|TP|FPC|USBC|BUZZER|FB|RN)\d+$/i;
const REFDES_RANGE_RE =
  /^(R|C|L|U|Q|D|J|K|X|Y|F|S|SW|LED|CN|TP|FPC|USBC|BUZZER|FB|RN)\d+(?:[-~,/](?:(?:R|C|L|U|Q|D|J|K|X|Y|F|S|SW|LED|CN|TP|FPC|USBC|BUZZER|FB|RN))?\d+)+$/i;
const UNIT_RE = /^\d+(\.\d+)?(k|M|m|u|n|p)?(Ω|ohm|F|H|V|A|W|Hz|kHz|MHz|mm|℃|%|V\/V)/i;
const PACKAGE_RE = /^(SOT|SOD|SOP|SOIC|TSSOP|SSOP|QFN|DFN|LQFP|TQFP|BGA|DIP|TO|DO|SMA|SMB|SMC|SMD|THT|0201|0402|0603|0805|1206|1210|2512)[-A-Za-z0-9]*/i;
const PIN_NET_RE = /^(VCC|VDD|VSS|GND|AGND|DGND|PGND|VBUS|P[A-K]\d+|SW|LED|CN|TP|FPC|USBC|DC|BUZZER)[-_A-Za-z0-9]*/;
const VALUE_SUFFIX_RE = /^\d+(\.\d+)?[kKmM]$/;
const PIN_LABEL_RE = /^(BOOT|ADC|DAC|TIM|USART|UART|SPI|I2C|I2S|CAN|USB|JTAG|SWD)\d*[A-Z0-9_]*$/i;

function looksLikePartToken(raw: string): boolean {
  let t = raw.replace(/^[./+-]+|[./+-]+$/g, "");
  if (!t) return false;
  if (t.length < 4 || t.length > 32) return false;
  if (/[_~]/.test(t)) return false;
  if (/^(C[1-9]\d{3,9})$/.test(t)) return false; // LCSC code, handled separately
  if (KNOWN_NOISE.has(t.toUpperCase())) return false;
  if (!/^[A-Za-z]/.test(t)) return false;
  if (REFDES_RE.test(t) || REFDES_RANGE_RE.test(t)) return false;
  if (UNIT_RE.test(t)) return false;
  if (VALUE_SUFFIX_RE.test(t)) return false;
  if (PACKAGE_RE.test(t)) return false;
  if (PIN_NET_RE.test(t)) return false;
  if (PIN_LABEL_RE.test(t)) return false;
  if (/^[A-Za-z]{1,2}\d+\.\d+$/.test(t)) return false; // U55.1
  if (/^V\d+(\.\d+)+$/.test(t)) return false; // V7.5.02
  if (/^[A-Z]\d+[A-Z]\d+$/.test(t)) return false; // A1B12 sheet/grid labels
  if (/^Q\d+\//.test(t)) return false; // Q32/Q64/...
  if (/^[A-Z]{1,4}\d+\/\d+$/.test(t)) return false; // AT1/5 note / ratios
  if (/^[A-Z]{2,4}-\d+\.\d+$/.test(t)) return false; // CC-2.6 descriptive fragment
  if ((t.match(/\//g) || []).length > 1) return false;
  if (!/[A-Za-z]/.test(t) || (t.match(/\d/g) || []).length < 2) return false;
  if (t !== t.toUpperCase() && !/^\d/.test(t)) return false;
  if (!/^[A-Za-z0-9][A-Za-z0-9./+-]*$/.test(t)) return false;
  if (!/[A-Za-z].*\d|\d.*[A-Za-z]/.test(t)) return false;
  return true;
}

interface PdfTokenCount {
  value: string;
  count: number;
}

function extractPdfTokens(pageTexts: string[]): { mpns: PdfTokenCount[]; lcscCodes: PdfTokenCount[] } {
  const mpnCounts = new Map<string, number>();
  const mpnRefs = new Map<string, Set<string>>();
  const mpnUnref = new Map<string, number>();
  const codeCounts = new Map<string, number>();
  const mpnOrder: string[] = [];
  const codeOrder: string[] = [];
  const designatorRe =
    /\b(R|C|L|U|Q|D|J|K|X|Y|F|S|SW|LED|CN|TP|FPC|USBC|USB|BUZZER|FB|RN|CON|H)\d+(?:\.\d+)?\b/g;
  for (const pageText of pageTexts) {
    const codMatches = pageText.match(/\bC[1-9]\d{3,8}\b/g) || [];
    for (const code of codMatches) {
      const normalized = code.toUpperCase();
      if (!codeCounts.has(normalized)) codeOrder.push(normalized);
      codeCounts.set(normalized, (codeCounts.get(normalized) ?? 0) + 1);
    }
    const rawTokens = pageText.matchAll(/[A-Za-z0-9][A-Za-z0-9./+-]{3,}/g);
    for (const match of rawTokens) {
      const raw = match[0];
      const index = match.index ?? 0;
      const token = raw.replace(/^[./+-]+|[./+-]+$/g, "").toUpperCase();
      if (!looksLikePartToken(token)) continue;
      if (!mpnCounts.has(token)) mpnOrder.push(token);
      mpnCounts.set(token, (mpnCounts.get(token) ?? 0) + 1);
      // Prompt/layout order normally places "D1\nMS2A40LWS" or "U57.1\nSTM32F407VET6".
      // Count unique base designators so multi-unit symbols (U57.1/U57.2) count once.
      const prefix = pageText.slice(Math.max(0, index - 48), index);
      let ref: string | null = null;
      for (const m of prefix.matchAll(designatorRe)) {
        ref = `${m[1].toUpperCase()}${m[0].slice(m[1].length).split(".")[0]}`;
      }
      if (ref) {
        const set = mpnRefs.get(token) ?? new Set<string>();
        set.add(ref);
        mpnRefs.set(token, set);
      } else {
        mpnUnref.set(token, (mpnUnref.get(token) ?? 0) + 1);
      }
    }
  }
  return {
    mpns: mpnOrder.map((value) => {
      const refs = mpnRefs.get(value)?.size ?? 0;
      const unref = mpnUnref.get(value) ?? 0;
      return { value, count: refs + unref > 0 ? refs + unref : mpnCounts.get(value) ?? 1 };
    }),
    lcscCodes: codeOrder.map((value) => ({ value, count: codeCounts.get(value) ?? 1 })),
  };
}

async function extractPdfPages(filePath: string): Promise<string[]> {
  const buffer = fs.readFileSync(filePath);
  const PDFParseCtor = await loadPdfParserCtor();
  const parser = new PDFParseCtor({ data: buffer });
  try {
    const result = await parser.getText();
    const pages = (result.pages || []).map((p) => String(p.text || ""));
    if (pages.length > 0) return pages;
    return [String(result.text || "")];
  } finally {
    try {
      await parser.destroy?.();
    } catch {
      /* ignore */
    }
  }
}

interface PdfPassiveGroup {
  category: string;
  packageName: string;
  value: string;
  label: string;
  query: string;
  refs: string[];
}

function normalizePdfPassiveValue(raw: string): string | null {
  const t = raw.replace(/^[,(（]+|[),）;；:：]+$/g, "").trim();
  const m = t.match(/^(\d+(?:\.\d+)?)([a-zA-Zµμ]?)(Ω|ohm|F|H)(~[0-9.]+[a-zA-Zµμ]?F)?$/i);
  if (!m) return null;
  const prefix = m[2] || "";
  const unitRaw = m[3].toLowerCase();
  const unit = unitRaw === "ohm" ? "Ω" : m[3].toUpperCase();
  if (unit === "Ω" && !/^(|k|M|m)$/.test(prefix)) return null;
  if (unit === "F" && !/^(|k|u|n|p|µ|μ)$/i.test(prefix)) return null;
  if (unit === "H" && !/^(|u|m|n|p)$/i.test(prefix)) return null;
  const tilde = m[4] ? m[4].replace(/[µμ]/g, "u").toUpperCase() : "";
  return `${m[1]}${prefix.replace(/[µμ]/g, "u")}${unit}${tilde}`;
}

function classifyPdfPassive(value: string): PdfPassiveGroup | null {
  let category = "";
  let packageName = "";
  let query = "";
  let label = value;
  if (/^2pF~6pF$/i.test(value)) {
    category = "可调电容";
    packageName = "SMD";
    label = "2pF~6pF";
    query = "贴片 可调电容 2pF~6pF";
  } else if (value.endsWith("Ω")) {
    if (/mΩ$/.test(value)) {
      category = "电流采样电阻/分流器";
      packageName = "2512";
      query = `电流采样电阻/分流器 2512 ${value} ±1% 3W`;
    } else if (value === "0Ω") {
      category = "贴片电阻";
      packageName = "0603";
      query = `贴片电阻 0603 ${value} 跳线电阻`;
    } else {
      category = "贴片电阻";
      packageName = "0603";
      const tolerance = value === "1kΩ" ? "±0.1%" : "±1%";
      query = `贴片电阻 0603 ${value} ${tolerance}`;
    }
  } else if (/^(47|100)uF$/.test(value)) {
    category = "固态电容";
    packageName = "SMD";
    query = `${value} 50V 贴片 固态电容`;
  } else if (/F$/i.test(value)) {
    category = "贴片电容(MLCC)";
    if (/^(2\.2|4\.7|10|22)uF$/.test(value)) {
      packageName = "0805";
      query = `贴片电容(MLCC) 0805 ${value} 25V X5R`;
    } else if (/uF$/.test(value)) {
      packageName = "0603";
      query = `贴片电容(MLCC) 0603 ${value} 50V X5R`;
    } else if (/nF$/.test(value)) {
      packageName = "0603";
      const dielectric = value === "2.2nF" ? "C0G" : "X7R";
      query = `贴片电容(MLCC) 0603 ${value} 50V ${dielectric}`;
    } else {
      packageName = "0603";
      query = `贴片电容(MLCC) 0603 ${value} 50V C0G`;
    }
  } else if (value.endsWith("H")) {
    category = "功率电感";
    packageName = "SMD";
    if (value === "6.8uH") query = "功率电感 6.8uH 10A";
    else if (value === "4.7uH") query = "4.7uH 3A 贴片 功率电感";
    else if (value === "10uH") query = "10uH 3A 贴片 功率电感";
    else query = `${value} 贴片 功率电感`;
  } else {
    return null;
  }
  return { category, packageName, value, label, query, refs: [] };
}

function extractPdfPassiveGroups(pageTexts: string[]): PdfPassiveGroup[] {
  const pairs: { ref: string; value: string }[] = [];
  const seen = new Set<string>();
  for (const pageText of pageTexts) {
    const tokens = pageText.split(/\s+/).filter(Boolean);
    for (let i = 0; i < tokens.length - 1; i += 1) {
      const refToken = tokens[i].replace(/^[,(（]+|[),）;；:：]+$/g, "");
      if (!/^[RCL]\d+$/i.test(refToken)) continue;
      const value = normalizePdfPassiveValue(tokens[i + 1]);
      if (!value) continue;
      const ref = refToken.toUpperCase();
      const key = `${ref}|${value}`;
      if (seen.has(key)) continue;
      seen.add(key);
      pairs.push({ ref, value });
      i += 1;
    }
  }
  const grouped = new Map<string, PdfPassiveGroup>();
  for (const pair of pairs) {
    const cls = classifyPdfPassive(pair.value);
    if (!cls) continue;
    const key = `${cls.category}|${pair.value}`;
    let group = grouped.get(key);
    if (!group) {
      group = { ...cls, refs: [] };
      grouped.set(key, group);
    }
    if (!group.refs.includes(pair.ref)) group.refs.push(pair.ref);
  }
  return [...grouped.values()];
}

export async function parseSchematicPdf(inputPath: string): Promise<ParsedSource> {
  const resolved = path.resolve(inputPath);
  if (!fs.existsSync(resolved)) throw new Error(`原理图 PDF 不存在：${resolved}`);
  if (!resolved.toLowerCase().endsWith(".pdf")) throw new Error(`不是 PDF 原理图文件：${resolved}`);
  const pages = await extractPdfPages(resolved);
  const { mpns, lcscCodes } = extractPdfTokens(pages);
  const passiveGroups = extractPdfPassiveGroups(pages);
  if (mpns.length === 0 && lcscCodes.length === 0 && passiveGroups.length === 0) {
    throw new Error(`PDF 文本中没有识别到型号/立创编号/阻容值（可能是扫描件或无文本层）：${resolved}`);
  }
  const usedIds = new Set<string>();
  const items: ReviewItem[] = [];
  const add = (prefix: string, value: string, build: (id: string) => ReviewItem): void => {
    let id = `${prefix}-${slug(value)}`;
    let suffix = 2;
    while (usedIds.has(id)) id = `${prefix}-${slug(value)}-${suffix++}`;
    usedIds.add(id);
    items.push(build(id));
  };
  for (const mpn of mpns) {
    const qty = Math.max(1, Math.min(99, mpn.count));
    add("pdf", mpn.value, (id) => ({
      id,
      refs: mpn.value,
      qty,
      fnLabel: `PDF 解析型号 ${mpn.value}`,
      category: "未分类",
      origBrand: "",
      origMpn: mpn.value,
      origLcsc: "",
      origOrigin: "unknown",
      origPackage: "",
      origParts: [{ brand: "", mpn: mpn.value, lcsc: "", qtyPerBoard: qty }],
      origValue: undefined,
      origNote: `PDF 原理图文本解析：型号出现约 ${mpn.count} 次，按 ${qty} 颗估算数量；位号/封装需查价后核对`,
      decision: "undecided",
      candidates: [],
      sourceType: "schematic",
    }));
  }
  for (const code of lcscCodes) {
    const qty = Math.max(1, Math.min(99, code.count));
    add("pdf-lcsc", code.value, (id) => ({
      id,
      refs: code.value,
      qty,
      fnLabel: `PDF 解析立创编号 ${code.value}`,
      category: "未分类",
      origBrand: "",
      origMpn: "",
      origLcsc: code.value,
      origOrigin: "unknown",
      origPackage: "",
      origParts: [{ brand: "", mpn: "", lcsc: code.value, qtyPerBoard: qty }],
      origNote: `PDF 原理图文本解析：从文本识别到的立创编号（出现约 ${code.count} 次），数量/封装需查价后核对`,
      decision: "undecided",
      candidates: [],
      sourceType: "schematic",
    }));
  }
  for (const group of passiveGroups) {
    const qty = group.refs.length;
    if (qty < 1) continue;
    const shortRefs = `${group.refs[0]} 等 ${qty} 颗`;
    add("pdf-passive", `${group.category}-${group.value}`, (id) => ({
      id,
      refs: group.refs.join(","),
      refsShort: shortRefs,
      qty,
      fnLabel: `PDF 解析阻容 ${group.value} · ${group.category}`,
      category: group.category,
      origBrand: "",
      origMpn: "",
      origLcsc: "",
      origOrigin: "unknown",
      origPackage: group.packageName,
      origParts: [{ brand: "", mpn: "", lcsc: "", qtyPerBoard: qty, package: group.packageName }],
      origValue: group.label,
      origNote: `PDF 原理图阻容感解析：${group.label} ×${qty}（${group.refs.join("、")}）；按 ${group.packageName} 标准封装估算，封装/耐压/精度需核对`,
      origQuery: group.query,
      decision: "undecided",
      candidates: [],
      sourceType: "schematic",
      tags: ["阻容估算"],
    }));
  }
  const warnings = [
    `PDF 原理图已解析 ${pages.length} 页文本，提取 ${mpns.length} 个候选型号、${lcscCodes.length} 个立创编号、${passiveGroups.length} 组阻容感（共 ${passiveGroups.reduce((n, g) => n + g.refs.length, 0)} 颗，按标准封装估算）。`,
    "PDF 文本解析无法可靠还原位号/封装；型号与阻容数量按位号/值估算，阻容封装按常见 0603/0805/2512 等默认值估算，导入后请核对数量和封装，查价结果仅作初估。",
  ];
  return {
    sourceType: "schematic",
    sourcePath: resolved,
    items,
    warnings,
    stats: {
      components: items.length,
      groups: items.length,
      mpnCount: mpns.length,
      lcscCount: lcscCodes.length,
    },
  };
}
