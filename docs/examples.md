# 设计案例与命令参考

[返回首页](../README.md) · [R7B 演示](r7b.md) · [仿真说明](simulation.md)

以下命令均从仓库根目录运行。实机生成请使用独立工程名，改版会修改对应工程。示例中的路径和签核文件需要替换成自己的实际文件。图集来自不同版本，表中数据仅对应各自的验证工程。

## 嘉立创 EDA 专业版桌面端真图实测（设计验证级截图）

> 以下全部截图均由 **本机嘉立创 EDA 专业版（JLCEDA Pro 4.1.128）桌面端直接渲染导出**（原理图为原生 `sch_ManufactureData.getPngFile` 2200px 真图，PCB 为可见桌面端 `getCurrentRenderedAreaImage` 真实画布与逐层内电层截图）。**注：以下指标均为设计验证阶段软件与规则实测结果，尚未完成实物打板与满载温升实测。**

### 四层电源板实拍（0 锐角 · 0 飞线 · 0 DRC · 0 叠压）

| 四层设计案例 | 嘉立创桌面端原理图 | 顶层布线与铜皮岛 (`Top Layer`) | 内电层 2 电源平面 (`IN2_PWR`, Layer 16) | 设计验证指标与已知限制 |
|---|---|---|---|---|
| **案例 6：80V/30A 目标规格半桥驱动板 REV4**<br>（EG2106 + 双 150V/100A MOSFET + 4×2512 采样 + XT60 + 4 层 2oz） | ![Half-Bridge REV4 Schematic](previews/hb_rev4_real_sch.png) | ![Half-Bridge REV4 Top](previews/hb_rev4_real_pcb_top.png) | ![Half-Bridge REV4 IN2](previews/hb_rev4_real_pcb_in2_pwr.png) | **设计验证**：114.3×70.1mm 4 层 2oz · 41 颗立创封装器件 · 0 飞线 · 0 DRC · `FMT-01/02` 0 错误 · `PCB-03` 0 锐角 · 0 叠压（最小 `50.7mil`）。<br>**已知限制（诚实披露）**：`THM-01` 依赖未入 BOM 的外置铝散热器假设（无实物 30A 连续温升数据）；独立 `safety-audit` 因缺少板载熔断器/绝缘协调参数/电解电容纹波与寿命证据处于 `BLOCKED`；另有 **80V/5A 外接采样变体**（`examples/case6-halfbridge-80v-30a-eg2106/spec-external.json`，本机实测 `PowerEDA-HB-5A-EXT-R6` 达成 0 飞线 0 DRC 0 叠压 50.7mil 与高压间距 25mil PASS，但独立 `safety-audit` 仍有 6 CRITICAL / 13 UNKNOWN 阻断项、`audit` 检出 `PCB-01` 线宽告警，尚未达到生产放行条件）。 |
| **案例 5：四层双路 Buck Pro**<br>（防反接 P-MOSFET `AOD4185` + `100k/15k` 硬件 UVLO + `5V/2.5A` Buck + `3.3V/0.3A` 后级 LDO） | ![Buck 4L Pro Schematic](previews/buck4l_pro_real_sch.png) | ![Buck 4L Pro Top](previews/buck4l_pro_real_pcb_top.png) | ![Buck 4L Pro IN2](previews/buck4l_pro_real_pcb_in2_pwr.png) | **设计验证**：90.4×39.1mm 4 层 · 27 颗立创封装器件 · 0 飞线 · 0 DRC · `FMT-01/02` 全绿 · `audit --strict` 22/22 PASS；`UVLO-01` `100k/15k`（10.5V 下 `V_EN=1.37V ≥ 1.28V`）、`LDO-01` 压差与热计算通过、0 锐角、0 叠压（最小 `40.1mil`）。尚未进行实物打板实测。 |

### 基础拓扑与 ECO 增量改版对照（v4 缺陷自检 → Master 终版）

