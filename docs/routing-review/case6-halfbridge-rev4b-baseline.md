# PowerEDA PCB 布线质量审查报告 — PowerEDA-HalfBridge-80V30A-REV4B.eprj3

> ⚠️ **工程定位声明**：本报告基于静态几何与规则分析，不等同于 SPICE、3D 电磁场 (EM)、信号/电源完整性 (SI/PI) 仿真、温升实测或第三方安规认证；分数绝不覆盖硬性安全阻断门槛。

## 一、结论与评分总览

- **最终结论（独立于分数）**：`ANALYSIS_INCOMPLETE`
- **可评估得分**：`69 / 90`（归一化 100 分制：`77` [PROVISIONAL]）
- **权重覆盖率**：`90%`（适用总权重 `100`，未评估/UNKNOWN 权重 `10`）
- **算法版本 / Schema**：`geom-v4.1.0` / `powereda-routing-review/v1.1`
- **可复现指纹**：PCB=`5a9fbbc96f05` · Gerber=`N/A` · Git=`c33f43ab72` (dirty:c0c1f83b) · Node `v22.22.0`

## 二、各维度权重得分

| 维度 | 状态 | 得分 / 可评权重 | 适用权重 | 未知/未执行权重 |
|---|---|---|---|---|
| `connectivity` | `PASS` | 20 / 20 | 20 | 0 |
| `congestionDetour` | `WARNING` | 6 / 10 | 10 | 0 |
| `criticalRouting` | `WARNING` | 8 / 15 | 15 | 0 |
| `groundReturn` | `WARNING` | 8 / 15 | 15 | 0 |
| `powerLoop` | `PASS` | 20 / 20 | 20 | 0 |
| `manufacturing` | `UNKNOWN` | 0 / 0 | 10 | 10 |
| `viaTransitions` | `WARNING` | 7 / 10 | 10 | 0 |

## 三、逐项检查与证据来源明细

