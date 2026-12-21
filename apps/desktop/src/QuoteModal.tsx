import { useEffect, useRef, useState } from "react";
import { postOpenLoginWindow } from "./api";
import { Icon } from "./icons";
import type { SystemCheckEntry, SystemCheckResult } from "./types";

interface QuoteModalProps {
  force: boolean;
  interrupted?: string;
  itemCount: number;
  initialSilent: boolean;
  systemCheck: SystemCheckResult | null;
  systemCheckLoading: boolean;
  onRefreshSystemCheck: (silent?: boolean) => Promise<void>;
  onClose: () => void;
  onConfirm: (silent: boolean) => void;
  toast: (message: string) => void;
}

function dotClass(status: SystemCheckEntry["status"]): string {
  return status === "ok" ? "ok" : status === "fail" ? "danger" : "warn";
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export default function QuoteModal({
  force,
  interrupted,
  itemCount,
  initialSilent,
  systemCheck,
  systemCheckLoading,
  onRefreshSystemCheck,
  onClose,
  onConfirm,
  toast,
}: QuoteModalProps) {
  const [silent, setSilent] = useState(initialSilent);
  const [loginOpening, setLoginOpening] = useState(false);
  const autoCheckedRef = useRef(false);

  // 打开查价弹窗时先检查浏览器与立创登录态；严格模式只触发一次。
  useEffect(() => {
    if (autoCheckedRef.current) return;
    autoCheckedRef.current = true;
    void onRefreshSystemCheck();
  }, [onRefreshSystemCheck]);

  useEffect(() => {
    if (!systemCheck?.loginWindowOpen) return;
    const timer = window.setInterval(() => {
      void onRefreshSystemCheck();
    }, 3500);
    return () => window.clearInterval(timer);
  }, [systemCheck?.loginWindowOpen, onRefreshSystemCheck]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !loginOpening) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [loginOpening, onClose]);

  const loginWindowOpen = systemCheck?.loginWindowOpen === true;
  const busy = systemCheckLoading || loginOpening;
  const browserEntry = systemCheck?.checks.find((entry) => entry.id === "browser");
  const loginEntry = systemCheck?.checks.find((entry) => entry.id === "login");
  const browserOk = browserEntry?.status === "ok";
  const loginOk = loginEntry?.status === "ok";
  const canStart = !busy && !loginWindowOpen && itemCount > 0 && loginOk && browserOk;

  const openLogin = async () => {
    if (loginOpening) return;
    setLoginOpening(true);
    try {
      const result = await postOpenLoginWindow();
      toast(result.summary);
      await onRefreshSystemCheck();
    } catch (err) {
      toast(errorText(err));
    } finally {
      setLoginOpening(false);
    }
  };

  const startLabel = systemCheckLoading
    ? "检查登录中…"
    : loginWindowOpen
      ? "请先关闭登录窗口"
      : systemCheck && !browserOk
        ? "未找到浏览器"
        : systemCheck && !loginOk
          ? "请先登录立创"
          : silent
            ? force
              ? "重新查价 · 静默"
              : "静默查价"
            : force
              ? "重新查价 · 可见"
              : "可见浏览器查价";

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !loginOpening) onClose();
      }}
    >
      <div className="modal quote-modal" role="dialog" aria-modal="true" aria-labelledby="quote-modal-title">
        <div className="modal-head">
          <div>
            <h2 id="quote-modal-title">{force ? "重新查价" : "开始立创查价"}</h2>
            <p className="modal-sub">
              共 {itemCount} 组物料 · 查询立创价格与库存并估算整板成本
            </p>
          </div>
          <button className="icon-button" onClick={onClose} disabled={loginOpening} aria-label="关闭">
            <Icon name="close" size={15} />
          </button>
        </div>

        <div className="modal-body">
          {interrupted && <div className="quote-warn-note" role="alert">
            上次查价已暂停，已保留结果。{interrupted} 处理后再次查价会跳过已有报价的物料。
          </div>}
          <fieldset className="quote-mode-group">
            <legend>本次查价方式</legend>
            <label className={`quote-mode-option${silent ? " selected" : ""}`}>
              <input
                type="radio"
                name="quote-browser-mode"
                checked={silent}
                onChange={() => setSilent(true)}
              />
              <span className="quote-mode-copy">
                <strong>静默模式（不弹浏览器）</strong>
                <span>后台无头浏览器查价，窗口不会弹出；遇到登录或滑块验证时不会显示验证页面。</span>
              </span>
            </label>
            <label className={`quote-mode-option${!silent ? " selected" : ""}`}>
              <input
                type="radio"
                name="quote-browser-mode"
                checked={!silent}
                onChange={() => setSilent(false)}
              />
              <span className="quote-mode-copy">
                <strong>可见浏览器（弹出窗口）</strong>
                <span>启动可见 Edge/Chrome，可在窗口中手动登录、处理滑块验证或观察查询过程。</span>
              </span>
            </label>
          </fieldset>

          <section className="quote-check-box" aria-label="查价前登录与环境检查">
            <div className="quote-check-head">
              <div>
                <strong>查价前检查</strong>
                <span className="muted">运行环境、浏览器与立创登录状态</span>
              </div>
              <span
                className={`badge tiny ${
                  systemCheckLoading ? "soft" : systemCheck?.liveReady ? "online" : "warn"
                }`}
              >
                {systemCheckLoading ? "检查中…" : systemCheck?.liveReady ? "环境就绪" : "需关注"}
              </span>
            </div>

            {systemCheckLoading ? (
              <div className="quote-check-loading">正在检查登录状态和浏览器，请稍候…</div>
            ) : null}

            {systemCheck ? (
              <div className="quote-check-list">
                {systemCheck.checks.map((entry) => (
                  <div key={entry.id} className={`quote-check-row ${entry.status}`}>
                    <span className={`status-dot ${dotClass(entry.status)}`} />
                    <div>
                      <strong>{entry.label}</strong>
                      <span>{entry.detail}</span>
                    </div>
                  </div>
                ))}
              </div>
            ) : !systemCheckLoading ? (
              <div className="quote-note">尚未检查登录状态，可点击「重新检查登录状态」。</div>
            ) : null}

            {loginWindowOpen ? (
              <div className="quote-warn-note">
                登录窗口已打开：请在窗口中完成立创登录并关闭窗口，状态会自动刷新。
              </div>
            ) : null}
            {browserEntry?.status === "fail" ? (
              <div className="quote-warn-note">
                未找到 Microsoft Edge / Google Chrome，实时查询可能无法启动浏览器；本地缓存仍可尝试使用。
              </div>
            ) : null}

            <div className="quote-check-actions">
              <button
                className="button small"
                disabled={systemCheckLoading}
                onClick={() => void onRefreshSystemCheck()}
              >
                <Icon name={systemCheckLoading ? "refresh" : "search"} size={12} />
                {systemCheckLoading ? "检查中…" : "重新检查登录状态"}
              </button>
              <button
                className="button small"
                disabled={loginOpening || busy || loginWindowOpen}
                onClick={() => void openLogin()}
              >
                <Icon name="external" size={12} />
                {loginOpening ? "打开中…" : loginWindowOpen ? "登录窗口已打开" : "打开登录窗口"}
              </button>
            </div>

            {!systemCheckLoading && systemCheck && loginOk ? (
              <div className="quote-note">已检测到立创登录态，可直接开始查价。</div>
            ) : null}
            {!systemCheckLoading && systemCheck && !loginOk && !loginWindowOpen ? (
              <div className="quote-warn-note">
                未检测到立创登录态：立创未登录时不返回价格。请先点「打开登录窗口」完成登录，关闭窗口后会自动复查；登录成功后才能开始查价。
              </div>
            ) : null}
          </section>
        </div>

        <div className="modal-actions quote-modal-actions">
          <span className="quote-foot-hint">方式仅本次生效；默认值可在设置中修改</span>
          <div className="quote-foot-buttons">
            <button className="button" disabled={loginOpening} onClick={onClose}>
              取消
            </button>
            <button className="button primary" disabled={!canStart} onClick={() => onConfirm(silent)}>
              <Icon name={busy ? "refresh" : "shopping"} size={14} />
              {startLabel}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
