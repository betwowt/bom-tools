import type {
  AgentConfigView,
  AgentStatusView,
  AgentTestResultView,
  BrandDictionary,
  Candidate,
  CommonPart,
  ControlState,
  MaterialComparison,
  ProjectDiff,
  ReviewRules,
  StrategyRunStats,
  SystemCheckEntry,
  SystemCheckResult,
} from "./types";

/** UI requests carry the per-launch token injected into index.html; external agents cannot set human-owned fields. */
function uiToken(): string {
  return document.querySelector('meta[name="ui-token"]')?.getAttribute("content") ?? "";
}

async function parseResponse(res: Response): Promise<{ state: ControlState } & Record<string, unknown>> {
  const data: unknown = await res.json().catch(() => ({}));
  if (!res.ok) {
    const message =
      typeof data === "object" && data !== null && "error" in data && typeof data.error === "string"
        ? data.error
        : `请求失败（HTTP ${res.status}）`;
    throw new Error(message);
  }
  return data as { state: ControlState } & Record<string, unknown>;
}

async function parseAny(res: Response): Promise<Record<string, unknown>> {
  const data: unknown = await res.json().catch(() => ({}));
  if (!res.ok) {
    const message =
      typeof data === "object" && data !== null && "error" in data && typeof data.error === "string"
        ? data.error
        : `请求失败（HTTP ${res.status}）`;
    throw new Error(message);
  }
  return (typeof data === "object" && data !== null ? data : {}) as Record<string, unknown>;
}

export async function postWindowAction(
  action: "minimize" | "toggle-max" | "close" | "drag",
): Promise<{ ok: boolean; message?: string }> {
  const res = await fetch("/api/window", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-UI-Token": uiToken() },
    body: JSON.stringify({ action }),
  });
  const data = await parseAny(res);
  return {
    ok: data.ok === true,
    message: typeof data.message === "string" ? data.message : undefined,
  };
}

export async function getAgentStatus(): Promise<AgentStatusView> {
  const res = await fetch("/api/agent/status", { cache: "no-store" });
  const data = await parseAny(res);
  return {
    piAvailable: data.piAvailable === true,
    piVersion: typeof data.piVersion === "string" ? data.piVersion : "",
    piError: typeof data.piError === "string" ? data.piError : undefined,
    config: data.config as AgentConfigView,
    running: data.running === true,
  };
}

export async function postAgentConfig(patch: Record<string, unknown>): Promise<AgentConfigView> {
  const res = await fetch("/api/agent/config", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-UI-Token": uiToken() },
    body: JSON.stringify(patch),
  });
  const data = await parseAny(res);
  return data.config as AgentConfigView;
}

export async function postAgentTest(payload: Record<string, unknown>): Promise<AgentTestResultView> {
  const res = await fetch("/api/agent/test", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-UI-Token": uiToken() },
    body: JSON.stringify(payload),
  });
  const data = await parseAny(res);
  return {
    ok: data.ok === true,
    provider: typeof data.provider === "string" ? data.provider : "",
    message: typeof data.message === "string" ? data.message : "",
    latencyMs: typeof data.latencyMs === "number" ? data.latencyMs : 0,
    text: typeof data.text === "string" ? data.text : undefined,
  };
}

export async function postAgentChat(message: string): Promise<void> {
  const res = await fetch("/api/agent/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-UI-Token": uiToken() },
    body: JSON.stringify({ message }),
  });
  await parseAny(res);
}

export async function postAgentSource(
  options: { scope?: "key" | "all"; force?: boolean } = {},
): Promise<{ accepted: boolean; queued: number; summary?: string }> {
  const res = await fetch("/api/agent/source", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-UI-Token": uiToken() },
    body: JSON.stringify(options),
  });
  const data = await parseAny(res);
  return {
    accepted: data.accepted === true,
    queued: typeof data.queued === "number" ? data.queued : 0,
    summary: typeof data.summary === "string" ? data.summary : undefined,
  };
}

export async function postAgentClear(): Promise<void> {
  const res = await fetch("/api/agent/clear", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-UI-Token": uiToken() },
    body: "{}",
  });
  await parseAny(res);
}

