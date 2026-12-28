# AGENTS.md — PowerEDA-Skill 协作与开发铁律

> 本文件供 **Codex / Claude Code / Antigravity / Trae** 等所有编程与硬件 Agent 自动读取。

## 1. 项目概览
- **仓库**：`PowerEDA-Skill`（`https://github.com/shoufa56/PowerEDA-Skill`）
- **定位**：面向电源硬件工程师的开源 Agent Skill，直接驱动 **嘉立创 EDA 专业版官方内置命令行客户端（`lceda-pro` / `easyeda-pro` CLI，V4.1.70+）**，来源详见官方文档：[命令行客户端 | 嘉立创EDA专业版用户指南](https://prodocs.lceda.cn/cn/api/guide/cli.html)。
- **技术栈**：纯 Node.js（`>= 18`，零第三方依赖），无外部 MCP 依赖。

## 2. 不可违背的工程红线
1. **严禁调用嘉立创自动布线（`pcb_Document.autoRouting`）或自动布局（`importAutoLayoutJsonFile`）**：所有布局布线必须由 `lib/pcb/` 自定义电源引擎完成。
2. **严禁使用 `C99xxxxxxx` 社区伪编号或无实体封装的符号**：所有入库器件必须经 `lib/parts/lcsc-selector.js` 校验正规立创 `C` 编号、`symbolUuid` 与 `footprintUuid`。
3. **严禁关闭或覆盖用户已打开的嘉立创桌面窗口**：操作 `session list` 时只管理 `origin === "cli"` 会话，绝不触碰 `origin === "user"` 会话；测试新工程一律使用独立工程名。
4. **未经用户明确要求，严禁执行 `git push`**：只做干净的本地 commit。
5. **改完视觉/布局必须看桌面端真图**：严禁仅凭离线合成 SVG 下结论，必须运行 `node scripts/desktop-capture.js <project.eprj3> <outDir> <prefix>` 导出真实 2200px 原理图 PNG 与真实 PCB 画布 PNG 并检查 `getPrimitivesBBox` 零叠压。

## 3. 嘉立创 EDA Pro 4.1.x 实测底层要点（防踩坑）
- `PCB_Drc.createNetClass` 的颜色参数 `alpha` **必须传 `255`**（传 `1` 会被序列化为 `#RRGGBB01` 导致覆铜与实时走线几乎全透明隐身）。
- 四层板堆叠通过 `await eda.pcb_Layer.setTheNumberOfCopperLayers(4)` 启用（内层固定为 Layer `15` = `IN1_GND`、Layer `16` = `IN2_PWR`）；多参考地平面（如半桥 `GND` | `PGND` 星形隔离）在 `placer.js` 中用 `planeNets: ['GND', 'PGND']` 配合 `perimeterViaFence.splitNetAtX` 实现。
- Windows 下向 `lceda-pro invoke` 传超大 `--args`（> 6KB，例如 40+ 器件四层板布线负载）会触发 32KB `ENAMETOOLONG`，`lib/eda/client.js` 已自动将大 JSON 内联进 `--code-file`。
- 丝印装饰直线（Layer 3）须用 `eda.pcb_PrimitivePolyline.create('', 3, poly, width, false)`，不能用空网络的 `pcb_PrimitiveLine`。
- 原理图真图导出优先用 `eda.sch_ManufactureData.getPngFile('sch.png', { width: 2200 })`；PCB 真图与 3D STEP 导出（`eda.pcb_ManufactureData.get3DFile`）须在 `headless: false` 可见会话中运行（`headless: true` 无 WebGL 上下文会导致 3D STEP 导出挂起），Gerber/BOM/PickAndPlace 则可在 `headless: true` 下直接完成。
- 写盘后可用官方 `lceda-pro format validate --file <file> --lenient` 验证 `.esch2` / `.epcb2` 格式合规性（已集成至 `route` 默认门禁、`audit --format-validate` 与 `export` 命令）。

## 4. 每次改动的最小验收清单
```bash
npm test                          # 全部 150 项离线单元测试通过（含 NGspice WASM 求解、安全/布线/Gerber/ECO/自适应布局回归及阶段二 36 项只读 PCB 布线质量分析验证）
node scripts/run-all-cases.js     # 离线计算 + 隐患板审查 + HV 口径 + 离线布线全通过（不调用 lceda-pro）
```
- **严禁混淆离线测试与嘉立创 EDA 实机验证**：`npm test` 与 `node scripts/run-all-cases.js` 为离线确定性验证（CI 自动运行）；涉及真实 `.eprj3` 生成/布线/制造导出时须实机运行 `node scripts/run-all-cases.js --live`；
- **安全审查铁律**：宁可 `UNKNOWN` 阻断，绝不虚假 `PASS`；正式生产发板必须走 `export --release --safety-report <safety.json> --sign-off <signoff.json>`，绝不声称自动审查等同于 IEC / UL / CCC 安规认证；
- 涉及原理图或 PCB 生成/布线/改版逻辑时，须实机跑通对应拓扑，确认：
  - 原理图：`wireErrors === []`、`overlapCount === 0`、`drcErrorCount === 0`、0 `$1N` 孤岛网；
  - PCB：`ratlinesTotal === 0`、`drcCount === 0`、`bodyClearanceVerification.collisionCount === 0`、`minComponentGapMil >= 35`；
  - 经 `scripts/desktop-capture.js` 实拍图肉眼复核无文字叠压与飞线。
