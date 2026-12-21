/**
 * Component-family hints for imported BOM rows.
 *
 * BOM exports often only carry reference designators, footprints and plain values
 * (`R3, R5 | R_0603 | 10k`) instead of MPN/LCSC codes. These helpers derive a
 * conservative component family + chip package token from those fields so price
 * lookups can filter out obviously wrong hits (e.g. a capacitor matching "10k"
 * inside its LCSC model string).
 */

export type ComponentKind =
  | "resistor"
  | "capacitor"
  | "inductor"
  | "crystal"
  | "diode"
  | "led"
  | "connector"
  | "switch"
  | "fuse"
  | "ic"
  | "unknown";

const CHIP_PACKAGE_RE = /(^|[^0-9])(0201|0402|0603|0805|1206|1210|1812|2010|2512)(?![0-9])/i;

// Footprints from KiCad / 立创EDA often look like
//   SOT-23-5_L3.0-W1.7-P0.95-LS2.8-BL
//   LQFP-144_20.0x20.0x0.5p
//   D_SOD-323 / R_0603_1608Metric / C0201_2 / F0805 / LED0402-RD
// Extract the package token LCSC uses in its item package field.
const PACKAGE_HINT_PATTERNS: RegExp[] = [
  /\b(SOT-?23(?:-[0-9]+)?|SOT-?223(?:-[0-9]+)?|SOT-?89(?:-[0-9]+)?|TO-?252(?:-[0-9]+)?|TO-?220(?:-[0-9]+)?|TO-?263(?:-[0-9]+)?|TO-?92(?:[A-Z]?)?)\b/i,
  /\b(SOD-?(?:123|323|523|723|882|923|128|80))\b/i,
  /\b(LQFP-?[0-9]+|TQFP-?[0-9]+|QFP-?[0-9]+|QFN-?[0-9]+(?:-[A-Z0-9]+)?|WQFN-?[0-9]+|DFN-?[0-9]+(?:-[A-Z0-9]+)?|WSON-?[0-9]+|USON-?[0-9]+|SON-?[0-9]+|TSSOP-?[0-9]+|SSOP-?[0-9]+|MSOP-?[0-9]+|SOP-?[0-9]+|SOIC-?[0-9]+|DIP-?[0-9]+)\b/i,
  /\b(HC-49S(?:-SMD)?|HC-49US(?:-SMD)?)\b/i,
  /(?:^|_)(3225|2520|2016|3215|5032)(?:-|_|[A-Z]|$)/i,
];

