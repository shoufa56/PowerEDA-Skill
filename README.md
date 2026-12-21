# PowerEDA：电源设计审查与改版 Skill

> **参赛话题**：`#嘉立创EDA AI生态热身赛`  
> **参赛赛道**：AI Agent 赛道（Agent Skill）  
> **实测验证环境**：`JLCEDA Pro 4.1.128.eafc08c8`（半离线模式 `HALF_OFFLINE`）· Node.js v22（零第三方依赖）

面向电源硬件工程师的跨模型开源 **Agent Skill**，深度接入嘉立创 EDA 专业版内置 CLI（`lceda-pro`）与 `.eprj3` 文件夹工程，打通 **「电气参数计算 → 立创商城真实封装选型 → 规范真连线原理图生成 → 电源分级 DRC（含器件实体间距 `device2device`）与真 BBox 手焊级对称 PCB 布局布线（禁用自动布线）→ 16 项电源与可制造性专项审查（含 `DFM-01`）→ 嘉立创桌面端真图自检 → 需求变更增量改版（ECO）复验」** 完整工程闭环。

---

## 核心工程亮点（直击真实电源痛点）

1. **立创商城真实封装强约束（拒绝 C99 伪编号）**
   - 严苛校验所有入库器件的 `supplierId`（正则校验正规 C 编号，拦截 `C99xxxxxxx` 社区伪编号与 `作废` 料号）、`symbolUuid` 与 `footprintUuid`，杜绝“原理图能画、PCB 无封装/贴片无现货”的常见问题。
   - 导出带真实 C 编号、封装与关键额定应力参数的 CSV / Markdown BOM。
2. **教科书级正交真连线原理图（拒绝凌乱短线、文字重影与标题栏压框）**
   - 通过 `lib/schematic/wire-router.js` + 嘉立创原生 `sch_PrimitiveWire.create` 生成统一正交功率母线、底部公共 GND 母线、局部 `EN` 上拉（消除穿底绕线）、标准 T 型节点圆点、虚线功能分区框与顶部电气参数栏。
   - 整图抬升至 `Y = 250..752` 完全避开右下角 A4 标题栏（`Y = 0..205`），关闭分段导线重复蓝字噪声，精准锚定拐角网络标签，并在生成后自动比对 `sch_Netlist.getNetlist('JLCEDA')` 预期网表，强制保障 **0 `$1N` 孤岛网络、0 错连短路、0 重叠、0 ERC 错误、0 图框越界**。
3. **禁止使用嘉立创自动布线 —— 原生 `PCB_Drc` 规范 + 真实 BBox 零叠压手焊布局 + 45° 平滑布线 + 丝印自动归正**
   - **原生 `PCB_Drc` 线宽/线距/器件实体间距写入（`lib/pcb/rules.js`）**：布线前直接通过 `pcb_Drc.createNetClass` + `overwriteCurrentRuleConfiguration` + `overwriteNetRules` 将分级电源规范及 **`device2device = 0.508 mm (20 mil)` 器件实体间距 DRC** 固化到 `.epcb2` 工程，由嘉立创原生 DRC 实测把关：

