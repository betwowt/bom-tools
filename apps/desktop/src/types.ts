export type Origin = "domestic" | "overseas" | "unknown";

export type Level = "L0" | "L1" | "L2" | "L3" | "L4" | "L5";

export type Decision =
  | "undecided"
  | "suggested"
  | "adopted_pending"
  | "adopted_verified"
  | "keep"
  | "hold"
  | "ignored";

export interface PriceTier {
  min: number;
  price: number;
}

export interface PriceSource {
  tiers?: PriceTier[];
  unit?: number;
  source: string;
  capturedAt: string;
  note?: string;
}

export interface PartRef {
  brand: string;
  mpn: string;
  lcsc: string;
  qtyPerBoard: number;
  price?: PriceSource;
  package?: string;
}

export interface CheckItem {
  label: string;
  status: "pass" | "warn" | "unknown";
  page?: string;
  note?: string;
}

export interface SpecRow {
  label: string;
  orig: string;
  cand: string;
  same?: boolean;
}

export interface TaobaoRef {
  price: number;
  note: string;
  when: string;
}

export interface Candidate {
  id: string;
  brand: string;
  mpn: string;
  lcsc: string;
  origin: Origin;
  package: string;
  levels: Level[];
  priority: "priority" | "suggest" | "sample" | "keep";
  changeNote: string;
  parts: PartRef[];
  stock: number;
  stockNote?: string;
  moq?: number;
  checks: CheckItem[];
  verify: string[];
  strategyHits: string[];
  rationale: string;
  risks: string[];
  specs: SpecRow[];
  taobaoRef?: TaobaoRef;
  datasheetNote?: string;
}

export interface ReviewItem {
  id: string;
  refs: string;
  /** 紧凑位号（阻容分组在BOM表里展示用，完整位号见 refs / BOM） */
  refsShort?: string;
  qty: number;
  qtyLabel?: string;
  fnLabel: string;
  category: string;
  origBrand: string;
  origMpn: string;
  origLcsc: string;
  origOrigin: Origin;
  origPackage: string;
  origParts: PartRef[];
  origValue?: string;
  origSpecs?: Record<string, string>;
  origStock?: number;
  origMoq?: number;
  sourceType?: "kicad" | "schematic" | "bom" | "project" | "result";
  origNote?: string;
  /** 立创商城检索词（PDF 阻容/电感等没有具体 MPN 时用于查价） */
  origQuery?: string;
  decision: Decision;
  note?: string;
  candidates: Candidate[];
  selectedCandidateId?: string;
  keepReason?: string;
  /** 常用料命中说明（保留件或人工标记） */
  commonPart?: string;
  tags?: string[];
  /** 已有人工决策后外部 Agent 又更新了本行数据，等待人工复审 */
  needsReview?: boolean;
  lastAgentUpdate?: string;
}

export type Actor = "agent" | "human" | "seed";

export interface ActivityEntry {
  id: string;
  at: string;
  actor: Actor;
  actorName: string;
  action: string;
  summary: string;
}

export interface ProjectState {
  name: string;
  version: string;
  baseline?: string;
  root?: string;
  source: "seed" | "imported";
  importedAt?: string;
  versions: VersionInfo[];
}

export interface ReviewRules {
  onlyKey: boolean;
  ignorePassives: boolean;
}

export const DEFAULT_REVIEW_RULES: ReviewRules = {
  onlyKey: true,
  ignorePassives: true,
};

/** 控制 API 的完整状态快照（UI 与服务端共享） */
export interface AgentMessage {
  id: string;
  at: string;
  role: "user" | "assistant" | "system" | "error";
  text: string;
  meta?: string;
}

export interface AgentConfigView {
  piModel: string;
}

export interface AgentStatusView {
  piAvailable: boolean;
  piVersion: string;
  piError?: string;
  config: AgentConfigView;
  running: boolean;
}

export interface AgentTestResultView {
  ok: boolean;
  provider: string;
  message: string;
  latencyMs: number;
  text?: string;
}

export type SystemCheckStatus = "ok" | "warn" | "fail";

export interface SystemCheckEntry {
  id: "node" | "cli" | "modules" | "browser" | "login";
  label: string;
  status: SystemCheckStatus;
  requiredForLive: boolean;
  detail: string;
  action?: "install_node" | "install_modules" | "install_browser" | "open_login" | "retry";
  actionLabel?: string;
  path?: string;
}

export interface SystemCheckResult {
  liveReady: boolean;
  summary: string;
  checkedAt: string;
  checks: SystemCheckEntry[];
  cacheCount: number;
  repoRoot: string | null;
  profileDir: string | null;
  loginWindowOpen: boolean;
}

