# PowerEDA：电源设计审查与改版 Skill

> **参赛话题**：`#嘉立创EDA AI生态热身赛`  
> **参赛赛道**：AI Agent 赛道（Agent Skill）  
> **实测验证环境**：`JLCEDA Pro 4.1.128.eafc08c8`（半离线模式 `HALF_OFFLINE`）· Node.js v22（零第三方依赖）

面向电源硬件工程师的跨模型开源 **Agent Skill**，深度接入嘉立创 EDA 专业版内置 CLI（`lceda-pro`）与 `.eprj3` 文件夹工程，打通 **「电气参数计算 → 立创商城真实封装选型 → 规范原理图生成 → 电源约束自定义 PCB 布局布线（禁用自动布线）→ 12 项电源专项裕量审查 → 需求变更增量改版（ECO）复验」** 完整工程闭环。

---

## 核心工程亮点（直击真实电源痛点）

1. **立创商城真实封装强约束（拒绝 C99 伪编号）**
   - 严苛校验所有入库器件的 `supplierId`（正则校验正规 C 编号，拦截 `C99xxxxxxx` 社区伪编号与 `作废` 料号）、`symbolUuid` 与 `footprintUuid`，杜绝“原理图能画、PCB 无封装/贴片无现货”的常见问题。
   - 导出带真实 C 编号、封装与关键额定应力参数的 CSV / Markdown BOM。
2. **禁止使用嘉立创自动布线 —— 自研电源约束驱动的 2 层自定义布局与布线引擎**
   - 针对电源电路对 **过压安全、散热通道、EMI 电磁兼容、大电流载流** 的严苛要求，完整实现 `lib/pcb/placer.js` + `lib/pcb/grid-router.js`：
     - **过压与入口保护**：输入端子紧接 PPTC 自恢复保险丝与 TVS 浪涌钳位器件，交流整流侧额外加大安全电气间隙；
     - **EMI 与热环路优化**：Buck 紧贴 `CIN ↔ U1`、Boost 紧贴 `SW ↔ D1 ↔ COUT`；采用**主功率干线优先拓扑**（避免大电流误串经 0603 自举/采样焊盘）；`SW` 开关节点紧凑短宽，`FB` 反馈走线在 A* 代价场中受 EMI 排斥远离 `SW` 与电感磁场；
     - **散热与地平面**：按 IPC-2152 温升公式分配每条功率网络干线宽度（细间距 SOT-23-6 自动向外逃逸颈缩），强制铺设**底层完整实心 GND 参考平面** + **避障校验的散热过孔阵列与 GND 缝合过孔**；
     - **实测闭环**：3 个真实电源工程全部跑通 **0 飞线、0 DRC 错误**。
3. **直读 `.epcb2` 落盘铜皮的 12 项电源专项审查**
   - 不仅调用 EDA 原生 ERC/DRC，还直接按 EasyEDA V3 日志文档规则解析磁盘上的 `.epcb2`，量化审查电感饱和裕量、电容耐压与 MLCC DC-Bias 折损、TVS 钳位裕量、热结温与散热过孔数、功率干线实测线宽、SW-FB 实测欧氏间距、热环路距离及底层地平面完整度。
4. **需求变更增量改版（ECO）闭环**
   - 例如 `12V→5V/2A` 升级至 `12V→5V/3A`：自动先用新规格审查原板暴露 `CRITICAL` 过应力风险 → 锁定 12 个未受影响器件 → 通过 `SCH_SourcePrimitiveComponent.replace` 仅原位升级 3 个受影响器件（保留 `Unique ID` 与连线）→ 联动将功率线宽从 `34mil` 升至 `58mil` 自定义重布 → 复验达到 **0 飞线、0 DRC、0 `CRITICAL`**，输出量化 ECO 前后对比报告。

---

## 目标验收表（逐项对齐立项目标）