| 网络类 | 典型网络 | 标准化干线线宽（1oz Cu, ΔT≤15°C） | 细间距引脚颈缩 | 干线最小线距 | 铺铜安全间距 |
|---|---|---|---|---|---|
| `PWR_AC` | `AC_IN`, `AC_L`, `AC_N` | **30 mil** (0.76mm) | — | **≥ 20 mil** (0.51mm) | **20 mil** |
| `PWR_MAIN` | `VIN_RAW`, `VIN`, `VOUT`, `VRECT` | **0.5A: 24mil / 1A+: 30mil / 2A: 40mil / 3A+: 60mil** | 12 mil（仅 SOT-23-6 出口） | **≥ 12 mil** (0.31mm) | **12 mil** |
| `PWR_SW` | `SW` | **≤1A: 30mil / 2A: 40mil / 3A+: 60mil** | 12 mil | **≥ 12 mil**，距 `FB` **≥ 50 mil** | **12 mil** |
| `SIG_FB` | `FB` | **10 mil** (0.25mm) | 10 mil | **≥ 10 mil**，距 `SW` **≥ 50 mil** | **12 mil** |
| `SIG_CTRL` | `BST`, `EN` | `BST` **12 mil** / `EN` **10 mil** | 10 mil | **≥ 10 mil** | **12 mil** |
| `GND_PLANE` | `GND` | **底层整板实心 GND 参考平面** + 24 mil 南向对齐缝合过孔 + 0.3/0.6mm 散热过孔阵 | 12 mil | **≥ 12 mil** | **12 mil** |

   - **基于嘉立创原生 `getPrimitivesBBox` 的手焊级零叠压布局 + 丝印归正（`lib/pcb/placer.js` + `pipeline.js`）**：严格按立创实体封装外框尺寸（如 `KF301=316×434mil`、`SWPA8040=381×326mil`、`16YXF3300=640×640mil`）规划紧凑黄金比例板框与 **4 颗对称 M3 安装孔**；实时校准 180° 反向器件；全部器件实体最小间隙达 **`49.5–58.4 mil` (`1.26–1.48 mm`)** 可直接手工焊接；自动将每颗器件黄色丝印位号（`Designator`）归正为 `0°` 水平居中并避让实体外框与焊盘。
   - **直线/45° 几何优先 + A* 二次平滑（`lib/pcb/grid-router.js`）**：对齐功率干线直出无拐点或对称 45° 倒角；复杂绕障后执行 45°/正交路径平滑消除锯齿，优先保障 `FB` 与全部主功率留在顶层；配合 **顶层局部功率铺铜**（`VIN` / `VOUT` / `VRECT` / `LDO_THERM_VOUT`）与 **底层整板实心 GND 铺铜**。
4. **直读 `.epcb2` 落盘铜皮 + 桌面端真图自检与 16 项专项审查（含 `PCB-01`、`PCB-02`、`DFM-01`）**
   - 直接按 EasyEDA V3 日志文档规则解析磁盘 `.epcb2`，量化审查电感饱和裕量、电容耐压与 MLCC DC-Bias 折损、TVS 钳位裕量、热结温与散热过孔数、功率干线实测线宽、跨网络实测最小安全间距、**真实封装 BBox 器件零叠压与手焊间隙（`DFM-01`）**、SW-FB 欧氏隔离间距、热环路距离及底层地平面完整度。
   - 内置 `scripts/desktop-capture.js` 直接驱动本机嘉立创 EDA 专业版桌面端导出 **2200px 原生原理图 PNG** 与 **PCB 真实画布渲染 PNG**，并回读每个器件的真实物理 BBox，杜绝“合成预览遮蔽真实封装叠压/文字乱码”的盲区。
5. **需求变更增量改版（ECO）闭环（含跨符号自动引脚微桥接）**
   - 例如 `12V→5V/2A` 升级至 `12V→5V/3A`：自动用新规格审查原板暴露 `CRITICAL` 过应力风险 → 锁定 12 个未受影响器件 → 原位升级 `L1 / C4 / C5`（跨封装 `0805 → 1206` 替换时自动检测引脚偏移并补齐微桥接线与网表连通性复核）→ 联动将功率线宽从 `40mil` 升至 **`60mil`** 自定义重布 → 在原生严格 DRC（含 `device2device`）规则下复验达到 **0 飞线、0 DRC、0 器件叠压、0 `CRITICAL`**。

---

## 嘉立创 EDA 专业版桌面端真图对比（v4 缺陷自检 → v8 终版实测）

> 以下全部截图均由 **本机嘉立创 EDA 专业版（JLCEDA Pro 4.1.128）桌面端直接渲染导出**（原理图为原生 `sch_ManufactureData.getPngFile` 2200px 真图，PCB 为可见桌面端 `getCurrentRenderedAreaImage` 真实画布截图）。