export interface ControlState {
  project: ProjectState;
  items: ReviewItem[];
  library: CommonPart[];
  brandDict: BrandDictionary;
  boardQty: number;
  view: View;
  selectedId: string | null;
  verifyChecks: Record<string, boolean>;
  rules: ReviewRules;
  /** 查价静默模式：使用无头浏览器，不弹出窗口；默认开启。 */
  silentLookup: boolean;
  activity: ActivityEntry[];
  agentMessages: AgentMessage[];
  agentRunning: boolean;
}

/** Result confirmed from the in-app LCSC browser popup. */
export interface PickerPick {
  itemId: string;
  lcsc?: string;
  mpn?: string;
  brand?: string;
  package?: string;
  url?: string;
  title?: string;
  query?: string;
  at: number;
}

export interface BrandDictionary {
  domestic: string[];
  overseas: string[];
  updatedAt: string;
}

export interface CommonPart {
  id: string;
  lcsc: string;
  brand: string;
  mpn: string;
  origin: Origin;
  category: string;
  scenarioTags: string[];
  specs: string;
  package: string;
  rank: "首选" | "可用" | "备选";
  priceText: string;
  stockText: string;
  usedIn: string;
  note?: string;
}

export interface PassiveGroup {
  refs: string;
  value: string;
  footprint: string;
  qty: number;
  dnp?: boolean;
}

export interface VersionInfo {
  id: string;
  name: string;
  dir: string;
  date: string;
  status: string;
  keyParts: number;
  lcscCount: number;
  costNote: string;
  note: string;
}

export interface DiffRow {
  refs: string;
  fnLabel: string;
  from: string;
  to: string;
  level: string;
  delta: number | null;
  status: "applied" | "pending" | "not_applied" | "diverged";
  note?: string;
}

export type View = "review" | "versions" | "change" | "common" | "chat" | "settings";

export const DEFAULT_STRATEGY_LABEL = "国产替代 + 成本 + 库存 + 直换优先";

export interface StrategyChange {
  itemId: string;
  refs: string;
  fromCandidateId: string;
  fromBrand: string;
  fromMpn: string;
  toCandidateId: string;
  toBrand: string;
  toMpn: string;
  origin: Origin;
  levels: Level[];
  costBefore: number;
  costAfter: number;
}

export interface StrategyRunStats {
  strategy: string;
  boardQty: number;
  items: number;
  ignored: number;
  changed: number;
  lockedPreserved: number;
  costBeforePerBoard: number;
  costAfterPerBoard: number;
  savePerBoard: number;
  saveBatch: number;
  shortages: string[];
  changes: StrategyChange[];
}

export interface MaterialSnapshot {
  brand: string;
  mpn: string;
  lcsc: string;
  package: string;
  unitPrice: number | null;
  costPerBoard: number | null;
  stock: number | null;
  specs: Record<string, string>;
  candidateId?: string;
  levels?: Level[];
}

export interface SpecComparison {
  label: string;
  orig: string;
  cand: string;
  changed: boolean;
}

export interface MaterialComparison {
  original: MaterialSnapshot;
  candidate: MaterialSnapshot;
  specs: SpecComparison[];
  priceDeltaPerBoard: number | null;
  priceDeltaBatch: number | null;
  pricePct: number | null;
  packageChanged: boolean;
  sameModel: boolean;
  levels: Level[];
  warnings: string[];
}

export interface DiffChange {
  itemId: string;
  refs: string;
  fnLabel: string;
  qty: number;
  kind: "changed" | "added" | "removed";
  before: MaterialSnapshot | null;
  after: MaterialSnapshot | null;
  priceDeltaPerBoard: number | null;
  priceDeltaBatch: number | null;
  pricePct: number | null;
  levels: Level[];
  packageChanged: boolean;
  pcbImpact: {
    footprintReviewRequired: boolean;
    pinoutCheckRequired: boolean;
    schematicChangeRequired: boolean;
    firmwareReviewRequired: boolean;
  };
  note?: string;
}

export interface ProjectDiff {
  project: string;
  from: string;
  to: string;
  generatedAt: string;
  boardQty: number;
  summary: {
    totalItems: number;
    changedItems: number;
    addedItems: number;
    removedItems: number;
    costBeforePerBoard: number | null;
    costAfterPerBoard: number | null;
    deltaPerBoard: number | null;
    deltaBatch: number | null;
    unpricedItems: number;
  };
  changes: DiffChange[];
}
