# PowerEDA：电源设计审查与改版 Skill

> **参赛话题**：`#嘉立创EDA AI生态热身赛`  
> **参赛赛道**：AI Agent 赛道（Agent Skill）  
> **官方 EDA 接入协议**：直接基于嘉立创官方内置命令行客户端 [命令行客户端 | 嘉立创EDA专业版用户指南](https://prodocs.lceda.cn/cn/api/guide/cli.html)（`lceda-pro` / `easyeda-pro` CLI，遵循 `doctor` / `mode` / `open` / `session` / `invoke --code-file` / `doc` / `format validate` 协议，无需第三方 MCP）  
> **实测验证环境**：`JLCEDA Pro 4.1.128.eafc08c8`（半离线模式 `HALF_OFFLINE`）· Node.js v18/v20/v22（零第三方 npm 依赖）· 版本 `v0.10.2`

面向电源硬件工程师的跨模型开源 **Agent Skill**，直连嘉立创 EDA 专业版官方内置 CLI（`lceda-pro`）与 `.eprj3` 文件夹工程（**零第三方 `.eext` 插件、零外部 MCP、零 npm 依赖**），支持 **2 层 / 4 层（`TOP / IN1_GND / IN2_PWR / BOT_GND`）电源板辅助设计**，覆盖 **Buck、四层防反接+UVLO+双路 Buck Pro、Boost、单相桥式整流、LDO、80V/30A 目标规格四层半桥驱动及 80V/5A 外接电流采样半桥变体**，打通 **「需求对齐 → 工程计算与自由选芯 → 离线 NGspice 功率级仿真 → 规范真连线原理图（含极性/短路预检）→ 自适应板框/封装碰撞消解与零锐角自定义 PCB 布线（禁用自动布线）→ 18+ 项 `.epcb2` 审查与 5 态安全门禁（联动仿真 SHA-256）→ `fab_upload/` 与 `review_pack/` 物理分仓交付 → ECO 增量改版与 `pipeline` 一键闭环」**。

---

## 工程验证成熟度分级（边界声明）

为避免将软件仿真/规则校验误解为已完成实物认证，本仓库严格区分以下三个验证等级：

| 验证等级 | 含义与判定标准 | 本项目当前状态 |
|---|---|---|
| **1. 设计验证** | 原理图生成、自定义 PCB 布线、原生 DRC=0、官方格式校验=0、静态审查与离线 NGspice 开环仿真可复现 | ✅ **已完成**（Buck / Buck Pro / Boost / Rectifier / Half-Bridge 均有脚本与报告可复现；部分半桥变体如外接采样版 `R6` 仍有明确暴露的安全/线宽阻断项待整改） |
| **2. 样机验证** | 实际下单打板、焊接、通电带载测试与实测纹波/温升数据闭环 | ⏳ **待开展**（当前无实物打板焊接与满载温升实测数据，30A / 5A 等载流指标为计算与规则设计目标） |
| **3. 生产验证** | 完成单点故障保护闭环、绝缘/爬电叠层确认、可靠性/高低温老化与全部 `WARNING` 人工签核 | ⏳ **未达到**（独立 `safety-audit` 在缺少实测/安规参数时按 fail-closed 输出 `BLOCKED`，绝不替代 IEC / UL / CCC 认证） |

---

## 🧭 评委 60 秒离线复现与验真清单（零 npm 依赖 · 无需安装嘉立创 EDA）

在任意安装 **Node.js `>= 18`** 的机器上克隆本仓库后，直接执行以下 4 组命令即可完整复验核心工程能力（全离线、不访问网络）：

```bash
# 1) 全量 150 项离线单元测试（含真实 NGspice 46 WASM 求解、Gerber 缺层/空文件/缺镀通孔拦截、ECO 退出码、自由选芯、自适应布局与阶段二 36 项布线质量分析）
npm test
# 预期：# tests 150 / # pass 150 / # fail 0（退出码 0）

# 2) 13 步离线工程校验（6 个样例计算书结构 + 隐患板拦截 + 23mil 高压口径一致性 + 半桥离线布线自检 + 验证证据 Schema）
node scripts/run-all-cases.js
# 预期：ALL 13 VERIFICATION STEPS PASSED (8 commands + 5 checks) (OFFLINE ONLY)（退出码 0）

# 3) 真实 NGspice 46 WASM 电路仿真与交互波形页（可直接在浏览器打开 out/sim/boost_judge/boost_nom_full.html）
node bin/powereda.js simulate --spec examples/case2-boost-5v-12v-0.5a/spec.json --sweep --out-dir out/sim/boost_judge
# 预期：4 工况全部 EXECUTED，规格模式全带宽纹波 21.71–25.36 mVpp（≤ 120 mVpp 门限），生成交互波形 HTML、CSV 与含 .save 的 *_lceda.cir

# 4) 刻意埋错的隐患板与安全缺陷拦截对照（验证 fail-closed 绝不虚假 PASS；--fixture 演示模式默认退出 0，真实工程门禁未过返回退出码 2）
node bin/powereda.js audit --fixture examples/case4-flawed-board-audit/flawed_buck.json
node bin/powereda.js safety-audit --fixture examples/case7-safety-flawed-boards/flawed_missing_params_unknown.json
# 预期：Case 4 输出 verdict=FAIL（9 CRITICAL / 3 WARNING / 2 PASS）；Case 7 输出 releaseDecision=BLOCKED（canRelease=false，2 CRITICAL / 23 UNKNOWN）
```

> 若本机已安装嘉立创 EDA 专业版（`V4.1.120+`），再运行 `node bin/powereda.js detect` 与 `node scripts/run-all-cases.js --live` 即可执行全部 34 步实机原理图生成、自定义布线、官方 `format validate` 与分仓制造导出。

---

## ⚡ 30 秒上手：一句话让你的 AI 自动配齐（零插件、免手动配置）

打开任意支持 Skill 的 AI 客户端（**Antigravity / Codex / Claude Code / Cursor / Trae / QoderWork**），**直接复制下面这句话发送即可**：

```text
去 GitHub 找 shoufa56/PowerEDA-Skill，按照仓库里的 INSTALL_FOR_AI.md 帮我配好本地 Skill、运行自检并检测嘉立创 EDA CLI 连通性
```

> 🤖 **给 AI Agent 的确定性安装协议**：详见 [`INSTALL_FOR_AI.md`](./INSTALL_FOR_AI.md)（自动识别宿主 Skill 目录 → 零 `npm install` 克隆落盘 → 跑通全部单元测试 → 调用官方 `lceda-pro` 完成连通验收，无需用户手动导入任何扩展插件）。

配好后直接用自然语言启动你的第一块板子（内置 **≤1 轮轻量规格对齐 + 默认值确认**）：
- **设计新板**：`用 PowerEDA-Skill 帮我设计一块 24V 转 5V/2.5A 带防反接和 3.3V 辅助供电的四层双路电源板`
- **独立审查**：`用 PowerEDA-Skill 帮我审查这个电源板工程：<你的 .eprj3 路径>，输入 12V 输出 5V/2A`
- **增量改版**：`用 PowerEDA-Skill 把现有 Buck 工程电流从 2A 升级到 3A，锁定未受影响器件并输出前后对比`

---

## 离线电路仿真与波形查看

拿到完整仓库并安装 Node.js 后即可仿真。PowerEDA 随仓库提供[嘉立创官方扩展使用的 NGspice 46 WASM](vendor/ngspice/README.md)，无需另装仿真器、扩展或 npm 包。支持 Buck、Boost 和半桥的开环功率级。

```bash
# 先按规格估算 3A Buck，直接打开 out/sim/estimate/buck_nominal.html 看波形
node bin/powereda.js simulate --spec examples/case1-buck-12v-5v-2a/spec_eco_3a.json --out-dir out/sim/estimate

# 完成下文 Case 1 的改版后，按选型清单复核四个工况
node bin/powereda.js simulate --manifest out/case1_eco/PowerEDA-Buck-Case1_ECO_manifest.json --sweep --out-dir out/sim/eco
```

打开 `simulation.md` 查看计算值、仿真取值和告警。已有嘉立创 NGspice 扩展时，可导入 `*_lceda.cir` 再算一次。详见[仿真参数、CSV 对比与判定范围](docs/simulation.md)。

### 统一端到端自动闭环（`pipeline`：`设计 → 仿真 → 审查 → 有限次自动整改 → 复验`）

```bash
# 1) 离线闭环模式（零外部 EDA 依赖，自动执行计算、选型、极性预检、自适应布局、NGspice WASM 仿真、工程与安全审查、有限次自动整改与复验）
node bin/powereda.js pipeline --spec examples/case1-buck-12v-5v-2a/spec.json --offline --out-dir out/pipeline/buck

# 2) 全链路实机模式（驱动本地嘉立创 EDA 生成原理图、自定义布线、仿真、审查并在需要时触发 ECO 增量改版）
node bin/powereda.js pipeline --spec examples/case1-buck-12v-5v-2a/spec.json --live --optimize --out-dir out/pipeline/buck_live
```

## 嘉立创 EDA 专业版桌面端真图实测（设计验证级截图）

> 以下全部截图均由 **本机嘉立创 EDA 专业版（JLCEDA Pro 4.1.128）桌面端直接渲染导出**（原理图为原生 `sch_ManufactureData.getPngFile` 2200px 真图，PCB 为可见桌面端 `getCurrentRenderedAreaImage` 真实画布与逐层内电层截图）。**注：以下指标均为设计验证阶段软件与规则实测结果，尚未完成实物打板与满载温升实测。**

### 四层电源板实拍（0 锐角 · 0 飞线 · 0 DRC · 0 叠压）

| 四层设计案例 | 嘉立创桌面端原理图 | 顶层布线与铜皮岛 (`Top Layer`) | 内电层 2 电源平面 (`IN2_PWR`, Layer 16) | 设计验证指标与已知限制 |
|---|---|---|---|---|
| **案例 6：80V/30A 目标规格半桥驱动板 REV4**<br>（EG2106 + 双 150V/100A MOSFET + 4×2512 采样 + XT60 + 4 层 2oz） | ![Half-Bridge REV4 Schematic](docs/previews/hb_rev4_real_sch.png) | ![Half-Bridge REV4 Top](docs/previews/hb_rev4_real_pcb_top.png) | ![Half-Bridge REV4 IN2](docs/previews/hb_rev4_real_pcb_in2_pwr.png) | **设计验证**：114.3×70.1mm 4 层 2oz · 41 颗立创封装器件 · 0 飞线 · 0 DRC · `FMT-01/02` 0 错误 · `PCB-03` 0 锐角 · 0 叠压（最小 `50.7mil`）。<br>**已知限制（诚实披露）**：`THM-01` 依赖未入 BOM 的外置铝散热器假设（无实物 30A 连续温升数据）；独立 `safety-audit` 因缺少板载熔断器/绝缘协调参数/电解电容纹波与寿命证据处于 `BLOCKED`；另有 **80V/5A 外接采样变体**（`examples/case6-halfbridge-80v-30a-eg2106/spec-external.json`，本机实测 `PowerEDA-HB-5A-EXT-R6` 达成 0 飞线 0 DRC 0 叠压 50.7mil 与高压间距 25mil PASS，但独立 `safety-audit` 仍有 6 CRITICAL / 13 UNKNOWN 阻断项、`audit` 检出 `PCB-01` 线宽告警，尚未达到生产放行条件）。 |
| **案例 5：四层双路 Buck Pro**<br>（防反接 P-MOSFET `AOD4185` + `100k/15k` 硬件 UVLO + `5V/2.5A` Buck + `3.3V/0.3A` 后级 LDO） | ![Buck 4L Pro Schematic](docs/previews/buck4l_pro_real_sch.png) | ![Buck 4L Pro Top](docs/previews/buck4l_pro_real_pcb_top.png) | ![Buck 4L Pro IN2](docs/previews/buck4l_pro_real_pcb_in2_pwr.png) | **设计验证**：90.4×39.1mm 4 层 · 27 颗立创封装器件 · 0 飞线 · 0 DRC · `FMT-01/02` 全绿 · `audit --strict` 22/22 PASS；`UVLO-01` `100k/15k`（10.5V 下 `V_EN=1.37V ≥ 1.28V`）、`LDO-01` 压差与热计算通过、0 锐角、0 叠压（最小 `40.1mil`）。尚未进行实物打板实测。 |

### 基础拓扑与 ECO 增量改版对照（v4 缺陷自检 → Master 终版）

| 案例与阶段 | 嘉立创桌面端实测原理图 | 嘉立创桌面端实测 PCB | 关键实测指标（原生 `PCB_Drc` + `getPrimitivesBBox`） |
|---|---|---|---|
| **优化前实机自检（v4）** | ![Buck Before Schematic](docs/previews/buck_before_real_sch.png) | ![Buck Before PCB](docs/previews/buck_before_real_pcb.png) | **自检暴露真问题**：原理图压入 A4 标题栏、导线蓝字重影 (`SSW`/`ENN`/`VIN×8`)；PCB 存在 **4 对真实封装叠压** (`C6↔J2` 叠 65.9mil、`F1↔J1` 叠 35.5mil、`C3↔U1`、`D1↔F1`) 且丝印旋转压焊盘、缺可见大面积铜皮岛 |
| **案例 1 Buck 12 V → 5 V / 2 A** | ![Buck 2 A 原理图](docs/previews/buck_master_real_sch.png) | ![Buck 2 A PCB](docs/previews/buck_master_real_pcb.png) | C4、C5 各 22 µF / 25 V（0805），总标称 44 µF，估算有效值 41.492 µF。零飞线、零 DRC、零元件叠压，最小间距 54.5 mil。 |
| **案例 1 ECO 2 A → 3 A** | ![Buck 3 A 原理图](docs/previews/buck_eco_master_real_sch.png) | ![Buck 3 A PCB](docs/previews/buck_eco_master_real_pcb.png) | 锁定 12 个器件，原位升级 L1 和 C4、C5。两颗 22 µF / 25 V 换为 1206，估算有效总容值 42.24 µF。标题、电感及纹波标注同步更新。零飞线、零 DRC、零元件叠压，最小间距 54.5 mil。 |
| **案例 2 Boost 5 V → 12 V / 0.5 A** | ![Boost 原理图](docs/previews/boost_master_real_sch.png) | ![Boost PCB](docs/previews/boost_master_real_pcb.png) | C3、C4 各 10 µF / 25 V，有效总容值估算为 16.28 µF。零飞线、零 DRC、零元件叠压，最小间距 55.4 mil。**校准后开环仿真标称纹波 `24.71 mVpp`（`SIM_PASS`，≤ 120 mVpp 门限；4 角点 `21.93–25.35 mVpp`，最低输入满载呈开环稳压 `SIM_WARNING`；含 `TT=0` 肖特基模型与 `2 nH` 封装回路电感工程估算参数），并已完成嘉立创桌面 `NGspice 仿真 v1.11.2` 扩展 CSV 逐点比对（6,196 点 `Δ = 0`）**，见[诊断记录](HANDOFF.md)。 |
| **案例 3：整流 AC7.5V → DC5V（v0.7.0）** | ![Rectifier Master Schematic](docs/previews/rect_master_real_sch.png) | ![Rectifier Master PCB](docs/previews/rect_master_real_pcb.png) | **80.3×37.1mm 圆角 · 0 飞线 · 0 DRC · 0 锐角 · 0 格式错误 · 16/16 全绿 PASS**<br>**左黑右绿真实 AC/DC 物理隔离禁铜区 + 丝印警戒线**，**4 区覆铜岛**（顶层 `VRECT` + `VOUT` SOT-223 大散热铜皮 + DC 侧顶/底 `GND`）+ **35 颗过孔**，**0 条底层非 GND 走线**，**0 叠压**（最小间距 `44.5mil / 1.13mm`） |

---

## 核心工程亮点（直击真实电源痛点）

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

## 目标验收表（逐项对齐立项目标）

| 序号 | 立项目标维度 | 验收标准 | 完成状态 | 实测核验依据 |
|---|---|---|---|---|
| 1 | 电源参数计算引擎 | 支持 Buck、Boost、LDO、单相桥式整流滤波及 80V/30A 目标规格半桥驱动，输出电感/饱和电流、纹波、E96 分压、UVLO 启机阈值、后级 LDO 压差热裕量、DC-Bias、过压、条件热降额及 IPC-2152 线宽约束 | ✅ 已完成 | `npm test`（150 项离线单测，含 NGspice WASM 求解、共享 `validatePowerSpec`、v0.8.0 7 项 P1 安全埋错拦截、v0.9.0 阶段二 36 项 PCB 布线质量分析与 v0.10.x Gerber/ECO/自适应布局门禁） |
| 2 | 立创商城真实封装选型 | 拒绝 `C99` 伪编号与无封装器件，100% 采用立创商城实测带封装料号并导出 BOM | ✅ 已完成 | `test/parts.test.js` + 全案例实测 `BOM-01` 100% 合规 |
| 3 | 规范 `.eprj3` 真连线原理图生成 | 正交母线 + T 型节点 + 功能区框 + 避让 A4 标题栏 + 无分段重影文字 + 预期网表闭环核验 | ✅ 已完成 | 全部工程均经桌面端 2200px 真图复核，`wireErrors=[]`、`overlapCount=0`、`drcErrorCount=0`、0 `$1N` 孤岛网 |
| 4 | 电源约束零锐角自定义 PCB 布局布线 | **禁用 `autoRouting`**；写入原生 `PCB_Drc`（含 `device2device=20mil`）+ 真实 BBox 手焊级零叠压布局 + 零锐角 135°/90° 自定义布线 + 2/4 层铜皮岛与 M3 孔 | ✅ 已完成 | 半桥 REV4、Buck 4L Pro 及基础案例全部实测 `ratlinesTotal=0`、`drcCount=0`、`PCB-03` **0 锐角/0 怪角**、**0 叠压** |
| 5 | 电源专项裕量与焊盘级间距/DFM/防锐角/格式/EMI/散热审查 + 制造文件导出 | Fail-Closed 直读 `.epcb2` 实测铜皮、悬空铺铜（`FMT-01`）、官方 `format validate`（`FMT-02`）、走线角度（`PCB-03`）、焊盘级电压分级间距（`PCB-02`）与实体 BBox；支持一键导出 Gerber/BOM/PnP/3D STEP 与产物核验 | ✅ 已完成 | 隐患板拦截 **9 项 `CRITICAL`**；`node scripts/run-all-cases.js --live` **34/34 全通过**（全部 6 套工程 `FMT-01/02` 零错误零 `REF_DANGLING`、Case 5/6 制造导出 4 格式全通过、半桥磁盘 `.epcb2` `PCB-02 = 26.9mil PASS`） |
| 6 | 增量改版与量化 ECO 复验 | 锁定未受影响器件，原位替换受影响器件（含跨封装引脚微桥接）并联动更新 PCB 线宽与热过孔，输出前后量化对比 | ✅ 已完成 | 案例 1 `2A→3A` ECO：锁定 12 器件、替换 3 器件、线宽 40→60mil、`CRITICAL` 从 **2 → 0**、0 飞线 0 DRC 0 叠压 |
| 7 | 可复现案例、一键 AI 安装与多模型验证 | 统一版本与样例 | Google、DeepSeek、OpenAI 三组回归通过 | 6 个案例、`INSTALL_FOR_AI.md`、`scripts/desktop-capture.js` 与 [v0.10.2 实测记录及限制](benchmarks/model-compatibility.md) |

---

## 手动安装与环境准备（如不使用上方 AI 一键配齐）

1. 安装 **Node.js `>= 18.0.0`**（本项目**零第三方 npm 依赖**，无需 `npm install`）。
2. 安装 **嘉立创 EDA 专业版桌面客户端 `v4.1.120+`**（实测版本 `JLCEDA Pro 4.1.128`，默认半离线模式即可）。
3. 克隆仓库并验证环境：
   ```bash
   git clone https://github.com/shoufa56/PowerEDA-Skill.git
   cd PowerEDA-Skill

   # 1. 运行离线单元测试、NGspice 求解及计算与隐患板审查（无需打开 EDA）
   npm test
   node scripts/run-all-cases.js

   # 2. 探测本机嘉立创 EDA CLI 环境
   node bin/powereda.js detect
   ```
4. **在 Agent 宿主中加载 Skill**：将 [SKILL.md](./SKILL.md) 放入你的 Agent Skill 目录（支持 Google Antigravity、Claude Code、Codex、Cursor、Trae、QoderWork 等），或直接让 AI 执行 [INSTALL_FOR_AI.md](./INSTALL_FOR_AI.md)。

---

## 可复现测试案例与预期结果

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
node scripts/desktop-capture.js D:/lceda-pro/LCEDA-Proprojects/PowerEDA-Buck-Case1/PowerEDA-Buck-Case1.eprj3 out/desktop case1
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

### 独立打板前安全审查与正式发布签核门禁（`v0.10.0`，5 态门禁 + 仿真联动 + 交付分仓）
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

### 独立只读 PCB 布线质量与电力电子拓扑审查（`v0.9.0`，阶段二 `routing-review`）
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
- **真实半桥基线**：见 [`docs/routing-review/case6-halfbridge-rev4b-baseline.md`](docs/routing-review/case6-halfbridge-rev4b-baseline.md)（严格只读分析，不修改原 PCB，缺少 Gerber 时如实输出 `ANALYSIS_INCOMPLETE`）。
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

---

## 仓库目录结构

```text
PowerEDA-Skill/
├── SKILL.md                           # 跨宿主 Agent Skill 标准说明（含 ≤1 轮需求对齐、spec.json Schema 与发板前复核引导）
├── INSTALL_FOR_AI.md                  # AI Agent 一句话自动配置、离线自检与嘉立创官方 CLI 连通验收协议
├── AGENTS.md                          # Codex / Claude Code 等多 Agent 自动读取的协作铁律与避坑指南
├── README.md                          # 30 秒上手、桌面端真图画廊、线宽线距规范与验收表
├── bin/powereda.js                    # 统一 CLI (detect/lookup/calc/generate/route/audit/safety-audit/routing-review/simulate/export/revise/pipeline)
├── lib/
│   ├── calc/                          # Buck / Boost / LDO / Rectifier / HalfBridge / 自由选芯参数联动 / E96 / DC-Bias / IPC-2152 引擎
│   ├── eda/                           # lceda-pro CLI 稳健桥接客户端 (client.js) + 制造资料导出、防误传校验与 fab_upload/review_pack 分仓器 (exporter.js)
│   ├── parts/lcsc-selector.js         # 立创商城正规 C 编号、Datasheet 检索、自由选芯解析与真实封装强校验选型器
│   ├── pipeline/autopilot.js          # 端到端自动闭环总控引擎（Design -> Simulate -> Audit/Safety -> Auto-Remediate -> Re-Verify）
│   ├── schematic/                     # 拓扑蓝图（动态引脚映射 + 极性/母线短路预检与自动修正）+ 正交母线/T型节点真连线引擎
│   ├── pcb/                           # 原生 PCB_Drc 规范模块 + 自适应板框/封装碰撞消解布局器 + 零锐角 135°/90° 自定义布线器（禁自动布线）
│   ├── audit/                         # .epcb2 V3 日志+封装焊盘直读解析器 + 18+ 项电源专项审查器（含 FMT-01/02、PCB-02/03 + 发板前人工终检清单）
│   ├── safety/                        # 独立打板前安全审查引擎（SAFE-01~14 绝缘与FMEA / 器件应力 / 多工况热矩阵 / 过孔载流 / EMI回流 / Gerber制造 / 首板测试计划）
│   ├── pcb-routing-review/            # 只读 PCB 布线质量与电力电子拓扑专项分析引擎（20 项加权检查、误差传播、traceNetPath、双拥塞、功率/驱动/采样/开关节点/地回流/Gerber 审查）
│   ├── sim/                           # NGspice 求解、波形分析和离线查看器
│   └── revise/reviser.js              # 增量改版 (ECO) 原位替换、跨封装引脚微桥接与前后量化对比引擎
├── scripts/
│   ├── run-all-cases.js               # 一键可复现验证脚本（离线 / 实机双模式）
│   ├── desktop-capture.js             # 嘉立创桌面端真图导出与原生 getPrimitivesBBox 实体叠压自检器
│   └── render-preview.js              # 本地离线 .esch2/.epcb2 SVG+PNG 预览脚本
├── docs/previews/                     # 嘉立创桌面端实测原理图与 2/4 层 PCB 对比图集
├── docs/routing-review/               # 真实 80V/30A 半桥 REV4B 阶段二只读布线质量基线报告（JSON + Markdown）
├── examples/                          # 6 个完整可复现测试案例及 ECO 变更规格
├── benchmarks/model-compatibility.md  # 多模型厂商横向实测记录（v0.10.2 统一基准，已实测/待验证逐项标注）
├── docs/verification/                 # 受版本控制的本轮验证证据摘要（v0.7.0-evidence.json，不含 out/ 大目录）
├── vendor/ngspice/                    # 固定版本的 WASM 引擎、校验值和上游许可
└── test/                              # 离线回归和 NGspice 求解测试
```

---

## 参赛话题

`#嘉立创EDA AI生态热身赛`
