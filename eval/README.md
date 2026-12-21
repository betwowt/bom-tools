# PDF 与 BOM 导入评测

新一轮开发请从 [DeepSeek 执行方案](DEEPSEEK.md) 开始。配套有[迭代记录](iterations.md)和[每轮记录模板](round-template.md)。本地 `cycles/workflow-final` 是 V2 同版流程演练，不是新版优化。演练里重复项目被检测并拒绝，已将另一历史批次单独标为流程测试。该演练未生成新品样本或软件发布。旧轮次目录与原始命令会保留，重跑时请使用新目录。

## 第二轮优化和登录后实测

桌面端会在查价前检测登录状态，真正访问商城前再次检查。遇到登录失效或安全验证会暂停查价并保留已完成的项目。按提示在可见窗口完成登录、关闭窗口，再继续查价。联网评测脚本共用 `eval/login.mjs`，未登录时打开登录窗口，关闭后自动复查。遇到验证码即停止，不绕过验证。

- 封装按图中直接标注、导入时指定值、同值器件一致标注、同页同类及板上常用封装依次处理。证据不足时结合数字总线、引脚密度和电容容量估算。估算结果标记「估」，悬停可见推断依据。
- 指定 C 编号未查到时，用 BOM 上的型号再搜，只认同一 C 编号。型号未命中时尝试简化搜索词、带封装检索或翻页，命中仍需完整型号。纯参数查询会换算单位后再搜，继续核对容量、阻值、封装和已注明的电气要求。有源振荡器与无源晶振分开筛选。没有指定 C 编号且找不到原型号时，符合条件的参数候选只供估价。
- 在评审表选中物料，展开详情，点击「AI 核对」。可补充问题。调用本机配置的 PI 模型，模型服务可能在云端，发送本行元件字段、相关目录证据、当前候选及问题。每次使用独立上下文，关闭工具。建议只作参考，搜索按钮只能采用已有搜索词，操作不会自动切换原件或作出评审决策。

### 上一版与本版的区别

| 场景 | 上一版 | 新版固定缓存 | 新版加联网抽测记录 |
|---|---:|---:|---:|
| PDF 查料精确率 | 61.97% | 72.95% | 73.33% |
| PDF 查料召回率 | 45.43% | 53.67% | 54.94% |
| PDF 严格恢复原编号 | 8.44% | 8.81% | 9.82% |
| 原始 BOM 查料召回率 | 57.58% | 57.74% | 69.05% |
| 原始 BOM 严格恢复原编号 | 53.63% | 53.63% | 65.40% |
| 去掉供应商编号后的 BOM 查料召回率 | 57.41% | 62.82% | 64.23% |

固定缓存下，主测 PDF 封装不符从 1,301 个降到 885 个，另 9 个项目 PDF 查料精确率从 35.13% 升到 50.00%，原始 BOM 得分不变。主测去掉供应商编号后多了 100 行参数估价，原编号正确数没有增加。去掉供应商编号和型号两列时，因收紧晶振条件，主测 F1 从 75.94 降到 75.77。

联网抽测从上一版的 50 个项目各选最多 4 个未查到的 C 编号，去重后 176 个，164 个编号通过软件核对。另查 28 组 BOM 参数和 49 组 PDF 未命中项，8 组触发换词或翻页，本次没有由该步骤单独新增的严格命中。联网结果按查询和来源隔离回放，保留原固定缓存不变。最终主测原始 BOM 的 1,848 行可评项中有 1,276 行通过基本判据，含 44 行仅供估价，572 行没有返回。AI 用 3 个样例验证容值冲突、封装不符及后缀缺失，未计入自动查料成绩。

### 第二轮复跑

在根目录完成下方依赖安装。使用已有的 `eval/results/paired-after.json` 作为上一版的基准。若要换用新样本，请先用上一版生成对应报告，保留相同项目顺序、原生文件及商城缓存。联网抽查只用于公开项目，复跑时命中此前保存的接口结果会复用，若需全新查询请另用输出目录。

