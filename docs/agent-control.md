# 外部 Agent 接入：评审台控制 API（v0.2）

桌面原型（`apps/desktop`）在 Vite dev server 或打包版内嵌 HTTP 服务里挂载同一个本机控制面（`control/control-server.ts`），让外部 Agent（如 `omp+ds`）直接操作正在运行的评审台，而不必碰 React 内部实现。界面与 Agent 共用同一份内存状态；所有写操作通过 SSE（`/api/events`）实时推回浏览器。

```
外部 Agent（CLI / HTTP）
   │  GET / POST /api/*   （actor = agent）
   ▼
Vite dev server :5180
   ├─ control-server.ts  内存状态 + 权限边界 + activity 日志
   └─ React 评审台       SSE 实时同步；人工决策带 X-UI-Token
```

## 启动

两种运行方式共用同一控制引擎（`control/control-server.ts`）：

```bash
# 方式 A：打包 exe（双击，无需 Node/npm）
apps/desktop/release/BOM tools.exe

# 方式 B：开发模式
cd apps/desktop
npm run dev      # 评审台 + 控制 API 同端口：http://127.0.0.1:5180
```

打包版会启动内嵌 HTTP 服务并打开 Edge/Chrome app 窗口；端口默认 5180，若被其它程序占用自动换用 5181–5200，并把实际端口写到 `%LOCALAPPDATA%\LCSC-ReviewDesk\port.txt`。`tools/agent-ctl.mjs` 未设置 `LCSC_DESKTOP_URL` 时会自动读取该文件，因此直接运行 CLI 即可连接打包版（开发模式仍回退 5180）。

CLI 包装（项目内）：

```bash
cd apps/desktop
node tools/agent-ctl.mjs summary
node tools/agent-ctl.mjs state
node tools/agent-ctl.mjs ui --view review --select u3 --board-qty 100
node tools/agent-ctl.mjs add-candidate u3 candidate.json --select
node tools/agent-ctl.mjs import result.json
node tools/agent-ctl.mjs activity
```

环境变量：`LCSC_DESKTOP_URL`（默认 `http://127.0.0.1:5180`）、`LCSC_AGENT_NAME`（默认 `omp+ds`，写入操作日志）。

## 角色与权限边界

| 调用方 | 判定方式 | 能做什么 |
|---|---|---|
| 评审人（界面） | 请求头 `X-UI-Token` 匹配本页 HTML 注入的 `<meta name="ui-token">`（前端 `src/api.ts` 自动带上） | 全部操作，含**人工决策**与**验证清单** |
| 外部 Agent | 无 token 或 token 不匹配；显示名取 `X-Agent-Name`（缺省「外部 Agent」） | 导入候选/物料组、改价格库存、加常用料、切换界面；**不能**提交人工决策或代勾验证清单 |

- Agent 调用 `POST /api/items/:id/decision` 或 `POST /api/verify` → **HTTP 403**（`人工决策由评审人所有…` / `验证清单由评审人核对…`）。CLI 的 `decision` 命令保留用于验证该边界。
- `X-Actor` 等自定义头不会被信任；UI token 只在 dev server 启动时随机生成一次，**只注入界面 HTML**，CLI 从不读取也不发送它。
- 数据写入时 Agent 只能把 pending 项标成 `undecided` / `suggested`；其它决策值会被忽略。对已有人工决策的物料组，Agent 的 `decision` 字段一律忽略并计入 `ignoredDecisions`。
- **待复审**：Agent 修改已人工决策物料组的写入、增改候选、或把该组主候选切到别的候选时，`needsReview=true`、`lastAgentUpdate` 更新，**原人工决策保留**；界面显示顶部横幅、行内「待复审」徽章、详情提示，并提供候选切换条。评审人复核后重新点选任一决策按钮，`needsReview` 清零并记入操作日志。
- 验证清单同理：`verifyChecks` 是 `发现key → true` 的映射（key 形如 `u9::<verify 文案>`），只接受界面请求。
- 这是**协作语义边界**，不是进程隔离：同机进程仍可读取 HTML 里的 token。需要强隔离时应把 token 改为仅主进程持有的 IPC / 原生桥接。

## 状态模型

`GET /api/state` 返回 `{ state: ControlState }`（字段定义见 `src/types.ts`）：

