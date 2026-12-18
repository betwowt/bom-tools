import { useEffect, useRef, useState } from "react";
import { Icon } from "./icons";
import type { Candidate, MaterialComparison, MaterialSnapshot, PickerPick, ReviewItem } from "./types";
import { fmtMoney, fmtPct, lcscHref } from "./utils";

interface PreviewState {
  candidate: Candidate;
  comparison: MaterialComparison;
  sourceLabel: string;
  queryUsed?: string;
}

function sourceLabelOf(source: string): string {
  if (source === "cache") return "立创缓存";
  if (source === "cli") return "立创实时查询";
  if (source === "manual") return "手动填写";
  if (source === "existing-candidate") return "现有候选";
  return source || "立创查询";
}

function snapshotLabel(snap: MaterialSnapshot | null): string {
  if (!snap) return "—";
  const brand = snap.brand ? `${snap.brand} ` : "";
  const code = snap.lcsc ? ` (${snap.lcsc})` : "";
  return `${brand}${snap.mpn || "未标注型号"}${code}`;
}

function parseSpecsText(raw: string): Record<string, string> {
  const specs: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const idx = line.search(/[=:：]/);
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const value = line.slice(idx + 1).trim();
    if (key && value) specs[key] = value;
  }
  return specs;
}

function buildLookupPayload(raw: string): { lcsc?: string; mpn?: string; query?: string } {
  const q = raw.trim();
  if (!q) return {};
  if (/^C[1-9]\d{3,9}$/i.test(q)) return { lcsc: q.toUpperCase() };
  if (/^[A-Za-z0-9][A-Za-z0-9./_+\-]*$/.test(q)) return { mpn: q };
  return { query: q };
}

