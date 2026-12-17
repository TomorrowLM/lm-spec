# 项目初始化与环境配置

## 职责与边界

该能力为项目建立可协作的研发流程，并为每位成员准备本机 Agent、技能、MCP 和配置缓存。团队共享约定和个人机器状态分开记录，避免把某一台电脑的可用资源写进团队配置。

## 主要场景

### 首次初始化项目

项目维护者运行 `lm-spec init`，选择流程、处理 `AGENTS.md`、选择需要的技能和 MCP，并确认生成的项目配置与流程资源。项目配置、流程副本和文档模板进入仓库，后续成员可以从同一基线接入。

### 成员在本机接入

成员拉取项目并运行 `lm-spec setup`。向导选择本机 Agent，检查或安装流程需要的技能，探测和配置 MCP，将本机实际可用资源写入 `user.yaml`，再生成缓存。`doctor` 可检查配置状态；MCP 服务名存在不代表连接或工具调用已验证。

### 切换配置或更新内置资源

`lm-spec change user` 更新个人流程和 Agent 选择；`lm-spec change global` 更新团队默认流程、资源要求或推荐 Agent；`lm-spec upgrade` 同步当前 CLI 的内置流程和文档模板；`lm-spec clean` 清理 lm-spec 管理内容。

## 配置职责

| 文件 | 职责 | 是否提交 |
|---|---|---|
| `.spec/config.yaml` | 团队默认流程、资源需求和节点资源映射 | 是 |
| `.spec/project.yaml` | 项目文档根目录、输出命名、模板目录和公共变量 | 是 |
| `.spec/user.yaml` | 当前机器的 Agent 选择和本机实际可用资源 | 否 |
| `.spec/.cache/config.yaml`、`.spec/.cache/flow/` | CLI 合并后给 Agent 读取的生效配置 | 否，自动生成 |

## 配置准备流程

```mermaid
flowchart TD
    Init[项目维护者运行 init] --> Team[写入团队配置与项目变量]
    Team --> Repo[提交项目流程和模板]
    Repo --> Setup[成员运行 setup]
    Setup --> Agent[选择本机 Agent]
    Agent --> Probe[检查或安装技能与 MCP]
    Probe --> User[写入本机 user.yaml]
    User --> Cache[生成合并配置与流程缓存]
```

## 代码入口

| 位置 | 职责 |
|---|---|
| `src/cli/wizard/init.ts`、`src/cli/wizard/resource-setup.ts` | 初始化及资源设置向导 |
| `src/project/init/` | 初始化预览、文件生成、AGENTS 注入和应用 |
| `src/project/config/` | 配置读取、合并、资源过滤与缓存生成 |
| `src/project/sync/` | 扫描流程资源并预览或应用同步 |
| `src/resources/` | Agent、技能、MCP 清单和本机探测 |
| `src/cli/commands/change.ts`、`src/cli/commands/user.ts` | 个人/团队切换与 CLI 升级命令 |
| `src/project/clean/` | 初始化管理内容的预览和清理 |

