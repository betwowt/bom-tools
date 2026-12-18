import {
  DEFAULT_STRATEGY_LABEL,
  type Candidate,
  type Level,
  type Origin,
  type ReviewItem,
  type StrategyChange,
  type StrategyRunStats,
} from "../src/types";
import { isPassiveReviewItem, unitPrice } from "../src/utils";

/* ------------------------------------------------------------------ */
/* Brand origin dictionary                                            */
/* ------------------------------------------------------------------ */

// "国产 / 海外"按品牌国籍判断，未追溯晶圆、封测或实际生产地。
const DOMESTIC_BRANDS: Record<string, true> = Object.fromEntries([
  "FOJAN(富捷)",
  "HRE(芯声)",
  "JIERR(捷而瑞)",
  "Milliohm(毫欧)",
  "UMW(友台半导体)",
  "AGMSEMI(芯控源)",
  "SUPSiC(国晶微半导体)",
  "MSKSEMI(美森科)",
  "YXC(扬兴晶振)",
  "hanxia(韩下)",
  "JS(钜硕电子)",
  "SHOU HAN(首韩)",
  "HANBO(汉博)",
  "AMASS(艾迈斯)",
  "CCTC(三环)",
  "HONOR(荣誉)",
  "FH(风华)",
  "Vollgo(沃进)",
  "LR(朗瑞)",
  "SEAWARD(思旺)",
  "Wuxi Maxinmicro(无锡明芯微)",
  "WCH(沁恒)",
  "XNRUSEMI(新锐)",
  "JSMSEMI(杰盛微)",
  "3PEAK(思瑞浦)",
  "HTCSEMI(海天芯)",
  "HF(宏发)",
  "ETA(钰泰)",
  "西安航天民芯",
  "SGMICRO(圣邦微)",
  "YONGYUTAI(永裕泰)",
  "SAMZO(三佐)",
  "FUET(福声科技)",
  "S&S(海旭)",
  "DEALON(德艺隆)",
  "众驰电子",
  "GUDIAN(固电)",
  "SOREDE(索瑞达)",
  "Sunlord(顺络)",
  "CHK(今凯)",
  "HKT(合科泰)",
  "Yunxing(云星)",
  "KENTO",
].map((b) => [b, true as const]));

const OVERSEAS_BRANDS: Record<string, true> = Object.fromEntries([
  "YAGEO(国巨)",
  "UNI-ROYAL(厚声)",
  "TI(德州仪器)",
  "SAMSUNG(三星)",
  "韩国韩荣",
  "ST(意法半导体)",
  "Winbond(华邦)",
  "MICROCHIP(美国微芯)",
  "MITSUMI(美上美)",
  "VISHAY(威世)",
  "SEI(Stackpole Electronics Inc.)",
  "SEHWA(韩国世华)",
].map((b) => [b, true as const]));

const ORIGIN_LABEL: Record<Origin, string> = {
  domestic: "国产",
  overseas: "海外",
  unknown: "归属未确认",
};

const OWN_STRATEGY_HITS: Record<string, true> = Object.fromEntries([
  "国产替代",
  "成本优化",
  "同脚位直换",
  "需改封装",
  "风险:库存不足",
  "策略待核",
].map((h) => [h, true as const]));

const PASSIVE_CATEGORY =
  /贴片电阻|贴片电容|电流采样电阻|功率电感|发光二极管|轻触开关|蜂鸣器/;

const STRATEGY_REASON_LABEL = `策略[${DEFAULT_STRATEGY_LABEL}]`;

export function inferBrandOrigin(brand: string): Origin {
  if (DOMESTIC_BRANDS[brand]) return "domestic";
  if (OVERSEAS_BRANDS[brand]) return "overseas";
  return "unknown";
}

/* ------------------------------------------------------------------ */
/* Replacement level heuristics (used when candidates have no level)  */
/* ------------------------------------------------------------------ */

