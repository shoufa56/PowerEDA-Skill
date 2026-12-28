# PowerEDA-Skill 项目交接与当前状态（`v0.10.2`）

2026-12-28 · 嘉立创 EDA AI 生态热身赛 · AI Agent 赛道 · 作品《PowerEDA：电源设计审查与改版 Skill》

本文件记录当前代码基线 `v0.10.2` 的真实状态、已修复的历史阻断项，以及仍需硬件实测或继续补齐的未闭环事项。所有工程结论严格区分 **设计验证 / 样机验证 / 生产验证** 三级，不将软件/仿真通过冒充实物验收。

| 交接项 | 当前核实状态 |
|---|---|
| 代码基准 | `main` 分支，`package.json` / `README.md` / `SKILL.md` 已统一至 `v0.10.2` |
| 离线 CI 状态 | GitHub Actions（`ubuntu-latest` · Node 18 / 20 / 22）已修复 Linux 大小写目录问题并跑绿 |
| 离线门禁验证 | `npm test`（含 ECO 门禁、仿真接入发板、自由选芯、自适应板框/封装碰撞消解、极性短路预检、交付分仓及 `pipeline` 端到端测试）+ `node scripts/run-all-cases.js`（13/13 离线步骤） |
| 实机与样机状态 | 当前所有案例处于 **设计验证** 阶段；**尚无实物打板、焊接、通电带载及满载温升实测数据** |

---

## 当前演示与复现

- [R7B 视频与复现说明](docs/r7b.md)记录了 80 V / 5 A 外接采样半桥。随原工程 Gerber 审查得到 5 项 CRITICAL、13 项 UNKNOWN，结论为 BLOCKED。下文 R6 为历史版本，请勿混用计数。
- [仿真说明](docs/simulation.md)区分了规格模式、选件模式和桌面 CSV 复核。新版网表直接导出电感支路电流尚待实机复测。
- [三厂商基线](benchmarks/model-compatibility.md)为 148 项单测。当前离线测试为 150 项，尚未重新做三厂商全量复测。

## 一、已闭环的历史 P0 / P1 问题

| 编号 | 历史问题 | 修复内容与落点 |
|---|---|---|
| **已修-1** | REV4B 旧清单缺少 `BOOT_A` 导致 `audit --manifest` 与 `audit --eprj3 --spec` 判定不一致 | `lib/pcb/rules.js` 提供 `withHalfBridgeHvNets`，已在 `auditor.js`、`safety/index.js`、`epcb-parser.js` 统一补齐半桥必查高压网并附回归测试（`test/halfbridge-hv-nets.test.js`） |
| **已修-2** | Linux CI 下 `test/safety.test.js` 大小写目录名导致 `pcbSha256` 缺失失败 | `lib/audit/epcb-parser.js` `locateProjectFiles` 支持大小写无关匹配，`test/safety.test.js` 对齐标准 `pcb`/`sch` 目录，Node 18/20/22 CI 全绿 |
| **已修-3** | `revise` 退出码检查字段与 `reviser.js` 实际返回字段不匹配（有严重错误仍退 0） | `lib/revise/reviser.js` 新增 fail-closed `evaluateEcoGate(eco)` 并补全 `pcbEcoVerification` 指标，`bin/powereda.js` 改用 `evaluateEcoGate` 严格退出码 2 |
| **已修-4** | NGSpice 仿真结果未接入正式发板判定流程 | `lib/safety/index.js` 接入 `SIM-01` 规则并锁定 `simReportSha256`；`lib/safety/release-gate.js` 与 `export --release --require-sim` 强校验防篡改哈希、拓扑一致与 `SIM_FAIL`/`SIM_INCOMPLETE` 硬阻断 |
| **已修-5** | 自由选芯与原理图模板未打通 | `lib/parts/lcsc-selector.js`（`resolveCustomPartSpec`）+ `lib/calc/index.js`（自动同步自定义 IC 额定参数）+ `lib/schematic/topologies.js`（`pinMatcherFor` 动态引脚映射 + 禁用 `C99*`）全拓扑打通 |
| **已修-6** | 布局强依赖预设封装与固定板框，换封装/改板框易碰撞 | `lib/pcb/placer.js` 新增 `estimateFootprintSizeMil` 与 `adaptPlacementPlan`：自定义板框按比例缩放、新增自定义位号按区落位、迭代封装碰撞消解与板边夹紧 |
| **已修-7** | 极性反接、仿真不收敛、悬空过孔等仍需人工改源码 | 新增 `checkPolarityAndBusShorts` / `autoFixPolarityOrientation`、`runNgspiceBatch` Gear 数值收敛回退一次（显式记 WARNING）、`detectDanglingVias` 以及 `lib/pipeline/autopilot.js`（`powereda pipeline` 五阶段有限次自动整改闭环） |
| **已修-8** | 制造文件与工程复核包容易混淆导致误传板厂 | `lib/eda/exporter.js` 新增 `packageFabDelivery` 与 `validateFabUploadDirectory`，物理分仓为 `fab_upload/`（仅 Gerber/BOM/PnP）与 `review_pack/`（3D STEP/报告/签核），并在 `verifyExportedArtifact` 拦截把 `.eprj3` 压缩包（`*-design.zip`）误当 Gerber |

