/**
 * Version snapshots, material comparisons and PCB-AI friendly project diffs.
 */
import type {
  Candidate,
  DiffChange,
  Level,
  MaterialComparison,
  MaterialSnapshot,
  PartRef,
  PriceSource,
  ProjectDiff,
  ReviewItem,
  SpecComparison,
} from "../src/types";

export function priceAt(price: PriceSource | undefined, demand: number): number | null {
  if (!price) return null;
  if (Array.isArray(price.tiers) && price.tiers.length > 0) {
    const sorted = [...price.tiers].sort((a, b) => a.min - b.min);
    let unit = sorted[0].price;
    for (const tier of sorted) {
      if (demand >= tier.min) unit = tier.price;
    }
    return Number.isFinite(unit) ? unit : null;
  }
  return typeof price.unit === "number" && Number.isFinite(price.unit) ? price.unit : null;
}

export function partsCostPerBoard(parts: PartRef[], boardQty: number): number | null {
  let total = 0;
  let priced = 0;
  for (const part of parts) {
    const qty = Math.max(1, Math.round(part.qtyPerBoard || 1));
    const unit = priceAt(part.price, Math.max(1, qty * boardQty));
    if (unit == null) continue;
    total += unit * qty;
    priced += 1;
  }
  return priced > 0 ? total : null;
}

function norm(value: string): string {
  return String(value ?? "").trim().toUpperCase().replace(/[\s()（）_-]+/g, "");
}

function specsFromCandidate(candidate: Candidate): Record<string, string> {
  const specs: Record<string, string> = {};
  for (const row of candidate.specs || []) {
    const label = row.label?.trim();
    if (!label) continue;
    const value = (row.cand || row.orig || "").trim();
    if (value && value !== "—") specs[label] = value;
  }
  return specs;
}

function stockOf(candidate: Candidate | undefined, item: ReviewItem): number | null {
  if (candidate && Number.isFinite(candidate.stock)) return candidate.stock;
  if (item.origStock !== undefined && Number.isFinite(item.origStock)) return item.origStock;
  return null;
}

function snapshotFromCandidate(item: ReviewItem, candidate: Candidate, boardQty: number): MaterialSnapshot {
  const parts = candidate.parts.length
    ? candidate.parts
    : [
        {
          brand: candidate.brand,
          mpn: candidate.mpn,
          lcsc: candidate.lcsc,
          qtyPerBoard: item.qty,
          ...(candidate.package ? { package: candidate.package } : {}),
        },
      ];
  return {
    brand: candidate.brand,
    mpn: candidate.mpn || item.origMpn || item.origValue || "",
    lcsc: candidate.lcsc,
    package: candidate.package || item.origPackage,
    unitPrice: (() => {
      const first = parts[0];
      if (!first) return null;
      const unit = priceAt(first.price, Math.max(1, (first.qtyPerBoard || 1) * boardQty));
      return unit;
    })(),
    costPerBoard: partsCostPerBoard(parts, boardQty),
    stock: stockOf(candidate, item),
    specs: { ...(item.origSpecs ?? {}), ...specsFromCandidate(candidate) },
    candidateId: candidate.id,
    levels: [...candidate.levels],
  };
}

export function activeCandidateOf(item: ReviewItem): Candidate | undefined {
  if (!item.candidates || item.candidates.length === 0) return undefined;
  return item.candidates.find((candidate) => candidate.id === item.selectedCandidateId) ?? item.candidates[0];
}

/** Current material of an item (selected candidate, else original fields/parts). */
export function materialSnapshot(item: ReviewItem, boardQty: number): MaterialSnapshot {
  const cand = activeCandidateOf(item);
  if (cand) return snapshotFromCandidate(item, cand, boardQty);
  const parts = item.origParts.length
    ? item.origParts
    : [
        {
          brand: item.origBrand,
          mpn: item.origMpn,
          lcsc: item.origLcsc,
          qtyPerBoard: item.qty,
          ...(item.origPackage ? { package: item.origPackage } : {}),
        },
      ];
  const first = parts[0];
  const unit = first ? priceAt(first.price, Math.max(1, (first.qtyPerBoard || item.qty) * boardQty)) : null;
  return {
    brand: item.origBrand,
    mpn: item.origMpn || item.origValue || "",
    lcsc: item.origLcsc,
    package: item.origPackage,
    unitPrice: unit,
    costPerBoard: partsCostPerBoard(parts, boardQty),
    stock: stockOf(undefined, item),
    specs: { ...(item.origSpecs ?? {}) },
    levels: [],
  };
}

