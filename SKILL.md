---
name: powereda-skill
description: >-
  面向电源硬件工程师的嘉立创 EDA 专业版（lceda-pro / easyeda-pro）AI 辅助设计、
  专项裕量审查与增量改版（ECO）Skill。支持 Buck、Boost、LDO、单相桥式整流滤波等拓扑的
  工程参数计算、立创商城正规封装器件选型（拒绝 C99 伪编号）、规范 A4 图幅 .eprj3 原理图生成、
  电源约束自定义 PCB 布局布线（禁用 EDA 自动布线，兼顾过压保护、散热铺铜/热过孔、EMI 热环路与
  SW/FB 隔离、IPC-2152 载流线宽、真实封装零叠压手焊间隙与原生 device2device DRC）、16 项电源与
  DFM 专项裕量审查、嘉立创桌面端真图自检及需求变更增量改版闭环。
  Trigger on: "电源设计", "Buck", "Boost", "LDO", "整流", "电源审查", "电源改版",
  "PowerEDA", "降额检查", "电源PCB", "开关电源".
---

# PowerEDA-Skill：电源设计、裕量审查与增量改版 Agent Skill

> `#嘉立创EDA AI生态热身赛`

本 Skill 用于指导任意主流大模型 / Agent 宿主调用 `PowerEDA-Skill` 工具链与嘉立创 EDA 专业版 CLI（`lceda-pro` / `easyeda-pro`），完成从电气指标到可打样 `.eprj3` 工程的电源开发与审查闭环。

## 强制工程原则（执行前必读）

1. **只用立创商城正规 C 编号与实体封装**：严禁使用 `C99xxxxxxx` 社区伪编号或无封装符号。所有器件须经 `lib/parts/lcsc-selector.js` 校验 `supplierId`、`symbolUuid`、`footprintUuid`。
2. **原理图优先采用规范正交真连线且完全避开 A4 标题栏**：通过 `lib/schematic/wire-router.js` 与 `sch_PrimitiveWire.create` 绘制完整顶层功率母线、底层 GND 母线、局部 `EN` 上拉（杜绝穿底绕线）、标准 T 型节点圆点与功能分区框；整体抬升至 `Y = 250..752` 避开右下角 A4 标题栏、关闭分段蓝字重复标注，并在生成后执行网表完整性校验（严禁出现 `$1N` 孤岛网或引脚意外短路）。
3. **禁止调用嘉立创自动布线（`pcb_Document.autoRouting`）**：电源 PCB 必须走 `node bin/powereda.js route`（`lib/pcb/rules.js` + `lib/pcb/placer.js` + `lib/pcb/grid-router.js`），显式保证：
   - **原生 `PCB_Drc` 规范化规则写入**：自动创建 `PWR_AC`、`PWR_MAIN`、`PWR_SW`、`SIG_FB`、`SIG_CTRL`、`GND_PLANE` 网络类，并在嘉立创 EDA 原生规则矩阵中写入分级线宽、安全线距（Power ≥ 12mil、AC ≥ 20mil、SW↔FB ≥ 50mil、板边 ≥ 20mil）及 **`device2device = 0.508mm (20mil)` 器件实体防叠压 DRC**；
   - **基于真实 `getPrimitivesBBox` 的手焊级零叠压布局 + 丝印归正**：主功率流 `J1 → F1 → TVS → CIN → U1 → L1/D1 → COUT → J2` 激光齐平排布，配 4 颗对称 M3 安装孔；确保全部相邻器件实体最小间距 `≥ 35mil`（实测 `49.5–58.4mil / 1.26–1.48mm`），自动将每颗器件位号丝印归正为水平 `0°` 并避开实体外框与焊盘；
   - **45° 直线优先 + 路径平滑**：对齐功率干线优先走直线与 45° 倒角，复杂绕障经 A* 后二次平滑消除锯齿；
   - **双层铺铜与散热通道**：顶层局部功率铺铜（`VIN` / `VOUT` / `VRECT` / `LDO_THERM_VOUT`）+ 底层完整实心 GND 参考平面 + 对齐的南向 GND 缝合过孔与散热过孔阵列。