| 案例与阶段 | 嘉立创桌面端实测原理图 | 嘉立创桌面端实测 PCB | 关键实测指标（原生 `PCB_Drc` + `getPrimitivesBBox`） |
|---|---|---|---|
| **优化前实机自检（v4）** | ![Buck Before Schematic](previews/buck_before_real_sch.png) | ![Buck Before PCB](previews/buck_before_real_pcb.png) | **自检暴露真问题**：原理图压入 A4 标题栏、导线蓝字重影 (`SSW`/`ENN`/`VIN×8`)；PCB 存在 **4 对真实封装叠压** (`C6↔J2` 叠 65.9mil、`F1↔J1` 叠 35.5mil、`C3↔U1`、`D1↔F1`) 且丝印旋转压焊盘、缺可见大面积铜皮岛 |
| **案例 1 Buck 12 V → 5 V / 2 A** | ![Buck 2 A 原理图](previews/buck_master_real_sch.png) | ![Buck 2 A PCB](previews/buck_master_real_pcb.png) | C4、C5 各 22 µF / 25 V（0805），总标称 44 µF，估算有效值 41.492 µF。零飞线、零 DRC、零元件叠压，最小间距 54.5 mil。 |
| **案例 1 ECO 2 A → 3 A** | ![Buck 3 A 原理图](previews/buck_eco_master_real_sch.png) | ![Buck 3 A PCB](previews/buck_eco_master_real_pcb.png) | 锁定 12 个器件，原位升级 L1 和 C4、C5。两颗 22 µF / 25 V 换为 1206，估算有效总容值 42.24 µF。标题、电感及纹波标注同步更新。零飞线、零 DRC、零元件叠压，最小间距 54.5 mil。 |
| **案例 2 Boost 5 V → 12 V / 0.5 A** | ![Boost 原理图](previews/boost_master_real_sch.png) | ![Boost PCB](previews/boost_master_real_pcb.png) | C3、C4 各 10 µF / 25 V，有效总容值估算为 16.28 µF。零飞线、零 DRC、零元件叠压，最小间距 55.4 mil。选件模式标称纹波 24.71 mVpp。规格模式为 24.64 mVpp，见[仿真对照](simulation.md)。 |
| **案例 3：整流 AC7.5V → DC5V（v0.7.0）** | ![Rectifier Master Schematic](previews/rect_master_real_sch.png) | ![Rectifier Master PCB](previews/rect_master_real_pcb.png) | **80.3×37.1mm 圆角 · 0 飞线 · 0 DRC · 0 锐角 · 0 格式错误 · 16/16 全绿 PASS**<br>**左黑右绿真实 AC/DC 物理隔离禁铜区 + 丝印警戒线**，**4 区覆铜岛**（顶层 `VRECT` + `VOUT` SOT-223 大散热铜皮 + DC 侧顶/底 `GND`）+ **35 颗过孔**，**0 条底层非 GND 走线**，**0 叠压**（最小间距 `44.5mil / 1.13mm`） |

---

## 选型、布线与审查规则

1. **立创商城真实封装强约束 + 自由选芯联动模板（拒绝 C99 伪编号）**
   - 严苛校验所有入库器件的 `supplierId`（正则校验正规 C 编号，拦截 `C99xxxxxxx` 社区伪编号与 `作废` 料号）、`symbolUuid` 与 `footprintUuid`；支持在 `spec.json` 中通过 `ic` / `mosfet` / `postLdoIc` 自由指定芯片及其 `ratings` 与 `pinMap`，自动同步计算书参数（`vref` / `fswKHz` / `icAbsMaxV` / `thetaJA`）并动态映射原理图引脚（不泄漏旧芯片引脚号）。
   - 导出带真实 C 编号、封装与关键额定应力参数的 CSV / Markdown BOM。
2. **规范分区正交真连线原理图 + 极性/短路自动预检**
   - 通过 `lib/schematic/wire-router.js` + 嘉立创原生 `sch_PrimitiveWire.create` 绘制紧凑正交功率母线、底部公共 GND 母线、局部 `EN` 上拉、标准 T 型节点圆点、虚线圆角功能分区框与 Design Notes 摘要栏；并内置 `checkPolarityAndBusShorts` / `autoFixPolarityOrientation` 自动拦截电解电容与 TVS/稳压管极性反接及同网短路风险。
   - 整图避开右下角 A4 标题栏，自动标注阻容感耐压/精度参数，并在生成后比对 `sch_Netlist.getNetlist('JLCEDA')` 预期网表，强制保障 **0 `$1N` 孤岛网络、0 错连短路、0 重叠、0 ERC 错误**。
3. **禁止使用嘉立创自动布线 —— 自适应板框/封装碰撞消解 + 多区实心铜皮岛 + 零锐角自定义布线**
   - **原生 `PCB_Drc` 线宽/线距/器件实体间距写入（`lib/pcb/rules.js`）**：布线前直接通过 `pcb_Drc.createNetClass`（全不透明 `alpha: 255` 工程色系）+ `overwriteCurrentRuleConfiguration` + `overwriteNetRules` 将分级电源规范及 **`device2device = 0.508 mm (20 mil)` 器件实体防叠压 DRC** 固化到 `.epcb2` 工程：