export async function getServerState(): Promise<ControlState> {
  const res = await fetch("/api/state", { cache: "no-store" });
  const data = await parseResponse(res);
  return data.state;
}

export async function postUi(patch: {
  view?: string;
  selectedId?: string | null;
  boardQty?: number;
  rules?: Partial<ReviewRules>;
  silentLookup?: boolean;
}): Promise<ControlState> {
  const res = await fetch("/api/ui", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-UI-Token": uiToken() },
    body: JSON.stringify(patch),
  });
  return (await parseResponse(res)).state;
}

export async function postRunStrategy(): Promise<{
  state: ControlState;
  summary: string;
  stats: StrategyRunStats;
}> {
  const res = await fetch("/api/strategy/run", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-UI-Token": uiToken() },
    body: JSON.stringify({ strategy: "default" }),
  });
  const data = await parseResponse(res);
  return {
    state: data.state,
    summary: typeof data.summary === "string" ? data.summary : "",
    stats: data.stats as StrategyRunStats,
  };
}

export async function postDecision(itemId: string, decision: string): Promise<ControlState> {
  const res = await fetch(`/api/items/${encodeURIComponent(itemId)}/decision`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-UI-Token": uiToken() },
    body: JSON.stringify({ decision }),
  });
  return (await parseResponse(res)).state;
}

export async function postDeleteItemCache(itemId: string): Promise<{
  state: ControlState;
  summary: string;
  deleted: number;
  deletedFiles: string[];
}> {
  const res = await fetch(`/api/items/${encodeURIComponent(itemId)}/cache/delete`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-UI-Token": uiToken() },
    body: "{}",
  });
  const data = await parseResponse(res);
  return {
    state: data.state,
    summary: typeof data.summary === "string" ? data.summary : "",
    deleted: typeof data.deleted === "number" ? data.deleted : 0,
    deletedFiles: Array.isArray(data.deletedFiles)
      ? data.deletedFiles.filter((name): name is string => typeof name === "string")
      : [],
  };
}

export async function postBulkDecision(
  itemIds: string[],
  decision: "adopted_verified" = "adopted_verified",
): Promise<{ state: ControlState; summary: string; applied: number; skipped: number }> {
  const res = await fetch("/api/items/decision-bulk", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-UI-Token": uiToken() },
    body: JSON.stringify({ itemIds, decision }),
  });
  const data = await parseResponse(res);
  return {
    state: data.state,
    summary: typeof data.summary === "string" ? data.summary : "",
    applied: typeof data.applied === "number" ? data.applied : 0,
    skipped: typeof data.skipped === "number" ? data.skipped : 0,
  };
}

export async function postVerify(key: string, checked: boolean): Promise<ControlState> {
  const res = await fetch("/api/verify", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-UI-Token": uiToken() },
    body: JSON.stringify({ key, checked }),
  });
  return (await parseResponse(res)).state;
}

export async function postSelectCandidate(itemId: string, candidateId: string): Promise<ControlState> {
  const res = await fetch(`/api/items/${encodeURIComponent(itemId)}/select-candidate`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-UI-Token": uiToken() },
    body: JSON.stringify({ candidateId }),
  });
  return (await parseResponse(res)).state;
}

export async function lookupLibraryPart(lcsc: string, mpn = ""): Promise<CommonPart> {
  const params = new URLSearchParams();
  if (lcsc.trim()) params.set("lcsc", lcsc.trim());
  if (mpn.trim()) params.set("mpn", mpn.trim());
  const res = await fetch(`/api/library/lookup?${params.toString()}`, { cache: "no-store" });
  const data = await parseAny(res);
  if (!data.draft || typeof data.draft !== "object") {
    throw new Error("查询接口未返回可用物料信息");
  }
  return data.draft as CommonPart;
}

export async function postBrandDict(brandDict: BrandDictionary): Promise<ControlState> {
  const res = await fetch("/api/brand-dict", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-UI-Token": uiToken() },
    body: JSON.stringify({ brandDict }),
  });
  return (await parseResponse(res)).state;
}

