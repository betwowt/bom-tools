import { useEffect, useRef, useState } from "react";
import { postProjectNew, postProjectOpen, postProjectUpload, postReset } from "./api";
import { Icon } from "./icons";
import type { ControlState, ProjectState } from "./types";

interface ProjectModalProps {
  project: ProjectState;
  boardQty: number;
  serverMode: boolean;
  onClose: () => void;
  onApply: (state: ControlState) => void;
  toast: (message: string) => void;
}

function clampBoardQty(value: number): number {
  return Math.max(1, Math.min(9999, Math.round(Number(value) || 1)));
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

async function fileToBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export default function ProjectModal({
  project,
  boardQty,
  serverMode,
  onClose,
  onApply,
  toast,
}: ProjectModalProps) {
  const [tab, setTab] = useState<"file" | "new">("file");
  const [pdfChipPackage, setPdfChipPackage] = useState("");
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [pathInput, setPathInput] = useState(project.source === "imported" && project.root ? project.root : "");
  const [projectName, setProjectName] = useState("");
  const [version, setVersion] = useState(project.source === "imported" ? project.version : "RevA");
  const [qty, setQty] = useState(boardQty);
  const [newName, setNewName] = useState("");
  const [newDir, setNewDir] = useState("");
  const [newQty, setNewQty] = useState(boardQty);
  const [busy, setBusy] = useState<"upload" | "path" | "new" | "reset" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  const submitUpload = async () => {
    if (!serverMode) {
      setError("本机服务未连接：请通过桌面程序或 npm run dev 打开界面。");
      return;
    }
    if (!selectedFile) {
      setError("请先选择原理图 PDF、BOM CSV/TSV 或项目文件。");
      return;
    }
    if (selectedFile.size > 16 * 1024 * 1024) {
      setError("文件超过 16MB，请改用「本地路径」导入。");
      return;
    }
    setBusy("upload");
    setError(null);
    try {
      const result = await postProjectUpload({
        filename: selectedFile.name,
        contentBase64: await fileToBase64(selectedFile),
        name: projectName.trim() || undefined,
        version: version.trim() || undefined,
        boardQty: clampBoardQty(qty),
        pdfChipPackage: pdfChipPackage || undefined,
      });
      onApply(result.state);
      onClose();
      toast(`${result.summary} · 下一步：立创查价`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const submitPath = async () => {
    if (!serverMode) {
      setError("本机服务未连接：请通过桌面程序或 npm run dev 打开界面。");
      return;
    }
    if (!pathInput.trim()) {
      setError("请填写文件或项目文件夹的完整路径。");
      return;
    }
    setBusy("path");
    setError(null);
    try {
      const result = await postProjectOpen({
        dir: pathInput.trim(),
        name: projectName.trim() || undefined,
        version: version.trim() || undefined,
        boardQty: clampBoardQty(qty),
        pdfChipPackage: pdfChipPackage || undefined,
      });
      onApply(result.state);
      onClose();
      toast(`${result.summary} · 下一步：立创查价`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const submitNew = async () => {
    if (!serverMode) {
      setError("本机服务未连接：请通过桌面程序或 npm run dev 打开界面。");
      return;
    }
    if (!newName.trim()) {
      setError("请填写项目名称。");
      return;
    }
    setBusy("new");
    setError(null);
    try {
      const state = await postProjectNew({
        name: newName.trim(),
        version: "RevA",
        dir: newDir.trim() || undefined,
        boardQty: clampBoardQty(newQty),
      });
      onApply(state);
      onClose();
      toast(`已创建空白项目：${state.project.name} · 下一步：导入 PDF 或 BOM`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const restoreSample = async () => {
    if (!serverMode || busy) return;
    setBusy("reset");
    setError(null);
    try {
      const state = await postReset();
      onApply(state);
      onClose();
      toast(`已恢复内置示例项目：${state.project.name} · ${state.project.version}`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const busyAny = busy !== null;

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busyAny) onClose();
      }}
    >
      <div className="modal project-modal" role="dialog" aria-modal="true" aria-labelledby="project-modal-title">
        <div className="modal-head">
          <div>
            <h2 id="project-modal-title">导入文件 / 新建项目</h2>
            <p className="modal-sub">
              当前：{project.name} · {project.version}
              {project.source === "seed" ? "（内置示例）" : ""}
            </p>
          </div>
          <button className="icon-button" onClick={onClose} disabled={busyAny} aria-label="关闭">
            <Icon name="close" size={15} />
          </button>
        </div>

        <div className="modal-tabs" role="tablist" aria-label="项目入口">
          <button
            role="tab"
            aria-selected={tab === "file"}
            className={`modal-tab${tab === "file" ? " active" : ""}`}
            onClick={() => {
              setTab("file");
              setError(null);
            }}
          >
            导入原理图 / BOM
          </button>
          <button
            role="tab"
            aria-selected={tab === "new"}
            className={`modal-tab${tab === "new" ? " active" : ""}`}
            onClick={() => {
              setTab("new");
              setError(null);
            }}
          >
            新建空白项目
          </button>
        </div>

        {!serverMode ? (
          <div className="modal-note warn">本机服务未连接：请通过桌面程序或 npm run dev 打开界面后再导入。</div>
        ) : null}

        {tab === "file" ? (
          <div className="modal-body">
            <div className="import-card">
              <div className="import-card-icon">
                <Icon name="file" size={22} />
              </div>
              <div className="import-card-main">
                <strong>选一个文件，自动创建项目并解析物料</strong>
                <p>支持原理图 PDF、BOM CSV/TSV、KiCad 工程文件、project.json 或 result.json。无需先新建项目。</p>
                <div className="import-card-row">
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".pdf,.csv,.tsv,.json,.kicad_sch,.kicad_pro"
                    style={{ display: "none" }}
                    onChange={(event) => {
                      setSelectedFile(event.target.files?.[0] ?? null);
                      setError(null);
                    }}
                  />
                  <button
                    className="button"
                    disabled={busyAny}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <Icon name="folder" size={14} />
                    选择文件
                  </button>
                  {selectedFile ? (
                    <span className="picked-file">
                      <strong>{selectedFile.name}</strong>
                      <span className="muted">{formatBytes(selectedFile.size)}</span>
                      <button
                        className="icon-button"
                        aria-label="清除已选文件"
                        disabled={busyAny}
                        onClick={() => {
                          setSelectedFile(null);
                          if (fileInputRef.current) fileInputRef.current.value = "";
                        }}
                      >
                        <Icon name="close" size={12} />
                      </button>
                    </span>
                  ) : (
                    <span className="muted">尚未选择文件</span>
                  )}
                </div>
              </div>
            </div>

            {(/\.pdf$/i.test(selectedFile?.name ?? "") || /\.pdf$/i.test(pathInput.trim())) && (
              <label className="field">
                <span>PDF 未标注封装时，按以下规格估算普通贴片阻容</span>
                <select className="input" value={pdfChipPackage} disabled={busyAny}
                  onChange={event => setPdfChipPackage(event.target.value)}>
                  <option value="">自动估算（需核对）</option>
                  {["0201", "0402", "0603", "0805", "1206"].map(pkg =>
                    <option key={pkg} value={pkg}>{pkg}</option>
                  )}
                </select>
              </label>
            )}

            <details className="modal-details">
              <summary>更多选项（项目名 / 版本 / 板数，可选）</summary>
              <div className="field-row">
                <label className="field">
                  <span>项目名称</span>
                  <input
                    className="input"
                    value={projectName}
                    onChange={(event) => setProjectName(event.target.value)}
                    placeholder="默认使用文件名"
                    disabled={busyAny}
                  />
                </label>
                <label className="field narrow">
                  <span>版本</span>
                  <input
                    className="input"
                    value={version}
                    onChange={(event) => setVersion(event.target.value)}
                    placeholder="RevA"
                    disabled={busyAny}
                  />
                </label>
                <label className="field narrow">
                  <span>板数</span>
                  <input
                    className="input"
                    type="number"
                    min={1}
                    max={9999}
                    value={qty}
                    onChange={(event) => setQty(Number(event.target.value) || 1)}
                    disabled={busyAny}
                  />
                </label>
              </div>
            </details>

            <details className="modal-details">
              <summary>已有本地项目文件夹或结果文件？直接填路径</summary>
              <div className="modal-inline-path">
                <input
                  className="input mono"
                  value={pathInput}
                  onChange={(event) => setPathInput(event.target.value)}
                  placeholder="例如 F:\projects\我的项目 或 ...\result.json"
                  disabled={busyAny}
                />
                <button className="button" disabled={busyAny || !pathInput.trim()} onClick={() => void submitPath()}>
                  {busy === "path" ? "打开中…" : "打开路径"}
                </button>
              </div>
              <small className="muted">
                可填项目文件夹，或直接填原理图 PDF / BOM CSV/TSV / KiCad / result.json 的完整路径。
              </small>
            </details>

            {error ? <div className="modal-error">{error}</div> : null}
            <div className="modal-actions">
              <button
                className="button primary"
                disabled={busyAny || !serverMode || !selectedFile}
                onClick={() => void submitUpload()}
              >
                <Icon name="upload" size={14} />
                {busy === "upload" ? "解析中…" : "导入并解析"}
              </button>
              <button className="button" disabled={busyAny} onClick={onClose}>
                取消
              </button>
            </div>
          </div>
        ) : (
          <div className="modal-body">
            <div className="modal-note">
              只有没有原理图或 BOM 时才需要空白项目；创建后仍要导入 PDF / BOM 才能查价。
            </div>
            <div className="field-row">
              <label className="field">
                <span>项目名称</span>
                <input
                  className="input"
                  value={newName}
                  onChange={(event) => setNewName(event.target.value)}
                  placeholder="例如：我的新项目"
                  disabled={busyAny}
                  autoFocus
                />
              </label>
              <label className="field narrow">
                <span>板数</span>
                <input
                  className="input"
                  type="number"
                  min={1}
                  max={9999}
                  value={newQty}
                  onChange={(event) => setNewQty(Number(event.target.value) || 1)}
                  disabled={busyAny}
                />
              </label>
            </div>
            <label className="field">
              <span>项目文件夹（可选）</span>
              <input
                className="input mono"
                value={newDir}
                onChange={(event) => setNewDir(event.target.value)}
                placeholder="F:\projects\我的新项目"
                disabled={busyAny}
              />
              <small>用于存放 .lcsc-tmp 导出结果；留空可稍后导入文件时自动创建。</small>
            </label>
            {error ? <div className="modal-error">{error}</div> : null}
            <div className="modal-actions">
              <button className="button primary" disabled={busyAny || !serverMode} onClick={() => void submitNew()}>
                <Icon name="plus" size={14} />
                {busy === "new" ? "创建中…" : "创建空白项目"}
              </button>
              <button className="button" disabled={busyAny} onClick={onClose}>
                取消
              </button>
            </div>
          </div>
        )}

        <div className="project-help">
          <strong>接下来会发生什么</strong>
          <ol>
            <li>导入 PDF 或 BOM 后，系统自动解析出物料清单；</li>
            <li>点「立创查价」获取候选与价格，估算整板成本；</li>
            <li>在下方逐颗核对、对比或调整物料，再导出 BOM / CSV 与报告。</li>
          </ol>
          {project.source !== "seed" ? (
            <button className="link-button" disabled={busyAny || !serverMode} onClick={() => void restoreSample()}>
              恢复内置示例数据
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
