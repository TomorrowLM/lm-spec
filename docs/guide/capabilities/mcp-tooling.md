# MCP 工具接入

## 职责与边界

该能力为本机 Agent 配置可用的 MCP 服务，并提供可选的 lm-spec 聚合网关。项目流程声明需要哪些服务和工具；本机配置记录服务实际可用的位置；Agent 宿主决定运行时是否能调用这些工具。

## 主要场景

### 本地 MCP 配置

`setup` 按 `assets/agents.yaml` 支持的宿主检查 MCP 配置位置。发现已有服务时可迁移到所选 Agent 的目标位置；目标已存在同名或等价服务时保留现有配置，避免重复写入。对需要凭据或来源不明确的服务按清单和向导处理。

### MCP 聚合网关

成员可选择 gateway 模式，在 Agent 配置中接入 lm-spec 网关。运行 `lm-spec serve mcp` 后，网关将上游服务工具统一暴露，并以 `服务名__工具名` 形式路由。需要凭据的上游通过 `lm-spec login <服务名>` 管理；凭据存放在本机用户目录下，不进入项目配置。

### 内置 lm-swagger

`lm-swagger` 是随包提供的内置 MCP 服务，可查询 Swagger/OpenAPI 信息并执行相关工具。其服务实现位于 `src/mcp/servers/lm-swagger/`。

## MCP 接入方式

| 方式 | 配置位置 | 适用情况 |
|---|---|---|
| local | 目标 Agent 的项目级或用户级 MCP 配置 | Agent 直接启动各上游服务 |
| gateway | 目标 Agent 配置一条 lm-spec 服务 | 通过统一入口路由多个上游服务 |

`doctor` 与 `setup` 的 MCP 检查以 Agent 配置中的服务名和可迁移配置为依据，不会代替 Agent 实际连接服务或调用工具验证。

## 代码入口

| 位置 | 职责 |
|---|---|
| `src/mcp/config/` | 解析 Agent 配置位置、迁移预览、重复检测与安全写入 |
| `src/mcp/gateway/` | 选择上游服务、启动网关并路由工具调用 |
| `src/mcp/credentials/` | 本机服务凭据的设置和读取 |
| `src/mcp/servers/lm-swagger/` | 内置 Swagger MCP 实现 |
| `src/resources/catalog/`、`src/resources/probe.ts` | 资源来源目录及本机技能/MCP 探测 |
| `assets/agents.yaml`、`assets/catalog.yaml` | 支持的 Agent 配置路径和远程资源来源声明 |