export async function postLibrary(part: Record<string, unknown>): Promise<ControlState> {
  const res = await fetch("/api/library", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-UI-Token": uiToken() },
    body: JSON.stringify({ part }),
  });
  return (await parseResponse(res)).state;
}

export async function deleteLibrary(id: string): Promise<ControlState> {
  const res = await fetch(`/api/library/${encodeURIComponent(id)}`, {
    method: "DELETE",
    headers: { "X-UI-Token": uiToken() },
  });
  return (await parseResponse(res)).state;
}

export interface ProjectOpenResult {
  state: ControlState;
  summary: string;
  warnings: string[];
}

export async function getSystemCheck(): Promise<SystemCheckResult> {
  const res = await fetch("/api/system/check", { cache: "no-store" });
  const data = await parseAny(res);
  const rawChecks = Array.isArray(data.checks) ? data.checks : [];
  const checks: SystemCheckEntry[] = [];
  for (const raw of rawChecks) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    checks.push({
      id: item.id as SystemCheckEntry["id"],
      label: typeof item.label === "string" ? item.label : "",
      status:
        item.status === "ok" || item.status === "warn" || item.status === "fail"
          ? item.status
          : "warn",
      requiredForLive: item.requiredForLive === true,
      detail: typeof item.detail === "string" ? item.detail : "",
      ...(typeof item.action === "string" ? { action: item.action as SystemCheckEntry["action"] } : {}),
      ...(typeof item.actionLabel === "string" ? { actionLabel: item.actionLabel } : {}),
      ...(typeof item.path === "string" ? { path: item.path } : {}),
    });
  }
  return {
    liveReady: data.liveReady === true,
    summary: typeof data.summary === "string" ? data.summary : "",
    checkedAt: typeof data.checkedAt === "string" ? data.checkedAt : "",
    checks,
    cacheCount: typeof data.cacheCount === "number" ? data.cacheCount : 0,
    repoRoot: typeof data.repoRoot === "string" ? data.repoRoot : null,
    profileDir: typeof data.profileDir === "string" ? data.profileDir : null,
    loginWindowOpen: data.loginWindowOpen === true,
  };
}

export async function postSystemInstall(
  component: "node" | "modules" | "browser",
): Promise<{ summary: string }> {
  const res = await fetch("/api/system/install", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-UI-Token": uiToken() },
    body: JSON.stringify({ component }),
  });
  const data = await parseAny(res);
  return { summary: typeof data.summary === "string" ? data.summary : "安装完成" };
}

export async function postOpenLoginWindow(): Promise<{ summary: string; profileDir?: string }> {
  const res = await fetch("/api/system/login/open", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-UI-Token": uiToken() },
    body: "{}",
  });
  const data = await parseAny(res);
  return {
    summary: typeof data.summary === "string" ? data.summary : "已打开登录窗口",
    profileDir: typeof data.profileDir === "string" ? data.profileDir : undefined,
  };
}

export async function postProjectNew(payload: {
  name: string;
  version?: string;
  dir?: string;
  boardQty?: number;
}): Promise<ControlState> {
  const res = await fetch("/api/project/new", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-UI-Token": uiToken() },
    body: JSON.stringify(payload),
  });
  return (await parseResponse(res)).state;
}

export async function postProjectOpen(payload: {
  pdfChipPackage?: string;
  dir?: string;
  resultPath?: string;
  name?: string;
  version?: string;
  boardQty?: number;
}): Promise<ProjectOpenResult> {
  const res = await fetch("/api/project/open", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-UI-Token": uiToken() },
    body: JSON.stringify(payload),
  });
  const data = await parseResponse(res);
  return {
    state: data.state,
    summary: typeof data.summary === "string" ? data.summary : "",
    warnings: Array.isArray(data.warnings) ? data.warnings.filter((w): w is string => typeof w === "string") : [],
  };
}

export interface ProjectUploadResult {
  state: ControlState;
  summary: string;
  warnings: string[];
  projectDir?: string;
  uploadPath?: string;
}

