import { useEffect, useMemo, useState } from "react";
import { getProjectDiff, postProjectExport } from "./api";
import { Icon } from "./icons";
import { STATUS_NOTE, diffRows } from "./data";
import type { ProjectDiff, ProjectState } from "./types";
import { fmtMoney, fmtMoney2 } from "./utils";

const VERSION_EXTRAS: Record<string, string> = {
  RevB: "AI 初版原理图：BQ24074 / TPS63021 / TPS61165 / TCA9535 / TLV75533 / SN74LVC2G34 等 TI 料为主；BOM 无 Manufacturer / MPN / LCSC 字段。",
  RevC: "替代前基线：N16R8 模组 + CH334R；7 项 TI 功能与海外品牌连接器/传感器/麦克风；本版本是下方差异的起点。",
  RevE: "相对 RevD-CN 已应用：U15 → 矽睿 QMI8658A、U11/U12 → 敏芯 MSM261S4030H0R；完成 20 组 PCB 布局但未布线。SW4–SW6 仍为 C&K，J1/J8/SW1/U13/J3/J4 仍未应用。",
  RevF: "相对 RevE：SW4–SW6 改首韩 TS24CA 已应用；新增 H1–H4 安装柱；其余关键料同 RevE。",
  "RevF-2L": "2 层板布线完成（双面铺地版另见 RevF-2L-GND）；BOM 与 RevF 相同。",
  "RevF-2L-GND": "双层板 + 双面铺地完成、待打样；BOM 与 RevF 相同，当前最新版本。",
};