| 网络类 | 典型网络 | 标准化干线线宽（1oz Cu, ΔT≤15°C） | 细间距引脚颈缩 | 干线最小线距 | 铺铜安全间距 |
|---|---|---|---|---|---|
| `PWR_AC` | `AC_IN`, `AC_L`, `AC_N` | **30 mil** (0.76mm) | — | **≥ 20 mil** (0.51mm) | **20 mil** |
| `PWR_MAIN` | `VIN_RAW`, `VIN`, `VOUT`, `VRECT` | **0.5A: 24mil / 1A+: 30mil / 2A: 40mil / 3A+: 60mil** | 12 mil（仅 SOT-23-6 出口） | **≥ 12 mil** (0.31mm) | **12 mil** |
| `PWR_SW` | `SW` | **≤1A: 30mil / 2A: 40mil / 3A+: 60mil** | 12 mil | **≥ 12 mil**，距 `FB` **≥ 50 mil** | **12 mil** |
| `SIG_FB` | `FB` | **10 mil** (0.25mm) | 10 mil | **≥ 10 mil**，距 `SW` **≥ 50 mil** | **12 mil** |
| `SIG_CTRL` | `BST`, `EN` | `BST` **12 mil** / `EN` **10 mil** | 10 mil | **≥ 10 mil** | **12 mil** |
| `GND_PLANE` | `GND` | **底层整板实心 GND 参考平面** + 24 mil 南向对齐缝合过孔 + 0.3/0.6mm 散热过孔阵 | 12 mil | **≥ 12 mil** | **12 mil** |

   - **自适应板框与封装碰撞消解布局 + 多区实心铜皮岛（`lib/pcb/placer.js` + `pipeline.js`）**：除默认紧凑双层保护入口、**4 颗对称 M3 安装孔**、顶层功率铜皮岛 + 底层完整 `GND` 参考平面与屏蔽缝合过孔阵外，新增 `estimateFootprintSizeMil` 与 `adaptPlacementPlan`：当更换封装、新增自定义位号或调整 `spec.boardOutlineMil` 板框尺寸时，自动按比例缩放区域与铺铜、落位新增器件并执行迭代碰撞消解与板边夹紧，避免换封装/改板框直接引发碰撞。
   - **零锐角 135° 倒角 + 90° 垂直 T 接 + 远端凯尔文反馈取样（`lib/pcb/grid-router.js`）**：强制 `strictNoAcute` 路由、轴向正交进出焊盘与精确中心 GND 打孔，实现 **0 锐角拐点、0 锐角 T 接、0 非 45° 歪斜线头**；`R2` 反馈采样跳过电感 `L1`/二极管 `D1` 噪点，从最末级输出电容焊盘引出；支持 `--live-ui` 实时桌面端绘制与 `--headless` 静默复现双模式。
4. **直读标准 `.eprj3` 工程的 `.esch2`/`.epcb2` 进行规则化电源审查 + 仿真接入正式发板门禁 + 制造资料物理分仓交付**
   - 按 EasyEDA V3 日志文档规则解析已支持电源拓扑的 `.eprj3` 工程（含 `.esch2` 与 `.epcb2`），量化审查电感饱和裕量、电容耐压与 MLCC DC-Bias 折损、TVS 钳位裕量、条件热结温与散热过孔数、功率干线实测线宽、跨网络实测最小安全间距、**走线防锐角（`PCB-03`）**、**真实封装 BBox 零叠压（`DFM-01`）**、SW-FB 间距及地平面完整度；`safety-audit` 与 `export --release` 已正式接入 NGSpice 仿真报告校验（`SIM-01` 与 `--require-sim` 防篡改 SHA-256 门禁）。
   - **制造文件与工程复核包物理分仓（`lib/eda/exporter.js`）**：`export` 自动将交付物拆分为 **`fab_upload/`（仅含 Gerber ZIP / BOM / PickAndPlace，严禁混入 `.eprj3`/3D STEP/报告/设计包，并自动校验 Gerber ZIP 内容防误传 `*-design.zip`）** 与 **`review_pack/`（工程复核资料：3D STEP、安全/仿真报告与签核记录）**，生成 `delivery_manifest.json` 防止板厂误上传。
   - 坚持 **「ERC/DRC 0 报错 ≠ 可直接打板」**：每次 `audit` 报告末尾按当前板子拓扑动态生成 **发板前人工必核重点清单**，并内置 `scripts/desktop-capture.js` 导出 **2200px 原生原理图 PNG** 与 **PCB 真实画布渲染 PNG**。
