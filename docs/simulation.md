# PowerEDA 电路仿真

## 先看一组波形

在完整仓库根目录执行下面的命令。只需仓库所需的 Node.js，仿真不访问网络，也不会打开或修改嘉立创工程。

```bash
node bin/powereda.js simulate --spec examples/case1-buck-12v-5v-2a/spec_eco_3a.json --out-dir out/sim/estimate
```

打开 `out/sim/estimate/buck_nominal.html`。各通道同步显示光标处的读数，可以切换时间跨度、平移或定位首通道最低点。图表和数据内嵌在 HTML 里。若要通过页尾链接打开 CSV 和网表，需保留同目录文件。

- `simulation.md` 列出取值、工况、告警和波形文件。
- `simulation.json` 记录 `engine`、`operatingPoint`、采样区间、指标、模型来源、输入与网表哈希。
- `*_lceda.cir` 是内置引擎实际使用的纯 NGspice 网表。无此后缀的 `*.cir` 另含原生程序写出波形所需的批处理命令。
- 每次求解保留 `*.log`。成功后另有 `*.dat` 原始采样、`*.csv` 和 `*.html`。每次改版或更换参数建议使用独立目录。

## 选对输入

| 输入 | 参数来源 | 适用场景 |
| --- | --- | --- |
| `--spec` | 计算书的标准电感、估算 DCR、有效容值和估算 ESR | 选型前估算 |
| `--manifest` | PowerEDA 生成或改版时保存的 `calc.spec` 和 `parts` | 核对已选器件和改版 |

两种输入选其一。清单是保存时的快照，手工改图后请先确认清单和当前工程一致。支持 Buck、Boost、半桥。Buck Pro 仅仿真主功率级。未覆盖 LDO、整流桥、辅助供电和保护电路。

按 [README 的 Case 1](../README.md) 完成生成与改版后，可用两个清单对比选型。`--sweep` 分别计算标称满载、最低输入满载、最高输入满载和标称半载。

```bash
node bin/powereda.js simulate --manifest out/case1/PowerEDA-Buck-Case1_manifest.json --out-dir out/sim/before
node bin/powereda.js simulate --manifest out/case1_eco/PowerEDA-Buck-Case1_ECO_manifest.json --out-dir out/sim/after
node bin/powereda.js simulate --manifest out/case1_eco/PowerEDA-Buck-Case1_ECO_manifest.json --sweep --out-dir out/sim/sweep
```

以仓库当前模板为例，2 A 与 3 A 的 L1 分别为 15 µH、10 µH，选型后 DCR 分别为 47 mΩ、36 mΩ。两版 C4、C5 合计标称 44 µF，按封装、介质与偏压估算后分别为 41.492 µF、42.24 µF。`--spec` 估算阶段推荐的输出电容标称 22 µF、有效 17.7 µF。清单报告同时列出计算建议与仿真采用值。

- Buck 和 Boost 按清单中的 U1 标称频率求解，与计算书不一致时告警。输入主电容取 C1，按最高输入电压估算有效值。输出主电容取 Buck 的 C4、C5 或 Boost 的 C3、C4，按目标输出电压估算有效值。ESR 由估算的单颗值按并联数量折算。清单缺少必要参数时停止，避免静默使用默认元件。
- 半桥按 RS 分流电阻并联值、Q1/Q2 导通电阻及耐压、R2/R3 栅极电阻、C1/C2 母线电容和 R7/C8 吸收网络建模。负载为 200 µH 串联电阻，驱动使用固定死区。

## 复现首页的 Boost 工况

在仓库根目录执行以下命令，浏览器打开输出目录中的 `boost_nom_full.html`。

```bash
node bin/powereda.js simulate --spec examples/case2-boost-5v-12v-0.5a/spec.json --sweep --out-dir out/sim/boost_judge
```

| 输入与负载 | 输出均值 | 纹波 | 规格模式结论 |
|---|---:|---:|---|
| 标称输入、满载 | 11.63247 V | 24.64 mVpp | 稳压偏差警告 |
| 最低输入、满载 | 11.51068 V | 25.36 mVpp | 稳压偏差警告 |
| 最高输入、满载 | 11.72452 V | 23.76 mVpp | 通过 |
| 标称输入、半载 | 11.91323 V | 21.71 mVpp | 通过 |

