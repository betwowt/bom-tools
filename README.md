# LCSC 找料 Agent（lcsc-part-finder）

> 桌面端功能设计 v0.2（替代料评审工作台）：[docs/desktop-design.md](docs/desktop-design.md)

## 界面原型（v0.2 评审台）

React 19 + Vite + TypeScript + 原生 CSS（参考 HIL 控制器的 Windows 11 风格），内置 `ESP32S3-4.3寸开发板` 的 RevD-CN 评审快照（来源 `Selection.md` / `Sourcing-RevD.xlsx`）。可切换评审表、版本与差异、变更单、常用料库、对话/任务、设置；支持筛选/搜索、修改决策与板数重算、候选切换、设为常用料、变更单复制与下载 `.md`/`.json`。

「切换 / 导入项目」可从任意项目开始：新建空白项目，或导入本地源文件——原理图 PDF、KiCad 工程（`.kicad_sch` / `.kicad_pro`）、BOM CSV（中英文表头）、`project.json` 或 CLI `result.json`。导入只含原物料的需求清单后，点「立创查价」按解析出的型号 / LCSC 编号查价并估算整板 BOM 成本；在物料详情里点「调整此料」可打开**软件内立创商城选料窗口**（Tauri WebView2 弹窗，底部含搜索/后退/刷新/复制/确认工具栏）：搜索并点开商品详情后点「确认填入评审台」，选中商品的型号、C 编号、品牌与封装会自动回填并对比价格与参数；也可用「复制型号」手动粘贴。支持输入型号/C 编号实时查价对比、展开「手动填写」离线录入价格与参数对比，或让 Agent 只针对这一颗自动跑一个结果。应用单料修改后可点「提交新版本」；版本差异通过 `GET /api/project/diff?to=<版本>` 提供给画板 AI 复核，并写入项目目录 `.lcsc-tmp/`（含 `diff-*.json`、`versions/*.json`；在「AI / 运行后台」点「AI 自动找料」（或在对话框发送「自动找料」）可让内置 Agent 对全板待决策关键料自动检索更低价同规格候选并写回评审表，只生成建议、不替人采纳。桌面壳为 Tauri 2 + WebView2 原生无边框窗口（普通窗口启动，不再全屏；Win32 区域裁剪方案已移除），品牌标题栏通过 Tauri 原生窗口 API 拖动/最大化/还原/最小化/关闭。报告/变更单导出也统一写到这里）。详见 [docs/agent-control.md](docs/agent-control.md)。

外部 Agent（如 `omp+ds`）可通过同端口的本机控制 API / CLI 直接操作正在运行的评审台，界面经 SSE 实时同步；人工决策与验证清单带界面 token，Agent 不可设置。Agent 修改已人工决策的物料组、增改候选或切换主候选时，原人工决策保留并标「待复审」，界面显示横幅、行徽章与详情警告，评审人重新确认决策后清零。详见 [docs/agent-control.md](docs/agent-control.md)。

```bash
cd apps/desktop
npm install
npm run dev
# 打开 http://127.0.0.1:5180/

# 外部 Agent CLI（另一终端）
node tools/agent-ctl.mjs summary
node tools/agent-ctl.mjs add-candidate u3 candidate.json --select
node tools/agent-ctl.mjs import result.json
```

截图见 `docs/prototype/`（`review-light.png`、`review-dark.png`、`agent-review.png`、`change.png`、`versions.png`、`common.png`、`chat.png`、`settings.png`、`project-modal.png`、`project-empty.png`、`imported-project.png`）。`agent-review.png` 是外部 Agent 给已决策的 U3 提交新候选后的待复审界面。前端构建：`npm run build`。

### 开始一个新项目

- **界面操作（评审人）**：点左侧「切换 / 导入项目」：
  - 「新建空白项目」：填项目名、版本标签、可选目录与板数 → 进入引导态；之后由外部 Agent 分析并提交结果，或再打开项目目录/结果文件。
  - 「打开项目 / 导入源文件」：填项目目录或直接填源文件路径（原理图 PDF、KiCad `.kicad_sch` / `.kicad_pro`、BOM CSV、`project.json`、CLI `result.json`）；相对路径按仓库根目录解析。读取目录时自动按 `result.json` > `project.json` > BOM > KiCad > 原理图 PDF 识别。解析出原物料型号后先在「评审表」核对数量/封装，再点「立创查价」；选一行点「调整此料」可对比或让 Agent 单料自动跑结果，应用后提交新版本。
- **外部 Agent 提交**：按 `.agents/skills/lcsc-sourcing` 写好 `projects/<slug>/project.json`，运行 `node src/cli.js find projects/<slug>/project.json`，然后让评审台导入：
  ```bash
  # 评审台已启动（exe 或 npm run dev）
  node apps/desktop/tools/agent-ctl.mjs import "projects/example-stm32-monitor/.lcsc-tmp/result.json"
  ```
  `/api/import/result` 会自动识别 CLI `result.json` 与评审结果 JSON；同项目同版本重复导入保留人工决策/候选选择并把被改动的已决策项标为「待复审」，换版本标签则追加版本历史并重新评审。新建/打开本地项目仅限界面（需 `X-UI-Token`），外部 Agent 只提交结果。

### 打包为 exe（直接双击运行）

