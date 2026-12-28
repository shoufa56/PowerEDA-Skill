# 多模型厂商兼容性验证记录

> `#嘉立创EDA AI生态热身赛`  
> **官方 EDA 接入协议**：[命令行客户端 | 嘉立创EDA专业版用户指南](https://prodocs.lceda.cn/cn/api/guide/cli.html)（`lceda-pro` / `easyeda-pro` CLI）

按照赛事要求：**使用同一作品版本和同一组测试样例验证不同大模型厂商**，每家实测通过的厂商均注明模型名称及版本、测试样例、运行命令与预期结果（同一厂商仅计一次）。

> 复现三家共同基线时，请使用提交 `8b1194c`。三组各运行 148 项单测。当前分支已增加至 150 项，尚未按新提交重跑三家测试。[返回首页](../README.md)

## 统一测试基准（同一版本 `v0.10.2` + 同一组测试样例）

> 当前作品版本：`v0.10.2`（测试提交 `8b1194c`）
> 每条已完成记录必须包含：模型厂商 / 模型名称与版本 / Agent 宿主 / 测试日期 / 运行命令 / 样例结果 / 日志与产物摘要（见下方「记录字段」）。**未在 `v0.10.2` 上实测的模型不得填写为通过**。

- **客户端版本**：`JLCEDA Pro 4.1.128.eafc08c8`（半离线模式 `HALF_OFFLINE`）· Node.js ≥ 18（零第三方依赖）
- **统一验证命令**：
  ```bash
  npm test                       # 全量离线单元测试（含 NGspice WASM、ECO 门禁、仿真发板门禁、自由选芯、自适应布局与交付分仓）
  node scripts/run-all-cases.js  # 离线门禁：结构校验 + 隐患板拦截 + HV 口径 + 半桥离线布线自检
  node bin/powereda.js pipeline --spec examples/case1-buck-12v-5v-2a/spec.json --offline --out-dir out/pipeline/bench
  node scripts/run-all-cases.js --live   # 实机 EDA 全流程（Case1+ECO / 2 / 3 / 5 / 6 + export 物理分仓 + --format-validate）
  ```
- **统一通过判定标准**（v0.10.2）
  1. 全部自动化单元测试通过（`npm test`，覆盖计算、立创选型、自定义布线、`.esch2`/`.epcb2` 解析、ECO 规划、焊盘级间距与 18 项专项审查；**含半桥 HV 间距 20.5 / 22 / 23 mil 边界断言**）；
  2. **离线门禁**：`node scripts/run-all-cases.js` 全绿（6 个样例 calc 结构校验 + Case 4 隐患板 ≥ 6 `CRITICAL` + HV 口径一致性 + 半桥离线布线自检 `SW↔Q2.3 ≥ 23mil`）；
  3. **案例 1（12V→5V/2A Buck + ECO 改版 3A）**：原理图 0 错 0 重叠 0 越界；6 区实心覆铜自定义布线 0 飞线 0 DRC 0 锐角 0 叠压；`audit --format-validate` 全 `PASS`（`FMT-01/02` 0 错误）；ECO 原位替换、改版后 0 `CRITICAL` 且 `FMT-01/02` 实机复验全绿（`PowerEDA-C1-202612230828_ECO`，`0 ERROR / 0 REF_DANGLING`）；
  4. **案例 2（5V→12V/0.5A Boost）**：0 飞线 0 DRC 0 锐角 0 叠压，`SW↔FB ≥ 50mil`，0 `CRITICAL`（`PASS_WITH_WARNINGS` 可接受，须逐项列明）；
  5. **案例 3（AC 7.5V→DC 5V 桥式整流 + LDO）**：AC/DC 物理禁铜隔离，0 飞线 0 DRC 0 锐角 0 叠压，全 `PASS`；
  6. **案例 4（隐患 Buck 板对照）**：精准拦截全部预设硬伤（`≥ 6` 项 `CRITICAL`，实测 9 `CRITICAL` + 3 `WARNING`）；
  7. **案例 5（4 层双路 Buck Pro）**：`--strict` 全绿 `PASS`；**export 一次导出 Gerber / BOM / PnP / 3D STEP 且产物完整性核验通过**；
  8. **案例 6（80V/30A 4 层 2oz 半桥 REV4）**：0 飞线 0 DRC 0 锐角 0 叠压、`FMT-01/02` 0 错误；**`PCB-02` 高压区间距 `≥ 23mil` 已实机转绿（`PowerEDA-C6-202612230828` 实测 `minHvClearanceMil = 26.9mil`，`PCB-02 PASS`、`FMT-02 PASS`、`0 DRC`，且 Gerber/BOM/PnP/STEP 4 格式导出全通过）**；`THM-01` 为诚实 `WARNING`（依赖外置散热器前提）。

### 产物与日志记录字段（每条实测记录须留存）

| 字段 | 说明 | 示例 |
|---|---|---|
| `modelVendor` / `modelName` / `modelVersion` | 模型厂商、名称、版本 | `Google` / `Gemini` / `…` |
| `agentHost` | Agent 宿主（Antigravity / Codex CLI / Claude Code …） | `Google Antigravity` |
| `testDate` / `version` | 测试日期与作品版本 | `2026-12-28` / `v0.10.2` |
| `command` | 实际执行的统一命令 | `node scripts/run-all-cases.js --live` |
| `exitCode` / `unitTests` | 退出码、单测通过数 | `0` / `148/148` |
| `cases` | 各案例结果（飞线/DRC/锐角/叠压/format/audit verdict） | 见下表 |
| `logDigest` | 日志与 `out/` 产物 sha256（摘要即可，不提交 `out/` 大目录） | `sha256:…` |

---

## v0.10.2 三厂商实测结果

2026-12-28，三组均使用提交 8b1194c75c7cfbbeb3615fd44b580888dd252633、Node.js 22.22.0 和同一版 EDA 客户端。四条命令退出码均为 0。[查看分组结果与原始文件 SHA-256](v0.10.2-runs.json)。摘要中的时间为 UTC，文件路径相对于各测试副本的 out 目录。

| 厂商 | 模型及推理档位 | 宿主 | 实机时段（北京时间） | 单测 | 离线 | 实机 |
|---|---|---|---|---:|---:|---:|
| Google | Gemini Neon（中） | Google Antigravity | 15:11:31–15:18:35 | 148/148 | 13/13 | 34/34 |
| DeepSeek | DeepSeek-V4.1-Flash 1214（测试者提供）（高） | DeepSeek Harness | 15:25:17–15:32:11 | 148/148 | 13/13 | 34/34 |
| OpenAI | GPT-6.3 Astra（中） | Codex | 15:41:12–15:48:18 | 148/148 | 13/13 | 34/34 |

### 型号依据与人工介入

三份原报告未写模型名，按各自测试目录匹配宿主会话。宿主版本取自本机安装信息。

- Google Antigravity 2.42.0.0 的 17 条生成记录均为 gemini-4-neon，显示为 Gemini Neon (Medium)。报告记录无人工介入。
- DeepSeek Harness 0.3.0.0 会话使用 deepseek-flash，宿主模型列表映射为 DeepSeek-V4.1-Flash。高档由测试者说明，1214 为测试者提供的后缀，宿主未单独显示该版本号。人工介入情况未注明。
- Codex 会话记录为 gpt-6.3-astra，推理档位 medium，宿主版本未记录。CLI 探测超时后调整执行权限，用 --help 确认可用。

### 三组共同结果与修复记录

- Buck 从 2 A 改为 3 A，改版前后及 0.5 A Boost 的 PCB 报告均为零飞线、零 DRC。隐患板均检出 9 项 CRITICAL、3 项 WARNING、2 项 PASS。半桥 PCB-02、FMT-02 均通过。
- 离线 Buck 流水线均返回 PIPELINE_CONDITIONAL_HOLD，安全审查为 BLOCKED，16 项 UNKNOWN。命令执行成功不能作为生产放行依据。
- Buck 改版前后，计算结果列出 1 颗输出电容，实际设计的 C4、C5 各为 22 µF。三组均复现。基线之后已将最低需求量与装配量分开，C4、C5 固定按 2 × 22 µF 计算。修复后的本地回归单独记录在 [交接文档](../HANDOFF.md)，不追溯修改三组原始记录。
- 本轮验证覆盖统一命令的执行与结果复现，未单独评价模型自主设计能力。

## 参赛范围

本轮仅提交 Google、DeepSeek、OpenAI 三家记录。Google Gemini 在 2026-12-21 通过 Antigravity 执行的 v0.5.0 案例 1（含 ECO）至案例 4 仅作历史记录。

## 版本与状态对照

| 项目 | 状态 | 依据 |
|---|---|---|
| 作品基线版本 | `v0.10.2` | `package.json` / `README.md` / `SKILL.md` / `HANDOFF.md` / 本文件已对齐 |
| 离线门禁与 GitHub CI（Node 18/20/22） | ✅ 已通过（`npm test` 全量单测 + 13/13 离线步骤） | `.github/workflows/ci.yml` + `scripts/run-all-cases.js` |
| 全量实机 EDA 验证（`run-all-cases.js --live`） | ✅ `v0.10.2` 本机 34/34 步全绿（含 4 层 Gerber 内容+PTH 镀通孔校验与 `fab_upload / review_pack` 分仓） | `out/verify/run-all-cases-report.json` |
| 实物样机打板与温升实测 | ⏳ 待开展（当前仅完成设计验证级） | `README.md` 三级验证分级表 / `HANDOFF.md` |
| 多模型厂商 `v0.10.2` 复测 | 三家回归通过 | [分组摘要](v0.10.2-runs.json) |
