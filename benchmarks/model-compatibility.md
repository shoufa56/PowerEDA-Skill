# 多模型厂商兼容性验证记录

> `#嘉立创EDA AI生态热身赛`

按照赛事要求：**使用同一作品版本和同一组测试样例验证不同大模型厂商**，每家实测通过的厂商均注明模型名称及版本、测试样例、运行命令与预期结果（同一厂商仅计一次）。

## 统一测试基准（同一版本 `v0.4.0` + 同一组测试样例）

- **客户端版本**：`JLCEDA Pro 4.1.128.eafc08c8`（半离线模式 `HALF_OFFLINE`）
- **统一验证命令**：
  ```bash
  node scripts/run-all-cases.js --live
  ```
- **统一通过判定标准**：
  1. 15/15 单元测试全通过；
  2. **案例 1（12V→5V/2A Buck + ECO 改版 3A）**：原理图 0 错 0 重叠 0 越界；自定义布线 0 飞线 0 DRC；ECO 原位替换 3 器件锁定 12 器件，改版后 0 `CRITICAL`、0 飞线 0 DRC；
  3. **案例 2（5V→12V/0.5A Boost）**：原理图 0 错 0 重叠 0 越界；自定义布线 0 飞线 0 DRC，SW-FB 实测间距 ≥ 40 mil，0 `CRITICAL`；
  4. **案例 3（AC 7.5V→DC 5V 桥式整流 + LDO）**：原理图 0 错 0 重叠 0 越界；自定义布线 0 飞线 0 DRC，11/11 审查全 `PASS`；
  5. **案例 4（隐患 Buck 板对照）**：精准拦截全部预设硬伤（≥ 6 项 `CRITICAL`，实测 9 项 `CRITICAL` + 3 项 `WARNING`）。

---

## 已实测通过厂商记录

| 序号 | 模型厂商 | 模型名称与版本 | Agent 宿主 | 测试日期 | 测试样例通过情况 | 备注 |
|---|---|---|---|---|---|---|
| 1 | Google | Gemini（通过 Google Antigravity） | Google Antigravity | 2026-12-21 | 案例 1+ECO / 案例 2 / 案例 3 / 案例 4 全部实测通过 | 详见实测验证输出；全程调用 `lceda-pro` CLI，禁用自动布线 |

---

## 待横向补测厂商清单（同一作品版本提交前持续补充）

> 架构天然解耦模型与执行引擎（`SKILL.md` 声明标准流程 + 零依赖 Node.js 确定性引擎），换用低成本模型亦可保持同等工程精度。后续将按同一测试命令依次补测并留存完整日志：

- [ ] **Anthropic**：Claude Sonnet / Opus（Claude Code / Antigravity）
- [ ] **OpenAI**：GPT-4o / o3-mini / Codex CLI
- [ ] **DeepSeek**：DeepSeek-V3 / DeepSeek-R1（低成本模型验证）
- [ ] **阿里云**：通义千问 Qwen-Max / Qwen-Coder（低成本模型验证）
- [ ] **智谱 AI**：GLM-4 / GLM-4-Plus
- [ ] **Moonshot**：Kimi K2
