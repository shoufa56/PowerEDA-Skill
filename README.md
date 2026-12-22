# PowerEDA：电源设计审查与改版 Skill

> **参赛话题**：`#嘉立创EDA AI生态热身赛`  
> **参赛赛道**：AI Agent 赛道（Agent Skill）  
> **官方 EDA 接入协议**：直接基于嘉立创官方内置命令行客户端 [命令行客户端 | 嘉立创EDA专业版用户指南](https://prodocs.lceda.cn/cn/api/guide/cli.html)（`lceda-pro` / `easyeda-pro` CLI，遵循 `doctor` / `mode` / `open` / `session` / `invoke --code-file` / `doc` / `format validate` 协议，无需第三方 MCP）  
> **实测验证环境**：`JLCEDA Pro 4.1.128.eafc08c8`（半离线模式 `HALF_OFFLINE`）· Node.js v22（零第三方依赖）· 版本 `v0.6.1`

面向电源硬件工程师的跨模型开源 **Agent Skill**，深度接入嘉立创 EDA 专业版内置 CLI（`lceda-pro`）与 `.eprj3` 文件夹工程，支持 **2 层 / 4 层（`TOP / IN1_GND / IN2_PWR / BOT_GND`）工业级电源板设计**，覆盖 **Buck、四层防反接+UVLO+双路 Buck Pro、Boost、单相桥式整流、LDO 及 80V/30A 2.4kW 四层 2oz 工业半桥驱动板（EG2106 + 双 150V/100A MOSFET）**，打通 **「电气参数计算 → 立创商城真实封装选型 → 规范真连线原理图生成 → 电源分级 DRC（含器件实体间距 `device2device`）与真 BBox 手焊级四层 PCB 布局布线（禁用自动布线）→ 17 项电源与半桥工业专项审查（含 `HB-01~04`、`EMI-03`、`DFM-01`）→ 嘉立创桌面端逐层真图自检 → 需求变更增量改版（ECO）复验」** 完整工程闭环。

---

## 核心工程亮点（直击真实电源痛点）

1. **立创商城真实封装强约束（拒绝 C99 伪编号 + 任意规格实时动态搜库）**
   - 严苛校验所有入库器件的 `supplierId`（正则校验正规 C 编号，拦截 `C99xxxxxxx` 社区伪编号与 `作废` 料号）、`symbolUuid` 与 `footprintUuid`，杜绝“原理图能画、PCB 无封装/贴片无现货”的常见问题；当用户提出非常规输出电压/阻值（内置精选库误差 `> 1%`）时，自动调用 `eda.lib_Device.search` 实时检索立创商城正规基础库现货料号。
   - 导出带真实 C 编号、封装与关键额定应力参数的 CSV / Markdown BOM。
2. **工业参考设计级原理图（浅灰蓝虚线圆角分区 + 全器件耐压/精度参数 + 左下角 Design Notes 栏）**
   - 通过 `lib/schematic/wire-router.js` + 嘉立创原生 `sch_PrimitiveWire.create` 绘制紧凑正交功率母线、底部公共 GND 母线、局部 `EN` 上拉（消除穿底绕线）、标准 T 型节点圆点、浅灰蓝细虚线圆角功能分区框，并在左下角对称补齐专业 **Design Notes & Key Parameters** 规格摘要框。
   - 整图避开右下角 A4 标题栏，关闭分段导线重复蓝字，自动给每颗电容/电阻/电感/保护器件标注完整工程应力参数（如 `10uF/50V`、`100nF/50V`、`22uF/25V`、`15uH/3.4A`、`78.7kΩ 1%`、`PPTC 2A/36V`、`SMBJ15A`），并在生成后比对 `sch_Netlist.getNetlist('JLCEDA')` 预期网表，强制保障 **0 `$1N` 孤岛网络、0 错连短路、0 重叠、0 ERC 错误**。
3. **禁止使用嘉立创自动布线 —— TI EVM 级多区实心铜皮岛 + 紧凑圆角模块化布局 + 屏蔽过孔阵 + `--live-ui` 实时桌面端可视化**
   - **原生 `PCB_Drc` 线宽/线距/器件实体间距写入（`lib/pcb/rules.js`）**：布线前直接通过 `pcb_Drc.createNetClass`（全不透明 `alpha: 255` 工程色系）+ `overwriteCurrentRuleConfiguration` + `overwriteNetRules` 将分级电源规范及 **`device2device = 0.508 mm (20 mil)` 器件实体防叠压 DRC** 固化到 `.epcb2` 工程：

| 网络类 | 典型网络 | 标准化干线线宽（1oz Cu, ΔT≤15°C） | 细间距引脚颈缩 | 干线最小线距 | 铺铜安全间距 |
|---|---|---|---|---|---|
| `PWR_AC` | `AC_IN`, `AC_L`, `AC_N` | **30 mil** (0.76mm) | — | **≥ 20 mil** (0.51mm) | **20 mil** |
| `PWR_MAIN` | `VIN_RAW`, `VIN`, `VOUT`, `VRECT` | **0.5A: 24mil / 1A+: 30mil / 2A: 40mil / 3A+: 60mil** | 12 mil（仅 SOT-23-6 出口） | **≥ 12 mil** (0.31mm) | **12 mil** |
| `PWR_SW` | `SW` | **≤1A: 30mil / 2A: 40mil / 3A+: 60mil** | 12 mil | **≥ 12 mil**，距 `FB` **≥ 50 mil** | **12 mil** |
| `SIG_FB` | `FB` | **10 mil** (0.25mm) | 10 mil | **≥ 10 mil**，距 `SW` **≥ 50 mil** | **12 mil** |
| `SIG_CTRL` | `BST`, `EN` | `BST` **12 mil** / `EN` **10 mil** | 10 mil | **≥ 10 mil** | **12 mil** |
| `GND_PLANE` | `GND` | **底层整板实心 GND 参考平面** + 24 mil 南向对齐缝合过孔 + 0.3/0.6mm 散热过孔阵 | 12 mil | **≥ 12 mil** | **12 mil** |

   - **大师级紧凑模块化布局 + `R=2.0mm` 圆角板框 + TI EVM 级多区铜皮岛（`lib/pcb/placer.js` + `pipeline.js`）**：告别“一字糖葫芦”，采用双层保护入口（`F1` 叠置于 `D1` TVS 上方紧贴 `J1.GND`）、**4 颗对称 M3 安装孔**、基于真实 `getPrimitivesBBox` 保证全部器件 **`≥ 44.5–55.4 mil` 手焊间隙零叠压**、顶层按优先级灌注 **`PWR_SW_ISLAND` / `PWR_VIN_ISLAND` / `PWR_VOUT_ISLAND` + 整板 `GND_TOP_POUR`** 铜皮岛、底层完整 `GND` 参考平面（整流板在交流初级侧自动保留 **AC/DC 铜皮物理隔离禁布区 + 丝印隔离警戒线**）、贴身散热过孔阵与沿板边 **GND 屏蔽缝合过孔阵（Via Fence）**、丝印自动水平归正与工业铭牌分隔线。
   - **45° 直线优先 + 远端凯尔文反馈取样（`lib/pcb/grid-router.js`）**：对齐功率干线直出或对称 45° 倒角；`R2` 反馈采样严格跳过电感 `L1`/二极管 `D1` 噪点，从最末级输出电容焊盘干净引出（True Kelvin Sense）；支持 **`--live-ui` 实时桌面端绘制模式**（可视化直驱嘉立创窗口并保留窗口供 2D/3D 查验）与 `--headless` 一键静默复现双模式。
4. **直读 `.esch2`/`.epcb2` 落盘工程（支持任意第三方 `.eprj3`）+ 桌面端真图自检与 16 项专项审查**
   - 直接按 EasyEDA V3 日志文档规则解析任意 `.eprj3` 工程的 `.esch2` 与 `.epcb2`，自动提取全部器件立创 C 编号、封装与电应力参数，量化审查电感饱和裕量、电容耐压与 MLCC DC-Bias 折损、TVS 钳位裕量、热结温与散热过孔数、功率干线实测线宽、跨网络实测最小安全间距、**真实封装 BBox 器件零叠压与手焊间隙（`DFM-01`）**、SW-FB 欧氏隔离间距、热环路距离及底层地平面完整度。
   - 内置 `scripts/desktop-capture.js` 直接驱动本机嘉立创 EDA 专业版桌面端导出 **2200px 原生原理图 PNG** 与 **PCB 真实画布渲染 PNG**，并回读每个器件的真实物理 BBox，杜绝“合成预览遮蔽真实封装叠压/文字乱码”的盲区。
5. **需求变更增量改版（ECO）闭环（支持改电流 & 改电压，含跨符号引脚微桥接与原理图同步刷新）**
   - 例如 `12V→5V/2A` 升级至 `12V→5V/3A`（或改压 `5V→3.3V`）：自动用新规格审查原板暴露 `CRITICAL` 过应力风险 → 锁定未受影响器件 → 原位升级受影响器件（跨封装 `0805 → 1206` 自动补微桥接线，同步更新原理图参数标注与标题栏）→ 联动升级功率线宽自定义重布（支持 `--live-ui` 实时观看）→ 在原生严格 DRC 规则下复验达到 **0 飞线、0 DRC、0 器件叠压、0 `CRITICAL`**。

---

## 嘉立创 EDA 专业版桌面端真图实测（含 4 层旗舰工业板与逐层内电层实拍）

> 以下全部截图均由 **本机嘉立创 EDA 专业版（JLCEDA Pro 4.1.128）桌面端直接渲染导出**（原理图为原生 `sch_ManufactureData.getPngFile` 2200px 真图，PCB 为可见桌面端 `getCurrentRenderedAreaImage` 真实画布与逐层内电层截图）。

### 旗舰四层工业板实拍（v0.6.0 新增）

| 旗舰四层工程 | 嘉立创桌面端原理图 | 顶层布线与铜皮岛 (`Top Layer`) | 内电层 2 电源平面 (`IN2_PWR`, Layer 16) | 实测闭环指标 |
|---|---|---|---|---|
| **案例 6：80V/30A 工业半桥驱动板 REV4**<br>（EG2106 + 双 150V/100A MOSFET + 4×2512 合金采样 + 60A XT60 + 4 层 2oz） | ![Half-Bridge REV4 Schematic](docs/previews/hb_rev3_real_sch.png) | ![Half-Bridge REV4 Top](docs/previews/hb_rev3_real_pcb_top.png) | ![Half-Bridge REV4 IN2](docs/previews/hb_rev3_real_pcb_in2_pwr.png) | **114.3×70.1mm 4 层 2oz · 41 颗立创实测器件 · 0 飞线 · 0 DRC · 16/16 PASS（独立 `.eprj3` 14/14 PASS）**<br>修复旧版 REV2 全部 10 颗错贴 C 编号、100V 管雪崩击穿、18A 端子过载、4.5W 采样过热及 3 处 TO-220 叠压；**0 锐角走线 · 0 非 45° 斜线（`PCB-03` PASS）**，**14 区四层铺铜**（`GND`/`PGND` 星形隔离 + 3 块互不重叠 30A 倒角内电层铜岛）+ **89 颗过孔** + **7 示波器测试点** + **3 Mark 点** + **0 叠压（最小 `50.7mil`）** |
| **案例 5：四层双路 Buck Pro**<br>（防反接 P-MOSFET `AOD4185` + 硬件 UVLO + `5V/2.5A` Buck + `3.3V` 低噪后级 LDO） | ![Buck 4L Pro Schematic](docs/previews/buck4l_pro_real_sch.png) | ![Buck 4L Pro Top](docs/previews/buck4l_pro_real_pcb_top.png) | ![Buck 4L Pro IN2](docs/previews/buck4l_pro_real_pcb_in2_pwr.png) | **90.4×39.1mm 4 层 · 27 颗立创实测器件 · 0 飞线 · 0 DRC · 18/18 PASS（独立 `.eprj3` 16/16 PASS）**<br>**0 锐角走线 · 0 非 45° 斜线（`PCB-03` PASS）**，**13 区四层铺铜**（完整实心 `IN1_GND` + `IN2` 三路倒角 `VIN/5V/3.3V` 电源岛 + 底层实心 `GND` 且 **0 条非 GND 走线**）+ **61 颗过孔** + **6 示波器测试点** + 双色上电指示灯 + 超短 `FB=9.3mm` (`SW↔FB=84.8mil`) + **0 叠压（最小 `40.1mil`）** |

### 基础拓扑与 ECO 增量改版对照（v4 缺陷自检 → Master 终版）

| 案例与阶段 | 嘉立创桌面端实测原理图 | 嘉立创桌面端实测 PCB | 关键实测指标（原生 `PCB_Drc` + `getPrimitivesBBox`） |
|---|---|---|---|
| **优化前实机自检（v4）** | ![Buck Before Schematic](docs/previews/buck_before_real_sch.png) | ![Buck Before PCB](docs/previews/buck_before_real_pcb.png) | **自检暴露真问题**：原理图压入 A4 标题栏、导线蓝字重影 (`SSW`/`ENN`/`VIN×8`)；PCB 存在 **4 对真实封装叠压** (`C6↔J2` 叠 65.9mil、`F1↔J1` 叠 35.5mil、`C3↔U1`、`D1↔F1`) 且丝印旋转压焊盘、缺可见大面积铜皮岛 |
| **案例 1：Buck 12V→5V / 2A（Master V10）** | ![Buck Master Schematic](docs/previews/buck_master_real_sch.png) | ![Buck Master PCB](docs/previews/buck_master_real_pcb.png) | **66.0×32.0mm 圆角 · 0 飞线 · 0 DRC · 16/16 全部 PASS**<br>**5 区实心覆铜岛**（顶层 `VIN`/`SW`/`VOUT`/`GND` + 底层 `GND`），**48 颗过孔**（20 热过孔 + 20 板边屏蔽过孔），**0 叠压**（最小间距 `49.5mil / 1.26mm`），**0 条底层非 GND 走线**，`R2` 末级电容凯尔文取样，`SW↔FB=84.8mil` |
| **案例 1 ECO：2A → 3A 增量改版（Master V10）** | 锁定 12 器件，原位升级 `L1(SWPA8040S100MT)` + `C4/C5(1206 22uF)` | ![Buck ECO Master PCB](docs/previews/buck_eco_master_real_pcb.png) | **0 飞线 · 0 DRC · 0 叠压 (`49.5mil`) · `CRITICAL` 从 2 → 0**<br>`SW/VOUT` 自动加粗至 **`60mil`**、`VIN=40mil`，5 区铜皮岛重灌 100% 合规，**0 条底层非 GND 走线**，1206 跨封装升级间距充裕 |
| **案例 2：Boost 5V→12V / 0.5A（Master V11）** | ![Boost Master Schematic](docs/previews/boost_master_real_sch.png) | ![Boost Master PCB](docs/previews/boost_master_real_pcb.png) | **61.5×32.0mm 圆角 · 0 飞线 · 0 DRC · 0 `CRITICAL`（15/16 PASS）**<br>**5 区实心覆铜岛 + 36 颗过孔**，**0 条底层非 GND 走线**，**0 叠压**（最小间距 **`55.4mil / 1.41mm`**），`VIN=40mil`, `SW=30mil`, `VOUT=24mil`，`R2` 末级电容凯尔文取样，`SW↔FB=50.0mil` |
| **案例 3：整流 AC7.5V → DC5V（Master V10）** | ![Rectifier Master Schematic](docs/previews/rect_master_real_sch.png) | ![Rectifier Master PCB](docs/previews/rect_master_real_pcb.png) | **80.3×37.1mm 圆角 · 0 飞线 · 0 DRC · 13/13 全部 PASS**<br>**左黑右绿真实 AC/DC 物理隔离禁铜区 + 丝印警戒线**，**4 区覆铜岛**（顶层 `VRECT` + `VOUT` SOT-223 大散热铜皮 + DC 侧顶/底 `GND`）+ **35 颗过孔**，**0 条底层非 GND 走线**，**0 叠压**（最小间距 `44.5mil / 1.13mm`） |

---

## 目标验收表（逐项对齐立项目标）

| 序号 | 立项目标维度 | 验收标准 | 完成状态 | 实测核验依据 |
|---|---|---|---|---|
| 1 | 电源参数计算引擎 | 支持 Buck、Boost、LDO、单相桥式整流滤波及 80V/30A 工业半桥驱动，输出电感/饱和电流、纹波、E96 分压、DC-Bias、过压、MOSFET/采样热降额及 IPC-2152 线宽约束 | ✅ 已完成 | `npm test`（28/28 项单元测试全通过） |
| 2 | 立创商城真实封装选型 | 拒绝 `C99` 伪编号与无封装器件，100% 采用立创商城实测带封装料号并导出 BOM | ✅ 已完成 | `test/parts.test.js` + 3 案例实测 `BOM-01` 100% 合规 |
| 3 | 规范 `.eprj3` 真连线原理图生成 | 正交母线 + T 型节点 + 功能区框 + 避让 A4 标题栏 + 无分段重影文字 + 预期网表闭环核验 | ✅ 已完成 | 4 个工程均经桌面端 2200px 真图复核，`wireErrors=[]`、`overlapCount=0`、`drcErrorCount=0`、0 `$1N` 孤岛网 |
| 4 | 电源约束自定义 PCB 布局布线 | **禁用 `autoRouting`**；写入原生 `PCB_Drc`（含 `device2device=20mil`）+ 真实 BBox 手焊级零叠压布局 + 丝印归正 + 45° 平滑自定义布线 + 顶底层铺铜 + M3 安装孔 | ✅ 已完成 | 案例 1(2A/3A ECO)、案例 2、案例 3 全部实测 `ratlinesTotal=0`、`drcCount=0`、**0 器件叠压 (`49.5–58.4mil`)**、桌面端真图复核通过 |
| 5 | 电源专项裕量与 DFM/线距/EMI/散热审查 | 直读 `.epcb2` 实测铜皮与实体 BBox，输出 13–16 项分级报告，对隐患板精准拦截 | ✅ 已完成 | 案例 4 隐患板拦截 **9 项 `CRITICAL` + 3 项 `WARNING`**；`DFM-01` 精准拦截器件叠压；案例 1(2A) 16/16 全 `PASS`、案例 3 13/13 全 `PASS`、案例 2 0 `CRITICAL` |
| 6 | 增量改版与量化 ECO 复验 | 锁定未受影响器件，原位替换受影响器件（含跨封装引脚微桥接）并联动更新 PCB 线宽与热过孔，输出前后量化对比 | ✅ 已完成 | 案例 1 `2A→3A` ECO：锁定 12 器件、替换 3 器件、线宽 40→60mil、`CRITICAL` 从 **2 → 0**、0 飞线 0 DRC 0 叠压 |
| 7 | 至少 3 个可复现案例与多模型验证 | 提供一键复现脚本、桌面端真图抓取自检脚本、预期结果与多模型兼容性验证记录 | ✅ 持续扩展中 | 已附 3+1 个完整可复现案例、`scripts/desktop-capture.js` 与 `benchmarks/model-compatibility.md`（提交前持续补充更多模型厂商实测） |

---

## 安装与环境准备

1. 安装 **Node.js `>= 18.0.0`**（本项目**零第三方依赖**，无需 `npm install`）。
2. 安装 **嘉立创 EDA 专业版桌面客户端 `v4.1.120+`**（实测版本 `JLCEDA Pro 4.1.128`，默认半离线模式即可）。
3. 克隆仓库并验证环境：
   ```bash
   git clone https://github.com/shoufa56/PowerEDA-Skill.git
   cd PowerEDA-Skill

   # 1. 运行离线单元测试（23项）与计算/隐患板审查（无需打开 EDA）
   npm test
   node scripts/run-all-cases.js

   # 2. 探测本机嘉立创 EDA CLI 环境
   node bin/powereda.js detect
   ```
4. **在 Agent 宿主中加载 Skill**：将本仓库目录放入你的 Agent Skill 目录（支持 Google Antigravity、Claude Code、Codex、Trae、QoderWork、DSH 等），宿主即可自动读取 [SKILL.md](./SKILL.md)。

---

## 可复现测试案例与预期结果

### 案例 1：12V → 5V / 2A 同步 Buck 设计 + 增量改版至 3A（ECO 全闭环）
```bash
# 1) 生成 2A 规范真连线原理图与立创 BOM
node bin/powereda.js generate --spec examples/case1-buck-12v-5v-2a/spec.json --name PowerEDA-Buck-Case1 --out-dir out/case1 --headless
# 2) 写入原生 PCB_Drc 规则 + TI EVM 级多区铜皮岛与 45° 自定义 PCB 布线（禁用自动布线；改用 --live-ui 可在桌面端实时观看绘制！）
node bin/powereda.js route --manifest out/case1/PowerEDA-Buck-Case1_manifest.json --out-dir out/case1 --headless
# 可选实时桌面端可视化模式（直接在嘉立创桌面端实时绘制并保留窗口供 2D/3D 查验）：
# node bin/powereda.js route --manifest out/case1/PowerEDA-Buck-Case1_manifest.json --out-dir out/case1 --live-ui --preview-3d
# 3) 运行电源专项审查（直读真实 .epcb2 铜皮）
node bin/powereda.js audit --manifest out/case1/PowerEDA-Buck-Case1_manifest.json --md out/case1/audit_2a.md
# 4) 调用本机嘉立创桌面端导出 2200px 真实原理图 PNG、PCB 真实画布 PNG 与实体 BBox 叠压体检
node scripts/desktop-capture.js D:/lceda-pro/LCEDA-Proprojects/PowerEDA-Buck-Case1/PowerEDA-Buck-Case1.eprj3 out/desktop case1
# 5) 需求变更：2A -> 3A 增量改版（ECO）与改版前后量化复验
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

### 案例 4（附加对照）：刻意埋错的“隐患 Buck 板”专项审查
```bash
node bin/powereda.js audit --fixture examples/case4-flawed-board-audit/flawed_buck.json
```

### 案例 5（旗舰 4 层双路）：12V → 5V/2.5A + 3.3V 低噪后级 LDO + 主动防反接 P-MOSFET & 硬件 UVLO
```bash
node bin/powereda.js generate --spec examples/case5-buck-4layer-pro-dual-rail/spec.json --name PowerEDA-Buck4L-Pro --out-dir out/case5 --headless
node bin/powereda.js route --manifest out/case5/PowerEDA-Buck4L-Pro_manifest.json --headless
node bin/powereda.js audit --manifest out/case5/PowerEDA-Buck4L-Pro_manifest.json --pcb-report out/case5/PowerEDA-Buck4L-Pro_pcb_report.json --out out/case5/audit.md
```

### 案例 6（旗舰 4 层 2oz 工业大功率）：80V / 30A 半桥驱动板 REV3（EG2106 + 双 150V/100A MOSFET + 4×2512 合金采样 + XT60）
```bash
node bin/powereda.js generate --spec examples/case6-halfbridge-80v-30a-eg2106/spec.json --name PowerEDA-HalfBridge-80V30A-REV3 --out-dir out/case6 --headless
node bin/powereda.js route --manifest out/case6/PowerEDA-HalfBridge-80V30A-REV3_manifest.json --headless
node bin/powereda.js audit --manifest out/case6/PowerEDA-HalfBridge-80V30A-REV3_manifest.json --pcb-report out/case6/PowerEDA-HalfBridge-80V30A-REV3_pcb_report.json --out out/case6/audit.md
```

### 一键端到端复现基础案例（含实机 EDA）
```bash
node scripts/run-all-cases.js --live
```

---

## 仓库目录结构

```text
PowerEDA-Skill/
├── SKILL.md                           # 跨宿主 Agent Skill 标准说明（含 spec.json 完整 Schema 与官方 CLI 协议注明）
├── AGENTS.md                          # Codex / Claude Code 等多 Agent 自动读取的协作铁律与避坑指南
├── README.md                          # 中文说明、线宽线距规范、桌面端真图对比与验收表
├── bin/powereda.js                    # 统一 CLI (detect/calc/generate/route/audit/revise)
├── lib/
│   ├── calc/                          # Buck / Boost / LDO / Rectifier / E96 / DC-Bias / IPC-2152 引擎
│   ├── eda/client.js                  # lceda-pro CLI 稳健桥接客户端
│   ├── parts/lcsc-selector.js         # 立创商城正规 C 编号与真实封装强校验选型器
│   ├── schematic/                     # 拓扑蓝图 + 正交母线/T型节点真连线引擎 + 网表完整性校验
│   ├── pcb/                           # 原生 PCB_Drc 规范模块 + 激光齐平对称布局器 + 45°平滑功率布线器（禁自动布线）
│   ├── audit/                         # .epcb2 V3 日志直读解析器 + 电源专项审查器（含 PCB-01 线宽 / PCB-02 线距）
│   └── revise/reviser.js              # 增量改版 (ECO) 原位替换、跨封装引脚微桥接与前后量化对比引擎
├── scripts/
│   ├── run-all-cases.js               # 一键可复现验证脚本（离线 / 实机双模式）
│   ├── desktop-capture.js             # 嘉立创桌面端真图导出与原生 getPrimitivesBBox 实体叠压自检器
│   └── render-preview.js              # 本地离线 .esch2/.epcb2 SVG+PNG 预览脚本
├── docs/previews/                     # 嘉立创桌面端实测原理图与 PCB 对比图集（v4 缺陷自检 → Master V10 终版）
├── examples/                          # 3+1 个完整可复现测试案例及 ECO 变更规格
├── benchmarks/model-compatibility.md  # 多模型厂商横向实测记录
└── test/                              # 23 项自动化单元测试（计算/选型/布线/DRC/独立.eprj3解析/ECO/审查）
```

---

## 参赛话题

`#嘉立创EDA AI生态热身赛`
