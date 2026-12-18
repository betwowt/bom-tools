import { useMemo, useState } from "react";
import { lookupLibraryPart } from "./api";
import { Icon } from "./icons";
import { ORIGIN_LABEL } from "./data";
import type { CommonPart } from "./types";
import { lcscTokens, originClass } from "./utils";

export default function CommonPartsPage({
  library,
  onRemove,
  onAdd,
  toast,
}: {
  library: CommonPart[];
  onRemove: (id: string) => void;
  onAdd: (part: CommonPart) => void;
  toast: (message: string) => void;
}) {
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState("all");
  const [addOpen, setAddOpen] = useState(false);
  const [code, setCode] = useState("");
  const [mpn, setMpn] = useState("");
  const [draft, setDraft] = useState<CommonPart | null>(null);
  const [tagsText, setTagsText] = useState("");
  const [rank, setRank] = useState<CommonPart["rank"]>("可用");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const categories = useMemo(
    () => Array.from(new Set(library.map((cp) => cp.category))).sort(),
    [library],
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return library.filter((cp) => {
      if (category !== "all" && cp.category !== category) return false;
      if (!q) return true;
      const haystack = [cp.lcsc, cp.brand, cp.mpn, cp.category, cp.package, cp.specs, cp.usedIn, ...cp.scenarioTags]
        .join(" ")
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [library, search, category]);

  const openAdd = () => {
    setCode("");
    setMpn("");
    setDraft(null);
    setTagsText("");
    setRank("可用");
    setError("");
    setAddOpen(true);
  };

  const closeAdd = () => {
    if (loading) return;
    setAddOpen(false);
    setCode("");
    setMpn("");
    setDraft(null);
    setTagsText("");
    setRank("可用");
    setError("");
  };

  const lookup = async () => {
    if (loading) return;
    const trimmed = code.trim().toUpperCase();
    if (!/^C[1-9]\d{0,9}$/.test(trimmed)) {
      const message = "请输入立创编号（C 开头，如 C82942）";
      setError(message);
      toast(message);
      return;
    }
    if (library.some((cp) => lcscTokens(cp.lcsc).includes(trimmed))) {
      const message = `常用料库已有编号 ${trimmed}`;
      setError(message);
      toast(message);
      return;
    }
    setLoading(true);
    setError("");
    try {
      const part = await lookupLibraryPart(trimmed, mpn.trim());
      setDraft(part);
      setTagsText(part.scenarioTags.join("，"));
      setRank(part.rank);
      setCode("");
      setMpn("");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      toast(message);
    } finally {
      setLoading(false);
    }
  };

  const backToQuery = () => {
    const lastCode = draft?.lcsc ?? code;
    setDraft(null);
    setTagsText("");
    setRank("可用");
    setError("");
    setCode(lastCode);
    setMpn("");
  };

  const confirmDraft = () => {
    if (!draft) return;
    const tags = Array.from(
      new Set(
        tagsText
          .split(/[,，/]+/)
          .map((tag) => tag.trim())
          .filter(Boolean),
      ),
    ).slice(0, 6);
    onAdd({
      ...draft,
      scenarioTags: tags.length > 0 ? tags : [draft.category || "常用料"],
      rank,
    });
    closeAdd();
  };

  return (
    <>
      <div className="page">
        <div className="page-head">
          <div>
            <h1>
              常用料库
              <span className="badge solid-accent">{library.length} 项</span>
              <span className="badge soft">场景优先</span>
            </h1>
            <p className="page-sub">
              评审先查这里：命中则置顶候选并给出场景解释；也可在BOM表详情里把物料设为常用料。
            </p>
          </div>
          <div className="page-actions">
            <button className="button primary" onClick={openAdd}>
              <Icon name="plus" size={14} />
              新增常用料
            </button>
          </div>
        </div>

        <div className="panel common-stats" aria-label="常用料库统计">
          <div className="common-stat">
            <span>库内</span>
            <strong>{library.length}</strong>
          </div>
          <div className="common-stat">
            <span>首选</span>
            <strong>{library.filter((c) => c.rank === "首选").length}</strong>
          </div>
          <div className="common-stat">
            <span>可用</span>
            <strong>{library.filter((c) => c.rank === "可用").length}</strong>
          </div>
          <div className="common-stat">
            <span>国产品牌</span>
            <strong>{library.filter((c) => c.origin === "domestic").length}</strong>
          </div>
          <div className="common-stat wide">
            <span>覆盖类目</span>
            <strong>{categories.join("、") || "—"}</strong>
          </div>
        </div>

        <div className="filter-bar">
          <div className="search-box">
            <Icon name="search" size={14} />
            <input
              className="input"
              placeholder="搜索编号 / 型号 / 品牌 / 场景…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <select
            className="select"
            aria-label="类目筛选"
            value={category}
            onChange={(e) => setCategory(e.target.value)}
          >
            <option value="all">全部类目</option>
            {categories.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </div>

        <div className="panel table-panel common-table-wrap">
          <div className="table-scroll">
              <table className="common-table">
                <colgroup>
                  <col style={{ width: "21%" }} />
                  <col style={{ width: "12%" }} />
                  <col style={{ width: "22%" }} />
                  <col style={{ width: "7%" }} />
                  <col style={{ width: "11%" }} />
                  <col style={{ width: "15%" }} />
                  <col style={{ width: "12%" }} />
                </colgroup>
                <thead>
                  <tr>
                    <th>物料（品牌 / 型号 / 立创编号）</th>
                    <th>场景 tag</th>
                    <th>关键参数 · 封装</th>
                    <th>等级</th>
                    <th>参考价 / 库存</th>
                    <th>使用记录</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((cp) => (
                    <tr key={cp.id}>
                      <td>
                        <div className="cell-main">
                          <span className="brand">{cp.brand}</span>
                          <span className="mpn">{cp.mpn}</span>
                        </div>
                        <div className="cell-sub">
                          <span className={originClass(cp.origin)}>{ORIGIN_LABEL[cp.origin]}</span>
                          <span className="sep">·</span>
                          <span className="mono">{cp.lcsc}</span>
                        </div>
                      </td>
                      <td>
                        <div className="cp-scenarios">
                          {cp.scenarioTags.map((tag) => (
                            <span key={tag} className="cp-tag">
                              {tag}
                            </span>
                          ))}
                        </div>
                      </td>
                      <td>
                        <div style={{ fontSize: 11.5, lineHeight: 1.45 }}>{cp.specs}</div>
                        <div className="muted" style={{ fontSize: 10.5, marginTop: 2 }}>
                          封装 {cp.package}
                        </div>
                      </td>
                      <td>
                        <span
                          className={`badge tiny ${
                            cp.rank === "首选" ? "solid-success" : cp.rank === "可用" ? "soft" : "solid-muted"
                          }`}
                        >
                          {cp.rank}
                        </span>
                      </td>
                      <td>
                        <div style={{ fontSize: 11.5 }} className="num">
                          {cp.priceText}
                        </div>
                        <div className="muted" style={{ fontSize: 10.5, marginTop: 2 }}>
                          {cp.stockText}
                        </div>
                      </td>
                      <td>
                        <div style={{ fontSize: 11.5, lineHeight: 1.45 }}>{cp.usedIn}</div>
                        {cp.note ? (
                          <div className="muted" style={{ fontSize: 10.5, marginTop: 2 }}>
                            {cp.note}
                          </div>
                        ) : null}
                      </td>
                      <td>
                        <button
                          className="button small cp-delete"
                          title="从常用料库删除"
                          aria-label={`删除 ${cp.brand} ${cp.mpn}`}
                          onClick={() => onRemove(cp.id)}
                        >
                          <Icon name="trash" size={13} />
                          删除
                        </button>
                      </td>
                    </tr>
                  ))}
                  {filtered.length === 0 ? (
                    <tr>
                      <td colSpan={7}>
                        <div className="empty-state">
                          <Icon name="book" size={20} />
                          <span>没有匹配的常用料</span>
                        </div>
                      </td>
                    </tr>
                  ) : null}
                </tbody>
              </table>
            </div>
            <div className="table-footer">
              <span>
                显示 {filtered.length} / {library.length} 项 · 常用料库为全局库，可被所有项目评审复用
              </span>
              <span>参考价/库存为查询快照；命中时以评审时的实时数据为准</span>
            </div>
          </div>
      </div>

      {addOpen ? (
        <div
          className="modal-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) closeAdd();
          }}
        >
          <div
            className="modal common-add-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="common-add-title"
          >
            <div className="modal-head">
              <div>
                <h2 id="common-add-title">新增常用料</h2>
                <p className="modal-sub">
                  {draft ? "确认物料信息、场景 tag 与等级后入库" : "输入立创编号查询商品信息"}
                </p>
              </div>
              <button className="icon-button" onClick={closeAdd} disabled={loading} aria-label="关闭">
                <Icon name="close" size={15} />
              </button>
            </div>

            {draft ? (
              <div className="modal-body">
                <div className="draft-summary">
                  <div className="draft-summary-head">
                    <div>
                      <span className="brand">{draft.brand}</span>
                      <strong>{draft.mpn}</strong>
                    </div>
                    <span className={`badge tiny ${draft.origin === "domestic" ? "solid-success" : "soft"}`}>
                      {ORIGIN_LABEL[draft.origin]}
                    </span>
                  </div>
                  <div className="draft-meta">
                    <span className="mono">{draft.lcsc || "无编号"}</span>
                    <span>·</span>
                    <span>{draft.package}</span>
                    <span>·</span>
                    <span>{draft.category}</span>
                  </div>
                  <div className="draft-meta">
                    <span>参考价 {draft.priceText}</span>
                    <span>·</span>
                    <span>库存 {draft.stockText}</span>
                  </div>
                  <div className="draft-specs">{draft.specs}</div>
                  {draft.note ? <div className="draft-meta">{draft.note}</div> : null}
                </div>

                <div className="common-add-edit">
                  <label className="field">
                    <span>场景 tag（逗号分隔）</span>
                    <input
                      className="input"
                      value={tagsText}
                      onChange={(e) => setTagsText(e.target.value)}
                      placeholder="如：3.3V LDO，500mA"
                    />
                    <small>多个 tag 用逗号分隔，用于评审时的场景说明。</small>
                  </label>
                  <label className="field">
                    <span>等级</span>
                    <select
                      className="select"
                      value={rank}
                      onChange={(e) => setRank(e.target.value as CommonPart["rank"])}
                    >
                      <option value="首选">首选</option>
                      <option value="可用">可用</option>
                      <option value="备选">备选</option>
                    </select>
                  </label>
                </div>

                {error ? <div className="modal-error">{error}</div> : null}

                <div className="modal-actions">
                  <button className="button" onClick={backToQuery}>
                    返回查询
                  </button>
                  <button className="button" onClick={closeAdd}>
                    取消
                  </button>
                  <button className="button primary" onClick={confirmDraft}>
                    <Icon name="check" size={14} />
                    确认入库
                  </button>
                </div>
              </div>
            ) : (
              <div className="modal-body">
                <div className="common-add-query">
                  <label className="field">
                    <span>立创编号</span>
                    <input
                      className="input"
                      autoFocus
                      placeholder="C 开头，如 C82942"
                      value={code}
                      disabled={loading}
                      onChange={(e) => {
                        setCode(e.target.value);
                        setError("");
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void lookup();
                      }}
                    />
                    <small>优先查询本地缓存，缺失时实时查询立创商城。</small>
                  </label>
                  <label className="field">
                    <span>型号 MPN（可选）</span>
                    <input
                      className="input"
                      placeholder="辅助核对型号，可不填"
                      value={mpn}
                      disabled={loading}
                      onChange={(e) => {
                        setMpn(e.target.value);
                        setError("");
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void lookup();
                      }}
                    />
                    <small>仅作辅助核对；入库信息以查询结果为准。</small>
                  </label>
                </div>

                {error ? <div className="modal-error">{error}</div> : null}

                <div className="modal-actions">
                  <button className="button" onClick={closeAdd} disabled={loading}>
                    取消
                  </button>
                  <button className="button primary" onClick={() => void lookup()} disabled={loading}>
                    <Icon name="search" size={14} />
                    {loading ? "查询中…" : "查询商品"}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      ) : null}
    </>
  );
}