```ts
interface ControlState {
  project: ProjectState;             // 当前项目、版本、来源与版本历史
  items: ReviewItem[];              // 关键物料组（id / refs / fnLabel / decision / candidates / selectedCandidateId / note / needsReview / lastAgentUpdate）
  library: CommonPart[];             // 常用料库
  boardQty: number;                  // 1–9999
  view: View;                        // review | versions | change | common | chat | settings
  selectedId: string | null;
  verifyChecks: Record<string, boolean>;
  rules: ReviewRules;                // { onlyKey, ignorePassives }
  silentLookup: boolean;             // 静默查价（无头浏览器，不弹窗口）；默认 true
  activity: ActivityEntry[];         // { id, at, actor: seed|agent|human, actorName, action, summary }
}

interface ProjectState {
  name: string;
  version: string;                   // 当前版本标签，如 RevA
  root?: string;                     // 本地项目目录（已打开时）
  source: "seed" | "imported";       // 内置示例或本地导入/新建
  importedAt?: string;
  versions: VersionInfo[];           // 版本历史 { id, name, dir, date, status, keyParts, lcscCount, costNote, note }
}
```

`POST /api/reset` 恢复内置 `ESP32S3-4.3寸开发板` 种子快照（项目、25 组关键料、10 项常用料、视图与板数）。新建空白项目或导入本地项目会替换 `project` 与 `items`（`library` 保留）。

`needsReview` 与 `lastAgentUpdate` 由服务端维护，不信任外部输入。人工决策值：`undecided`、`suggested`、`adopted_verified`、`adopted_pending`、`keep`、`hold`、`ignored`；其中后 5 个是人工语义（`adopted_*` / `keep` / `hold` / `ignored`）。

## HTTP 接口

基准：`http://127.0.0.1:5180`。请求/响应均为 JSON；错误返回 `{ error }` 与非 200 状态码。请求体上限 8MB。

### 读

| 方法 | 路径 | 返回 | 说明 |
|---|---|---|---|
| GET | `/api/state` | `{ state }` | 完整状态 |
| GET | `/api/summary` | `{ project, counts, ui, items[] }` | 轻量摘要，适合 Agent 快速取当前项目/版本、当前决策/待复审项；`counts`: `items / adopted / needsReview / library`；`items[]` 含当前主候选与 `lastAgentUpdate` |
| GET | `/api/activity` | `{ activity }` | 操作日志（最新在前） |
| GET | `/api/project/diff?from=&to=` | `{ ok, diff }` | **给画板 AI 的版本差异接口**：`diff` 为 `ProjectDiff`（`from/to/boardQty/summary/changes[]`，每条含 `before/after` 物料快照、`priceDeltaPerBoard/Batch`、`levels`、`pcbImpact{footprintReviewRequired,pinoutCheckRequired,schematicChangeRequired,firmwareReviewRequired}`）。`to` 默认当前版本；`from` 默认当前版本基线或上一版本；没有变更时 `changes=[]`。每个版本快照在进程内存中保留，提交版本时同步写入项目目录 `.lcsc-tmp/diff-<from>-to-<to>.json` 与 `.lcsc-tmp/versions/<to>.json` |
| GET | `/api/events` | `text/event-stream` | SSE，每次状态变化推送 `data: <JSON.stringify(ControlState)>`。界面连接 `/api/events?ui=1`；打包版据此在最后一个界面窗口关闭约 4 秒后退出进程（外部 `watch` 使用不带 `ui=1` 的地址，不影响计数） |

### 写（Agent 可用，actor 记为 agent）