function normalizeMpn(mpn: string): string {
  return (mpn || "")
    .toUpperCase()
    .replace(/\(.*?\)/g, "")
    .replace(/-(TP|S-JSM)$/g, "")
    .replace(/TR$/, "")
    .replace(/G4$/, "")
    .trim();
}

function normalizePackage(pkg: string): string {
  return (pkg || "").replace(/\s+/g, "").toUpperCase();
}

function packagesCompatible(a: string, b: string): boolean {
  const x = normalizePackage(a);
  const y = normalizePackage(b);
  if (!x || !y) return x === y;
  if (x === y) return true;
  if ((x === "TSOT-23-5" && y === "SOT-23-5") || (x === "SOT-23-5" && y === "TSOT-23-5")) return true;
  if ((x === "插件,P=2.5MM" && y === "插件,P=2.54MM") || (x === "插件,P=2.54MM" && y === "插件,P=2.5MM")) return true;
  return false;
}

function inferLevels(item: ReviewItem, reference: Candidate, cand: Candidate, index: number): Level[] {
  const noteText = `${item.note ?? ""} ${item.origNote ?? ""}`;
  if (/需改焊盘|改焊盘|需改封装/.test(noteText)) return ["L2"];
  if (index === 0) return [PASSIVE_CATEGORY.test(item.category) ? "L1" : "L0"];

  const mpn = normalizeMpn(cand.mpn);
  const refMpn = normalizeMpn(reference.mpn);
  if (/4脚|4P/i.test(noteText) && /-?2P\b|2脚|2P-/i.test(cand.mpn)) return ["L2"];
  if (!packagesCompatible(cand.package, reference.package)) return ["L2"];
  if (mpn && mpn === refMpn) return ["L0"];
  if (PASSIVE_CATEGORY.test(item.category)) return ["L1"];
  if (/连接器|针座|插座|FFC|FPC/.test(item.category)) return ["L2"];
  if (cand.checks.some((check) => check.status === "warn")) return [];
  return ["L1"];
}

function classifyLevels(item: ReviewItem): Level[][] {
  const reference = item.candidates[0];
  if (!reference) return [];
  const alreadyClassified = item.candidates.some((cand) => cand.levels.length > 0);
  if (alreadyClassified) return item.candidates.map((cand) => [...cand.levels]);
  return item.candidates.map((cand, index) => inferLevels(item, reference, cand, index));
}

/* ------------------------------------------------------------------ */
/* Cost / stock helpers                                               */
/* ------------------------------------------------------------------ */

function normalizePartQty(item: ReviewItem): void {
  for (const cand of item.candidates) {
    if (cand.parts.length === 1) cand.parts[0].qtyPerBoard = item.qty;
  }
}

function candidateCost(cand: Candidate, boardQty: number): number | null {
  if (!cand.parts.length) return null;
  let total = 0;
  let priced = 0;
  for (const part of cand.parts) {
    const qty = part.qtyPerBoard > 0 ? part.qtyPerBoard : 1;
    const price = unitPrice(part.price, Math.max(1, qty * boardQty));
    if (price == null) continue;
    total += price * qty;
    priced += 1;
  }
  return priced > 0 ? total : null;
}

function levelRisk(levels: Level[]): string | null {
  if (levels.includes("L2")) return "策略:需改封装/焊盘（见备注）";
  if (levels.includes("L3")) return "策略:需改电路（见备注）";
  if (levels.includes("L4")) return "策略:需改固件/驱动（见备注）";
  if (levels.includes("L5")) return "策略:结构核样（见备注）";
  return null;
}