---

## 二、当前仍未闭环的真实问题（接手重点）

### 1. 【硬件 P1】半桥样机打板与实物带载实测（需物理硬件闭环）
- 目前 Buck / Boost / 半桥 REV4 / 外接采样半桥 `PowerEDA-HB-5A-EXT-R6` 均处于 **设计验证** 阶段，尚无实际打板焊接、示波器实测纹波/死区与红外热像温升数据。
- **严禁在无实测数据前宣称“30A 连续实测通过”或“可直接量产”**。

### 2. 【安全 P0】半桥（REV4 / 外接采样 R6）独立安全审查仍为 `BLOCKED`
- `PowerEDA-HB-5A-EXT-R6`（`examples/case6-halfbridge-80v-30a-eg2106/spec-external.json`）：
  - `audit` 达成 0 飞线 / 0 DRC / 0 锐角 / 0 叠压（50.7 mil）与高压间距 25 mil PASS，但检出 1 项 `PCB-01`（VBUS/SW 实测干线 60 mil 低于当前计算规则 100 mil）与 `HB-02`/`THM-01` WARNING；
  - `safety-audit` 仍存在 **6 CRITICAL + 13 UNKNOWN**（缺板载熔断器与硬件过流切断、电解电容纹波与寿命证据、绝缘协调与散热边界参数），处于 `BLOCKED`。
- 若需推动半桥进入样机/生产放行，须先在硬件架构上补齐熔断/过流保护、电解电容低 ESR 并联选型及完整 `--safety-profile` 叠层与散热器实测参数，严禁填假值绕过 `UNKNOWN`。

### 3. 【仿真 P1】Boost 开环模型已校准（`v1.2`）并完成嘉立创桌面扩展实机交叉复核
- 定位根因：原 `448.53 mVpp` 全带宽尖峰由两项模型失真叠加导致——① `DIODE_SS34` 对多数载流子肖特基二极管误填了 PN 结渡越时间 `TT=15n`；② `SW_PWR` 为 NGspice 两态电压控制开关（`swload.c` 仅在 `Ron`/`Roff` 间切换，负 `Vh` 并不产生平滑过渡），在 `0 nH` 理想零电感回路下阶跃开关对真实结电容 `CJO=180p` 形成非物理电容短路脉冲（仅修 `TT=0`、保留 `0 nH` 时仍为 `205.72 mVpp`）。
- 校准方案（保留 `120 mVpp` 原验收标准、保留真实结电容 `CJO=180p` 与等效 `ESR=5 mΩ`，绝不通过置零 `CJO` 放水）：
  - `lib/sim/model-library.js`（`powereda-spice-models/v1.2`）：`DIODE_SS34` 按肖特基多数载流子器件物理修正 `TT=0`（保留 `IS=2.5e-5, RS=0.055, N=1.08, BV=40, CJO=180p, VJ=0.45, M=0.42`）；`SW_POWER_IDEAL` 明确标注为 NGspice 两态行为开关；
  - `lib/sim/netlist-generator.js`：恢复标准两态开关参数（默认 `Vh=0.2`，移除无平滑作用的 `Vh=-2.0`），在低边开关源极接地支路串联 **`L_SW_PKG = 2 nH`（SOT-23-6 封装/接地回路电感工程估算参数，非实测值）**，不阻断电感经二极管续流。电感灵敏度对照：`0 nH → 205.72 mVpp`、`1 nH → 29.99 mVpp`、`2 nH → 24.71 mVpp`、`4 nH → 21.85 mVpp`。