| 方法 | 路径 | Body | 效果 |
|---|---|---|---|
| POST | `/api/ui` | `{ view?, selectedId?, boardQty?, rules?, silentLookup? }` | 切换当前视图 / 选中项 / 板数 / 评审规则 / 静默查价开关（并推给所有界面）。校验：view 枚举、selectedId 必须存在或 `null`、boardQty 为 1–9999 整数、silentLookup 为布尔值。界面变化记 `ui` 日志 |
| POST | `/api/import/result` | CLI `find` 的 `result.json`，或 `{ items?: ReviewItem[], library?: CommonPart[] }`（至少一个非空） | 自动识别两种格式。CLI 结果走项目导入适配（`mode: "cli-result"`），按项目名/版本合并并返回 `{ ok, summary, mode, project, warnings, stats, state }`；评审结果走批量合并（返回 `stats:{ added, updated, needsReview, ignoredDecisions, libAdded, libUpdated }`） |
| POST | `/api/items` | `{ item: ReviewItem }`（或直接 ReviewItem） | 新增或更新单个物料组；缺省字段沿用旧值；已人工决策项保留决策并可能标待复审。返回 `{ ok, summary, result, state }` |
| POST | `/api/items/:id/candidates` | `{ candidate: Candidate, select?: boolean, itemPatch?: { refs?, qty?, fnLabel?, category?, note? } }` | 新增或按 `candidate.id` 更新候选。候选缺 `id` 时自动生成 `${item.id}-c${n}`。`item.candidates` 为空或 `select:true` 时设为主候选。对已人工决策项：记待复审。返回 `{ ok, summary, candidate, item, state }` |
| POST | `/api/items/:id/select-candidate` | `{ candidateId }` | 切换主候选。Agent 对已人工决策项操作会标待复审。返回 `{ ok, summary, state }` |
| POST | `/api/library` | `{ part: CommonPart }`（或直接 CommonPart） | 按 `id` 或 `lcsc` 匹配的常用料新增/更新；至少需要 `lcsc` 或 `mpn`。返回 `{ ok, part, state }` |
| DELETE | `/api/library/:id` | — | 按 `id` 移除常用料；返回 `{ ok, state }` |
| POST | `/api/project/quote` | `{ force?: boolean, silent?: boolean }` | 按各行的 `origMpn` / `origLcsc` 从 `.lcsc-cache` 或仓库 CLI 查价：补齐 `origBrand/origMpn/origLcsc/origPackage/origSpecs/origStock`，生成原方案基线候选（`candidate.id = <itemId>-orig`），并同步当前版本基线的报价信息。`silent` 为本次查价覆盖模式（true=静默无头，false=可见浏览器；省略则用状态里的 `silentLookup`）。`force:true`（界面「重新查价」）强制重新加载全部物料；`force:false` 也会重查原型号/LCSC 已不在 `.lcsc-cache` 的物料，不再跳过。刷新时同步更新 `origParts` 和原方案基线候选的价格/库存/规格，保留其他替代候选与人工决策。返回 `{ ok, summary, priced, skipped, failed[], board{originalPerBoard,activePerBoard,pricedItems,totalItems,unpricedItems,boardQty}, silent, state }`。无 MPN/LCSC 的阻容行计入 `failed`/`unpricedItems`，不阻断其他行 |
| POST | `/api/items/:id/open-search` | `{ query?, inApp? }` | 按原型号/封装/关键词构造立创商城搜索链接。默认在操作系统打开；`inApp:true` 只返回链接由桌面程序内嵌窗口打开；环境变量 `LCSC_NO_OPEN=1` 时只返回链接不拉起浏览器。返回 `{ ok, itemId, query, url, opened, inApp }` |
| POST | `/api/items/:id/compare` | `{ lcsc?, mpn?, query?, direct?, manual?: { brand?, mpn?, lcsc?, package?, price?, specs? } }` | **单料对比（不落库）**：查型号/LCSC/关键词，或显式传 `manual` 手动参数（`direct:true` 直接使用手填值，不先做慢速在线查询）；返回 `{ ok, itemId, source, candidate, comparison }`（`comparison` 为 `MaterialComparison`，含参数差异、每板/批量价差、封装/型号警告）。只针对当前物料；未找到且未传 `manual` 返回 400 |
| POST | `/api/items/:id/agent-adjust` | `{ query?, lcsc?, mpn? }` | **Agent 单料自动跑一个结果（限单物料）**：不接受 `items[]`；优先用给定型号/编号，否则从当前行型号/功能与封装检索立创缓存/CLI，返回 `{ ok, scope:"single-item", itemId, queryUsed, source, candidate, comparison, summary }`。只返回预览，不改状态；应用前由人确认 |
| POST | `/api/items/:id/apply-adjust` | `{ candidate?, note?, lcsc?, mpn?, query?, manual? }` | 把单料对比/Agent 预览得到的 `candidate` 设为当前行主候选（按 LCSC/型号去重，保留已有候选），或按 `lcsc/mpn/query/manual` 现场生成后应用；返回 `{ ok, summary, candidate, comparison, item, state }`。修改提交到版本仍由评审人点「提交新版本」 |
| POST | `/api/project/export` | `{ kind: "diff" \| "change-order-md" \| "change-order-json" \| "report", version?, content?, from?, to? }` | 把结果统一写入项目目录 `.lcsc-tmp/`：`diff` 写 `diff-<from>-to-<to>.json`；`change-order-*` 写 `change-order-<版本>.<ext>`（需 `content`）；`report` 写 `report-<版本>.md` / `bom-<版本>.csv` / `result-<版本>.json`。返回 `{ ok, kind, dir, path?, files? }`；项目未绑定本地目录返回 400 |
| POST | `/api/reset` | `{}` | 重置为种子快照（`src/data.ts`，含项目与版本历史），清空验证勾选与日志后写入一条 reset 记录；仅用于原型开发/回归测试 |

