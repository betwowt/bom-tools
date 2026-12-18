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

export function footprintPackageHint(packageName: string): string | undefined {
  const match = String(packageName ?? "").match(CHIP_PACKAGE_RE);
  return match ? match[2] : undefined;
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
  if (/^(r_|resistor|res_|rc_)/.test(fp)) return "resistor";
  if (/^(c_|cap_|capacitor|ceramic)/.test(fp)) return "capacitor";
  if (/inductor|^l_/.test(fp)) return "inductor";
  if (/crystal|oscillator|resonator/.test(fp)) return "crystal";
  if (/^led_|led[-_]/.test(fp)) return "led";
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

/** Parse resistor shorthand (`10k`, `5.1k`, `100R`, `4R7`, `10kΩ`, …) to ohms. */
export function parseResistanceOhms(raw: string): number | null {
  let s = String(raw ?? "").trim().replace(/[µμ]/g, "u").replace(/\s+/g, "");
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

/** Parse capacitor values (`100nF`, `1uf`, `18pf`, `4n7`, …) to farads. */
export function parseCapacitanceFarads(raw: string): number | null {
  const s = String(raw ?? "").trim().toLowerCase().replace(/[µμ]/g, "u").replace(/\s+/g, "");
  if (!s) return null;
  const rkm = s.match(/^(\d+)([pnum])(\d+)f?$/);
  if (rkm) {
    const mult = prefixedMultiplier(rkm[2]);
    const num = Number(`${rkm[1]}.${rkm[3]}`);
    return mult != null && Number.isFinite(num) ? num * mult : null;
  }
  const simple = s.match(/^(\d+(?:\.\d+)?)([pnum])?f?$/);
  if (!simple) return null;
  if (!simple[2] && !s.endsWith("f")) return null;
  const base = Number(simple[1]);
  if (!Number.isFinite(base)) return null;
  const mult = simple[2] ? prefixedMultiplier(simple[2]) : 1;
  return mult != null ? base * mult : null;
}

/** Parse inductor values (`10uH`, `4u7`, `100nH`, …) to henries. */
export function parseInductanceHenries(raw: string): number | null {
  const s = String(raw ?? "").trim().toLowerCase().replace(/[µμ]/g, "u").replace(/\s+/g, "");
  if (!s) return null;
  const rkm = s.match(/^(\d+)([pnum])(\d+)h?$/);
  if (rkm) {
    const mult = prefixedMultiplier(rkm[2]);
    const num = Number(`${rkm[1]}.${rkm[3]}`);
    return mult != null && Number.isFinite(num) ? num * mult : null;
  }
  const simple = s.match(/^(\d+(?:\.\d+)?)([pnum])?h?$/);
  if (!simple) return null;
  if (!simple[2] && !s.endsWith("h")) return null;
  const base = Number(simple[1]);
  if (!Number.isFinite(base)) return null;
  const mult = simple[2] ? prefixedMultiplier(simple[2]) : 1;
  return mult != null ? base * mult : null;
}

function kindFromValue(value: string): ComponentKind {
  if (parseCapacitanceFarads(value) != null) return "capacitor";
  if (parseInductanceHenries(value) != null) return "inductor";
  if (parseResistanceOhms(value) != null) return "resistor";
  return "unknown";
}

export function inferComponentKind(refs: string, packageName: string, value: string): ComponentKind {
  const fromFootprint = kindFromFootprint(packageName);
  if (fromFootprint !== "unknown") return fromFootprint;
  const fromRef = kindFromRefs(refs);
  if (fromRef !== "unknown") return fromRef;
  return kindFromValue(value);
}

const KIND_CATEGORY_RE: Partial<Record<ComponentKind, RegExp>> = {
  resistor: /电阻|分流器/,
  capacitor: /电容/,
  inductor: /电感|磁珠/,
  crystal: /晶振|振荡器/,
  diode: /二极管|TVS|ESD|整流|稳压/i,
  led: /发光二极管|LED/i,
  connector: /连接器|端子|排针|排母|胶壳|线对板|插座|插头|针座/,
  switch: /开关|按键/,
  fuse: /保险丝|熔断/,
};

export function categoryMatchesKind(category: string, kind: ComponentKind): boolean {
  const re = KIND_CATEGORY_RE[kind];
  return !re || re.test(String(category ?? ""));
}

export function packageMatchesHint(packageName: string, packageHint: string | undefined): boolean {
  const token = String(packageHint ?? "").trim().toUpperCase();
  if (!token) return true;
  return String(packageName ?? "").toUpperCase().replace(/\s+/g, "").includes(token);
}

const SPEC_FIELD_LABELS: Partial<Record<ComponentKind, string[]>> = {
  resistor: ["阻值", "电阻值", "标称阻值"],
  capacitor: ["容值", "电容值", "标称容值"],
  inductor: ["电感值", "电感量"],
};

function parseByKind(kind: ComponentKind, value: string): number | null {
  if (kind === "resistor") return parseResistanceOhms(value);
  if (kind === "capacitor") return parseCapacitanceFarads(value);
  if (kind === "inductor") return parseInductanceHenries(value);
  return null;
}

function nearlyEqual(a: number, b: number): boolean {
  const scale = Math.max(Math.abs(a), Math.abs(b), 1e-18);
  return Math.abs(a - b) <= scale * 1e-6;
}

/** When specs carry 阻值/容值/电感值, reject a part whose nominal value differs from the BOM value. */
export function specMatchesExpectedValue(
  kind: ComponentKind,
  expectedValue: string | undefined,
  specs: Record<string, string> | undefined,
): boolean {
  const labels = SPEC_FIELD_LABELS[kind];
  if (!labels || !expectedValue?.trim() || !specs) return true;
  const expected = parseByKind(kind, expectedValue);
  if (expected == null) return true;
  let sawComparable = false;
  for (const [label, raw] of Object.entries(specs)) {
    if (!labels.some((entry) => label === entry || label.startsWith(entry))) continue;
    const actual = parseByKind(kind, String(raw ?? ""));
    if (actual == null) continue;
    sawComparable = true;
    if (nearlyEqual(actual, expected)) return true;
  }
  return !sawComparable;
}

const CHIP_FOOTPRINT_RE = /^(r_|c_|res_|cap_)/i;

/** Conservative category label for display before/after lookup; unknown families stay 未分类. */
export function inferredBomCategory(kind: ComponentKind, packageName: string): string | undefined {
  const chip = CHIP_FOOTPRINT_RE.test(packageName) || Boolean(footprintPackageHint(packageName));
  if (kind === "resistor" && chip) return "贴片电阻";
  if (kind === "capacitor" && chip) return "贴片电容(MLCC)";
  if (kind === "crystal") return "无源晶振";
  if (kind === "led") return "发光二极管/LED";
  return undefined;
}

/**
 * Build a lookup query from BOM context. Keeps model-like part numbers untouched
 * while adding type/package hints for passive values (`10k`, `100nF`, `24MHz`).
 */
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
    inductor: "电感",
    crystal: "无源晶振",
    led: "发光二极管",
    connector: "连接器",
    switch: "开关",
    fuse: "保险丝",
  };
  const label = labels[kind] ?? "";
  return [label, packageHint, value].filter(Boolean).join(" ");
}
