# INSTALL_FOR_AI — AI Agent 自动配置与验收手册

本文件专门面向 **Antigravity / Codex / Claude Code / Cursor / Trae / QoderWork** 等 AI Agent。
当用户说「去 GitHub 找 `shoufa56/PowerEDA-Skill`，按照说明帮我配好环境和 Skill」时，请严格按以下确定性步骤执行，目标是**零第三方插件、零卡死、一次跑通并输出可核验结果**。

---

## Step 0：识别当前宿主目录与本机环境（非阻塞）

1. **确定当前 AI 客户端的 Skill 落盘根目录**（优先复用已有目录，切勿覆盖无关配置）：
   - **Antigravity / Gemini**：`~/.gemini/config/skills/`
   - **Codex**：`~/.codex/skills/` 或 `~/.agents/skills/`
   - **Claude Code**：`~/.claude/skills/`
   - **Cursor / Trae / 其他**：使用当前宿主实际扫描的 skills 目录；若不确定，安装到当前正在读取的目录并在验收表写明绝对路径。
2. **检查 Node.js 版本**：
   - 运行 `node -v`，确认 **Node.js `>= 18.0.0`**。
   - 本项目 **零第三方 npm 依赖**，**不需要运行 `npm install`**。
   - 电路仿真直接使用完整仓库内的 `vendor/ngspice/`。保留该目录的原始字节和许可文件，无需额外安装 NGspice 或 EDA 扩展。仅做仿真时可以跳过 EDA 环境检测。
3. **探测本机是否已安装嘉立创 EDA 专业版**（非阻塞，未安装时不要中止流程）：
   - Windows 常见路径：`D:\lceda-pro\lceda-pro.exe`、`C:\Program Files\JLCEDA-Pro\lceda-pro.exe` 或已加入 `PATH` 的 `lceda-pro` / `easyeda-pro`。
   - 推荐版本：**嘉立创 EDA 专业版 `v4.1.120+`**（实测 `4.1.128`，官方原生内置 CLI，**无需导入任何 `.eext` 浏览器插件或配置第三方 MCP**）。

---

## Step 1：拉取仓库并安装本地 Skill

1. **获取源码仓库**（如当前工作区已存在 `PowerEDA-Skill` 则直接复用并记录绝对路径 `<REPO_DIR>`；否则克隆到用户常用工程目录，例如 `~/PowerEDA-Skill` 或当前工作区下 `PowerEDA-Skill`）：
   ```bash
   git clone https://github.com/shoufa56/PowerEDA-Skill.git
   ```
2. **安装 `powereda-skill` 到宿主 Skill 目录**：
   - 创建目录 `<SKILLS_ROOT>/powereda-skill/`；
   - 将 `<REPO_DIR>/SKILL.md` 复制写入到 `<SKILLS_ROOT>/powereda-skill/SKILL.md`；
   - 若 `<REPO_DIR>` 与 `<SKILLS_ROOT>/powereda-skill/` 不同，建议在 `<SKILLS_ROOT>/powereda-skill/REPO_PATH.txt` 中记录 `<REPO_DIR>` 的绝对路径，方便后续任意对话直接运行 `node "<REPO_DIR>/bin/powereda.js" ...`。
3. **校验文件完整性**：确认 `<SKILLS_ROOT>/powereda-skill/SKILL.md` 非空且 YAML Frontmatter 包含 `name: powereda-skill`。

---

## Step 2：运行离线引擎自检（无需打开 EDA）

在 `<REPO_DIR>` 中执行：

```bash
npm test
node scripts/run-all-cases.js
```

验收标准：
- `npm test` 全部 150 项单元测试 `PASS`（覆盖电源计算、立创选型、零锐角路由、原生 DRC、`.epcb2` 解析、ECO 增量改版、Gerber 完整性校验与 18+ 项专项审查）；
- `npm test` 包含 NGspice 46 WASM 实际求解测试；`scripts/run-all-cases.js` 末尾应显示 `ALL 13 VERIFICATION STEPS PASSED`。

---

## Step 3：校验嘉立创 EDA 专业版官方 CLI 连通性

在 `<REPO_DIR>` 中执行：

```bash
node bin/powereda.js detect
```

- **若成功返回 `executable`、`version` 与 `mode`（如 `HALF_OFFLINE` / `ONLINE`）**：说明官方 CLI 已完全就绪，**无需任何人工点击或插件配置**，可直接进入实机生成原理图与 4 层 PCB！
- **若提示未找到 `lceda-pro` 可执行文件**：保留已安装好的 Skill 与已通过的离线计算/审查引擎，将状态标记为「离线引擎就绪，待安装嘉立创 EDA 专业版 v4.1.120+ 后启用实机出图」，并在验收表中提示官方下载地址，**不要反复重试导致失败退出**。

---

## Step 4：输出统一验收报告（必须清晰给到用户）

全部步骤完成后，用以下简洁结构向用户汇报：

1. **安装与校验状态总表**：
   - `powereda-skill`（Skill 文件路径与校验状态）
   - `PowerEDA-Skill` 源码路径（`<REPO_DIR>`）
   - Node.js 版本与 `npm test` / `run-all-cases.js` 离线验收结果
   - 嘉立创 EDA 官方 CLI（`lceda-pro` 版本、运行模式、是否已可直接实机出图）
2. **用户是否需要手动操作**：
   - 若本机已安装嘉立创 EDA 专业版 → 明确告知 **「零手动步骤，已完全就绪」**；
   - 若尚未安装 → 提示安装嘉立创 EDA 专业版（v4.1.120+）后重跑 `node bin/powereda.js detect`。
3. **立刻可用的 3 条示范启动句**：
   - **从自然语言设计一块电源板**（自动做 ≤1 轮轻量规格对齐 + 出计算书 + 原理图 + 零锐角 PCB + 审查）：
     ```text
     用 PowerEDA-Skill 帮我设计一块 24V 转 5V/2.5A 带防反接和 3.3V 辅助供电的四层双路电源板
     ```
   - **独立审查你现有的 `.eprj3` 电源工程**：
     ```text
     用 PowerEDA-Skill 帮我审查这个电源板工程：<粘贴你的 .eprj3 路径>，输入 12V 输出 5V/2A
     ```
   - **对已有工程做需求变更增量改版（ECO）**：
     ```text
     用 PowerEDA-Skill 把现有 Buck 工程的输出电流从 2A 升级到 3A，锁定未受影响器件并输出改版前后对比
     ```