### 写（仅评审人界面；Agent 调用 → 403）

| 方法 | 路径 | Body | 效果 |
|---|---|---|---|
| GET | `/api/system/check` | — | 检测实时查价/自动找料所需环境：Node.js ≥ 22、查价 CLI 目录（`src/cli.js`）、CLI 依赖模块（`playwright-core`/`pdf-parse`）、本机 Edge/Chrome、立创登录态（无头读取 `.lcsc-profile` cookie，不弹窗、不绕过登录）、`.lcsc-cache` 文件数。打包版设置 `LCSC_EMBEDDED_CLI=1` 时，Node/CLI/模块项按内置运行时直接为 ok，不再要求外部仓库。返回 `{ ok, liveReady, summary, checkedAt, checks[{id,label,status,detail,requiredForLive,action?,actionLabel?,path?}], cacheCount, repoRoot, profileDir, loginWindowOpen }`。导入/解析本身不依赖这些实时查价依赖 |
| POST | `/api/system/install` | `{ component: "node" \| "modules" \| "browser" }` | **仅评审人**（需 `X-UI-Token`）：`node` 下载官方 Node 22/24 Windows x64 zip（SHA256 校验）解压到 `%LOCALAPPDATA%\LCSC-ReviewDesk\runtime\node`；`modules` 在仓库目录执行 `npm install --omit=dev` 补 `node_modules`；`browser` 尝试 winget 安装 Edge（否则提示手动下载页）。返回 `{ ok, component, summary }` |
| POST | `/api/system/login/open` | `{}` | **仅评审人**（需 `X-UI-Token`）：用查价 profile（`.lcsc-profile`）打开可见 Edge/Chrome 立创登录窗口；登录后关闭窗口，界面轮询 `/api/system/check` 更新登录态。返回 `{ ok, summary, profileDir }` |
| POST | `/api/items/:id/decision` | `{ decision, note? }` | 设置人工决策并清除 `needsReview`；写入 `人工决策：<refs> → <标签>` 日志 |
| POST | `/api/items/decision-bulk` | `{ itemIds: string[], decision: "adopted_verified" }` | **仅评审人**（需 `X-UI-Token`）：一键通过当前列表选中的待决策/待复审物料，标为「采用·已验证」并清除 `needsReview`；跳过无当前候选、已采用或已保留/暂留/忽略的项；返回 `{ ok, summary, applied, skipped, state }` |
| POST | `/api/items/:id/cache/delete` | `{}` | **仅评审人**（需 `X-UI-Token`）：删除该物料原型号/LCSC 及当前候选在 `.lcsc-cache` 中关联的 `search-*.json` / `detail-*.json`；不改动当前候选、价格或人工决策；下次查价/自动找料对该物料强制实时查询；返回 `{ ok, summary, deleted, deletedFiles, state }` |
| POST | `/api/agent/source` | `{ scope?: "key" \| "all", force?: boolean }` | **仅评审人**：启动内置 AI Agent 全板自动找料。默认只处理待决策关键料（`scope:"key"`，跳过阻容/LED/测试点/保险丝、已有替代候选或已人工决策项）；逐项从缓存/立创搜索更低价、同类别同封装且规格匹配的候选，写入 `candidates` 并置 `suggested`（不替人采纳）。若某项原型号/编号已不在 `.lcsc-cache`（例如单料缓存被删），则强制走 CLI 实时搜索，不被其他类别兼容的模糊缓存命中挡住。进度与结果同时进入 AI 对话日志和 activity，异步执行期间 `agentRunning=true` |
| POST | `/api/verify` | `{ key, checked }` | 勾选/取消验证清单项（`key = "<itemId>::<verify 文案>"`）；不写 activity |
| POST | `/api/project/new` | `{ name, version?, dir?, boardQty? }` | 新建空白项目（`items=[]`，进入引导态）；`dir` 可留空，相对路径按仓库根目录解析（找不到仓库时按进程 cwd） |
| POST | `/api/project/open` | `{ dir?, resultPath?, name?, version?, boardQty?, sourceType?: "auto" \| "kicad" \| "schematic" \| "bom" }`（至少 `dir` / `resultPath` 之一） | 打开本地项目/导入本地结果/源文件：支持目录或直接文件（原理图 `.pdf`、KiCad `.kicad_sch` / `.kicad_pro`、BOM `.csv`、`project.json`、CLI `result.json`）。自动识别优先级：`.lcsc-tmp/result.json` > 根目录 `result.json` / 旧版 `sourcing/result.json` > `project.json` > BOM > KiCad > 原理图 PDF；PDF 提取型号/立创编号并按键位/出现次数估算数量，KiCad 按 Reference/Value/Footprint/MPN/LCSC 合并为物料组，BOM 识别中英文表头（含工具生成的 `项ID/需求项/需求数量/编号/型号/封装`）。返回 `{ ok, summary, project, warnings, sources, state }` |
| POST | `/api/project/submit-version` | `{ version?, note? }` | **仅评审人**：把当前工作区已应用的物料修改提交为版本 `${version}`（省略时按上一版本自动递增，如 RevA→RevB）。要求与当前版本快照相比至少 1 项物料变更，重复标签/无变更返回 400；成功后追加版本记录、保存新版本快照、写 `.lcsc-tmp/diff-<old>-to-<new>.json` 与 `.lcsc-tmp/versions/<new>.json`，并返回 `{ ok, summary, from, to, version, diff, artifacts, state }` |