以上为 v0.10.2 内置 WASM 的一次运行记录。四个工况均完成求解，纹波都低于 120 mVpp。前两项的输出均值仍有偏差，因此总结果为 `SIM_WARNING`。使用实际选件清单时，电感直流电阻从估算的 80 mΩ 变为 72 mΩ，标称满载纹波为 24.71 mVpp。2 nH 的封装电感是工程估计值。

## 在嘉立创中复核

命令行默认用随仓库提供的 [NGspice 46 WASM 构建](../vendor/ngspice/README.md) 在独立 Node.js 进程中求解。每个工况都校验引擎文件。仿真无需调用 EDA 桌面扩展。

如果已有[嘉立创 NGspice 扩展](https://github.com/easyeda/eext-simulation-with-ngspice/tree/98802fafdd257a37061a84c67bb4fb80cb71c2ee)，可在波形界面导入 `buck_nominal_lceda.cir`，保留原网表和瞬态分析设置，运行后以单数据集 CSV 导出。然后对同一规格或清单执行以下命令。把 `path/to/lceda.csv` 换成导出文件路径。

```bash
node bin/powereda.js simulate --spec examples/case1-buck-12v-5v-2a/spec_eco_3a.json --compare-csv path/to/lceda.csv --out-dir out/sim/compare
```

仅对单一标称工况比较。支持共享时间轴的宽表，例如 `Time (s)`、`v(vout) (V)`、`v(sw) (V)`、`i(L1) (A)` 和 `v(vin_bus) (V)`。兼容 `l1#branch (A)`。按列名和单位匹配，请保留 `simulation.json` 的 `signals` 中全部信号。长表、压缩包、改名的探针和缺列的 CSV 不支持。`comparison.delta` 是导入指标减本次求解指标。CSV 本身无法证明使用了相同网表。

### 已复核的范围

Boost 规格模式下，嘉立创桌面扩展 v1.11.2 导出的 6,196 个采样点与内置求解结果的时间、输出电压和开关节点电压逐点一致。原 CSV 仅含节点电压，电感电流由 DCR 两端压差除以 0.08 Ω 换算。该原始文件直接导入会报告缺列。

新版网表已在 `.tran` 前插入 `.save`。再次验证时，请使用新网表重新求解，检查导出的 CSV 是否包含电感支路电流，再运行比较命令。上述历史记录未验证新网表的电流列直接导出。

已有本机原生 NGspice 时，可以显式指定 `--engine native`，或传入 `--ngspice-bin <路径>`。仅在原生模式下检索 `NGSPICE_BIN` 和系统路径。指定引擎不可用时保留未完成状态。

## 读懂仿真结果

`EXECUTED` 表示求解完成且波形可解析。电气结论见 `verdict`。`SIM_PASS` 表示本模型的已检查指标均未触发阈值，`SIM_WARNING` 需要复核。`SIM_FAIL` 表示触发失败阈值。仅生成网表、引擎缺失、求解失败、波形不完整或无法比较时，不会给出通过结论。`SIM_FAIL` 与 `SIM_INCOMPLETE` 默认退出码为 2。`--netlist-only` 只生成网表及报告，`--allow-fail` 只影响退出码。

Buck 和 Boost 在预置初始条件下至少运行 1.5 ms，保存最后 32 周期。输出均值、电流 RMS 按最后半段时间积分，纹波取这段时间内未经带宽限制的峰峰值。开关节点应力按整个保存窗口取峰值。半桥检查母线极值、两管 Vds 和栅源电压重叠等。

固定占空比无法补偿导通压降。输出偏低时先看负载、DCR 和开关导通电阻。Boost 的窄尖峰可能受开关、二极管和寄生参数假设影响，可用波形页的“定位最低点”检查原始采样。模型没有覆盖控制器闭环、冷启动、完整 PCB 寄生与热耦合。仿真结论不能替代实板测量或发板签核。
