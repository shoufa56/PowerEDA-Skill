# PowerEDA-Skill 项目交接与当前隐患

2026-12-27 · 嘉立创 EDA AI 生态热身赛 · AI Agent 赛道 · 作品《PowerEDA：电源设计审查与改版 Skill》

**接手第一件事是修复旧清单导致的半桥高压间距漏检。** 同一份 REV4B 板，旧清单审查退出码为 0，按当前规格独立审查却检出 `CRITICAL`。另有三套基线工程的独立安全审查均为 `BLOCKED`。可演示求解、问题定位与改版对比，当前证据不足以放行生产或宣称实板达标。

| 交接项 | 本次核实的状态 |
| --- | --- |
| 代码基准 | `main`，代码提交 `751df2e`。[package.json](package.json) 仍为 `0.9.0`，仿真变更列在 [Unreleased](CHANGELOG.md)。按提交号复现 |
| 本地与远端 | 核对时本地 `origin/main` 跟踪引用为 `0171317`。其后 `b45f093` 加入独立仿真，`751df2e` 内置引擎并修正参数。未推送，交接后以 `git status -sb` 为准 |
| 本次验证 | Windows、Node.js `22.22.0`。122 项测试和 13 步离线验收通过。另对磁盘工程做了只读审查，未运行当前提交的 `--live`，未改动 EDA 工程或用户窗口 |
| 证据位置 | 本机 `out/handoff-751df2e/` 保存本次审查的同名 `.json` 和 `.md`，`out/sim/` 保存仿真。`out/` 被 Git 忽略，克隆仓库不会获得这些文件。可从[基线总表](docs/baselines/stage0-baseline-summary.md)核对工程指纹 |

## P0　同一块半桥板被两种审查入口判成不同等级

目标为 `PowerEDA-HalfBridge-80V30A-REV4B`，`.epcb2` 的 SHA-256 前 16 位为 `5a9fbbc96f054c55`。两条命令读取同一份 PCB，项目间距阈值均为 23 mil。本次未追加 `--strict`、`--allow-fail` 或官方格式复验。

| 审查入口 | `PCB-02` 找到的最小间距 | 结论与退出码 | 本机报告 |
| --- | --- | --- | --- |
| `audit --manifest`，沿用旧计算书 | `SW ↔ Q2.3(Q2_S)`，20.5 mil | `WARNING`，0 | `rev4b-manifest-audit.md` |
| `audit --eprj3 --spec`，按当前规则重算 | `HO_DRV ↔ D1.2(BOOT_A)`，12.7 mil | `CRITICAL`，2 | `rev4b-audit.md` |

**已定位原因。** [CLI](bin/powereda.js) 将旧 `manifest.calc` 交给 [审查器](lib/audit/auditor.js)，[几何解析器](lib/audit/epcb-parser.js) 优先采用传入的 `hvNets`。该清单缺少当前 [半桥计算器](lib/calc/halfbridge.js) 已纳入的 `BOOT_A`。只在内存副本里补入该网络，最小间距就从 20.4998 变为 12.693 mil，等级同步变为 `CRITICAL`。板文件未变。

**复现方式**（PowerShell，在仓库根目录运行，需本机保留对应工程及旧清单）

```powershell
$manifest = 'out/v14_halfbridge/PowerEDA-HalfBridge-80V30A-REV4B_manifest.json'
$project = (Get-Content -LiteralPath $manifest -Raw -Encoding UTF8 | ConvertFrom-Json).eprj3Path
$spec = 'examples/case6-halfbridge-80v-30a-eg2106/spec.json'
node bin/powereda.js audit --manifest $manifest
$LASTEXITCODE
node bin/powereda.js audit --eprj3 $project --spec $spec
$LASTEXITCODE
```

- **临时处理**　以当前规格直读工程复核。旧清单仅用于对照。`--strict` 能让警告返回非零，但不能找回漏掉的网络对。
- **修复验收**　让历史清单保留选型和自定义网络，同时补齐现行拓扑必查网络。无法确认版本或范围时显式阻断。增加缺少 `BOOT_A` 的旧清单回归，要求两个入口在原板上都定位到 D1.2 并退出 2。修复检测逻辑后仍需单独整改板上间距。
- **受影响范围待确认**　[safety-audit](lib/safety/index.js) 也从 `calc.pcbConstraints.hvNets` 读取网络列表，需补双入口对照。本次没有证明旧清单会导致正式放行。