5. **需求变更增量改版（ECO）闭环与严格 fail-closed 退出码门禁**
   - 例如 `12V→5V/2A` 升级至 `12V→5V/3A`（或改压 `5V→3.3V`）：自动用新规格审查原板暴露 `CRITICAL` 过应力风险 → 锁定未受影响器件 → 原位升级受影响器件（跨封装自动补微桥接线并刷新原理图）→ 联动升级功率线宽自定义重布 → 经 `evaluateEcoGate` 严格校验改版后审计/原理图/PCB 全部指标（任一严重错误直接返回退出码 `2`）。

---

## 可复现测试案例与预期结果

> 使用 `--live-ui` 保持 PCB 窗口打开时，落盘格式校验可能显示 `formatValidate(not-checked)`。需要完整验证时请用默认关闭会话的流程，并检查 `audit --format-validate`。

### 案例 1：12V → 5V / 2A 同步 Buck 设计 + 增量改版至 3A（ECO 全闭环）
```bash
# 1) 生成 2A 规范真连线原理图与立创 BOM
node bin/powereda.js generate --spec examples/case1-buck-12v-5v-2a/spec.json --name PowerEDA-Buck-Case1 --out-dir out/case1 --headless
# 2) 写入原生 PCB_Drc 规则 + 多区实心铜皮岛与零锐角 45° 自定义 PCB 布线（禁用自动布线；改用 --live-ui 可在桌面端实时观看绘制！）
node bin/powereda.js route --manifest out/case1/PowerEDA-Buck-Case1_manifest.json --out-dir out/case1 --headless
# 可选实时桌面端可视化模式（直接在嘉立创桌面端实时绘制并保留窗口供 2D/3D 查验）：
# node bin/powereda.js route --manifest out/case1/PowerEDA-Buck-Case1_manifest.json --out-dir out/case1 --live-ui --preview-3d
# 3) 运行电源专项审查（直读真实 .epcb2 铜皮）
node bin/powereda.js audit --manifest out/case1/PowerEDA-Buck-Case1_manifest.json --md out/case1/audit_2a.md
# 4) 调用本机嘉立创桌面端导出 2200px 真实原理图 PNG、PCB 真实画布 PNG 与实体 BBox 叠压体检
node scripts/desktop-capture.js "<manifest 中 eprj3Path 的值>" out/desktop case1
# 5) 一键导出制造资料（Gerber ZIP / BOM / SMT 坐标 / 3D STEP）并校验产物完整性与官方格式合规
node bin/powereda.js export --manifest out/case1/PowerEDA-Buck-Case1_manifest.json --out-dir out/case1/manufacturing
# 6) 需求变更：2A -> 3A 增量改版（ECO）与改版前后量化复验
node bin/powereda.js revise --manifest out/case1/PowerEDA-Buck-Case1_manifest.json --new-spec examples/case1-buck-12v-5v-2a/spec_eco_3a.json --out-dir out/case1_eco --headless
```

### 案例 2：5V → 12V / 0.5A Boost 升压设计（含 RHPZ 与 SW/FB 隔离）
```bash
node bin/powereda.js generate --spec examples/case2-boost-5v-12v-0.5a/spec.json --name PowerEDA-Boost-Case2 --out-dir out/case2 --headless
node bin/powereda.js route --manifest out/case2/PowerEDA-Boost-Case2_manifest.json --out-dir out/case2 --headless
node bin/powereda.js audit --manifest out/case2/PowerEDA-Boost-Case2_manifest.json --md out/case2/audit.md
```

### 案例 3：AC 7.5V → DC 5V / 0.25A 单相桥式整流滤波 + LDO 稳压
```bash
node bin/powereda.js generate --spec examples/case3-rectifier-ac9v-dc5v/spec.json --name PowerEDA-Rect-Case3 --out-dir out/case3 --headless
node bin/powereda.js route --manifest out/case3/PowerEDA-Rect-Case3_manifest.json --out-dir out/case3 --headless
node bin/powereda.js audit --manifest out/case3/PowerEDA-Rect-Case3_manifest.json --md out/case3/audit.md
```

