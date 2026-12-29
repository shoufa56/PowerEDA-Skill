---
name: powereda-skill
description: >-
  面向电源硬件工程师的嘉立创 EDA 专业版（官方命令行客户端 lceda-pro / easyeda-pro CLI）
  AI 辅助设计、离线仿真、专项裕量审查与增量改版（ECO）Skill。支持 Buck、四层双路 Buck Pro、Boost、LDO、
  单相桥式整流滤波及 80V/30A 目标规格四层半桥驱动（含 80V/5A 外接采样变体）等拓扑的需求对齐、工程参数计算、
  自由选芯与动态引脚映射、Buck / Boost / 半桥离线 NGspice 仿真与自动收敛回退、立创商城正规封装选型（拒绝 C99 伪编号）、
  规范 .eprj3 原理图生成（含极性反接与母线短路预检）、自适应板框/封装碰撞消解与零锐角自定义 PCB 布线（禁用 EDA 自动布线）、
  18+ 项 .epcb2 专项审查与联动仿真的 5 态安全放行门禁、fab_upload / review_pack 物理分仓制造交付、ECO 增量改版及 pipeline 一键闭环。
  Trigger on: "电源设计", "Buck", "Boost", "LDO", "整流", "半桥", "EG2106",
  "电源审查", "电源改版", "PowerEDA", "电源仿真", "NGspice", "降额检查", "电源PCB", "开关电源".
---

# PowerEDA-Skill：电源设计、仿真审查与增量改版 Agent Skill

