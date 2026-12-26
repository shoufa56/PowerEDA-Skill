# Stage 0 Baseline — Buck 12V->5V/2A (PowerEDA-Buck-V14)

> ⚠️ **工程定位声明**：本报告基于静态几何与规则分析，不等同于 SPICE、3D 电磁场 (EM)、信号/电源完整性 (SI/PI) 仿真、温升实测或第三方安规认证；分数绝不覆盖硬性安全阻断门槛。

## 一、结论与评分总览

- **最终结论（独立于分数）**：`ANALYSIS_PASS`
- **可评估得分**：`84 / 89`（归一化 100 分制：`94`）
- **权重覆盖率**：`100%`（适用总权重 `89`，未评估/UNKNOWN 权重 `0`）
- **算法版本 / Schema**：`geom-v4.1.0` / `powereda-routing-review/v1.1`
- **可复现指纹**：PCB=`a016241438c2` · Gerber=`de68e312c9d5` · Git=`656880c78e` (dirty:c9d1b336) · Node `v22.22.0`

## 二、各维度权重得分

| 维度 | 状态 | 得分 / 可评权重 | 适用权重 | 未知/未执行权重 |
|---|---|---|---|---|
| `connectivity` | `PASS` | 20 / 20 | 20 | 0 |
| `congestionDetour` | `WARNING` | 8 / 10 | 10 | 0 |
| `criticalRouting` | `PASS` | 4 / 4 | 4 | 0 |
| `groundReturn` | `PASS` | 15 / 15 | 15 | 0 |
| `powerLoop` | `WARNING` | 18 / 20 | 20 | 0 |
| `manufacturing` | `WARNING` | 9 / 10 | 10 | 0 |
| `viaTransitions` | `PASS` | 10 / 10 | 10 | 0 |

## 三、逐项检查与证据来源明细

| 检查项 | 维度 | 关键性 | 执行状态 | 结论 | 权重 | 证据分类 | 实测 / 说明 |
|---|---|---|---|---|---|---|---|
| `RT-CON-01` | connectivity | CRITICAL_GATE | EXECUTED | `PASS` | 10 | `DERIVED_BY_ALGORITHM` | 开路网络=0，不确定接触=0，已检验网络=8 |
| `RT-CON-02` | connectivity | CRITICAL_GATE | EXECUTED | `PASS` | 10 | `DERIVED_BY_ALGORITHM` | 异网短路=0，间距违例=0，不确定=0 |
| `RT-DET-01` | congestionDetour | NON_CRITICAL | EXECUTED | `WARNING` | 4 | `DERIVED_BY_ALGORITHM` | 总走线=4846.92mil，绕行超预警网络=1/8 |
| `RT-GATE-01` | criticalRouting | CRITICAL_GATE | EXECUTED | `N/A` | 6 | `FACT_FROM_FILE` | 当前拓扑 (buck) 无半桥双路独立栅极驱动回路 |
| `RT-GND-01` | groundReturn | CRITICAL_GATE | EXECUTED | `PASS` | 6 | `DERIVED_BY_ALGORITHM` | 地网=[GND]，单点桥接=0，跨层过孔缝合区=2 |
| `RT-GND-02` | groundReturn | NON_CRITICAL | EXECUTED | `PASS` | 5 | `DERIVED_BY_ALGORITHM` | 真正孤立死铜岛=0，非板边狭窄回流瓶颈=0 |
| `RT-GND-03` | groundReturn | NON_CRITICAL | EXECUTED | `PASS` | 4 | `DERIVED_BY_ALGORITHM` | 检验换层过孔=0，缺少邻近地回流过孔=0 |
| `RT-LOOP-01` | powerLoop | CRITICAL_GATE | EXECUTED | `PASS` | 10 | `MODEL_ASSUMPTION` | 拓扑=buck(SYNC_INT_IC)，回路=3（闭合=2），验证SW=SW |
| `RT-LOOP-02` | powerLoop | CRITICAL_GATE | EXECUTED | `PASS` | 6 | `FACT_FROM_FILE` | 铜厚=1oz (SPEC_INPUT)，线宽违例=0 |
| `RT-LOOP-03` | powerLoop | NON_CRITICAL | EXECUTED | `WARNING` | 4 | `DERIVED_BY_ALGORITHM` | 器件=26，关键邻近指标=0，预警=0，密集对=2 |
| `RT-MFG-01` | manufacturing | CRITICAL_GATE | EXECUTED | `PASS` | 3 | `FACT_FROM_FILE` | 文件=15，铜层=2/2，铜图元=682，ZIP=de68e312c9d5… |
| `RT-MFG-02` | manufacturing | CRITICAL_GATE | EXECUTED | `PASS` | 3 | `DERIVED_BY_ALGORITHM` | mode=EXACT，聚类容差=0.05mm，最大原始间隙=0mm，外框=1，内镂空=0，内槽=0，自相交=0 |
| `RT-MFG-03` | manufacturing | CRITICAL_GATE | EXECUTED | `WARNING` | 2 | `DERIVED_BY_ALGORITHM` | 钻孔文件=3（Drill_PTH_Through.DRL:PTH, Drill_NPTH_Through.DRL:NPTH, Drill_PTH_Through_Via.DRL:PTH），问题=1 |
| `RT-MFG-04` | manufacturing | CRITICAL_GATE | EXECUTED | `PASS` | 2 | `DERIVED_BY_ALGORITHM` | 层配准=PASS（越框=0，错位=0，BBox提示=0），板边铜距=0.762mm，EDA差异=0 |
| `RT-OCC-01` | congestionDetour | NON_CRITICAL | EXECUTED | `PASS` | 3 | `DERIVED_BY_ALGORITHM` | 最大铜箔并集占用率 κ_occ=0.6863，热点网格=0（5mil 位图估算，provenAreaErrorBound=null） |
| `RT-PRS-01` | congestionDetour | CRITICAL_GATE | EXECUTED | `WARNING` | 3 | `DERIVED_BY_ALGORITHM` | 最大资源压力 ψ_res=1.2233，超压/堵塞网格=1 |
| `RT-SENSE-01` | criticalRouting | CRITICAL_GATE | EXECUTED | `N/A` | 5 | `DERIVED_BY_ALGORITHM` | 无低边采样电阻 |
| `RT-SW-01` | criticalRouting | CRITICAL_GATE | EXECUTED | `PASS` | 4 | `DERIVED_BY_ALGORITHM` | SW=SW，单层最大铜面积=46.5404mm²，SW铺铜=1，近距耦合风险=0 |
| `RT-VIA-01` | viaTransitions | CRITICAL_GATE | EXECUTED | `PASS` | 5 | `FACT_FROM_FILE` | 总过孔=38 (地缝合=33, 功率=0, 散热=5, 信号=0, 未分类=0)，跨层未知=0 |
| `RT-VIA-02` | viaTransitions | NON_CRITICAL | EXECUTED | `PASS` | 5 | `DERIVED_BY_ALGORITHM` | 潜在冗余往返换层=0 |