4. **先算再画，画完必审并做桌面端真图自检**：每个工程生成后必须运行 `audit` 解析真实落盘 `.epcb2` 铜皮与器件实体 BBox（含线宽 `PCB-01`、分级线距 `PCB-02`、器件零叠压与手焊间隙 `DFM-01`），并建议调用 `node scripts/desktop-capture.js <project.eprj3> <outDir> <prefix>` 从嘉立创桌面端导出 2200px 真实原理图 PNG 与真实 PCB 画布 PNG 进行视觉复核。
5. **增量改版锁定未受影响约束**：指标变化（如电流从 2A 升至 3A）必须调用 `revise`，在原 `.eprj3` 上精准替换受影响器件（跨符号宽度替换时自动补桥接微线段并复核网表连通性）并联动重布与前后量化对比。

---

## 标准工作流与命令

所有命令在仓库根目录执行（需 Node.js >= 18、已安装 `lceda-pro` v4.1.120+）：

### 1. 环境探测（首步必跑）
```bash
node bin/powereda.js detect
```
确认输出包含 `executable`、`version` 与 `mode`；若未检测到客户端，请提示用户安装桌面版嘉立创 EDA 专业版。

### 2. 电源工程计算书（无需启动 EDA）
将用户自然语言指标整理为 `spec.json`（`topology`: `buck` | `boost` | `ldo` | `rectifier`），执行：
```bash
node bin/powereda.js calc --spec <spec.json> --out out/calc.json --md out/calc.md
```
检查输出中的电感峰值/饱和电流、电容耐压与 DC-Bias、E96 反馈分压、过压 TVS、热结温与 IPC-2152 线宽约束；若存在 `CRITICAL` 风险（例如高压差 LDO 烧板），先向用户预警或建议改用 Buck 拓扑。

### 3. 立创真实封装选型 + 规范 `.eprj3` 原理图生成
```bash
node bin/powereda.js generate --spec <spec.json> --name <ProjectName> --out-dir out/proj --headless
```
核验返回 JSON：`wireErrors` 必须为 `[]`、`overlapCount === 0`、`drcErrorCount === 0`、`outOfSheetCount === 0`。

### 4. 电源约束自定义 PCB 布局与确定性布线（禁用自动布线）
```bash
node bin/powereda.js route --manifest out/proj/<ProjectName>_manifest.json --headless
```
核验返回 JSON：`failedConnections` 为 `[]`、`edaVerification.ratlinesTotal === 0`、`edaVerification.drcCount === 0`、`pouredRegionCount >= 1`。

### 5. 16 项电源专项裕量 / 过压 / 散热 / EMI / DFM 审查与桌面端真图复核
```bash
# 审查刚生成的工程（自动解析真实落盘 .epcb2 铜皮与器件实体 BBox）
node bin/powereda.js audit --manifest out/proj/<ProjectName>_manifest.json --md out/proj/audit.md

# 从本机嘉立创桌面端导出 2200px 真实原理图 PNG + PCB 真画布 PNG + 实体叠压统计
node scripts/desktop-capture.js <path/to/board.eprj3> out/desktop board

# 或审查任意已有 .eprj3 工程
node bin/powereda.js audit --eprj3 <path/to/board.eprj3> --spec <spec.json> --md out/audit.md

# 或运行隐患板对照案例
node bin/powereda.js audit --fixture examples/case4-flawed-board-audit/flawed_buck.json
```

### 6. 需求变更增量改版（ECO）与改版前后量化复验
```bash
node bin/powereda.js revise \
  --manifest out/proj/<ProjectName>_manifest.json \
  --new-spec <spec_eco.json> \
  --out-dir out/proj_eco \
  --headless
```
核验输出中的锁定器件列表、原位替换器件清单、线宽升级记录、0 飞线 0 DRC，以及改版前后 `CRITICAL` 数量清零情况。

---

## 异常处理指引

- **冷启动库未就绪**：内置 12 秒重试等待，如仍失败请重启客户端或检查网络是否处于 `HALF_OFFLINE` 模式。
- **新建工程重名失败**：更换 `--name` 或带时间戳命名。
- **PCB 出现飞线或 DRC 违规**：检查 `pcb_report.json` 中 `drcSummary` 与 `failedConnections`，优先调整 `lib/pcb/placer.js` 器件间距而非启用自动布线。
- **ECO `REPLACE_REJECTED`**：不同封装/符号外形宽度差异 >5% 时，`reviser.js` 会自动回退至同锚点重放并复跑 DRC。