| 检查项 | 维度 | 关键性 | 执行状态 | 结论 | 权重 | 证据分类 | 实测 / 说明 |
|---|---|---|---|---|---|---|---|
| `RT-CON-01` | connectivity | CRITICAL_GATE | EXECUTED | `PASS` | 10 | `DERIVED_BY_ALGORITHM` | 开路网络=0，不确定接触=0，已检验网络=20 |
| `RT-CON-02` | connectivity | CRITICAL_GATE | EXECUTED | `PASS` | 10 | `DERIVED_BY_ALGORITHM` | 异网短路=0，间距违例=0，不确定=0 |
| `RT-DET-01` | congestionDetour | NON_CRITICAL | EXECUTED | `WARNING` | 4 | `DERIVED_BY_ALGORITHM` | 总走线=24710.35mil，绕行超预警网络=1/20 |
| `RT-GATE-01` | criticalRouting | CRITICAL_GATE | EXECUTED | `WARNING` | 6 | `DERIVED_BY_ALGORITHM` | HS充=1942.41mil / 放=1630.67mil (RG_WITH_PARALLEL_FAST_OFF_DIODE)；LS充=1165.76mil / 回流=2072.41mil [经大电流采样电阻!] |
| `RT-GND-01` | groundReturn | CRITICAL_GATE | EXECUTED | `PASS` | 6 | `DERIVED_BY_ALGORITHM` | 地网=[GND,PGND]，单点桥接=1，跨层过孔缝合区=8 |
| `RT-GND-02` | groundReturn | NON_CRITICAL | EXECUTED | `WARNING` | 5 | `DERIVED_BY_ALGORITHM` | 真正孤立死铜岛=3，非板边狭窄回流瓶颈=3 |
| `RT-GND-03` | groundReturn | NON_CRITICAL | EXECUTED | `WARNING` | 4 | `DERIVED_BY_ALGORITHM` | 检验换层过孔=23，缺少邻近地回流过孔=22 |
| `RT-LOOP-01` | powerLoop | CRITICAL_GATE | EXECUTED | `PASS` | 10 | `MODEL_ASSUMPTION` | 拓扑=halfbridge(HALF_BRIDGE_EXT_MOSFET)，回路=5（闭合=1），验证SW=SW |
| `RT-LOOP-02` | powerLoop | CRITICAL_GATE | EXECUTED | `PASS` | 6 | `FACT_FROM_FILE` | 铜厚=2oz (SPEC_INPUT)，线宽违例=0 |
| `RT-LOOP-03` | powerLoop | NON_CRITICAL | EXECUTED | `PASS` | 4 | `DERIVED_BY_ALGORITHM` | 器件=55，关键邻近指标=5，预警=0，密集对=0 |
| `RT-MFG-01` | manufacturing | CRITICAL_GATE | BLOCKED_BY_MISSING_INPUT | `UNKNOWN` | 3 | `UNVERIFIED_LIMITATION` | 未提供 Gerber ZIP 制造包 |
| `RT-MFG-02` | manufacturing | CRITICAL_GATE | BLOCKED_BY_MISSING_INPUT | `UNKNOWN` | 3 | `UNVERIFIED_LIMITATION` | 未提供 Gerber ZIP 制造包 |
| `RT-MFG-03` | manufacturing | CRITICAL_GATE | BLOCKED_BY_MISSING_INPUT | `UNKNOWN` | 2 | `UNVERIFIED_LIMITATION` | 未提供 Gerber ZIP 制造包 |
| `RT-MFG-04` | manufacturing | CRITICAL_GATE | BLOCKED_BY_MISSING_INPUT | `UNKNOWN` | 2 | `UNVERIFIED_LIMITATION` | 未提供 Gerber ZIP 制造包 |
| `RT-OCC-01` | congestionDetour | NON_CRITICAL | EXECUTED | `WARNING` | 3 | `DERIVED_BY_ALGORITHM` | 最大铜箔并集占用率 κ_occ=0.8931，热点网格=2（5mil 位图估算，provenAreaErrorBound=null） |
| `RT-PRS-01` | congestionDetour | CRITICAL_GATE | EXECUTED | `WARNING` | 3 | `DERIVED_BY_ALGORITHM` | 最大资源压力 ψ_res=2.7824，超压/堵塞网格=10 |
| `RT-SENSE-01` | criticalRouting | CRITICAL_GATE | EXECUTED | `WARNING` | 5 | `DERIVED_BY_ALGORITHM` | 并联核验=true (4颗: RS1/RS2/RS3/RS4)，支路偏差=7.1%，Kelvin=SINGLE_ENDED_SHARED_POWER_TAP |
| `RT-SW-01` | criticalRouting | CRITICAL_GATE | EXECUTED | `WARNING` | 4 | `DERIVED_BY_ALGORITHM` | SW=SW，单层最大铜面积=465.4099mm²，SW铺铜=2，近距耦合风险=0 |
| `RT-VIA-01` | viaTransitions | CRITICAL_GATE | EXECUTED | `PASS` | 5 | `FACT_FROM_FILE` | 总过孔=89 (地缝合=53, 功率=19, 散热=13, 信号=4, 未分类=0)，跨层未知=0 |
| `RT-VIA-02` | viaTransitions | NON_CRITICAL | EXECUTED | `WARNING` | 5 | `DERIVED_BY_ALGORITHM` | 潜在冗余往返换层=3 |

## 四、扣分与去重明细