`/api/items/:id/decision`、`/api/items/decision-bulk`、`/api/items/:id/cache/delete`、`/api/verify`、`/api/project/new`、`/api/project/open`、`/api/project/submit-version` 必须带 `X-UI-Token`，外部 Agent 调用会得到 **HTTP 403**（如 `打开本地项目/结果文件由评审人在界面操作…`、`提交新版本由评审人在界面确认…`）。界面自动化（例如 Playwright 走查）可读取页面 `meta[name="ui-token"]` 后扮演评审人；**外部找料 Agent 不应读取该 token**。外部 Agent 需要把分析结果交给评审台时，调用 `POST /api/import/result`（或 `agent-ctl import`），或在评审人已打开项目后调用 `compare` / `apply-adjust` / `quote` 协作。

### 项目导入与版本

- **新建空白项目**：界面弹窗「新建空白项目」或 `POST /api/project/new`，写 `project.source="imported"`、`root`（可选）、版本条目；`items=[]`，界面显示引导卡片与空状态。之后由 Agent 提交结果，或在界面打开项目目录/结果。
- **打开项目 / 导入结果**（界面弹窗或 `POST /api/project/open`）：
  - `project.json` → 需求清单（每项转换成 `ReviewItem` 占位：`decision="undecided"`，无候选；界面显示「待补充候选」）；
  - 原理图 PDF → 解析文本层中的候选型号/立创编号，按位号（多单元符号 U57.1/U57.2 合并为 1 颗）或出现次数估算数量，生成无候选行待「立创查价」；
  - KiCad 工程 / `.kicad_sch` → 读取放置符号的 Reference / Value / Footprint / MPN / LCSC（及 Manufacturer / Description），按 LCSC / MPN / Value+Footprint 归并数量；无 MPN/LCSC 的纯阻容行保留但查价时跳过；
  - BOM CSV（无 `project.json` 时）→ 按 BOM 行生成需求清单，自动跳过 `DNP` 行，字段映射到位号/数量/型号/LCSC/封装/备注（缺数量列时按位号个数计数）；
  - CLI `result.json` → 完整评审候选（`adaptCliResult`）：raw 需求约束写入 `origNote`，原方案价格/参数写入 `origParts` / `origSpecs`，选中候选标记为主建议，核验、数据手册证据、价格阶梯/库存/起订量、库别等转成评审字段。
  - 目录优先级：`.lcsc-tmp/result*.json` > 根目录 `result.json` / 旧版 `sourcing/result*.json` > `project.json` > BOM > KiCad > 原理图 PDF。只给目录且目录里没有结果时，再尝试仓库 `results/<项目名或 slug>/result.json`（旧版 CLI 默认，slug 与 CLI 一致：非字母数字下划线连字符替换为 `-`）；`sources` 会列出实际读取的文件，`warnings` 说明缺失项。
  - 全部运行产物统一在项目目录 `.lcsc-tmp/`：CLI 写入 `report.md` / `bom.csv` / `result.json` / `datasheets/`；桌面端写入 `diff-*.json`、`versions/*.json`、`change-order-<版本>.md/.json`、`report-<版本>.md` / `bom-<版本>.csv` / `result-<版本>.json`。不再向项目根目录或仓库 `results/` 写新结果（旧产物仍可导入）。