function normalizePackageText(raw: string): string {
  return String(raw ?? "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, "")
    .replace(/_/g, "-");
}

export function footprintPackageHint(packageName: string): string | undefined {
  const raw = String(packageName ?? "");
  if (!raw.trim()) return undefined;
  const crystalCode = raw.match(/(?:crystal|osc|xtal).*?(?:_|-)(\d{4})(?=-|_|$)/i);
  if (crystalCode) return crystalCode[1];
  const crystal = raw.match(/(?:CRYSTAL|OSC|XTAL).*?L(\d\.\d+)-W(\d\.\d+)/i);
  if (crystal) return [crystal[1], crystal[2]].map(mm => Math.round(Number(mm) * 10)).join("");
  const chip = raw.match(CHIP_PACKAGE_RE);
  if (chip) return chip[2];
  const normalized = normalizePackageText(raw);
  for (const pattern of PACKAGE_HINT_PATTERNS) {
    const match = raw.match(pattern) ?? normalized.match(pattern);
    if (match) {
      const token = (match[1] || match[2] || "").toUpperCase().replace(/_/g, "-");
      if (token.endsWith("-SMD") && token.startsWith("HC-49")) return token; // HC-49S-SMD
      return token;
    }
  }
  return undefined;
}

function firstRefPrefix(refs: string): string {
  const first = refs
    .split(/[,\s，、]+/)
    .map((part) => part.trim())
    .find(Boolean);
  return first ? first.toUpperCase().replace(/[0-9.].*$/, "") : "";
}

function kindFromFootprint(packageName: string): ComponentKind {
  const fp = String(packageName ?? "").toLowerCase();
  if (/^r(?=\d{4}(?:$|[-_]))|^(r_|resistor|res_|rc_)/.test(fp)) return "resistor";
  if (/^c(?=\d{4}(?:$|[-_]))|^(c_|cap_|capacitor|ceramic)/.test(fp)) return "capacitor";
  if (/inductor|^l_|^l\d{4}(?:$|[-_])/.test(fp)) return "inductor";
  if (/crystal|oscillator|resonator/.test(fp)) return "crystal";
  if (/^led\d{4}|^led_|led[-_]/.test(fp)) return "led";
  if (/^(d_|diode)/.test(fp) || /sod[-_]|sma[-_]|smb[-_]|smc[-_]/.test(fp)) return "diode";
  if (/fuse|polyfuse/.test(fp)) return "fuse";
  if (/(^|_)sw[-_]|switch|button|tact/.test(fp)) return "switch";
  if (/connector|^(conn|pinsocket|pinheader|receptacle|wafer|usb_)/.test(fp)) return "connector";
  return "unknown";
}

function kindFromRefs(refs: string): ComponentKind {
  const prefix = firstRefPrefix(refs);
  if (!prefix) return "unknown";
  if (["R", "RN", "RA", "RV"].includes(prefix)) return "resistor";
  if (prefix === "C") return "capacitor";
  if (prefix === "L") return "inductor";
  if (["Y", "X", "XTAL"].includes(prefix)) return "crystal";
  if (prefix === "LED") return "led";
  if (["D", "Z", "TVS", "ESD"].includes(prefix)) return "diode";
  if (["F", "FU"].includes(prefix)) return "fuse";
  if (["SW", "S", "KEY", "BTN"].includes(prefix)) return "switch";
  if (["J", "CN", "CON", "P", "HDR", "USB", "CONN"].includes(prefix)) return "connector";
  if (["U", "IC", "LDO", "DC", "REG", "MOD", "MCU"].includes(prefix)) return "ic";
  return "unknown";
}

function resistanceMultiplier(unit: string): number | null {
  switch (unit) {
    case "r":
    case "R":
      return 1;
    case "k":
    case "K":
      return 1e3;
    case "m":
      return 1e-3;
    case "M":
      return 1e6;
    case "g":
    case "G":
      return 1e9;
    default:
      return null;
  }
}

/**
 * Leading electrical value token, dropping tolerance / voltage / dielectric / packaging
 * metadata that BOM columns often append: `10kΩ ±1%` -> `10kΩ`, `10uF/16V` -> `10uF`,
 * `100nF 50V X7R` -> `100nF`, `4.7uH ±20%` -> `4.7uH`.
 */
function leadingValueToken(raw: string): string {
  let s = String(raw ?? "").trim();
  if (!s) return "";
  s = s.replace(/[µμ]/g, "u").replace(/[Ωω]/g, "Ω");
  s = s.replace(/^(\d+(?:\.\d+)?)\s+((?:[pnumkmg]?\s*(?:Ω|ohms?|F|H|Hz)|[kmgR]))(?=$|[\s±/,(])/i,
    (_, n, u) => n + u.replace(/\s/g, ""));
  s = s.split(/[\s,，;；()（）]+/)[0] ?? "";
  s = s.split("/")[0] ?? "";
  s = s.split("±")[0] ?? "";
  s = s.split("~")[0] ?? "";
  return s.trim();
}

/** Parse resistor shorthand (`10k`, `5.1k`, `100R`, `4R7`, `10kΩ`, `10kΩ ±1%`, …) to ohms. */
export function parseResistanceOhms(raw: string): number | null {
  let s = leadingValueToken(raw).replace(/\s+/g, "");
  if (!s) return null;
  s = s.replace(/[Ωω]/gi, "").replace(/欧姆?/g, "").replace(/ohms?$/i, "");
  if (!s) return null;
  const rkm = s.match(/^(\d+)([rRkKmMgG])(\d+)$/);
  if (rkm) {
    const mult = resistanceMultiplier(rkm[2]);
    const num = Number(`${rkm[1]}.${rkm[3]}`);
    return mult != null && Number.isFinite(num) ? num * mult : null;
  }
  const decimalR = s.match(/^(\d*)[rR](\d*)$/);
  if (decimalR && (decimalR[1] || decimalR[2])) {
    const num = Number(`${decimalR[1] || "0"}.${decimalR[2] || "0"}`);
    return Number.isFinite(num) ? num : null;
  }
  const simple = s.match(/^(\d+(?:\.\d+)?)([rRkKmMgG])?$/);
  if (!simple) return null;
  const base = Number(simple[1]);
  if (!Number.isFinite(base)) return null;
  const unit = simple[2];
  if (!unit) return base;
  const mult = resistanceMultiplier(unit);
  return mult != null ? base * mult : null;
}

function prefixedMultiplier(prefix: string): number | null {
  switch (prefix) {
    case "p":
      return 1e-12;
    case "n":
      return 1e-9;
    case "u":
      return 1e-6;
    case "m":
      return 1e-3;
    default:
      return null;
  }
}

/** Parse capacitor values (`100nF`, `1uf`, `18pf`, `4n7`, `10uF/16V`, …) to farads. */
export function parseCapacitanceFarads(raw: string): number | null {
  let s = leadingValueToken(raw).toLowerCase().replace(/\s+/g, "");
  if (!s) return null;
  const hasF = s.endsWith("f");
  if (hasF) s = s.slice(0, -1);
  const rkm = s.match(/^(\d+)([pnum])(\d+)$/);
  if (rkm) {
    const mult = prefixedMultiplier(rkm[2]);
    const num = Number(`${rkm[1]}.${rkm[3]}`);
    return mult != null && Number.isFinite(num) ? num * mult : null;
  }
  const simple = s.match(/^(\d+(?:\.\d+)?)([pnum])?$/);
  if (!simple) return null;
  if (!hasF && !simple[2]) return null;
  // Bare "10m" is milli-ohm shorthand, not 10 mF; require an explicit F for m-prefix.
  if (!hasF && simple[2] === "m") return null;
  const base = Number(simple[1]);
  if (!Number.isFinite(base)) return null;
  const mult = simple[2] ? prefixedMultiplier(simple[2]) : 1;
  return mult != null ? base * mult : null;
}

/** Parse inductor values (`10uH`, `4u7`, `100nH`, `10uH ±20%`, …) to henries. */
export function parseInductanceHenries(raw: string): number | null {
  let s = leadingValueToken(raw).toLowerCase().replace(/\s+/g, "");
  if (!s) return null;
  const hasH = s.endsWith("h");
  if (hasH) s = s.slice(0, -1);
  const rkm = s.match(/^(\d+)([pnum])(\d+)$/);
  if (rkm) {
    const mult = prefixedMultiplier(rkm[2]);
    const num = Number(`${rkm[1]}.${rkm[3]}`);
    return mult != null && Number.isFinite(num) ? num * mult : null;
  }
  const simple = s.match(/^(\d+(?:\.\d+)?)([pnum])?$/);
  if (!simple) return null;
  if (!hasH && !/^[pnu]$/.test(simple[2] ?? "")) return null;
  const base = Number(simple[1]);
  if (!Number.isFinite(base)) return null;
  const mult = simple[2] ? prefixedMultiplier(simple[2]) : 1;
  return mult != null ? base * mult : null;
}

function kindFromValue(value: string): ComponentKind {
  const t = leadingValueToken(value).replace(/\s+/g, "");
  if (!t) return "unknown";
  // Explicit unit / RKM shorthand: 10uF / 4n7 / 10uH / 10k / 4R7 / 1MΩ / 100R.
  if (/^\d+(?:\.\d+)?[pnum]?f$/i.test(t) || /^\d+[pnum]\d+$/i.test(t)) return "capacitor";
  if (/^\d+(?:\.\d+)?[pnum]?h$/i.test(t) || /^\d+[pnum]\d+h$/i.test(t)) return "inductor";
  if (/[Ωω]|ohm|欧/i.test(t)) return "resistor";
  if (/^\d+(?:\.\d+)?[rRkKmMgG]\d*$/i.test(t) || /^\d*[rR]\d+$/i.test(t)) return "resistor";
  return "unknown";
}

export function inferComponentKind(refs: string, packageName: string, value: string): ComponentKind {
  // EDA libraries reuse identical chip land patterns across R/C/L.
  const fromRef = kindFromRefs(refs);
  if (["resistor", "capacitor", "inductor", "crystal"].includes(fromRef) && parseByKind(fromRef, value) != null) {
    return fromRef;
  }
  const fromFootprint = kindFromFootprint(packageName);
  if (fromFootprint !== "unknown") return fromFootprint;
  if ((fromRef === "ic" || fromRef === "unknown") && /[Ωω]|\d[pnum][FH]$/i.test(value)) return kindFromValue(value);
  if (fromRef === "unknown" && parseByKind("crystal", value) != null && /^(?:XTAL|CRYSTAL)/i.test(refs)) return "crystal";
  if (fromRef !== "unknown") return fromRef;
  return kindFromValue(value);
}

const KIND_CATEGORY_RE: Partial<Record<ComponentKind, RegExp>> = {
  resistor: /电阻|分流器|resistor/i,
  capacitor: /电容|capacitor/i,
  inductor: /电感|磁珠|inductor|ferrite|bead/i,
  crystal: /晶振|振荡器|crystal|oscillator|resonator/i,
  diode: /二极管|TVS|ESD|整流|肖特基|快恢复|diode|rectifier|schottky|zener/i,
  led: /发光二极管|LED/i,
  connector: /连接器|端子|排针|排母|胶壳|线对板|插座|插头|针座|connector|header|socket|terminal/i,
  switch: /开关|按键|switch|button|tact/i,
  fuse: /保险丝|熔断|fuse|pptc/i,
};

export function categoryMatchesKind(category: string, kind: ComponentKind): boolean {
  if (kind === "unknown") return true;
  const cat = String(category ?? "");
  // "发光二极管/LED" is an LED, never a generic diode; "线性稳压器(LDO)" is an IC.
  if (kind === "diode") {
    if (/发光二极管|LED/i.test(cat)) return false;
    if (/稳压器|LDO|线性稳压|开关电源|DC-DC|voltage regulator|LDO/i.test(cat)) return false;
    if (/transistor|BJT|MOSFET/i.test(cat)) return false;
  }
  const re = KIND_CATEGORY_RE[kind];
  return !re || re.test(cat);
}

export function packageMatchesHint(packageName: string, packageHint: string | undefined): boolean {
  const token = normalizePackageText(packageHint ?? "");
  if (!token) return true;
  const pkg = normalizePackageText(packageName ?? "");
  if (!pkg) return false;
  if (/^\d{4}$/.test(token)) return pkg.split(/\D+/).includes(token);
  // A package must match a whole family and pin count (SOP-8 is not SSOP-8).
  const normalized = pkg.replace(/-/g, "");
  const hint = token.replace(/-/g, "");
  return normalized.split(/[^A-Z0-9]+/).includes(hint);
}

const SPEC_FIELD_LABELS: Partial<Record<ComponentKind, string[]>> = {
  resistor: ["阻值", "电阻值", "标称阻值"],
  capacitor: ["容值", "电容值", "标称容值"],
  inductor: ["电感值", "电感量"],
  crystal: ["频率", "标称频率"],
};

export function parseByKind(kind: ComponentKind, value: string): number | null {
  if (kind === "resistor") return parseResistanceOhms(value);
  if (kind === "capacitor") return parseCapacitanceFarads(value);
  if (kind === "inductor") return parseInductanceHenries(value);
  if (kind === "crystal") {
    const m = leadingValueToken(value).match(/^(\d+(?:\.\d+)?)([kMG]?)Hz$/i);
    if (m) return Number(m[1]) * ({ k: 1e3, m: 1e6, g: 1e9 }[m[2].toLowerCase()] ?? 1);
  }
  return null;
}

function nearlyEqual(a: number, b: number): boolean {
  const scale = Math.max(Math.abs(a), Math.abs(b), 1e-18);
  return Math.abs(a - b) <= scale * 1e-6;
}

/** Select only numeric nominal fields, never a substring in a model or description. */
export function nominalFromSpecs(kind: ComponentKind, specs: Record<string, string>): number | null {
  const labels = SPEC_FIELD_LABELS[kind];
  if (!labels) return null;
  for (const [label, raw] of Object.entries(specs)) {
    if (!labels.some(entry => label === entry || label.startsWith(entry + "("))) continue;
    const value = parseByKind(kind, raw);
    if (value != null) return value;
  }
  return null;
}

export function specMatchesExpectedValue(
  kind: ComponentKind,
  expectedValue: string | undefined,
  specs: Record<string, string> | undefined,
): boolean {
  if (!expectedValue) return true;
  const expected = parseByKind(kind, expectedValue);
  if (expected == null) return true;
  const actual = nominalFromSpecs(kind, specs ?? {});
  if (actual == null || !nearlyEqual(actual, expected)) return false;
  const voltage = kind === "capacitor" && expectedValue.match(/(\d+(?:\.\d+)?)\s*V\b/i);
  if (voltage) {
    const rated = specs?.["额定电压"]?.match(/^(\d+(?:\.\d+)?)\s*(k?)V/i);
    if (!rated || Number(rated[1]) * (rated[2] ? 1000 : 1) < Number(voltage[1])) return false;
  }
  const current = kind === "inductor" && expectedValue.match(/(\d+(?:\.\d+)?)\s*(m?)A\b/i);
  if (current) {
    const rated = specs?.["额定电流"]?.match(/^(\d+(?:\.\d+)?)\s*(m?)A/i);
    const amps = (m: RegExpMatchArray) => Number(m[1]) * (m[2] ? 0.001 : 1);
    if (!rated || amps(rated) < amps(current)) return false;
  }
  const tolerance = expectedValue.match(/(\d+(?:\.\d+)?)\s*%/);
  if (tolerance) {
    const actualTolerance = specs?.["精度"]?.match(/^(?:±|\+\/-)?\s*(\d+(?:\.\d+)?)\s*%$/);
    if (!actualTolerance || Number(actualTolerance[1]) > Number(tolerance[1])) return false;
  }
  return true;
}

const CHIP_FOOTPRINT_RE = /^(r_|c_|res_|cap_)/i;

/** Conservative category label for display before/after lookup; unknown families stay 未分类. */
export function inferredBomCategory(kind: ComponentKind, packageName: string): string | undefined {
  const chip = CHIP_FOOTPRINT_RE.test(packageName) || Boolean(footprintPackageHint(packageName));
  if (kind === "resistor" && chip) return "贴片电阻";
  if (kind === "capacitor" && chip) return "贴片电容(MLCC)";
  if (kind === "crystal") return /^(?:OSC|XO|TCXO|VCXO)[-_]/i.test(packageName) ? "有源晶振" : "无源晶振";
  if (kind === "led") return "发光二极管/LED";
  return undefined;
}

/**
 * Build a lookup query from BOM context. Keeps model-like part numbers untouched
 * while adding type/package hints for passive values (`10k`, `100nF`, `24MHz`).
 */
function cleanPassiveLookupValue(kind: ComponentKind, raw: string): string {
  const value = String(raw ?? "").trim().replace(/[µμ]/g, "u").replace(/[Ωω]/g, "Ω");
  if (!value) return value;
  const head = leadingValueToken(value);
  if (!head) return value;
  if (kind === "resistor") {
    if (/^\d+(?:\.\d+)?$/.test(head)) return `${head}Ω`;
    if (/^\d+[rR]\d+$/.test(head)) return head.replace(/[rR]/, ".") + "Ω";
    return head;
  }
  if (kind === "capacitor") {
    const rkm = head.match(/^(\d+)([pnu])(\d+)$/i);
    if (rkm) return `${rkm[1]}.${rkm[3]}${rkm[2]}F`;
    if (/^\d+(?:\.\d+)?[pnu]$/i.test(head)) return `${head}F`;
    return head;
  }
  if (kind === "inductor") {
    const rkm = head.match(/^(\d+)([pnu])(\d+)$/i);
    if (rkm) return `${rkm[1]}.${rkm[3]}${rkm[2]}H`;
    if (/^\d+(?:\.\d+)?[pnu]$/i.test(head)) return `${head}H`;
    return head;
  }
  if (kind === "crystal") return head;
  return value;
}



/**
 * BOM lines that are mechanical/test/placeholder items rather than purchasable
 * electronic components. They stay visible in the review table, but should not
 * produce forced "wrong" LCSC matches (test points, screws, mounting holes, NC).
 */
export function isNonPurchasableBomLine(input: {
  refs?: string;
  value?: string;
  mpn?: string;
  lcsc?: string;
  packageName?: string;
}): boolean {
  const value = String(input.value ?? "").trim();
  const mpn = String(input.mpn ?? "").trim();
  const lcsc = String(input.lcsc ?? "").trim();
  if (/^(?:DNP|DNI|DNF|不贴|空贴|不焊接?|不安装|免贴)(?:$|[\s/_-])/i.test(value)) return true;
  if (/^NC(?:$|[ /_-](?=\d))|(?:^|[ (/（])(?:NC|DNP|DNI|DNF|不贴)[)）]?$/i.test(value)) return true;
  if (/^C[1-9]\d{0,9}$/i.test(lcsc)) return false;
  if (mpn && !/^(?:NC|DNP|DNI|NF|TEST[-_ ]?POINT|测试点|焊盘)$/i.test(mpn)) return false;
  if (/^(?:NC|DNP|DNI|NF|不贴|空贴|不焊接?|不安装|免贴)$/i.test(value)) return true;
  if (/(?:二维码|安装孔|定位孔|测试点|螺丝|螺母|铜柱|焊接?盘)/.test(value)) return true;
  if (/(?:^|[\s_/])(?:test[-\s]?point|fiducial|mounting[-\s]?hole|standoff)(?:$|[\s_/0-9])/i.test(value)) return true;
  if (/^\s*(?:logo|mark点?|qr\s*code)\b/i.test(value) || /^二维码/.test(value)) return true;
  const refs = String(input.refs ?? "")
    .split(/[,\s，、;；]+/)
    .map((r) => r.trim())
    .filter(Boolean);
  const every = (re: RegExp): boolean => refs.length > 0 && refs.every((r) => re.test(r));
  if (every(/^(?:TP|MH|FID|MARK|QR|LOGO)\d+$/i)) return true;
  if (every(/^SCREW\d+$/i)) return true;
  if (every(/^H\d+$/i) && /(?:螺丝|安装孔|定位孔|mount|hole|standoff|铜柱)/i.test(value)) return true;
  return false;
}

/**
 * Extract model-number-like tokens from a lookup query (e.g. "SOT-23 ME6217C33M5G"
 * -> ["ME6217C33M5G"]). Used to reject package-only hits and try an exact model
 * lookup before falling back to a broad web search.
 */
export function modelTokensFromQuery(query: string): string[] {
  const out: string[] = [];
  for (const raw of String(query ?? "").split(/[\s,，;；]+/)) {
    const t = raw.trim().replace(/^[("\[]+|[)"\]]+$/g, "");
    if (t.length < 5 || t.length > 48) continue;
    if (/[\u3400-\u9fff]/.test(t)) continue;
    if (!/[A-Za-z]{2,}/.test(t) || !/\d/.test(t)) continue;
    if (/^(?:0201|0402|0603|0805|1206|1210|1812|2010|2512)$/.test(t)) continue;
    if (/^(?:SOT|SOD|SOP|SOIC|TSSOP|SSOP|MSOP|QFN|DFN|LQFP|TQFP|BGA|DIP|TO|DO|SMA|SMB|SMC|SMD)[-_]?\d/i.test(t)) continue;
    if (/^\d+(?:\.\d+)?(?:[pnumkKMGg]?(?:Ω|ohm|F|H|V|A|W|Hz|kHz|MHz|mm|cm|mil|%)|PIN|PINS|P)$/i.test(t)) continue;
    if (/^\d+(?:\.\d+)?[A-Za-z]*[Ωω]/.test(t) || /@/.test(t)) continue;
    if (/^\d+[A-Za-z]$/.test(t)) continue;
    if (/^\d/.test(t) && /[()]/.test(t)) continue;
    out.push(t);
  }
  return out;
}

export function buildBomLookupQuery(input: {
  refs?: string;
  packageName?: string;
  value?: string;
}): string | undefined {
  const value = String(input.value ?? "").trim();
  if (!value) return undefined;
  const packageName = String(input.packageName ?? "");
  const kind = inferComponentKind(input.refs ?? "", packageName, value);
  const packageHint = footprintPackageHint(packageName);
  const chip = CHIP_FOOTPRINT_RE.test(packageName) || Boolean(packageHint);
  const labels: Partial<Record<ComponentKind, string>> = {
    resistor: chip ? "贴片电阻" : "电阻",
    capacitor: chip ? "贴片电容" : "电容",
    inductor: chip ? "贴片电感" : "电感",
    crystal: inferredBomCategory("crystal",packageName) || "无源晶振",
    diode: "二极管",
    led: "发光二极管",
    connector: "连接器",
    switch: "开关",
    fuse: "保险丝",
  };
  const label = labels[kind] ?? "";
  const lookupValue =
    kind === "resistor" || kind === "capacitor" || kind === "inductor" || kind === "crystal"
      ? cleanPassiveLookupValue(kind, value)
      : value;
  return [label, packageHint, lookupValue].filter(Boolean).join(" ");
}