## P0　三套基线均未通过独立安全审查

本次用 `safety-audit --eprj3 --spec --gerber` 直接读取文件。已逐项核对 PCB、规格和 Gerber 的 SHA-256，与[归档基线](docs/baselines/stage0-baseline-summary.json)一致。未提供额外 `--safety-profile`。以下数字是项目规则的检查结果，`UNKNOWN` 表示缺少证据，同一风险可触发多个检查项。

| 工程 | CRITICAL | UNKNOWN | WARNING | 放行结论 | 本机报告 |
| --- | ---: | ---: | ---: | --- | --- |
| Buck V14，12 V → 5 V / 2 A | 0 | 7 | 7 | `BLOCKED`，退出 2 | `buck-safety.md` |
| Boost V14，5 V → 12 V / 0.5 A | 0 | 8 | 6 | `BLOCKED`，退出 2 | `boost-safety.md` |
| 半桥 REV4B，80 V / 30 A | 6 | 12 | 5 | `BLOCKED`，退出 2 | `rev4b-safety.md` |

REV4B 的 6 条严重项集中在三类问题。以下数值均来自当前规则和模型，现场仍需核验。

| 检查项 | 触发原因 | 关闭问题需要的证据 |
| --- | --- | --- |
| `SAFE-08/09/14`、`STRESS-07` | 当前 BOM 未识别到板载熔断器，硬件过流切断和保护配合缺少证据。包含 FMEA 汇总项 | 查实板内外保护边界、保护回路、器件额定值和动作验证记录，逐项复审 |
| `STRESS-03` | C1、C2 每颗估算纹波电流 9.38 A，器件记录为 1.5 A，缺寿命参数 | 核对实装料号、数据手册适用条件、实际分流与寿命依据，必要时重新选型 |
| `VIA-04` | 规则按 VBUS 60 mil 干线和 2 oz 铜厚估算 281.2 A/mm²，触发项目阈值 | 核实最窄截面、并联铜层和过孔分流，补上可追溯的载流与温升证据 |

**缺失资料**包括绝缘等级、污染等级、板材与层间介质、真实孔径与孔铜厚度、散热器与风道条件。Boost 还缺 D1 应力资料，半桥还缺 MOSFET、金属结构等资料。按报告每条 `UNKNOWN` 补齐来源后重跑，禁止用假定值填成通过。

以下命令接上节变量，可复现 REV4B 的安全审查。输出目录保留当前审查快照。

```powershell
node bin/powereda.js safety-audit --eprj3 $project --spec $spec --gerber out/baselines/halfbridge/halfbridge_rev4b_Gerber.zip --out out/recheck/rev4b-safety.json --md out/recheck/rev4b-safety.md
```

## P1　仿真已能离线运行，电气问题仍待复核

[仿真入口](lib/sim/index.js) 默认运行[嘉立创官方扩展采用的 NGspice 46 WASM](vendor/ngspice/README.md)。完整仓库和 Node.js 即可求解，无需 `npm install`、外部仿真器或 EDA 扩展。不要遗漏 `vendor/ngspice/` 或改变二进制及加载器字节。原生程序为可选入口。

- `--spec` 读取计算书，适合选型前估算。`--manifest` 按保存时的器件快照复核，**不会重新从当前原理图提取电路**。换料或手工改图后先核对清单、工程和版本。生成网表只覆盖模板主功率级。
- 已修正电感及 DCR、并联电容量和偏压估算、ESR、PWM 脉宽、半桥分流和栅极参数。已选 Buck / Boost 采用 U1 标称频率，与计算书不同会告警。2 A → 3 A 的 L1 从 15 变为 10 µH，DCR 从 47 变为 36 mΩ，输出有效容值从 41.492 变为 42.24 µF。详见[参数和模型说明](docs/simulation.md)。
- 下表来自 `out/sim/<目录>/simulation.json` 的标称工况。均为预置初始条件的开环仿真，未验证闭环调节、冷启动、完整寄生、热耦合或实板性能。