- **版本提交与差异**：
  - 单料 `compare` / `agent-adjust` 只返回预览；`apply-adjust` 仅改当前工作区候选。评审人点「提交新版本」（`POST /api/project/submit-version`）后，把当前工作区快照与上一版本快照做 `buildProjectDiff`（按物料型号/LCSC/封装判断是否变化，忽略仅报价信息的补齐），追加 `ProjectState.versions` 条目并写差异 JSON。
  - 画板 AI 复核用 `GET /api/project/diff?to=<版本>`（默认当前版本），得到 `changes[]` 每条的变更前后物料、`priceDeltaPerBoard/Batch` 与 `pcbImpact`（是否需核封装/引脚、改原理图、改固件）；版本页也可一键导出差异 JSON。
  - 版本快照随打包版工作会话写入 `session-state.json`，重启后历史版本与差异仍可查；也可用项目目录 `.lcsc-tmp/diff-*.json` 做跨机器/长期留存。
- **版本合并**：同一项目名（`source="imported"`）且版本标签相同 → 合并人工决策/候选选择；内容变化（如候选数据/备注/库存）→ 已在人工决策的项标 `needsReview=true`；不同版本标签或新项目 → 追加 `ProjectState.versions` 条目并重置为无人决策的建议态（旧版本历史保留）。`POST /api/import/result` 的 CLI 结果模式遵循同一规则，`version` / `root` / `boardQty` 可通过顶层字段指定。
- **重置**：`/api/reset` 回到种子项目并清空版本快照；不会修改本地项目文件。导入仅读取文件，项目决策/评审写入打包版工作会话文件 `session-state.json`。

### 合并语义要点

- `import/result` / `items` 对**已人工决策**的物料组：`decision` 保留原值；若提交的 `decision` 与保留值不同 → `ignoredDecision=true`，`import` 统计在 `ignoredDecisions`。若合并后除 `decision / needsReview / lastAgentUpdate` 外的内容发生变化 → `needsReview=true`（即使只改了 `note` 或库存说明）。
- CLI `result.json` 模式（`looksLikeCliResult` 自动识别）：同项目名同版本重新导入时，按物料 `id` 合并并保留人工决策、候选选择与待复审标记（内容有变才标待复审）；不同版本标签/新项目不继承旧决策，`versions` 追加新条目。
- 对尚未人工决策的项（`undecided` / `suggested`）：只接受 `undecided` / `suggested`，其它值忽略；不标记待复审。
- 新加入的物料组默认 `decision = "suggested"`，`needsReview=false`。
- 候选写入/切换对已人工决策项**总是**标 `needsReview=true`（即使原决策是 `hold` / `ignored`）。
- 日志 `actor` 取值：`seed`（种子载入）、`agent`（外部写入，含 CLI 默认视为 agent 的 `reset`）、`human`（带 UI token 的界面写入）。

## 物料字段

完整类型见 `apps/desktop/src/types.ts`，归一化逻辑见 `apps/desktop/control/control-server.ts`。

### ReviewItem（物料组）

字段（见 `src/types.ts`）：`id`、`refs`（位号）、`qty`、`qtyLabel?`、`fnLabel`（功能）、`category`、`origBrand / origMpn / origLcsc / origOrigin / origPackage / origNote?`（原物料信息）、`origParts: PartRef[]`、`decision`、`note?`、`keepReason?`、`commonPart?`、`tags?: string[]`、`candidates: Candidate[]`、`selectedCandidateId?`、`needsReview?`、`lastAgentUpdate?`。

- 新增物料组时 `id` 必填；`candidates` 数组如提供则整体替换，省略则沿用已有候选；`selectedCandidateId` 非有效候选时自动指向第一个候选。
- 可只传要改的字段做局部更新（例如 `{ id: "u10", note: "..." }`），未提供字段沿用旧值（新项用默认值：`qty=1`、`category="未分类"`、`origOrigin="unknown"`、`decision="suggested"`）。
- `qty <= 0`（取整后）会被 `asPositiveInt` 兜底为回退值（新项 1 / 旧项原值）；`needsReview` / `lastAgentUpdate` 只由服务端维护。

### Candidate（候选料）