- 校准后实测（内置 NGspice WASM，5 V → 12 V / 0.5 A，1.2 MHz，2 × 10 µF 有效 16.28 µF / 5 mΩ ESR）：
  - 标称满载纹波由 `448.53 mVpp` 收敛至 **`24.71 mVpp`**（选件模式 `SIM_PASS`，与解析理论 `ΔV_C(15.4 mV) + ΔV_ESR(7.3 mV) ≈ 22.7 mVpp` 高度一致；规格模式 `DCR=80 mΩ` 为 `24.64 mVpp`）；选件模式 4 角点扫频全带宽纹波 `21.93–25.35 mVpp`（`min_full` 呈正常开环稳压偏低 `SIM_WARNING`）；
  - 负向失效边界验证：保持 `120 mVpp` 标准不变，高 ESR（`100 mΩ` → `417.57 mVpp`）与欠容输出电容（`1.5 µF` → `170.85 mVpp`）仍严格触发 `SIM_FAIL` / `SIM-RIP-01`；Buck 2A / 3A 选件模式仿真结果零回归（`3.91 / 5.77 mVpp`）。
- 嘉立创桌面扩展实机交叉复核（2026-12-28，JLCEDA Pro V4.1.128 + 官方 `NGspice 仿真 v1.11.2`）：
  - 在桌面端扩展导入 `boost_nominal_lceda.cir` 独立求解并导出 CSV（`6,196` 采样点），与 PowerEDA 内置 NGspice 46 WASM 的时间、输出电压和开关节点电压逐点一致（`maxDt = 0`、`maxDvout = 0`、`maxDsw = 0`：`Vout = 11.63247 V`、纹波 `24.64 mVpp`、`Vsw_peak = 12.02859 V`、由 `R_DCR` 换算电感峰值 `1.46285 A`）；
  - 同时发现原 `lcedaDeck` 未写入 `.save <signals>` 导致桌面扩展默认只导出节点电压而缺失 `i(L1)`（`l1#branch`）使 `--compare-csv` 报 `LCEDA_CSV_MISSING_OR_DUPLICATE_SIGNAL`，已在 `lib/sim/netlist-generator.js` 的 `compileDeck` 中补齐 `.save ${signals.join(' ')}`。

### 4. 【赛事证据 P1】多模型厂商 v0.10.2 统一基准实测
- [三组实测记录](benchmarks/model-compatibility.md)及[日志摘要](benchmarks/v0.10.2-runs.json)已整理。Google、DeepSeek、OpenAI 均通过 148 项单测、13 步离线与 34 步实机回归。DeepSeek 的 1214 后缀由测试者提供。本轮只保留上述三家，基线为 8b1194c。后续修复未重新进行三厂商测试。

### 5. Buck 输出电容与改版标注修复

- 计算器将最低需求 minimumCount 与装配数量 count 分开。两档均需至少 1 颗，模板实际装配 C4、C5 共 2 颗，总标称 44 µF。选型和计算共用器件目录，超出两颗容量或耐压不足时阻止生成。
- 2 A 使用 C45783（0805），3 A 使用 C12891（1206），均为 22 µF / 25 V。按封装与额定耐压估算，有效总容值分别为 41.492 µF 和 42.24 µF，等效 ESR 均估为 4 mΩ。以上为计算值，未做硬件实测。
- 仿真使用选件清单时，2 A、3 A 开环纹波分别为 3.91、5.76 mVpp，两者均存在 SIM-REG-01 稳压偏差警告。2 A 离线流水线仍有 16 项 UNKNOWN，安全审查为 BLOCKED。
- 独立工程 PowerEDA-Buck-Check-20261228160632 已在嘉立创桌面复核。改版前后零飞线、零 DRC、零元件叠压，最小间距 54.5 mil。原理图标题、输入输出说明、电感与纹波随改版更新，仅替换与原模板完全匹配的文本。[查看两版原理图及 PCB](README.md)。
- 本地验证通过 150 项单测和 13 步离线回归。Buck 电容修复后全量实机回归为 34/34。后续改版标注及 Boost 电容修复分别使用独立工程做了实机生成、布线、审查和桌面截图复核。Boost 工程 PowerEDA-Boost-Check-20261228161057 零飞线、零 DRC、零元件叠压，最小间距 55.4 mil。