| 序号 | 立项目标维度 | 验收标准 | 完成状态 | 实测核验依据 |
|---|---|---|---|---|
| 1 | 电源参数计算引擎 | 支持 Buck、Boost、LDO、单相桥式整流滤波，输出电感/饱和电流、纹波、E96 分压、DC-Bias、过压、热结温及 IPC-2152 线宽约束 | ✅ 已完成 | `npm test`（`test/calc.test.js` 全通过） |
| 2 | 立创商城真实封装选型 | 拒绝 `C99` 伪编号与无封装器件，100% 采用立创商城实测带封装料号并导出 BOM | ✅ 已完成 | `test/parts.test.js` + 3 案例实测 `BOM-01` 100% 合规 |
| 3 | 规范 `.eprj3` 原理图生成 | 基于 `lceda-pro` `SCH_Source*` 与引脚几何精确连线，居中 A4 图框，0 错 0 重叠 0 越界 | ✅ 已完成 | 案例 1/2/3 均实测 `wireErrors=[]`、`overlapCount=0`、`drcErrorCount=0`、`outOfSheetCount=0` |
| 4 | 电源约束自定义 PCB 布局布线 | **禁用 `autoRouting`**；自研电源分区布局 + 2 层网格 A* 功率布线 + 底层实心 GND 铺铜 + 散热过孔，0 飞线 0 DRC | ✅ 已完成 | 案例 1(2A/3A)、案例 2、案例 3 全部实测 `ratlinesTotal=0`、`drcCount=0`、`pouredRegionCount=1` |
| 5 | 电源专项裕量与 EMI/散热审查 | 直读 `.epcb2` 实测铜皮与应力，输出 12 项分级报告，对隐患板精准拦截 | ✅ 已完成 | 案例 4 隐患板拦截 **9 项 `CRITICAL` + 3 项 `WARNING`**；案例 3 实测 11/11 全 `PASS` |
| 6 | 增量改版与量化 ECO 复验 | 锁定未受影响器件，原位替换受影响器件并联动更新 PCB 线宽与热过孔，输出前后量化对比 | ✅ 已完成 | 案例 1 `2A→3A` ECO：锁定 12 器件、原位替换 3 器件、线宽 34→58mil、`CRITICAL` 从 **2 → 0**、0 飞线 0 DRC |
| 7 | 至少 3 个可复现案例与多模型验证 | 提供一键复现脚本、安装/运行命令、预期结果与多模型兼容性验证记录 | ✅ 持续扩展中 | 已附 3+1 个完整可复现案例与 `benchmarks/model-compatibility.md`（提交前持续补充更多模型厂商实测） |

---

## 安装与环境准备

1. 安装 **Node.js `>= 18.0.0`**（本项目**零第三方依赖**，无需 `npm install`）。
2. 安装 **嘉立创 EDA 专业版桌面客户端 `v4.1.120+`**（实测版本 `JLCEDA Pro 4.1.128`，默认半离线模式即可）。
3. 克隆仓库并验证环境：
   ```bash
   git clone https://github.com/shoufa56/PowerEDA-Skill.git
   cd PowerEDA-Skill

   # 1. 运行离线单元测试与计算/隐患板审查（无需打开 EDA）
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
# 1) 生成 2A 规范原理图与立创 BOM
node bin/powereda.js generate --spec examples/case1-buck-12v-5v-2a/spec.json --name PowerEDA-Buck-Case1 --out-dir out/case1 --headless
# 2) 自定义电源 PCB 布局布线（禁用自动布线）
node bin/powereda.js route --manifest out/case1/PowerEDA-Buck-Case1_manifest.json --headless
# 3) 运行 12 项电源专项审查（解析真实 .epcb2 铜皮）
node bin/powereda.js audit --manifest out/case1/PowerEDA-Buck-Case1_manifest.json --md out/case1/audit_2a.md
# 4) 需求变更：2A -> 3A 增量改版（ECO）与改版前后量化复验
node bin/powereda.js revise --manifest out/case1/PowerEDA-Buck-Case1_manifest.json --new-spec examples/case1-buck-12v-5v-2a/spec_eco_3a.json --out-dir out/case1_eco --headless
```
- **预期结果**：
  - 2A 原理图：15 个立创正规料号（TPS54302 + SWPA8040S150MT + SMBJ15A + 1812L200 + E96 78.7k/10.7k），34 处连接，**0 错、0 重叠、0 图框越界**。
  - 2A 自定义 PCB：功率干线 `SW=34mil / VOUT=34mil / VIN=24mil`，底层完整实心 GND 铺铜，13 个热过孔，热环路 `C2↔U1 = 145.3mil`，**0 飞线、0 DRC、0 `CRITICAL`**。
  - 3A ECO 改版：改版前原板在 3A 工况报 **2 项 `CRITICAL`**（电感饱和 `Isat=3.4A/Ipeak=3.417A` + 线宽不足）；ECO 自动锁定 12 个器件、原位替换 `L1/C4/C5`、线宽联动升至 `VIN=40mil / SW=58mil / VOUT=58mil`，改版后 **0 飞线、0 DRC、0 `CRITICAL`**。