export async function postProjectUpload(payload: {
  pdfChipPackage?: string;
  filename: string;
  contentBase64: string;
  name?: string;
  version?: string;
  boardQty?: number;
}): Promise<ProjectUploadResult> {
  const res = await fetch("/api/project/upload", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-UI-Token": uiToken() },
    body: JSON.stringify(payload),
  });
  const data = await parseResponse(res);
  return {
    state: data.state,
    summary: typeof data.summary === "string" ? data.summary : "",
    warnings: Array.isArray(data.warnings) ? data.warnings.filter((w): w is string => typeof w === "string") : [],
    projectDir: typeof data.projectDir === "string" ? data.projectDir : undefined,
    uploadPath: typeof data.uploadPath === "string" ? data.uploadPath : undefined,
  };
}

export async function postRevealTmpDir(): Promise<{ path: string; opened: boolean }> {
  const res = await fetch("/api/project/reveal", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-UI-Token": uiToken() },
    body: "{}",
  });
  const data = await parseResponse(res);
  return {
    path: typeof data.path === "string" ? data.path : "",
    opened: data.opened === true,
  };
}

export async function postReset(): Promise<ControlState> {
  const res = await fetch("/api/reset", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-UI-Token": uiToken() },
    body: "{}",
  });
  return (await parseResponse(res)).state;
}

export interface MaterialAnalysis {
  finding: string;
  check: string;
  query?: string;
}

export async function postMaterialAnalysis(itemId: string, question: string): Promise<MaterialAnalysis> {
  const res = await fetch(`/api/items/${encodeURIComponent(itemId)}/analyze`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-UI-Token": uiToken() },
    body: JSON.stringify({ question }),
  });
  const data = await parseAny(res);
  return { finding: String(data.finding), check: String(data.check), query: typeof data.query === "string" ? data.query : undefined };
}

export interface QuoteResult {
  interrupted?: string;
  state: ControlState;
  summary: string;
  priced: number;
  skipped: number;
  quotePath?: string;
  failed: { id: string; refs: string; query: string; reason: string }[];
  board: {
    originalPerBoard: number;
    activePerBoard: number;
    pricedItems: number;
    totalItems: number;
    unpricedItems: number;
    boardQty: number;
  };
}

export async function postQuote(force = false, silent?: boolean): Promise<QuoteResult> {
  const res = await fetch("/api/project/quote", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-UI-Token": uiToken() },
    body: JSON.stringify({ force, ...(typeof silent === "boolean" ? { silent } : {}) }),
  });
  const data = await parseResponse(res);
  return {
    state: data.state,
    summary: typeof data.summary === "string" ? data.summary : "",
    priced: typeof data.priced === "number" ? data.priced : 0,
    skipped: typeof data.skipped === "number" ? data.skipped : 0,
    interrupted: typeof data.interrupted === "string" ? data.interrupted : undefined,
    quotePath: typeof data.quotePath === "string" ? data.quotePath : undefined,
    failed: Array.isArray(data.failed) ? (data.failed as QuoteResult["failed"]) : [],
    board: data.board as QuoteResult["board"],
  };
}

export async function postOpenSearch(
  itemId: string,
  query?: string,
  options?: { inApp?: boolean },
): Promise<{ query: string; url: string; opened: boolean; inApp: boolean }> {
  const res = await fetch(`/api/items/${encodeURIComponent(itemId)}/open-search`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-UI-Token": uiToken() },
    body: JSON.stringify({ query: query?.trim() || undefined, inApp: options?.inApp === true }),
  });
  const data = await parseResponse(res);
  return {
    query: typeof data.query === "string" ? data.query : "",
    url: typeof data.url === "string" ? data.url : "",
    opened: data.opened === true,
    inApp: data.inApp === true,
  };
}

