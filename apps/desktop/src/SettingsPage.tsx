import { useEffect, useState } from "react";
import { getAgentStatus, postOpenLoginWindow, postSystemInstall } from "./api";
import { Icon } from "./icons";
import type {
  AgentStatusView,
  BrandDictionary,
  ReviewRules,
  SystemCheckEntry,
  SystemCheckResult,
} from "./types";

function brandUpdatedLabel(value: string): string {
  if (!value) return "—";
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? value : d.toLocaleString("zh-CN", { hour12: false });
}

export default function SettingsPage({
  toast,
  rules,
  onRulesChange,
  silentLookup,
  onSilentLookupChange,
  brandDict,
  onSaveBrandDict,
  passiveCount,
  onOpenAgent,
  systemCheck,
  systemCheckLoading,
  onRefreshSystemCheck,
}: {
  toast: (message: string) => void;
  rules: ReviewRules;
  onRulesChange: (patch: Partial<ReviewRules>) => void;
  silentLookup: boolean;
  onSilentLookupChange: (silent: boolean) => void;
  brandDict: BrandDictionary;
  onSaveBrandDict: (next: BrandDictionary) => Promise<void>;
  passiveCount: number;
  onOpenAgent: () => void;
  systemCheck: SystemCheckResult | null;
  systemCheckLoading: boolean;
  onRefreshSystemCheck: (silent?: boolean) => Promise<void>;
}) {
  const [engine, setEngine] = useState("auto");
  const [agentStatus, setAgentStatus] = useState<AgentStatusView | null>(null);
  const [agentError, setAgentError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [dictOpen, setDictOpen] = useState(false);
  const [dictDomestic, setDictDomestic] = useState<string[]>([]);
  const [dictOverseas, setDictOverseas] = useState<string[]>([]);
  const [dictDomesticInput, setDictDomesticInput] = useState("");
  const [dictOverseasInput, setDictOverseasInput] = useState("");
  const [dictError, setDictError] = useState("");
  const [dictSaving, setDictSaving] = useState(false);

  const refreshAgent = async () => {
    try {
      const status = await getAgentStatus();
      setAgentStatus(status);
      setAgentError(null);
    } catch (err) {
      setAgentError(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    void refreshAgent();
  }, []);

  useEffect(() => {
    if (!systemCheck?.loginWindowOpen) return;
    const timer = window.setInterval(() => {
      void onRefreshSystemCheck(true);
    }, 3500);
    return () => window.clearInterval(timer);
  }, [systemCheck?.loginWindowOpen, onRefreshSystemCheck]);

  const handleCheckAction = async (entry: SystemCheckEntry): Promise<void> => {
    if (!entry.action || busyAction) return;
    setBusyAction(entry.id);
    try {
      if (entry.action === "install_node" || entry.action === "install_modules" || entry.action === "install_browser") {
        const component =
          entry.action === "install_node" ? "node" : entry.action === "install_modules" ? "modules" : "browser";
        const result = await postSystemInstall(component);
        toast(result.summary);
      } else if (entry.action === "open_login") {
        const result = await postOpenLoginWindow();
        toast(result.summary);
      }
      await onRefreshSystemCheck();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const openDict = () => {
    setDictDomestic([...brandDict.domestic]);
    setDictOverseas([...brandDict.overseas]);
    setDictDomesticInput("");
    setDictOverseasInput("");
    setDictError("");
    setDictOpen(true);
  };

  const closeDict = () => {
    if (dictSaving) return;
    setDictOpen(false);
  };

  const addBrand = (origin: "domestic" | "overseas") => {
    const raw = origin === "domestic" ? dictDomesticInput : dictOverseasInput;
    const label = raw.replace(/\s+/g, " ").trim();
    if (!label) return;
    if (label.length > 60) {
      setDictError("品牌名过长（最多 60 字）");
      return;
    }
    const exists = [...dictDomestic, ...dictOverseas].some((item) => item.toLowerCase() === label.toLowerCase());
    if (exists) {
      setDictError(`「${label}」已在字典中`);
      return;
    }
    if (origin === "domestic") {
      setDictDomestic((prev) => [...prev, label]);
      setDictDomesticInput("");
    } else {
      setDictOverseas((prev) => [...prev, label]);
      setDictOverseasInput("");
    }
    setDictError("");
  };

  const removeBrand = (origin: "domestic" | "overseas", index: number) => {
    if (origin === "domestic") setDictDomestic((prev) => prev.filter((_, i) => i !== index));
    else setDictOverseas((prev) => prev.filter((_, i) => i !== index));
    setDictError("");
  };

  const saveDictionary = async () => {
    if (dictSaving) return;
    setDictSaving(true);
    setDictError("");
    try {
      await onSaveBrandDict({
        domestic: dictDomestic,
        overseas: dictOverseas,
        updatedAt: new Date().toISOString(),
      });
      setDictOpen(false);
    } catch (err) {
      setDictError(err instanceof Error ? err.message : String(err));
    } finally {
      setDictSaving(false);
    }
  };

  return (
    <>
      <div className="page">
        <div className="page-head">
          <div>
            <h1>
              设置
              <span className="badge soft">设置</span>
            </h1>
            <p className="page-sub">
              日常解析、查价、评审和导出都在本机完成；AI 只做辅助对话，不是必须步骤
            </p>
          </div>
          <div className="page-actions">
            <button className="button primary" onClick={onOpenAgent}>
              <Icon name="chat" size={14} />
              打开 AI / 运行后台
            </button>
          </div>
        </div>

        <div className="page-scroll">
          <div className="settings-grid">
            <div className={`card setup-card${systemCheck?.liveReady ? " ready" : ""}`}>
              <div className="card-head">
                <div className="setup-title">
                  <h2>运行环境与立创登录</h2>
                  <span className="hint">依赖检测 · 缺什么装什么</span>
                </div>
                <div className="setup-head-actions">
                  <span
                    className={`badge tiny ${
                      !systemCheck ? "soft" : systemCheck.liveReady ? "online" : "warn"
                    }`}
                  >
                    {!systemCheck
                      ? "检测中…"
                      : systemCheck.liveReady
                        ? "实时查价 / 自动找料可用"
                        : "自动找料未就绪"}
                  </span>
                  <button
                    className="button small"
                    disabled={systemCheckLoading}
                    onClick={() => void onRefreshSystemCheck()}
                  >
                    <Icon name={systemCheckLoading ? "refresh" : "search"} size={13} />
                    {systemCheckLoading ? "检测中…" : "重新检测"}
                  </button>
                </div>
              </div>
              {systemCheck ? (
                <>
                  <div className={`setup-summary ${systemCheck.liveReady ? "ok" : "warn"}`}>
                    <Icon name={systemCheck.liveReady ? "check" : "alert"} size={14} />
                    <span>{systemCheck.summary}</span>
                  </div>
                  <div className="setup-checks">
                    {systemCheck.checks.map((entry) => (
                      <div key={entry.id} className={`setup-check ${entry.status}`}>
                        <span
                          className={`status-dot ${
                            entry.status === "ok" ? "ok" : entry.status === "fail" ? "danger" : "warn"
                          }`}
                        />
                        <div className="setup-check-main">
                          <strong>{entry.label}</strong>
                          <span>{entry.detail}</span>
                        </div>
                        {entry.action ? (
                          <button
                            className={`button small${entry.id === "login" ? " primary" : ""}`}
                            disabled={!!busyAction || systemCheckLoading}
                            onClick={() => void handleCheckAction(entry)}
                          >
                            {busyAction === entry.id ? (
                              <>
                                <Icon name="refresh" size={12} />
                                处理中…
                              </>
                            ) : (
                              entry.actionLabel || "处理"
                            )}
                          </button>
                        ) : null}
                      </div>
                    ))}
                  </div>
                  <div className="setup-foot">
                    <span>
                      本地查价缓存：{systemCheck.cacheCount} 个文件
                      {systemCheck.repoRoot ? ` · ${systemCheck.repoRoot}` : ""}
                    </span>
                    <span>
                      导入 PDF / BOM / KiCad 不需要 Node 或 Agent；实时查价与自动找料需要以上依赖和立创登录。
                    </span>
                    {systemCheck.checks.find((c) => c.id === "browser")?.status === "fail" ? (
                      <a
                        className="setup-link"
                        href="https://www.microsoft.com/zh-cn/edge/download"
                        target="_blank"
                        rel="noreferrer"
                      >
                        手动下载 Microsoft Edge
                      </a>
                    ) : null}
                  </div>
                </>
              ) : (
                <div className="setup-loading">
                  <Icon name="refresh" size={14} />
                  正在检测本机依赖与立创登录…
                </div>
              )}
            </div>

            <div className="card">
              <div className="card-head">
                <h2>AI Agent（PI-agent）</h2>
                <span className="hint">内嵌辅助 · 不替人决策</span>
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 8 }}>
                <span
                  className={`badge tiny ${agentStatus?.piAvailable ? "online" : agentStatus ? "warn" : "soft"}`}
                >
                  {agentStatus?.piAvailable
                    ? `PI-agent ${agentStatus.piVersion} 已检测`
                    : agentStatus
                      ? "PI-agent 未检测到"
                      : "检测 PI-agent…"}
                </span>
                <span className="badge tiny soft">
                  模型：{agentStatus?.config.piModel || "pi 默认"}
                </span>
              </div>
              {agentError ? <div className="agent-test-result fail">{agentError}</div> : null}
              <div className="meta-rows" style={{ gap: 6 }}>
                <div>
                  本机已安装 PI-agent 时直接以 RPC 子进程调用 <span className="mono">pi</span>；可在「AI / 运行后台」里配置模型并做真实连接测试（会显示版本、模型或服务不可达等错误）。
                </div>
                <div>
                  解析 PDF、立创查价、策略计算本身不需要 AI Agent；AI 只用于解释当前项目、核对依据和起草说明。查价/导入/对话过程会记录在「AI / 运行后台」的对话日志里。
                </div>
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 9 }}>
                <button className="button small primary" onClick={onOpenAgent}>
                  <Icon name="settings" size={13} />
                  配置 Agent / 测试连接
                </button>
                <button className="button small" onClick={() => void refreshAgent()}>
                  <Icon name="refresh" size={13} />
                  刷新检测
                </button>
              </div>
            </div>

            <div className="card">
              <div className="card-head">
                <h2>浏览器与数据源</h2>
                <span className="hint">静默查价 · 不绕验证码</span>
              </div>
              <div className="form-grid">
                <label>查价模式</label>
                <div>
                  <label style={{ display: "flex", alignItems: "center", gap: 7, cursor: "pointer", fontSize: 12.5 }}>
                    <input
                      type="checkbox"
                      checked={silentLookup}
                      onChange={(e) => onSilentLookupChange(e.target.checked)}
                    />
                    <span>静默模式（查价不弹浏览器窗口）</span>
                  </label>
                  <div className="muted" style={{ fontSize: 11.5, lineHeight: 1.5, marginTop: 4 }}>
                    开启后用后台无头浏览器查询，不弹出窗口；首次登录或遇到立创滑块验证时，先点上方的「打开登录窗口」完成，
                    或临时关闭静默模式在可见浏览器中重试。
                  </div>
                </div>
                <label>浏览器引擎</label>
                <select className="select" value={engine} onChange={(e) => setEngine(e.target.value)}>
                  <option value="auto">auto（优先 bsk，其次本机 Edge）</option>
                  <option value="bsk">bsk（已连接浏览器）</option>
                  <option value="edge">本机 Edge（Playwright，受静默模式控制）</option>
                </select>
                <label>bsk 状态</label>
                <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
                  <span className="status-dot warn" />
                  <span style={{ fontSize: 12 }}>未连接（在 browser-skill 里连接后自动复用登录态）</span>
                </div>
                <label>数据源</label>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }}>
                  <span className="badge tiny online">立创商城阶梯价（人民币）</span>
                  <span className="badge tiny online">数据手册下载 + PDF 文本核验</span>
                  <span className="badge tiny accent">淘宝参考价（仅参考）</span>
                </div>
                <label>登录 / 验证</label>
                <div className="muted" style={{ fontSize: 11.5, lineHeight: 1.5 }}>
                  先在上方「运行环境与立创登录」点「打开登录窗口」完成一次登录；静默查价/自动找料会复用查价 profile
                  的登录态。静默模式不显示滑块等验证页面，需要验证时临时关闭静默模式或完成登录后再重试，不自动绕过验证码。
                </div>
              </div>
              <div style={{ display: "flex", gap: 6, marginTop: 10 }}>
                <button
                  className="button small"
                  onClick={() => window.open("https://www.szlcsc.com/", "_blank", "noopener,noreferrer")}
                >
                  <Icon name="external" size={13} />
                  打开立创首页测试
                </button>
                <button
                  className="button small"
                  onClick={() => window.open("https://s.taobao.com/", "_blank", "noopener,noreferrer")}
                >
                  <Icon name="shopping" size={13} />
                  打开淘宝测试
                </button>
              </div>
            </div>

            <div className="card">
              <div className="card-head">
                <h2>品牌来源字典</h2>
                <button className="button small" onClick={openDict}>
                  <Icon name="settings" size={13} />
                  管理字典
                </button>
              </div>
              <div className="meta-rows" style={{ gap: 7 }}>
                <div>
                  <strong>国产（按品牌国籍）：</strong>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                  {brandDict.domestic.length > 0 ? (
                    brandDict.domestic.map((b) => (
                      <span key={b} className="badge tiny online">
                        {b}
                      </span>
                    ))
                  ) : (
                    <span className="muted" style={{ fontSize: 11 }}>暂无</span>
                  )}
                </div>
                <div>
                  <strong>海外（按品牌国籍）：</strong>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                  {brandDict.overseas.length > 0 ? (
                    brandDict.overseas.map((b) => (
                      <span key={b} className="badge tiny">
                        {b}
                      </span>
                    ))
                  ) : (
                    <span className="muted" style={{ fontSize: 11 }}>暂无</span>
                  )}
                </div>
                <div className="muted" style={{ fontSize: 10.5, lineHeight: 1.55, marginTop: 2 }}>
                  「国产 / 海外」按品牌国籍判断，未追溯晶圆、封测或实际生产地（与项目 Selection.md 口径一致）；新增或移除后会用于后续品牌来源判断。最近更新：{brandUpdatedLabel(brandDict.updatedAt)}。
                </div>
              </div>
            </div>

            <div className="card">
              <div className="card-head">
                <h2>关键料与评审规则</h2>
                <span className="hint">默认值</span>
              </div>
              <div className="kv-list">
                <label className="kv-row" style={{ cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={rules.onlyKey}
                    onChange={(e) => onRulesChange({ onlyKey: e.target.checked })}
                  />
                  <span className="v">
                    仅评审关键料（U / 模块 / 连接器 J / 开关 SW / 晶振 Y / 电感 L / 功率器件 Q / 二极管 D）
                  </span>
                </label>
                <label className="kv-row" style={{ cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={rules.ignorePassives}
                    onChange={(e) => onRulesChange({ ignorePassives: e.target.checked })}
                  />
                  <span className="v">折叠忽略阻容 R/C、测试点 TP、保险丝 F、DNP（当前 {passiveCount} 组）</span>
                </label>
              </div>
              <div className="divider" />
              <div className="form-grid">
                <label>默认板数</label>
                <input className="input" style={{ width: 90 }} defaultValue="100" />
                <label>币种</label>
                <select className="select" defaultValue="CNY（人民币）">
                  <option>CNY（人民币）</option>
                </select>
                <label>默认策略</label>
                <select className="select" defaultValue="国产替代 + 成本 + 库存 + 直换优先">
                  <option>国产替代 + 成本 + 库存 + 直换优先</option>
                  <option>仅常用料优先</option>
                  <option>仅库存/缺货风险</option>
                  <option>自定义…</option>
                </select>
                <label>小板数提示</label>
                <input className="input" defaultValue="省 ≥ ￥0.05/板 或 ≥ 20%" />
              </div>
              <div style={{ marginTop: 10 }}>
                <button
                  className="button small"
                  onClick={() => toast("原型：策略模板与分析任务面板在 M2 接入")}
                >
                  <Icon name="filter" size={13} />
                  编辑策略模板
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>

      {dictOpen ? (
        <div
          className="modal-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) closeDict();
          }}
        >
          <div className="modal brand-dict-modal" role="dialog" aria-modal="true" aria-labelledby="brand-dict-title">
            <div className="modal-head">
              <div>
                <h2 id="brand-dict-title">管理品牌来源字典</h2>
                <p className="modal-sub">按品牌国籍维护国产 / 海外名单，保存后用于后续来源判断</p>
              </div>
              <button className="icon-button" onClick={closeDict} disabled={dictSaving} aria-label="关闭">
                <Icon name="close" size={15} />
              </button>
            </div>
            <div className="modal-body">
              <div className="dict-columns">
                <section className="dict-col">
                  <div className="dict-col-head">
                    <strong>国产（按品牌国籍）</strong>
                    <span className="badge tiny online">{dictDomestic.length} 项</span>
                  </div>
                  <div className="dict-add-row">
                    <input
                      className="input"
                      value={dictDomesticInput}
                      placeholder="添加国产 / 中国品牌…"
                      onChange={(e) => {
                        setDictDomesticInput(e.target.value);
                        setDictError("");
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          addBrand("domestic");
                        }
                      }}
                    />
                    <button className="button small primary" onClick={() => addBrand("domestic")}>
                      添加
                    </button>
                  </div>
                  <div className="dict-list">
                    {dictDomestic.map((brand, index) => (
                      <span key={brand} className="badge tiny online dict-chip">
                        {brand}
                        <button
                          type="button"
                          className="dict-remove"
                          aria-label={`移除 ${brand}`}
                          onClick={() => removeBrand("domestic", index)}
                        >
                          <Icon name="x" size={11} />
                        </button>
                      </span>
                    ))}
                    {dictDomestic.length === 0 ? <span className="muted dict-empty">暂无品牌</span> : null}
                  </div>
                </section>

                <section className="dict-col">
                  <div className="dict-col-head">
                    <strong>海外（按品牌国籍）</strong>
                    <span className="badge tiny">{dictOverseas.length} 项</span>
                  </div>
                  <div className="dict-add-row">
                    <input
                      className="input"
                      value={dictOverseasInput}
                      placeholder="添加海外品牌…"
                      onChange={(e) => {
                        setDictOverseasInput(e.target.value);
                        setDictError("");
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          addBrand("overseas");
                        }
                      }}
                    />
                    <button className="button small primary" onClick={() => addBrand("overseas")}>
                      添加
                    </button>
                  </div>
                  <div className="dict-list">
                    {dictOverseas.map((brand, index) => (
                      <span key={brand} className="badge tiny dict-chip">
                        {brand}
                        <button
                          type="button"
                          className="dict-remove"
                          aria-label={`移除 ${brand}`}
                          onClick={() => removeBrand("overseas", index)}
                        >
                          <Icon name="x" size={11} />
                        </button>
                      </span>
                    ))}
                    {dictOverseas.length === 0 ? <span className="muted dict-empty">暂无品牌</span> : null}
                  </div>
                </section>
              </div>
              {dictError ? <div className="modal-error">{dictError}</div> : null}
              <div className="modal-actions">
                <button className="button" onClick={closeDict} disabled={dictSaving}>
                  取消
                </button>
                <button className="button primary" onClick={() => void saveDictionary()} disabled={dictSaving}>
                  <Icon name="check" size={14} />
                  {dictSaving ? "保存中…" : "保存字典"}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