产物：`apps/desktop/release/BOM tools.exe`（约 98 MB，单文件：Tauri 2 + WebView2 原生窗口壳内嵌 Node 22 SEA 后端、前端静态资源和控制 API，无需安装 Node/npm）。

- **直接双击**：Tauri 壳把内嵌后端释放到 `%LOCALAPPDATA%\LCSC-ReviewDesk\backend` 并以 `--server-only --port 0` 隐藏启动；就绪后创建普通窗口（默认约 1320×840，居中，非全屏），`decorations:false` 无系统标题条，标题栏与拖动/最大化/还原/最小化/关闭走 Tauri 原生窗口 API（不再使用 Edge app 模式或 Win32 区域裁剪）。关闭窗口时 Tauri 进程退出并终止后端。
- **外部 Agent 照常接入**：运行中的 exe 仍挂载 `/api/*` 控制 API，并在 `%LOCALAPPDATA%\LCSC-ReviewDesk\port.txt` 写当前端口；`node tools/agent-ctl.mjs …` 自动发现端口（开发服务默认 5180）。Agent 仍不能提交人工决策/代勾验证清单；待复审、SSE 实时同步、`activity` 日志全部保留。
- **本机文件**：日志 `%LOCALAPPDATA%\LCSC-ReviewDesk\logs\app.log` 与 `logs\tauri.log`；后端可执行文件缓存 `backend/`；端口文件 `port.txt`。`--server-only --port N` 仍可用于无窗口测试/CI。
- **状态**：打包版把当前工作会话（项目、物料、人工决策、查价结果、版本快照、视图/板数）写到 `%LOCALAPPDATA%\LCSC-ReviewDesk\session-state.json`，关闭后重新打开自动恢复上次项目；只有点「恢复内置示例」才会回到 4.3 寸种子示例。打开/导入本地项目仍只读取项目文件，不改写项目目录。开发模式（Vite 插件）不写会话文件。
- **重新打包**（需 Rust 工具链 + Tauri 2 依赖缓存）：
  ```bash
  cd apps/desktop
  npm install
  npm run build:exe
  ```
  流程：Vite 生产构建 → esbuild 打包 `server/main.ts` + `control/control-server.ts` → Node SEA + postject 生成 `backend/lcsc-review-server.exe` → `cargo build --release` 构建 `src-tauri`（`include_bytes!` 内嵌后端，`tauri.conf.json` 配置无边框窗口与图标）→ 复制为 `release/BOM tools.exe`。实现见 `apps/desktop/scripts/build-exe.mjs`。
