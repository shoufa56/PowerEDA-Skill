# 路线图阶段 2 实机优化对照报告：Half-Bridge 80V/30A（REV4B 基线 vs OPT1 优化）

- **原始基线工程（未修改）**：`PowerEDA-HalfBridge-80V30A-REV4B`（`.epcb2` SHA-256: `5a9fbbc96f05`）
- **独立优化工程（实机落盘）**：`PowerEDA-HalfBridge-80V30A-OPT1`（`.epcb2` SHA-256: `ed3f1c5d0dca`）
- **嘉立创实机验收**：`ratlinesTotal = 0` · `drcCount = 0` · `collisionCount = 0`（最小封装间距 `50.7 mil`）· `acuteCount = 0` · `officialFormatValidation = 0 errors / 0 REF_DANGLING`

## 一、实机落盘 `.epcb2` 前后对比（独立 `routing-review` 实测）

| 指标 | REV4B 原始基线 | OPT1 优化落盘 | 变化 |
|---|---:|---:|---|
| `routing-review` 评分 (不含 Gerber 90分口径) | 69/90 (norm=77) | **71/90 (norm=79)** | **+2.0 分** |
| 缺失邻近回流地过孔 (`RT-GND-03`) | 22 | **0** | **-22** |
| 地缝合回流过孔 (`Ground Stitching Via`) | 53 | 63 | +10 |
| 落盘走线总长 (mil) | 24710.35 | 25172.3 | 461.95 mil |
| 开路 / 异网短路 | 0 / 0 | 0 / 0 | 严守 0 开路 0 短路 |

# 二、优化器内部多目标代价与算子执行记录（`route --optimize`）

## 一、核心量化指标对比

| 指标 | 优化前 (Baseline) | 优化后 (Optimized) | 变化 |
|---|---:|---:|---|
| **多目标综合代价 `J`** | 52651.24 | 50440.6 | **-2210.64 (-4.2%)** |
| 总走线长度 (mil) | 25811.56 | 25741.24 | -70.32 (-0.27%) |
| 最大网络绕行系数 | 1.532 | 1.532 | 0 |
| 非地/非散热信号与功率过孔 | 24 | 24 | 0 |
| 地缝合回流过孔 (Ground Stitching) | 53 | 63 | +10 |
| 潜在冗余往返换层 (`RT-VIA-02`) | 3 | 3 | 0 |
| 缺失邻近地回流过孔 (`RT-GND-03`) | 23 | 0 | -23 |
| 断网 / 异网短路 | 2 / 0 | 2 / 0 | 严守 0 断网 0 短路 |
| 锐角 / 非45° 线头 (`PCB-03`) | 0 / 0 | 0 / 0 | 严守 0 锐角 0 怪角 |

## 二、综合代价 `J` 分项变化

- `lengthTerm`: 48841.24 → 48700.6
- `viaTerm`: 1740 → 1740
- `loopTerm`: 0 → 0
- `congestionTerm`: 0 → 0
- `returnTerm`: 2070 → 0

## 三、优化算子执行记录（接受 13 次 / 护栏拦截或无收益拒绝 29 次）

