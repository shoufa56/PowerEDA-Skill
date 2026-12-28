# R7B 四层半桥 · 从原理图到放行审查

[返回首页](../README.md) · [中文解说版 MP4](https://github.com/shoufa56/PowerEDA-Skill/releases/download/r7b-demo/PowerEDA-R7B-1.5x.mp4) · [字幕 SRT](https://github.com/shoufa56/PowerEDA-Skill/releases/download/r7b-demo/PowerEDA-R7B-1.5x.srt) · [无配音窗口实录](https://github.com/shoufa56/PowerEDA-Skill/releases/download/r7b-demo/R7B-desktop.mp4)

片中设计来自 `PowerEDA-HB-5A-EXT-R7B`。分层和三维镜头使用原工程副本。为展示画板过程，另建同规格工程，实际调用 PowerEDA-Skill 和嘉立创 EDA 专业版 4.1.128。录制时调整了操作间隔与视口，成片经过剪辑、加速并加入中文合成配音。录屏时长不能用于推算生成耗时。

## 看视频时可以核对什么

| 时间 | 画面 | 核对项 |
|---|---|---|
| 00:00 | Skill 能力概览 | 官方 CLI、自研布线、离线仿真与改版 |
| 00:24 | 原理图 | 从空白工程放置器件，连接控制输入、EG2106 和功率级 |
| 01:15 | PCB | 查看器件分区、走线、过孔与覆铜 |
| 01:46 | 分层与三维 | 区分控制地和功率地，观察端子与电容的相对位置 |
| 02:01 | 安全审查 | 对照零 DRC 错误与禁止生产放行两项结论 |
| 02:21 | 开始复用 | 扫码打开仓库，把链接和安装要求发给 Agent |

## 读图

设计目标为 80 V 母线、5 A、25 kHz，驱动电源 12 V，四层、2 oz。板框约 98.04 × 89.92 mm。示例目录名称沿用 30 A 版本，**本例必须选用 [spec-external.json](../examples/case6-halfbridge-80v-30a-eg2106/spec-external.json)**。

原理图从左到右依次为控制输入与驱动电源、半桥驱动及自举、功率级与端子。J7 和 J8 分别位于开关输出和输入正线上，供外接采样使用。

![R7B 原理图，控制、驱动和功率三级分区](previews/r7b-sch.png)

PCB 上方为母线电容，右侧为功率端子和外接采样接口。重新生成的工程与原工程逐一比对，39 个位号的立创料号、放置位置与旋转角度一致。

![R7B PCB 顶层及覆铜](previews/r7b-pcb.png)

## 在本机复现

先完成[环境自检](../INSTALL_FOR_AI.md)。下列命令在仓库根目录执行，会创建一个新工程。如果工程名已存在，请同时修改工程名和清单路径。输出目录仅存放本次生成的清单和报告，实际工程位置见清单中的 `eprj3Path`。

```bash
node bin/powereda.js detect
node bin/powereda.js generate --spec examples/case6-halfbridge-80v-30a-eg2106/spec-external.json --name PowerEDA-R7B-Demo --out-dir out/r7b-demo --headless
node bin/powereda.js route --manifest out/r7b-demo/PowerEDA-R7B-Demo_manifest.json --format-validate --headless
node bin/powereda.js audit --manifest out/r7b-demo/PowerEDA-R7B-Demo_manifest.json --format-validate --out out/r7b-demo/audit.json
```

想看桌面绘制时，可在生成命令中用 `--live-ui` 替换 `--headless`。布线时可使用 `--live-ui --preview-3d`，此模式保留窗口，可能返回 `formatValidate(not-checked)`。请在保存工程后单独执行格式校验，不能把未检查当成通过。

## 两份报告分别回答什么问题

| 检查 | 本次结果 |
|---|---|
| 同规格工程的原理图和 PCB | 39 个器件、192 段走线、62 个过孔。零连线错误、零飞线、零 DRC 错误、零元件碰撞，最小元件间距 50.7 mil，官方格式校验零错误 |
| 原工程清单与配套 Gerber 的独立安全审查 | 5 项严重问题、13 项信息不足，`canRelease=false` |

审查指出板载熔断、硬件过流切断和输入防反接等方面存在缺口。未提供对应 Gerber 时，制造几何检查也会记录为 `UNKNOWN`，计数可能不同。视频展示的是设计验证，未进行带载、温升或安全认证测试。**不要依据这段演示直接生产或上电。**