- **运行要求**：Windows 10/11 x64 + Microsoft WebView2 Runtime（Win11/较新 Win10 随 Edge 自带）。exe 未做代码签名，首次运行可能被 SmartScreen 提示，选择「更多信息 → 仍要运行」即可；如需分发建议自行签名。
- **运行环境与登录检测**：设置页顶部「运行环境与立创登录」会检测 Node.js ≥ 22、查价 CLI（`src/cli.js`）、CLI 依赖模块（`playwright-core` / `pdf-parse`）、本机 Edge/Chrome 与立创登录态（无头读取 `.lcsc-profile` 的登录 cookie，不弹窗）；任一未就绪时，其他页面顶部显示提示条并可跳到设置。登录检测不会绕过登录/验证码，登录窗口由用户在可见 Edge/Chrome 中完成。
  - **内置 CLI**：打包版把 Node 22 运行时、查价 CLI（`src/cli.js`、`src/agent`、`src/lcsc`、`src/browser`）、`playwright-core` 与 `pdf-parse` 一起打进后端的 Node SEA 可执行文件，通过 `--lcsc-cli` 内部模式执行；单 exe 复制到其他目录后实时查价/自动找料/登录检测不再依赖外部仓库或单独安装 Node。缓存和浏览器 profile 放在 `%LOCALAPPDATA%\LCSC-ReviewDesk\`（仓库内运行时仍复用仓库目录）。
  - **外部开发模式**：未设置 `LCSC_EMBEDDED_CLI=1` 时仍使用仓库 `src/cli.js` + 外部 Node；缺 Node 时可一键下载官方 Windows x64 zip（校验 SHA256）并解压到 `%LOCALAPPDATA%\LCSC-ReviewDesk\runtime\node`，缺 CLI 依赖模块时可在仓库目录执行 `npm install --omit=dev`；缺 Edge/Chrome 时尝试用 winget 安装或给出手动下载页。
  - **登录窗口**：检测到未登录时可点「打开登录窗口」，用查价 profile 打开可见立创首页；登录后关闭窗口，设置页约每 3.5 秒自动重新检测（也可手动「重新检测」）。登录态供实时查价与自动找料复用；单 exe 分发时仍需本机 Edge/Chrome，并在首次使用前登录一次。

实机验证（Edge）：
- `--server-only --port 5190`：内嵌资源加载、注入的 UI token 可提交人工决策、Agent CLI 通过 `port.txt` 自动发现端口；新项目流程（新建空白项目、打开示例项目目录并自动关联 `result.json`、界面导入弹窗、Agent 导入 CLI 结果与版本历史）全部通过；
- 默认双击路径：打开 `BOM tools` 原生窗口；向窗口发送 `WM_CLOSE` 后日志依次出现 `UI closed; exiting after grace period` / `shutdown (0)`，进程退出、`port.txt` 删除。

给一份项目物料需求，**操作浏览器**从立创商城（分类 + 搜索）找料：筛选候选、打开商品详情核验、**下载数据手册 PDF 并核对关键参数**，最后输出选型报告、BOM CSV 与可审计的决策记录（`result.json`）。

- **分类优先**：从 `www.szlcsc.com/catalog.html` 读取 2900+ 个立创分类（`categories` 命令可查）；纯分类需求先尝试分类页（`list.szlcsc.com/catalog/<id>.html`），被安全验证拦截时自动回退为「分类名 + 关键词」搜索，并用类目约束强制限定分类。
- **约束筛选**：参数表达式（`3.3V`、`>=500mA`、`<=5.5V`、`-40℃~85℃`、`±1%`、文本包含）、封装、品牌、标签（`基础库`/`RoHS`/`立创现货`）、库存、单价、起订量、排除词；自动处理单位换算（mA/A、nF/uF、kΩ/MΩ…）。
- **详情核验**：对初筛通过的候选打开 `item.szlcsc.com` 详情页，用完整参数表、精确库存、起订量、包装和阶梯价复核（JSON-LD `Product` + 参数表 + 最新价格区）。
- **数据手册核验**：下载数据手册 PDF（只用详情页给出的国内站链接 `atta.szlcsc.com` / `static.szlcsc.com`），抽取 PDF 文本，把需求参数值生成弹性正则（容忍空格、大小写、单位换算、连字符写法差异），输出**命中页码 + 原文片段**；支持自定义 `datasheet_checks` 与必检项。
- **双浏览器引擎**：`bsk`（仓库已安装的 browser-skill，驱动用户已登录的 Chromium）或自带本机 Edge/Chrome（Playwright 持久化 profile）。`auto` 引擎在 bsk 已连接时用 bsk，否则用本机 Edge。
- **复用既有插件**：[lcsc-browser-bridge-repo](../lcsc-browser-bridge-repo) 的搜索结果卡片选择器（`section[data-spm="zy"]`、`dl 编号`、`data-custom-data.productCode`、`C\d+` 编号规则）；`--kicad <工程目录>` 直接调用它的导入器把选中料号写成 KiCad 符号/封装/3D 模型。所有商品/数据手册链接只用立创商城国内站（`szlcsc.com`）。
- **仓库内已安装 agent skill**：
  - `.agents/skills/browser-skill` —— 用户要求安装的 bsk 浏览器技能（`omp skill list` 可见）。
  - `.agents/skills/lcsc-sourcing` —— 本项目找料流程说明（给 AI Agent 用：需求 → `project.json` → 跑 `find` → 解读报告/迭代）。

## 快速开始

需要 Node.js ≥ 22 和本机 Microsoft Edge 或 Google Chrome。

```bash
npm install
node src/cli.js doctor
node src/cli.js find projects/example-stm32-monitor/project.json
```

### 一个 PDF 怎么用（4 步）

1. 点「导入文件」或侧边栏「导入文件 / 新建项目」→ 在弹窗里直接选择原理图 PDF（或 BOM CSV / KiCad / project.json）→ 点「导入并解析」。系统自动创建项目并解析物料清单；文件选择导入会把源文件复制到仓库 `projects/<文件名>/`，也可以展开「已有本地项目文件夹？」填原目录/文件路径。
2. 点「立创查价」获取候选、价格和库存，估算整板成本；查价结果同时保存到项目目录 `.lcsc-tmp/quote-<版本>.json`（界面第 2 步会显示路径与「打开文件夹」）。
3. 在物料表点一行，下方查看候选、标记决策；需要换料时点「调整此料」对比/搜索或让 Agent 只针对这一颗跑结果。
4. 点「导出 BOM / CSV」生成 `bom-<版本>.csv`、`report-<版本>.md`、`result-<版本>.json` 到项目目录 `.lcsc-tmp/`；界面会列出生成的文件，并可点「打开输出文件夹」。

> CSV 不是在导入时生成，而是在第 4 步「导出 BOM / CSV」生成；导入阶段只解析物料清单。

产物统一在项目目录的 `.lcsc-tmp/`（即 `project.json` 所在目录；也可用 `--out` 指定其他目录）：

```
projects/example-stm32-monitor/.lcsc-tmp/
├─ report.md            # 选型总表 + 分项明细 + 约束核验 + 数据手册证据 + 备选/淘汰记录
├─ bom.csv              # 可直接给 Excel/采购的 BOM（UTF-8 BOM，含数据手册文件/备注）
├─ result.json          # 完整结构化结果与 trace（搜索入口、初筛统计、核验轨迹）
├─ datasheets/*.pdf     # 下载的数据手册
+─ diff-*.json          # 桌面端提交版本的差异（给画板 AI 复核）
+─ versions/*.json      # 桌面端版本快照
+─ quote-<版本>.json    # 桌面端「立创查价」查价结果（价格/候选/库存/整板估算）
+─ report-<版本>.md / bom-<版本>.csv / result-<版本>.json  # 桌面端「导出 BOM / CSV」
└─ change-order-<版本>.md / .json                         # 桌面端变更单导出
```

旧版仓库级 `results/<项目名>/` 产物仍可被桌面端自动识别（向后兼容）；新运行结果不再写到仓库根目录。

首次使用建议：在弹出的浏览器窗口里登录一次立创商城（`.lcsc-profile` 会记住）；立创现在匿名搜索若干次后会跳转登录页。也可以用 `--engine bsk` 连接已登录的浏览器（见下文）。

### 本机实机验证结果（示例项目，Edge 引擎）

| 需求项 | 选用编号 | 型号 | 封装 | 单价 × 下单量 | 小计 | 数据手册命中 |
|---|---|---|---|---|---|---:|---|
| 主控 MCU | C8734 | STM32F103C8T6 | LQFP-48(7x7) | ￥8.85 × 1 | ￥8.85 | 1/1（116 页） |
| 3.3V/500mA LDO | C7434207 | RT9013-33GB-MS | SOT-23-5 | ￥0.33934 × 10 | ￥3.39 | 4/4（9 页） |
| 10kΩ ±1% 0603 电阻 | C25804 | 0603WAF1002T5E | 0603 | ￥0.0101 × 100 | ￥1.01 | 3/3（9 页） |
| 100nF 50V X7R 0603 电容 | C14663 | CC0603KRX7R9BB104 | 0603 | ￥0.0263 × 100 | ￥2.63 | 3/3（29 页） |

合计估算 ￥15.88（含起订量放大：50 个电阻/电容按 100 个起订、按 100+ 档单价）。

## 浏览器引擎与登录

| 引擎 | 说明 |
|---|---|
| `auto`（默认） | `bsk browsers` 有已连接浏览器 → 用 bsk（用户已登录的 Chromium）；否则启动本机 Edge/Chrome |
| `edge` | Playwright 启动有头 Edge/Chrome，持久化 profile 目录 `.lcsc-profile`；窗口可手动登录一次；加 `--silent`（或 `--headless`）改用无头浏览器静默查价 |
| `bsk` | 通过 `bsk` CLI 驱动已登录 Chromium；需要本机 `bsk` daemon + 浏览器扩展已连接 + 已安装 `.agents/skills/browser-skill` |

注意事项（均来自实机观察）：

- 桌面版每次点「立创查价 / 重新查价」会先弹出查价确认窗：可选择本次用**静默模式**（无头、不弹窗外，默认跟随设置）或**可见浏览器**（弹窗，可手动登录/处理滑块），并自动检查当前运行环境、浏览器与立创登录状态；未检测到立创登录态或未找到浏览器时禁用开始查价（立创未登录不返回价格），登录窗口打开期间也会禁用并在关闭后自动复查。首次登录或遇到滑块验证时，在设置页或查价弹窗点「打开登录窗口」（可见窗口）完成，或改选可见浏览器后重试。CLI 默认仍为可见窗口，便于登录和调试。
- 部分页面（如按 `C编号` 搜索、访问次数过多后）会跳转 `passport.jlc.com` 登录页。edge 引擎会识别并给出 `login_required` 提示；在登录窗口登录一次即可（profile 会保留 cookie），或改用 `--engine bsk`。`find` 会继续处理其它需求项，不会整体崩掉。
- 分类页 `list.szlcsc.com/catalog/<id>.html` 在自动化环境中可能触发腾讯滑块验证；检测到后自动回退到 `so.szlcsc.com` 上的「分类名 + 关键词」搜索 + 本地类目约束。
- bsk 引擎按 browser-skill 文档实现（`bsk open` → `bsk evaluate --unverified` 只读抽取 → `bsk close`）。**本机当前没有已连接的 bsk 浏览器扩展**，因此 bsk 路径未做实机联调；`auto` 会自动回退到 edge。需要交互式查证/登录时，可按 `.agents/skills/browser-skill/SKILL.md` 使用 `bsk open/read/extract/request-help`。

## 项目需求文件 `project.json`

```json
{
  "name": "STM32 温湿度监测节点示例",
  "notes": "可选备注",
  "defaults": {
    "max_results": 3,
    "verify": true,
    "max_verify": 4,
    "pages": 1,
    "stock_min": 100,
    "prefer": ["基础库", "RoHS"],
    "datasheet": true,
    "require_datasheet": false,
    "datasheet_auto_checks": true
  },
  "items": [
    {
      "id": "ldo",
      "name": "3.3V / 500mA LDO",
      "category": "线性稳压器(LDO)",
      "query": "LDO 3.3V 500mA SOT-23-5",
      "qty": 10,
      "params": { "输出电压": "3.3V", "输出电流": ">=500mA", "输出极性": "正极" },
      "package": "SOT-23-5",
      "stock_min": 1000,
      "max_unit_price": 0.5,
      "require_tags": ["RoHS"],
      "prefer": ["基础库", "RoHS"],
      "datasheet_checks": [{ "label": "使能控制(EN/CE)", "expr": "使能" }],
      "note": "5V 输入降到 3.3V"
    }
  ]
}
```

### 需求项字段

| 字段 | 说明 |
|---|---|
| `id` / `name` | 需求项标识与名称（`--items a,b` 按 id 或 name 过滤） |
| `query` | 搜索关键词或型号（描述性关键词会与 `category` 拼成「类目名 + 关键词」；型号/料号保持原样）。**`query` 与 `category` 至少给一个** |
| `reference` | 可选：原方案型号（字符串或 `{query, code, brand, package}`）。按原型号精确检索详情作为基线候选输出到 `result.reference`，不参与功能替代搜索；桌面评审台导入时将其排为候选 0，便于对比功能替代料的降本/涨价。 |
| `category` | 立创类目名（字符串或数组）；同时作为强制约束 `类目 ∈ [...]`。可用 `node src/cli.js categories <关键词>` 查准确名称 |
| `qty` | 需求数量，默认 1；用于计算下单量（`max(qty, 起订量, 价格表首档)`）、本项总价与 `max_unit_price` 核验 |
| `params` | `{ "参数名": "约束表达式" }`；参数名用立创商品参数表的名字（输出电压、输出电流、工作电压、输出极性、阻值、精度、功率、容值、额定电压、温度系数、接口类型……）。`封装/品牌/类目/型号/编号` 也可写在 `params` 里 |
| `package` | 封装（字符串或允许列表），忽略空格/大小写/括号差异做包含匹配，如 `LQFP-48` 匹配 `LQFP-48(7x7)` |
| `brand` | 品牌允许列表（包含匹配，`ST` 匹配 `ST(意法半导体)`） |
| `require_tags` | 必需标签：`基础库` / `扩展库` / `RoHS` / `立创现货`（库存>0）/ `数据手册` 等 |
| `prefer` | 偏好标签，命中加分（`基础库` +12、`立创现货` +6、`RoHS` +3、`数据手册` +2，其它 +3） |
| `prefer_brands` | 偏好品牌（包含匹配 +10） |
| `stock_min` | 立创现货库存下限；搜索卡片用近似下界（`199K+` → 199000），详情页用精确库存 |
| `max_unit_price` | 按 `qty`（含起订量放大）对应的档位单价上限 |
| `moq_max` | 起订量上限 |
| `exclude_keywords` / `exclude_brands` | 命中即淘汰 |
| `pages` | 最多抓取搜索页数（每页 30 条，默认 1） |
| `max_results` | 每项最多保留的候选数（含选用，默认 3） |
| `verify` / `max_verify` | 是否打开详情页核验（默认 true）；每项最多打开多少个详情页（默认 4） |
| `datasheet` / `require_datasheet` | 是否下载并核验数据手册（默认 true）；是否强制要求数据手册可用（默认 false） |
| `datasheet_checks` | 自定义数据手册检查：字符串（`"使能"` / `"3.3V"`），或 `{label, expr}` / `{label, regex, flags?, required?}`；`required: true` 时 PDF 文本里找不到该项会淘汰该候选 |
| `note` | 备注，写进报告 |

### 约束表达式

| 写法 | 语义 |
|---|---|
| `3.3V` / `=3.3V` / `~3.3V` | 相等；参数是区间（如 `工作电压: 2V~3.6V`）时表示「3.3V 落在区间内」 |
| `-40℃~85℃` | 区间覆盖：参数范围要包含该范围（如 `-40℃~+85℃` 满足） |
| `>=500mA` | 参数**上限**不低于 500mA（器件能力至少 500mA；`0.5A` 等价） |
| `<=5.5V` / `<` / `>` | 按参数上限比较（`<` 为严格小于） |
| `过流保护` | 非数值参数按「包含」匹配（忽略大小写/空白/连字符） |
| `±1%` | 容差/百分比按数值比较（`±1%` 与 `1%` 等价） |

### 数据手册核验怎么做

1. 详情页 JSON-LD 的 `subjectOf.url` 给出 `atta.szlcsc.com/...pdf`（或 `static.szlcsc.com`）；没有时不再兜底到 `lcsc.com` 全球站，只在报告中标记未提供数据手册，避免跳到海外站。
2. `pdf-parse` 抽取每页文本；`normalizePdfText` 统一 `µ/μ→u`、`Ω` 变体、空白。
3. **自动检查项**：从约束提取带单位数值（`3.3V`、`>=500mA`、`±1%`、`-40℃~85℃`）、封装码（`0603`）和 ASCII 标识符（`SOT-23-5`、`I2C`、`X7R`）；纯中文参数值（如 `正极`）不自动做 PDF 检查，需要时写进 `datasheet_checks`。
4. 每个数值生成容错正则：允许数字与单位间空格、大小写、等价单位换算（`500mA` ↔ `0.5A`，`100nF` ↔ `0.1uF` ↔ `100000pF`；`3.3V` 不会误配 `13.3V`）、整数补 `.0`、千分位、连字符缺失（`SOT-23-5` ↔ `SOT23-5`）。
5. 报告列出每项命中/未命中、页码与上下文片段；未检出项提示人工核对；**扫描件（无文本层）** 会标注「疑似扫描件」；`require_datasheet` 或 `required: true` 的自定义检查失败会淘汰候选。

> PDF 文本匹配是「证据定位」而非完整规格书解析：不同厂商表述差异（如 `使能` vs `Enable`）、扫描件无文本层、表格错位都可能漏检，报告会保留 PDF 供人工核对。

## 找料流程（一次 `find` 内部）

1. **入口**：带 `category` 且无 `query` → 先查分类目录，尝试分类页（`category-page`）；分类页被安全验证拦截/不可用 → 回退 `so.szlcsc.com` 搜分类名（`category-keyword-fallback`）。带 `category` + 描述性 `query` → 搜「类目名 + 关键词」并强制类目（`category-keyword`）。否则普通关键词搜索（`keyword`）。
2. **初筛**：规范化 30 条/页搜索结果卡片（型号、品牌、封装、类目、参数、描述、价格梯度、库存、起订量、标签），按约束过滤；缺参数记为「待核验」而非直接淘汰。
3. **排序进核验队列**：搜索卡片已完全确认的优先，再按基础分（关键词命中：型号 +6 / 参数 +4 / 类目封装 +2 / 描述品牌 +2，上限 30；偏好标签/品牌；库存对数加分；待核验参数扣分）。
4. **详情核验**：打开商品页，取完整参数表、精确库存、起订量、包装、JSON-LD 与价格；严格重算约束——缺失参数、参数不符、库存/价格/起订量不满足、数据手册必检项缺失都会被淘汰并写入 `trace.verify`。
5. **评分定选**：已核验候选按「基础分 + 数据手册命中分（下载 +2，命中每项 +1.5，上限 +6）+ 本项总价分（`单价 × 下单量` 越便宜越高，最便宜 +15）」排序；同分比库存、再比总价。`selected` 为选用，其余为 `alternatives`。
6. **输出**：`report.md` / `bom.csv` / `result.json` / `datasheets/*.pdf`。未匹配项给出主要卡点统计与最接近候选；`verification_failed` 给出核验淘汰原因。

## 命令参考

```bash
node src/cli.js find <project.json> [--out dir] [--items id1,id2] [--limit n]
                                   [--engine auto|edge|bsk] [--no-verify] [--no-datasheet]
                                   [--no-cache] [--silent|--headless] [--profile dir]
                                   [--kicad <KiCad工程目录>] [--bridge <bridge仓库目录>] [--json]
node src/cli.js search <query> [--page n] [--limit n] [--json] [--engine …]
node src/cli.js detail <C编号|商品URL> [--pdf <目录>] [--json]
node src/cli.js categories [关键词] [--json]
node src/cli.js doctor
node src/cli.js login-check --json
node src/cli.js login-open
```

- `login-check`：无头读取 `.lcsc-profile` 的立创登录 cookie，输出 `{ ok, loggedIn, profileDir, detail }`，不弹窗、不绕过登录。
- `login-open`：用查价 profile 打开可见 Edge/Chrome 窗口到立创首页，用户登录后关闭窗口即退出；桌面端设置页会轮询 `login-check` 更新登录态。
- `find`：默认输出目录为 `<project.json 所在目录>/.lcsc-tmp/`（全部报告/BOM/结果/数据手册集中在此）；`--out <dir>` 可显式指定其他目录。桌面端打开项目目录时会优先识别 `.lcsc-tmp/result.json`，也兼容旧版 `results/<项目名>/result.json` / `sourcing/result.json`。
- `search`：直接搜立创并打印卡片数据，用来确认关键词/真实参数名（agent 写 `project.json` 前常先跑一次）。
- `detail`：打印详情页参数/价格/库存/数据手册，`--pdf <目录>` 同时下载数据手册。按 `C编号` 搜索可能被要求登录；此时直接传商品 URL（搜索结果里有）即可。
- `categories`：列出立创分类目录（`id / 名称 / 商品数 / 分类页 URL`），可按关键词过滤。
- `find --kicad <工程目录>`：选中后在最后把料号逐个交给 `lcsc-browser-bridge-repo` 的 `server/bridge_server.py --project <dir> --import <code>`（或 `dist/LCSC-KiCad-Bridge.exe`），符号/封装/3D 模型写入 `<工程>/LCSC/`；`--bridge` 或 `LCSC_BRIDGE_DIR` 指定 bridge 仓库位置（默认 `../lcsc-browser-bridge-repo`）。

### KiCad 导入已验证

```bash
node --input-type=module -e "import { importPartsToKicad } from './src/kicad.js'; console.log(await importPartsToKicad({ bridgeDir: 'F:/projects/lcsc-browser-bridge-repo', kicadProject: '.tmp-kicad-proj', codes: ['C25804'] }))"
# ✓ C25804 已导入 KiCad（生成 LCSC/LCSC.kicad_sym、LCSC.pretty、LCSC.3dshapes 与 sym-lib-table/fp-lib-table）
```

## 开源项目评测与匹配优化

使用 DeepSeek 持续优化时，先复制[每轮任务指令](eval/DEEPSEEK.md)，再查看[迭代记录](eval/iterations.md)。运行 `node eval/cycle.mjs --help` 查看建立基线、比较候选、下载去重项目、新样本验证及商城回放命令。

### 第二轮匹配优化

在固定缓存上复测 50 个项目，PDF 查料精确率从 61.97% 升至 72.95%，召回率从 45.43% 升至 53.67%。另对缺料做登录后的真实商城抽查，加入抽查记录后，原始 BOM 召回率达到 69.05%，PDF 查料精确率达到 73.33%。这些结果含基本参数核对和估价，不能视为下单兼容性验证。

新版支持结合原理图信号及同类器件推断封装、未命中时二次搜索，并可在物料详情点击「AI 核对」检查型号与参数。详见[第二轮结果、限制和复跑步骤](eval/README.md)。

### 第一轮同板 PDF 与原生 BOM 配对评测

本轮新下载 89 个公开项目，导出后筛出 59 个单板且有原生 BOM 的项目。前 50 个用于排查和优化，另 9 个单列复测。评测调用桌面端导入与查料代码，前后使用相同的 3,368 份商品缓存。详见[评测方法、结果和复跑步骤](eval/README.md)。

| 主测任务 | 精确率（前 → 后） | 召回率（前 → 后） | F1（前 → 后） |
|---|---:|---:|---:|
| 原始 BOM 查料 | 96.07% → 100.00% | 58.23% → 57.58% | 72.51 → 73.08 |
| BOM 隐去供应商编号和厂商型号 | 77.52% → 97.78% | 56.93% → 62.07% | 65.65 → 75.94 |
| PDF 查料 | 45.68% → 61.97% | 32.71% → 45.43% | 38.12 → 52.43 |

精确率只覆盖返回且可评的结果。原始 BOM 仍有 784 行未返回候选，另 9 个项目的原始 BOM 查料 F1 从 63.61 降到 59.26。优先导入带立创编号、厂商型号和封装的 BOM。只有 PDF 时，若知道常用贴片阻容封装，可在导入框中指定。标为估算或型号冲突的候选需要复核。

### 早期评测记录（旧口径）

下方是此前的离线评测与优化记录，数据和评分方法均与本轮不同。

- `tools/oshwhub-download.mjs`：从立创开源硬件平台（oshwhub.com）下载公开项目元数据与 BOM（`--count 50 --out eval/data/oshwhub`，可选 `--attachments` 下载附件）。
- `tools/oshwhub-eda-export.mjs`：调用本机嘉立创EDA专业版 CLI（`lceda-pro`）在隐藏会话中导出原理图 PDF 与立创EDA专业版 BOM TSV（`--data eval/data/oshwhub`）。
- 评测数据位于 `eval/data/oshwhub` 与 `eval/data/oshwhub-single`：85 个含有效 BOM，47 个可做单板 PDF 核对。
- `eval/run.mjs` / `eval/harness.ts`：评测模型与打分脚本。

```bash
# 离线评测（默认只用 .lcsc-cache 本地缓存，不弹浏览器、不发起实时查询）
node eval/run.mjs --data eval/data/oshwhub,eval/data/oshwhub-single --suites bom,pdf --out eval/results/report.json

# 实时回退评测（需要可用的立创登录态/浏览器；缓存缺失时调用 CLI 实时搜索）
node eval/run.mjs --data eval/data/oshwhub,eval/data/oshwhub-single --suites bom,pdf --live
```

评测分组：
- `bom-raw`：原始 BOM；`bom-no-supplier`：去掉 `Supplier Part`(LCSC编号)；`bom-no-codes`：同时去掉 `Supplier Part` 与 `Manufacturer Part`。统计字段准确率、主动查价命中率、命中的语义正确率（等价被动件允许不同 LCSC 编号；IC/二极管要求型号一致）。
- `pdf-parse`：MPN 抽取召回率/精确率、数量偏差、阻容感位号与值提取、查价语义匹配（品类+封装+参数）与封装匹配率。
- 测试点、螺丝、安装孔、二维码、NC/空贴等非采购行导入为分类「非采购件」，保留展示但不强行匹配，也不计入主动查价分母。

早期版本的主要修复如下。
- **BOM 列选择**：立创EDA专业版同时导出 `Comment` 与 `Value` 时优先取 `Value`，为空时按行回退 `Comment`（修复 `Comment=CAPACITOR`、`Value=10pF/50V(5%)` 这类错列）；被动件查询值会去掉耐压/精度后缀并规范化 `4R7/2n2` 等写法。
- **PDF MPN 噪声过滤**：过滤 BGA 球号、引脚功能名、封装码（`R0201/C0603`）、测试点/器件前缀冲突（`S8050`、`TP4056`）、电压编码（`BZT52C3V3`）与密集球栅族；同时放行 `0402WGF...` 封装前缀料号、`Rclamp0524p`/`gw2a-...` 混合大小写、逗号/`#` 订货号。
- **PDF 阻容值配对**：同行表格优先、压住注释行误配（`Diff 100Ω ±10%`、`GPIO3_D4_d 1R2`）、按「值在位号下方」修正高密度电容阵列；位号误识别封装列（`R0201`）已排除。早期版本在 PDF 无封装信息时按数据分布取 0402（≤1uF/电阻）与 0603（>1uF），导入提示仍要求核对封装。
- **查价策略**：从上下文查询中提取型号 token，优先精确型号匹配/缓存命中，要求型号 token 与结果型号一致（避免只因 `SOT-23` 命中就选中 `AO3400A`）；实时搜索一次取满首页 30 条，避免只看到前 8 条而漏掉目标封装/参数；缓存索引预计算检索串并缓存查询结果，重复查价显著加速。

评测结果对比（`eval/results/baseline-v1.json` → `eval/results/after-v8.json`；离线缓存）：

| 项目 | 指标 | 优化前 | 优化后 |
|---|---|---|---|
| BOM 原始 | 主动查价语义正确率 | 32.2% | 79.1% |
| BOM 无供应商编号 | 主动查价语义正确率 | 18.1% | 90.9% |
| BOM 无编号无型号 | 主动查价语义正确率 | 11.7% | 88.5% |
| PDF | MPN 精确率 | 18.5% | 89.7% |
| PDF | MPN 召回率 | 79.1% | 81.6% |
| PDF | MPN 查价语义成功 | 1.9% | 81.7% |
| PDF | 被动件提取精确率 | 94.4% | 97.8% |
| PDF | 被动件提取召回率 | 86.2% | 90.1% |
| PDF | 被动件匹配语义成功率 | 58.6% | 99.4% |
| PDF | 被动件匹配封装+语义成功率 | 20.9% | 68.8% |

说明：BOM 指标提升同时包含「非采购件不再强行匹配」的分母变化；PDF 被动件最终封装命中率受原理图无封装信息、只能单值猜测 0402/0603 的上限约束（语义命中率已到 99.4%）；离线查价命中率依赖 `.lcsc-cache` 缓存覆盖（缓存不入库，6 小时 TTL），实时评测需当前立创登录态。

## 测试

```bash
npm install
npm --prefix apps/desktop install
npm test
```

44 个测试覆盖 BOM 字段和编码、PDF 位号配对、有无书签、封装与型号冲突、离线查料，以及库存/价格解析与起订量、约束表达式与单位换算、评估/评分/排序、分类匹配、数据手册正则与命中/必检/扫描件判定、找料流程（mock 会话：分类页/回退/详情淘汰/未匹配/登录隔离）、报告与 BOM 输出。

## 目录结构

```
src/
  cli.js                 命令行入口
  agent/finder.js        找料 Agent：入口选择 → 初筛 → 详情核验 → 数据手册核验 → 排序 → trace
  browser/
    edge-engine.js       Playwright 本机 Edge/Chrome（可见/静默无头 + 持久化 profile）
    bsk-engine.js        bsk CLI 引擎（用户已登录 Chromium）
    index.js             auto/edge/bsk 选择
  lcsc/
    extract.js           页面内抽取函数（搜索卡片 / 详情页 / 分类目录）
    parse.js             规范化、库存/价格/起订量
    match.js             约束解析比较、评分、排序
    datasheet.js         PDF 下载与文本抽取（pdf-parse）
    datasheet-check.js   数据手册弹性正则与证据片段
    categories.js        分类匹配
    session.js           会话层：缓存、限速、按编号找详情
    cache.js             URL 哈希 JSON 缓存（.lcsc-cache，6 小时 TTL，验证码页不缓存）
    url.js               搜索/详情 URL
  report.js               report.md / bom.csv / result.json
  kicad.js                可选 KiCad 导入（调用 lcsc-browser-bridge-repo）
  util.js
projects/example-stm32-monitor/project.json   示例需求
projects/<slug>/.lcsc-tmp/                     每个项目的全部运行产物（默认输出目录）
results/STM32-温湿度监测节点示例/               旧版实机运行产物（向后兼容，可被导入）
apps/desktop/                                  桌面评审台原型（React + Vite + 可打包 exe）
  src/                                         界面页面与组件（data.ts 种子、types.ts 类型、api.ts 界面请求）
  control/control-server.ts                    共享控制引擎（状态、权限、activity、SSE、UI 关闭生命周期）
  control/project-import.ts                    项目导入适配：project.json / BOM / CLI result.json → 评审状态
  control/record.ts                            边界对象校验
  server/main.ts                               打包版内嵌 HTTP 服务（静态资源内嵌；Tauri 以 --server-only 启动）
  src-tauri/                                   Tauri 2 原生桌面壳（无边框窗口 + WebView2 + 内嵌后端保活）
  scripts/build-exe.mjs                        打包脚本（Node SEA 后端 + cargo build Tauri）
  tools/agent-ctl.mjs                          外部 Agent CLI（summary/import/add-candidate/ui…；自动发现打包版端口）
  release/BOM tools.exe                        打包产物（gitignored，重新生成用 npm run build:exe）
docs/desktop-design.md                         桌面端功能设计 v0.2
docs/agent-control.md                          外部 Agent 控制 API/CLI 契约与权限边界
docs/prototype/                                原型截图（含 agent-review.png）
.agents/skills/
  browser-skill/         已安装的 bsk 浏览器技能（来自用户提供的目录）
  lcsc-sourcing/         本项目找料工作流技能（给 AI Agent 用）
test/                    node:test 单元测试
```

## 限制

- **登录/风控**：立创匿名搜索有次数限制并可能触发登录或滑块验证；遇到时按提示登录 `.lcsc-profile` 或改用 `--engine bsk`。工具不会绕过验证码，也不会登录他人账号。
- **只读**：不会自动加入购物车、下单或支付。价格/库存为页面展示值（含税），最终以立创商城页面为准。
- **选择启发式**：评分权重（见上）是工程化默认值；需要更强偏好时调整 `prefer` / `prefer_brands` / `exclude_*` / 约束。
- **数据手册检查是文本证据定位**：扫描件、图片型表格、非标准表述可能漏检，报告中会标出未检出项供人工确认；`required` 自定义项可按项目严格程度启用。
- **bsk 引擎**：按 browser-skill CLI 文档实现，本机当前无已连接扩展，未做实机联调；edge 引擎已端到端实机验证。
- **类别页解析**：本环境 `list.szlcsc.com` 触发滑块验证，分类页抽取未能在真实页面验证；当前实现检测验证码并安全回退到「分类名 + 关键词 + 类目约束」路径（已验证）。
