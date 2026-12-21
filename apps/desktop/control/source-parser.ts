/**
 * Source parsing for the review desk: KiCad schematic / PDF schematic / BOM.
 * The goal of this first stage is to extract the original material models (MPN/LCSC/value)
 * into ReviewItem placeholders before price lookup or single-material adjustment.
 */
import fs from "node:fs";
import path from "node:path";
import type { ReviewItem, SpecRow } from "../src/types";
import { ensurePdfDomGlobals } from "./pdf-dom";
import {
  buildBomLookupQuery,
  parseCapacitanceFarads,
  parseInductanceHenries,
  parseResistanceOhms,
} from "./component-kind";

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
      const child = node[i];
      if (typeof child === "string") return child;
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
/* PDF schematic text → candidate MPN tokens + passive groups          */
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

const PDF_REFDES_RE =
  /^(R|C|L|U|Q|D|J|K|X|Y|F|S|SW|LED|CN|TP|FPC|USBC|USB|BUZZER|FB|RN|CON|H|IC|LDO|BTN|KEY|XTAL)(\d+)(?:\.\d+)?$/;
const REFDES_RANGE_RE =
  /^(R|C|L|U|Q|D|J|K|X|Y|F|S|SW|LED|CN|TP|FPC|USBC|BUZZER|FB|RN)\d+(?:[-~,/](?:(?:R|C|L|U|Q|D|J|K|X|Y|F|S|SW|LED|CN|TP|FPC|USBC|BUZZER|FB|RN))?\d+)+$/i;
/** Real designator vs. MPN that shares a designator prefix (S8050 transistor, TP4056 IC). */
function isDesignatorToken(raw: string): boolean {
  const upper = raw.toUpperCase();
  const match = upper.match(PDF_REFDES_RE);
  if (!match) return false;
  const prefix = match[1];
  const digits = match[2] || "";
  if ((prefix === "S" || prefix === "TP") && digits.length >= 4) return false;
  // Footprint codes on BOM-table pages (R0201, C0402, ...) are not reference designators.
  if (/^[RCL]$/.test(prefix) && /^(?:0201|0402|0603|0805|1206|1210|1812|2010|2512)$/.test(digits)) return false;
  return true;
}
const UNIT_RE =
  /^\d+(\.\d+)?(k|M|m|u|n|p)?(Ω|ohm|F|H|V|A|W|Hz|kHz|MHz|mm|℃|%|V\/V)/i;
const PACKAGE_RE =
  /^(?:SOT-?(?:23|223|89|353|363|523|723|883|143)(?:-[0-9]+)?|SOD-?(?:123|323|523|723|882|923|128|80)(?:-[A-Z0-9]+)?|(?:SOP|SOIC|TSSOP|SSOP|MSOP|QFN|DFN|WQFN|WSON|USON|SON|LQFP|TQFP|QFP|BGA|DIP|TO)-?[0-9]+(?:-[A-Z0-9]+)?|TO-?(?:220|247|252|263|92)[A-Z]?(?:-[0-9]+)?|DO-?(?:214[A-Z]{0,2}|41|35|15|201[A-Z]{0,2}|204[A-Z]{0,2}|220[A-Z]{0,2})|SMA|SMB|SMC|SMD|THT|0201|0402|0603|0805|1206|1210|1812|2010|2512)$/i;
const PIN_NET_RE =
  /^(?:(?:VCC|VDD|VSS|GND|AGND|DGND|PGND|VBUS)[-_A-Za-z0-9]*|P[A-H](?:1[0-5]|[0-9])|DQ\d+|OSC\d+|RGB\d+|IO\d+|IOB\d+[A-Z]?|CIN\d+|COUT\d+|VIN\d+|VOUT\d+|GPIO[-_]?\d+|NC\d+|(?:REFP|REFQ|REFN|MICBIAS|AVDD|DVDD)\d+|A(?:1[0-5]|[0-9])\/[A-Z0-9]+)$/i;
const VALUE_SUFFIX_RE = /^\d+(\.\d+)?[kKmM]$/;
const PIN_LABEL_RE =
  /^(BOOT|ADC|DAC|TIM|USART|UART|SPI|I2C|I2S|CAN|USB|JTAG|SWD|SWCLK|SWDIO|TXD|RXD|SDA|SCL|MISO|MOSI|SCK|NRST|RESET|VBAT|RUN|TMS|TCK|TDI|TDO|TRST|EXMC|GPIO|OSC)[0-9_A-Z]*$/i;
const NET_PIN_RE =
  /^(?:P[A-H](?:1[0-5]|[0-9])|DQ\d+|OSC\d+|RGB\d+|IO\d+|IOB\d+[A-Z]?|CIN\d+|COUT\d+|VIN\d+|VOUT\d+|GPIO[-_]?\d+|NC\d+|(?:REFP|REFQ|REFN|MICBIAS|AVDD|DVDD)\d+|A(?:1[0-5]|[0-9])\/[A-Z0-9]+)$/i;
const POWER_PIN_RE = /^(?:AVDD|DVDD|VCC|VDD|VSS|VEE|VBUS|VREF|GND|AGND|DGND|PGND)[A-Z0-9]*$/i;
const VALUE_LIKE_RE =
  /^\d+(?:\.\d+)?(?:[kKmMgGuµμn]?(?:Ω|ohm|F|H|V|A|W|Hz|dBm?|ppm|bps|mm|cm|mil|℃)|GHz|MHz|kHz|dBm?|ppm|kbps|Mbps|Gbps|%)$/i;

