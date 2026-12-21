import { useEffect, useState } from "react";
import { postMaterialAnalysis, type MaterialAnalysis } from "./api";
import AdjustPanel from "./AdjustPanel";
import { Icon } from "./icons";
import { DECISION_LABEL, ORIGIN_LABEL, LEVEL_LABEL } from "./data";
import type { Candidate, CommonPart, Decision, MaterialComparison, PickerPick, ReviewItem } from "./types";
import {
  activeCandidate,
  decisionBadgeClass,
  fmtMoney,
  fmtPct,
  fmtStock,
  itemCosts,
  lcscHref,
  levelTone,
  matchCommonPart,
  originClass,
  partsCostPerBoard,
  replacementKindLabel,
  unitPrice,
} from "./utils";

function AskBlock({ item, onSearch }: {
  item: ReviewItem;
  onSearch: (itemId: string, query?: string) => void | Promise<void>;
}) {
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [answer, setAnswer] = useState<MaterialAnalysis>();
  const submit = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    setAnswer(undefined);
    try {
      setAnswer(await postMaterialAnalysis(item.id, q));
    } catch (err) {
      setError(err instanceof Error ? err.message : "AI 核对失败，请检查 PI-agent 连接。");
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <div className="ask-row">
        <input className="input" placeholder="核对型号、参数和封装（可补充问题）" aria-label="单料 AI 核对问题"
          maxLength={320} value={q} disabled={busy} onChange={e => setQ(e.target.value)}
          onKeyDown={e => { if (e.key === "Enter" && !e.nativeEvent.isComposing) void submit(); }} />
        <button className="button small" onClick={() => void submit()} disabled={busy}>
          <Icon name="sparkles" size={12} />
          {busy ? "核对中…" : "AI 核对"}
        </button>
      </div>
      <div className="tb-note muted">通过已配置的 PI 模型分析本行与候选，不自动改料。</div>
      {error && <div className="ask-reply" role="alert">{error}</div>}
      {answer && <div className="ask-reply" role="status" style={{ overflowWrap: "anywhere" }}>
        <strong>AI 建议　</strong>{answer.finding}{"\n"}
        <strong>请核对　</strong>{answer.check}
        {answer.query && <div style={{marginTop: 6}}>
          <button className="button small" onClick={() => void onSearch(item.id, answer.query)} title={answer.query}>
            <Icon name="search" size={12} /> 立创搜索 {answer.query.slice(0, 24)}
          </button>
        </div>}
      </div>}
    </>
  );
}

