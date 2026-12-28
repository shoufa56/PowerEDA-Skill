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

### 3. 【仿真 P1】Boost 开环纹波超限与嘉立创桌面仿真扩展交叉复核
- Boost 案例按选件仿真仍为 `SIM_FAIL`。2026-12-28 使用内置 NGspice WASM，在 5 V 输入、12 V / 0.5 A 目标、开环稳态最后 16 周期测得全带宽纹波 448.53 mVpp，超过 120 mVpp。规格模式修复前为 301.81 mVpp，修复后为 447.64 mVpp。
- 已修复 Boost 将输出电容总需求向上取整后再除以单颗容量导致的多算问题。C3、C4 为 2 × 10 µF，计算与实机清单仿真均使用有效总容值 16.28 µF 和等效 ESR 5 mΩ。两种模式下，输入电容分别为 8.8 / 9.35 µF，电感直流电阻分别为 80 / 72 mΩ，仍有规格估算与实际选型的差别。
- 单变量诊断以选件模式为基准。最大步长从 20.83 ns 减半为 448.48 mVpp，ESR 从 5 mΩ 减半为 227.84 mVpp。SS34 模型仅将 TT 置零为 376.20 mVpp，仅将 CJO 置零为 520.25 mVpp，同时置零为 19.65 mVpp。结果对二极管动态模型和 ESR 敏感。置零只用于定位，未写入默认模型，不能用于放行。下一步需用有来源的二极管模型和电容参数复核。
- 尚未完成在嘉立创桌面端 NGspice 扩展中独立导入 `*_lceda.cir`、导出 CSV 并用 `simulate --compare-csv` 做双引擎交叉比对的实机记录。

### 4. 【赛事证据 P1】多模型厂商 v0.10.2 统一基准实测
- [三组实测记录](benchmarks/model-compatibility.md)及[日志摘要](benchmarks/v0.10.2-runs.json)已整理。Google、DeepSeek、OpenAI 均通过 148 项单测、13 步离线与 34 步实机回归。DeepSeek 的 1214 后缀由测试者提供。本轮只保留上述三家，基线为 8b1194c。后续修复未重新进行三厂商测试。

### 5. Buck 输出电容与改版标注修复

- 计算器将最低需求 minimumCount 与装配数量 count 分开。两档均需至少 1 颗，模板实际装配 C4、C5 共 2 颗，总标称 44 µF。选型和计算共用器件目录，超出两颗容量或耐压不足时阻止生成。
- 2 A 使用 C45783（0805），3 A 使用 C12891（1206），均为 22 µF / 25 V。按封装与额定耐压估算，有效总容值分别为 41.492 µF 和 42.24 µF，等效 ESR 均估为 4 mΩ。以上为计算值，未做硬件实测。
- 仿真使用选件清单时，2 A、3 A 开环纹波分别为 3.91、5.76 mVpp，两者均存在 SIM-REG-01 稳压偏差警告。2 A 离线流水线仍有 16 项 UNKNOWN，安全审查为 BLOCKED。
- 独立工程 PowerEDA-Buck-Check-20261228160632 已在嘉立创桌面复核。改版前后零飞线、零 DRC、零元件叠压，最小间距 54.5 mil。原理图标题、输入输出说明、电感与纹波随改版更新，仅替换与原模板完全匹配的文本。[查看两版原理图及 PCB](README.md)。
- 本地验证通过 150 项单测和 13 步离线回归。Buck 电容修复后全量实机回归为 34/34。后续改版标注及 Boost 电容修复分别使用独立工程做了实机生成、布线、审查和桌面截图复核。Boost 工程 PowerEDA-Boost-Check-20261228161057 零飞线、零 DRC、零元件叠压，最小间距 55.4 mil。