function replacementNote(levels: Level[], isDirect: boolean): string | null {
  if (levels.includes("L2")) return "需改封装/焊盘，具体见评审备注";
  if (levels.includes("L3")) return "需改电路，具体见评审备注";
  if (levels.includes("L4")) return "需改固件/驱动，具体见评审备注";
  if (levels.includes("L5")) return "结构核样，具体见评审备注";
  if (!isDirect) return "关键规格待核验，未纳入直换";
  if (levels.includes("L0")) return "同型号替换品牌，无需改板";
  if (levels.includes("L1")) return "同脚位直换，无需改板";
  return null;
}

function stripStrategyRationale(rationale: string): string {
  const match = rationale.match(/｜策略(?:\[|未选：|：)/);
  return match && match.index != null ? rationale.slice(0, match.index) : rationale;
}

/* ------------------------------------------------------------------ */
/* Strategy runner                                                    */
/* ------------------------------------------------------------------ */

export interface RunStrategyOptions {
  /** Human-owned decisions keep their selected candidate. */
  lockedIds?: Set<string>;
  /** Skip R/C/LED/test-point/fuse items (default review scope). */
  ignorePassive?: boolean;
}

export interface RunStrategyResult {
  items: ReviewItem[];
  stats: StrategyRunStats;
  summary: string;
}

interface CandidateRow {
  cand: Candidate;
  origin: Origin;
  levels: Level[];
  direct: boolean;
  cost: number | null;
  enough: boolean;
  score: number;
}

/**
 * 默认策略：国产替代 + 成本 + 库存 + 直换优先。
 *
 * - 只更新候选分析字段与主建议，不改写人工 decision。
 * - 已有人工决策的物料组保留当前主候选。
 * - 结果可重复运行：相同输入得到相同主候选，不重复追加策略说明/风险/标签。
 */
export function runDefaultStrategy(
  sourceItems: ReviewItem[],
  boardQty: number,
  options: RunStrategyOptions = {},
): RunStrategyResult {
  const lockedIds = options.lockedIds ?? new Set<string>();
  const items = structuredClone(sourceItems);
  const changes: StrategyChange[] = [];
  const shortages: string[] = [];
  let costBeforePerBoard = 0;
  let costAfterPerBoard = 0;
  let lockedPreserved = 0;
  let processedCount = 0;
  let ignoredCount = 0;

  for (const item of items) {
    if (item.candidates.length === 0) continue;
    normalizePartQty(item);
    const current =
      item.candidates.find((cand) => cand.id === item.selectedCandidateId) ?? item.candidates[0];

    if (options.ignorePassive === true && isPassiveReviewItem(item)) {
      const currentCost = candidateCost(current, boardQty) ?? 0;
      costBeforePerBoard += currentCost;
      costAfterPerBoard += currentCost;
      ignoredCount += 1;
      continue;
    }
    processedCount += 1;

    const levelsList = classifyLevels(item);
    const need = item.qty * boardQty;

    const rows: CandidateRow[] = item.candidates.map((cand, index) => {
      const levels = levelsList[index] ?? [];
      const origin = inferBrandOrigin(cand.brand);
      const cost = candidateCost(cand, boardQty);
      return {
        cand,
        origin,
        levels,
        direct: levels.length > 0 && levels.every((level) => level === "L0" || level === "L1"),
        cost,
        enough: cand.stock >= need,
        score: 0,
      };
    });

    const rowById = new Map(rows.map((row) => [row.cand.id, row]));
    const currentRow = rowById.get(current.id) ?? rows[0];
    const currentCost = currentRow.cost;
    const costBeforeForItem = currentCost ?? 0;

    let pool = rows.filter((row) => row.direct);
    if (pool.length === 0) pool = rows;
    const enoughPool = pool.filter((row) => row.enough);
    const eligible = enoughPool.length > 0 ? enoughPool : pool;
    const maxCost = Math.max(...eligible.map((row) => row.cost ?? 0));
    const pricedCosts = eligible
      .map((row) => row.cost)
      .filter((cost): cost is number => cost != null);
    const minCost = pricedCosts.length > 0 ? Math.min(...pricedCosts) : null;

    for (const row of eligible) {
      const costScore =
        eligible.length === 1
          ? 50
          : row.cost == null || maxCost <= 0
            ? 0
            : 50 * Math.max(0, 1 - row.cost / maxCost);
      row.score =
        (row.origin === "domestic" ? 20 : 0) +
        costScore +
        (row.enough ? (row.cand.stock >= need * 1.2 ? 5 : 3) : -30) +
        (row.levels.includes("L0") ? 3 : row.levels.includes("L1") ? 1 : 0) +
        (row.cand.id === current.id ? 0.5 : 0);
    }

    const best = eligible.slice().sort((a, b) => b.score - a.score)[0];
    let chosen = currentRow;
    let changed = false;
    if (best && best.cand.id !== current.id) {
      const currentInEligible = eligible.find((row) => row.cand.id === current.id);
      const improvement = currentInEligible ? best.score - currentInEligible.score : Infinity;
      if (improvement >= 2) {
        if (lockedIds.has(item.id)) {
          lockedPreserved += 1;
        } else {
          chosen = best;
          changed = true;
        }
      }
    }

    const chosenCost = chosen.cost ?? 0;
    costBeforePerBoard += costBeforeForItem;
    costAfterPerBoard += chosenCost;
    if (!chosen.enough) {
      shortages.push(
        `${item.id}（${item.refs}，${chosen.cand.brand} ${chosen.cand.mpn}）：需 ${need}，库存 ${chosen.cand.stock}`,
      );
    }
    if (changed) {
      changes.push({
        itemId: item.id,
        refs: item.refs,
        fromCandidateId: current.id,
        fromBrand: current.brand,
        fromMpn: current.mpn,
        toCandidateId: chosen.cand.id,
        toBrand: chosen.cand.brand,
        toMpn: chosen.cand.mpn,
        origin: chosen.origin,
        levels: [...chosen.levels],
        costBefore: costBeforeForItem,
        costAfter: chosenCost,
      });
    }

    const cheapest =
      chosen.cost != null && minCost != null && chosen.cost <= minCost + 1e-12;
    const costOptimized =
      (chosen.cost != null && currentCost != null && chosen.cost < currentCost - 1e-12) ||
      (item.candidates.length > 1 && cheapest);

    for (const row of rows) {
      const cand = row.cand;
      cand.origin = row.origin;
      cand.levels = row.levels;
      cand.priority =
        cand.id === chosen.cand.id
          ? "priority"
          : cand.priority === "priority"
            ? "suggest"
            : cand.priority;

      const isChosen = cand.id === chosen.cand.id;
      const nextHits = (cand.strategyHits ?? []).filter((hit) => !OWN_STRATEGY_HITS[hit]);
      if (row.origin === "domestic") nextHits.push("国产替代");
      if (!row.enough) nextHits.push("风险:库存不足");
      if (isChosen && row.direct) nextHits.push("同脚位直换");
      if (isChosen && !row.direct && row.levels.includes("L2")) nextHits.push("需改封装");
      if (isChosen && costOptimized) nextHits.push("成本优化");
      cand.strategyHits = Array.from(new Set(nextHits));

      const nextRisks = (cand.risks ?? []).filter((risk) => !String(risk).startsWith("策略:"));
      if (!row.enough) {
        nextRisks.push(`策略:库存不足，${boardQty} 板需 ${need} 只（页面库存 ${cand.stock}）`);
      }
      if (isChosen && row.origin === "unknown") {
        nextRisks.push("策略:品牌归属未确认，建议复核原厂/产地");
      }
      if (isChosen) {
        const risk = levelRisk(row.levels);
        if (risk) nextRisks.push(risk);
      }
      if (!row.direct && row.levels.length === 0 && cand.checks.some((c) => c.status === "warn")) {
        nextRisks.push("策略:关键规格未核验，未纳入直换");
      }
      if (
        isChosen &&
        changed &&
        cand.checks.some((check) => check.status === "warn") &&
        !nextRisks.some((risk) => /未检出|待复核|复核/.test(risk))
      ) {
        nextRisks.push("策略:数据手册存在未检出项，量产前复核");
      }
      cand.risks = Array.from(new Set(nextRisks));

      const note = replacementNote(row.levels, row.direct);
      if (
        note &&
        (!row.direct || (isChosen && changed)) &&
        !(cand.changeNote ?? "").includes("策略:")
      ) {
        cand.changeNote = `${cand.changeNote ?? ""}${cand.changeNote ? "｜" : ""}策略:${note}`;
      }

      const baseRationale = stripStrategyRationale(cand.rationale ?? "");
      const originText = ORIGIN_LABEL[row.origin];
      const levelText = row.levels.join("/") || "待核";
      const stockText = row.enough
        ? `库存 ${cand.stock} 可覆盖 ${boardQty} 板（需 ${need}）`
        : `库存 ${cand.stock} 不足 ${boardQty} 板需求（需 ${need}）`;
      let reason: string;
      if (isChosen) {
        const why = changed ? `建议替换为 ${cand.brand} ${cand.mpn}` : "维持当前候选";
        const costText =
          row.cost == null
            ? "未报价"
            : `每板成本 ¥${row.cost.toFixed(4)}（原 ¥${(currentCost ?? 0).toFixed(4)}）`;
        reason = `${STRATEGY_REASON_LABEL}：${why}；${originText} / ${levelText}；${costText}；${stockText}${
          row.origin === "domestic" ? "；国产替代优先" : ""
        }`;
      } else {
        let whyNot: string;
        if (!row.direct) whyNot = "非直换级，不进入直换优先";
        else if (!row.enough) whyNot = "库存不足以覆盖板数需求";
        else if (
          row.cost != null &&
          chosen.cost != null &&
          row.cost > chosen.cost + 1e-9
        ) {
          whyNot = "成本高于选中项";
        } else {
          whyNot = "综合评分低于选中项";
        }
        const costText = row.cost == null ? "未报价" : `每板成本 ¥${row.cost.toFixed(4)}`;
        reason = `策略未选：${whyNot}；${originText} / ${levelText}；${costText}；${stockText}`;
      }
      cand.rationale = `${baseRationale}｜${reason}`;
    }

    item.selectedCandidateId = chosen.cand.id;
  }

  const savePerBoard = costBeforePerBoard - costAfterPerBoard;
  const saveBatch = savePerBoard * boardQty;
  const stats: StrategyRunStats = {
    strategy: DEFAULT_STRATEGY_LABEL,
    boardQty,
    items: processedCount,
    ignored: ignoredCount,
    changed: changes.length,
    lockedPreserved,
    costBeforePerBoard,
    costAfterPerBoard,
    savePerBoard,
    saveBatch,
    shortages,
    changes,
  };

  const lockedText = lockedPreserved > 0 ? `，保留人工决策 ${lockedPreserved} 项` : "";
  const scopeText =
    ignoredCount > 0
      ? `关键料 ${processedCount} 项（已忽略 ${ignoredCount} 组阻容/LED 等）`
      : `${processedCount} 项`;
  const saveText =
    Math.abs(savePerBoard) < 1e-9
      ? "持平"
      : `${savePerBoard > 0 ? "节省" : "增加"} ¥${Math.abs(savePerBoard).toFixed(4)}/板 · ${boardQty} 板 ¥${Math.abs(saveBatch).toFixed(2)}`;
  const summary = `运行策略「${DEFAULT_STRATEGY_LABEL}」：${scopeText}，替代建议 ${changes.length} 项（同型号/同规格直换，不改电路）${lockedText}；每板 ¥${costBeforePerBoard.toFixed(4)} → ¥${costAfterPerBoard.toFixed(4)}（${saveText}）`;

  return { items, stats, summary };
}