| 目录及对应工程 | 关键仿真结果 | 判定及复核重点 |
| --- | --- | --- |
| `buck2a` · Buck V14 | 4.79174 V，3.91 mVpp | `SIM_WARNING`，均值偏低 4.17%。`buck-audit.md` 的 17 项静态检查通过 |
| `eco3a` · Buck ECO V14 | 4.72336 V，5.76 mVpp | `SIM_WARNING`，均值偏低 5.53%。另见 `eco-audit.md` 的 `MAG-01/02`、`THM-01`，核对电感余量和热条件 |
| `pro` · Buck Pro V14 | 4.76730 V，5.77 mVpp | `SIM_WARNING`，仿真仅覆盖主输出，辅助 LDO 和保护电路未仿真。`pro-audit.md` 的 19 项静态检查通过 |
| `boost` · Boost V14 | 11.63885 V，448.53 mVpp，目标上限 120 mVpp | `SIM_FAIL`。四工况均超限，范围 445.24–456.44 mVpp。另见 `boost-audit.md` 的 `THM-01` 和反馈线长告警 `EMI-03` |
| `halfbridge` · REV4B | 桥臂母线最低 41.60229 V，输入下限 48 V，负载 28.90813 A RMS | `SIM_WARNING`。四工况都有 `SIM-BUS-02`。未采到双管同时导通，仍需验证驱动、死区及寄生模型 |

**优先复核 Boost 和半桥瞬态。** Boost 低谷出现在开关翻转附近，宽度不足 1 ns。保留原始全带宽结果，检查步长收敛、二极管恢复及寄生参数。半桥需区分输入规格与桥臂局部瞬态，复核母线回路和驱动模型。Buck 需单独核实导通损耗和闭环调压。模型引起的偏差与实际硬件缺陷尚未分离。

**演示与复现**

```powershell
# 从完整仓库即可运行
node bin/powereda.js simulate --spec examples/case1-buck-12v-5v-2a/spec_eco_3a.json --out-dir out/recheck/estimate
# 以下两条依赖本机已生成的清单
node bin/powereda.js simulate --manifest out/v10_buck_eco/PowerEDA-Buck-ECO-V14_ECO_manifest.json --out-dir out/recheck/eco
node bin/powereda.js simulate --manifest out/v11_boost/PowerEDA-Boost-V14_manifest.json --sweep --out-dir out/recheck/boost
```

打开 `simulation.md` 和同目录的 `*.html`。`EXECUTED` 只说明求解和解析完成。默认 `SIM_WARNING` 退出 0，`SIM_FAIL` 和 `SIM_INCOMPLETE` 退出 2。[Boost 回归用例](test/sim-wasm.test.js)专门验证超限时会报错，因此本次测试通过的同时，Boost 仿真仍然失败。分目录保存每次结果，不要把旧波形当成本次证据。

**嘉立创联调未完成。** 已用内置引擎重跑 `*_lceda.cir`，并用自导出的 CSV 验证了回读。尚缺桌面扩展独立导入、求解并导出 CSV 的实测。下一步用同一工程、同一标称工况和完整信号列执行 `--compare-csv`，保留引擎版本、原网表、原始 CSV 与差异报告。比赛演示可直接使用离线页，不宣称已自动驱动桌面仿真。

## P1　工程版本、优化报告和正式导出

### 半桥的几组数字不能互相替代

| 证据 | 可以引用的结论 | 适用范围 |
| --- | --- | --- |
| 本次 `rev4b-audit.md` | 12.7 mil，`PCB-02 CRITICAL` | 原始 REV4B，旧清单漏报原因见首节 |
| 本次 `opt1-audit.md` | 26.9 mil，`PCB-02 PASS`，仍有 `THM-01 WARNING` | 独立 OPT1，PCB 指纹前 16 位 `ed3f1c5d0dcac09b`。没有本次匹配的独立安全放行证据 |
| [离线布线自检](scripts/run-all-cases.js) | `SW ↔ Q2.3` 为 29.3 mil | 使用固定焊盘样本重新计算的指定网络对，不能代替整板最小间距 |
| [v0.7.0 实机记录](docs/verification/v0.7.0-evidence.json) | 2026-12-23 的 `PowerEDA-C6-202612230828` 为 26.9 mil，当时整套实机流程 34/34 | 仅作历史依据。当前代码尚未复跑全套实机验收 |