```json
{
  "id": "u3-c2",
  "brand": "SGMICRO",
  "mpn": "SGM62118XG/TR",
  "lcsc": "",
  "origin": "domestic",
  "package": "WLCSP-15",
  "levels": ["L2", "L3"],
  "priority": "sample",
  "changeNote": "相近电气规格但为 WLCSP-15；贴片库无现货，不可直接装到 U3，仅作无法取得 SGM62117 时的评估项",
  "parts": [{ "brand": "SGMICRO", "mpn": "SGM62118XG/TR", "lcsc": "", "qtyPerBoard": 1 }],
  "stock": 0,
  "stockNote": "贴片库无现货",
  "checks": [
    { "label": "封装 WLCSP-15（非 TDFN 3×2）", "status": "warn", "page": "Selection.md 风险段" },
    { "label": "电气规格相近", "status": "warn", "note": "需逐项核对，不可直接替换" }
  ],
  "verify": ["取得原厂数据手册逐项核对电气规格", "WLCSP-15 无法直接装配 U3（TDFN 3×2 焊盘）"],
  "strategyHits": ["国产替代", "风险:零库存"],
  "rationale": "若无法取得 SGM62117 时的备选评估项；封装/贴片均不兼容，优先级低。",
  "risks": ["WLCSP-15 与当前焊盘不兼容", "贴片库无现货"],
  "specs": [{ "label": "封装", "orig": "VQFN-14 DSJ0014", "cand": "WLCSP-15", "same": false }],
  "datasheetNote": "SGM62118 数据手册（Selection.md 引用）"
}
```

- 至少需要 `mpn` 或 `lcsc`。
- `parts[].price` 为 `PriceSource`：`{ tiers?: {min, price}[], unit?: number, source: string, capturedAt: string, note?: string }`；每板成本按 `parts[].qtyPerBoard × boardQty` 套用 `tiers`（取满足数量的最低档）或 `unit`。无 `price` 的候选在界面显示「未报价」/ `—`，不计入已采纳节省统计。
- `checks[].status`：`pass | warn | unknown`（缺省/其它值按 `unknown`）；`verify[]` 是评审人逐条勾选的验证项（界面 key = `<itemId>::<verify 文案>`）。
- `levels` 取值 `L0…L5`（见 `src/types.ts` 的 `LEVELS`）；`priority` 为 `priority | suggest | sample | keep`（缺省 `suggest`）。`origin` 为 `domestic | overseas | unknown`（缺省 `unknown`）。

### CommonPart（常用料）

见 `apps/desktop/src/data.ts` 中 `initialCommonParts`；按 `lcsc` 或 `mpn` 匹配已有项。至少需要 `lcsc` 或 `mpn`。

## 推荐协作流程（外部找料 Agent）

1. `node tools/agent-ctl.mjs summary --json` 读取项目上下文、已有决策与待复审项（也可 `GET /api/state`）。
2. 找料完成后把结果写成 `{ "items": [...], "library": [...], "suggestions": ... }`（`suggestions`/`ui` 会被忽略，仅 `items`/`library` 生效）；用 `agent-ctl import result.json` 或直接 `POST /api/import/result`。
3. 只提交候选与证据，不写人工决策；已人工决策项被改动会自动标「待复审」，原决策保留。
4. 若只需更新单组或切换主候选：`upsert` / `add-candidate` / `select-candidate`；需要人在界面上看某组时用 `ui --view review --select u3`。
5. 等评审人在界面确认（可 `watch` 观察 SSE）；`activity` 可审计 Agent 与人工各做了什么。

`add-candidate` 的 `Candidate` 可先提交为草稿候选并 `--select` 预览成本影响；评审人可在详情抽屉的候选切换条里切换回原候选，再点「待验证」/「保留」等按钮确认。

## CLI 命令

```text
summary [--json]                    评审摘要（项目/计数/需关注项）
state                               完整状态 JSON
activity [--json]                   操作日志
watch                               SSE 实时摘要（人工确认后可看到 needsReview 清零）

ui [--view <view>] [--select <itemId|none>] [--board-qty N]
import <file|->                     批量导入 { items?, library? }
upsert <file|->                     单物料组新增/更新
add-candidate <itemId> <file|-> [--select]
select-candidate <itemId> <candidateId>
add-common <file|-> / remove-common <id>
reset                               重置种子快照（原型开发用）
decision <itemId> <decision>        预期 403：验证 Agent 不能做人工决策
```

CLI 对 `ui` 的 `--select` 既可接值（物料组 id 或 `none`）也可在 `add-candidate` 中作布尔开关；JSON 文件可用 `-` 从 stdin 读取。

## 已验证

`apps/desktop` 的一次性端到端回归脚本（跑完已清理）在 Edge headless 下跑通：

