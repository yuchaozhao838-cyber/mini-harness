# mini-harness 0.18.1

一个小而能用的 coding-agent harness：**零运行时依赖**、Node 原生跑 TypeScript、CLI + Web 面板 + Electron 桌面壳。读文件、改代码、跑命令、看诊断、验证结果，一条需求就能跑完整流程。

## 下载

| 文件 | 大小 | 说明 |
|---|---|---|
| `mini-harness-0.18.1-setup.exe` | ~138 MB | Windows 安装版（推荐）：装一次，桌面/开始菜单有快捷方式，自带 Electron 与 Node |
| `mini-harness-0.18.1-portable.exe` | ~125 MB | 免安装版：双击即用，不写注册表 |
| `mini-harness-0.18.1-setup.exe.blockmap` | ~152 KB | 增量更新用的 blockmap（自动更新才需要） |
| `SHA256SUMS.txt` | — | 上面几个文件的 SHA-256 |

要求：Windows x64。源码运行需要 Node ≥ 22.6（用原生类型擦除直接跑 `.ts`，没有构建步骤）。

## 这版有什么

- **核心循环**：流式对话、9 个工具（读/写/改/跑命令/搜索/诊断等）、权限分级（逐条确认 / 允许列表 / 全放行）、快照与一键回滚、待办、子 agent、重试退避、自动上下文压缩、无头 JSON 输出
- **Run 模式**：把任务冻成 RunSpec，分层验证（L0 语法 → L1 命令 → L2 基线对比 → L3 真浏览器）、硬门禁、失败修复轮、检查点与续跑、产物落盘
- **多 Agent 团队**：规划 → 执行 → 独立验收（干净副本上重跑验收命令，可驳回重做）
- **界面**：Web 面板 + Electron 桌面壳；文件/改动/待办/运行/团队/流程六个 tab；「流程」把设计稿 1.1 的 9 个阶段显性化；Markdown 报告导出
- **第三方模型**：任何 OpenAI 兼容接口（DeepSeek、硅基流动、Kimi、智谱、阿里通义、OpenAI、OpenRouter、Groq、本地 Ollama、自定义网关）

## 0.18.1 修了什么

| # | 问题 |
|---|---|
| 1 | 团队面板 id 用了 spec.id 而不是报告目录名，导致导出/续跑 404 |
| 2 | 团队任务被中止时还没写 `spec.json`，中止后无法续跑 |
| 3 | 续跑强制要求 `report.json`，规划阶段中止的任务续跑 404 |
| 4 | `/api/compact` 空历史返回 500 |
| 5 | 纯本地命令（`--verify-only`/`--workflow`/`--run-export` 等）被 API key 检查拦住 |
| 6 | 「改动」tab 切过去是空的，刷新后看不到上一回合 diff |
| 7 | 验收脚本把版本号写死，升版本后假失败 |

## 验证

- 离线测试：**1379 项 / 37 套，全过**
- 黑盒验收（真启动 CLI/Web + 真实模型）：**86/86**
- 真实模型评测任务包：**8/8 符合预期**（平均 7 步）
- 安装版 / portable / win-unpacked 都真启动过；安装、升级、卸载、快捷方式、自带 CLI/Web 都验过

细节：[docs/verification-0.18.1.md](https://github.com/yuchaozhao838-cyber/mini-harness/blob/main/docs/verification-0.18.1.md) · [docs/acceptance-0.18.1.md](https://github.com/yuchaozhao838-cyber/mini-harness/blob/main/docs/acceptance-0.18.1.md)

## 快速开始

```powershell
# 装完直接开桌面版；或源码跑：
git clone https://github.com/yuchaozhao838-cyber/mini-harness
cd mini-harness
node src/main.ts --mock "你好"      # 离线看效果，不需要 key
npm run desktop                     # 桌面版（也可 node src/main.ts 走命令行）
```

配模型：界面右上角齿轮（Ctrl+,）→ 选服务商或填自定义 OpenAI 兼容地址 → 粘 API key → 保存并应用。

## 已知限制

- Docker / 云端沙箱后端没有在发布环境验证（本机没有 Docker），只有错误路径与接口契约测试
- 只在 Windows 上跑过；Electron 桌面壳按 Windows 打包
- 真实模型评测任务包有限（8 个），不代表所有真实需求

## License

MIT
