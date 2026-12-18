import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  getAgentStatus,
  postAgentChat,
  postAgentClear,
  postAgentConfig,
  postAgentSource,
  postAgentTest,
} from "./api";
import { Icon } from "./icons";
import type {
  ActivityEntry,
  AgentMessage,
  AgentStatusView,
  AgentTestResultView,
  ProjectState,
  ReviewItem,
  View,
} from "./types";
import { activeCandidate, fmtMoney, isAdopted, itemCosts } from "./utils";

interface AgentForm {
  piModel: string;
}

const EMPTY_FORM: AgentForm = {
  piModel: "",
};

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function roleAvatar(role: AgentMessage["role"]): string {
  if (role === "user") return "我";
  if (role === "assistant") return "AI";
  if (role === "error") return "!";
  return "系";
}

function prettyTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

export default function ChatPage({
  project,
  items,
  boardQty,
  selectedItem,
  activity,
  agentMessages,
  agentRunning,
  serverMode,
  onNav,
  toast,
}: {
  project: ProjectState;
  items: ReviewItem[];
  boardQty: number;
  selectedItem: ReviewItem | undefined;
  activity: ActivityEntry[];
  agentMessages: AgentMessage[];
  agentRunning: boolean;
  serverMode: boolean;
  onNav: (view: View) => void;
  toast: (message: string) => void;
}) {
  const isSeed = project.source === "seed";
  const [input, setInput] = useState("");
  const [status, setStatus] = useState<AgentStatusView | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [form, setForm] = useState<AgentForm>(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<AgentTestResultView | null>(null);
  const endRef = useRef<HTMLDivElement>(null);

  const applyStatus = useCallback((next: AgentStatusView, resetForm: boolean) => {
    setStatus(next);
    setStatusError(null);
    if (resetForm) {
      setForm({ piModel: next.config.piModel });
    }
  }, []);

  const refreshStatus = useCallback(
    async (resetForm = false) => {
      if (!serverMode) return;
      try {
        const next = await getAgentStatus();
        applyStatus(next, resetForm);
      } catch (err) {
        setStatusError(errorText(err));
      }
    },
    [applyStatus, serverMode],
  );

  useEffect(() => {
    void refreshStatus(true);
  }, [refreshStatus]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "end" });
  }, [agentMessages.length, agentRunning]);

  const adoptedText = useMemo(() => {
    const adopted = items.filter((i) => isAdopted(i.decision) && activeCandidate(i));
    const save = adopted.reduce((acc, item) => acc + (itemCosts(item, boardQty).save ?? 0), 0);
    return `${adopted.length} 项已采纳 · ${fmtMoney(save)}/板`;
  }, [items, boardQty]);

  const sendText = (raw: string) => {
    const text = raw.trim();
    if (!text) return;
    if (!serverMode) {
      toast("控制 API 未连接：请通过桌面软件或 npm run dev 打开");
      return;
    }
    if (agentRunning) {
      toast("AI 正在运行中，请等待当前回复完成");
      return;
    }
    setInput("");
    void postAgentChat(text).catch((err: unknown) => {
      setInput(raw);
      toast(errorText(err));
    });
  };

  const handleClear = () => {
    if (!serverMode) {
      toast("控制 API 未连接");
      return;
    }
    if (agentRunning) {
      toast("AI 正在运行中，无法清空对话");
      return;
    }
    void postAgentClear()
      .then(() => toast("已清空对话与后台日志"))
      .catch((err: unknown) => toast(errorText(err)));
  };

  const startAutoSource = () => {
    if (!serverMode) {
      toast("控制 API 未连接：请通过桌面软件或 npm run dev 打开");
      return;
    }
    if (agentRunning) {
      toast("AI 正在运行中，请等待当前任务完成");
      return;
    }
    setInput("");
    void postAgentSource({ scope: "key" })
      .then((result) => {
        toast(result.summary ?? (result.accepted ? `AI 自动找料已开始（${result.queued} 项）` : "没有待处理的关键物料"));
      })
      .catch((err: unknown) => toast(errorText(err)));
  };

  const saveConfig = () => {
    if (!serverMode) {
      toast("控制 API 未连接");
      return;
    }
    setSaving(true);
    void postAgentConfig({
      piModel: form.piModel,
    })
      .then(async () => {
        toast("PI-agent 设置已保存");
        await refreshStatus(false);
      })
      .catch((err: unknown) => toast(errorText(err)))
      .finally(() => setSaving(false));
  };

  const runTest = () => {
    if (!serverMode) {
      toast("控制 API 未连接");
      return;
    }
    if (testing || agentRunning) {
      toast("AI 正在运行中，请稍候再测试");
      return;
    }
    setTesting(true);
    setTestResult(null);
    void postAgentTest({
      piModel: form.piModel,
    })
      .then(async (result) => {
        setTestResult(result);
        toast(result.ok ? "PI-agent 连接测试通过" : `PI-agent 测试失败：${result.message}`);
        await refreshStatus(false);
      })
      .catch((err: unknown) => {
        const result: AgentTestResultView = {
          ok: false,
          provider: "pi",
          message: errorText(err),
          latencyMs: 0,
        };
        setTestResult(result);
        toast(`PI-agent 测试失败：${result.message}`);
      })
      .finally(() => setTesting(false));
  };

  const piBadge = status?.piAvailable
    ? `PI-agent ${status.piVersion} 已检测`
    : status
      ? "PI-agent 未检测到"
      : "检测 PI-agent…";

  const quickQuestions = isSeed
    ? ["当前整板估算和已采纳节省分别是多少？", "哪些物料待决策 / 待验证？", "变更单怎么交接给改图流程？"]
    : ["当前整板估算多少钱？哪些组还没报价？", "哪些物料还需要人工核对或决策？", "下一步建议怎么做？"];

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>
            AI / 运行后台
            <span className="badge soft">辅助 · 不替代BOM表</span>
          </h1>
          <p className="page-sub">
            查看解析/查价后台日志，并与本机 PI-agent 对话；价格、库存、手册证据仍以BOM表和查价数据为准
          </p>
        </div>
        <div className="page-actions">
          <button
            className="button primary"
            onClick={startAutoSource}
            disabled={!serverMode || agentRunning}
            title="让内置 AI Agent 对全部待决策关键料自动检索立创替代候选（只生成建议，不替人采纳）"
          >
            <Icon name="sparkles" size={14} />
            {agentRunning ? "AI 运行中…" : "AI 自动找料"}
          </button>
          <button
            className="button small"
            onClick={() => onNav("review")}
            title="返回BOM表"
          >
            <Icon name="table" size={13} />
            返回BOM表
          </button>
          <button className="button" onClick={handleClear} disabled={agentRunning || agentMessages.length === 0}>
            <Icon name="trash" size={14} />
            清空对话
          </button>
        </div>
      </div>

      <div className="chat-layout">
        <div className="panel chat-panel">
          <div className="chat-context">
            <span className="ctx-label">上下文</span>
            <span className="badge soft">{project.name}</span>
            <span className="badge solid-accent">{project.version}</span>
            {selectedItem ? <span className="badge accent">选中 {selectedItem.refsShort ?? selectedItem.refs}</span> : null}
            <span className="badge soft">板数 {boardQty}</span>
            <span className="badge soft" style={{ marginLeft: "auto" }}>
              {adoptedText}
            </span>
          </div>
          <div className="chat-messages">
            {agentMessages.length === 0 && !agentRunning ? (
              <div className="chat-msg assistant">
                <span className="avatar">AI</span>
                <div className="bubble">
                  {serverMode
                    ? `已载入项目「${project.name} · ${project.version}」（${items.length} 组物料，${boardQty} 板）。\n可以让 AI 自动找料（点右上角，或在输入框单独发送“自动找料”），也可以问当前整板估算、待决策项、单颗料依据或下一步建议；后台运行日志会按时间显示在这里。`
                    : "控制 API 未连接：请通过桌面软件打开，或先运行开发服务。"}
                  <span className="meta">
                    {status?.piAvailable
                      ? `本机 PI-agent ${status.piVersion} 可用；对话前建议先测试连接`
                      : "本机 PI-agent 未就绪，可在右侧测试与检查"}
                  </span>
                </div>
              </div>
            ) : null}
            {agentMessages.map((m) => (
              <div key={m.id} className={`chat-msg ${m.role}`}>
                <span className="avatar">{roleAvatar(m.role)}</span>
                <div className="bubble">
                  {m.text}
                  <span className="meta">
                    {[m.meta, prettyTime(m.at)].filter(Boolean).join(" · ")}
                  </span>
                </div>
              </div>
            ))}
            {agentRunning ? (
              <div className="chat-msg system">
                <span className="avatar">…</span>
                <div className="bubble">
                  AI 正在运行/等待返回
                  <span className="meta">完成后会自动显示在这里；不要重复提交</span>
                </div>
              </div>
            ) : null}
            <div ref={endRef} />
          </div>
          <div className="chat-input">
            <textarea
              className="textarea"
              rows={2}
              placeholder={
                serverMode
                  ? "问当前项目（如整板估算、待决策项、单颗料依据）…（Enter 发送，Shift+Enter 换行）"
                  : "控制 API 未连接，无法发送"
              }
              value={input}
              disabled={!serverMode || agentRunning}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  sendText(input);
                }
              }}
            />
            <button
              className="button primary"
              onClick={() => sendText(input)}
              disabled={!serverMode || agentRunning || !input.trim()}
            >
              <Icon name="send" size={14} />
              {agentRunning ? "运行中…" : "发送"}
            </button>
          </div>
        </div>

        <div className="chat-side">
          <div className="card agent-card">
            <div className="card-head">
              <h3>AI Agent 设置</h3>
              <span className="hint">PI-agent</span>
            </div>
            {statusError ? (
              <div className="agent-test-result fail">检测 AI Agent 状态失败：{statusError}</div>
            ) : null}
            <div className="agent-status-row">
              <span className={`badge tiny ${status?.piAvailable ? "online" : status ? "warn" : "soft"}`}>
                {piBadge}
              </span>
              <span className="badge tiny soft">
                模型：{status?.config.piModel || "pi 默认"}
              </span>
            </div>
            {status?.piError ? (
              <div className="muted" style={{ fontSize: 10.5, marginTop: 4 }}>{status.piError}</div>
            ) : null}
            <div className="form-grid agent-form-grid">
              <label>PI 模型</label>
              <input
                className="input mono"
                placeholder="留空用 pi 默认模型，如 cc-switch-deep-seek/deepseek-v4-flash"
                value={form.piModel}
                onChange={(e) => setForm((prev) => ({ ...prev, piModel: e.target.value }))}
              />
            </div>
            <div className="agent-btn-row">
              <button className="button small primary" onClick={saveConfig} disabled={saving || testing}>
                <Icon name="check" size={13} />
                {saving ? "保存中…" : "保存设置"}
              </button>
              <button className="button small" onClick={runTest} disabled={testing || agentRunning}>
                <Icon name="plug" size={13} />
                {testing ? "测试 PI…" : "测试 PI-agent"}
              </button>
            </div>
            {testResult ? (
              <div className={`agent-test-result ${testResult.ok ? "ok" : "fail"}`}>
                <strong>
                  PI-agent 测试{testResult.ok ? "通过" : "失败"}
                  {`（${testResult.latencyMs} ms）`}
                </strong>
                <div>{testResult.message}</div>
              </div>
            ) : null}
            <div className="muted" style={{ fontSize: 10.5, marginTop: 7, lineHeight: 1.55 }}>
              本机 PI-agent 通过已安装的 <span className="mono">pi</span> 以 RPC 子进程嵌入。测试会实际发送一句短提示并记录到对话日志；若提示版本、模型或服务不可达，请先检查本机 pi 配置。
            </div>
          </div>

          <div className="card">
            <div className="card-head">
              <h3>当前任务</h3>
              <span className="hint">{isSeed ? "示例项目" : "当前项目"}</span>
            </div>
            <div className="task-list">
              <div className="task-item">
                <div className="t-top">
                  <Icon name="file" size={13} />
                  {project.name} · {project.version}
                  <span className="badge tiny online">已载入</span>
                </div>
                <div className="t-meta">
                  {items.length} 组物料 · 板数 {boardQty}
                  {project.importedAt
                    ? ` · ${new Date(project.importedAt).toLocaleString("zh-CN", { hour12: false })}`
                    : ""}
                </div>
              </div>
              <div className="task-item">
                <div className="t-top">
                  <Icon name="shopping" size={13} />
                  查价 / 导出
                  <span className="badge tiny soft">{serverMode ? "控制 API" : "未连接"}</span>
                </div>
                <div className="t-meta">BOM表「立创查价」和「导出 BOM / CSV」的运行情况会写入左侧对话日志</div>
              </div>
              <div className="task-item">
                <div className="t-top">
                  <Icon name="upload" size={13} />
                  改图交接
                  <span className="badge tiny solid-accent">变更单</span>
                </div>
                <div className="t-meta">change-order-{project.version}.md → 由「变更单」页复制或下载</div>
              </div>
            </div>
          </div>

          <div className="card">
            <div className="card-head">
              <h3>操作记录</h3>
              <span className="hint">{serverMode ? "实时 · 控制 API" : "本地回退"}</span>
            </div>
            <div className="activity-list">
              {activity.slice(0, 8).map((entry) => (
                <div key={entry.id} className={`activity-item actor-${entry.actor}`}>
                  <div className="a-top">
                    <span
                      className={`badge tiny ${
                        entry.actor === "agent"
                          ? "solid-accent"
                          : entry.actor === "human"
                            ? "solid-success"
                            : "solid-muted"
                      }`}
                    >
                      {entry.actor === "agent" ? "Agent" : entry.actor === "human" ? "人工" : "系统"}
                    </span>
                    <strong>{entry.actorName}</strong>
                    <span className="a-time">
                      {new Date(entry.at).toLocaleTimeString("zh-CN", {
                        hour12: false,
                        hour: "2-digit",
                        minute: "2-digit",
                      })}
                    </span>
                  </div>
                  <div className="a-summary">{entry.summary}</div>
                </div>
              ))}
            </div>
            <div className="muted" style={{ fontSize: 10.5, marginTop: 7, lineHeight: 1.55 }}>
              Agent 通过控制 API 导入候选、改价格/库存、加常用料；人工决策与验证清单不开放给 Agent。
            </div>
          </div>

          <div className="card">
            <div className="card-head">
              <h3>快速提问</h3>
              <span className="hint">会发送给当前对话引擎</span>
            </div>
            <div style={{ display: "grid", gap: 5 }}>
              {quickQuestions.map((q) => (
                <button
                  key={q}
                  className="button small"
                  style={{ justifyContent: "flex-start", textAlign: "left", whiteSpace: "normal" }}
                  disabled={!serverMode || agentRunning}
                  onClick={() => sendText(q)}
                >
                  {q}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