| 案例与阶段 | 嘉立创桌面端实测原理图 | 嘉立创桌面端实测 PCB | 关键实测指标（原生 `PCB_Drc` + `getPrimitivesBBox`） |
|---|---|---|---|
| **优化前实机自检（v4）** | ![Buck Before Schematic](docs/previews/buck_before_real_sch.png) | ![Buck Before PCB](docs/previews/buck_before_real_pcb.png) | **自检暴露真问题**：原理图压入 A4 标题栏、导线蓝字重影 (`SSW`/`ENN`/`VIN×8`)；PCB 存在 **4 对真实封装叠压** (`C6↔J2` 叠 65.9mil、`F1↔J1` 叠 35.5mil、`C3↔U1`、`D1↔F1`) 且丝印旋转压焊盘 |
| **案例 1：Buck 12V→5V / 2A（v8）** | ![Buck v8 Schematic](docs/previews/buck_v8_real_sch.png) | ![Buck v8 PCB](docs/previews/buck_v8_real_pcb.png) | **73.2×35.1mm · 0 飞线 · 0 DRC · 16/16 全部 PASS**<br>**0 叠压**（最小器件实体间距 **`49.5mil / 1.26mm`**），**0 条底层非 GND 走线**，`SW/VOUT=40mil`, `VIN=30mil`, 干线最小距 `28.0mil`, `SW↔FB=84.8mil`, `C2↔U1=165.6mil`, 14 热过孔 |
| **案例 1 ECO：2A → 3A 增量改版（v8）** | 锁定 12 器件，原位升级 `L1(SWPA8040S100MT)` + `C4/C5(1206 22uF)` | ![Buck ECO v8 PCB](docs/previews/buck_eco_v8_real_pcb.png) | **0 飞线 · 0 DRC · 0 叠压 (`49.5mil`) · `CRITICAL` 从 2 → 0**<br>`SW/VOUT` 自动加粗至 **`60mil`**、`VIN=40mil`，**0 条底层非 GND 走线**，1206 跨封装升级 100% 连通且间距充裕 |
| **案例 2：Boost 5V→12V / 0.5A（v8）** | ![Boost v8 Schematic](docs/previews/boost_v8_real_sch.png) | ![Boost v8 PCB](docs/previews/boost_v8_real_pcb.png) | **67.3×35.1mm · 0 飞线 · 0 DRC · 0 `CRITICAL`（15/16 PASS）**<br>**0 叠压**（最小器件实体间距 **`55.4mil / 1.41mm`**），`VIN=40mil`, `SW=30mil`, `VOUT=24mil`, 干线最小距 `18.0mil`, `SW↔FB=50.0mil` |
| **案例 3：整流 AC7.5V → DC5V（v8）** | ![Rectifier v8 Schematic](docs/previews/rect_v8_real_sch.png) | ![Rectifier v8 PCB](docs/previews/rect_v8_real_pcb.png) | **82.8×39.6mm · 0 飞线 · 0 DRC · 13/13 全部 PASS**<br>**0 叠压**（最小器件实体间距 **`58.4mil / 1.48mm`**），**0 条底层非 GND 走线**，`AC=30mil`（干线最小距 `30.0mil` ≥ 20mil AC 规则），顶层 `VOUT` 铜皮直覆 SOT-223 TAB |

---

## 目标验收表（逐项对齐立项目标）

| 序号 | 立项目标维度 | 验收标准 | 完成状态 | 实测核验依据 |
|---|---|---|---|---|
| 1 | 电源参数计算引擎 | 支持 Buck、Boost、LDO、单相桥式整流滤波，输出电感/饱和电流、纹波、E96 分压、DC-Bias、过压、热结温及 IPC-2152 线宽约束 | ✅ 已完成 | `npm test`（19/19 项单元测试全通过） |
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

   # 1. 运行离线单元测试（19项）与计算/隐患板审查（无需打开 EDA）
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
# 2) 写入原生 PCB_Drc 规则 + 对称 45° 自定义电源 PCB 布局布线（禁用自动布线）
node bin/powereda.js route --manifest out/case1/PowerEDA-Buck-Case1_manifest.json --out-dir out/case1 --headless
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

### 一键端到端复现全部 4 个案例（含实机 EDA）
```bash
node scripts/run-all-cases.js --live
```

---

## 仓库目录结构

```text
PowerEDA-Skill/
├── SKILL.md                           # 跨宿主 Agent Skill 标准说明
├── README.md                          # 中文说明、线宽线距规范、视觉对比图与验收表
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
├── docs/previews/                     # 嘉立创桌面端实测原理图与 PCB 对比图集（v4 缺陷自检 → v8 终版）
├── examples/                          # 3+1 个完整可复现测试案例及 ECO 变更规格
├── benchmarks/model-compatibility.md  # 多模型厂商横向实测记录
└── test/                              # 19 项自动化单元测试
```

---

## 参赛话题

`#嘉立创EDA AI生态热身赛`