export default function AdjustPanel({
  item,
  boardQty,
  onOpenSearch,
  pickerPick,
  onPickerPickConsumed,
  onCompare,
  onAgentAdjust,
  onApply,
  onSubmitVersion,
  onClose,
}: {
  item: ReviewItem;
  boardQty: number;
  onOpenSearch: (itemId: string, query?: string) => void | Promise<void>;
  pickerPick?: PickerPick | null;
  onPickerPickConsumed?: () => void;
  onCompare: (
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
  onApply: (
    itemId: string,
    candidate: Candidate,
    note?: string,
  ) => Promise<{ state: unknown; summary: string }>;
  onSubmitVersion: (payload?: { version?: string; note?: string }) => Promise<{ summary?: string }>;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [manualOpen, setManualOpen] = useState(false);
  const [manual, setManual] = useState({
    brand: "",
    mpn: "",
    lcsc: "",
    package: "",
    price: "",
    specs: "",
  });
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const [busy, setBusy] = useState<"search" | "compare" | "agent" | "apply" | "submit" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [appliedMsg, setAppliedMsg] = useState<string | null>(null);
  const [newVersion, setNewVersion] = useState("");
  const [submitMsg, setSubmitMsg] = useState<string | null>(null);

  const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));
  const consumedPickAtRef = useRef(0);

  const runCompare = async (
    payload: { lcsc?: string; mpn?: string; query?: string; manual?: Record<string, unknown>; direct?: boolean },
    queryLabel: string,
  ) => {
    setBusy("compare");
    setError(null);
    setAppliedMsg(null);
    setSubmitMsg(null);
    try {
      const result = await onCompare(item.id, payload);
      setPreview({
        candidate: result.candidate,
        comparison: result.comparison,
        sourceLabel: sourceLabelOf(result.source),
        queryUsed: queryLabel,
      });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const handleSearch = async () => {
    setBusy("search");
    setError(null);
    try {
      await onOpenSearch(item.id, query.trim() || undefined);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const handleCompare = async () => {
    const q = query.trim();
    if (!q) {
      setError("请先输入型号、立创编号（Cxxxxxx）或搜索关键词，或点「立创搜索」在软件内选料");
      return;
    }
    await runCompare(buildLookupPayload(q), q);
  };

  const handleCompareManual = async () => {
    const mpn = manual.mpn.trim();
    const lcsc = manual.lcsc.trim().toUpperCase();
    if (!mpn && !lcsc) {
      setError("手动填写至少需要型号（MPN）或立创编号");
      return;
    }
    const priceNumber = Number(manual.price);
    await runCompare(
      {
        // Manual values come straight from the user; skip the slow live lookup so this works offline/unknown parts.
        direct: true,
        manual: {
          brand: manual.brand.trim(),
          mpn,
          lcsc,
          package: manual.package.trim(),
          ...(manual.price.trim() && Number.isFinite(priceNumber) && priceNumber > 0
            ? { price: priceNumber }
            : {}),
          specs: parseSpecsText(manual.specs),
        },
      },
      mpn || lcsc || "手动填写",
    );
  };

  // A part confirmed in the in-app LCSC popup: open with its model/code and compare immediately.
  useEffect(() => {
    if (!pickerPick || pickerPick.at === consumedPickAtRef.current) return;
    consumedPickAtRef.current = pickerPick.at;
    const lcsc = pickerPick.lcsc?.trim().toUpperCase() || "";
    const mpn = pickerPick.mpn?.trim() || "";
    const label = mpn || lcsc || pickerPick.query || "立创商城选中";
    setQuery(label);
    onPickerPickConsumed?.();
    if (!lcsc && !mpn) {
      setError("立创商城未返回型号或编号；请点开商品详情页再确认，或用工具栏「复制型号」粘贴到输入框");
      return;
    }
    void runCompare(
      {
        lcsc: lcsc || undefined,
        mpn: mpn || undefined,
        manual: {
          brand: pickerPick.brand || "",
          mpn,
          lcsc,
          package: pickerPick.package || "",
        },
      },
      label,
    );
  }, [pickerPick?.at]);

  const handleAgent = async () => {
    setBusy("agent");
    setError(null);
    setAppliedMsg(null);
    setSubmitMsg(null);
    try {
      const result = await onAgentAdjust(item.id, query.trim() || undefined);
      setPreview({
        candidate: result.candidate,
        comparison: result.comparison,
        sourceLabel: `${sourceLabelOf(result.source)} · Agent 单料自动`,
        queryUsed: result.queryUsed,
      });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const handleApply = async () => {
    if (!preview) return;
    setBusy("apply");
    setError(null);
    setSubmitMsg(null);
    try {
      const result = await onApply(
        item.id,
        preview.candidate,
        `单料调整：${item.refs} ${preview.candidate.brand} ${preview.candidate.mpn}`,
      );
      setAppliedMsg(result.summary);
      setPreview(null);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const handleSubmit = async () => {
    setBusy("submit");
    setError(null);
    try {
      const result = await onSubmitVersion({
        version: newVersion.trim() || undefined,
        note: `单料调整提交：${item.refs}（${item.fnLabel}）`,
      });
      setSubmitMsg(result.summary || "新版本已提交");
      setAppliedMsg(null);
      setNewVersion("");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const comp = preview?.comparison;
  const delta = comp?.priceDeltaPerBoard ?? null;
  const batchDelta = comp?.priceDeltaBatch ?? null;
  const cheaper = delta != null && delta > 0;
  const costlier = delta != null && delta < 0;

  return (
    <div className="adjust-panel">
      <div className="adjust-head">
        <div>
          <strong>单料调整</strong>
          <span className="muted">
            {" "}
            · {item.refs} · 原方案 {item.origMpn || "未标注型号"}
            {item.origLcsc ? ` (${item.origLcsc})` : ""} · 限当前 1 组物料
          </span>
        </div>
        <button className="icon-button" onClick={onClose} title="收起单料调整" aria-label="收起单料调整">
          <Icon name="close" size={14} />
        </button>
      </div>

      <div className="adjust-row">
        <input
          className="input"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !busy) void handleCompare();
          }}
          placeholder="输入目标型号 / 立创编号 Cxxxxxx / 关键词"
          aria-label="调整目标型号或立创编号"
        />
        <button
          className="button small"
          disabled={!!busy}
          onClick={() => void handleSearch()}
          title="在软件内打开立创商城搜索选料窗口"
        >
          <Icon name="external" size={12} />
          {busy === "search" ? "打开中…" : "立创搜索"}
        </button>
        <button className="button small primary" disabled={!!busy} onClick={() => void handleCompare()}>
          {busy === "compare" ? "查询中…" : "查价对比"}
        </button>
        <button className="button small" disabled={!!busy} onClick={() => void handleAgent()} title="Agent 只针对当前这一组物料自动找一个结果，应用前由人确认">
          <Icon name="sparkles" size={12} />
          {busy === "agent" ? "运行中…" : "Agent 自动跑一料"}
        </button>
        <button
          className={`button small${manualOpen ? " active" : ""}`}
          onClick={() => setManualOpen((v) => !v)}
          title="立创缓存/查询不到时手动填写参数与价格"
        >
          手动填写
        </button>
      </div>
      <div className="muted adjust-hint">
        点「立创搜索」会在软件内打开立创商城选料窗口；点开某个商品详情后，点窗口底部「确认填入评审台」即可自动回填并对比价格与参数（也可用「复制型号」粘贴到输入框，或展开「手动填写」离线对比）。
      </div>

      {manualOpen ? (
        <div className="adjust-manual">
          <input
            className="input small"
            placeholder="品牌（可选）"
            value={manual.brand}
            onChange={(e) => setManual((m) => ({ ...m, brand: e.target.value }))}
          />
          <input
            className="input small"
            placeholder="型号 / MPN（必填其一）"
            value={manual.mpn}
            onChange={(e) => setManual((m) => ({ ...m, mpn: e.target.value }))}
          />
          <input
            className="input small"
            placeholder="立创编号 Cxxxxxx（可选）"
            value={manual.lcsc}
            onChange={(e) => setManual((m) => ({ ...m, lcsc: e.target.value }))}
          />
          <input
            className="input small"
            placeholder="封装（如 SOT-23-6）"
            value={manual.package}
            onChange={(e) => setManual((m) => ({ ...m, package: e.target.value }))}
          />
          <input
            className="input small"
            placeholder="单颗价格（数字，选填）"
            value={manual.price}
            onChange={(e) => setManual((m) => ({ ...m, price: e.target.value }))}
          />
          <textarea
            className="input small"
            placeholder="参数，每行一条，例如：电压=3.3V"
            value={manual.specs}
            onChange={(e) => setManual((m) => ({ ...m, specs: e.target.value }))}
          />
          <div className="adjust-manual-actions">
            <button className="button small primary" disabled={!!busy} onClick={() => void handleCompareManual()}>
              {busy === "compare" ? "对比中…" : "用填写值对比"}
            </button>
          </div>
        </div>
      ) : null}

      {error ? <div className="adjust-error">{error}</div> : null}
      {appliedMsg ? (
        <div className="adjust-success">
          <Icon name="check" size={12} /> {appliedMsg}
          <span className="adjust-submit-inline">
            <input
              className="input small"
              placeholder="新版本标签（可选）"
              value={newVersion}
              onChange={(e) => setNewVersion(e.target.value)}
              aria-label="新版本标签"
            />
            <button className="button small primary" disabled={!!busy} onClick={() => void handleSubmit()}>
              {busy === "submit" ? "提交中…" : "提交为新版本"}
            </button>
          </span>
        </div>
      ) : null}
      {submitMsg ? (
        <div className="adjust-success">
          <Icon name="check" size={12} /> {submitMsg}
        </div>
      ) : null}

      {preview && comp ? (
        <div className="adjust-preview">
          <div className="adjust-preview-head">
            <div className="cand-title">
              <span className="cand-brand">{preview.candidate.brand}</span>
              <span className="cand-mpn">{preview.candidate.mpn}</span>
              {preview.candidate.lcsc ? (
                <a
                  className="cand-lcsc"
                  href={lcscHref(preview.candidate.lcsc)}
                  target="_blank"
                  rel="noreferrer"
                >
                  {preview.candidate.lcsc} ↗
                </a>
              ) : (
                <span className="cand-lcsc muted">未编码</span>
              )}
              <span className="badge tiny soft">{preview.sourceLabel}</span>
              {preview.queryUsed ? <span className="muted adjust-query">查询：{preview.queryUsed}</span> : null}
            </div>
            <div className="adjust-preview-actions">
              <button
                className="button small"
                onClick={() => void onOpenSearch(item.id, preview.candidate.mpn || preview.candidate.lcsc || undefined)}
                title="在软件内用该型号立创商城搜索"
              >
                <Icon name="external" size={12} />
                立创搜索
              </button>
              <button className="button small primary" disabled={!!busy} onClick={() => void handleApply()}>
                {busy === "apply" ? "应用中…" : "应用为当前候选"}
              </button>
            </div>
          </div>

          <div className="adjust-compare-grid">
            <div>
              <span className="k">原方案</span>
              <div>{snapshotLabel(comp.original)}</div>
              <div className="muted">
                {comp.original.package || "封装未知"} · 每板{" "}
                {comp.original.costPerBoard == null ? "未报价" : fmtMoney(comp.original.costPerBoard)}
              </div>
            </div>
            <div>
              <span className="k">调整后</span>
              <div>{snapshotLabel(comp.candidate)}</div>
              <div className="muted">
                {comp.candidate.package || "封装未知"} · 每板{" "}
                {comp.candidate.costPerBoard == null ? "未报价" : fmtMoney(comp.candidate.costPerBoard)}
              </div>
            </div>
            <div>
              <span className="k">价格差异</span>
              {delta == null ? (
                <div className="muted">缺少原价或新价，无法计算价差</div>
              ) : (
                <>
                  <div className={cheaper ? "adjust-cheaper" : costlier ? "adjust-costlier" : ""}>
                    {cheaper ? "便宜 " : costlier ? "贵 " : "不增不减 "}
                    {fmtMoney(Math.abs(delta))}/板
                    {comp.pricePct != null ? `（${cheaper ? "省" : costlier ? "多" : ""} ${fmtPct(Math.abs(comp.pricePct))}）` : ""}
                  </div>
                  {boardQty > 1 && batchDelta != null ? (
                    <div className="muted">
                      {boardQty} 板合计 {batchDelta >= 0 ? "省 " : "多 "}
                      {fmtMoney(Math.abs(batchDelta), 2)}
                    </div>
                  ) : null}
                </>
              )}
            </div>
          </div>

          {comp.warnings.length > 0 ? (
            <div className="adjust-warnings">
              {comp.warnings.map((w) => (
                <div key={w}>
                  <Icon name="alert" size={12} /> {w}
                </div>
              ))}
            </div>
          ) : null}

          <table className="spec-table adjust-specs">
            <tbody>
              {comp.specs.map((spec) => (
                <tr key={spec.label}>
                  <th>{spec.label}</th>
                  <td className="old">{spec.orig}</td>
                  <td className={`new${spec.changed ? " changed" : ""}`}>{spec.cand}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="adjust-footnote muted">
            应用后只是把该候选设为当前行；点「提交为新版本」才会写入项目目录 <span className="mono">.lcsc-tmp/</span> 与差异接口（供画板 AI 复核）。
          </div>
        </div>
      ) : null}
    </div>
  );
}