export default function DetailDrawer({
  item,
  library,
  boardQty,
  collapsed,
  onToggleCollapse,
  onDecision,
  onSelectCandidate,
  onAddCommon,
  toast,
  verifyChecks,
  onToggleVerify,
  onOpenSearch,
  onDeleteCache,
  pickerPick,
  onPickerPickConsumed,
  onCompareAdjust,
  onAgentAdjust,
  onApplyAdjust,
  onSubmitVersion,
}: {
  item: ReviewItem | undefined;
  library: CommonPart[];
  boardQty: number;
  collapsed: boolean;
  onToggleCollapse: () => void;
  onDecision: (decision: Decision) => void;
  onSelectCandidate: (candidateId: string) => void;
  onAddCommon: () => void;
  toast: (message: string) => void;
  verifyChecks: Record<string, boolean>;
  onToggleVerify: (key: string) => void;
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
  onSubmitVersion: (payload?: { version?: string; note?: string }) => Promise<{ summary?: string }>;
}) {
  const [adjustOpen, setAdjustOpen] = useState(false);
  const [cacheDeleting, setCacheDeleting] = useState(false);

  const handleDeleteCache = async () => {
    if (!item || cacheDeleting) return;
    setCacheDeleting(true);
    try {
      await onDeleteCache(item.id);
    } catch {
      // App already surfaced the API error via toast.
    } finally {
      setCacheDeleting(false);
    }
  };

  useEffect(() => {
    if (!pickerPick || !item) return;
    if (collapsed) onToggleCollapse();
    setAdjustOpen(true);
  }, [pickerPick?.at]);

  if (!item) {
    return (
      <section className="detail panel collapsed">
        <div className="detail-head">
          <div className="detail-empty">选择一行查看候选、数据手册证据与验证清单</div>
        </div>
      </section>
    );
  }

  const cand = activeCandidate(item);
  const analysis = <AskBlock item={item} onSearch={onOpenSearch}
    key={JSON.stringify([item.id, item.origLcsc, item.origMpn, item.origValue, item.origPackage, cand?.id, cand?.lcsc, cand?.mpn])} />;
  const candIndex = cand ? item.candidates.findIndex((c) => c.id === cand.id) : -1;
  const updatedAt = item.lastAgentUpdate
    ? new Date(item.lastAgentUpdate).toLocaleString("zh-CN", {
        hour12: false,
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "";
  const costs = itemCosts(item, boardQty);
  const firstCandidate = item.candidates[0];
  const switched = !!cand && item.candidates.length > 1 && cand.id !== firstCandidate.id;
  const firstCandidateCost = firstCandidate
    ? partsCostPerBoard(firstCandidate.parts, boardQty)
    : null;
  const activeCandidateCost = cand ? partsCostPerBoard(cand.parts, boardQty) : null;
  const compareBase = costs.orig ?? (switched ? firstCandidateCost : null);
  const compareActive = costs.cand ?? activeCandidateCost;
  const compareSave =
    compareBase != null && compareActive != null ? compareBase - compareActive : costs.save;
  const comparePct =
    compareBase != null && compareBase > 0 && compareSave != null
      ? compareSave / compareBase
      : costs.pct;
  const common = matchCommonPart(library, item, cand);
  const checkedCount = cand ? cand.verify.filter((v) => verifyChecks[`${item.id}::${v}`]).length : 0;
  const passCount = cand ? cand.checks.filter((c) => c.status === "pass").length : 0;
  const allChecksDone = cand ? checkedCount === cand.verify.length && cand.verify.length > 0 : false;

  return (
    <section className={`detail panel${collapsed ? " collapsed" : ""}${!collapsed && adjustOpen ? " adjusting" : ""}`}>
      <div className="detail-head">
        <div className="detail-head-title">
          <span className="ref" title={item.refs}>{item.refsShort ?? item.refs}</span>
          <span className="fn">{item.fnLabel}</span>
          <span className="muted">·</span>
          <span className="mono">{item.origMpn}</span>
          {cand ? (
            <>
              <span className="muted">→</span>
              <strong>
                {cand.brand} {cand.mpn}
              </strong>
            </>
          ) : (
            <strong>保持原件</strong>
          )}
        </div>
        {item.needsReview ? (
          <span
            className="badge tiny warn"
            title="外部 Agent 更新了本行数据，原人工决策已保留；请复核后重新点选决策按钮"
          >
            待复审
          </span>
        ) : null}
        {!collapsed ? (
          <>
            {cand ? (
              <div className="decision-group" role="group" aria-label="决策">
                <button
                  className={`decision-btn${item.decision === "adopted_verified" ? " active" : ""}`}
                  data-tone="success"
                  onClick={() => onDecision("adopted_verified")}
                  title="采用，并已核对验证项"
                >
                  <Icon name="check" size={12} />
                  采用
                </button>
                <button
                  className={`decision-btn${item.decision === "adopted_pending" ? " active" : ""}`}
                  data-tone="warn"
                  onClick={() => onDecision("adopted_pending")}
                  title="采用，但验证项未关闭"
                >
                  待验证
                </button>
                <button
                  className={`decision-btn${item.decision === "hold" ? " active" : ""}`}
                  data-tone="muted"
                  onClick={() => onDecision("hold")}
                >
                  暂留
                </button>
                <button
                  className={`decision-btn${item.decision === "keep" ? " active" : ""}`}
                  data-tone="accent"
                  onClick={() => onDecision("keep")}
                >
                  保留
                </button>
              </div>
            ) : item.candidates.length === 0 ? (
              <span className="badge soft">待查价</span>
            ) : (
              <span className="badge online">
                <Icon name="check" size={11} />
                无需替代
              </span>
            )}
            <button
              className={`button small${adjustOpen ? " active" : ""}`}
              onClick={() => {
                if (collapsed) onToggleCollapse();
                setAdjustOpen((v) => !v);
              }}
              title="调整这一组物料：打开立创搜索、查询型号/LCSC 编号对比价格与参数，或让 Agent 只针对本料跑一个结果"
            >
              调整此料
            </button>
            <details className="more-menu detail-more">
              <summary className="button small" title="更多物料操作">
                更多
              </summary>
              <div className="more-menu-pop" role="menu">
                <button
                  role="menuitem"
                  onClick={(event) => {
                    event.currentTarget.closest("details")?.removeAttribute("open");
                    void onOpenSearch(item.id);
                  }}
                >
                  <Icon name="external" size={12} />
                  立创搜索
                </button>
                {cand ? (
                  <button
                    role="menuitem"
                    disabled={!!common}
                    onClick={(event) => {
                      event.currentTarget.closest("details")?.removeAttribute("open");
                      onAddCommon();
                    }}
                    title={common ? `已在常用料库：${common.scenarioTags.join(" / ")}` : "把当前建议加入常用料库"}
                  >
                    <Icon name="star" size={12} />
                    {common ? "已在常用料" : "设为常用料"}
                  </button>
                ) : null}
                <button
                  role="menuitem"
                  disabled={cacheDeleting}
                  onClick={(event) => {
                    event.currentTarget.closest("details")?.removeAttribute("open");
                    void handleDeleteCache();
                  }}
                  title={`删除 ${item.origMpn || item.origLcsc || item.refs} 的本地抓取缓存文件；不改动当前候选与决策，下次查询/自动找料会实时获取`}
                >
                  <Icon name={cacheDeleting ? "refresh" : "trash"} size={12} />
                  {cacheDeleting ? "删除中…" : "清除缓存"}
                </button>
              </div>
            </details>
          </>
        ) : null}
        <button
          className="icon-button detail-collapse-btn"
          onClick={onToggleCollapse}
          title={collapsed ? "展开详情" : "收起详情"}
          aria-label={collapsed ? "展开详情" : "收起详情"}
        >
          <Icon name={collapsed ? "chevron-down" : "chevron-up"} size={16} />
        </button>
      </div>

      {!collapsed && adjustOpen ? (
        <AdjustPanel
          item={item}
          boardQty={boardQty}
          onOpenSearch={onOpenSearch}
          pickerPick={pickerPick}
          onPickerPickConsumed={onPickerPickConsumed}
          onCompare={onCompareAdjust}
          onAgentAdjust={onAgentAdjust}
          onApply={onApplyAdjust}
          onSubmitVersion={onSubmitVersion}
          onClose={() => setAdjustOpen(false)}
        />
      ) : null}

      {collapsed ? null : cand ? (
        <div className="detail-body">
          {/* Column 1: candidate + specs + rationale */}
          <div className="detail-col">
            {item.needsReview ? (
              <div className="ask-reply review-warn-box">
                <Icon name="alert" size={12} style={{ verticalAlign: "-2px", marginRight: 4 }} />
                外部 Agent 更新了本行数据{updatedAt ? `（${updatedAt}）` : ""}
                ；你之前的人工决策已保留。请复核候选后重新点选决策按钮确认。
              </div>
            ) : null}
            <h4>
              当前候选 / 建议
              <span className="count">
                · 候选 {candIndex + 1} / {item.candidates.length}
              </span>
            </h4>
            {item.candidates.length > 1 ? (
              <div className="cand-switcher" role="tablist" aria-label="候选列表">
                {item.candidates.map((c) => (
                  <button
                    key={c.id}
                    role="tab"
                    aria-selected={c.id === cand.id}
                    className={`cand-chip${c.id === cand.id ? " active" : ""}`}
                    onClick={() => onSelectCandidate(c.id)}
                    title={`${c.brand} ${c.mpn}${c.lcsc ? ` · ${c.lcsc}` : ""}`}
                  >
                    {c.brand} {c.mpn}
                  </button>
                ))}
              </div>
            ) : null}
            <div className="cand-title">
              <span className="cand-brand">{cand.brand}</span>
              <span className="cand-mpn">{cand.mpn}</span>
              {cand.lcsc ? (
                <a
                  className="cand-lcsc"
                  href={lcscHref(cand.lcsc)}
                  target="_blank"
                  rel="noreferrer"
                  onClick={(e) => e.stopPropagation()}
                >
                  {cand.lcsc} ↗
                </a>
              ) : (
                <span className="cand-lcsc muted">未编码</span>
              )}
            </div>
            <div className="tag-row">
              <span className={originClass(cand.origin)}>{ORIGIN_LABEL[cand.origin]}</span>
              {cand.levels.map((l) => (
                <span key={l} className={`level-pill tone-${levelTone(l)}`} title={LEVEL_LABEL[l]}>
                  {LEVEL_LABEL[l]}
                </span>
              ))}
              {item.candidates.length > 1 && cand.id !== item.candidates[0].id ? (
                <span className="badge tiny accent" title="策略建议直换，不改变电路或性能">
                  {replacementKindLabel(cand.levels)}
                </span>
              ) : null}
              {common ? (
                <span className="badge tiny accent" title={`常用料库：${common.mpn} · ${common.rank}`}>
                  <Icon name="star" size={10} />
                  常用料命中
                </span>
              ) : (
                <span className="badge tiny soft">常用料未命中</span>
              )}
            </div>
            <div className="cand-note">{cand.changeNote}</div>
            <div className="muted" style={{ fontSize: 10.5, lineHeight: 1.45, marginTop: 4 }}>
              规格对比：左列是原方案，右列是当前候选；两列相同表示同规格未变更。
            </div>
            <table className="spec-table">
              <tbody>
                {cand.specs.map((spec) => (
                  <tr key={spec.label}>
                    <th>{spec.label}</th>
                    <td className="old">{spec.orig}</td>
                    <td className={`new${spec.same === false ? " changed" : ""}`}>{spec.cand}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="ask-reply" style={{ marginTop: 8 }}>
              <Icon name="sparkles" size={12} style={{ verticalAlign: "-2px", marginRight: 4 }} />
              <strong>为什么是它：</strong>
              {cand.rationale}
            </div>
          </div>

          {/* Column 2: checks + verification checklist */}
          <div className="detail-col">
            <h4>
              数据手册核验
              <span className="count">
                · 通过 {passCount}/{cand.checks.length}
              </span>
            </h4>
            <div className="check-list">
              {cand.checks.map((check) => (
                <div key={check.label} className={`check-item ${check.status}`}>
                  <span className="check-icon">
                    <Icon
                      name={check.status === "pass" ? "check" : check.status === "warn" ? "alert" : "info"}
                      size={13}
                    />
                  </span>
                  <div className="check-body">
                    <span className="check-label">{check.label}</span>
                    {check.page ? <span className="check-meta">{check.page}</span> : null}
                    {check.note ? <span className="check-note">{check.note}</span> : null}
                  </div>
                </div>
              ))}
            </div>

            <h4 style={{ marginTop: 11 }}>
              验证清单
              <span className="verify-progress">
                {checkedCount}/{cand.verify.length} 已核对
              </span>
            </h4>
            <div className="verify-list">
              {cand.verify.map((v) => {
                const key = `${item.id}::${v}`;
                const checked = !!verifyChecks[key];
                return (
                  <label key={v} className={`verify-item${checked ? " done" : ""}`}>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => onToggleVerify(key)}
                    />
                    <span>{v}</span>
                  </label>
                );
              })}
            </div>
            {allChecksDone && item.decision === "adopted_pending" ? (
              <div className="ask-reply" style={{ marginTop: 8 }}>
                <Icon name="check" size={12} style={{ verticalAlign: "-2px", marginRight: 4 }} />
                验证项已全部勾选。可将状态从「待验证」改为「采用」。
              </div>
            ) : null}
          </div>

          {/* Column 3: risks, sources, Taobao, ask AI */}
          <div className="detail-col third">
            <h4>核对型号与参数</h4>
            {analysis}
            <h4 style={{marginTop: 10}}>风险与渠道</h4>
            <ul className="risk-list">
              {cand.risks.map((risk) => (
                <li key={risk}>
                  <Icon name="alert" size={12} />
                  <span>{risk}</span>
                </li>
              ))}
            </ul>
            <div className="meta-rows" style={{ marginTop: 8 }}>
              <div>
                <strong>单价（按 {boardQty} 板）：</strong>
                {cand.parts.length > 0
                  ? cand.parts
                      .map((p) => {
                        const unit = unitPrice(p.price, Math.max(1, p.qtyPerBoard * boardQty));
                        return `${p.brand} ${p.mpn} ${unit == null ? "未报价" : fmtMoney(unit)} ×${p.qtyPerBoard}`;
                      })
                      .join(" + ")
                  : "未报价"}
              </div>
              <div>
                <strong>每板成本：</strong>
                {compareBase != null && compareActive != null ? (
                  <>
                    {fmtMoney(compareBase)} → {fmtMoney(compareActive)}
                    {compareSave != null && comparePct != null ? (
                      <>
                        {" "}
                        （{compareSave >= 0 ? "省" : "贵"} {fmtMoney(Math.abs(compareSave))}/板 ·{" "}
                        {fmtPct(Math.abs(comparePct))}
                        {boardQty > 1
                          ? `；${boardQty} 板${compareSave >= 0 ? "省" : "多"} ${fmtMoney(
                              Math.abs(compareSave) * boardQty,
                              2,
                            )}`
                          : ""}
                        ）
                      </>
                    ) : null}
                  </>
                ) : compareActive != null ? (
                  <>
                    {fmtMoney(compareActive)} <span className="muted">（候选价 · 每板）</span>
                  </>
                ) : (
                  "—"
                )}
              </div>
              <div>
                <strong>库存：</strong>
                {fmtStock(cand.stock)}
                {cand.moq ? ` · MOQ ${cand.moq}` : ""}
                {cand.stockNote ? ` · ${cand.stockNote}` : ""}
              </div>
              {cand.parts[0]?.price ? (
                <div>
                  <strong>价格来源：</strong>
                  {cand.parts[0].price.source} · 快照 {cand.parts[0].price.capturedAt}
                  {cand.parts[0].price.note ? ` · ${cand.parts[0].price.note}` : ""}
                </div>
              ) : null}
              {cand.datasheetNote ? (
                <div>
                  <strong>数据手册：</strong>
                  {cand.datasheetNote}
                </div>
              ) : null}
              {item.origNote ? (
                <div>
                  <strong>需求：</strong>
                  {item.origNote}
                </div>
              ) : null}
              {item.note ? (
                <div>
                  <strong>评审备注：</strong>
                  {item.note}
                </div>
              ) : null}
            </div>

            <div className="taobao-box">
              <div className="tb-head">
                <Icon name="shopping" size={13} />
                淘宝参考价
                {cand.taobaoRef ? <span className="badge tiny warn">仅参考</span> : <span className="badge tiny">未采集</span>}
              </div>
              {cand.taobaoRef ? (
                <div>
                  ¥{cand.taobaoRef.price.toFixed(1)} · {cand.taobaoRef.note}（{cand.taobaoRef.when}）
                </div>
              ) : (
                <div className="tb-note">零售/散新/拆机价，仅作渠道参考；不计入立创商城报价与节省。</div>
              )}
              <div className="taobao-actions">
                <button
                  className="button small"
                  onClick={() => {
                    const query = encodeURIComponent(cand.mpn.replace(/\s*\/\s*/g, " ").split(" ")[0]);
                    window.open(`https://s.taobao.com/search?q=${query}`, "_blank", "noopener,noreferrer");
                  }}
                >
                  <Icon name="external" size={12} />
                  在淘宝搜索
                </button>
                <button
                  className="button small"
                  onClick={() => toast("原型：淘宝参考价手动/辅助采集在 M2 接入")}
                >
                  手动录入
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : item.candidates.length === 0 ? (
        <div className="kept-detail">
          <div>
            <h4>物料信息</h4>
            <div className="cand-title">
              <span className="cand-brand">{item.category}</span>
              <span className="cand-mpn">{item.fnLabel}</span>
            </div>
            <div className="tag-row">
              <span className={originClass(item.origOrigin)}>{ORIGIN_LABEL[item.origOrigin]}</span>
              <span className="badge tiny soft">待查价</span>
            </div>
            <div className="meta-rows" style={{ marginTop: 6 }}>
              <div>
                <strong>需求数量：</strong>×{item.qty}
              </div>
              <div>
                <strong>来源说明：</strong>
                {item.origNote ?? item.note ?? "等待查价"}
              </div>
              <div>
                <strong>下一步：</strong>
                点上方「立创查价」自动查价格与候选；也可以点「立创搜索」或「调整此料」手动核对/录入。
              </div>
            </div>
          </div>
          <div>
            <h4>核对未匹配物料</h4>
            {analysis}
          </div>
        </div>
      ) : (
        <div className="kept-detail">
          <div>
            <h4>原物料</h4>
            <div className="cand-title">
              <span className="cand-brand">{item.origBrand}</span>
              <span className="cand-mpn">{item.origMpn}</span>
            </div>
            <div className="tag-row">
              <span className={originClass(item.origOrigin)}>{ORIGIN_LABEL[item.origOrigin]}</span>
              <span className="badge tiny soft">{item.origPackage}</span>
            </div>
            <div className="meta-rows" style={{ marginTop: 6 }}>
              <div>
                <strong>LCSC：</strong>
                <span className="mono">{item.origLcsc}</span>
              </div>
              <div>
                <strong>结论：</strong>
                {item.keepReason ?? "保持原件，无需替代"}
              </div>
              <div>
                <strong>说明：</strong>
                {item.origNote ?? "国产 / 常用料 / 指定品牌；本行不产生替代变更。"}
              </div>
            </div>
          </div>
          <div>
            {analysis}
            <h4>常用料命中</h4>
            {common ? (
              <div className="taobao-box" style={{ marginTop: 0 }}>
                <div className="tb-head">
                  <Icon name="star" size={13} />
                  {common.brand} {common.mpn}
                  <span className="badge tiny accent">{common.rank}</span>
                </div>
                <div>{common.scenarioTags.join(" · ")}</div>
                <div className="tb-note">
                  {common.specs} · 封装 {common.package}
                </div>
                <div className="tb-note">{common.usedIn}</div>
              </div>
            ) : (
              <div className="tb-note muted">当前行未匹配到常用料库项。</div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
