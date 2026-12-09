# lm-spec

项目文档与研发流程 CLI：初始化项目 spec（流程模板、技能、MCP、文档模板），按流程推进需求、方案、任务、验收与返工。设计说明见 [DESIGN.md](./DESIGN.md)。

## 安装

要求 Node ≥ 24.9。

```bash
npm install --global lm-spec
```

验证：`lm-spec --help`。

从源码参与开发时，克隆仓库后执行 `npm install`、`npm run build`、`npm link`；普通项目用户不需要下载源码仓库。

## 发布要求

- 发布者需要有 npm 账号，并对 `lm-spec` 包名拥有发布权限；公开发布需要按 npm 账号要求完成二次验证。
- 发布前确认 `lm-spec` 包名仍可用，并检查 `npm pack --dry-run` 的文件清单。
- `npm publish` 会先运行测试，再构建并打包 `bin/`、`dist/` 与 `assets/`；包配置固定使用 npm 公共仓库。

## 两种上手场景

**新项目（A 初始化）**：在项目根执行 `lm-spec init`，向导依次确认 Agent 工具、流程模板、功能说明模式、技能与 MCP、接入方式等；生成的 `.spec/config.yaml` 是团队默认，随 Git 提交。

**已有项目（B clone 后开发需求）**：项目已带 `.spec/config.yaml`，无需重新 init：

```bash
lm-spec setup   # 同步配置技能/MCP，自动更新公共 lm-spec 技能；已有 MCP 不覆盖，重建 .spec/.cache
lm-spec doctor  # 复核资源与配置
```

个人偏好（技能装项目还是公共、本机 VS Code profile 等）用 `lm-spec user config` 保存到 `.spec/user.yaml`（不进 Git），覆盖团队默认。

## 常用命令

```bash
lm-spec start <slug> --title "..."   # 新建需求
lm-spec status                       # 节点状态与下一步
lm-spec dispatch <taskId>            # 派发任务（生成自包含简报）
lm-spec submit <taskId> --status succeeded --summary "..."
lm-spec review <taskId> --pass|--rework --note "..."
```

完整命令面见 `lm-spec --help` 与 DESIGN.md §8。
