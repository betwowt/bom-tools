import { useEffect, useMemo, useState } from "react";
import { postRevealTmpDir, type ProjectExportResult, type QuoteResult } from "./api";
import DetailDrawer from "./DetailDrawer";
import QuoteModal from "./QuoteModal";
import { Icon } from "./icons";
import { DECISION_LABEL, LEVEL_LABEL, ORIGIN_LABEL, SNAPSHOT_DATE, passiveGroups } from "./data";
import {
  DEFAULT_STRATEGY_LABEL,
  type Candidate,
  type CommonPart,
  type Decision,
  type Level,
  type MaterialComparison,
  type Origin,
  type PickerPick,
  type ProjectState,
  type ReviewItem,
  type ReviewRules,
  type SystemCheckResult,
  type View,
} from "./types";
import {
  LEVEL_TINY,
  activeCandidate,
  decisionBadgeClass,
  fmtMoney,
  fmtMoney2,
  fmtPct,
  fmtStock,
  isAdopted,
  isPassiveReviewItem,
  itemCosts,
  lcscHref,
  levelTone,
  matchCommonPart,
  originClass,
  partsCostPerBoard,
  replacementKindLabel,
  unitPrice,
} from "./utils";

type StrategyFilter = "all" | "switched" | "common" | "domestic" | "cost" | "risk" | "board" | "fw" | "mech";
type OriginFilter = "all" | Origin;
type LevelFilter = "all" | Level;
type DecisionFilter = "all" | "review" | "adopted" | "pending" | "hold" | "keep" | "ignored";

function matchesDecision(item: ReviewItem, filter: DecisionFilter): boolean {
  switch (filter) {
    case "review":
      return !!item.needsReview;
    case "adopted":
      return isAdopted(item.decision);
    case "pending":
      return item.decision === "suggested" || item.decision === "undecided";
    case "hold":
      return item.decision === "hold";
    case "keep":
      return item.decision === "keep";
    case "ignored":
      return item.decision === "ignored";
    default:
      return true;
  }
}

function matchesStrategy(
  item: ReviewItem,
  cand: Candidate | undefined,
  common: CommonPart | undefined,
  filter: StrategyFilter,
): boolean {
  switch (filter) {
    case "switched":
      return !!cand && item.candidates.length > 1 && cand.id !== item.candidates[0].id;
    case "common":
      return !!common;
    case "domestic":
      return cand ? cand.origin === "domestic" : item.origOrigin === "domestic";
    case "cost":
      return !!cand && cand.strategyHits.some((h) => h.includes("成本") || h.includes("价格"));
    case "risk":
      return (!!cand && cand.stock === 0) || item.decision === "adopted_pending";
    case "board":
      return !!cand && cand.levels.some((l) => l === "L2" || l === "L3");
    case "fw":
      return !!cand && cand.levels.includes("L4");
    case "mech":
      return !!cand && cand.levels.includes("L5");
    default:
      return true;
  }
}

type PriceSortKey = "unit" | "board";

/** 单颗价格：单料直接查阶梯价；多料按整板成本/总颗数折算。 */
function partsUnitPrice(parts: ReviewItem["origParts"], boardQty: number): number | null {
  if (parts.length === 1) {
    const part = parts[0];
    if (!part || !part.price) return null;
    return unitPrice(part.price, Math.max(1, part.qtyPerBoard * boardQty));
  }
  const cost = partsCostPerBoard(parts, boardQty);
  const qty = parts.reduce((sum, part) => sum + part.qtyPerBoard, 0);
  return cost != null && qty > 0 ? cost / qty : null;
}

function itemPriceSortValues(
  item: ReviewItem,
  boardQty: number,
): { unit: number | null; board: number | null } {
  const cand = activeCandidate(item);
  if (!cand) {
    return {
      unit: partsUnitPrice(item.origParts, boardQty),
      board: partsCostPerBoard(item.origParts, boardQty),
    };
  }
  return {
    unit: partsUnitPrice(cand.parts, boardQty),
    board: partsCostPerBoard(cand.parts, boardQty),
  };
}