| 规则 | 维度 | 原始扣分 | 有效扣分 | 同维去重 | 跨维系数 | 根因键 | 说明 |
|---|---|---|---|---|---|---|---|
| `RT-DET-01` | congestionDetour | 1 | 1 | 否 | 1 | `net_detour_ratio` | 绕行预警网络: HO_DRV=1.503 |
| `RT-GATE-01` | criticalRouting | 4 | 4 | 否 | 1 | `halfbridge_gate_drive` | 低边驱动参考回流 (U1.4 -> Q2.S) 经由大电流采样电阻 (RS1)，存在共源电感与采样压降耦合风险；高边栅极充电路径 (1942.41 mil) 超出经验预警值 450 mil；低边栅极充电路径 (1165.76 mil) 超出经验预警值 450 mil；上下桥臂分项对称性超预警 (drvToRgLengthMil: HS=1353.85 vs LS=597.91, 偏差=55.8% > 30%) |
| `RT-GND-02` | groundReturn | 4 | 4 | 否 | 1 | `ground_dead_copper_and_neck` | 检出 3 块无焊盘/无过孔孤立死铜 |
| `RT-GND-03` | groundReturn | 3 | 3 | 否 | 1 | `cross_layer_return_via` | 22 处跨层过孔缺少邻近地回流过孔 |
| `RT-OCC-01` | congestionDetour | 2 | 2 | 否 | 1 | `geometric_copper_occupancy` | 检出 2 个高几何占用率网格 |
| `RT-PRS-01` | congestionDetour | 1 | 1 | 否 | 1 | `cutline_routing_pressure` | 检出 10 处切面资源堵塞/过载 |
| `RT-SENSE-01` | criticalRouting | 2 | 2 | 否 | 1 | `current_sense_kelvin` | 采样网络经 R14 单端取自功率网络 Q2_S（距最近采样电阻焊盘 659 mil），未采用差分 Kelvin 四线引出，大电流铜箔压降会引入采样误差 |
| `RT-SW-01` | criticalRouting | 1 | 1 | 否 | 1 | `switch_node_audit` | 开关节点 SW 单层最大净铜面积 (465.4099 mm²) 超出经验预警值 180 mm²，可能增大 dv/dt 辐射与对地寄生电容；开关节点 SW 存在 2 块铺铜 (POURED)，请核实是否为散热必需而非冗余大面积铜皮 |
| `RT-VIA-02` | viaTransitions | 3 | 3 | 否 | 1 | `potentially_unnecessary_via_transition` | 检出 3 处 potentially_unnecessary_via_transition |

## 五、未执行检查清单

- `RT-MFG-01` (CRITICAL_GATE) — `BLOCKED_BY_MISSING_INPUT`: MISSING_GERBER_ZIP
- `RT-MFG-02` (CRITICAL_GATE) — `BLOCKED_BY_MISSING_INPUT`: MISSING_GERBER_ZIP
- `RT-MFG-03` (CRITICAL_GATE) — `BLOCKED_BY_MISSING_INPUT`: MISSING_GERBER_ZIP
- `RT-MFG-04` (CRITICAL_GATE) — `BLOCKED_BY_MISSING_INPUT`: MISSING_GERBER_ZIP

## 六、模型假设声明 (`MODEL_ASSUMPTION`)

- 功率回路中的 MOSFET D-S 沟道/体二极管、二极管 A-K、无源二端器件与集成 IC 内部导通均以 COMPONENT_INTERNAL_EDGE 建模，不计入 PCB 铜箔面积与走线长度
- 2D 闭环投影面积 (pathDerivedApproxLoopAreaMm2) 仅为几何参考，不代表真实寄生电感或 EMI 幅值
- 经验阈值（绕行 1.35/1.50/1.80、栅极 450mil/30%、κ_occ 0.75、SW 耦合 40mil）均为可配置初始预警值，非行业标准

## 七、未验证局限声明 (`UNVERIFIED_LIMITATION`)

- 本报告基于静态几何与规则分析，不等同于 SPICE、3D 电磁场 (EM)、信号/电源完整性 (SI/PI) 仿真、温升实测或第三方安规认证；分数绝不覆盖硬性安全阻断门槛。
- 静态几何连通路径不等同于真实瞬时电流分布、SPICE 仿真或 EM/SI/PI 仿真
- 未提供真实 Gerber ZIP 归档，独立制造文件审查（RT-MFG-01~04）未执行并导致最终结论为 ANALYSIS_INCOMPLETE
