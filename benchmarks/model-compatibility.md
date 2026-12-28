# 多模型厂商兼容性验证记录

> `#嘉立创EDA AI生态热身赛`  
> **官方 EDA 接入协议**：[命令行客户端 | 嘉立创EDA专业版用户指南](https://prodocs.lceda.cn/cn/api/guide/cli.html)（`lceda-pro` / `easyeda-pro` CLI）

按照赛事要求：**使用同一作品版本和同一组测试样例验证不同大模型厂商**，每家实测通过的厂商均注明模型名称及版本、测试样例、运行命令与预期结果（同一厂商仅计一次）。

## 统一测试基准（同一版本 `v0.10.2` + 同一组测试样例）

> 当前作品版本：`v0.10.2`（分支 `main`）  
> 每条已完成记录必须包含：模型厂商 / 模型名称与版本 / Agent 宿主 / 测试日期 / 运行命令 / 样例结果 / 日志与产物摘要（见下方「记录字段」）。**未在 `v0.10.2` 上实测的模型不得填写为通过**。

- **客户端版本**：`JLCEDA Pro 4.1.128.eafc08c8`（半离线模式 `HALF_OFFLINE`）· Node.js ≥ 18（零第三方依赖）
- **统一验证命令**：
  ```bash
  npm test                       # 全量离线单元测试（含 NGspice WASM、ECO 门禁、仿真发板门禁、自由选芯、自适应布局与交付分仓）
  node scripts/run-all-cases.js  # 离线门禁：结构校验 + 隐患板拦截 + HV 口径 + 半桥离线布线自检
  node bin/powereda.js pipeline --spec examples/case1-buck-12v-5v-2a/spec.json --offline --out-dir out/pipeline/bench
  node scripts/run-all-cases.js --live   # 实机 EDA 全流程（Case1+ECO / 2 / 3 / 5 / 6 + export 物理分仓 + --format-validate）
  ```
- **统一通过判定标准**（`v0.7.0` 口径，相对 `v0.5.0` 的更新已加粗）：
  1. 全部自动化单元测试通过（`npm test`，覆盖计算、立创选型、自定义布线、`.esch2`/`.epcb2` 解析、ECO 规划、焊盘级间距与 18 项专项审查；**含半桥 HV 间距 20.5 / 22 / 23 mil 边界断言**）；
  2. **离线门禁**：`node scripts/run-all-cases.js` 全绿（6 个样例 calc 结构校验 + Case 4 隐患板 ≥ 6 `CRITICAL` + HV 口径一致性 + 半桥离线布线自检 `SW↔Q2.3 ≥ 23mil`）；
  3. **案例 1（12V→5V/2A Buck + ECO 改版 3A）**：原理图 0 错 0 重叠 0 越界；TI EVM 6 区覆铜自定义布线 0 飞线 0 DRC 0 锐角 0 叠压；`audit --format-validate` 全 `PASS`（`FMT-01/02` 0 错误）；ECO 原位替换、改版后 0 `CRITICAL` 且 `FMT-01/02` 实机复验全绿（`PowerEDA-C1-202612230828_ECO`，`0 ERROR / 0 REF_DANGLING`）；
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
| `testDate` / `version` | 测试日期与作品版本 | `2026-12-22` / `v0.7.0` |
| `command` | 实际执行的统一命令 | `node scripts/run-all-cases.js --live` |
| `exitCode` / `unitTests` | 退出码、单测通过数 | `0` / `53/53` |
| `cases` | 各案例结果（飞线/DRC/锐角/叠压/format/audit verdict） | 见下表 |
| `logDigest` | 日志与 `out/` 产物 sha256（摘要即可，不提交 `out/` 大目录） | `sha256:…` |

---

## 已实测通过厂商记录

| 序号 | 模型厂商 | 模型名称与版本 | Agent 宿主 | 测试日期 | 作品版本 | 测试样例通过情况 | 备注 |
|---|---|---|---|---|---|---|---|
| 1 | Google | Gemini（通过 Google Antigravity） | Google Antigravity | 2026-12-21 | `v0.5.0`（历史记录，**待按 `v0.10.2` 复测**） | 案例 1+ECO / 案例 2 / 案例 3 / 案例 4 全部实测通过 | 全程调用嘉立创官方 `lceda-pro` CLI，禁用自动布线，经本机桌面端真图复核。**该记录为 `v0.5.0` 旧基线，按赛事「同一作品版本」要求需在 `v0.10.2` 上重跑并更新日期/结果** |

> 说明：上表是旧版 `v0.5.0` 的历史实测记录，**未在 `v0.10.2` 上复测前不得宣称 `v0.10.2` 已完成某厂商验证**。本轮（`v0.10.2`）尚未新增多模型厂商实测，下表状态如实标注为「待验证」。

---

## 待验证厂商（提交前按同一命令补测并回填，未测不得标记通过）

> 架构天然解耦模型与执行引擎（`SKILL.md` 声明完整 `spec.json` Schema 与标准流程 + `AGENTS.md` 工程铁律 + 零依赖 Node.js 确定性引擎），换用其他模型亦可保持同等工程精度。后续按同一测试命令依次补测并留存完整日志与产物摘要：

- [ ] **OpenAI**：Codex CLI / GPT-5 / o3 — 状态：待验证
- [ ] **Anthropic**：Claude Sonnet / Opus（Claude Code / Antigravity）— 状态：待验证
- [ ] **DeepSeek**：DeepSeek-V3 / DeepSeek-R1（低成本模型验证）— 状态：待验证
- [ ] **阿里云**：通义千问 Qwen-Max / Qwen-Coder（低成本模型验证）— 状态：待验证
- [ ] **智谱 AI**：GLM-4 / GLM-4-Plus — 状态：待验证
- [ ] **Moonshot**：Kimi K2 — 状态：待验证
- [ ] **Google（`v0.10.2` 复测）**：Gemini via Antigravity — 状态：待验证（旧记录为 `v0.5.0`）

---

## 版本与状态对照

| 项目 | 状态 | 依据 |
|---|---|---|
| 作品基线版本 | `v0.10.2` | `package.json` / `README.md` / `SKILL.md` / `HANDOFF.md` / 本文件已对齐 |
| 离线门禁与 GitHub CI（Node 18/20/22） | ✅ 已通过（`npm test` 全量单测 + 13/13 离线步骤） | `.github/workflows/ci.yml` + `scripts/run-all-cases.js` |
| 全量实机 EDA 验证（`run-all-cases.js --live`） | ✅ `v0.10.2` 本机 34/34 步全绿（含 4 层 Gerber 内容+PTH 镀通孔校验与 `fab_upload / review_pack` 分仓） | `out/verify/run-all-cases-report.json` |
| 实物样机打板与温升实测 | ⏳ 待开展（当前仅完成设计验证级） | `README.md` 三级验证分级表 / `HANDOFF.md` |
| 多模型厂商 `v0.10.2` 复测 | ⏳ 待验证 | 本文件，尚无 `v0.10.2` 实测记录 |