### 案例 2：5V → 12V / 0.5A Boost 升压设计（含 RHPZ 与 SW/FB 隔离）
```bash
node bin/powereda.js generate --spec examples/case2-boost-5v-12v-0.5a/spec.json --name PowerEDA-Boost-Case2 --out-dir out/case2 --headless
node bin/powereda.js route --manifest out/case2/PowerEDA-Boost-Case2_manifest.json --headless
node bin/powereda.js audit --manifest out/case2/PowerEDA-Boost-Case2_manifest.json --md out/case2/audit.md
```
- **预期结果**：MT3608 + SWPA4030S4R7MT (`Isat=3.2A`, 1.77× 裕量) + SS34 + SMBJ6.0A + E96 215k/11.3k（理论输出 12.016V，误差 0.133%）；自定义 PCB 实测 **0 飞线、0 DRC**，`SW-to-FB = 60.1mil`（>1.5mm），功率干线 `SW=25mil / VIN=24mil / VOUT=20mil`，**0 `CRITICAL`**。

### 案例 3：AC 7.5V → DC 5V / 0.25A 单相桥式整流滤波 + LDO 稳压
```bash
node bin/powereda.js generate --spec examples/case3-rectifier-ac9v-dc5v/spec.json --name PowerEDA-Rect-Case3 --out-dir out/case3 --headless
node bin/powereda.js route --manifest out/case3/PowerEDA-Rect-Case3_manifest.json --headless
node bin/powereda.js audit --manifest out/case3/PowerEDA-Rect-Case3_manifest.json --md out/case3/audit.md
```
- **预期结果**：MB6S (600V) + 1812L150/33V + SMBJ18A + 3300µF 16V + AMS1117-5.0 (SOT-223)；自定义 PCB 实测 **0 飞线、0 DRC、0 条底层非 GND 走线、12 个散热过孔**，11/11 项电源审查全部 **`PASS`**（0 `CRITICAL` / 0 `WARNING`）。

### 案例 4（附加对照）：刻意埋错的“隐患 Buck 板”专项审查
```bash
node bin/powereda.js audit --fixture examples/case4-flawed-board-audit/flawed_buck.json
```
- **预期结果**：在 1 秒内精准拦截全部 9 项 `CRITICAL` 风险（C99 伪编号缺封装、电感饱和 0.76×、电容耐压 1.07×、缺少 TVS、缺少热过孔、功率线宽 10~12mil 不足、SW-FB 间距仅 10mil、热环路 420mil 过大、缺少底层 GND 铺铜）。

### 一键端到端复现全部 4 个案例（含实机 EDA）
```bash
node scripts/run-all-cases.js --live
```

---

## 仓库目录结构

```text
PowerEDA-Skill/
├── SKILL.md                           # 跨宿主 Agent Skill 标准说明
├── README.md                          # 中文说明、目标验收表与复现文档
├── bin/powereda.js                    # 统一 CLI (detect/calc/generate/route/audit/revise)
├── lib/
│   ├── calc/                          # Buck / Boost / LDO / Rectifier / E96 / DC-Bias / IPC-2152 引擎
│   ├── eda/client.js                  # lceda-pro CLI 稳健桥接客户端
│   ├── parts/lcsc-selector.js         # 立创商城正规 C 编号与真实封装强校验选型器
│   ├── schematic/                     # A4 居中原理图拓扑蓝图与 SCH_Source* 构建器
│   ├── pcb/                           # 电源模块化布局器 + 2 层自定义 A* 功率布线引擎（禁自动布线）
│   ├── audit/                         # .epcb2 V3 日志直读解析器 + 12 项电源专项审查器
│   └── revise/reviser.js              # 增量改版 (ECO) 原位替换与前后量化对比引擎
├── scripts/run-all-cases.js           # 一键可复现验证脚本（离线 / 实机双模式）
├── examples/                          # 3+1 个完整可复现测试案例及 ECO 变更规格
├── benchmarks/model-compatibility.md  # 多模型厂商横向实测记录
└── test/                              # 15 项自动化单元测试
```

---

## 参赛话题

`#嘉立创EDA AI生态热身赛`
