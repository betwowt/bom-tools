import { useMemo } from "react";
import { postProjectExport } from "./api";
import { Icon } from "./icons";
import { LEVEL_LABEL } from "./data";
import type { Candidate, ProjectState, ReviewItem } from "./types";
import { activeCandidate, hasMaterialChange, isAdopted, levelTone } from "./utils";

function adoptedRows(items: ReviewItem[]): { item: ReviewItem; cand: Candidate }[] {
  return items
    .map((item) => ({ item, cand: activeCandidate(item) }))
    .filter(
      (entry): entry is { item: ReviewItem; cand: Candidate } =>
        isAdopted(entry.item.decision) &&
        !!entry.cand &&
        hasMaterialChange(entry.item, entry.cand),
    );
}

function materialLabel(brand: string | undefined, mpn: string | undefined, lcsc: string | undefined): string {
  return [brand?.trim(), (mpn || lcsc || "").trim()].filter(Boolean).join(" ") || "—";
}

function buildMarkdown(
  project: ProjectState,
  rows: { item: ReviewItem; cand: Candidate }[],
): string {
  const lines = [`# ${project.version} 物料变更单`, ""];
  if (rows.length === 0) {
    lines.push("- 无");
    return lines.join("\n");
  }
  for (const { item, cand } of rows) {
    lines.push(
      `- ${item.refs}：${materialLabel(item.origBrand, item.origMpn, item.origLcsc)} → ${materialLabel(
        cand.brand,
        cand.mpn,
        cand.lcsc,
      )}`,
    );
  }
  return lines.join("\n");
}

export default function ChangeOrderPage({
  project,
  items,
  toast,
}: {
  project: ProjectState;
  items: ReviewItem[];
  toast: (message: string) => void;
}) {
  const adopted = useMemo(() => adoptedRows(items), [items]);
  const markdown = useMemo(() => buildMarkdown(project, adopted), [project, adopted]);

  const downloadMarkdown = () => {
    const name = `change-order-${project.version}.md`;
    if (project.source === "seed") {
      const blob = new Blob([markdown], { type: "text/markdown" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      a.click();
      URL.revokeObjectURL(url);
      toast(`内置示例：已下载 ${name}`);
      return;
    }
    void postProjectExport({
      kind: "change-order-md",
      version: project.version,
      content: markdown,
    })
      .then((result) => {
        toast(`已写入项目临时目录：${result.path ?? result.dir}`);
      })
      .catch((err: unknown) => {
        toast(err instanceof Error ? err.message : String(err));
      });
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(markdown);
      toast("已复制变更单 Markdown");
    } catch {
      const area = document.createElement("textarea");
      area.value = markdown;
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand("copy");
      area.remove();
      toast(ok ? "已复制变更单 Markdown" : "复制失败，请手动下载 .md 文件");
    }
  };

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>
            变更单
            <span className="badge solid-accent">{project.version}</span>
            <span className="badge soft">{adopted.length} 项变更</span>
          </h1>
          <p className="page-sub">当前版本已采纳且相对原物料实际发生变化的条目</p>
        </div>
        <div className="page-actions">
          <button className="button" onClick={downloadMarkdown}>
            <Icon name="download" size={14} />
            导出 .md
          </button>
          <button className="button primary" onClick={() => void copy()}>
            <Icon name="copy" size={14} />
            复制变更单
          </button>
        </div>
      </div>

      <div className="panel table-panel">
        <div className="table-scroll">
          <table className="review change-table">
            <colgroup>
              <col style={{ width: "18%" }} />
              <col style={{ width: "32%" }} />
              <col style={{ width: "34%" }} />
              <col style={{ width: "16%" }} />
            </colgroup>
            <thead>
              <tr>
                <th>位号 / 功能</th>
                <th>原物料</th>
                <th>变更后物料</th>
                <th>替换级别</th>
              </tr>
            </thead>
            <tbody>
              {adopted.length === 0 ? (
                <tr>
                  <td colSpan={4} className="change-empty-cell">
                    当前版本暂无已采纳的物料变更
                  </td>
                </tr>
              ) : (
                adopted.map(({ item, cand }) => (
                  <tr key={item.id}>
                    <td className="c-ref">
                      <div className="ref-main">
                        <span className="ref" title={item.refs}>
                          {item.refsShort ?? item.refs}
                        </span>
                        <span className="qty">{item.qtyLabel ?? `×${item.qty}`}</span>
                      </div>
                      <div className="cell-sub">{item.fnLabel}</div>
                    </td>
                    <td>
                      <div className="cell-main">
                        <span className="brand">{item.origBrand || "—"}</span>
                        {item.origMpn ? <span className="mpn">{item.origMpn}</span> : null}
                      </div>
                      <div className="cell-sub">
                        <span className="mono">{item.origLcsc || "—"}</span>
                        {item.origPackage ? (
                          <>
                            <span className="sep">·</span>
                            <span>{item.origPackage}</span>
                          </>
                        ) : null}
                      </div>
                    </td>
                    <td>
                      <div className="cell-main">
                        <span className="brand">{cand.brand || "—"}</span>
                        {cand.mpn ? <span className="mpn">{cand.mpn}</span> : null}
                      </div>
                      <div className="cell-sub">
                        <span className="mono">{cand.lcsc || "—"}</span>
                        {cand.package ? (
                          <>
                            <span className="sep">·</span>
                            <span>{cand.package}</span>
                          </>
                        ) : null}
                        {cand.stock === 0 ? <span className="badge tiny danger">零库存</span> : null}
                      </div>
                    </td>
                    <td>
                      <div className="tag-row">
                        {cand.levels.length === 0 ? (
                          <span className="muted">—</span>
                        ) : (
                          cand.levels.map((l) => (
                            <span key={l} className={`level-pill tone-${levelTone(l)}`}>
                              {LEVEL_LABEL[l]}
                            </span>
                          ))
                        )}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