export default function ReviewPage({
  project,
  items,
  library,
  boardQty,
  rules,
  onBoardQtyChange,
  onOpenProject,
  selectedId,
  onSelect,
  onDecision,
  onBulkDecision,
  onSelectCandidate,
  onRunStrategy,
  onQuote,
  silentLookup,
  systemCheck,
  systemCheckLoading,
  onRefreshSystemCheck,
  onOpenSearch,
  onDeleteCache,
  pickerPick,
  onPickerPickConsumed,
  onCompareAdjust,
  onAgentAdjust,
  onApplyAdjust,
  onExportReport,
  onSubmitVersion,
  onAddCommon,
  toast,
  onNav,
  verifyChecks,
  onToggleVerify,
}: {
  project: ProjectState;
  items: ReviewItem[];
  library: CommonPart[];
  boardQty: number;
  rules: ReviewRules;
  onBoardQtyChange: (qty: number) => void;
  onOpenProject: () => void;
  selectedId: string | null;
  onSelect: (id: string) => void;
  onDecision: (itemId: string, decision: Decision) => void;
  onBulkDecision: (itemIds: string[]) => Promise<{ summary: string; applied: number; skipped: number }>;
  onSelectCandidate: (itemId: string, candidateId: string) => void;
  onRunStrategy: () => Promise<void>;
  onQuote: (force?: boolean, silent?: boolean) => Promise<QuoteResult>;
  silentLookup: boolean;
  systemCheck: SystemCheckResult | null;
  systemCheckLoading: boolean;
  onRefreshSystemCheck: (silent?: boolean) => Promise<void>;
  onOpenSearch: (itemId: string, query?: string) => void | Promise<void>;
  onDeleteCache: (itemId: string) => Promise<{ summary: string; deleted: number; deletedFiles: string[] }>;
  pickerPick?: PickerPick | null;
  onPickerPickConsumed?: () => void;
  onCompareAdjust: (
    itemId: string,
    payload: { lcsc?: string; mpn?: string; query?: string; manual?: Record<string, unknown>; direct?: boolean },
  ) => Promise<{ candidate: Candidate; comparison: MaterialComparison; source: string }>;
  onAgentAdjust: (
    itemId: string,
    query?: string,
  ) => Promise<{
    candidate: Candidate;
    comparison: MaterialComparison;
    summary: string;
    source: string;
    queryUsed: string;
  }>;
  onApplyAdjust: (
    itemId: string,
    candidate: Candidate,
    note?: string,
  ) => Promise<{ state: unknown; summary: string }>;
  onExportReport: () => Promise<ProjectExportResult>;
  onSubmitVersion: (payload?: { version?: string; note?: string }) => Promise<{ summary?: string }>;
  onAddCommon: (item: ReviewItem, cand?: Candidate) => void;
  toast: (message: string) => void;
  onNav: (view: View) => void;
  verifyChecks: Record<string, boolean>;
  onToggleVerify: (key: string) => void;
}) {
  const [search, setSearch] = useState("");
  const [strategy, setStrategy] = useState<StrategyFilter>("all");
  const [origin, setOrigin] = useState<OriginFilter>("all");
  const [level, setLevel] = useState<LevelFilter>("all");
  const [decision, setDecision] = useState<DecisionFilter>("all");
  const [showPassives, setShowPassives] = useState(false);
  const [sortKey, setSortKey] = useState<PriceSortKey>("unit");
  const [sortDir, setSortDir] = useState<"desc" | "asc">("desc");
  const [detailCollapsed, setDetailCollapsed] = useState(false);
  const [flowOpen, setFlowOpen] = useState(false);
  const [strategyRunning, setStrategyRunning] = useState(false);
  const [bulkApproveRunning, setBulkApproveRunning] = useState(false);
  const [quoteRunning, setQuoteRunning] = useState(false);
  const [quoteDialog, setQuoteDialog] = useState<{ force: boolean; interrupted?: string } | null>(null);
  const [submitRunning, setSubmitRunning] = useState(false);
  const [exportRunning, setExportRunning] = useState(false);
  const [revealRunning, setRevealRunning] = useState(false);
  const [exportResult, setExportResult] = useState<ProjectExportResult | null>(null);
  const [quotePath, setQuotePath] = useState<string | null>(null);

  useEffect(() => {
    setQuotePath(null);
    setExportResult(null);
  }, [project.name, project.version, project.importedAt]);

  const handleRunStrategy = async () => {
    if (strategyRunning) return;
    setStrategyRunning(true);
    try {
      await onRunStrategy();
    } catch {
      // App already surfaces the API error.
    } finally {
      setStrategyRunning(false);
    }
  };

  const handleQuote = async (force = false, silent?: boolean) => {
    if (quoteRunning) return;
    setQuoteRunning(true);
    try {
      const result = await onQuote(force, silent);
      if (result.interrupted) setQuoteDialog({ force: false, interrupted: result.interrupted });
      else setQuotePath(result.quotePath ?? null);
    } catch {
      // App already surfaces the API error.
    } finally {
      setQuoteRunning(false);
    }
  };

  const openQuoteDialog = (force = false) => {
    if (quoteRunning || items.length === 0) return;
    setQuoteDialog({ force });
  };

  const handleSubmitVersion = async () => {
    if (submitRunning) return;
    setSubmitRunning(true);
    try {
      await onSubmitVersion();
    } catch {
      // App already surfaces the API error.
    } finally {
      setSubmitRunning(false);
    }
  };

  const handleExportReport = async () => {
    if (exportRunning) return;
    if (project.source === "seed") {
      toast("内置示例没有项目目录；请导入本地项目/源文件后导出到 .lcsc-tmp");
      return;
    }
    setExportRunning(true);
    try {
      const result = await onExportReport();
      setExportResult(result);
    } catch {
      // App already surfaces the API error.
    } finally {
      setExportRunning(false);
    }
  };

  const handleRevealTmpDir = async () => {
    if (revealRunning) return;
    setRevealRunning(true);
    try {
      const result = await postRevealTmpDir();
      toast(result.opened ? `已打开输出文件夹：${result.path}` : `输出文件夹：${result.path}`);
    } catch (err: unknown) {
      toast(err instanceof Error ? err.message : String(err));
    } finally {
      setRevealRunning(false);
    }
  };

  const ignorePassivesEnabled = rules.onlyKey || rules.ignorePassives;
  const keyItems = useMemo(() => items.filter((item) => !isPassiveReviewItem(item)), [items]);
  const passiveItems = useMemo(() => items.filter((item) => isPassiveReviewItem(item)), [items]);
  const baseItems = useMemo(
    () => (ignorePassivesEnabled && !showPassives ? keyItems : items),
    [ignorePassivesEnabled, keyItems, items, showPassives],
  );
  const hiddenPassiveCount =
    ignorePassivesEnabled && !showPassives ? passiveItems.length : 0;
  const quotedItems = useMemo(
    () =>
      items.filter((item) => {
        const cand = activeCandidate(item);
        return (
          partsCostPerBoard(item.origParts, boardQty) != null ||
          (cand ? partsCostPerBoard(cand.parts, boardQty) != null : false)
        );
      }).length,
    [items, boardQty],
  );
  const boardTotals = useMemo(() => {
    let originalPerBoard = 0;
    let activePerBoard = 0;
    let priced = 0;
    for (const item of items) {
      const cand = activeCandidate(item);
      const origCost = partsCostPerBoard(item.origParts, boardQty);
      const activeCost = cand ? partsCostPerBoard(cand.parts, boardQty) : origCost;
      if (origCost == null && activeCost == null) continue;
      originalPerBoard += origCost ?? activeCost ?? 0;
      activePerBoard += activeCost ?? origCost ?? 0;
      priced += 1;
    }
    return { originalPerBoard, activePerBoard, priced, unpriced: items.length - priced };
  }, [items, boardQty]);
  const passiveQty = useMemo(
    () => passiveItems.reduce((sum, item) => sum + item.qty, 0),
    [passiveItems],
  );
  const reviewItems = useMemo(
    () => (ignorePassivesEnabled ? keyItems : items),
    [ignorePassivesEnabled, keyItems, items],
  );
  const decidedItems = useMemo(
    () => reviewItems.filter((item) => item.decision !== "undecided" && item.decision !== "suggested").length,
    [reviewItems],
  );
  const exportedFiles = useMemo(() => {
    if (!exportResult?.files) return [];
    return [exportResult.files.bomPath, exportResult.files.reportPath, exportResult.files.jsonPath].filter(
      (p): p is string => Boolean(p),
    );
  }, [exportResult]);

  const selectedItem = baseItems.find((item) => item.id === selectedId);
  const needsReviewCount = baseItems.filter((item) => item.needsReview).length;
  const switchedItems = baseItems.filter((item) => {
    const cand = activeCandidate(item);
    return !!cand && item.candidates.length > 1 && cand.id !== item.candidates[0].id;
  });
  const switchedCount = switchedItems.length;
  const switchedSavingsPerBoard = useMemo(() => {
    let total = 0;
    let compared = 0;
    for (const item of switchedItems) {
      const first = item.candidates[0];
      const cand = activeCandidate(item);
      if (!first || !cand) continue;
      const firstCost = partsCostPerBoard(first.parts, boardQty);
      const candCost = partsCostPerBoard(cand.parts, boardQty);
      if (firstCost == null || candCost == null) continue;
      total += firstCost - candCost;
      compared += 1;
    }
    return compared > 0 ? total : null;
  }, [switchedItems, boardQty]);

  const toggleSort = (key: PriceSortKey) => {
    if (key === sortKey) {
      setSortDir((dir) => (dir === "desc" ? "asc" : "desc"));
      return;
    }
    setSortKey(key);
    setSortDir("desc");
  };

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const rows = baseItems.filter((item) => {
      const cand = activeCandidate(item);
      const common = matchCommonPart(library, item, cand);
      if (origin !== "all" && item.origOrigin !== origin) return false;
      if (!matchesDecision(item, decision)) return false;
      if (level !== "all" && !(cand ? cand.levels.includes(level) : false)) return false;
      if (!matchesStrategy(item, cand, common, strategy)) return false;
      if (q) {
        const haystack = [
          item.refs,
          item.fnLabel,
          item.category,
          item.origBrand,
          item.origMpn,
          item.origLcsc,
          item.origPackage,
          item.commonPart ?? "",
          ...(item.tags ?? []),
          ...(cand ? [cand.brand, cand.mpn, cand.lcsc, cand.package, ...cand.strategyHits] : []),
        ]
          .join(" ")
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
    const valueOf = (item: ReviewItem): number | null => {
      const values = itemPriceSortValues(item, boardQty);
      return sortKey === "unit" ? values.unit : values.board;
    };
    return rows.sort((a, b) => {
      const av = valueOf(a);
      const bv = valueOf(b);
      if (av == null && bv == null) {
        return (a.refsShort ?? a.refs).localeCompare(b.refsShort ?? b.refs, "zh-CN", { numeric: true });
      }
      if (av == null) return 1;
      if (bv == null) return -1;
      const diff = sortDir === "desc" ? bv - av : av - bv;
      if (Math.abs(diff) > 1e-12) return diff;
      return (a.refsShort ?? a.refs).localeCompare(b.refsShort ?? b.refs, "zh-CN", { numeric: true });
    });
  }, [baseItems, library, search, strategy, origin, level, decision, boardQty, sortKey, sortDir]);

  // One-click approve applies to the current filtered list only, and never overrides explicit keep/hold/ignored rows.
  const approveIds = useMemo(
    () =>
      filtered
        .filter((item) => {
          if (!activeCandidate(item)) return false;
          if (item.decision === "keep" || item.decision === "hold" || item.decision === "ignored") return false;
          if (item.needsReview) return true;
          return item.decision === "suggested" || item.decision === "undecided";
        })
        .map((item) => item.id),
    [filtered],
  );

  const allFilteredAdopted = useMemo(() => {
    const withCandidate = filtered.filter((item) => activeCandidate(item));
    return (
      withCandidate.length > 0 &&
      withCandidate.every((item) => item.decision === "adopted_verified" && !item.needsReview)
    );
  }, [filtered]);

  const handleApproveAll = async () => {
    if (bulkApproveRunning || approveIds.length === 0) return;
    setBulkApproveRunning(true);
    try {
      await onBulkDecision(approveIds);
    } catch {
      // App already surfaced the API error via toast.
    } finally {
      setBulkApproveRunning(false);
    }
  };

  useEffect(() => {
    if (filtered.length > 0 && !filtered.some((item) => item.id === selectedId)) {
      onSelect(filtered[0].id);
    }
  }, [filtered, selectedId, onSelect]);

  const stats = useMemo(() => {
    let adopted = 0;
    let pending = 0;
    let suggested = 0;
    let hold = 0;
    let keep = 0;
    let ignored = 0;
    let adoptedSave = 0;
    let potentialSave = 0;
    const zero: string[] = [];
    for (const item of baseItems) {
      const costs = itemCosts(item, boardQty);
      const cand = activeCandidate(item);
      if (cand && cand.stock === 0) zero.push(item.refs);
      switch (item.decision) {
        case "adopted_verified":
          adopted += 1;
          if (costs.save != null) adoptedSave += costs.save;
          break;
        case "adopted_pending":
          adopted += 1;
          pending += 1;
          if (costs.save != null) adoptedSave += costs.save;
          break;
        case "suggested":
        case "undecided":
          suggested += 1;
          if (costs.save != null) potentialSave += costs.save;
          break;
        case "hold":
          hold += 1;
          break;
        case "keep":
          keep += 1;
          break;
        case "ignored":
          ignored += 1;
          break;
      }
    }
    return { adopted, pending, suggested, hold, keep, ignored, adoptedSave, potentialSave, zero };
  }, [baseItems, boardQty]);

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>
            BOM表
            <span className="badge solid-accent">{project.version}</span>
            <span className="badge soft">{project.source === "seed" ? "国产替代 · 原型" : "已导入"}</span>
          </h1>
          <p className="page-sub">
            {project.source === "seed" ? (
              <>
                {project.name} · 基线 {project.baseline ?? "RevC"} → {project.version} ·{" "}
                {hiddenPassiveCount > 0
                  ? `关键料 ${baseItems.length} 组（已忽略 ${hiddenPassiveCount} 组阻容/LED 等）`
                  : `${items.length} 组物料`}{" "}
                · 价格/库存快照 {SNAPSHOT_DATE}
              </>
            ) : (
              <>
                {project.name} · {project.version} · 已解析 {items.length} 组物料
                {hiddenPassiveCount > 0 ? `（默认隐藏 ${hiddenPassiveCount} 组阻容等）` : ""}
              </>
            )}
          </p>
        </div>
        <div className="page-actions">
          <button className="button" onClick={onOpenProject} title="导入原理图 PDF、BOM、KiCad 或已有项目">
            <Icon name="folder" size={14} />
            导入文件
          </button>
          <button
            className="button approve-all"
            disabled={bulkApproveRunning || approveIds.length === 0 || items.length === 0}
            onClick={() => void handleApproveAll()}
            title={
              approveIds.length > 0
                ? `把当前列表的 ${approveIds.length} 组待决策/待复审物料一键标为「采用·已验证」（不覆盖已保留、暂留、忽略）`
                : allFilteredAdopted
                  ? "当前列表有候选的物料已全部采用"
                  : "当前列表没有可一键通过的待决策物料（需已有当前候选）"
            }
          >
            <Icon name={bulkApproveRunning ? "refresh" : "check"} size={14} />
            {bulkApproveRunning
              ? "通过中…"
              : approveIds.length > 0
                ? `一键通过（${approveIds.length}）`
                : allFilteredAdopted
                  ? "已全部通过"
                  : "一键通过"}
          </button>
          {quotedItems === 0 ? (
            <button
              className="button primary"
              disabled={quoteRunning || items.length === 0}
              title="按解析出的型号/立创编号查价并估算整板成本"
              onClick={() => {
                openQuoteDialog();
              }}
            >
              <Icon name={quoteRunning ? "refresh" : "shopping"} size={14} />
              {quoteRunning ? "查价中…" : "立创查价"}
            </button>
          ) : (
            <button
              className="button primary"
              disabled={exportRunning || items.length === 0}
              title="生成 BOM CSV、报告和结果 JSON 到项目目录 .lcsc-tmp/"
              onClick={() => {
                void handleExportReport();
              }}
            >
              <Icon name={exportRunning ? "refresh" : "download"} size={14} />
              {exportRunning ? "导出中…" : "导出 BOM / CSV"}
            </button>
          )}
          <details className="more-menu">
            <summary className="button">更多</summary>
            <div className="more-menu-pop" role="menu">
              <button
                role="menuitem"
                disabled={quoteRunning || items.length === 0}
                onClick={(event) => {
                  event.currentTarget.closest("details")?.removeAttribute("open");
                  openQuoteDialog(true);
                }}
              >
                重新查价
              </button>
              <button
                role="menuitem"
                disabled={submitRunning || items.length === 0}
                onClick={(event) => {
                  event.currentTarget.closest("details")?.removeAttribute("open");
                  void handleSubmitVersion();
                }}
              >
                提交新版本（记录差异）
              </button>
              <button
                role="menuitem"
                disabled={strategyRunning || baseItems.length === 0}
                title={`按默认策略「${DEFAULT_STRATEGY_LABEL}」重算建议`}
                onClick={(event) => {
                  event.currentTarget.closest("details")?.removeAttribute("open");
                  void handleRunStrategy();
                }}
              >
                按默认策略重算建议
              </button>
              <button
                role="menuitem"
                onClick={(event) => {
                  event.currentTarget.closest("details")?.removeAttribute("open");
                  onNav("versions");
                }}
              >
                查看版本与差异
              </button>
            </div>
          </details>
        </div>
      </div>

      {items.length === 0 ? (
        <div className="panel project-empty">
          <div className="project-empty-icon">
            <Icon name="folder" size={22} />
          </div>
          <div>
            <h2>还没有物料：先导入原理图或 BOM</h2>
            <p>
              选择原理图 PDF、BOM CSV、KiCad 工程或 project.json，系统会自动创建项目并解析物料清单。
            </p>
            <ol>
              <li>导入文件，自动生成物料清单。</li>
              <li>核对物料，点「立创查价」估算整板成本。</li>
              <li>按需调整物料，最后导出 BOM / CSV。</li>
            </ol>
            <div className="project-empty-actions">
              <button className="button primary" onClick={onOpenProject}>
                <Icon name="folder" size={14} />
                导入原理图 / BOM
              </button>
            </div>
          </div>
        </div>
      ) : (
        <>
      {project.source !== "seed" ? (
      <details
        className="flow-guide panel flow-compact"
        open={flowOpen}
        onToggle={(event) => setFlowOpen(event.currentTarget.open)}
      >
        <summary className="flow-summary">
          <Icon name={flowOpen ? "chevron-down" : "chevron-right"} size={13} />
          <strong>操作步骤</strong>
          <span className="flow-summary-steps">
            <span className="flow-mini done">1 导入 ✓</span>
            <span className={`flow-mini${quotedItems > 0 ? " done" : " active"}`}>
              2 查价{quotedItems > 0 ? ` ${quotedItems}/${items.length} ✓` : ""}
            </span>
            <span
              className={`flow-mini${
                quotedItems > 0
                  ? decidedItems >= reviewItems.length && reviewItems.length > 0
                    ? " done"
                    : " active"
                  : ""
              }`}
            >
              3 核对 {decidedItems}/{reviewItems.length}
            </span>
            <span className={`flow-mini${exportResult ? " done" : ""}`}>
              4 导出{exportResult ? " ✓" : ""}
            </span>
          </span>
          <span className="flow-summary-path muted" title={project.root || project.name}>
            {project.root || project.name}
          </span>
          <span className="flow-summary-hint">{flowOpen ? "收起" : "展开步骤"}</span>
        </summary>
        <div className="flow-body">
        <div className="flow-head">
          <span className="muted">
            当前项目：{project.name}
            {project.root ? ` · ${project.root}` : ""}
          </span>
          <button className="button small" onClick={() => onNav("chat")} title="查看 AI 对话与后台运行日志">
            <Icon name="chat" size={13} />
            AI / 运行后台
          </button>
        </div>
        <div className="flow-steps">
          <div className="flow-step done">
            <span className="flow-num">
              <Icon name="check" size={13} />
            </span>
            <div className="flow-copy">
              <div className="flow-title">
                1. 导入文件 <span className="flow-state">已完成</span>
              </div>
              <p>已解析 {items.length} 组物料；可点右侧换一个文件。</p>
            </div>
            <button className="button small" onClick={onOpenProject}>
              换文件
            </button>
          </div>
          <div className={`flow-step${quotedItems > 0 ? " done" : " active"}`}>
            <span className="flow-num">{quotedItems > 0 ? <Icon name="check" size={13} /> : "2"}</span>
            <div className="flow-copy">
              <div className="flow-title">
                2. 立创查价
                <span className="flow-state">
                  {quotedItems > 0 ? `已报价 ${quotedItems}/${items.length} 组` : "现在做这一步"}
                </span>
              </div>
              <p>核对下表型号和数量，查价格与库存，估算整板成本。</p>
              {quotePath ? (
                <div className="flow-data-path">
                  <span className="mono" title={quotePath}>
                    {quotePath}
                  </span>
                  <button
                    className="link-button"
                    disabled={revealRunning}
                    onClick={() => {
                      void handleRevealTmpDir();
                    }}
                  >
                    打开文件夹
                  </button>
                </div>
              ) : null}
            </div>
            <button
              className={`button small${quotedItems > 0 ? "" : " primary"}`}
              disabled={quoteRunning || items.length === 0}
              title={
                quotedItems > 0
                  ? "重新加载当前项目的立创价格与参数：缓存命中直接更新，已清缓存/缺失的物料实时查询"
                  : "按解析出的型号/立创编号查价并估算整板成本"
              }
              onClick={() => {
                openQuoteDialog(quotedItems > 0);
              }}
            >
              <Icon name={quoteRunning ? "refresh" : "shopping"} size={13} />
              {quoteRunning ? "查价中…" : quotedItems > 0 ? "重新查价" : "开始查价"}
            </button>
          </div>
          <div
            className={`flow-step${
              quotedItems > 0 ? (decidedItems >= reviewItems.length && reviewItems.length > 0 ? " done" : " active") : ""
            }`}
          >
            <span className="flow-num">
              {quotedItems > 0 && decidedItems >= reviewItems.length && reviewItems.length > 0 ? (
                <Icon name="check" size={13} />
              ) : (
                "3"
              )}
            </span>
            <div className="flow-copy">
              <div className="flow-title">
                3. 核对 / 调整物料
                <span className="flow-state">
                  可选 · 已确认 {decidedItems}/{reviewItems.length}
                </span>
              </div>
              <p>点表格一行，在下方看候选、改决策；需要换料时点「调整此料」。</p>
            </div>
            <button
              className="button small"
              onClick={() => {
                document.querySelector(".table-panel")?.scrollIntoView({ behavior: "smooth", block: "start" });
              }}
            >
              看物料
            </button>
          </div>
          <div
            className={`flow-step${
              exportResult ? " done" : quotedItems > 0 && decidedItems >= reviewItems.length && reviewItems.length > 0 ? " active" : ""
            }`}
          >
            <span className="flow-num">{exportResult ? <Icon name="check" size={13} /> : "4"}</span>
            <div className="flow-copy">
              <div className="flow-title">
                4. 导出 BOM / CSV
                <span className="flow-state">
                  {exportResult ? "已导出" : quotedItems > 0 ? "可导出" : "查价后导出"}
                </span>
              </div>
              <p>生成 bom-版本.csv、报告和结果 JSON 到项目目录 .lcsc-tmp/。</p>
            </div>
            <button
              className="button small primary"
              disabled={exportRunning || items.length === 0}
              onClick={() => {
                void handleExportReport();
              }}
            >
              <Icon name={exportRunning ? "refresh" : "download"} size={13} />
              {exportRunning ? "导出中…" : "导出 BOM / CSV"}
            </button>
          </div>
        </div>
        {exportResult ? (
          <div className="flow-export-result">
            <Icon name="check" size={14} />
            <div className="flow-export-copy">
              <strong>文件已生成：</strong>
              <span className="mono">{exportResult.dir}</span>
              <div className="flow-export-files">
                {exportedFiles.map((filePath) => (
                  <span key={filePath} className="file-chip mono">
                    {filePath.split(/[\\/]/).pop()}
                  </span>
                ))}
              </div>
            </div>
            <button
              className="button small"
              disabled={revealRunning}
              onClick={() => {
                void handleRevealTmpDir();
              }}
            >
              {revealRunning ? "打开中…" : "打开输出文件夹"}
            </button>
          </div>
        ) : null}
        </div>
      </details>
      ) : null}

      {boardTotals.priced > 0 || project.source === "seed" || quotedItems > 0 ? (
        <section className="review-summary panel" aria-label="整板估算与评审摘要">
          {boardTotals.priced > 0 ? (
            <div className="sum-board">
              <span className="sum-label">整板估算</span>
              <strong className="sum-value sum-primary">
                {fmtMoney(boardTotals.activePerBoard, 4)}
                <small>/板</small>
              </strong>
              <span
                className="sum-detail"
                title={`整板物料估算${passiveItems.length > 0 ? "（含阻容/电感等）" : ""}`}
              >
                {boardQty} 板 {fmtMoney2(boardTotals.activePerBoard * boardQty)}
                {Math.abs(boardTotals.originalPerBoard - boardTotals.activePerBoard) > 0.00001
                  ? ` · 原方案 ${fmtMoney(boardTotals.originalPerBoard, 4)}/板`
                  : ""}
              </span>
              <span className="badge soft sum-badge">
                已报价 {boardTotals.priced}/{items.length}
              </span>
              {boardTotals.unpriced > 0 ? (
                <span className="badge warning sum-badge" title={`另 ${boardTotals.unpriced} 组未匹配，未计入整板估算`}>
                  未匹配 {boardTotals.unpriced}
                </span>
              ) : null}
              {passiveItems.length > 0 ? (
                <span
                  className="sum-detail sum-passive"
                  title={`含阻容 ${passiveItems.length} 组共 ${passiveQty} 颗（按标准封装估算，默认不在BOM表展示）`}
                >
                  阻容 {passiveItems.length} 组
                </span>
              ) : null}
            </div>
          ) : null}

          {project.source === "seed" || quotedItems > 0 ? (
            <div className="sum-stats">
              <span
                className="sum-stat"
                title={`已采纳节省 / 板；按 ${boardQty} 板合计 ${fmtMoney2(stats.adoptedSave * boardQty)}，含待验证项`}
              >
                <span className="sum-label">已采纳节省</span>
                <strong className="sum-value good">{fmtMoney(stats.adoptedSave)}</strong>
                <span className="sum-unit">/板</span>
              </span>
              <span
                className="sum-stat"
                title={`待决策潜在 / 板；${stats.suggested} 项待决策，未计入已采纳节省`}
              >
                <span className="sum-label">待决策潜在</span>
                <strong className="sum-value accent">{fmtMoney(stats.potentialSave)}</strong>
                <span className="sum-unit">/板</span>
              </span>
              <span
                className="sum-stat"
                title={`关键料覆盖 ${baseItems.length} 组：${stats.adopted} 已采纳 · ${stats.suggested} 待决策 · ${stats.hold} 暂留 · ${stats.keep} 保留`}
              >
                <span className="sum-label">关键料</span>
                <strong className="sum-value">{baseItems.length}</strong>
                <span className="sum-unit">组</span>
              </span>
              <span
                className={`sum-stat${stats.zero.length > 0 ? " danger" : " good"}`}
                title={
                  stats.zero.length > 0
                    ? `零库存：${stats.zero.join(" · ")} 待询价 / 待样`
                    : "无零库存风险"
                }
              >
                <span className="sum-label">零库存风险</span>
                {stats.zero.length > 0 ? <Icon name="alert" size={12} /> : null}
                <strong className="sum-value">{stats.zero.length}</strong>
                <span className="sum-unit">组</span>
              </span>
            </div>
          ) : null}
        </section>
      ) : null}

      {switchedCount > 0 ? (
        <div className="review-banner strategy-banner" role="status">
          <Icon name="refresh" size={15} />
          <span>
            已切换候选 <strong>{switchedCount}</strong> 项（含策略建议/单料调整，按替换级别核对封装、引脚与电路）
            {switchedSavingsPerBoard != null ? (
              <>
                {" "}
                · 合计{switchedSavingsPerBoard >= 0 ? "省" : "增"}{" "}
                <strong>{fmtMoney(Math.abs(switchedSavingsPerBoard), 4)}/板</strong>
                {boardQty > 1
                  ? `（${boardQty} 板 ${fmtMoney(Math.abs(switchedSavingsPerBoard) * boardQty, 2)}）`
                  : ""}
              </>
            ) : null}
          </span>
          <button
            className="button small"
            onClick={() => {
              setStrategy("switched");
              setOrigin("all");
              setLevel("all");
              setDecision("all");
              setSearch("");
            }}
          >
            只看这 {switchedCount} 项
          </button>
        </div>
      ) : null}

      {needsReviewCount > 0 ? (
        <div className="review-banner" role="status">
          <Icon name="alert" size={15} />
          <span>
            外部 Agent 更新了 <strong>{needsReviewCount}</strong> 项已评审数据；原人工决策已保留，并标记「待复审」。
          </span>
          <button className="button small" onClick={() => setDecision("review")}>
            只看待复审
          </button>
          <button className="button small" onClick={() => onNav("chat")}>
            查看 Agent 操作
          </button>
        </div>
      ) : null}

      <div className="filter-bar">
        <div className="search-box">
          <Icon name="search" size={14} />
          <input
            className="input"
            placeholder="搜索位号 / 型号 / 品牌 / LCSC…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        {project.source === "seed" || quotedItems > 0 ? (
          <>
        <select
          className="select"
          aria-label="策略筛选"
          value={strategy}
          onChange={(e) => setStrategy(e.target.value as StrategyFilter)}
        >
          <option value="all">全部策略</option>
          <option value="switched">已切换候选（{switchedCount}）</option>
          <option value="common">常用料命中</option>
          <option value="domestic">国产替代</option>
          <option value="cost">成本优化</option>
          <option value="risk">零库存 / 待询价</option>
          <option value="board">需改板（封装/电路）</option>
          <option value="fw">需改固件</option>
          <option value="mech">结构核样</option>
        </select>
        <select
          className="select"
          aria-label="原物料来源筛选"
          value={origin}
          onChange={(e) => setOrigin(e.target.value as OriginFilter)}
        >
          <option value="all">全部来源</option>
          <option value="overseas">海外品牌</option>
          <option value="domestic">国产品牌</option>
          <option value="unknown">未指定</option>
        </select>
        <select
          className="select"
          aria-label="替换级别筛选"
          value={level}
          onChange={(e) => setLevel(e.target.value as LevelFilter)}
        >
          <option value="all">全部替换级别</option>
          <option value="L0">指定品牌</option>
          <option value="L1">同脚位直换</option>
          <option value="L2">改封装 / 核焊盘</option>
          <option value="L3">改电路</option>
          <option value="L4">改固件 / 驱动</option>
          <option value="L5">结构核样</option>
        </select>
        <select
          className="select"
          aria-label="决策筛选"
          value={decision}
          onChange={(e) => setDecision(e.target.value as DecisionFilter)}
        >
          <option value="all">全部决策</option>
          <option value="review">待复审</option>
          <option value="adopted">已采纳</option>
          <option value="pending">待决策</option>
          <option value="hold">暂留备样</option>
          <option value="keep">保留原件</option>
          <option value="ignored">忽略</option>
        </select>
          </>
        ) : null}
        <span className="filter-hint">
          <Icon name="coins" size={13} />
          板数
        </span>
        <input
          className="input small"
          type="number"
          min={1}
          max={9999}
          value={boardQty}
          aria-label="板数"
          onChange={(e) => {
            const next = Math.max(1, Math.min(9999, Math.round(Number(e.target.value) || 1)));
            onBoardQtyChange(next);
          }}
        />
        <span className="spacer" />
        {project.source === "seed" ? (
          <label className="toggle" title="阻容/LED/测试点/保险丝默认忽略">
            <input
              type="checkbox"
              checked={showPassives}
              onChange={(e) => {
                setShowPassives(e.target.checked);
                if (e.target.checked) {
                  setDecision("all");
                  setSearch("");
                  setStrategy("all");
                }
              }}
            />
            显示阻容 {passiveGroups.length} 组
          </label>
        ) : passiveItems.length > 0 ? (
          <label
            className="toggle"
            title={
              ignorePassivesEnabled
                ? "默认忽略阻容/LED 等；勾选后在BOM表显示"
                : "设置中未启用忽略阻容，当前已显示"
            }
          >
            <input
              type="checkbox"
              checked={!ignorePassivesEnabled || showPassives}
              disabled={!ignorePassivesEnabled}
              onChange={(e) => setShowPassives(e.target.checked)}
            />
            显示阻容 {passiveItems.length} 组
          </label>
        ) : null}
      </div>

      <div className="panel table-panel">
        <div className="table-scroll">
          <table className="review">
            <colgroup>
              <col style={{ width: 108 }} />
              <col style={{ width: 226 }} />
              <col style={{ width: 246 }} />
              <col style={{ width: 104 }} />
              <col style={{ width: 152 }} />
              <col style={{ width: 150 }} />
              <col style={{ width: 78 }} />
              <col style={{ width: 100 }} />
            </colgroup>
            <thead>
              <tr>
                <th>位号 / 功能</th>
                <th>原需求 / 原物料·来源</th>
                <th>当前候选 / 建议·常用料</th>
                <th>替换级别</th>
                <th
                  aria-sort={sortKey === "unit" ? (sortDir === "desc" ? "descending" : "ascending") : "none"}
                >
                  <button
                    type="button"
                    className={`th-sort${sortKey === "unit" ? " active" : ""}`}
                    title="按单颗价格排序，默认从高到低；再点切换升序/降序"
                    onClick={() => toggleSort("unit")}
                  >
                    单价（￥/颗）
                    <span className="sort-arrow">{sortKey === "unit" ? (sortDir === "desc" ? "↓" : "↑") : "↕"}</span>
                  </button>
                </th>
                <th
                  aria-sort={sortKey === "board" ? (sortDir === "desc" ? "descending" : "ascending") : "none"}
                >
                  <button
                    type="button"
                    className={`th-sort${sortKey === "board" ? " active" : ""}`}
                    title="按整板成本排序，默认从高到低；再点切换升序/降序"
                    onClick={() => toggleSort("board")}
                  >
                    整板价格（￥/板）
                    <span className="sort-arrow">{sortKey === "board" ? (sortDir === "desc" ? "↓" : "↑") : "↕"}</span>
                  </button>
                </th>
                <th>库存</th>
                <th>决策</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((item) => {
                const cand = activeCandidate(item);
                const common = matchCommonPart(library, item, cand);
                const costs = itemCosts(item, boardQty);
                const origUnit = partsUnitPrice(item.origParts, boardQty);
                const activeUnit = cand ? partsUnitPrice(cand.parts, boardQty) : origUnit;
                const boardCost = cand ? costs.cand : costs.orig;
                const boardSave =
                  cand && costs.orig != null && boardCost != null ? costs.orig - boardCost : null;
                const boardSavePct =
                  boardSave != null && costs.orig != null && costs.orig > 0 ? boardSave / costs.orig : null;
                const selected = item.id === selectedId;
                const target = cand ?? null;
                return (
                  <tr
                    key={item.id}
                    className={selected ? "selected" : undefined}
                    onClick={() => onSelect(item.id)}
                    title={item.note}
                  >
                    <td className="c-ref">
                      <div className="ref-main">
                        <span className="ref" title={item.refs}>
                          {item.refsShort ?? item.refs}
                        </span>
                        <span className="qty">{item.qtyLabel ?? `×${item.qty}`}</span>
                      </div>
                      <div className="cell-sub">
                        {item.tags?.includes("未命中原型号") && <strong title="按参数估价，原型号未查到">参数估价 · </strong>}
                        {item.tags?.includes("原型号冲突") && <strong title="候选按参数估价，原型号与目录参数不符">型号冲突 · </strong>}
                        {item.fnLabel}
                      </div>
                    </td>
                    <td className="c-orig">
                      {item.origBrand || item.origMpn || item.origLcsc || item.origPackage ? (
                        <>
                          <div className="cell-main">
                            <span className="brand">{item.origBrand}</span>
                            <span className="mpn">{item.origMpn}</span>
                          </div>
                          <div className="cell-sub">
                            <span className={originClass(item.origOrigin)}>
                              {ORIGIN_LABEL[item.origOrigin]}
                            </span>
                            <span className="sep">·</span>
                            {item.origLcsc ? <span className="mono">{item.origLcsc}</span> : <span>—</span>}
                            <span className="sep">·</span>
                            <span title={item.origNote}>{item.origPackage || "—"}{item.tags?.includes("阻容估算") ? "（估）" : ""}</span>
                          </div>
                        </>
                      ) : (
                        <>
                          <div className="cell-main">
                            <span className="brand">原需求</span>
                            <span className="mpn">{item.category}</span>
                          </div>
                          <div className="cell-sub">{item.origNote ?? item.note ?? "等待分析"}</div>
                        </>
                      )}
                    </td>
                    <td className="c-sug">
                      {target ? (
                        <>
                          <div className="cell-main">
                            <span className="brand">{target.brand}</span>
                            <span className="mpn">{target.mpn}</span>
                          </div>
                          <div className="cell-sub">
                            <a
                              className="lcsc-link mono"
                              href={lcscHref(target.lcsc)}
                              target="_blank"
                              rel="noreferrer"
                              onClick={(e) => e.stopPropagation()}
                            >
                              {target.lcsc}
                            </a>
                            {common ? (
                              <span className="badge tiny accent">
                                <Icon name="star" size={10} />
                                常用料命中
                              </span>
                            ) : null}
                            {target.stock === 0 ? <span className="badge tiny danger">零库存</span> : null}
                            {item.candidates.length > 1 && target.id !== item.candidates[0].id ? (
                              <span
                                className="badge tiny accent"
                                title="策略建议直换：不改电路，左右规格相同表示满足需求"
                              >
                                {replacementKindLabel(target.levels)}
                              </span>
                            ) : null}
                          </div>
                        </>
                      ) : item.candidates.length === 0 ? (
                        <>
                          <div className="cell-main">
                            <span className="mpn" style={{ fontWeight: 500 }}>
                              {project.source === "seed" ? "待补充候选" : quotedItems > 0 ? "未匹配到候选" : "未查价"}
                            </span>
                          </div>
                          <div className="cell-sub">
                            {project.source === "seed"
                              ? (item.origNote ?? item.note ?? "导入分析结果后填入候选")
                              : quotedItems > 0
                                ? "可点下方「立创搜索」或「调整此料」手动核对"
                                : "点上方「立创查价」获取候选与价格"}
                          </div>
                        </>
                      ) : (
                        <>
                          <div className="cell-main">
                            <span className="mpn" style={{ fontWeight: 500 }}>
                              无需替代
                            </span>
                          </div>
                          <div className="cell-sub">
                            {item.keepReason ?? "保持原件"}
                            {common ? (
                              <>
                                <span className="sep">·</span>
                                <span className="badge tiny accent">
                                  <Icon name="star" size={10} />
                                  常用料
                                </span>
                              </>
                            ) : null}
                          </div>
                        </>
                      )}
                    </td>
                    <td>
                      {target ? (
                        <div className="tag-row" style={{ marginTop: 0 }}>
                          {target.levels.map((l) => (
                            <span key={l} className={`level-pill tone-${levelTone(l)}`} title={LEVEL_LABEL[l]}>
                              {LEVEL_TINY[l]}
                            </span>
                          ))}
                        </div>
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                    <td className="c-unit-price">
                      {activeUnit != null ? (
                        <>
                          <div className="unit-price-line">
                            <span className="unit-price">{fmtMoney(activeUnit)}</span>
                            <span className="unit-qty">{item.qtyLabel ?? `×${item.qty} 颗`}</span>
                          </div>
                          <div className="cell-sub">
                            {origUnit != null && Math.abs(origUnit - activeUnit) > 1e-9 ? (
                              <>
                                原单价 <span className="price-old">{fmtMoney(origUnit)}</span>
                              </>
                            ) : (
                              `按 ${boardQty} 板阶梯价`
                            )}
                          </div>
                        </>
                      ) : (
                        <>
                          <span className="price-missing">—</span>
                          <div className="cell-sub">{cand ? "候选未报价" : "未报价"}</div>
                        </>
                      )}
                    </td>
                    <td className="c-board-price">
                      {boardCost != null ? (
                        <>
                          <div className="board-price-line">
                            <span className="price-new">{fmtMoney(boardCost)}</span>
                            <span className="price-per">/板</span>
                          </div>
                          <div className="cell-sub">
                            {boardSave != null && Math.abs(boardSave) > 1e-9 ? (
                              <>
                                <span className={`delta ${boardSave >= 0 ? "save" : "cost"}`}>
                                  {boardSave >= 0 ? "省" : "贵"} {fmtMoney(Math.abs(boardSave))}/板
                                </span>
                                {boardSavePct != null ? (
                                  <span>
                                    · {boardSave >= 0 ? "−" : "+"}
                                    {fmtPct(Math.abs(boardSavePct))}
                                  </span>
                                ) : null}
                              </>
                            ) : cand ? (
                              <span>当前候选</span>
                            ) : (
                              <span>原物料</span>
                            )}
                          </div>
                        </>
                      ) : (
                        <>
                          <span className="price-missing">—</span>
                          <div className="cell-sub">{cand ? "候选未报价" : "未报价"}</div>
                        </>
                      )}
                    </td>
                    <td>
                      {target ? (
                        <>
                          <div
                            className={`stock-main ${
                              target.stock === 0 ? "zero" : target.stock < boardQty * item.qty ? "low" : ""
                            }`}
                          >
                            {target.stock === 0 ? <Icon name="alert" size={12} /> : null}
                            {fmtStock(target.stock)}
                          </div>
                          <div className="stock-note">
                            {target.stock === 0
                              ? "零库存"
                              : target.moq && target.moq > 1
                                ? `MOQ ${target.moq}`
                                : "现货"}
                          </div>
                        </>
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                    <td>
                      <div className="decision-cell">
                        <span className={decisionBadgeClass(item.decision)}>{DECISION_LABEL[item.decision]}</span>
                        {item.needsReview ? <span className="badge tiny warn">待复审</span> : null}
                        {isAdopted(item.decision) && target?.levels.some((l) => l >= "L2") ? (
                          <span className="row-note-icon" title="需改板或改固件/结构，变更单已列出">
                            <Icon name="file" size={11} />
                          </span>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                );
              })}
              {filtered.length === 0 ? (
                <tr>
                  <td colSpan={8}>
                    <div className="empty-state">
                      <Icon name="search" size={20} />
                      <span>没有符合筛选条件的物料组</span>
                      <button
                        className="button small"
                        onClick={() => {
                          setSearch("");
                          setStrategy("all");
                          setOrigin("all");
                          setLevel("all");
                          setDecision("all");
                        }}
                      >
                        清除筛选
                      </button>
                    </div>
                  </td>
                </tr>
              ) : null}
              {project.source === "seed" ? (
                <tr className="passive-row">
                  <td colSpan={8}>
                    <button className="passive-toggle" onClick={() => setShowPassives((v) => !v)}>
                      <Icon name={showPassives ? "chevron-down" : "chevron-right"} size={13} />
                      <span>
                        阻容 / LED / 测试点 / 保险丝 共 {passiveGroups.length} 组已忽略（默认不评审）
                      </span>
                      <span className="muted" style={{ marginLeft: "auto", fontSize: 10.5 }}>
                        {showPassives ? "点击收起" : "点击展开明细"}
                      </span>
                    </button>
                    {showPassives ? (
                      <div className="passive-list">
                        {passiveGroups.map((p) => (
                          <div key={p.refs} className="passive-entry">
                            <span className="mono">{p.refs}</span>
                            <span className="p-val">{p.value}</span>
                            {p.dnp ? <span className="badge tiny">DNP</span> : null}
                            <span className="p-fp">{p.footprint}</span>
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </td>
                </tr>
              ) : hiddenPassiveCount > 0 ? (
                <tr className="passive-row">
                  <td colSpan={8}>
                    <button className="passive-toggle" onClick={() => setShowPassives(true)}>
                      <Icon name="chevron-right" size={13} />
                      <span>
                        阻容 / LED / 测试点 / 保险丝 共 {hiddenPassiveCount} 组已忽略（默认不评审）
                      </span>
                      <span className="muted" style={{ marginLeft: "auto", fontSize: 10.5 }}>
                        点击展开明细
                      </span>
                    </button>
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
        <div className="table-footer">
          <span>
            显示 {filtered.length} / {baseItems.length} 组
            {hiddenPassiveCount > 0 ? "关键料" : "物料"}
            {hiddenPassiveCount > 0
              ? ` · 已忽略 ${hiddenPassiveCount} 组阻容 / LED / 测试点 / 保险丝`
              : project.source === "seed"
                ? ` · 已忽略 ${passiveGroups.length} 组阻容 / LED / 测试点 / 保险丝`
                : " · 来源：导入项目（CLI result / project.json / BOM）"}
          </span>
          <span>
            板数 {boardQty}
            {project.source === "seed" ? ` · 价格/库存快照 ${SNAPSHOT_DATE}` : ""} · 估算不含贴片费/税运/损耗
          </span>
        </div>
      </div>

      <DetailDrawer
        key={selectedItem?.id ?? "none"}
        item={selectedItem}
        library={library}
        boardQty={boardQty}
        collapsed={detailCollapsed}
        onToggleCollapse={() => setDetailCollapsed((v) => !v)}
        onDecision={(d) => {
          if (!selectedItem) return;
          onDecision(selectedItem.id, d);
          if (d === "adopted_verified") toast(`${selectedItem.refs} 已标记为「采用·已验证」，已计入节省`);
          if (d === "adopted_pending") toast(`${selectedItem.refs} 已标记为「采用·待验证」，请关闭验证项`);
          if (d === "hold") toast(`${selectedItem.refs} 已改为「暂留备样」，不计入已采纳节省`);
          if (d === "keep") toast(`${selectedItem.refs} 已改为「保留原件」`);
        }}
        onSelectCandidate={(candidateId) => {
          if (!selectedItem) return;
          onSelectCandidate(selectedItem.id, candidateId);
        }}
        onAddCommon={() => {
          if (!selectedItem) return;
          onAddCommon(selectedItem, activeCandidate(selectedItem));
        }}
        toast={toast}
        verifyChecks={verifyChecks}
        onToggleVerify={onToggleVerify}
        onOpenSearch={onOpenSearch}
        onDeleteCache={onDeleteCache}
        pickerPick={pickerPick}
        onPickerPickConsumed={onPickerPickConsumed}
        onCompareAdjust={onCompareAdjust}
        onAgentAdjust={onAgentAdjust}
        onApplyAdjust={onApplyAdjust}
        onSubmitVersion={onSubmitVersion}
      />

      {quoteDialog ? (
        <QuoteModal
          force={quoteDialog.force}
          interrupted={quoteDialog.interrupted}
          itemCount={items.length}
          initialSilent={silentLookup}
          systemCheck={systemCheck}
          systemCheckLoading={systemCheckLoading}
          onRefreshSystemCheck={onRefreshSystemCheck}
          onClose={() => setQuoteDialog(null)}
          onConfirm={(silent) => {
            const force = quoteDialog.force;
            setQuoteDialog(null);
            void handleQuote(force, silent);
          }}
          toast={toast}
        />
      ) : null}
        </>
      )}
    </div>
  );
}
