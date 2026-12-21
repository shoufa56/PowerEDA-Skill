# 多模型厂商兼容性验证记录

> `#嘉立创EDA AI生态热身赛`  
> **官方 EDA 接入协议**：[命令行客户端 | 嘉立创EDA专业版用户指南](https://prodocs.lceda.cn/cn/api/guide/cli.html)（`lceda-pro` / `easyeda-pro` CLI）

按照赛事要求：**使用同一作品版本和同一组测试样例验证不同大模型厂商**，每家实测通过的厂商均注明模型名称及版本、测试样例、运行命令与预期结果（同一厂商仅计一次）。

## 统一测试基准（同一版本 `v0.5.0` + 同一组测试样例）

- **客户端版本**：`JLCEDA Pro 4.1.128.eafc08c8`（半离线模式 `HALF_OFFLINE`）
- **统一验证命令**：
  ```bash
  node scripts/run-all-cases.js --live
  ```
- **统一通过判定标准**：
  1. 全部自动化单元测试通过（`npm test`，覆盖计算、立创选型、自定义布线、`.esch2`/`.epcb2` 解析、ECO 规划与 16 项专项审查）；
  2. **案例 1（12V→5V/2A Buck + ECO 改版 3A）**：原理图 0 错 0 重叠 0 越界；TI EVM 5 区覆铜自定义布线 0 飞线 0 DRC 0 叠压；16/16 全 `PASS`；ECO 原位替换 3 器件锁定 12 器件，线宽 40→60mil，改版后 0 `CRITICAL`、0 飞线 0 DRC；
  3. **案例 2（5V→12V/0.5A Boost）**：原理图 0 错 0 重叠；5 区覆铜自定义布线 0 飞线 0 DRC 0 叠压，SW-FB 实测间距 ≥ 50 mil，0 `CRITICAL`；
  4. **案例 3（AC 7.5V→DC 5V 桥式整流 + LDO）**：原理图 0 错 0 重叠；AC/DC 物理禁铜隔离 4 区覆铜自定义布线 0 飞线 0 DRC 0 叠压，13/13 审查全 `PASS`；
  5. **案例 4（隐患 Buck 板对照）**：精准拦截全部预设硬伤（≥ 6 项 `CRITICAL`，实测 9 项 `CRITICAL` + 3 项 `WARNING`）。

---

## 已实测通过厂商记录

| 序号 | 模型厂商 | 模型名称与版本 | Agent 宿主 | 测试日期 | 测试样例通过情况 | 备注 |
|---|---|---|---|---|---|---|
| 1 | Google | Gemini（通过 Google Antigravity） | Google Antigravity | 2026-12-21 | 案例 1+ECO / 案例 2 / 案例 3 / 案例 4 全部实测通过 | 全程调用嘉立创官方 `lceda-pro` CLI，禁用自动布线，经本机桌面端真图复核 |

---

## 待横向补测厂商清单（同一作品版本提交前持续补充）

> 架构天然解耦模型与执行引擎（`SKILL.md` 声明完整 `spec.json` Schema 与标准流程 + `AGENTS.md` 工程铁律 + 零依赖 Node.js 确定性引擎），换用低成本模型亦可保持同等工程精度。后续将按同一测试命令依次补测并留存完整日志：

- [ ] **OpenAI**：Codex CLI / GPT-5 / o3
- [ ] **Anthropic**：Claude Sonnet / Opus（Claude Code / Antigravity）
- [ ] **DeepSeek**：DeepSeek-V3 / DeepSeek-R1（低成本模型验证）
- [ ] **阿里云**：通义千问 Qwen-Max / Qwen-Coder（低成本模型验证）
- [ ] **智谱 AI**：GLM-4 / GLM-4-Plus
- [ ] **Moonshot**：Kimi K2