export function candidateSnapshot(item: ReviewItem, candidate: Candidate, boardQty: number): MaterialSnapshot {
  return snapshotFromCandidate(item, candidate, boardQty);
}

function inferLevels(before: MaterialSnapshot | null, after: MaterialSnapshot | null): Level[] {
  if (!after) return [];
  if (after.levels && after.levels.length > 0) return [...after.levels];
  if (!before) return [];
  const sameModel = norm(before.mpn) && norm(before.mpn) === norm(after.mpn);
  if (sameModel) return ["L0"];
  const samePackage = norm(before.package) && norm(before.package) === norm(after.package);
  return samePackage ? ["L1"] : ["L2"];
}

export function compareMaterial(
  item: ReviewItem,
  candidate: Candidate,
  boardQty: number,
): MaterialComparison {
  const original = materialSnapshot(item, boardQty);
  const after = snapshotFromCandidate(item, candidate, boardQty);
  const keys = new Set([...Object.keys(original.specs), ...Object.keys(after.specs)]);
  const specs: SpecComparison[] = [];
  for (const label of keys) {
    const orig = original.specs[label] ?? "";
    const cand = after.specs[label] ?? "";
    const changed = orig && cand ? norm(orig) !== norm(cand) : Boolean(orig) !== Boolean(cand);
    specs.push({ label, orig: orig || "—", cand: cand || "—", changed });
  }
  const priceDeltaPerBoard =
    original.costPerBoard != null && after.costPerBoard != null
      ? original.costPerBoard - after.costPerBoard
      : null;
  const pricePct =
    priceDeltaPerBoard != null && original.costPerBoard && original.costPerBoard > 0
      ? priceDeltaPerBoard / original.costPerBoard
      : null;
  const sameModel = Boolean(norm(original.mpn)) && norm(original.mpn) === norm(after.mpn);
  const packageChanged = Boolean(original.package) && Boolean(after.package) && norm(original.package) !== norm(after.package);
  const levels: Level[] = sameModel ? ["L0"] : packageChanged ? ["L2"] : ["L1"];
  const warnings: string[] = [];
  if (packageChanged) warnings.push(`封装变化：${original.package} → ${after.package}，需改焊盘/核对封装`);
  if (!sameModel) warnings.push("型号不同：请逐项核对引脚、电压/电流范围与外围电路");
  if (original.lcsc && !after.lcsc) warnings.push("新料无 LCSC 编号，采购前需补充");
  if (after.stock != null && after.stock === 0) warnings.push("立创显示零库存");
  if (!after.costPerBoard) warnings.push("新料暂无报价");
  return {
    original,
    candidate: after,
    specs,
    priceDeltaPerBoard,
    priceDeltaBatch: priceDeltaPerBoard != null ? priceDeltaPerBoard * boardQty : null,
    pricePct,
    packageChanged,
    sameModel,
    levels,
    warnings,
  };
}

