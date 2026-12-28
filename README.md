# PowerEDA-Skill · 让 AI Agent 设计和审查电源板

把电源需求交给 Agent，从器件选型、离线仿真到可编辑的嘉立创 EDA 原理图和 PCB。已有工程也可以单独审查，或按新规格做增量改版。

**[下载实机演示 · 2 分 33 秒](https://github.com/shoufa56/PowerEDA-Skill/releases/download/r7b-demo/PowerEDA-R7B-1.5x.mp4)** · [纯录屏与字幕](https://github.com/shoufa56/PowerEDA-Skill/releases/tag/r7b-demo) · [安装指南](INSTALL_FOR_AI.md) · [示例命令](docs/examples.md) · [三厂商验证](benchmarks/model-compatibility.md)

[![R7B 四层半桥，点击查看嘉立创 EDA 专业版桌面实录](docs/previews/r7b-cover.jpg)](https://github.com/shoufa56/PowerEDA-Skill/releases/tag/r7b-demo)

**零飞线，能直接发板吗？** 视频里的 R7B 半桥通过了布线检查，但独立安全审查发现缺少板载熔断和硬件过流切断等问题，最终结论为 `BLOCKED`。[查看 R7B 原理图、PCB 和复现步骤](docs/r7b.md)

## 把这段话发给 Agent

复制给能读取 GitHub 仓库、访问本地文件并运行命令的 Agent。

```text
请读取 https://github.com/shoufa56/PowerEDA-Skill
按照 INSTALL_FOR_AI.md 安装 PowerEDA-Skill，检查本机环境。
先跑 5 V 转 12 V、0.5 A 的 Boost 离线仿真，告诉我波形文件在哪里、哪些工况有警告。
如果已安装嘉立创 EDA 专业版，再检测官方 CLI 是否可用。
```

| 想做什么 | 需要什么 |
|---|---|
| 计算参数、运行示例、离线仿真、分析本地文件 | Node.js 18+ 和完整仓库，含内置 NGspice 46 WASM。无需 `npm install` |
| 生成原理图、写入 PCB、导出制造文件 | 另需嘉立创 EDA 专业版和[官方命令行客户端](https://prodocs.lceda.cn/cn/api/guide/cli.html)。推荐 4.1.120+，实测 4.1.128 |
| 在桌面端独立复核仿真 | 可选用 NGspice 仿真扩展，导出 CSV 后[对比结果](docs/simulation.md) |

核心流程无需第三方 MCP 或额外 EDA 插件。Agent 使用的入口文件是 [SKILL.md](SKILL.md)。

## 先看一条真实波形

```bash
git clone https://github.com/shoufa56/PowerEDA-Skill.git
cd PowerEDA-Skill
node bin/powereda.js simulate --spec examples/case2-boost-5v-12v-0.5a/spec.json --sweep --out-dir out/sim/boost_judge
```

用浏览器打开 `out/sim/boost_judge/boost_nom_full.html`，查看标称输入满载波形。其余三个工况和告警见同目录的 `simulation.md`。

在 v0.10.2 的规格模式下，四个工况的开环纹波为 **21.71–25.36 mVpp**。标称满载时输出均值约 11.63 V，偏离 12 V 目标，仍有稳压警告。仿真结果用于设计复核，尚未经过样机实测。[了解计算参数与实际选件的区别](docs/simulation.md)

## 从需求到可编辑工程

| 给 Agent 的任务 | 可以检查的结果 |
|---|---|
| 设计 12 V 转 5 V、2 A 的 Buck | 核对立创料号、符号、封装和引脚，输出计算书、BOM 和原生 `.eprj3` 工程 |
| 把负载从 2 A 改为 3 A | 示例保留 12 个器件，替换 L1、C4 和 C5，同步更新原理图标注并复查 PCB |
| 设计四层半桥 | 自研引擎按网络设置线宽与间距，执行布局、布线和覆铜，不调用 EDA 自动布局或自动布线 |
| 审查已有电源板 | 读取工程文件，分别报告电气与布线问题、安全证据缺口、人工复核项 |
| 整理制造资料 | 将板厂上传文件和工程复核资料分别放入 `fab_upload/` 与 `review_pack/` |

| Buck 原理图 · 改版后 | Buck PCB · 改版后 |
|---|---|
| ![5 V 3 A 原理图](docs/previews/buck_eco_master_real_sch.png) | ![5 V 3 A PCB](docs/previews/buck_eco_master_real_pcb.png) |

[案例与命令参考](docs/examples.md) 收录 Buck、Boost、整流与 LDO、四层双路 Buck Pro、半桥和隐患板。不同拓扑的生成、仿真与审查覆盖范围见各示例。

## 如何验证

在仓库根目录运行。以下结果分开统计，实机流程会创建工程并导出文件。

| 命令 | 环境 | 已记录结果 |
|---|---|---|
| `npm test` | 离线 | 150 项单元测试通过 |
| `node scripts/run-all-cases.js` | 离线 | 13 步通过，含隐患板拦截、半桥间距和布线检查 |
| `node bin/powereda.js detect` | 本机 EDA | 查看客户端路径、版本和运行模式 |
| `node scripts/run-all-cases.js --live` | 本机 EDA | 34 步实机回归记录，含格式校验和制造导出 |

Google、DeepSeek、OpenAI 在同一提交 `8b1194c` 上分别完成了 148 项单测、13 步离线检查和 34 步实机回归。后续新增测试单独统计。[测试环境、原始摘要与限制](benchmarks/model-compatibility.md)

## 交付边界

当前案例完成了**设计验证**。样机焊接、带载波形、温升和生产验证仍待开展。80 V / 30 A 是另一版半桥的设计目标，视频中的 R7B 目标为 80 V / 5 A。

正式生产导出需要 `export --release --safety-report <safety.json> --sign-off <signoff.json>`。缺失关键证据时保留 `UNKNOWN` 并阻止放行。自动审查不能替代认证或工程师签核。[审查与签核示例](docs/examples.md)

---

**v0.10.2** · [更新日志](CHANGELOG.md) · [交接与已知问题](HANDOFF.md) · [MIT 许可](LICENSE) · [NGspice 许可与来源](vendor/ngspice/README.md)

嘉立创 EDA AI 驱动硬件开发工具生态热身赛 · AI Agent 赛道 · `#嘉立创EDA AI生态热身赛`
