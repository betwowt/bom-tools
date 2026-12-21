# LCSC 找料 Agent / BOM tools

一个面向立创商城的自动找料与 BOM 评审工具：输入原理图 PDF、KiCad 工程、BOM CSV 或 `project.json`，识别元器件位号、型号、标称值和封装，在立创商城搜索并核验候选，核对价格、库存和数据手册参数，输出选型报告、BOM CSV 和可审计结果；同时提供 Windows 桌面评审台，方便逐项复核和调整选料决策。

## 主要功能

- **导入识别**：支持原理图 PDF、KiCad 工程（`.kicad_sch` / `.kicad_pro`）、BOM CSV、`project.json` / `result.json`。自动识别位号、型号、标称值和封装，封装不明确时给出估算结果并标记。
- **立创查料**：按分类、关键词、参数、封装、库存、价格等条件筛选，打开商品详情核验，下载并核对数据手册关键参数，支持 C 编号优先查找和未命中时的二次搜索。
- **桌面评审**：React + Tauri 桌面应用，支持候选对比、人工决策、版本差异、变更单导出、常用料库、AI 核对，以及供外部 Agent 使用的本机控制 API。
- **命令行与批量流程**：通过 CLI 完成查价、详情核验、分类查询和登录检测，产物保存为 `report.md`、`bom.csv`、`result.json` 和数据手册 PDF。

## 识别率

![识别率图表](docs/recognition-rate.svg)

以上为 50 个公开单板项目在固定离线缓存下的最新评测结果。精确率表示返回结果中符合判据的比例，召回率表示全部可评项中找对的比例。评测只核对型号、标称值、封装等基本项，不等同于完整的耐压、功率、引脚或焊盘兼容性验证。评测方法与复跑命令见 [eval/README.md](eval/README.md)，迭代记录见 [eval/iterations.md](eval/iterations.md)。

## 快速开始

需要 Node.js ≥ 22 和本机 Microsoft Edge 或 Google Chrome。

```bash
npm install
npm --prefix apps/desktop install
node src/cli.js doctor
node src/cli.js find projects/example-stm32-monitor/project.json
```

启动桌面评审台：

```bash
cd apps/desktop
npm run dev
```

打包 Windows 可执行文件：

```bash
npm --prefix apps/desktop run build:exe
```

更多说明见 [桌面端设计](docs/desktop-design.md)、[Agent 控制接口](docs/agent-control.md) 和 [评测文档](eval/README.md)。