export function buildProjectDiff(input: {
  project: string;
  from: string;
  to: string;
  boardQty: number;
  fromItems: ReviewItem[];
  toItems: ReviewItem[];
}): ProjectDiff {
  const fromMap = new Map(input.fromItems.map((item) => [item.id, item]));
  const toMap = new Map(input.toItems.map((item) => [item.id, item]));
  const order: string[] = [];
  for (const item of input.toItems) order.push(item.id);
  for (const item of input.fromItems) if (!toMap.has(item.id)) order.push(item.id);

  const changes: DiffChange[] = [];
  let costBefore = 0;
  let costAfter = 0;
  let beforePriced = 0;
  let afterPriced = 0;
  let unpricedItems = 0;
  for (const id of order) {
    const beforeItem = fromMap.get(id);
    const afterItem = toMap.get(id);
    const before = beforeItem ? materialSnapshot(beforeItem, input.boardQty) : null;
    const after = afterItem ? materialSnapshot(afterItem, input.boardQty) : null;
    if (before?.costPerBoard != null) {
      costBefore += before.costPerBoard;
      beforePriced += 1;
    }
    if (after?.costPerBoard != null) {
      costAfter += after.costPerBoard;
      afterPriced += 1;
    } else if (afterItem) {
      unpricedItems += 1;
    }
    if (before && after) {
      const sameMaterial =
        norm(before.mpn) === norm(after.mpn) &&
        norm(before.lcsc) === norm(after.lcsc) &&
        norm(before.package) === norm(after.package);
      if (sameMaterial) continue;
    } else if (!before && !after) {
      continue;
    }
    const source = afterItem ?? beforeItem!;
    const packageChanged = Boolean(before?.package && after?.package) && norm(before!.package) !== norm(after!.package);
    const levels = inferLevels(before, after);
    const priceDeltaPerBoard = before?.costPerBoard != null && after?.costPerBoard != null ? before.costPerBoard - after.costPerBoard : null;
    changes.push({
      itemId: id,
      refs: source.refs,
      fnLabel: source.fnLabel,
      qty: source.qty,
      kind: !before ? "added" : !after ? "removed" : "changed",
      before,
      after,
      priceDeltaPerBoard,
      priceDeltaBatch: priceDeltaPerBoard != null ? priceDeltaPerBoard * input.boardQty : null,
      pricePct:
        priceDeltaPerBoard != null && before?.costPerBoard && before.costPerBoard > 0
          ? priceDeltaPerBoard / before.costPerBoard
          : null,
      levels,
      packageChanged,
      pcbImpact: {
        footprintReviewRequired: packageChanged || levels.some((l) => l === "L2" || l === "L3" || l === "L5"),
        pinoutCheckRequired: !before || levels.some((l) => l === "L1" || l === "L2" || l === "L3" || l === "L5"),
        schematicChangeRequired: levels.some((l) => l === "L2" || l === "L3"),
        firmwareReviewRequired: levels.some((l) => l === "L4"),
      },
      note: afterItem?.note || afterItem?.keepReason || undefined,
    });
  }
  const changedItems = changes.filter((c) => c.kind === "changed").length;
  const addedItems = changes.filter((c) => c.kind === "added").length;
  const removedItems = changes.filter((c) => c.kind === "removed").length;
  const deltaPerBoard =
    beforePriced > 0 && afterPriced > 0 ? costAfter - costBefore : null;
  return {
    project: input.project,
    from: input.from,
    to: input.to,
    generatedAt: new Date().toISOString(),
    boardQty: input.boardQty,
    summary: {
      totalItems: input.toItems.length,
      changedItems,
      addedItems,
      removedItems,
      costBeforePerBoard: beforePriced > 0 ? Math.round((costBefore + Number.EPSILON) * 10000) / 10000 : null,
      costAfterPerBoard: afterPriced > 0 ? Math.round((costAfter + Number.EPSILON) * 10000) / 10000 : null,
      deltaPerBoard: deltaPerBoard != null ? Math.round((deltaPerBoard + Number.EPSILON) * 10000) / 10000 : null,
      deltaBatch: deltaPerBoard != null ? Math.round((deltaPerBoard * input.boardQty + Number.EPSILON) * 100) / 100 : null,
      unpricedItems,
    },
    changes,
  };
}

export function nextVersionName(current: string, existing: string[]): string {
  const used = new Set(existing);
  const match = current.match(/^(.*?)([A-Z])$/);
  if (match) {
    const [, prefix, letter] = match;
    for (let code = letter.charCodeAt(0) + 1; code <= 90; code += 1) {
      const candidate = `${prefix}${String.fromCharCode(code)}`;
      if (!used.has(candidate)) return candidate;
    }
  }
  const base = current.replace(/-?\d+$/, "");
  for (let n = 2; n < 1000; n += 1) {
    const candidate = used.has(current) ? `${base}-v${n}` : current;
    if (!used.has(candidate)) return candidate;
  }
  return `${current}-new`;
}

export function cloneReviewItems(items: ReviewItem[]): ReviewItem[] {
  return structuredClone(items);
}