interface PdfTextItem {
  str: string;
  order: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface PdfLine {
  id: number;
  y: number;
  items: PdfTextItem[];
  text: string;
  prose: boolean;
}

interface PdfLineToken {
  text: string;
  x: number;
  y: number;
  width: number;
  lineId: number;
  line: PdfLine;
  /** Original PDF text run and this token's index inside it (for multi-word notes). */
  sourceText?: string;
  order: number;
  indexInSource?: number;
}

interface PdfPageData {
  items: PdfTextItem[];
  componentRefs?: Set<string>;
  width: number;
  height: number;
}

interface PdfJsDocumentLike {
  numPages: number;
  getOutline?(): Promise<Array<{ title: string; items: Array<{ items: Array<{ title: string }> }> }> | null>;
  getPage(n: number): Promise<{
    getViewport(params: { scale: number }): { width: number; height: number };
    getTextContent(): Promise<{ items: Array<Record<string, unknown>> }>;
    cleanup?(): void;
  }>;
  destroy?(): Promise<void>;
}

interface PdfJsModuleLike {
  getDocument(params: Record<string, unknown>): { promise: Promise<PdfJsDocumentLike> };
}

let pdfJsPromise: Promise<PdfJsModuleLike> | null = null;

function loadPdfJs(): Promise<PdfJsModuleLike> {
  if (!pdfJsPromise) {
    pdfJsPromise = (async () => {
      ensurePdfDomGlobals();
      const [pdfjsModule, workerModule] = await Promise.all([
        import("pdfjs-dist/legacy/build/pdf.mjs"),
        // @ts-expect-error pdfjs worker is plain ESM without bundled type declarations
        import("pdfjs-dist/legacy/build/pdf.worker.mjs"),
      ]);
      const g = globalThis as Record<string, unknown>;
      if (!g.pdfjsWorker && workerModule && typeof workerModule === "object") {
        g.pdfjsWorker = workerModule;
      }
      return pdfjsModule as unknown as PdfJsModuleLike;
    })();
  }
  return pdfJsPromise;
}

function looksLikePartToken(raw: string): boolean {
  const t = raw.replace(/^[.,;:()[\]{}"'/+-]+|[.,;:()[\]{}"'/+-]+$/g, "");
  if (!t) return false;
  if (t.length < 4 || t.length > 32) return false;
  if (/[_~+]/.test(t)) return false;
  if (t.includes("..")) return false;
  if (/^C[1-9]\d{3,9}$/i.test(t)) return false; // LCSC code, handled separately
  if (KNOWN_NOISE.has(t.toUpperCase())) return false;
  const digitCount = (t.match(/\d/g) || []).length;
  if (!/[A-Za-z]/.test(t) || (digitCount < 2 && !/^(?:US|SS|SK|SD)\d[A-Z]$/i.test(t))) {
    return false;
  }
  // Mixed-case real MPNs exist (nRF52840, Rclamp0524p, gw2a-lv18pg256), but most lowercase
  // tokens are pin/differential names (PET96p, pin34). Keep only model-like mixed-case tokens.
  if (/[a-z]/.test(t)) {
    const mixedOk =
      /^[a-z]{1,2}[A-Z]/.test(t) ||
      (t.length >= 6 && (t.match(/\d/g) || []).length >= 2 && !/^[A-Z]{2,4}\d{2,3}[pn]$/.test(t));
    if (!mixedOk) return false;
  }
  if (isDesignatorToken(t) || REFDES_RANGE_RE.test(t)) return false;
  if (UNIT_RE.test(t)) return false;
  if (VALUE_SUFFIX_RE.test(t)) return false;
  if (PACKAGE_RE.test(t)) return false;
  if (PIN_NET_RE.test(t)) return false;
  if (PIN_LABEL_RE.test(t)) return false;
  if (NET_PIN_RE.test(t)) return false;
  if (POWER_PIN_RE.test(t)) return false;
  if (VALUE_LIKE_RE.test(t)) return false;
  if (/^NC\//i.test(t)) return false;
  if (/^(JLCPCB|OSHWHUB|LCSC|EDA)[-_]/i.test(t)) return false;
  if (/^0x[0-9a-f]+$/i.test(t)) return false;
  if (/^V\d+(\.\d+)+$/i.test(t)) return false; // version V7.5.02
  if (/^(19|20)\d{2}[-/.]\d{1,2}([-/.]\d{1,2})?$/.test(t)) return false; // date
  if (/^[A-Za-z]{1,2}\d+\.\d+$/.test(t)) return false; // U55.1
  if (/^[A-Z]\d+[A-Z]\d+$/.test(t)) return false; // sheet/grid A1B12
  if (/^Q\d+\//.test(t)) return false;
  if (/^[A-Z]{1,4}\d+\/\d+$/.test(t)) return false; // ratio AT1/5
  if (/^[A-Z]{2,4}-\d+\.\d+$/.test(t)) return false;
  if (/^\d{1,2}(?:SW|LED|R|C|L|U|Q|D|J|CN|TP)\d+$/.test(t)) return false; // 1SW3
  if (/^pin\d+$/i.test(t)) return false;
  if (/^PIN\d+(?:\.\d+)?$/i.test(t)) return false;
  if (/^MCU[A-Z0-9_.]*$/i.test(t)) return false;
  if (/^(?:R|C|L|D|FB|RN|CAP|RES|IND|SMD|LED)?(?:0201|0402|0603|0805|1206|1210|1812|2010|2512)$/i.test(t)) return false;
  if (/^RES\d+(?:\.\d+)?[kKmM]?$/i.test(t)) return false;
  if (/^P[A-H]\d+[A-Z]{2,}$/i.test(t)) return false; // merged pin label PA15JTDI
  if (/^(?:OUT|IN|PWM|ADC|DAC|GPIO|COL|ROW)\d+$/i.test(t)) return false;
  if (/^(?:[A-Z]\d+|P\d+)-?CC\d+$/i.test(t)) return false; // connector pin C0CC2 / P1-CC1
  if (/^Schematic\d/i.test(t)) return false;
  if (/^[A-Z]{1,2}\d+\/NC$/i.test(t)) return false; // U13/NC
  if (/^[\d.]+(?:[A-Za-z]+)?\/[\d.]+(?:[A-Za-z]+)?$/.test(t) && /[kKmM]\/|\d\/[kKmM]|\/[\d.]+[kKmM]/i.test(t)) return false; // 20K/3K
  if (/^B\d+\/10K$/i.test(t)) return false;
  if (/^\d+[xX]\d+[A-Za-z0-9]*$/.test(t)) return false; // 128x160 / 1x32bit
  if (/^P[A-H]\d{1,2}-[A-Z0-9-]+$/i.test(t)) return false; // PC13-TAMPER-RTC
  if (/^DC(?:-DC|\d+(?:\.\d+)?V)/i.test(t)) return false; // DC-DC-3V3 / DC3.3V
  if (/^\d+(?:\.\d+)?\/[A-Z]/i.test(t)) return false; // 3.2/OTG
  if (/-{2,}/.test(t)) return false; // 5---12V
  if (/^(?:KEY|SW|BTN|LED|IO|GPIO|NRST|RESET)\d+-[A-Z0-9]+$/i.test(t)) return false; // KEY1-PB13
  if (/^(?:I2C|SPI|UART|USART|CAN|USB|SDIO|SDMMC|JTAG|SWD|HDMI|VGA|DP|LAN|WIFI)\d*(?:\.\d+)?(?:[-/].*)?$/i.test(t)) return false;
  if (/^(?:CLK|XIN|XOUT|MCLK|SCLK)[A-Z0-9]*$/i.test(t)) return false; // CLK32K / XIN24M
  if (/^X\d+M(?:IN|OUT)$/i.test(t)) return false;
  if (/^[A-Z]\d+-[A-Z]\d+$/i.test(t)) return false; // sheet grid A4-B9 / B1-A12
  if (/^\d{1,2}-[A-Z0-9]/i.test(t)) return false; // 01-CPU / 5---12V
  if (/^\d+(?:\.\d+)?-\d+(?:\.\d+)?[A-Za-z]+$/.test(t)) return false; // 8-24V
  if (/^(?:PWR|POWER|VCC|VDD)[-_]/i.test(t)) return false; // Power-0V8-1V1-1V8-3V3
  if ((t.match(/(?:^|-)\d+(?:\.\d+)?V(?=\d|-|$)/gi) || []).length >= 2) return false;
  if (/^[A-Z]{1,3}\d+$/.test(t) && /^P\d{3}$/i.test(t)) return false; // BGA/connector pin P112
  if (/^IO[A-Z]?\d/i.test(t)) return false;
  if (/^[A-Z]{2}\d{2}$/.test(t) && !/^(?:SS|SK|SD|US|DW|1N|2N)\d{1,2}[A-Z]?$/.test(t)) return false; // 4-char grid vs SS34
  if (/^[A-Z]\d{2}[A-Z]$/.test(t) && !/^(?:US|SS|SK|SD)\d[A-Z]$/.test(t)) return false;
  if (/^\d[A-Z]\d{1,2}$/.test(t)) return false; // 1E17 / 1N11
  if (/^\d+[A-Za-z]+$/.test(t)) return false; // 16MB / 47KR / 12PIN
  if (/\/\d+P$/i.test(t) || /^\d+PIN$/i.test(t)) return false;
  if ((t.match(/\//g) || []).length > 1) return false;
  if (!/^[A-Za-z0-9][A-Za-z0-9./+,#-]*$/.test(t)) return false;
  // Reject pin-function labels like GPIO0/BOOT0, TF/IO42, P212/EXTAL.
  if (t.includes("/")) {
    const segments = t.split("/");
    if (segments.some((seg) => PIN_LABEL_RE.test(seg) || NET_PIN_RE.test(seg) || /^P[A-Z]?\d+/i.test(seg))) {
      return false;
    }
  }
  // Electrical values that start with digits: 4.7K, 10k, 4R7, 10uF, 10uH, 100nF.
  if (/^\d/.test(t)) {
    if (/^\d+(?:\.\d+)?[A-Za-z]?$/.test(t)) return false;
    if (/^\d+[pnumkKmMrRgG]\d+[A-Za-z]?$/.test(t)) return false;
    if (/^\d+(?:\.\d+)?(?:[pnumkKMmGg]?[fFhHvVaAwW]|Hz|kHz|MHz|mm)$/.test(t)) return false;
  }
  return true;
}

function buildPdfLines(items: PdfTextItem[]): PdfLine[] {
  const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x);
  const rows: Array<{ y: number; items: PdfTextItem[] }> = [];
  for (const item of sorted) {
    let row = rows.find((entry) => Math.abs(entry.y - item.y) <= 2.5);
    if (!row) {
      row = { y: item.y, items: [] };
      rows.push(row);
    }
    row.items.push(item);
  }
  // Same baseline but far-apart items belong to different schematic columns/notes.
  // Split each row into local x-clusters (gap <= 24pt) so ref/value pairs stay together
  // while unrelated pin labels / notes do not mark the line as one long prose block.
  const lines: PdfLine[] = [];
  for (const row of rows) {
    row.items.sort((a, b) => a.x - b.x);
    let cluster: PdfTextItem[] = [];
    let prevEnd = 0;
    const flush = (): void => {
      if (cluster.length === 0) return;
      const text = cluster.map((item) => item.str).join(" ");
      lines.push({
        id: lines.length,
        y: row.y,
        items: cluster,
        text,
        prose: /[\u3400-\u9fff]/.test(text) || text.length > 80,
      });
      cluster = [];
    };
    for (const item of row.items) {
      const gap = item.x - prevEnd;
      if (cluster.length > 0 && gap > 24) flush();
      cluster.push(item);
      prevEnd = item.x + item.width;
    }
    flush();
  }
  return lines;
}

function lineTokens(line: PdfLine): PdfLineToken[] {
  const out: PdfLineToken[] = [];
  for (const item of line.items) {
    const parts = item.str.split(/\s+/).filter(Boolean);
    if (parts.length <= 1) {
      if (parts.length === 1) {
        out.push({
          text: parts[0],
          x: item.x,
          y: item.y,
          width: item.width,
          lineId: line.id,
          line,
          sourceText: item.str, order: item.order,
          indexInSource: 0,
        });
      }
      continue;
    }
    const totalChars = parts.reduce((sum, part) => sum + part.length, 0) || 1;
    let offset = 0;
    parts.forEach((part, partIndex) => {
      const ratio = offset / totalChars;
      out.push({
        text: part,
        x: item.x + ratio * item.width,
        y: item.y,
        width: (part.length / totalChars) * item.width,
        lineId: line.id,
        line,
        sourceText: item.str, order: item.order,
        indexInSource: partIndex,
      });
      offset += part.length + 1;
    });
  }
  return out;
}

function stripPdfToken(raw: string): string {
  return raw.replace(/^[.,;:()[\]{}"'/+-]+|[.,;:()[\]{}"'/+-]+$/g, "");
}

function normalizePartKey(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

interface PdfTokenCount {
  value: string;
  count: number;
  refs?: string[];
}

interface MpnsResult {
  mpns: PdfTokenCount[];
  lcscCodes: PdfTokenCount[];
}

const MPN_REF_PREFIXES = new Set(["U", "IC", "LDO", "Q", "D", "J", "CN", "CON", "SW", "X", "Y", "F", "LED", "USB", "USBC", "H", "XTAL", "K", "S", "FB", "TP"]);

function designatorPrefix(ref: string): string {
  const match = ref.match(/^[A-Z]+/);
  return match ? match[0] : "";
}

function nearestDesignator(token: PdfLineToken, refs: PdfLineToken[], preferNonPassive: boolean): string | null {
  let best: { ref: string; cost: number } | null = null;
  for (const ref of refs) {
    const base = ref.text.toUpperCase().replace(/\.\d+$/, "");
    if (preferNonPassive && !MPN_REF_PREFIXES.has(designatorPrefix(base))) continue;
    const dx = Math.abs(ref.x - token.x);
    const dy = Math.abs(ref.y - token.y);
    const cost = dx + dy * 0.6;
    if (cost > 420) continue;
    if (!best || cost < best.cost) best = { ref: base, cost };
  }
  return best?.ref ?? null;
}

async function extractPdfPages(filePath: string): Promise<PdfPageData[]> {
  const buffer = fs.readFileSync(filePath);
  const pdfjs = await loadPdfJs();
  const doc = await pdfjs
    .getDocument({
      data: new Uint8Array(buffer),
      useWorkerFetch: false,
      isEvalSupported: false,
      useSystemFonts: false,
      disableFontFace: true,
    })
    .promise;
  const pages: PdfPageData[] = [];
  try {
    // EDA Pro writes a component index (including exports spelling it
    // "Componentt"). Use only bookmark titles, never PDF actions or scripts.
    const outline = await doc.getOutline?.().catch(() => null);
    const group = outline?.find(node => /^(?:components?t?|元件|器件)$/i.test(node.title));
    const refs = new Set(group?.items.flatMap(family => family.items.map(leaf => baseDesignator(leaf.title))));
    for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber += 1) {
      const page = await doc.getPage(pageNumber);
      const viewport = page.getViewport({ scale: 1 });
      const content = await page.getTextContent();
      const items: PdfTextItem[] = [];
      for (const raw of content.items) {
        if (!raw || typeof raw.str !== "string") continue;
        const str = raw.str.replace(/\s+/g, " ").trim();
        if (!str) continue;
        const transform = Array.isArray(raw.transform) ? (raw.transform as number[]) : [1, 0, 0, 1, 0, 0];
        const x = Number.isFinite(transform[4]) ? transform[4] : 0;
        const y = Number.isFinite(transform[5]) ? transform[5] : 0;
        const height = Math.abs(Number(transform[3]) || Number(raw.height) || 10);
        const width = Number.isFinite(Number(raw.width)) ? Number(raw.width) : 0;
        items.push({ str, x, y, width, height, order: items.length });
      }
      const indexed = refs.size && items.some(item => refs.has(baseDesignator(item.str)));
      pages.push({ items, componentRefs: indexed ? refs : undefined, width: viewport.width, height: viewport.height });
      page.cleanup?.();
    }
  } finally {
    await doc.destroy?.();
  }
  return pages;
}

function baseDesignator(s: string): string {
  return s.toUpperCase().replace(/\.\d+$/, "");
}

const CHIP_LABEL = /^(?:[RCL]_?)?(0201|0402|0603|0805|1206|1210|1812|2010|2512)$/i;
const PART_ATTRIBUTE = /^(?:X[578][RS]|C0G|NP0|±?\d+(?:\.\d+)?(?:%|V|mW|ppm))$/i;

/** EDA Pro emits each symbol's text together in drawing order, even when
 * adjacent symbols are closer on the rendered page. Limit the search to one
 * symbol and stop at any unrelated text. Other PDF writers use geometry. */
function symbolLabel(page: PdfPageData, ref: PdfTextItem) {
  if (!page.componentRefs?.has(baseDesignator(ref.str))) return;
  let pkg: string | undefined;
  // Some symbol libraries print package, ref, value (sometimes with a rating
  // between ref and value). The package can sit one grid column to the side
  // and still follow the previous symbol's value.
  const leading = page.items[ref.order - 1];
  if (leading && CHIP_LABEL.test(leading.str) &&
      Math.hypot(leading.x - ref.x, leading.y - ref.y) <= 45) {
    const before = page.items[ref.order - 2];
    const ownedByPreviousValue = !!before && passiveValueCapabilities(before.str).length > 0 &&
      Math.hypot(leading.x - before.x, leading.y - before.y) <= Math.max(20, 3 * before.height) &&
      Math.hypot(leading.x - before.x, leading.y - before.y) <= Math.hypot(leading.x - ref.x, leading.y - ref.y);
    if (!ownedByPreviousValue) pkg = leading.str.match(CHIP_LABEL)?.[1];
  }
  for (let offset = 1; offset <= 5; offset++) {
    const next = page.items[ref.order + offset];
    if (!next || Math.abs(next.x - ref.x) > 160 || Math.abs(next.y - ref.y) > 460) return;
    if (page.componentRefs.has(baseDesignator(next.str))) return;
    const chip = next.str.match(CHIP_LABEL);
    if (chip) { pkg = chip[1]; continue; }
    if (PART_ATTRIBUTE.test(next.str) || PACKAGE_RE.test(next.str)) continue;
    // Other libraries print ref, value, package. Ignore a leading package
    // belonging to the following symbol, even on a crowded schematic.
    if (!pkg && passiveValueCapabilities(next.str).length) {
      const tail = page.items[next.order + 1], following = page.items[next.order + 2];
      if (tail && Math.hypot(tail.x - next.x, tail.y - next.y) <= Math.max(20, 3 * next.height) &&
          !(following && page.componentRefs.has(baseDesignator(following.str)) &&
            Math.hypot(tail.x - following.x, tail.y - following.y) < Math.hypot(tail.x - next.x, tail.y - next.y))) {
        pkg = tail.str.match(CHIP_LABEL)?.[1];
      }
    }
    return { label: next, pkg };
  }
}

function indexedModel(raw: string): boolean {
  if (isDesignatorToken(raw)) return false;
  if (/^(?:[A-Z]{1,2}\d{2}|(?:SS[TR]X|DDR|PWM|LED|DQ|SDA|SD|SCL|VDD|VCC|GPIO)\d*[_+-].*|SMD,.*|\dV\d.*)$/i.test(raw) && !/^(?:SS|SK|SD|US|DW)\d/i.test(raw)) return false;
  if (looksLikePartToken(raw)) return true;
  if (raw.length < 4 || raw.length > 54 || !/[A-Z]/i.test(raw) || !/\d/.test(raw)) return false;
  if (PIN_NET_RE.test(raw) || PIN_LABEL_RE.test(raw) || VALUE_LIKE_RE.test(raw) || PACKAGE_RE.test(raw)) return false;
  if (/^(?:NC\b|DNP\b|USB\d*[_+-]|VCC|VDD|GND|GPIO|\d+(?:\.\d+)?(?:V|A|W|[kKmMΩ])\b)/i.test(raw)) return false;
  if (/_/.test(raw) && !/(?:SOP|QFN|BGA|SOT|DIP|PIN|USB|FPC|CONN)/i.test(raw)) return false;
  if (passiveValueCapabilities(raw).length || /^[\d.]+(?:pin|[pP]|mm|mil)$/i.test(raw)) return false;
  return /^(?=.*[a-z]{2}|.*\d[a-z]\d)[a-z0-9][a-z0-9 +_()[\].,:#=/-]*$/i.test(raw);
}

function extractPdfTokens(pages: PdfPageData[]): MpnsResult {
  const mpnMap = new Map<string, { display: string; refs: Set<string>; unref: number; order: number }>();
  const lcscMap = new Map<string, { refs: Set<string>; unref: number }>();
  let order = 0;

  for (const page of pages) {
    const lines = buildPdfLines(page.items);
    const tokens: PdfLineToken[] = lines.flatMap((line) => lineTokens(line));
    const indexed = page.componentRefs;
    const designators = tokens.filter(token => indexed
      ? indexed.has(baseDesignator(token.text)) && token.text === token.sourceText && /[A-Za-z]/.test(token.text)
      : !token.line.prose && isDesignatorToken(token.text));
    const labels = new Map<number, string>();
    const assigned = new Set<string>();
    if (indexed) {
      for (const token of designators) {
        const ref = baseDesignator(token.text);
        if (/^(?:TP|MH|FID|MARK|LOGO|QR)\d+$/.test(ref)) continue;
        const pair = symbolLabel(page, page.items[token.order]);
        if (!pair || !indexedModel(pair.label.str)) continue;
        if (/^H\d+$/.test(ref) && (!/^[A-Za-z0-9]/.test(pair.label.str) ||
          !looksLikePartToken(pair.label.str) || /^[A-Za-z]{2,}\d{1,2}$/.test(pair.label.str))) continue;
        if (/^[RCL]\d+$/.test(ref) && !looksLikePartToken(pair.label.str)) continue;
        labels.set(pair.label.order, ref);
        assigned.add(ref);
      }
    }
    for (const token of tokens) {
      const bound = labels.get(token.order);
      if (bound && token.indexInSource !== 0) continue;
      const raw = bound ? page.items[token.order].str : stripPdfToken(token.text);
      if (!raw) continue;
      if (!bound && /^[+-]/.test(token.text)) continue;
      if (indexed?.has(baseDesignator(raw)) || CHIP_LABEL.test(raw)) continue;
      if (/^C[1-9]\d{3,8}$/i.test(raw)) {
        const code = raw.toUpperCase();
        const entry = lcscMap.get(code) ?? { refs: new Set<string>(), unref: 0 };
        if (bound) entry.refs.add(bound);
        else entry.unref += 1;
        lcscMap.set(code, entry);
        continue;
      }
      if (!bound && (token.line.prose || !looksLikePartToken(raw))) continue;
      let baseRef = bound;
      if (!baseRef && indexed) {
        // Reversed labels are also used. Avoid reusing a ref for a pin name or
        // a second occurrence of the model in a note.
        const next = page.items[token.order + 1];
        const ref = next && baseDesignator(next.str);
        if (!ref || !indexed.has(ref) || assigned.has(ref) || !MPN_REF_PREFIXES.has(designatorPrefix(ref))) continue;
        if (Math.hypot(next.x - token.x, next.y - token.y) > 110) continue;
        baseRef = ref;
        assigned.add(ref);
      }
      const key = normalizePartKey(raw);
      if (!key) continue;
      let entry = mpnMap.get(key);
      if (!entry) {
        entry = { display: raw, refs: new Set<string>(), unref: 0, order: order++ };
        mpnMap.set(key, entry);
      } else if (raw.length > entry.display.length && /[-/]/.test(raw)) {
        entry.display = raw;
      }
      baseRef ??= nearestDesignator(token, designators, true) ?? nearestDesignator(token, designators, false) ?? undefined;
      if (baseRef) entry.refs.add(baseRef);
      else entry.unref += 1;
    }
  }

  // Symbol names often appear next to the full MPN (e.g. "PY32F403" + "PY32F403R1DT6",
  // "USBLC6" + "USBLC6-2SC6"). Drop strict prefix/suffix fragments when the longer token exists.
  const entries = [...mpnMap.entries()].sort((a, b) => b[0].length - a[0].length);
  const kept: Array<[string, { display: string; refs: Set<string>; unref: number; order: number }]> = [];
  for (const [key, entry] of entries) {
    const fragmentOfLonger = kept.some(
      ([longerKey, longer]) => longerKey !== key && (longerKey.startsWith(key) || longerKey.endsWith(key)) &&
        [...entry.refs].every(ref => longer.refs.has(ref)),
    );
    if (fragmentOfLonger && key.length >= 4) continue;
    kept.push([key, entry]);
  }
  // Drop dense BGA/ball-grid families like GC114..GC199 (alpha prefix + numeric tail,
  // >= 8 distinct members in one project). Real part families normally carry suffixes
  // or appear as a handful of variants.
  const familyCounts = new Map<string, number>();
  for (const [key] of kept) {
    if (/^[A-Za-z]+\d+$/.test(key)) {
      const prefix = (key.match(/^[A-Za-z]+/) || [""])[0];
      familyCounts.set(prefix, (familyCounts.get(prefix) ?? 0) + 1);
    }
  }
  const filteredKept = kept.filter(([key]) => {
    if (!/^[A-Za-z]+\d+$/.test(key)) return true;
    const prefix = (key.match(/^[A-Za-z]+/) || [""])[0];
    return (familyCounts.get(prefix) ?? 0) < 8;
  });
  filteredKept.sort((a, b) => a[1].order - b[1].order);
  const mpns: PdfTokenCount[] = filteredKept.map(([, entry]) => {
    const refs = [...entry.refs];
    const count = refs.length > 0 ? refs.length + entry.unref : Math.max(1, entry.unref);
    return { value: entry.display, count, ...(refs.length ? { refs } : {}) };
  });
  const lcscCodes: PdfTokenCount[] = [...lcscMap].map(([value, entry]) => ({
    value, count: entry.refs.size + entry.unref, refs: [...entry.refs],
  }));
  return { mpns, lcscCodes };
}

function normalizePdfPassiveValue(raw: string): string | null {
  let t = raw.trim().replace(/^[,(（]+|[),）;；:：]+$/g, "").replace(/[µμ]/g, "u");
  if (!t) return null;
  if (/^\d+(?:\.\d+)?pF~\d+(?:\.\d+)?pF$/i.test(t)) return `${t}`;
  // Keep the leading electrical value, dropping voltage / tolerance suffixes ("10uF/16V" -> "10uF").
  const leading = t.split(/[\s,，;；()（）]+/)[0] ?? t;
  t = leading.split("±")[0] ?? leading;
  t = t.split("/")[0] ?? t;
  t = stripPdfToken(t);
  if (!t) return null;
  return t;
}

type PdfPassiveKind = "resistor" | "capacitor" | "inductor" | "crystal";

interface PdfValueCapability {
  kind: PdfPassiveKind;
  display: string;
  valueKey: string;
  numeric: number;
}

function passiveValueCapabilities(raw: string): PdfValueCapability[] {
  const display = normalizePdfPassiveValue(raw);
  if (!display) return [];
  const out: PdfValueCapability[] = [];

  if (/^\d+(?:\.\d+)?(?:MHz|kHz|Hz)$/i.test(display)) {
    const num = Number(display.replace(/k?Hz|MHz/i, "")) || 0;
    const unit = /MHz/i.test(display) ? 1e6 : /kHz/i.test(display) ? 1e3 : 1;
    out.push({ kind: "crystal", display, valueKey: `crystal:${num * unit}`, numeric: num * unit });
  }

  const resistorForm =
    display === "0" ||
    /[Ωω]|ohm|欧/i.test(display) ||
    /^\d+(?:\.\d+)?[kKmMrRgG]$/.test(display) ||
    /^\d+[rRkKmMgG]\d+$/.test(display) ||
    /^\d*[rR]\d+$/.test(display);
  if (resistorForm) {
    const ohms = parseResistanceOhms(display);
    if (ohms != null) out.push({ kind: "resistor", display, valueKey: `resistor:${ohms}`, numeric: ohms });
  }

  const capExplicit = /[fF]$/.test(display);
  const capShorthand = /^\d+[pnu]\d+$/i.test(display) || /^\d+(?:\.\d+)?[pnu]$/i.test(display);
  const capRange = /^\d+(?:\.\d+)?pF~\d+(?:\.\d+)?pF$/i.test(display);
  if (capExplicit || capShorthand || capRange) {
    const farads = parseCapacitanceFarads(display);
    if (farads != null) {
      out.push({
        kind: "capacitor",
        display,
        valueKey: capRange ? `capRange:${display.toLowerCase()}` : `capacitor:${farads}`,
        numeric: farads,
      });
    }
  }

  const indExplicit = /[hH]$/.test(display);
  const indShorthand = /^\d+[pnu]\d+$/i.test(display);
  if (indExplicit || indShorthand) {
    const henries = parseInductanceHenries(display);
    if (henries != null) out.push({ kind: "inductor", display, valueKey: `inductor:${henries}`, numeric: henries });
  }
  return out;
}

interface PdfPassiveGroup {
  category: string;
  packageName: string;
  value: string;
  label: string;
  explicitPackage: boolean;
  packageReason?: string;
  query: string;
  refs: string[];
}

function classifyPdfPassive(kind: PdfPassiveKind, value: string, defaultChip: string): { category: string; packageName: string; query: string } {
  if (kind === "resistor") {
    if (/m[Ωω]/.test(value)) {
      return {
        category: "电流采样电阻/分流器",
        packageName: "2512",
        query: `电流采样电阻/分流器 2512 ${value}`,
      };
    }
    return { category: "贴片电阻", packageName: defaultChip, query: `贴片电阻 ${defaultChip} ${value}` };
  }
  if (kind === "capacitor") {
    if (/^\d+(?:\.\d+)?pF~\d+(?:\.\d+)?pF$/i.test(value)) {
      return { category: "可调电容", packageName: "SMD", query: `贴片 可调电容 ${value}` };
    }
    const farads = parseCapacitanceFarads(value) ?? 0;
    if (farads >= 47e-6) return { category: "电容", packageName: "", query: `电容 ${value}` };
    const packageName = defaultChip;
    return {
      category: "贴片电容(MLCC)",
      packageName,
      query: `贴片电容(MLCC) ${packageName} ${value}`,
    };
  }
  if (kind === "inductor") {
    return { category: "功率电感", packageName: "SMD", query: `功率电感 ${value}` };
  }
  return { category: "无源晶振", packageName: "", query: `无源晶振 ${value}` };
}

function refKindFromPrefix(prefix: string): PdfPassiveKind | null {
  if (prefix === "R" || prefix === "RN" || prefix === "RA" || prefix === "RV") return "resistor";
  if (prefix === "C") return "capacitor";
  if (prefix === "L") return "inductor";
  if (prefix === "X" || prefix === "Y" || prefix === "XTAL") return "crystal";
  return null;
}

/** Rectangular/square Hungarian algorithm (min-cost assignment), returns row -> column. */
function minCostAssignment(cost: number[][]): number[] {
  const n = cost.length;
  if (n === 0) return [];
  const m = cost[0]?.length ?? 0;
  if (m === 0) return new Array<number>(n).fill(-1);
  const u = new Array<number>(n + 1).fill(0);
  const v = new Array<number>(m + 1).fill(0);
  const p = new Array<number>(m + 1).fill(0);
  const way = new Array<number>(m + 1).fill(0);
  for (let i = 1; i <= n; i += 1) {
    p[0] = i;
    let j0 = 0;
    const minv = new Array<number>(m + 1).fill(Number.POSITIVE_INFINITY);
    const used = new Array<boolean>(m + 1).fill(false);
    do {
      used[j0] = true;
      const i0 = p[j0];
      let delta = Number.POSITIVE_INFINITY;
      let j1 = 0;
      for (let j = 1; j <= m; j += 1) {
        if (used[j]) continue;
        const cur = cost[i0 - 1][j - 1] - u[i0] - v[j];
        if (cur < minv[j]) {
          minv[j] = cur;
          way[j] = j0;
        }
        if (minv[j] < delta) {
          delta = minv[j];
          j1 = j;
        }
      }
      for (let j = 0; j <= m; j += 1) {
        if (used[j]) {
          u[p[j]] += delta;
          v[j] -= delta;
        } else {
          minv[j] -= delta;
        }
      }
      j0 = j1;
    } while (p[j0] !== 0);
    do {
      const j1 = way[j0];
      p[j0] = p[j1];
      j0 = j1;
    } while (j0 !== 0);
  }
  const assignment = new Array<number>(n).fill(-1);
  for (let j = 1; j <= m; j += 1) {
    if (p[j] > 0 && p[j] <= n) assignment[p[j] - 1] = j - 1;
  }
  return assignment;
}

function packageEstimator(pages: PdfPageData[], preferredChip?: string) {
  const explicit = new Map<string, Map<string, number>>();
  const votes = (key: string, size: string) => {
    const counts = explicit.get(key) ?? new Map<string, number>();
    counts.set(size, (counts.get(size) ?? 0) + 1);
    explicit.set(key, counts);
  };
  const consensus = (key: string) => {
    const counts = [...(explicit.get(key) ?? [])].sort((a, b) => b[1] - a[1]);
    const total = counts.reduce((sum, [, n]) => sum + n, 0);
    if (!counts.length || counts[0][1] < 2) return;
    // Same-kind/value evidence needs a 2:1 majority; a board-wide fallback
    // mixes component kinds and still needs a 3:1 majority.
    if (key === "board" ? counts[0][1] * 4 >= total * 3 : counts[0][1] * 3 >= total * 2) return counts[0][0];
  };
  let totalRefs = 0, digitalPins = 0, labels = 0;
  for (const [pageNo, page] of pages.entries()) {
    labels += page.items.length;
    for (const item of page.items) {
      if (/(?:DDR[2345]?|\bDQ\d|HDMI|PCIE|MIPI|USB3|EMMC|SDRAM|\bBGA\d)/i.test(item.str)) digitalPins++;
      if (!/^[RC]\d+$/.test(item.str) || CHIP_LABEL.test(item.str)) continue;
      totalRefs++;
      const pair = symbolLabel(page, item);
      if (!pair?.pkg) continue;
      const kind = item.str.startsWith("R") ? "resistor" : "capacitor";
      const value = passiveValueCapabilities(pair.label.str).find(c => c.kind === kind);
      if (!value) continue;
      for (const key of [value.valueKey, pageNo + ":" + kind, kind, "board"]) votes(key, pair.pkg);
    }
  }
  // A high count of passives alone also occurs in power supplies. Require
  // high-speed bus labels or dense pin labelling before assuming miniaturization.
  const dense = totalRefs >= 40 && (digitalPins >= 4 || (totalRefs >= 80 && labels >= totalRefs * 13));
  return (cap: PdfValueCapability, pageNo: number): [string, string] => {
    if (preferredChip && /^(?:0201|0402|0603|0805|1206)$/.test(preferredChip)) return [preferredChip, "导入时指定"];
    const same = consensus(cap.valueKey);
    if (same) return [same, "同值器件标注一致"];
    const local = consensus(pageNo + ":" + cap.kind) ?? consensus(cap.kind);
    const size = local ?? consensus("board");
    const base = size ?? (dense ? "0402" : "0603");
    if (cap.kind === "capacitor" && cap.numeric < 47e-6) {
      if (cap.numeric >= 20e-6 && Number(base) < 805) return ["0805", "大容量贴片电容经验值"];
      if (cap.numeric > 2.2001e-6 && Number(base) < 603) return ["0603", "贴片电容容量估算"];
    }
    return [base, local ? "同类元件的常用封装" : size ? "全板常用封装" : dense ? "数字信号与引脚密度估算" : "普通贴片阻容默认值"];
  };
}

function extractPdfPassiveGroups(pages: PdfPageData[], preferredChip?: string): PdfPassiveGroup[] {
  const estimate = packageEstimator(pages, preferredChip);
  interface RefToken {
    ref: string;
    labelOrder?: number;
    pkg?: string;
    kind: PdfPassiveKind;
    x: number;
    y: number;
    lineId: number;
  }
  interface ValueToken {
    order: number;
    cap: PdfValueCapability;
    x: number;
    y: number;
    lineId: number;
  }
  const groups = new Map<string, PdfPassiveGroup>();
  const used = new Set<string>();

  for (const [pageNo, page] of pages.entries()) {
    const lines = buildPdfLines(page.items);
    const tokens: PdfLineToken[] = lines.flatMap((line) => lineTokens(line));
    const refs: RefToken[] = [];
    const values: ValueToken[] = [];
    const labels = new Map<number, string>();
    // Register owners before examining any values. Visual sorting may put
    // a value above its designator even though the PDF draws the ref first.
    for (const item of page.items) {
      const pair = symbolLabel(page, item);
      if (pair) labels.set(pair.label.order, baseDesignator(item.str));
    }

    for (const token of tokens) {
      const upper = token.text.toUpperCase();
      const refMatch = upper.match(/^(RN|RA|RV|R|C|L|XTAL|X|Y)(\d+)$/);
      if (!refMatch && page.componentRefs?.has(upper) && /^[A-Z_]+\d+$/.test(upper)) {
        // Custom designators such as CV9, GLR28 and PC10 need both a
        // component bookmark and an adjacent, unambiguous electrical unit.
        const pair = symbolLabel(page, page.items[token.order]);
        const caps = pair && passiveValueCapabilities(pair.label.str);
        if (pair && caps?.length === 1 && /(?:Ω|ohm|[pnum][FH]|[kM]Hz|^\d+(?:\.\d+)?[kKR]$)/i.test(pair.label.str)) {
          refs.push({ ref: upper, kind: caps[0].kind, x: token.x, y: token.y, lineId: token.lineId,
            labelOrder: pair.label.order, pkg: pair.pkg });
          continue;
        }
      }
      if (
        refMatch &&
        !token.text.includes(".") &&
        !(/^[RCL]$/.test(refMatch[1]) && /^(?:0201|0402|0603|0805|1206|1210|1812|2010|2512)$/.test(refMatch[2]))
      ) {
        const kind = refKindFromPrefix(refMatch[1]);
        if (kind) {
          if (page.componentRefs && !page.componentRefs.has(upper)) continue;
          const pair = symbolLabel(page, page.items[token.order]);
          if (pair && /^(?:NC|DNP|DNI|DNF|不贴)(?:$|[ /_-])/i.test(pair.label.str)) continue;
          const labelOrder = pair?.label.order;
          refs.push({ ref: upper, kind, x: token.x, y: token.y, lineId: token.lineId, labelOrder, pkg: pair?.pkg });
          continue;
        }
      }
      // Values embedded in free-text notes ("Diff 100Ω ±10%", "GPIO3_D4_d 1R2")
      // are not component value labels; only accept multi-token values when every
      // preceding token is a designator/footprint column (e.g. "R61 2.2Ω").
      if ((token.indexInSource ?? 0) > 0) {
        const parts = (token.sourceText ?? "").split(/\s+/).filter(Boolean);
        const before = parts.slice(0, token.indexInSource ?? 0);
        const tableContext = before.every(
          (part) =>
            isDesignatorToken(part) ||
            PACKAGE_RE.test(part) ||
            /^[RCLD]?(?:0201|0402|0603|0805|1206|1210|1812|2010|2512)$/i.test(part),
        );
        if (!tableContext) continue;
      }
      let raw = token.text;
      if (token.indexInSource === 0 && /^\d+(?:\.\d+)?\s+(?:[kMm]?(?:Ω|ohms?)|[pnum]?[FH]|[kM]?Hz)(?:$|[ /±])/i.test(token.sourceText ?? "")) {
        raw = token.sourceText!.replace(/^(\d+(?:\.\d+)?)\s+/, "$1");
      }
      if (CHIP_LABEL.test(raw) || PACKAGE_RE.test(raw)) continue;
      const caps = passiveValueCapabilities(raw);
      // Bare numbers are also pin labels. Only admit them after a confirmed resistor ref.
      if (/^\d+(?:\.\d+)?$/.test(raw) && raw !== "0" && /^R\d+$/.test(labels.get(token.order) ?? "")) {
        const numeric = Number(raw);
        caps.push({ kind: "resistor", display: raw + "Ω", valueKey: "resistor:" + numeric, numeric });
      }
      for (const cap of caps) {
        values.push({ order: token.order, cap, x: token.x, y: token.y, lineId: token.lineId });
      }
    }

    // Build candidate edges (same kind, spatially close) and solve a minimum-cost
    // one-to-one assignment per connected component. This avoids the classic "shifted
    // resistor array" failure where greedy nearest leaves the last ref unmatched.
    const MAX_COST = 60;
    const BIG = 1e6;
    const edgeCosts = new Map<string, number>();
    const adjacency = new Map<number, number[]>();
    const addEdge = (a: number, b: number): void => {
      const list = adjacency.get(a) ?? [];
      if (!list.includes(b)) list.push(b);
      adjacency.set(a, list);
    };
    for (let ri = 0; ri < refs.length; ri += 1) {
      const ref = refs[ri];
      for (let vi = 0; vi < values.length; vi += 1) {
        const value = values[vi];
        if (value.cap.kind !== ref.kind) continue;
        const owner = labels.get(value.order);
        if (owner && owner !== ref.ref) continue;
        const dx = Math.abs(value.x - ref.x);
        const dy = Math.abs(value.y - ref.y);
        let cost: number;
        if (ref.labelOrder === value.order) {
          cost = 0;
        } else if (Math.abs(value.y - ref.y) <= 1.5) {
          // Same baseline even when a wide table-column gap split the line clusters.
          cost = dx * 0.5 + dy * 0.2 + (value.x + 1 >= ref.x ? 0 : 2);
        } else {
          // Prefer a value printed on the same baseline (e.g. BOM table row "R49  22Ω")
          // over nearby signal annotations like "GPIO3_D4_d 1R2" on the line above.
          // In tightly packed symbol arrays the value normally sits just below its
          // reference; penalize a candidate above the reference so the row above's
          // value does not steal the next designator.
          const abovePenalty = value.y > ref.y + 1 ? 4 : 0;
          cost = dx * 1.15 + dy * 0.85 + 6 + abovePenalty;
        }
        if (cost > MAX_COST || (page.componentRefs && cost > 36)) continue;
        edgeCosts.set(`${ri}:${vi}`, cost);
        addEdge(ri, refs.length + vi);
        addEdge(refs.length + vi, ri);
      }
    }

    const visitedNodes = new Set<number>();
    const components: Array<{ refIndexes: number[]; valueIndexes: number[] }> = [];
    for (const node of adjacency.keys()) {
      if (visitedNodes.has(node)) continue;
      const stack = [node];
      const refIndexes: number[] = [];
      const valueIndexes: number[] = [];
      while (stack.length > 0) {
        const current = stack.pop() as number;
        if (visitedNodes.has(current)) continue;
        visitedNodes.add(current);
        if (current < refs.length) refIndexes.push(current);
        else valueIndexes.push(current - refs.length);
        for (const next of adjacency.get(current) ?? []) {
          if (!visitedNodes.has(next)) stack.push(next);
        }
      }
      if (refIndexes.length > 0 && valueIndexes.length > 0) {
        components.push({ refIndexes, valueIndexes });
      }
    }

    for (const component of components) {
      const rList = component.refIndexes;
      const vList = component.valueIndexes;
      // Leave each ref an unmatched option. A missing label must not force a
      // chain of otherwise unrelated assignments in a densely packed array.
      const matrix = rList.map(() => [...vList.map(() => BIG), ...rList.map(() => MAX_COST + 1)]);
      for (let a = 0; a < rList.length; a += 1) {
        for (let b = 0; b < vList.length; b += 1) {
          const cost = edgeCosts.get(`${rList[a]}:${vList[b]}`);
          if (cost != null) matrix[a][b] = cost;
        }
      }
      const assignment = minCostAssignment(matrix);
      for (let a = 0; a < rList.length; a += 1) {
        const b = assignment[a];
        if (b == null || b >= vList.length) continue;
        const cost = edgeCosts.get(`${rList[a]}:${vList[b]}`);
        if (cost == null) continue;
        const ref = refs[rList[a]];
        const value = values[vList[b]];
        if (used.has(ref.ref)) continue;
        used.add(ref.ref);
        const raw = page.items[value.order].str;
        const display = /\d\s*(?:V\b|%)/i.test(raw) && raw.startsWith(value.cap.display) ? raw : value.cap.display;
        const [chip, reason] = estimate(value.cap, pageNo);
        const cls = classifyPdfPassive(value.cap.kind, value.cap.display, chip);
        const pkg = ref.labelOrder === value.order ? ref.pkg : undefined;
        const key = [value.cap.valueKey, pkg, pkg || cls.packageName, display === value.cap.display ? "" : display].join("|");
        let group = groups.get(key);
        if (!group) {
          group = {
            ...cls,
            ...(pkg ? {
              category: value.cap.kind === "capacitor" ? "贴片电容(MLCC)" : cls.category,
              packageName: pkg,
              query: buildBomLookupQuery({ refs: ref.ref, packageName: pkg, value: display }) ?? cls.query,
            } : {}),
            explicitPackage: !!pkg,
            packageReason: cls.packageName === chip ? reason : undefined,
            value: display,
            label: display,
            refs: [],
          };
          groups.set(key, group);
        }
        if (!group.refs.includes(ref.ref)) group.refs.push(ref.ref);
      }
    }
  }
  return [...groups.values()];
}

export async function parseSchematicPdf(inputPath: string, preferredChip?: string): Promise<ParsedSource> {
  const resolved = path.resolve(inputPath);
  if (!fs.existsSync(resolved)) throw new Error(`原理图 PDF 不存在：${resolved}`);
  if (!resolved.toLowerCase().endsWith(".pdf")) throw new Error(`不是 PDF 原理图文件：${resolved}`);
  const pages = await extractPdfPages(resolved);
  const { mpns, lcscCodes } = extractPdfTokens(pages);
  const passiveGroups = extractPdfPassiveGroups(pages, preferredChip);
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
    const qty = Math.max(1, mpn.count);
    add("pdf", mpn.value, (id) => ({
      id,
      refs: mpn.refs?.length ? mpn.refs.join(",") : mpn.value,
      refsShort: mpn.refs?.length ? `${mpn.refs[0]} 等 ${mpn.refs.length} 颗` : undefined,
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
    const qty = Math.max(1, code.count);
    add("pdf-lcsc", code.value, (id) => ({
      id,
      refs: code.refs?.length ? code.refs.join(",") : code.value,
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
    add("pdf-passive", `${group.category}-${group.value}${group.explicitPackage ? "-" + group.packageName : ""}`, (id) => ({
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
      origParts: [
        { brand: "", mpn: "", lcsc: "", qtyPerBoard: qty, ...(group.packageName ? { package: group.packageName } : {}) },
      ],
      origValue: group.label,
      origNote: `PDF 原理图 · ${group.label} ×${qty}（${group.refs.join("、")}）。${group.explicitPackage ? "图中标注封装 " + group.packageName : "封装按 " + (group.packageName || "常见规格") + " 估算" + (group.packageReason ? "（" + group.packageReason + "）" : "")}，请核对封装、耐压和精度。`,
      origQuery: group.query,
      decision: "undecided",
      candidates: [],
      sourceType: "schematic",
      tags: [group.explicitPackage ? "图中标注封装" : "阻容估算"],
    }));
  }
  const warnings = [
    `PDF 原理图已解析 ${pages.length} 页文本，提取 ${mpns.length} 个候选型号、${lcscCodes.length} 个立创编号、${passiveGroups.length} 组阻容感/晶振（共 ${passiveGroups.reduce((n, g) => n + g.refs.length, 0)} 颗，按器件索引、文本顺序和坐标配对）。`,
    "未标明封装的器件按常见规格估价。请核对位号、数量、封装、耐压和容差，查价结果仅作初估。",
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
