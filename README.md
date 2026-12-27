# PowerEDA：电源设计审查与改版 Skill

> **参赛话题**：`#嘉立创EDA AI生态热身赛`  
> **参赛赛道**：AI Agent 赛道（Agent Skill）  
> **官方 EDA 接入协议**：直接基于嘉立创官方内置命令行客户端 [命令行客户端 | 嘉立创EDA专业版用户指南](https://prodocs.lceda.cn/cn/api/guide/cli.html)（`lceda-pro` / `easyeda-pro` CLI，遵循 `doctor` / `mode` / `open` / `session` / `invoke --code-file` / `doc` / `format validate` 协议，无需第三方 MCP）  
> **实测验证环境**：`JLCEDA Pro 4.1.128.eafc08c8`（半离线模式 `HALF_OFFLINE`）· Node.js v22（零第三方 npm 依赖）· 版本 `v0.9.0`

面向电源硬件工程师的跨模型开源 **Agent Skill**，直连嘉立创 EDA 专业版官方内置 CLI（`lceda-pro`）与 `.eprj3` 文件夹工程（**零第三方 `.eext` 插件、零外部 MCP、零 npm 依赖**），支持 **2 层 / 4 层（`TOP / IN1_GND / IN2_PWR / BOT_GND`）工业级电源板设计**，覆盖 **Buck、四层防反接+UVLO+双路 Buck Pro、Boost、单相桥式整流、LDO 及 80V/30A 2.4kW 四层 2oz 工业半桥驱动板（EG2106 + 双 150V/100A MOSFET）**，打通 **「自然语言轻量对齐 → 电气参数计算 → 立创商城真实封装选型 → 规范真连线原理图生成 → 电源分级 DRC（含 `device2device`）与零锐角自定义四层 PCB 布局布线（禁用自动布线）→ 18+ 项真实 `.epcb2` 焊盘级专项审查（含 `FMT-01/02` 官方格式校验、`PCB-03` 防锐角 + 发板前人工必核清单）→ 嘉立创桌面端逐层真图自检 → 一键制造资料导出（Gerber/BOM/PnP/3D STEP + 产物完整性核验）→ 需求变更增量改版（ECO）复验」** 完整工程闭环。

---

## ⚡ 30 秒上手：一句话让你的 AI 自动配齐（零插件、免手动配置）

打开任意支持 Skill 的 AI 客户端（**Antigravity / Codex / Claude Code / Cursor / Trae / QoderWork**），**直接复制下面这句话发送即可**：

```text
去 GitHub 找 shoufa56/PowerEDA-Skill，按照仓库里的 INSTALL_FOR_AI.md 帮我配好本地 Skill、运行自检并检测嘉立创 EDA CLI 连通性
```

> 🤖 **给 AI Agent 的确定性安装协议**：详见 [`INSTALL_FOR_AI.md`](./INSTALL_FOR_AI.md)（自动识别宿主 Skill 目录 → 零 `npm install` 克隆落盘 → 跑通全部单元测试 → 调用官方 `lceda-pro` 完成连通验收，无需用户手动导入任何扩展插件）。

配好后直接用自然语言启动你的第一块板子（内置 **≤1 轮轻量规格对齐 + 默认值确认**）：
- **设计新板**：`用 PowerEDA-Skill 帮我设计一块 24V 转 5V/2.5A 带防反接和 3.3V 辅助供电的四层工业电源板`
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

## 嘉立创 EDA 专业版桌面端真图实测（旗舰四层板与逐层内电层实拍）

> 以下全部截图均由 **本机嘉立创 EDA 专业版（JLCEDA Pro 4.1.128）桌面端直接渲染导出**（原理图为原生 `sch_ManufactureData.getPngFile` 2200px 真图，PCB 为可见桌面端 `getCurrentRenderedAreaImage` 真实画布与逐层内电层截图）。

### 旗舰四层工业板实拍（0 锐角 · 0 飞线 · 0 DRC · 0 叠压）

| 旗舰四层工程 | 嘉立创桌面端原理图 | 顶层布线与铜皮岛 (`Top Layer`) | 内电层 2 电源平面 (`IN2_PWR`, Layer 16) | 实测闭环指标 |
|---|---|---|---|---|
| **案例 6：80V/30A 工业半桥驱动板 REV4**<br>（EG2106 + 双 150V/100A MOSFET + 4×2512 合金采样 + 60A XT60 + 4 层 2oz） | ![Half-Bridge REV4 Schematic](docs/previews/hb_rev4_real_sch.png) | ![Half-Bridge REV4 Top](docs/previews/hb_rev4_real_pcb_top.png) | ![Half-Bridge REV4 IN2](docs/previews/hb_rev4_real_pcb_in2_pwr.png) | **114.3×70.1mm 4 层 2oz · 41 颗立创实测器件 · 0 飞线 · 0 DRC · 0 格式错误（`FMT-01/02` 0 `REF_DANGLING`） · 0 CRITICAL**（**17/18 PASS + 仅 1 项 `THM-01` 外置散热器前提 `WARNING`**）<br>修复旧版 REV2 全部 10 颗错贴 C 编号、100V 管雪崩击穿、18A 端子过载、4.5W 采样过热及 3 处 TO-220 叠压；**0 锐角走线 · 0 非 45° 斜线（`PCB-03` PASS）**，**实机 `.epcb2` 高压区最小间距 `26.9mil ≥ 23mil`（`PCB-02` PASS）/ 同层铜岛 `48mil`**，**14 区四层铺铜** + **0 叠压（最小 `50.7mil`）** + 实测一键导出 Gerber/BOM/PnP/15.6MB 3D STEP 全通过 |
| **案例 5：四层双路 Buck Pro**<br>（防反接 P-MOSFET `AOD4185` + `100k/15k` 硬件 UVLO + `5V/2.5A` Buck + `3.3V/0.3A` 低噪后级 LDO） | ![Buck 4L Pro Schematic](docs/previews/buck4l_pro_real_sch.png) | ![Buck 4L Pro Top](docs/previews/buck4l_pro_real_pcb_top.png) | ![Buck 4L Pro IN2](docs/previews/buck4l_pro_real_pcb_in2_pwr.png) | **90.4×39.1mm 4 层 · 27 颗立创实测器件 · 0 飞线 · 0 DRC · 0 格式错误（`FMT-01/02` 全绿） · `--strict` 全绿（22/22 PASS）**<br>**`UVLO-01` 实测 `100k/15k`（10.5V 下 `V_EN=1.37V ≥ 1.28V` 可靠启机）** + **`LDO-01` `3.3V/0.3A` 压差与热裕量全核验** + **0 锐角走线（`PCB-03` PASS）** + **焊盘级实测 `线↔焊盘=13.1mil` / `同层铜岛=17mil`** + **13 区四层铺铜**（底层实心 `GND` 且 **0 条非 GND 走线**）+ **0 叠压（最小 `40.1mil`）** + 实测一键导出 Gerber/BOM/PnP/3D STEP 全通过 |

### 基础拓扑与 ECO 增量改版对照（v4 缺陷自检 → Master 终版）

| 案例与阶段 | 嘉立创桌面端实测原理图 | 嘉立创桌面端实测 PCB | 关键实测指标（原生 `PCB_Drc` + `getPrimitivesBBox`） |
|---|---|---|---|
| **优化前实机自检（v4）** | ![Buck Before Schematic](docs/previews/buck_before_real_sch.png) | ![Buck Before PCB](docs/previews/buck_before_real_pcb.png) | **自检暴露真问题**：原理图压入 A4 标题栏、导线蓝字重影 (`SSW`/`ENN`/`VIN×8`)；PCB 存在 **4 对真实封装叠压** (`C6↔J2` 叠 65.9mil、`F1↔J1` 叠 35.5mil、`C3↔U1`、`D1↔F1`) 且丝印旋转压焊盘、缺可见大面积铜皮岛 |
| **案例 1：Buck 12V→5V / 2A（v0.7.0）** | ![Buck Master Schematic](docs/previews/buck_master_real_sch.png) | ![Buck Master PCB](docs/previews/buck_master_real_pcb.png) | **66.0×32.0mm 圆角 · 0 飞线 · 0 DRC · 0 锐角 · 0 格式错误 · 20/20 全绿 PASS**<br>**6 区实心覆铜岛**（顶层 `VIN`/`SW`/`VOUT` 铜岛间距 `17mil` + `GND` + 底层 `GND`），**38 颗过孔**，**0 叠压**（最小间距 `54.5mil / 1.38mm`），**0 条底层非 GND 走线**，`R2` 末级电容凯尔文取样，`SW↔FB=84.8mil` |
| **案例 1 ECO：2A → 3A 增量改版（v0.7.0）** | 锁定 12 器件，原位升级 `L1(SWPA8040S100MT)` + `C4/C5(1206 22uF)` | ![Buck ECO Master PCB](docs/previews/buck_eco_master_real_pcb.png) | **0 飞线 · 0 DRC · 0 锐角 · 0 叠压 · 0 格式错误（`FMT-01/02` 0 `REF_DANGLING`） · `CRITICAL` 从 2 → 0**<br>`SW/VOUT` 自动加粗至 **`60mil`**、`VIN=40mil`，铜皮岛重灌 100% 合规，**0 条底层非 GND 走线**，实机 `--live` 同工程复验全通过 |
| **案例 2：Boost 5V→12V / 0.5A（v0.7.0）** | ![Boost Master Schematic](docs/previews/boost_master_real_sch.png) | ![Boost Master PCB](docs/previews/boost_master_real_pcb.png) | **61.5×32.0mm 圆角 · 0 飞线 · 0 DRC · 0 锐角 · 0 格式错误 · 0 `CRITICAL`（18/20 PASS）**<br>**5 区实心覆铜岛 + 36 颗过孔**，**0 条底层非 GND 走线**，**0 叠压**，`VIN=40mil`, `SW=30mil`, `VOUT=24mil`，`R2` 末级电容凯尔文取样，`SW↔FB=50.0mil` |
| **案例 3：整流 AC7.5V → DC5V（v0.7.0）** | ![Rectifier Master Schematic](docs/previews/rect_master_real_sch.png) | ![Rectifier Master PCB](docs/previews/rect_master_real_pcb.png) | **80.3×37.1mm 圆角 · 0 飞线 · 0 DRC · 0 锐角 · 0 格式错误 · 16/16 全绿 PASS**<br>**左黑右绿真实 AC/DC 物理隔离禁铜区 + 丝印警戒线**，**4 区覆铜岛**（顶层 `VRECT` + `VOUT` SOT-223 大散热铜皮 + DC 侧顶/底 `GND`）+ **35 颗过孔**，**0 条底层非 GND 走线**，**0 叠压**（最小间距 `44.5mil / 1.13mm`） |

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
   - **零锐角 135° 倒角 + 90° 垂直 T 接 + 远端凯尔文反馈取样（`lib/pcb/grid-router.js`）**：强制 `strictNoAcute` 路由、轴向正交进出焊盘与精确中心 GND 打孔，实现 **0 锐角拐点、0 锐角 T 接、0 非 45° 歪斜线头**；`R2` 反馈采样严格跳过电感 `L1`/二极管 `D1` 噪点，从最末级输出电容焊盘干净引出（True Kelvin Sense）；支持 **`--live-ui` 实时桌面端绘制模式**（可视化直驱嘉立创窗口并保留窗口供 2D/3D 查验）与 `--headless` 一键静默复现双模式。
4. **直读 `.esch2`/`.epcb2` 落盘工程（支持任意第三方 `.eprj3`）+ 17+ 项专项审查 + 发板前人工必核清单**
   - 直接按 EasyEDA V3 日志文档规则解析任意 `.eprj3` 工程的 `.esch2` 与 `.epcb2`，自动提取全部器件立创 C 编号、封装与电应力参数，量化审查电感饱和裕量、电容耐压与 MLCC DC-Bias 折损、TVS 钳位裕量、热结温与散热过孔数、功率干线实测线宽、跨网络实测最小安全间距、**走线防锐角与 45° 工艺（`PCB-03`）**、**真实封装 BBox 器件零叠压与手焊间隙（`DFM-01`）**、SW-FB 欧氏隔离间距、热环路距离及底层地平面完整度。
   - 坚持 **「ERC/DRC 0 报错 ≠ 可直接打板」**：每次 `audit` 报告末尾按当前板子拓扑与实测风险自动生成 **6 项定向「发板前人工必核重点清单」**，并内置 `scripts/desktop-capture.js` 驱动本机嘉立创桌面端导出 **2200px 原生原理图 PNG** 与 **PCB 真实画布渲染 PNG**，杜绝“合成预览遮蔽真实封装叠压/极性丝印”的盲区。
5. **需求变更增量改版（ECO）闭环（支持改电流 & 改电压，含跨符号引脚微桥接与原理图同步刷新）**
   - 例如 `12V→5V/2A` 升级至 `12V→5V/3A`（或改压 `5V→3.3V`）：自动用新规格审查原板暴露 `CRITICAL` 过应力风险 → 锁定未受影响器件 → 原位升级受影响器件（跨封装 `0805 → 1206` 自动补微桥接线，同步更新原理图参数标注与标题栏）→ 联动升级功率线宽自定义重布（支持 `--live-ui` 实时观看）→ 在原生严格 DRC 规则下复验达到 **0 飞线、0 DRC、0 器件叠压、0 `CRITICAL`**。

---

## 目标验收表（逐项对齐立项目标）

| 序号 | 立项目标维度 | 验收标准 | 完成状态 | 实测核验依据 |
|---|---|---|---|---|
| 1 | 电源参数计算引擎 | 支持 Buck、Boost、LDO、单相桥式整流滤波及 80V/30A 工业半桥驱动，输出电感/饱和电流、纹波、E96 分压、UVLO 启机阈值、后级 LDO 压差热裕量、DC-Bias、过压、条件热降额及 IPC-2152 线宽约束 | ✅ 已完成 | `npm test`（含离线仿真、共享 `validatePowerSpec`、v0.8.0 7 项 P1 安全埋错拦截验证及 v0.9.0 阶段二 36 项 PCB 布线质量分析验证） |
| 2 | 立创商城真实封装选型 | 拒绝 `C99` 伪编号与无封装器件，100% 采用立创商城实测带封装料号并导出 BOM | ✅ 已完成 | `test/parts.test.js` + 全案例实测 `BOM-01` 100% 合规 |
| 3 | 规范 `.eprj3` 真连线原理图生成 | 正交母线 + T 型节点 + 功能区框 + 避让 A4 标题栏 + 无分段重影文字 + 预期网表闭环核验 | ✅ 已完成 | 全部工程均经桌面端 2200px 真图复核，`wireErrors=[]`、`overlapCount=0`、`drcErrorCount=0`、0 `$1N` 孤岛网 |
| 4 | 电源约束零锐角自定义 PCB 布局布线 | **禁用 `autoRouting`**；写入原生 `PCB_Drc`（含 `device2device=20mil`）+ 真实 BBox 手焊级零叠压布局 + 零锐角 135°/90° 自定义布线 + 2/4 层铜皮岛与 M3 孔 | ✅ 已完成 | 半桥 REV4、Buck 4L Pro 及基础案例全部实测 `ratlinesTotal=0`、`drcCount=0`、`PCB-03` **0 锐角/0 怪角**、**0 叠压** |
| 5 | 电源专项裕量与焊盘级间距/DFM/防锐角/格式/EMI/散热审查 + 制造文件导出 | Fail-Closed 直读 `.epcb2` 实测铜皮、悬空铺铜（`FMT-01`）、官方 `format validate`（`FMT-02`）、走线角度（`PCB-03`）、焊盘级电压分级间距（`PCB-02`）与实体 BBox；支持一键导出 Gerber/BOM/PnP/3D STEP 与产物核验 | ✅ 已完成 | 隐患板拦截 **9 项 `CRITICAL`**；`node scripts/run-all-cases.js --live` **34/34 全通过**（全部 6 套工程 `FMT-01/02` 零错误零 `REF_DANGLING`、Case 5/6 制造导出 4 格式全通过、半桥磁盘 `.epcb2` `PCB-02 = 26.9mil PASS`） |
| 6 | 增量改版与量化 ECO 复验 | 锁定未受影响器件，原位替换受影响器件（含跨封装引脚微桥接）并联动更新 PCB 线宽与热过孔，输出前后量化对比 | ✅ 已完成 | 案例 1 `2A→3A` ECO：锁定 12 器件、替换 3 器件、线宽 40→60mil、`CRITICAL` 从 **2 → 0**、0 飞线 0 DRC 0 叠压 |
| 7 | 可复现案例、一键 AI 安装与多模型验证 | 提供 `INSTALL_FOR_AI.md`、一键复现脚本、桌面端真图自检脚本与多模型验证记录 | 🟡 部分完成（多模型待验证） | 已附 6 个可复现工程案例、`INSTALL_FOR_AI.md`、`scripts/desktop-capture.js` 与 `benchmarks/model-compatibility.md`（**`v0.7.0` 统一基准，尚无 `v0.7.0` 多模型实测，状态如实标注「待验证」**）；离线门禁证据见 `docs/verification/v0.7.0-evidence.json` |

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
# 2) 写入原生 PCB_Drc 规则 + TI EVM 级多区铜皮岛与 45° 自定义 PCB 布线（禁用自动布线；改用 --live-ui 可在桌面端实时观看绘制！）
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

### 独立打板前安全审查与正式发布签核门禁（`v0.8.0`，5 态门禁 `PASS/WARNING/CRITICAL/UNKNOWN/N/A`）
```bash
# 1) 对真实工程 + 绝缘/散热安全配置 + Gerber 压缩包执行独立安全审查
#    (v0.8.0: 电气间隙与沿面爬电独立计算、禁用未验证默认热阻与铜皮折扣、禁用 MOSFET VGS=20V/120ns 等硬编码假设、
#     局部单过孔过载与禁用铺铜 BBox 截面积、纯 Node.js Gerber RS-274X/X2 + Excellon 几何重建复核、锁定 .epcb2/Gerber SHA-256)
node bin/powereda.js safety-audit \
  --manifest out/case5/PowerEDA-Buck4L-Pro_manifest.json \
  --safety-profile safety.json \
  --gerber out/case5/manufacturing/PowerEDA-Buck4L-Pro_Gerber.zip \
  --out out/case5/safety.json \
  --md out/case5/safety_report.md

# 2) 正式生产发板签核导出（与普通调试 export 分离；强校验版本、.epcb2/Gerber 防篡改 SHA-256、0 CRITICAL/UNKNOWN 及全部 WARNING 签核）
node bin/powereda.js export \
  --manifest out/case5/PowerEDA-Buck4L-Pro_manifest.json \
  --release \
  --safety-report out/case5/safety.json \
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
node bin/powereda.js audit --manifest out/case5/PowerEDA-Buck4L-Pro_manifest.json --pcb-report out/case5/PowerEDA-Buck4L-Pro_pcb_report.json --out out/case5/audit.md
```

### 案例 6（旗舰 4 层 2oz 工业大功率）：80V / 30A 半桥驱动板 REV4（EG2106 + 双 150V/100A MOSFET + 4×2512 合金采样 + XT60）
```bash
node bin/powereda.js generate --spec examples/case6-halfbridge-80v-30a-eg2106/spec.json --name PowerEDA-HalfBridge-80V30A-REV4 --out-dir out/case6 --headless
node bin/powereda.js route --manifest out/case6/PowerEDA-HalfBridge-80V30A-REV4_manifest.json --headless
node bin/powereda.js audit --manifest out/case6/PowerEDA-HalfBridge-80V30A-REV4_manifest.json --pcb-report out/case6/PowerEDA-HalfBridge-80V30A-REV4_pcb_report.json --md out/case6/audit.md
```

### 一键端到端复现基础案例（含实机 EDA）
```bash
node scripts/run-all-cases.js --live
```

### 两级门禁口径（明确区分「离线自动化验证」与「需实机 EDA」）

| 命令 | 是否需要 `lceda-pro` | 覆盖内容 | 输出口径 |
|---|---|---|---|
| `npm test` | 否 | 自动化测试（含 NGspice 求解、原有 66 项计算/选型/HV 间距边界/铺铜几何/格式负测/v0.8.0 7 大埋错与防篡改门禁，以及 `v0.9.0` 36 项阶段二 PCB 布线质量与拓扑分析测试） | Node `node --test` |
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
├── bin/powereda.js                    # 统一 CLI (detect/lookup/calc/generate/route/audit/safety-audit/routing-review/export/revise)
├── lib/
│   ├── calc/                          # Buck / Boost / LDO / Rectifier / HalfBridge / E96 / DC-Bias / IPC-2152 引擎
│   ├── eda/                           # lceda-pro CLI 稳健桥接客户端 (client.js) + 制造资料导出与核验器 (exporter.js)
│   ├── parts/lcsc-selector.js         # 立创商城正规 C 编号、Datasheet 检索与真实封装强校验选型器
│   ├── schematic/                     # 拓扑蓝图 + 正交母线/T型节点真连线引擎 + 网表完整性校验
│   ├── pcb/                           # 原生 PCB_Drc 规范模块 + 激光齐平对称布局器 + 零锐角 135°/90° 自定义布线器（禁自动布线）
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
├── benchmarks/model-compatibility.md  # 多模型厂商横向实测记录（v0.7.0 统一基准，已实测/待验证逐项标注）
├── docs/verification/                 # 受版本控制的本轮验证证据摘要（v0.7.0-evidence.json，不含 out/ 大目录）
├── vendor/ngspice/                    # 固定版本的 WASM 引擎、校验值和上游许可
└── test/                              # 离线回归和 NGspice 求解测试
```

---

## 参赛话题

`#嘉立创EDA AI生态热身赛`