**优化报告有误导性文案。** [OPT1 对照](docs/baselines/halfbridge-opt1-comparison.md)的内部评估为断网 `2 → 2`，落盘独立复审为开路 0、异网短路 0。[护栏](lib/pcb-optimizer/guardrails.js)检查未连通飞线及新增断网，[报告模板](lib/pcb-optimizer/compare-report.js)却固定写“严守 0 断网 0 短路”。应追踪两条内部记录并按实际计数输出，分别列出内部评估、落盘复审和原生 DRC。三份基线的 Gerber 制造审查均有 `WARNING`，不能用路由评分替代。

**正式导出仍需人工核验。** [签核代码](lib/safety/release-gate.js)和 [CLI 导出流程](bin/powereda.js)显示，签核在重新导出前执行，当前没有自动把 `simulation.json` 作为放行条件。原理图哈希仅在报告和现场值同时存在时比较，签核人校验仅在存在 `WARNING` 时触发。不要仅凭 `FORMAL_RELEASE_SIGNED_OFF` 字段宣称可生产。下一步补测原理图缺失、无警告时未签核、导出成品与已审 Gerber 不一致三种情况。

遵守 [AGENTS.md](AGENTS.md)。普通 `export` 仅供调试，正式发板须使用 `export --release --safety-report <safety.json> --sign-off <signoff.json>`。有 `CRITICAL` 或 `UNKNOWN` 时停止，逐项处理警告，核对最终文件与签核版本。自动检查不能替代安规认证、人工复核或实板测试。

## 接手顺序与验收

1. **先复现，再修漏检。** 保留 REV4B 原板、旧清单和上述两份报告。对旧清单与当前规则补回归，随后单独复核安全审查和正式导出。不要修改基线来让测试通过。
2. **再核对仿真。** 先复核 Boost 尖峰和半桥母线谷值，再做 2 A / 3 A 选型对比与桌面扩展 CSV 交叉验证。保留失败工况、波形和模型假设。入口为 [仿真参数](lib/sim/parameters.js)、[网表](lib/sim/netlist-generator.js)、[波形分析](lib/sim/waveform-analyzer.js)、[回归用例](test/sim-wasm.test.js)。
3. **最后补参赛证据。** 用固定提交和同组样例复跑实机流程与跨模型测试。[兼容性记录](benchmarks/model-compatibility.md)的统一基准仍是 v0.7.0，Gemini 记录属于 v0.5.0。尚无当前提交的多厂商通过证据。演示可选 Buck 改版、Boost 超限和隐患板拦截。

### 常用验证命令

```powershell
git status -sb
npm test
node scripts/run-all-cases.js
```

以上为离线验收，`run-all-cases.js` 会写入 `out/verify/`，有历史报告时先保留快照。独立仿真已包含在测试内，13 步验收中的历史证据检查只验证文件结构。需要复验 EDA 生成、布线或制造导出时，再在独立工程上运行以下命令。

```powershell
node bin/powereda.js detect
node scripts/run-all-cases.js --live
# 修改原理图或 PCB 视觉布局后，用本轮工程的实际路径替换占位符再执行
# node scripts/desktop-capture.js '本轮工程路径.eprj3' 'out/recheck/capture' '本轮工程名'
```

- 只管理 `origin === "cli"` 的自建会话，禁止关闭或覆盖用户窗口及原始参考工程。只用 `lib/pcb/` 自定义布局布线，器件按 `lib/parts/lcsc-selector.js` 校验正规 C 编号、符号和封装。
- 原理图须无接线错误、重叠、DRC 错误和 `$1N` 孤岛网。PCB 须零飞线、零 DRC、零碰撞，最小器件间距 ≥ 35 mil。检查 2200 px 原理图及实际 PCB 画布，核验 `getPrimitivesBBox` 和 `audit --format-validate`。不可用 `--allow-fail` 作为通过依据。
- 项目配置见 [安装说明](INSTALL_FOR_AI.md)，Agent 工作流见 [SKILL.md](SKILL.md)。以本工作区为本轮交接来源，其他副本未同步。未经明确要求不推送、不覆盖其他副本。