```powershell
node eval/run.mjs --paired --out eval/results/v2-main.json
node eval/run.mjs --paired --offset 50 --limit 9 --out eval/results/v2-extra.json
node eval/compare.mjs eval/results/paired-after.json eval/results/v2-main.json eval/results/v2-main.md
node eval/compare.mjs eval/results/holdout-after.json eval/results/v2-extra.json eval/results/v2-extra.md
node eval/live-fill.mjs eval/results/paired-after.json eval/results/live 4
node eval/live-retry.mjs eval/results/paired-after.json eval/results/retry 36
node eval/live-retry.mjs eval/results/v2-main.json eval/results/retry-pdf 50 --pdf
node eval/run.mjs --paired --replay eval/results --out eval/results/v2-live.json
node eval/live-report.mjs
```

联网报告写入 `eval/results/v2-live.md`。可选执行 `node eval/ai-review.mjs --live --out eval/results/ai-recheck.json` 验证 PI 模型，已有结果不可覆盖。重新打包前运行 `npm --prefix apps/desktop run build`，再运行 `node apps/desktop/scripts/build-exe.mjs --release-id r001-t01`，输出在 `apps/desktop/release/import-matching-r001-t01`。历史参数 `--side-by-side` 会写入已有的 V2 目录。

## 第一轮评测记录

### 导入原则

有原生 BOM 时，优先导入带有供应商编号、厂商型号和封装的 CSV 或 TSV。导入保留原字段，查料先核对立创 C 编号，再处理未提供 C 编号的完整型号。查不到指定编号时不会用相似商品顶替。只有标称值的阻容会按品类、单位、封装和可核实的参数筛选。若原型号与标称值冲突且没有指定 C 编号，满足条件的候选会标记为估价，原型号保留。

只有 PDF 时，优先利用原理图组件书签、绘制顺序和位置配对。无相应书签时使用坐标。图中明示的封装优先，同值不同封装分组。对未注明封装的普通贴片阻容，可以在导入框选择 0201、0402、0603、0805 或 1206。自动估算时会参考图中常见规格和器件数量。要逐项核对混用封装或特殊耐压的器件。

### 数据和计分

本轮从嘉立创开源广场新下载 89 个公开项目，与旧样本按 UUID 去重。导出时发现 29 个项目实际包含多块板，另有一个原生 BOM 只有表头。按下载顺序取前 50 个有效项目排查和调优，后 9 个另行复测。这是公开单板项目的工程评测，不能代表全部用户文件，也未做严格盲测。扫描件及其他 EDA 导出的 PDF 需要另测。

- BOM 用嘉立创 EDA 专业版原生导出文件，每行检查位号、数量、取值、封装、供应商编号及已填写的厂商型号。重复位号组按出现顺序核对。另测去掉供应商编号，以及同时去掉厂商型号两种情况，其他列可能仍含料号。
- 纯 PDF 只把原理图交给导入器。以同一板的原生 BOM 为参考，按位号评估标称值、型号和查料。隐藏的型号仍计入分母。参考 BOM 里重复的位号无法唯一对应，从 PDF 评测中排除，详见 JSON 的 `excluded`。
- 两条路径复用桌面端 `quoteInput` 和 `lookupPart`，关闭在线回退。主测使用 3,368 份本地搜索与详情缓存。工具核对项目 UUID、文件与缓存哈希。商城实时试查要求登录，本轮没有衡量在线搜索或价格、库存准确性。
- 基本查料命中要求 C 编号相同、完整厂商型号相同，或被动件的品类、标称值和可核实封装相符，满足其中一项即可。功率、耐压、容差、引脚和焊盘兼容性仍需核对。严格得分只认参考 BOM 原 C 编号。未提供可核对参考的行单独统计。
- 精确率为正确数除以返回数，召回率为正确数除以可评数。F1 为两者的调和平均，以 100 为满分，全部项目合并计数。参考 BOM 中有编号或型号的空贴行仍计入分母。没有返回候选会降低召回率。

### 50 个项目的结果

