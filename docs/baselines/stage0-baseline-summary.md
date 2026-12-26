# PowerEDA-Skill 阶段 0 项目基线总表（Immutable Stage 0 Baseline）

- **工具版本**：`v0.9.0` · **客户端**：`JLCEDA Pro 4.1.128.eafc08c8 (HALF_OFFLINE)`
- **采集时间**：`2026-12-26T14:05:36.865Z`
- **采集原则**：严格只读，未修改任何原始 `.eprj3` 工程；所有基线均绑定 `.epcb2` / Gerber ZIP / BOM SHA-256 指纹，作为后续阶段 2（布线优化）与阶段 3–4（电路仿真）不可变对照组。

## 一、三大核心拓扑实机基线对照

| 案例 | 拓扑变体 | 总走线 (mil) | 过孔 | 开路/短路/6mil违例 | 主回路实测 | Gerber 制造审查 | 权重覆盖率 | 评分 (归一化) | `routing-review` 结论 | `powereda audit` | 详细报告 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Buck 12V->5V/2A (PowerEDA-Buck-V14) | `SYNC_INT_IC` | 4846.92 | 38 | 0/0/0 | BUCK_INPUT_HF_DECOUPLING: 370.4mil | `WARNING` (15 files) | **100%** | 84/89 (94) | `ANALYSIS_PASS` | 17P/0W/0C | [buck-v14-routing-baseline.md](./buck-v14-routing-baseline.md) |
| Boost 5V->12V/0.5A (PowerEDA-Boost-V14) | `ASYNC_INT_IC_BOOST` | 4629.99 | 36 | 0/0/0 | BOOST_OUTPUT_HF_COMMUTATION: 833.36mil | `WARNING` (15 files) | **100%** | 87/89 (98) | `ANALYSIS_PASS` | 15P/2W/0C | [boost-v14-routing-baseline.md](./boost-v14-routing-baseline.md) |
| Half-Bridge 80V/30A 4L 2oz (PowerEDA-HalfBridge-80V30A-REV4B) | `HALF_BRIDGE_EXT_MOSFET` | 24710.35 | 89 | 0/0/0 | HB_DC_BUS_COMMUTATION_LOOP: 3443.14mil | `WARNING` (17 files) | **100%** | 78/100 (78) | `ANALYSIS_PASS` | 13P/1W/1C | [halfbridge-rev4b-routing-baseline.md](./halfbridge-rev4b-routing-baseline.md) |

## 二、基线文件 SHA-256 指纹（防篡改对照）

| 案例 | `.epcb2` SHA-256 (前16位) | Gerber ZIP SHA-256 (前16位) | BOM CSV SHA-256 (前16位) |
|---|---|---|---|
| case1-buck-v14 | `a016241438c25994` | `de68e312c9d54262` | `567520e03bfbca3b` |
| case2-boost-v14 | `31e94c047452c71f` | `74611bd115e11cdf` | `19292071b97cc5f4` |
| case6-halfbridge-rev4b | `5a9fbbc96f054c55` | `6abf3434c66bb461` | `977aea4c49146d35` |

## 三、嘉立创 EDA 仿真自动化接口实机探针结论（任务 3）

- **已验证可用**：`eda.sch_Netlist.getNetlist("JLCEDA")` 可稳定读取完整结构化网表；`eda.lib_SimulationModel.search` 可查询仿真库（`1N4148` 命中，但 `TPS54302`、`SS34` 返回空）。
- **已确认边界限制**：
  1. 标准 PCB 原理图（`PowerEDA-Buck-V14`）调用 `eda.sch_ManufactureData.getSimulationNetlistFile(..., "Ngspice")` 返回 `undefined`（未绑定仿真模式符号/SPICE 模型）；
  2. `eda.lib_SimulationModel.get(...)` 实测报错 `错误：本接口仅私有化部署版本有效！`；
  3. `eda.sch_SimulationEngine` 仅为外部仿真内核桥接接口（`pushData` + `addSimulationEnginePullEventListener`），无内置 `runSimulation()` CLI/API。
- **阶段 3 推荐架构**：以 `PowerEDA` 结构化网表 + 显式版本化 SPICE 模型库生成标准 NGSpice 网表，由本地独立 `ngspice` 批处理执行并解析波形与应力指标。
