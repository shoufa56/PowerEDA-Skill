# 将 PowerEDA-Skill 安装到 Agent

[返回首页](README.md) · [Skill 入口](SKILL.md) · [R7B 实录与复现](docs/r7b.md)

本指南适用于能读取文件、运行本地命令的 Agent。安装后先运行离线示例。只有用户要求实机生成时，才新建嘉立创工程。

## 1. 确认环境与仓库

执行 `node -v` 和 `npm -v`，确认 Node.js 至少为 18。已有完整仓库时复用该目录并保留本地改动。没有仓库时执行以下命令。

```bash
git clone https://github.com/shoufa56/PowerEDA-Skill.git
cd PowerEDA-Skill
```

将仓库根目录的绝对路径记为 `<REPO_DIR>`。运行 `node bin/powereda.js --version`，确认入口可用。项目没有第三方 npm 依赖，无需执行 `npm install`。保留完整的 `vendor/ngspice/` 和许可文件。

## 2. 注册 Skill

先检查当前宿主实际扫描的 Skill 目录，优先复用已有的 `powereda-skill` 安装。以下仅为常见位置。

| 宿主 | 可检查的目录 |
|---|---|
| Codex | `~/.codex/skills/` 或 `~/.agents/skills/` |
| Antigravity / Gemini | `~/.gemini/config/skills/` |
| 其他宿主 | 查看工作区的 Skill 配置或加载列表 |

1. 在宿主使用的目录下创建 `powereda-skill/`，将仓库的 `SKILL.md` 放入其中。遇到已有的本地定制内容，先比较差异，保留用户修改。
2. 如果安装目录和仓库分开，在安装目录的 `REPO_PATH.txt` 中保存仓库绝对路径。后续从仓库根目录执行命令，避免把输出写入宿主配置目录。
3. 核对文件头包含 `name: powereda-skill`。检查宿主是否已加载。无法确认时，明确报告“入口已复制，宿主加载待确认”。未配置 Skill 加载器的客户端仍可直接读取仓库中的 `SKILL.md`。

## 3. 验证离线功能

```bash
npm test
node scripts/run-all-cases.js
node bin/powereda.js simulate --spec examples/case2-boost-5v-12v-0.5a/spec.json --sweep --out-dir out/sim/boost_judge
```

- 当前版本预期 150 项单测通过、13 步离线检查通过。后者包含单测，不要将两个数字相加。
- 打开 `out/sim/boost_judge/boost_nom_full.html`，检查波形是否生成。在 `simulation.json` 中确认四个工况均为 `EXECUTED`，逐项报告告警。该示例的规格模式预期为 `SIM_WARNING`，原因见[仿真说明](docs/simulation.md)。
- 若命令失败，记录失败步骤、退出码与首条有效错误。不要用 `--allow-fail` 把失败包装成验收通过。

## 4. 检测并连接嘉立创桌面端 CLI

仅做离线计算与仿真时可以跳过。要使用实机原理图、布线和制造导出，推荐安装嘉立创 EDA 专业版 4.1.120 或更高版本（最低 4.1.70）。在仓库根目录运行以下命令：

```bash
node bin/powereda.js detect --connect
```

按返回的 `status` 处理：
- `READY`：已安装且桥接连通，记录可执行文件、版本和运行模式即可开始实机操作。
- `INSTALLED_NOT_CONNECTED`：客户端已安装但未连接；`--connect` 已尝试自动拉起，如仍失败请让用户手动打开嘉立创 EDA 专业版并登录，再重跑 `detect --connect`。
- `NOT_INSTALLED` / `VERSION_TOO_OLD`：主机未安装官方 CLI 或版本过低。向用户展示返回中的官方下载页（`https://lceda.cn/page/download`），经用户确认后可运行 `node bin/powereda.js detect --open-download --allow-fail` 打开下载页（已装在自定义路径时可设置环境变量 `LCEDA_CLI`）。安装完成后重跑 `detect --connect` 验证连接；等待期间保留离线环境并说明哪些实机功能暂不可用。

检测成功仅说明 CLI 可访问，实际生成、布线和制造导出仍需单独验证。

## 5. 交付验收结果

向用户报告仓库与 Skill 路径、宿主加载状态、Node.js 版本、测试通过数、波形路径、仿真警告，以及是否检测到桌面客户端。不要把离线测试记录为实机或实物验证。

用户可以继续发出这样的请求。

> 请读取 R7B 的外接采样规格，先给出计算书和风险清单。需要生成时，使用独立工程名，保留已有工程。

> 将这块 12 V 转 5 V 的 Buck 从 2 A 改为 3 A。先列出要更换的器件、预计保留的器件和需要复查的网络。