- ✅ **[ripup-reroute]** ISENSE@L1: 局部拉直压缩绕行：775.3mil → 750.6mil（缩短 24.7mil） (`ΔJ = -49.39`)
- ✅ **[ripup-reroute]** Q2_G@L1: 局部拉直压缩绕行：196.5mil → 150.9mil（缩短 45.6mil） (`ΔJ = -91.25`)
- ✅ **[return-via-stitcher]** SW(via_0): 距换层过孔 125mil 处补放伴随回流地过孔 PGND@(2351.6,1328.4)（满足全部安全间距） (`ΔJ = -270`)
- ✅ **[return-via-stitcher]** VCC_12V(via_2): 距换层过孔 70mil 处补放伴随回流地过孔 GND@(560,1400)（满足全部安全间距） (`ΔJ = -180`)
- ✅ **[return-via-stitcher]** HIN_IC(via_4): 距换层过孔 50mil 处补放伴随回流地过孔 GND@(944.6,1704.6)（满足全部安全间距） (`ΔJ = -270`)
- ✅ **[return-via-stitcher]** VBUS(via_25): 距换层过孔 70mil 处补放伴随回流地过孔 PGND@(2817.5,2479.5)（满足全部安全间距） (`ΔJ = -270`)
- ✅ **[return-via-stitcher]** VBUS(via_27): 距换层过孔 70mil 处补放伴随回流地过孔 PGND@(2987.5,2479.5)（满足全部安全间距） (`ΔJ = -180`)
- ✅ **[return-via-stitcher]** VBUS(via_29): 距换层过孔 70mil 处补放伴随回流地过孔 PGND@(3157.5,2479.5)（满足全部安全间距） (`ΔJ = -90`)
- ✅ **[return-via-stitcher]** SW(via_33): 距换层过孔 70mil 处补放伴随回流地过孔 PGND@(2600,1410)（满足全部安全间距） (`ΔJ = -180`)
- ✅ **[return-via-stitcher]** SW(via_34): 距换层过孔 70mil 处补放伴随回流地过孔 PGND@(2300,1490)（满足全部安全间距） (`ΔJ = -180`)
- ✅ **[return-via-stitcher]** Q2_S(via_37): 距换层过孔 70mil 处补放伴随回流地过孔 PGND@(2370.5,894.5)（满足全部安全间距） (`ΔJ = -180`)
- ✅ **[return-via-stitcher]** Q2_S(via_38): 距换层过孔 110mil 处补放伴随回流地过孔 PGND@(2587.8,922.8)（满足全部安全间距） (`ΔJ = -180`)
- ✅ **[return-via-stitcher]** Q2_S(via_41): 距换层过孔 70mil 处补放伴随回流地过孔 PGND@(2850,845)（满足全部安全间距） (`ΔJ = -90`)
- 🛡️ **[via-eliminator REJECTED]** VCC_12V(via_2/via_3): GUARD_SHORT_AND_CLEARANCE: 候选方案存在 5 处异网物理短路；GUARD_SHORT_AND_CLEARANCE: 候选方案新增异网间距违例 (36 -> 37)；GUARD_NO_ACUTE_OR_ODD_ANGLE: 候选方案违背零锐角/45° 工艺约束 (acute=2, odd=0)
- 🛡️ **[via-eliminator REJECTED]** HIN_IC(via_4/via_5): GUARD_SHORT_AND_CLEARANCE: 候选方案存在 1 处异网物理短路；GUARD_NO_ACUTE_OR_ODD_ANGLE: 候选方案违背零锐角/45° 工艺约束 (acute=1, odd=0)
- 🛡️ **[via-eliminator REJECTED]** LIN_IC(via_6/via_7): GUARD_SHORT_AND_CLEARANCE: 候选方案存在 2 处异网物理短路；GUARD_SHORT_AND_CLEARANCE: 候选方案新增异网间距违例 (36 -> 37)；GUARD_NO_ACUTE_OR_ODD_ANGLE: 候选方案违背零锐角/45° 工艺约束 (acute=1, odd=0)
- 🛡️ **[ripup-reroute REJECTED]** HO_DRV@L1: GUARD_SHORT_AND_CLEARANCE: 候选方案存在 4 处异网物理短路
- 🛡️ **[ripup-reroute REJECTED]** VBUS@L1: GUARD_NO_ACUTE_OR_ODD_ANGLE: 候选方案违背零锐角/45° 工艺约束 (acute=1, odd=0)
- 🛡️ **[ripup-reroute REJECTED]** VBUS@L1: GUARD_SHORT_AND_CLEARANCE: 候选方案存在 1 处异网物理短路；GUARD_SHORT_AND_CLEARANCE: 候选方案新增异网间距违例 (36 -> 37)；GUARD_SHORT_AND_CLEARANCE: 候选方案违背 23mil 高压安全间距硬红线 (2 处，如 SW↔VBUS(L1) 10.71mil)；GUARD_SHORT_AND_CLEARANCE: 候选方案新增嘉立创类级 HV (23mil) 间距收紧 (0 -> 2)
- 🛡️ **[ripup-reroute REJECTED]** Q2_S@L1: GUARD_NO_ACUTE_OR_ODD_ANGLE: 候选方案违背零锐角/45° 工艺约束 (acute=2, odd=0)
- 🛡️ **[ripup-reroute REJECTED]** Q2_S@L1: GUARD_NO_ACUTE_OR_ODD_ANGLE: 候选方案违背零锐角/45° 工艺约束 (acute=1, odd=0)
- 🛡️ **[ripup-reroute REJECTED]** ISENSE@L1: GUARD_SHORT_AND_CLEARANCE: 候选方案存在 2 处异网物理短路；GUARD_NO_ACUTE_OR_ODD_ANGLE: 候选方案违背零锐角/45° 工艺约束 (acute=1, odd=0)
- 🛡️ **[ripup-reroute REJECTED]** HIN_IC@L1: GUARD_SHORT_AND_CLEARANCE: 候选方案存在 3 处异网物理短路

## 四、单网络长度变化明细

| 网络 | 优化前 (mil) | 优化后 (mil) | 变化 (mil) | 比例 |
|---|---:|---:|---:|---:|
| `Q2_G` | 792.39 | 746.76 | -45.63 | -5.76% |
| `ISENSE` | 2513.23 | 2488.54 | -24.69 | -0.98% |
