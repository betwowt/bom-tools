import type {
  Candidate,
  CommonPart,
  Decision,
  Level,
  Origin,
  PartRef,
  PriceSource,
  ReviewItem,
} from "./types";

export function isPassiveReviewItem(item: ReviewItem): boolean {
  if (/电流采样电阻|分流器/.test(item.category)) return false;
  return /贴片电阻|贴片电容|固态电容|可调电容|发光二极管|测试点|保险丝/.test(item.category);
}

export function replacementKindLabel(levels: Level[]): string {
  if (levels.includes("L0")) return "同型号换品牌";
  if (levels.includes("L1")) return "同规格直换";
  if (levels.includes("L2")) return "改封装/核焊盘";
  if (levels.includes("L3")) return "改电路";
  if (levels.includes("L4")) return "改固件/驱动";
  if (levels.includes("L5")) return "结构核样";
  return "替代建议";
}

export function lcscHref(lcsc: string): string {
  const code = lcsc.split("/")[0].trim();
  // 国内用户统一跳转立创商城中文站搜索（不要跳到 jlcpcb.com 全球站）
  return code
    ? `https://so.szlcsc.com/global.html?k=${encodeURIComponent(code)}`
    : "https://www.szlcsc.com/";
}

export function unitPrice(src: PriceSource | undefined, demand: number): number | null {
  if (!src) return null;
  if (src.tiers && src.tiers.length > 0) {
    let unit = src.tiers[0].price;
    for (const tier of src.tiers) {
      if (demand >= tier.min) unit = tier.price;
    }
    return unit;
  }
  return src.unit ?? null;
}

export function partsCostPerBoard(parts: PartRef[], boardQty: number): number | null {
  let total = 0;
  let priced = 0;
  for (const part of parts) {
    const demand = Math.max(1, part.qtyPerBoard * boardQty);
    const unit = unitPrice(part.price, demand);
    if (unit == null) continue;
    total += unit * part.qtyPerBoard;
    priced += 1;
  }
  return priced > 0 ? total : null;
}

export function activeCandidate(item: ReviewItem): Candidate | undefined {
  if (item.candidates.length === 0) return undefined;
  return item.candidates.find((c) => c.id === item.selectedCandidateId) ?? item.candidates[0];
}

function normMaterial(value: string | undefined): string {
  return String(value ?? "")
    .trim()
    .toUpperCase()
    .replace(/[\s()（）_-]+/g, "");
}

/** 是否相对原物料实际发生变化（同型号同品牌同 LCSC 的基线项不算变更）。 */
export function hasMaterialChange(item: ReviewItem, cand?: Candidate): boolean {
  if (!cand) return false;
  const origBrand = normMaterial(item.origBrand);
  const candBrand = normMaterial(cand.brand);
  const origMpn = normMaterial(item.origMpn);
  const candMpn = normMaterial(cand.mpn);
  const origLcsc = normMaterial(item.origLcsc);
  const candLcsc = normMaterial(cand.lcsc);
  const sameKnownPart =
    (!!origMpn && origMpn === candMpn) || (!!origLcsc && origLcsc === candLcsc);
  if (sameKnownPart) {
    return Boolean(origBrand && candBrand && origBrand !== candBrand);
  }
  return !(origBrand === candBrand && origMpn === candMpn && origLcsc === candLcsc);
}

export interface Costs {
  orig: number | null;
  cand: number | null;
  save: number | null;
  pct: number | null;
}

export function itemCosts(item: ReviewItem, boardQty: number): Costs {
  const orig = partsCostPerBoard(item.origParts, boardQty);
  const c = activeCandidate(item);
  const cand = c ? partsCostPerBoard(c.parts, boardQty) : null;
  const save = orig != null && cand != null ? orig - cand : null;
  const pct = orig && orig > 0 && save != null ? save / orig : null;
  return { orig, cand, save, pct };
}

export function fmtMoney(value: number, digits = 4): string {
  const sign = value < 0 ? "-" : "";
  return `${sign}￥${Math.abs(value).toLocaleString("en-US", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })}`;
}

export function fmtMoney2(value: number): string {
  return fmtMoney(value, 2);
}

export function fmtPct(value: number, digits = 1): string {
  return `${(value * 100).toFixed(digits)}%`;
}

export function fmtStock(n: number): string {
  return n.toLocaleString("en-US");
}

export function lcscTokens(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(/[\/,，]/)
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
}

export function matchCommonPart(
  library: CommonPart[],
  item: ReviewItem,
  cand?: Candidate,
): CommonPart | undefined {
  const codes = new Set<string>([
    ...lcscTokens(item.origLcsc),
    ...(cand ? lcscTokens(cand.lcsc) : []),
  ]);
  if (codes.size === 0) return undefined;
  for (const cp of library) {
    const cpCodes = lcscTokens(cp.lcsc);
    if (cpCodes.some((code) => codes.has(code))) return cp;
  }
  return undefined;
}

export const LEVEL_TINY: Record<Level, string> = {
  L0: "品牌",
  L1: "同脚位",
  L2: "封装",
  L3: "电路",
  L4: "固件",
  L5: "结构",
};

export function levelTone(level: Level): "safe" | "warn" | "accent" | "muted" {
  if (level === "L0" || level === "L1") return "safe";
  if (level === "L2" || level === "L3") return "warn";
  if (level === "L4") return "accent";
  return "muted";
}

export function decisionBadgeClass(decision: Decision): string {
  switch (decision) {
    case "adopted_verified":
      return "badge tiny solid-success";
    case "adopted_pending":
      return "badge tiny solid-warn";
    case "suggested":
    case "undecided":
      return "badge tiny solid-accent";
    case "hold":
      return "badge tiny solid-muted";
    case "keep":
      return "badge tiny soft";
    default:
      return "badge tiny soft";
  }
}

export function isAdopted(decision: Decision): boolean {
  return decision === "adopted_pending" || decision === "adopted_verified";
}

export function originClass(origin: Origin): string {
  return `origin-tag ${origin}`;
}

export function origUnitPrice(item: ReviewItem, boardQty: number): number | null {
  const parts = item.origParts;
  if (parts.length === 0) return null;
  return unitPrice(parts[0].price, Math.max(1, parts[0].qtyPerBoard * boardQty));
}

export function candUnitSummary(cand: Candidate, boardQty: number): number | null {
  const first = cand.parts[0];
  if (!first) return null;
  return unitPrice(first.price, Math.max(1, first.qtyPerBoard * boardQty));
}
