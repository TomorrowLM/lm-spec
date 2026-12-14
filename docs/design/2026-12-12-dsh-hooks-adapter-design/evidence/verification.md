# 节点证据：验证与验收

- 需求标识：2026-12-12-dsh-hooks-adapter-design
- 节点：verification
- 记录时间：2026-12-13

## 执行内容

- 核对 `src/adapters/dsh/hooks/subagent-handoff.ts` 的输入校验、原生子代理交接参数和状态同步指引。
- 核对 `src/cli/commands/task.ts` 的 DSH 原生子代理派发分支确实调用该适配器，并把本次 `taskId`、`designId`、`runId` 传入交接包。
- 核对 `DESIGN.md` 对 CLI 适配层与 DSH 插件宿主通知边界的说明。
- 执行 `npm run build`，TypeScript 构建通过。
- 执行 `git diff --check`，未发现差异空白错误；Git 仅提示部分既有文件的 LF/CRLF 换行转换。

## 判定依据

- 交接实现：`src/adapters/dsh/hooks/subagent-handoff.ts`
- 派发接入：`src/cli/commands/task.ts`
- 架构说明：`DESIGN.md`
- 任务实现记录：`docs/design/2026-12-12-dsh-hooks-adapter-design/results/task-0001.md`
- 构建命令：`npm run build`（退出码 0）
- 差异检查：`git diff --check`（退出码 0）

## 未覆盖部分

- 只运行了适配器定向测试，没有运行完整自动化测试套件。
- 未在真实 DSH 桌面会话中验证子代理启动、完成通知及状态查询；通知仍由现有 DSH 插件处理，本次没有修改插件仓库。

## 后续目录重构回归

- `node --test test/adapters.test.mjs`：6/6 通过。首次回归发现 Windows Copilot 启动器会把自定义命令误解析为 `code.cmd`；修正命令识别范围后复测通过。
- `npm run build`：通过。
- `git diff --check HEAD`：通过。
- GitNexus 已按当前工作区重建索引；结构检查为 0 个导入环。FTS 原生扩展不可用，因此全文检索功能仍关闭。