> `#嘉立创EDA AI生态热身赛` · 版本 `v0.10.2`  
> **官方 EDA 接入协议来源**：基于嘉立创官方内置命令行客户端 [命令行客户端 | 嘉立创EDA专业版用户指南](https://prodocs.lceda.cn/cn/api/guide/cli.html)（`lceda-pro` / `easyeda-pro` CLI，V4.1.70+，推荐 V4.1.120+；零第三方 `.eext` 插件与外部 MCP）。

> **三级验证定位**：本 Skill 输出的 0 DRC / 0 格式错 / 离线仿真通过均属于 **设计验证**，不等同于 **样机验证**（实物打板焊接与满载温升实测）或 **生产验证**（安规认证、保护闭环与完整签核）。回复用户时须如实区分三者边界。

本 Skill 用于指导任意主流大模型 / Agent 宿主（Antigravity、Codex、Claude Code、Cursor、Trae、QoderWork 等）调用 `PowerEDA-Skill` 工具链与嘉立创 EDA 专业版官方 CLI，完成从自然语言电源需求到可打样 `.eprj3` 工程的设计、审查与改版闭环。

---

## 强制工程原则（执行前必读）

1. **只用立创商城正规 C 编号与实体封装**：严禁使用 `C99xxxxxxx` 社区伪编号或无封装符号。所有器件须经 `lib/parts/lcsc-selector.js` 校验 `supplierId`、`symbolUuid`、`footprintUuid`；内置精选库精度不足（如非常规输出电压分压误差 `> 1%`）时，自动实时调用 `eda.lib_Device.search` 检索立创商城正规现货器件。
2. **规范正交真连线原理图与极性/短路自动预检**：通过 `lib/schematic/wire-router.js` 与 `sch_PrimitiveWire.create` 绘制紧凑正交功率母线、底部公共 GND 母线、局部 `EN` 上拉、标准 T 型节点圆点、虚线圆角分区框与 Design Notes 摘要栏；内置 `checkPolarityAndBusShorts` 自动拦截电解电容/TVS 极性反接与同网母线短路，并在生成后执行网表完整性校验。
3. **禁止调用嘉立创自动布线（`pcb_Document.autoRouting`）与自动布局**：电源 PCB 必须走 `node bin/powereda.js route`（支持 `--headless` 静默复现与 `--live-ui [--preview-3d]` 桌面端实时可视化绘制），显式保证：
- **原生 `PCB_Drc` 规范化规则写入**：自动创建全不透明（`alpha: 255`）电源与信号网络类，并在嘉立创 EDA 原生规则矩阵中写入分级线宽、安全线距（Power ≥ 12mil、AC ≥ 20mil、SW↔FB ≥ 50mil、板边 ≥ 20mil、**高压半桥 `PowerEDA_Clr_HV` ≥ 23mil（走线↔走线 / 走线↔SMD 焊盘 / SMD↔SMD / TH 焊盘 / 过孔 / 铺铜全部导电格统一 23mil，不做整类 6mil 放宽；同器件引脚 pitch 仅在布线器与 `.epcb2` 解析器的 3mil 局部逃逸带内按封装身份豁免）**）及 **`device2device = 0.508mm (20mil)` 器件实体防叠压 DRC**；高压阈值由 `lib/pcb/rules.js` 的 `getClearancePolicy()` 单一口径驱动，HV/自举低电位差配对由 `isHvClearancePair()` 共享给布线（`grid-router.js`）与 `.epcb2` 统计（`epcb-parser.js`），calc / PCB_Drc / `PCB-02` 审计 / 布线四处一致；
   - **零锐角 / 135° 倒角 / 90° 垂直 T 接确定性布线**：强制启用 `strictNoAcute` 路由、轴向正交进出焊盘、90° 垂直主干 T 接与精确中心 GND 打孔，确保 **`PCB-03` 实测 0 锐角拐点、0 锐角 T 接、0 非 45° 歪斜线头**；
   - **自适应封装/板框碰撞消解 + 紧凑模块化布局 + 多区实心覆铜岛**：支持 `spec.boardOutlineMil` 自定义板框缩放、封装包络尺寸推断与迭代碰撞消解；配 `R=2.0mm` 圆角板框 + 4 颗对称 M3 安装孔；顶层按优先级灌注功率铜皮岛 + 整板 `GND_TOP_POUR`，2 层板底层整板实心 `GND`（整流板交流初级侧强制物理禁铜隔离），4 层板自动生成 `IN1_GND` 完整参考地平面 + `IN2_PWR` 倒角互不重叠电源铜岛；
   - **远端凯尔文反馈取样 + 散热与屏蔽过孔阵**：`R2` 反馈采样严格取自最末级输出滤波电容（远离电感 `L1`）；配贴身散热过孔阵、高电流电容双 GND 回流过孔与沿板边均匀 GND 屏蔽缝合过孔（Via Fence）。
4. **先算再画，画完必审，Fail-Closed 且「ERC/DRC 0 报错 ≠ 可直接打板」**：所有 CLI 命令内置共享规格校验（`validatePowerSpec`）与**机器可执行退出码门槛（未过门禁自动返回退出码 `2`）**；每个工程生成后必须运行 `audit` 解析真实落盘 `.esch2`/`.epcb2`（含 `FMT-01` 悬空铺铜检查、`BOM-01`、`MAG-01`、`CAP-01`、`OVP-01/02`、`UVLO-01`、`LDO-01`、`PCB-01/02/03`、`DFM-01`、`EMI-01/02/03`、`GND-01`、`HB-01~04`、`EDA-01`，**缺失器件额定值一律 fail-closed 判待核验/告警，严禁静默 PASS**），并标注每项指标的数据来源（`实测(.epcb2)` / `实测(EDA DRC)` / `计算推算` / `有条件估算`）与按拓扑动态生成的「发板前人工必核 6 项重点清单」。
5. **增量改版锁定未受影响约束**：需求变更（如电流 `2A→3A` 或输出电压 `5V→3.3V`）必须调用 `revise`，在原 `.eprj3` 上精准替换受影响器件（自动引脚微桥接、同步刷新原理图参数与标题栏）、联动重布并输出改版前后量化对比。
6. **尊重用户桌面窗口**：严禁关闭或覆盖 `origin === "user"` 的已打开工程窗口；新建验证工程使用独立命名。

---

## Phase 0：需求深度反问对齐（Grill-Me 思路，动手前必做，严禁未问清就默认选片）

当用户用自然语言提出电源设计需求（如「帮我画个降压电源板」）而未提供完整 `spec.json` 与明确器件清单时，**严禁一上来就套死单一默认芯片或盲猜关键安全参数**。采用 **`grill-me` 决策树反问思路**，沿着关键工程分支由粗到细追问用户（每轮聚焦 1~3 个当前最决定架构的未决问题，并给出工程利弊分析），直到完全搞清「用户到底要做什么」并达成共识后，才生成 `spec.json` 进入计算与画图：

> **唯一可跳过反问的例外**：用户已经直接给出完整 `spec.json` 与指定器件，或明确表示「不用问了，直接按你的经验出默认方案」（此时仍须在输出最前面显式列出全部假设与降额前提供核对）。

### 反问决策树（按顺序逐层收敛）

1. **第一层：先搞清应用场景 + 电压与电流大小（决定拓扑与功率等级）**
   - **要给什么供电 / 做什么用**？负载是数字 MCU、模拟低噪电路、大电流感性负载（电机/继电器）还是电池充电？
   - **输入边界**：输入源类型（直流适配器 / 锂电池 / 工业母线 / 交流变压器？），最小 / 标称 / 最大输入电压是多少？是否有热插拔浪涌或反接风险？
   - **输出边界**：需要几路输出？每路的目标电压、**连续工作电流**与**峰值电流**分别是多少？对输出纹波/噪声有无硬指标？
   - **散热与工艺边界**：最高环境温度、自然对流还是风冷/外置散热器？2 层 1oz 经济板还是 4 层 1oz/2oz 工业板？手焊还是立创 SMT 贴片？

2. **第二层：再问用户想用的芯片或关键器件（结合立创商城说明手册定型，未指定时绝不直接硬套默认）**
   - **先直接问用户**：「主控芯片、MOSFET 或关键器件你有没有自己想用的型号或立创 `C` 编号？」
   - **分支 A — 用户有指定芯片/器件**：
     - 通过立创商城库检索正规料号（拦截 `C99` 伪编号、无封装与作废料号），调取其**立创商城说明手册（Datasheet）**；
     - 对照手册核对 `Vin_max`（需 `≥ 1.25×Vin_max` 裕量）、`Iout_max`/`Isw_max`、`fsw`、`Vref`、`EN/UVLO` 阈值、引脚定义及必需外围（`BST` / `COMP` / `SS` / `RT` / 外置续流管）；
     - 若手册额定应力不满足用户前面给出的电压电流工况，**立即预警并说明风险**，建议换型或调整规格。
   - **分支 B — 用户没有指定芯片**：
     - **不要直接硬塞单一默认芯片**！必须先根据第一层问清的**电压/电流大小、封装易焊性、立创基础/扩展库成本与效率需求**，筛选出 **2~3 颗匹配该电压电流档位的立创商城正规候选芯片**；
     - 向用户展示候选对比（`C` 编号、耐压/电流裕量、封装、基础/扩展库、**立创商城 Datasheet 手册链接**与优缺点取舍），请用户拍板后再依据对应说明手册回填 `vref / fswKHz / icAbsMaxV / thetaJA` 等真实参数。

3. **第三层：收敛保护、接口与高压/大功率安全红线**
   - 是否需要输入防反接（P-MOSFET）、过压 TVS、硬件 UVLO、辅助低噪 LDO 或上电指示灯？
   - 输入/输出端子类型（XT60 / KF301 / XH2.54 / Type-C）与测试点/安装孔要求？
   - 凡涉及 `> 48V` 高压母线、`≥ 10A` 大电流、AC 交流整流或高压差 LDO，必须在动手前与用户对齐爬电距离、隔离禁铜区、死区互锁时间与散热装配闭环。

4. **锁定规格再动手**：全部关键分支达成共识后，写入规范 `spec.json` 与确认后的器件清单，再按下方标准工作流依次执行 `detect → calc → generate → route → audit --format-validate → export → 桌面端真图复核`。

---

## `spec.json` 完整字段规范（防跨模型猜错字段）

将对齐后的电源需求写入 `spec.json` 时，严格遵循以下字段名：

| 字段 | 适用拓扑 | 必填 | 单位 / 含义 | 示例 |
|---|---|---|---|---|
| `topology` | 全部 | ✅ | `"buck"` \| `"boost"` \| `"rectifier"` \| `"ldo"` \| `"halfbridge"` | `"halfbridge"` |
| `name` | 全部 | 可选 | 工程默认名称前缀 | `"PowerEDA-HalfBridge-80V30A-REV4"` |
| `layers` / `copperOz` | `buck`, `halfbridge` | 可选 | PCB 层数（`2` 或 `4`，4 层自动生成 `IN1_GND` + `IN2_PWR` 内电层）与铜厚（oz） | `4` / `2` |
| `reversePolarityMosfet` | `buck` | 可选 | 启用主动 P-MOSFET 防反接驱动（`AOD4185` + `BZT52C12` 12V 稳压管 + `100kΩ`） | `true` |
| `uvloDivider` / `powerLed` | `buck` | 可选 | 启用硬件 UVLO 使能分压（`R1/R5`）与输出电源状态指示灯 | `true` / `true` |
| `postLdoVout` / `postLdoIout` | `buck` | 可选 | 级联后级低噪 LDO（如 `3.3V / 0.3A` `AMS1117-3.3` + 独立 `XH2.54` 端子；须明确 `postLdoIout` 否则 `LDO-01` 判待核验） | `3.3` / `0.3` |
| `vbusMin` / `vbusNom` / `vbusMax` | `halfbridge` | ✅ | 半桥高压直流母线最小 / 标称 / 最大电压（V） | `48` / `80` / `84` |
| `vccDrive` / `deadTimeMinNs` | `halfbridge` | 可选 | 驱动供电电压（V，默认 `12`）与 MCU 死区保护要求（ns，默认 `600`） | `12` / `600` |
| `vinMin` / `vinNom` / `vinMax` | `buck`, `boost`, `ldo` | ✅ | 输入电压最小 / 标称 / 最大（V） | `10.5` / `12.0` / `15.0` |
| `vout` | `buck`, `boost`, `ldo` | ✅ | 目标直流输出电压（V） | `5.0` |
| `iout` | 全部 | ✅ | 额定最大输出电流（A） | `2.0` |
| `fswKHz` | `buck`, `boost` | 建议 | 开关频率（kHz），Buck 默认 `400`、Boost 默认 `1200` | `400` |
| `vref` | `buck`, `boost` | 建议 | 主控反馈基准电压（V），TPS54302=`0.596`、MT3608=`0.6` | `0.596` |
| `vRippleMaxMv` | `buck`, `boost` | 可选 | 目标输出纹波上限（mV） | `50` |
| `vacRmsMin` / `vacRmsNom` / `vacRmsMax` | `rectifier` | ✅ | 交流输入有效值（Vrms） | `6.8` / `7.5` / `8.2` |
| `lineFreqHz` | `rectifier` | 可选 | 交流工频（Hz），默认 `50` | `50` |
| `regulatedVout` | `rectifier` | ✅ | 后级 LDO 稳压输出（V），如 `5.0` 或 `3.3` | `5.0` |
| `taMaxC` / `icAbsMaxV` / `thetaJA` | 全部 | 可选 | 最高环境温度（°C）/ 芯片耐压上限（V）/ 热阻（°C/W） | `50` / `28` / `52` |
| `ic` / `mosfet` / `postLdoIc` | 全部 | 可选 | 自由选芯配置（支持字符串或 `{ supplierId, name, footprint, ratings, pinMap, hasBootstrap, hasEnable }`，严禁 `C99*`） | `{ "supplierId": "C14259", "name": "MP2359DJ-LF-Z", "pinMap": { "SW": "6" } }` |
| `boardOutlineMil` / `maxBoardSizeMm` | 全部 | 可选 | 自定义板框 `{ width, height }`（mil）与用户尺寸硬上限（mm，如 `100` 或 `{ width: 100, height: 100 }`，自动扩板严禁突破上限） | `{ "width": 3200, "height": 1800 }` / `100` |
| `terminalStyle` / `externalSense` | `halfbridge` | 可选 | 半桥端子类型（`"T44001"`）与外接电流采样变体（`true`） | `"T44001"` / `true` |

### 6 种拓扑最简模板

```json
// 1) Buck (12V -> 5V / 2A)
{ "topology": "buck", "vinMin": 10.5, "vinNom": 12, "vinMax": 15, "vout": 5, "iout": 2, "fswKHz": 400, "vref": 0.596 }

// 2) Boost (5V -> 12V / 0.5A)
{ "topology": "boost", "vinMin": 4.5, "vinNom": 5, "vinMax": 5.5, "vout": 12, "iout": 0.5, "fswKHz": 1200, "vref": 0.6 }

// 3) Rectifier + LDO (AC 7.5Vrms -> DC 5V / 0.25A)
{ "topology": "rectifier", "vacRmsMin": 6.8, "vacRmsNom": 7.5, "vacRmsMax": 8.2, "lineFreqHz": 50, "regulatedVout": 5, "iout": 0.25 }

// 4) LDO (5V -> 3.3V / 0.5A)
{ "topology": "ldo", "vinMin": 4.5, "vinNom": 5, "vinMax": 5.5, "vout": 3.3, "iout": 0.5 }

// 5) 4-Layer Dual-Rail Buck Pro (12V -> 5V/2.5A + P-MOS Reverse-Polarity + UVLO + 3.3V/0.3A Post-LDO)
{ "topology": "buck", "vinMin": 10.5, "vinNom": 12, "vinMax": 15, "vout": 5, "iout": 2.5, "fswKHz": 400, "vref": 0.596, "layers": 4, "reversePolarityMosfet": true, "uvloDivider": true, "powerLed": true, "postLdoVout": 3.3, "postLdoIout": 0.3 }

// 6) 4-Layer 2oz Target-Spec Half-Bridge Driver (80V / 30A EG2106 + Dual 150V/100A MOSFETs)
{ "topology": "halfbridge", "vbusMin": 48, "vbusNom": 80, "vbusMax": 84, "iout": 30, "fswKHz": 25, "vccDrive": 12, "layers": 4, "copperOz": 2, "taMaxC": 50 }
```

---

## 标准工作流与命令

所有命令在仓库根目录执行（需 Node.js >= 18、已安装嘉立创 EDA 专业版 `lceda-pro` V4.1.70+，推荐 V4.1.120+；自动安装指引见 [`INSTALL_FOR_AI.md`](./INSTALL_FOR_AI.md)）：

### 1. 主机嘉立创 CLI 检测/下载连接与芯片检索（Phase 0 与首步必跑）
```bash
# 探测本机嘉立创 EDA CLI 环境；若已安装但桥接未启动，--connect 会自动唤起连接并复测
node bin/powereda.js detect --connect

# 若主机未安装（status=NOT_INSTALLED）或版本低于 4.1.70（VERSION_TOO_OLD），经用户确认后可一键打开官方下载页
node bin/powereda.js detect --open-download --allow-fail

# 检索用户指定芯片或按电压电流档位筛选正规候选（自动拦截 C99/无封装/作废，返回 C 编号、封装、基础/扩展库与立创 Datasheet 手册链接）
node bin/powereda.js lookup --query TPS54302 --limit 5
node bin/powereda.js lookup --query C311983
```
**前置连接判定规则（执行实机 `generate / route / export / revise` 前必须遵守）**：
- `status === "READY"`：CLI 已安装且桥接已连通，直接进入后续实机流程；
- `status === "INSTALLED_NOT_CONNECTED"`：先带 `--connect` 自动拉起桥接并确认转绿；若仍未连通，提示用户手动启动嘉立创 EDA 专业版并登录；
- `status === "NOT_INSTALLED"` 或 `"VERSION_TOO_OLD"`：
  1. 明确告知用户主机未检测到嘉立创 EDA 专业版 CLI（或版本低于 `4.1.70`），附上官方下载页 `https://lceda.cn/page/download`（海外版 `https://easyeda.com/page/download`）与 CLI 文档 `https://prodocs.lceda.cn/cn/api/guide/cli.html`；
  2. 征得用户同意后可运行 `node bin/powereda.js detect --open-download --allow-fail` 打开官方下载页；若用户已装在自定义路径，引导设置环境变量 `LCEDA_CLI`；
  3. 用户完成安装并登录后，重新执行 `node bin/powereda.js detect --connect` 验收连通后再开始画板；
  4. **等待下载安装期间，仍可先执行离线 `calc`、`simulate`（内置 NGspice 46 WASM）与 `audit --fixture` / `safety-audit --fixture`，不阻塞前期设计评估。**

Phase 0 选片时用 `lookup` 拉取真实立创料号与说明手册链接核对参数后再进入计算。

### 2. 电源工程计算书（无需启动 EDA）
```bash
node bin/powereda.js calc --spec <spec.json> --out out/calc.json --md out/calc.md
```
检查输出中的电感峰值/饱和电流、电容耐压与 DC-Bias、E96 反馈分压、过压 TVS、热结温与 IPC-2152 线宽约束；若存在 `CRITICAL` 风险（例如高压差 LDO 烧板），先向用户预警或建议改用 Buck 拓扑。

### 2.1 电路仿真与改版复核

用户只要求仿真时，直接用 Node.js 和仓库里的 NGspice 46 WASM，无需启动 EDA、检索器件或另装软件。支持 Buck、Boost、半桥。按当前输入选一条命令。

```bash
# 设计前估算
node bin/powereda.js simulate --spec <spec.json> --out-dir out/sim/estimate
# 选型或改版后复核
node bin/powereda.js simulate --manifest <manifest.json> --sweep --out-dir out/sim/review
```

已有工程时优先用最新的 PowerEDA 清单。改版前后用不同目录，核对 `operatingPoint` 的电感、电阻、电容及来源。给用户提供 `simulation.md` 和 `*.html` 波形路径，分别报告执行状态和电气结论。未完成求解时保留 `SIM_INCOMPLETE`。开环模型不能替代闭环验证或实板验收。嘉立创扩展复核和 CSV 导入见 [仿真说明](./docs/simulation.md)。

### 3. 立创真实封装选型 + 规范 `.eprj3` 原理图生成
```bash
node bin/powereda.js generate --spec <spec.json> --name <ProjectName> --out-dir out/proj --headless
```
核验返回 JSON：`wireErrors` 必须为 `[]`、`overlapCount === 0`、`drcErrorCount === 0`、`outOfSheetCount === 0`。

### 4. 电源约束自定义 PCB 布局与零锐角确定性布线（禁用自动布线）
```bash
# 后台静默模式（适合批量脚本与一键复现）
node bin/powereda.js route --manifest out/proj/<ProjectName>_manifest.json --headless

# 桌面端实时可视化模式（直接在嘉立创专业版可见窗口中实时绘制并保留窗口供 2D/3D 查验）
node bin/powereda.js route --manifest out/proj/<ProjectName>_manifest.json --live-ui --preview-3d
```
核验返回 JSON：`failedConnections` 为 `[]`、`edaVerification.ratlinesTotal === 0`、`edaVerification.drcCount === 0`、`bodyClearanceVerification.collisionCount === 0`、`routingQuality.totalAcute === 0`。

### 5. 三层电源专项审查体系与桌面端真图复核

PowerEDA 提供三层递进式审查（由浅入深，均遵循 Fail-Closed 原则，缺失关键参数严禁静默 PASS）：
- **L1 基础工程与工艺审查（`audit --format-validate`，每次设计/改版默认必跑）**：18+ 项裕量、过压、UVLO/LDO、条件热估算、焊盘级间距（`PCB-02`）、零锐角（`PCB-03`）、实体 BBox 零叠压（`DFM-01`）与官方格式校验（`FMT-02`）；
- **L2 打板前安全与安规放行审查（`safety-audit`，高压/大电流/发板前强烈建议）**：SAFE-01~14 绝缘爬电协调、单点故障 FMEA、多工况热矩阵、过孔载流、EMI 回流、Gerber 钻孔/缺层核验与首板测试计划（严格 5 态门禁 `PASS / WARNING / CRITICAL / UNKNOWN / N/A`，存在 `CRITICAL` 或 `UNKNOWN` 即输出 `BLOCKED` 并返回退出码 `2`）；
- **L3 独立只读 PCB 布线拓扑评审（`routing-review`，四层板或手改 PCB 复查推荐）**：20 项加权电力电子布线检查（功率热环路、栅极驱动、Kelvin 采样、开关节点、5 类地平面完整度与 Gerber 特征配准）。

```bash
# 审查刚生成的工程（自动解析真实落盘 .epcb2 铜皮、走线角度 PCB-03 与器件实体 BBox，并附带发板前人工复核清单；加 --format-validate 联动官方格式校验 FMT-02）
node bin/powereda.js audit --manifest out/proj/<ProjectName>_manifest.json --format-validate --md out/proj/audit.md

# 独立审查已支持电源拓扑的 .eprj3 工程（自动直读 .esch2 + .epcb2 提取 BOM、C编号、封装、走线角度与铜皮！）
node bin/powereda.js audit --eprj3 <path/to/any-power-board.eprj3> --spec <spec.json> --format-validate --md out/audit.md

# 从本机嘉立创桌面端导出 2200px 真实原理图 PNG + PCB 真画布 PNG + 实体叠压统计
node scripts/desktop-capture.js <path/to/board.eprj3> out/desktop board

# 运行隐患板对照案例
node bin/powereda.js audit --fixture examples/case4-flawed-board-audit/flawed_buck.json

# 运行独立打板前安全审查（Pre-Fabrication Safety Review：SAFE-01~14 绝缘协调与 FMEA + 器件应力 + 多工况热矩阵 + 过孔载流 + EMI 回流 + Gerber 制造复核 + 首板测试计划）
# 严格 5 态放行门禁（PASS / WARNING / CRITICAL / UNKNOWN / N/A），CRITICAL 或 UNKNOWN 自动返回退出码 2 禁止放行
node bin/powereda.js safety-audit --manifest out/proj/<ProjectName>_manifest.json --safety-profile safety.json --gerber out/proj/manufacturing/<ProjectName>_Gerber.zip --md out/proj/safety_report.md
node bin/powereda.js safety-audit --fixture examples/case7-safety-flawed-boards/flawed_hv_insulation_and_protection.json

# 运行独立只读 PCB 布线质量与电力电子拓扑分析（v0.9.0：20 项加权检查、独立三态 verdict ANALYSIS_PASS/BLOCKED/INCOMPLETE、功率回路/栅极驱动/Kelvin 采样/开关节点/5 类地平面/Gerber 特征配准）
node bin/powereda.js routing-review --eprj3 <path/to/board.eprj3> --spec <spec.json> --gerber <optional_Gerber.zip> --min-clearance-mil 6 --out out/routing_review.json --md out/routing_review.md
```

### 6. 一键导出制造文件（`fab_upload/` 与 `review_pack/` 物理分仓 + 仿真联动正式签核）
```bash
# 普通工程调试导出（输出 exportMode: "DEBUG_ONLY"，自动拆分为 fab_upload/ 与 review_pack/，并拦截 *-design.zip 误当 Gerber）
node bin/powereda.js export --manifest out/proj/<ProjectName>_manifest.json --out-dir out/proj/manufacturing

# 正式生产发板签核导出（强校验工程版本、.epcb2 & Gerber & Simulation SHA-256 防篡改、0 CRITICAL / 0 UNKNOWN 与全部 WARNING 签核；可加 --verify-only 离线预检）
node bin/powereda.js export --manifest out/proj/<ProjectName>_manifest.json --release --require-sim --safety-report out/proj/safety.json --sim-report out/proj/sim/simulation.json --sign-off out/proj/signoff.json --out-dir out/proj/release_mfg

# 仅导出指定格式（如 Gerber + BOM + Pick & Place，静默 headless 可直接完成）
node bin/powereda.js export --eprj3 <path/to/board.eprj3> --formats gerber,bom,pnp --out-dir out/mfg --headless
```
> 交付给用户打板时，**只指明 `fab_upload/` 目录下的 Gerber ZIP、BOM 与 PickAndPlace 文件**；`review_pack/` 内的 3D STEP、审查报告、仿真与工程包严禁上传板厂。

### 6.1 统一端到端自动闭环（`pipeline`：设计 → 仿真 → 审查 → 有限次自动整改 → 复验）
```bash
# 离线全闭环（无需嘉立创客户端，自动完成计算、自由选芯、极性预检、自适应布局、NGspice WASM 仿真、工程与安全审查、有限次自动整改与复验）
node bin/powereda.js pipeline --spec <spec.json> --offline --out-dir out/pipeline/demo

# 实机全闭环（驱动本地嘉立创 EDA 生成原理图、自定义布线、仿真、审查，并在触发自动整改时执行增量 ECO 与复验）
node bin/powereda.js pipeline --spec <spec.json> --live --optimize --out-dir out/pipeline/demo_live
```

### 7. 发板前交叉复核与完成后主动询问闭环（ERC/DRC 0 报错 ≠ 可直接打板）
即使 `audit` 全部 `PASS` 且嘉立创原生 `0 飞线 / 0 DRC`，**不要直接宣称“100% 无需人工复核即可打板”**。最终交付给用户时必须完成以下三步闭环：
1. **桌面端真图肉眼复核**：阅读 `desktop-capture.js` 导出的真实原理图与逐层 PCB PNG，交叉检查丝印极性、引脚方向、铜皮孤岛与接口朝向；
2. **输出「发板前人工必核 6 项重点清单」**：直接呈现 `audit.md` 末尾按当前拓扑动态生成的 6 个必核位号与核对方法（含耐压极性、引脚 1 脚与封装、关键环路/死区/爬电距离、载流过孔与 3D 干涉），并优先标注任何未闭环的 `WARNING/CRITICAL/UNKNOWN`；
3. **完成后主动询问用户是否需要下一步审查或交付动作（必做）**：每次完成设计、布线、审查或改版后，先简明汇报当前结论与未清零风险，再主动向用户询问是否需要以下任意一项（由用户拍板，不擅自替用户触发高耗时操作或发板导出）：
   - **深度审查**：是否需要继续执行 **打板前安全与 FMEA 门禁审查（`safety-audit`）**、**20 项独立 PCB 布线拓扑评审（`routing-review`）** 或 **桌面端 2200px 真图与 BBox 叠压复核（`desktop-capture.js`）**？
   - **仿真复核**：是否需要运行 **内置 NGspice 46 WASM 四工况仿真（`simulate --manifest --sweep`）**，输出交互式波形页核对纹波与电感峰值电流？
   - **问题整改 / ECO 改版**：若存在 `CRITICAL / WARNING / BLOCKED` 项或参数微调需求，是否需要直接执行 **器件/保护/线宽整改** 或 **ECO 增量改版（`revise`，锁定未受影响器件）**？
   - **分仓制造导出**：若设计验证已满足预期，是否需要一键导出 **`fab_upload/` + `review_pack/` 物理分仓制造资料**（Gerber / BOM / PnP / 3D STEP），或准备 **`export --release` 正式签核包**？

### 8. 需求变更增量改版（ECO）与改版前后量化复验
```bash
# 示例 A：电流升级 2A -> 3A（锁 12 器件，精准升级 L1/C4/C5，功率线宽 40 -> 60mil）
node bin/powereda.js revise \
  --manifest out/proj/<ProjectName>_manifest.json \
  --new-spec examples/case1-buck-12v-5v-2a/spec_eco_3a.json \
  --out-dir out/proj_eco_3a \
  --headless

# 示例 B：输出电压变更 5V -> 3.3V（锁功率主路，动态搜立创库精准替换反馈分压电阻 R2/R3；可加 --live-ui）
node bin/powereda.js revise \
  --manifest out/proj/<ProjectName>_manifest.json \
  --new-spec examples/case1-buck-12v-5v-2a/spec_eco_3v3.json \
  --out-dir out/proj_eco_3v3 \
  --live-ui
```

### 9. 验证口径：离线门禁 vs 实机 EDA（不要混用）
```bash
# 离线门禁（任意 Node.js ≥ 18 环境可跑，不调用 lceda-pro）
npm test                       # 154 项离线回归测试，含真实 NGspice WASM 求解与主机 EDA CLI 探测
node scripts/run-all-cases.js  # 6 样例 calc 结构校验 + Case 4 隐患板 + HV 口径 + 半桥离线布线自检

# 实机 EDA 全流程（需本机 lceda-pro；含 Case 5/6 的 export 制造导出与 --format-validate 门禁）
node scripts/run-all-cases.js --live
```
- 离线层只输出确定性校验结果（末行标注 `OFFLINE ONLY`），**不得**把它当作实机 EDA / 制造导出结果；
- 实机层必须在本机装有 `lceda-pro` 时执行，并留存 `out/` 报告摘要与 `docs/verification/v0.7.0-evidence.json`；
- **多模型厂商验证**状态以 `benchmarks/model-compatibility.md` 为准（当前已记录 Google / DeepSeek / OpenAI 三家在 `v0.10.2` 基线 `8b1194c` 的完整复现结果；未实测的其他厂商不得宣称已验证）。

---

## 异常处理指引

- **冷启动库未就绪**：内置 12 秒重试等待，如仍失败请重启客户端或确认 `lceda-pro mode query` 处于 `HALF_OFFLINE` / `ONLINE` 模式。
- **新建工程重名失败**：更换 `--name` 或带时间戳命名。
- **PCB 出现飞线、锐角或 DRC 违规**：检查 `pcb_report.json` 中 `drcSummary`、`failedConnections` 与 `PCB-03` 报告，优先调整 `lib/pcb/placer.js` 器件间距与对齐而非启用自动布线。
- **ECO `REPLACE_REJECTED`**：不同封装/符号外形宽度差异 >5% 时，`reviser.js` 会自动回退至同锚点重放并补齐引脚微桥接线与网表复核。
- **官方文件格式校验**：可随时调用 `lceda-pro format validate --file <path/to/.esch2|.epcb2>` 验证落盘文件格式合规性。