export async function postCompareAdjust(
  itemId: string,
  payload: {
    lcsc?: string;
    mpn?: string;
    query?: string;
    manual?: Record<string, unknown>;
    direct?: boolean;
  },
): Promise<{ candidate: Candidate; comparison: MaterialComparison; source: string }> {
  const res = await fetch(`/api/items/${encodeURIComponent(itemId)}/compare`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-UI-Token": uiToken() },
    body: JSON.stringify(payload),
  });
  const data = await parseResponse(res);
  return {
    candidate: data.candidate as Candidate,
    comparison: data.comparison as MaterialComparison,
    source: typeof data.source === "string" ? data.source : "",
  };
}

export async function postAgentAdjust(
  itemId: string,
  query?: string,
): Promise<{
  candidate: Candidate;
  comparison: MaterialComparison;
  summary: string;
  source: string;
  queryUsed: string;
}> {
  const res = await fetch(`/api/items/${encodeURIComponent(itemId)}/agent-adjust`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-UI-Token": uiToken() },
    body: JSON.stringify({ query: query?.trim() || undefined }),
  });
  const data = await parseResponse(res);
  return {
    candidate: data.candidate as Candidate,
    comparison: data.comparison as MaterialComparison,
    summary: typeof data.summary === "string" ? data.summary : "",
    source: typeof data.source === "string" ? data.source : "",
    queryUsed: typeof data.queryUsed === "string" ? data.queryUsed : "",
  };
}

export async function postApplyAdjust(
  itemId: string,
  candidate: Candidate,
  note?: string,
): Promise<{ state: ControlState; summary: string; candidate: Candidate; comparison: MaterialComparison }> {
  const res = await fetch(`/api/items/${encodeURIComponent(itemId)}/apply-adjust`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-UI-Token": uiToken() },
    body: JSON.stringify({ candidate, note: note?.trim() || undefined }),
  });
  const data = await parseResponse(res);
  return {
    state: data.state,
    summary: typeof data.summary === "string" ? data.summary : "",
    candidate: data.candidate as Candidate,
    comparison: data.comparison as MaterialComparison,
  };
}

export async function getProjectDiff(params?: { from?: string; to?: string }): Promise<ProjectDiff> {
  const search = new URLSearchParams();
  if (params?.from) search.set("from", params.from);
  if (params?.to) search.set("to", params.to);
  const qs = search.toString();
  const res = await fetch(`/api/project/diff${qs ? `?${qs}` : ""}`, { cache: "no-store" });
  const data = await parseResponse(res);
  return data.diff as ProjectDiff;
}

export interface ProjectExportResult {
  kind: string;
  dir: string;
  path?: string;
  files?: { reportPath: string; bomPath: string; jsonPath: string };
  diff?: ProjectDiff;
}

export async function postProjectExport(payload: {
  kind: "diff" | "change-order-md" | "change-order-json" | "report";
  version?: string;
  content?: string;
  to?: string;
  from?: string;
}): Promise<ProjectExportResult> {
  const res = await fetch("/api/project/export", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-UI-Token": uiToken() },
    body: JSON.stringify(payload),
  });
  const data = await parseResponse(res);
  return {
    kind: typeof data.kind === "string" ? data.kind : payload.kind,
    dir: typeof data.dir === "string" ? data.dir : "",
    path: typeof data.path === "string" ? data.path : undefined,
    files: data.files as ProjectExportResult["files"],
    diff: data.diff as ProjectDiff | undefined,
  };
}

export async function postSubmitVersion(payload?: {
  version?: string;
  note?: string;
}): Promise<{
  state: ControlState;
  summary: string;
  from: string;
  to: string;
  diff: ProjectDiff;
  artifacts: { diffPath?: string; snapshotPath?: string; tmpDir?: string };
}> {
  const res = await fetch("/api/project/submit-version", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-UI-Token": uiToken() },
    body: JSON.stringify(payload ?? {}),
  });
  const data = await parseResponse(res);
  return {
    state: data.state,
    summary: typeof data.summary === "string" ? data.summary : "",
    from: typeof data.from === "string" ? data.from : "",
    to: typeof data.to === "string" ? data.to : "",
    diff: data.diff as ProjectDiff,
    artifacts: (data.artifacts as { diffPath?: string; snapshotPath?: string }) ?? {},
  };
}