### 案例 4（附加对照）：刻意埋错的“隐患 Buck 板”专项审查 & 案例 7（独立安全审查缺陷对照）
```bash
node bin/powereda.js audit --fixture examples/case4-flawed-board-audit/flawed_buck.json
node bin/powereda.js safety-audit --fixture examples/case7-safety-flawed-boards/flawed_hv_insulation_and_protection.json
node bin/powereda.js safety-audit --fixture examples/case7-safety-flawed-boards/flawed_missing_params_unknown.json
```

### 独立安全审查与正式发布签核

以下为命令模板。请先生成对应工程、Gerber 和仿真报告，使用经核对的安全配置与人工签核文件。示例路径不代表仓库已附带签核。
```bash
# 1) 对真实工程 + 绝缘/散热安全配置 + Gerber 压缩包 + NGSpice 仿真报告执行独立安全审查
node bin/powereda.js safety-audit \
  --manifest out/case5/PowerEDA-Buck4L-Pro_manifest.json \
  --safety-profile safety.json \
  --gerber out/case5/manufacturing/PowerEDA-Buck4L-Pro_Gerber.zip \
  --sim-report out/sim/pro/simulation.json \
  --out out/case5/safety.json \
  --md out/case5/safety_report.md

# 2) 正式生产发板签核导出（强校验版本、.epcb2/Gerber/Simulation SHA-256 防篡改、0 CRITICAL/UNKNOWN、全部 WARNING 签核，
#    并自动物理分仓为 fab_upload/ 与 review_pack/，拦截 *-design.zip 误当 Gerber 上传）
node bin/powereda.js export \
  --manifest out/case5/PowerEDA-Buck4L-Pro_manifest.json \
  --release \
  --require-sim \
  --safety-report out/case5/safety.json \
  --sim-report out/sim/pro/simulation.json \
  --sign-off out/case5/signoff.json \
  --out-dir out/case5/release_mfg
```
> ⚠️ **工程定位声明**：`safety-audit` 为打板前工程辅助安全审查工具，不等同于第三方安规认证（IEC / UL / CCC）；`CRITICAL` 或 `UNKNOWN`（关键安全参数缺失）均禁止安全放行（退出码 `2`），未执行的仿真、温升实测与耐压试验绝不标记为 `PASS`；普通 `export` 仅用于工程调试（输出 `exportMode: "DEBUG_ONLY"`），正式发板必须通过 `export --release` 签核门禁。

### 只读 PCB 布线质量与拓扑审查
```bash
# 对任意 .eprj3 / .epcb2 工程运行 20 项只读几何与电力电子专项布线质量分析（含可复现指纹与 4 级证据划分）
# 结论独立于 100 分制得分，统一输出三态 verdict：ANALYSIS_PASS / ANALYSIS_BLOCKED / ANALYSIS_INCOMPLETE
node bin/powereda.js routing-review \
  --eprj3 <path/to/board.eprj3> \
  --spec examples/case6-halfbridge-80v-30a-eg2106/spec.json \
  --gerber <optional_board_Gerber.zip> \
  --min-clearance-mil 6 \
  --out out/routing_review.json \
  --md out/routing_review.md
```
- **覆盖能力**：真实 `.epcb2` 铜箔几何连通与异网冲突分离（含保守误差传播 `δ_err` 与解析 ARC 复核）、5 类跨层过孔/焊盘模型、Yen K 最短路径 `traceNetPath`、`COMPONENT_INTERNAL_EDGE` 隔离（不计入 PCB 铜箔长度与面积）、5 mil 并集位图占用率 `κ_occ` + 切面资源压力 `ψ_res`、3 模式 MST 绕行系数、5 类参考地铜箔与跨层回流过孔、Buck/Boost（独立 `BOOST_OUTPUT_COMMUTATION_LOOP`）/半桥功率回路与严格闭环证明、半桥 `GATE_DRIVE_SEGMENTS` + 4 完整驱动子回路 + 6 类分项对称性、低阻采样并联与 Kelvin 四线核验、拓扑交叉确认开关节点、独立 Gerber 逐文件 SHA-256 / 多轮廓板框 / 5 级钻孔重复冲突 / 共同特征层配准。
- **真实半桥基线**：见 [`docs/routing-review/case6-halfbridge-rev4b-baseline.md`](routing-review/case6-halfbridge-rev4b-baseline.md)（严格只读分析，不修改原 PCB，缺少 Gerber 时如实输出 `ANALYSIS_INCOMPLETE`）。
- **静态分析边界**：本模块为静态几何与规则分析引擎，不等同于 SPICE、3D EM、SI/PI 仿真或实测硬件验收。