export default function VersionsPage({
  project,
  onOpenProject,
  toast,
}: {
  project: ProjectState;
  onOpenProject: () => void;
  toast: (message: string) => void;
}) {
  const [selected, setSelected] = useState(project.version);
  const isSeed = project.source === "seed";
  const [liveDiff, setLiveDiff] = useState<ProjectDiff | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const selectedVersion = project.versions.find((v) => v.name === selected) ??
    project.versions[0] ?? {
      id: "none",
      name: project.version,
      dir: "",
      date: "",
      status: "暂无版本记录",
      keyParts: 0,
      lcscCount: 0,
      costNote: "—",
      note: "暂无版本说明。",
    };

  useEffect(() => {
    if (isSeed) {
      setLiveDiff(null);
      setDiffError(null);
      return;
    }
    let cancelled = false;
    setDiffLoading(true);
    setDiffError(null);
    void getProjectDiff({ to: selected })
      .then((diff) => {
        if (!cancelled) setLiveDiff(diff);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setLiveDiff(null);
          setDiffError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setDiffLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isSeed, selected, project.version, project.importedAt]);
  const totals = useMemo(() => {
    const applied = diffRows.filter((r) => r.status === "applied");
    const pending = diffRows.filter((r) => r.status === "pending");
    const notApplied = diffRows.filter((r) => r.status === "not_applied");
    const sum = (rows: typeof diffRows) => rows.reduce((acc, r) => acc + Math.abs(r.delta ?? 0), 0);
    return {
      appliedCount: applied.length,
      pendingCount: pending.length,
      notAppliedCount: notApplied.length,
      appliedSave: sum(applied),
      pendingSave: sum(pending),
      potentialSave: sum(notApplied),
    };
  }, []);

  const isCurrentDiff = isSeed && selected === project.version;

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>
            版本与差异
            <span className="badge soft">
              {project.name} · {project.versions.length} 个版本
            </span>
          </h1>
          <p className="page-sub">
            {isSeed
              ? "对照基线 RevC 与实际 BOM 变化；把已采纳决策和「已应用 / 未应用 / 偏离」对起来"
              : "对照版本快照查看已提交的物料修改；画板 AI 可读取 /api/project/diff 或导出的差异 JSON 复核"}
          </p>
        </div>
        <div className="page-actions">
          <button className="button" onClick={onOpenProject}>
            <Icon name="folder" size={14} />
            导入新版本 / 结果
          </button>
          <button
            className="button"
            onClick={() => {
              if (isSeed) {
                toast("内置示例没有项目目录；导出功能仅用于本地导入项目");
                return;
              }
              void postProjectExport({ kind: "diff", to: selected })
                .then((result) => {
                  toast(`差异已写入项目临时目录：${result.path ?? result.dir}`);
                })
                .catch((err: unknown) => {
                  toast(err instanceof Error ? err.message : String(err));
                });
            }}
          >
            <Icon name="download" size={14} />
            导出差异 JSON
          </button>
        </div>
      </div>

      <div className="versions-layout">
        <div className="timeline">
          {project.versions.map((v) => {
            const active = v.name === selected;
            const isCurrent = v.name === project.version;
            return (
              <button
                key={v.id}
                className={`version-card${active ? " active" : ""}`}
                onClick={() => setSelected(v.name)}
              >
                <div className="version-card-top">
                  <strong>{v.name}</strong>
                  {isCurrent ? (
                    <span className="badge tiny solid-accent">当前评审</span>
                  ) : active ? (
                    <span className="badge tiny accent">已选择</span>
                  ) : null}
                  <span className="v-date">{v.date}</span>
                </div>
                <div className="version-card-note">{v.note}</div>
                <div className="version-card-stats">
                  <span>{v.status}</span>
                  <span>· 关键料 {v.keyParts} 组</span>
                  <span>· LCSC {v.lcscCount}</span>
                </div>
                <div className="version-card-stats">
                  <span>{v.costNote}</span>
                  <span className="mono" style={{ marginLeft: "auto", opacity: 0.75 }}>
                    {v.dir}
                  </span>
                </div>
              </button>
            );
          })}
        </div>

        <div className="panel diff-panel">
          {isCurrentDiff ? (
            <>
              <div className="diff-head">
                <span className="diff-title">差异明细</span>
                <span className="badge solid-muted">RevC</span>
                <span className="arrow">→</span>
                <span className="badge solid-accent">RevD-CN</span>
                <span className="badge soft">板数 100 · 人民币</span>
                <span className="spacer" />
                <span className="muted" style={{ fontSize: 11 }}>
                  来源：BOM.csv / Selection.md / Sourcing-RevD.xlsx · 2026-12-15
                </span>
              </div>
              <div style={{ padding: "10px 13px 0" }}>
                <div className="diff-summary" style={{ marginBottom: 4 }}>
                  <div className="mini-stat">
                    <div className="k">已应用节省（{totals.appliedCount} 项）</div>
                    <div className="v success">{fmtMoney(totals.appliedSave)}/板</div>
                    <div className="s">按 100 板合计 {fmtMoney2(totals.appliedSave * 100)}</div>
                  </div>
                  <div className="mini-stat">
                    <div className="k">待验证（{totals.pendingCount} 项）</div>
                    <div className="v warn">{fmtMoney(totals.pendingSave)}/板</div>
                    <div className="s">U3 已计入采用，但需先确认供货/交期</div>
                  </div>
                  <div className="mini-stat">
                    <div className="k">未应用潜在（{totals.notAppliedCount} 项）</div>
                    <div className="v">{fmtMoney(totals.potentialSave)}/板</div>
                    <div className="s">需改板 / 改固件 / 结构核样，未计入节省</div>
                  </div>
                </div>
              </div>
              <div className="diff-scroll">
                <table className="diff-table">
                  <thead>
                    <tr>
                      <th>位号 / 功能</th>
                      <th>替代前</th>
                      <th>替代后</th>
                      <th>级别</th>
                      <th>每板价差</th>
                      <th>状态</th>
                      <th>说明</th>
                    </tr>
                  </thead>
                  <tbody>
                    {diffRows.map((row) => {
                      const note = STATUS_NOTE[row.status];
                      const badgeClass =
                        note.tone === "success"
                          ? "badge tiny solid-success"
                          : note.tone === "warn"
                            ? "badge tiny solid-warn"
                            : note.tone === "accent"
                              ? "badge tiny solid-accent"
                              : note.tone === "danger"
                                ? "badge tiny danger"
                                : "badge tiny solid-muted";
                      return (
                        <tr key={row.refs}>
                          <td>
                            <div className="mono" style={{ fontWeight: 700, fontSize: 12 }}>
                              {row.refs}
                            </div>
                            <div className="muted" style={{ fontSize: 10.5 }}>
                              {row.fnLabel}
                            </div>
                          </td>
                          <td className="from">{row.from}</td>
                          <td>
                            <span className="diff-arrow">→ </span>
                            <strong style={{ fontWeight: 600 }}>{row.to}</strong>
                          </td>
                          <td>
                            <span className="level-pill tone-warn">{row.level}</span>
                          </td>
                          <td>
                            {row.delta != null ? (
                              <span
                                className={
                                  row.status === "applied"
                                    ? "delta save"
                                    : row.status === "pending"
                                      ? "delta"
                                      : "delta muted"
                                }
                                style={
                                  row.status === "pending"
                                    ? { color: "var(--warn)" }
                                    : row.status === "not_applied"
                                      ? { color: "var(--muted)" }
                                      : undefined
                                }
                              >
                                −${Math.abs(row.delta).toFixed(4)}
                              </span>
                            ) : (
                              "—"
                            )}
                          </td>
                          <td>
                            <span className={badgeClass}>{note.label}</span>
                          </td>
                          <td className="muted" style={{ fontSize: 11, lineHeight: 1.45 }}>
                            {row.note ?? "—"}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <div className="table-footer">
                <span>已应用 {totals.appliedCount} · 待验证 {totals.pendingCount} · 未应用 {totals.notAppliedCount}</span>
                <span>只统计关键料芯片/连接器/开关；未计阻容、电感、贴片费、损耗、税运</span>
              </div>
            </>
          ) : (
            <div style={{ padding: 14, overflow: "auto" }}>
              {!isSeed ? (
                <div style={{ marginBottom: 12 }}>
                  {diffLoading ? (
                    <div className="muted">正在加载版本差异…</div>
                  ) : diffError ? (
                    <div className="adjust-error">{diffError}</div>
                  ) : liveDiff && liveDiff.changes.length > 0 ? (
                    <>
                      <div className="diff-head" style={{ padding: "0 0 8px" }}>
                        <span className="diff-title">版本差异（供画板 AI 复核）</span>
                        <span className="badge solid-muted">{liveDiff.from}</span>
                        <span className="arrow">→</span>
                        <span className="badge solid-accent">{liveDiff.to}</span>
                        <span className="badge soft">板数 {liveDiff.boardQty}</span>
                        <span className="spacer" />
                        <span className="muted mono" style={{ fontSize: 11 }}>
                          GET /api/project/diff?to={encodeURIComponent(liveDiff.to)} · 产物目录 .lcsc-tmp/
                        </span>
                      </div>
                      <div className="diff-summary" style={{ marginBottom: 8 }}>
                        <div className="mini-stat">
                          <div className="k">变更条目</div>
                          <div className="v">{liveDiff.changes.length} 项</div>
                          <div className="s">
                            改料 {liveDiff.summary.changedItems} · 新增 {liveDiff.summary.addedItems} · 移除{" "}
                            {liveDiff.summary.removedItems}
                          </div>
                        </div>
                        <div className="mini-stat">
                          <div className="k">整板成本（{liveDiff.boardQty} 板）</div>
                          <div className="v">
                            {liveDiff.summary.costBeforePerBoard == null || liveDiff.summary.costAfterPerBoard == null
                              ? "—"
                              : `${fmtMoney(liveDiff.summary.costBeforePerBoard)} → ${fmtMoney(liveDiff.summary.costAfterPerBoard)}`}
                          </div>
                          <div className="s">
                            {liveDiff.summary.deltaPerBoard == null
                              ? "缺少报价"
                              : liveDiff.summary.deltaPerBoard <= 0
                                ? `每板省 ${fmtMoney(Math.abs(liveDiff.summary.deltaPerBoard))} · 合计省 ${fmtMoney(
                                    Math.abs(liveDiff.summary.deltaBatch ?? 0),
                                    2,
                                  )}`
                                : `每板增 ${fmtMoney(liveDiff.summary.deltaPerBoard)} · 合计增 ${fmtMoney(
                                    liveDiff.summary.deltaBatch ?? 0,
                                    2,
                                  )}`}
                          </div>
                        </div>
                        <div className="mini-stat">
                          <div className="k">待核验 / 未报价</div>
                          <div className="v warn">{liveDiff.summary.unpricedItems} 项未报价</div>
                          <div className="s">画板前请按 pcbImpact 字段核封装/引脚/原理图/固件</div>
                        </div>
                      </div>
                      <div className="diff-scroll">
                        <table className="diff-table">
                          <thead>
                            <tr>
                              <th>位号 / 功能</th>
                              <th>变更前</th>
                              <th>变更后</th>
                              <th>每板价差</th>
                              <th>画板影响（封装/引脚/原理图/固件）</th>
                              <th>说明</th>
                            </tr>
                          </thead>
                          <tbody>
                            {liveDiff.changes.map((change) => {
                              const impact = change.pcbImpact;
                              const impactBits = [
                                impact.footprintReviewRequired ? "核封装" : "",
                                impact.pinoutCheckRequired ? "核引脚" : "",
                                impact.schematicChangeRequired ? "改原理图" : "",
                                impact.firmwareReviewRequired ? "改固件" : "",
                              ].filter(Boolean);
                              const snap = (s: typeof change.before) =>
                                s
                                  ? `${s.brand ? `${s.brand} ` : ""}${s.mpn || "未标注"}${s.lcsc ? ` (${s.lcsc})` : ""}`
                                  : "—";
                              return (
                                <tr key={change.itemId}>
                                  <td>
                                    <div className="mono" style={{ fontWeight: 700, fontSize: 12 }}>
                                      {change.refs}
                                    </div>
                                    <div className="muted" style={{ fontSize: 10.5 }}>
                                      {change.fnLabel} · ×{change.qty}
                                    </div>
                                  </td>
                                  <td className="from">{snap(change.before)}</td>
                                  <td>
                                    <span className="diff-arrow">→ </span>
                                    <strong style={{ fontWeight: 600 }}>{snap(change.after)}</strong>
                                  </td>
                                  <td>
                                    {change.priceDeltaPerBoard == null ? (
                                      "—"
                                    ) : change.priceDeltaPerBoard >= 0 ? (
                                      <span className="delta save">−${Math.abs(change.priceDeltaPerBoard).toFixed(4)}</span>
                                    ) : (
                                      <span className="delta" style={{ color: "var(--danger)" }}>
                                        +${Math.abs(change.priceDeltaPerBoard).toFixed(4)}
                                      </span>
                                    )}
                                  </td>
                                  <td>
                                    {impactBits.length > 0 ? (
                                      <span className="badge tiny warn">{impactBits.join(" / ")}</span>
                                    ) : (
                                      <span className="badge tiny soft">无额外影响</span>
                                    )}
                                  </td>
                                  <td className="muted" style={{ fontSize: 11, lineHeight: 1.45 }}>
                                    {change.kind === "changed"
                                      ? change.levels?.map((l) => l).join("·") || "—"
                                      : change.kind === "added"
                                        ? "新增物料"
                                        : "移除物料"}
                                    {change.note ? ` · ${change.note}` : ""}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </>
                  ) : (
                    <div className="card">
                      <div className="card-head">
                        <h3>当前版本没有差异</h3>
                      </div>
                      <p className="muted" style={{ margin: 0, fontSize: 12, lineHeight: 1.6 }}>
                        {liveDiff?.from === liveDiff?.to
                          ? `${selectedVersion.name} 是导入基线；在BOM表做单料调整或运行策略后点「提交新版本」，这里会显示实际物料差异与画板影响。`
                          : `${liveDiff?.from ?? "基线"} → ${selectedVersion.name} 没有物料变更记录。`}
                      </p>
                    </div>
                  )}
                </div>
              ) : null}
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <span className="badge solid-accent">{selectedVersion.name}</span>
                <span className="muted" style={{ fontSize: 12 }}>
                  {selectedVersion.dir} · {selectedVersion.date} · {selectedVersion.status}
                </span>
              </div>
              <div className="card" style={{ marginTop: 11 }}>
                <div className="card-head">
                  <h3>版本说明</h3>
                  <span className="hint">原型仅内置 RevC → RevD-CN 的逐项差异</span>
                </div>
                <p style={{ margin: "0 0 8px", fontSize: 12.5, lineHeight: 1.6 }}>{selectedVersion.note}</p>
                <p className="muted" style={{ margin: 0, fontSize: 12, lineHeight: 1.6 }}>
                  {isSeed ? VERSION_EXTRAS[selectedVersion.name] ?? "该版本暂无额外说明。" : selectedVersion.note}
                </p>
                <div className="divider" />
                <div className="meta-rows">
                  <div>
                    <strong>{isSeed ? "BOM：" : "来源："}</strong>
                    <span className="mono">
                      {isSeed ? `${selectedVersion.dir}/docs/BOM.csv` : selectedVersion.dir || project.root || "本地导入"}
                    </span>
                  </div>
                  <div>
                    <strong>物料 / 候选：</strong>
                    {selectedVersion.keyParts} 项 · LCSC 编号 {selectedVersion.lcscCount} 个
                  </div>
                  <div>
                    <strong>状态：</strong>
                    {selectedVersion.costNote}
                  </div>
                  {!isSeed && project.importedAt ? (
                    <div>
                      <strong>导入时间：</strong>
                      {new Date(project.importedAt).toLocaleString("zh-CN", { hour12: false })}
                    </div>
                  ) : null}
                </div>
                <div style={{ marginTop: 10, display: "flex", gap: 8, flexWrap: "wrap" }}>
                  {isSeed ? (
                    <button className="button small primary" onClick={() => setSelected(project.version)}>
                      <Icon name="history" size={13} />
                      查看 RevC → RevD-CN 差异明细
                    </button>
                  ) : (
                    <button className="button small primary" onClick={onOpenProject}>
                      <Icon name="folder" size={13} />
                      导入新版本 / 结果
                    </button>
                  )}
                </div>
              </div>
              {isSeed ? (
                <div className="card" style={{ marginTop: 10 }}>
                  <div className="card-head">
                    <h3>对照结论（来自项目记录）</h3>
                    <span className="hint">RevE 起</span>
                  </div>
                  <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12, lineHeight: 1.7 }}>
                    <li>U11/U12 已由 TDK ICS-43434 换为敏芯 MSM261S4030H0R；U15 已换 QMI8658A。</li>
                    <li>SW4–SW6 在 RevF 改为首韩 TS24CA；SW2/SW3 仍为 C&amp;K KMR221NGLFS。</li>
                    <li>J1、J8、SW1、U13、J3、J4、J2/J5 的国产备选仍未应用（待结构核样/线束统一）。</li>
                    <li>RevD-CN 的变更单中「未应用」项与此一致；导入新版本后逐项核对可避免「选了没换」。</li>
                  </ul>
                </div>
              ) : (
                <div className="card" style={{ marginTop: 10 }}>
                  <div className="card-head">
                    <h3>新版本说明</h3>
                  </div>
                  <p className="muted" style={{ margin: 0, fontSize: 12, lineHeight: 1.6 }}>
                    版本记录来自本地控制服务的版本快照；修改已提交后会自动生成差异 JSON（写入项目目录{" "}
                    <span className="mono">.lcsc-tmp/</span>），
                    画板 AI 可通过 <span className="mono">GET /api/project/diff?to=&lt;版本&gt;</span> 或「导出差异 JSON」获取。
                  </p>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