## 四、扣分与去重明细

| 规则 | 维度 | 原始扣分 | 有效扣分 | 同维去重 | 跨维系数 | 根因键 | 说明 |
|---|---|---|---|---|---|---|---|
| `RT-DET-01` | congestionDetour | 1 | 1 | 否 | 1 | `net_detour_ratio` | 绕行预警网络: EN=1.676 |
| `RT-LOOP-03` | powerLoop | 2 | 2 | 否 | 1 | `component_placement_audit` | 布局紧凑度与间距评估通过 |
| `RT-MFG-03` | manufacturing | 1 | 1 | 否 | 1 | `gerber_drill_audit` | PARTIAL_COORDINATE_OVERLAP(WARNING) |
| `RT-PRS-01` | congestionDetour | 1 | 1 | 否 | 1 | `cutline_routing_pressure` | 检出 1 处切面资源堵塞/过载 |

## 六、模型假设声明 (`MODEL_ASSUMPTION`)

- 功率回路中的 MOSFET D-S 沟道/体二极管、二极管 A-K、无源二端器件与集成 IC 内部导通均以 COMPONENT_INTERNAL_EDGE 建模，不计入 PCB 铜箔面积与走线长度
- 2D 闭环投影面积 (pathDerivedApproxLoopAreaMm2) 仅为几何参考，不代表真实寄生电感或 EMI 幅值
- 经验阈值（绕行 1.35/1.50/1.80、栅极 450mil/30%、κ_occ 0.75、SW 耦合 40mil）均为可配置初始预警值，非行业标准

## 七、未验证局限声明 (`UNVERIFIED_LIMITATION`)

- 本报告基于静态几何与规则分析，不等同于 SPICE、3D 电磁场 (EM)、信号/电源完整性 (SI/PI) 仿真、温升实测或第三方安规认证；分数绝不覆盖硬性安全阻断门槛。
- 静态几何连通路径不等同于真实瞬时电流分布、SPICE 仿真或 EM/SI/PI 仿真