### 案例 5（旗舰 4 层双路）：12V → 5V/2.5A + 3.3V 低噪后级 LDO + 主动防反接 P-MOSFET & 硬件 UVLO
```bash
node bin/powereda.js generate --spec examples/case5-buck-4layer-pro-dual-rail/spec.json --name PowerEDA-Buck4L-Pro --out-dir out/case5 --headless
node bin/powereda.js route --manifest out/case5/PowerEDA-Buck4L-Pro_manifest.json --headless
node bin/powereda.js audit --manifest out/case5/PowerEDA-Buck4L-Pro_manifest.json --pcb-report out/case5/PowerEDA-Buck4L-Pro_pcb_report.json --md out/case5/audit.md
```

### 案例 6（4 层 2oz 半桥设计验证）：80V / 30A 目标规格 REV4 及 80V / 5A 外接采样变体（`spec-external.json`）
```bash
# 标准板载采样半桥（80V/30A 目标规格，需外置散热器与实物实测）
node bin/powereda.js generate --spec examples/case6-halfbridge-80v-30a-eg2106/spec.json --name PowerEDA-HalfBridge-80V30A-REV4 --out-dir out/case6 --headless
node bin/powereda.js route --manifest out/case6/PowerEDA-HalfBridge-80V30A-REV4_manifest.json --headless
node bin/powereda.js audit --manifest out/case6/PowerEDA-HalfBridge-80V30A-REV4_manifest.json --pcb-report out/case6/PowerEDA-HalfBridge-80V30A-REV4_pcb_report.json --md out/case6/audit.md

# 外接串联电流采样半桥变体（80V/5A，T44001 M4 功率柱 + J7/J8 外接采样回路）
node bin/powereda.js generate --spec examples/case6-halfbridge-80v-30a-eg2106/spec-external.json --name PowerEDA-HB-5A-EXT --out-dir out/hb-ext --headless
node bin/powereda.js route --manifest out/hb-ext/PowerEDA-HB-5A-EXT_manifest.json --headless
```

### 一键端到端复现基础案例（含实机 EDA）
```bash
node scripts/run-all-cases.js --live
```

### 两级门禁口径（明确区分「离线自动化验证」与「需实机 EDA」）

| 命令 | 是否需要 `lceda-pro` | 覆盖内容 | 输出口径 |
|---|---|---|---|
| `npm test` | 否 | 150 项离线自动化测试（含真实 NGspice 46 WASM 求解、原有 66 项计算/选型/HV 间距边界/铺铜几何/格式负测/v0.8.0 7 大埋错与防篡改门禁、`v0.9.0` 36 项阶段二 PCB 布线质量与拓扑分析测试，以及 `v0.10.x` ECO 门禁/仿真发板门禁/自由选芯/自适应布局/Gerber 完整性与镀通孔校验测试） | Node `node --test` |
| `node scripts/run-all-cases.js` | **否**（OFFLINE 层，永不调用 `lceda-pro`） | 6 个样例 calc 结构校验 + Case 4 隐患板拦截（≥6 `CRITICAL`）+ HV 口径一致性（calc / DRC / 审计 / 过孔 23mil + 共享自举配对分类，`BOOT_A` 属 HV）+ 半桥离线布线自检（读受跟踪 fixture `test/fixtures/halfbridge-rev4b-pads.json`，严格 `23mil`，缺 fixture 直接失败）+ `docs/verification/*.json` 证据 schema | 末行打印 `ALL 13 VERIFICATION STEPS PASSED (8 commands + 5 checks) (OFFLINE ONLY — no lceda-pro EDA run)`，写出 `out/verify/run-all-cases-report.json` |
| `node scripts/run-all-cases.js --live` | **是**（LIVE 层） | Case 1+ECO / 2 / 3 / 5 / 6 的 `generate → route → audit --format-validate`，Case 5/6 追加 `export`（Gerber/BOM/PnP/3D STEP + 格式门禁），并校验 `--format-validate` 门禁（`ERROR=0`、`REF_DANGLING=0`） | 末行打印 `FULL LIVE EDA`；需本机安装并运行嘉立创 EDA 专业版 |

> `--live` 的制造导出（Gerber/BOM/PnP/STEP）与 `--format-validate` 官方格式校验**必须**在装有 `lceda-pro` 的机器上执行；离线层只做可在任意 Node.js 环境复现的确定性校验，不冒充实机结果。