| 任务 | 通过核对数（前 → 后） | 精确率（前 → 后） | 召回率（前 → 后） | F1（前 → 后） |
|---|---:|---:|---:|---:|
| 原生 BOM 导入字段 | 1,958 → 1,961 | 99.85% → 100.00% | 99.85% → 100.00% | 99.85 → 100.00 |
| 原始 BOM 查料 | 1,076 → 1,064 | 96.07% → 100.00% | 58.23% → 57.58% | 72.51 → 73.08 |
| BOM 隐去供应商编号 | 1,068 → 1,061 | 95.96% → 100.00% | 57.79% → 57.41% | 72.14 → 72.95 |
| BOM 隐去供应商编号及厂商型号 | 1,052 → 1,147 | 77.52% → 97.78% | 56.93% → 62.07% | 65.65 → 75.94 |
| PDF 位号与标称值 | 3,274 → 3,573 | 96.38% → 99.06% | 87.05% → 95.00% | 91.48 → 96.99 |
| PDF 位号与型号 | 472 → 690 | 58.06% → 92.37% | 35.07% → 51.26% | 43.72 → 65.93 |
| PDF 查料 | 1,683 → 2,338 | 45.68% → 61.97% | 32.71% → 45.43% | 38.12 → 52.43 |

原始 BOM 有 1,848 行可评，返回的 1,064 行通过了基本核对，其中 41 行仅为参数估价。784 行没有返回候选。指定 C 编号无缓存、原始参数冲突和空贴均可能导致跳过。按严格原 C 编号计，原始 BOM 恢复率维持在 53.63%，PDF 从 6.61% 升至 8.44%。

PDF 有 5,146 个可评位号。1,301 个位号的候选封装不符，97 个无法确认封装，1,398 个没有候选。单独模拟用户知道常用封装时，每板从参考 BOM 取出现次数最多的一个贴片阻容规格，48 板有可用规格，其余保持自动估算。通过核对的位号升到 2,896 个，精确率为 77.60%，召回率为 56.28%，F1 为 65.24。此实验借用了 BOM 信息，未计入纯 PDF 成绩。

另外 9 个项目中，PDF 查料 F1 从 14.15 升到 27.61，隐藏两列的 BOM 从 55.25 升到 64.85。原始 BOM 查料精确率从 97.66% 升至 99.12%，召回率从 47.17% 降至 42.26%，F1 从 63.61 降至 59.26。查料覆盖率和 PDF 的未标注封装仍有改进空间。

## 本地复跑

在仓库根目录使用 Node.js 22。首次运行执行 `npm install` 和 `npm --prefix apps/desktop install`。配对评测使用本地 `.lcsc-cache`，下载样本与结果分别位于 `eval/data`、`eval/results`，不纳入版本控制。保留现有数据时可以直接运行以下命令。

```powershell
node eval/run.mjs --paired --out eval/results/recheck.json
node eval/run.mjs --paired --offset 50 --limit 9 --out eval/results/recheck-extra.json
node eval/run.mjs --paired --simulate-known-package --out eval/results/recheck-known.json
node eval/compare.mjs eval/results/paired-before.json eval/results/recheck.json eval/results/recheck.md eval/results/recheck-known.json
```

第四个参数为可选的封装模拟结果。每次改变商品缓存或样本后，需对改动前和改动后两个版本使用相同数据重新评测。比较脚本会拒绝哈希不一致的报告。逐项目结果见本地 `eval/results/comparison.md` 与 `eval/results/holdout.md`，JSON 中的 `failures` 可按项目目录、任务、位号和原因筛选。

## 下载新样本

先安装可用的嘉立创 EDA 专业版 CLI（`lceda-pro`），也可通过环境变量 `LCEDA_PRO_BIN` 指定路径。请使用新的输出目录以保留原批次索引。项目列表会变化，网页的单板筛选与实际 EDA 导出结果也可能不同。可用 `--skip-index` 指向已有批次的 `index.json`，补充新项目后用逗号分隔多个数据目录。

```powershell
node tools/oshwhub-download.mjs --count 90 --single-board --max-rows 100 --out eval/data/new-batch
node tools/oshwhub-eda-export.mjs --data eval/data/new-batch
node eval/run.mjs --paired --data eval/data/new-batch --limit 50 --out eval/results/new-batch.json
```

导出工具在独立隐藏会话中打开公开项目，保存 `schematic.pdf`、`bom-eda.tsv` 和 `eda-meta.json`。可评项目不足时评分进程会报告错误。下载的硬件设计受各项目原许可约束。