新项目流程（v0.3）：
- `POST /api/project/new` 新建空白项目进入引导态；`POST /api/project/open` 相对目录解析到仓库根目录，识别 `project.json` 自动关联仓库 `results/STM32-温湿度监测节点示例/result.json`；只填结果路径、只填 `project.json`、只填 BOM 均通过，DNP 行跳过，缺失路径返回友好 400；外部 Agent 调用 `project/new` / `project/open` 被拒（403）。
- 同项目同版本重复导入 CLI 结果：人工决策 `adopted_pending` 与候选选择保留，内容变化项标 `needsReview=true`；换版本标签 `RevB` 追加版本历史并从建议态重开。
- 界面流程：切换 / 导入项目弹窗 → 新建空白项目（引导卡片）→ 打开 `projects/example-stm32-monitor`（表格 4 行、详情含需求/候选核验/数据手册证据、版本页 1 版本）→ 恢复内置示例 → 外部 `agent-ctl import` CLI 结果经 SSE 实时切到导入项目。

原有评审台回归：

- 页面加载后标题栏 Agent 状态为「可操作」；
- AGENT CLI 通过 SSE 切换视图/选中项，UI 实时跟随；
- 对已人工决策的 `u3` 添加候选（`--select`）→ 原 `adopted_pending` 保留、顶部横幅/行徽章/详情提示出现、候选切换条 2 项；
- 人工在界面切回候选 1 → 服务端记录 `selectedCandidateId=u3-c1`；再点「待验证」→ `needsReview=false`，日志出现 `人工决策：U3`；
- Agent 调 `decision` 被拒（HTTP 403）；
- `POST /api/import/result` 批量写入时：Agent 提供的 `decision: keep` 被忽略、`ignoredDecisions=1`、已人工决策的 `u10` 被标待复审但保留 `adopted_verified`、`library` 正常新增；
- 重置后 `needsReview=0`、常用料回到 10 项、`adopted=9`。

打包 exe（`release/BOM tools.exe`）实机验证：

- `--server-only --port 5190`（隔离 `LCSC_APP_DATA`）：新项目流程全部通过——Agent 调 `project/open` 返回 403；`project/new` 新建空白项目；`project/open` 相对目录自动关联仓库 `result.json`；`agent-ctl` 经 `port.txt` 自动发现端口并导入 CLI 结果，保留人工决策/候选选择；新版本结果追加版本历史并清除旧决策；Edge headless 下界面新建空白项目、打开 `projects/example-stm32-monitor`（4 行、候选详情/需求/每板候选价）、恢复内置示例均通过且无页面错误。
- 内嵌前端资源可加载、注入的 UI token 可提交人工决策、`agent-ctl` 自动读取 `port.txt` 发现端口并正常读取摘要；
- 默认启动：窗口标题 `BOM tools`，日志出现 `UI connected`；向窗口发送 `WM_CLOSE` 后约 4 秒日志出现 `UI closed; exiting after grace period` 与 `shutdown (0)`，进程退出、`port.txt` 删除。

视觉结果：`docs/prototype/agent-review.png`（待复审横幅 + U3 详情：候选 2/2、切换条、警告框）。

## 限制与注意

- 打包版启动时读取 `%LOCALAPPDATA%\LCSC-ReviewDesk\session-state.json` 恢复上次工作会话；文件不存在或损坏时回退到内置 4.3 寸种子项目，也可点「恢复内置示例」清空回退。开发模式（Vite 插件）不读写该文件，重启后仍回到种子快照。打开/导入本地项目只读取文件，不写回项目目录。
- 打开本地项目/结果、新建项目仅限带 `X-UI-Token` 的界面请求；外部 Agent 通过 `/api/import/result` / `agent-ctl import` 提交 `result.json` 或评审结果。相对路径优先按仓库根目录解析，打包 exe 被移动到仓库外时请填绝对路径（或从该 exe 所在目录使用相对路径）。
- 仅供本机使用：HTTP 服务绑定 `127.0.0.1`；`.exe` 无窗口模式下也不要暴露端口到外网；CORS 未开放，浏览器脚本不能跨源调用。
- 控制引擎同时挂在 Vite dev server 和打包版内嵌 Node 服务（`server/main.ts`）上；`npm run build` 只构建前端，打包用 `npm run build:exe`。打包版直接内嵌 Node 22 SEA 运行时，不需要目标机器安装 Node。
- 打包版通过 Edge/Chrome app 模式提供窗口，目标机器需有 Edge 或 Chrome（没有则回退默认浏览器，界面仍是完整评审台）。关闭最后一个窗口后 UI 的 SSE 断开，服务约 4 秒后自动退出，无需手动结束进程。
- 验证清单的勾选状态随打包版工作会话保存，重启保留、跨视图共享；`reset` 清空。
