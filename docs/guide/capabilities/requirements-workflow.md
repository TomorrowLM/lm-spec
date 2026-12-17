# 需求流程与任务账本

## 职责与边界

该能力把一次需求按项目选定的流程推进，并为节点、确认和编码任务维护统一状态。流程定义描述“有哪些阶段以及它们如何衔接”；账本记录“当前这次需求实际走到哪里”。CLI 计算状态和可执行动作，主 Agent 负责业务判断、用户确认、审查和下一步决策。

## 主要场景

### 创建需求并推进流程

`lm-spec task start` 根据有效配置创建需求目录和 `tasks.json`。节点按流程依赖依次就绪；普通阶段写入声明的输出后由主 Agent 登记完成；审批节点等待用户或主 Agent 确认；文档节点遵循自己的预览和确认门禁。

### 方案确认后登记编码任务

只有流程声明 `taskSplit: true` 的规划节点可以登记编码 task。方案确认后，主 Agent 根据已确认的范围登记 task；`taskTarget` 可将 task 归属到后续 `taskExecution: true` 的执行节点。确认或普通调研节点本身不会因此生成编码任务。

### 检查状态与下一步

`lm-spec task status` 查看当前状态，`lm-spec task next` 根据流程依赖和账本返回下一步动作。节点状态按节点类型及其所属 task 汇总；CLI 不会自动替主 Agent 执行下一节点或批量派发 task。

## 端到端流程

```mermaid
flowchart TD
    Start[创建需求与账本] --> Discover[调研并登记节点产出]
    Discover --> ReqApproval{需求确认}
    ReqApproval -->|确认| Design[编写技术方案与计划]
    ReqApproval -->|需调整| Discover
    Design --> PlanApproval{方案确认}
    PlanApproval -->|确认| Split[登记编码 task]
    PlanApproval -->|需调整| Design
    Split --> Execute[执行并审查 task]
    Execute --> AllReviewed{所属 task 全部 reviewed?}
    AllReviewed -->|否| Execute
    AllReviewed -->|是| Verify[验证与审查]
    Verify --> Feature[预览项目地图变更]
    Feature --> FeatureApproval{确认写入?}
    FeatureApproval -->|确认| Apply[应用文档变更]
    Apply --> Delivery[交付与收尾]
```

### 节点与任务状态

节点记录流程阶段或门禁；task 只记录编码实现。执行者提交后 task 可到 `completed`，主 Agent 审查通过后才到 `reviewed`。只有 `reviewed` 的依赖任务才能解锁下游。普通阶段由 `node complete` 登记；确认节点由确认命令推进。

```text
task: pending → running → completed → reviewed
                         ↘ blocked / failed
                         ↘ rework_requested → running（新 runId）
```

## 代码入口

| 位置 | 职责 |
|---|---|
| `assets/flows/standard.yaml`、`assets/flows/front-end.yaml` | 内置流程阶段、依赖、资源与产出声明 |
| `src/cli/commands/task.ts`、`src/cli/commands/node.ts` | 需求、节点和 task 命令入口 |
| `src/documents/design/context.ts` | 需求目录、任务账本及输出路径上下文 |
| `src/controller/flow-state.ts` | 根据流程和账本计算节点状态及下一步动作 |
| `src/storage/ledger/` | 账本结构、读写和状态操作 |
| `src/nodes/` | 确认、文档、输出、检查和 Agent 节点支持 |
| `src/runtime/` | CLI 与按需运行进程之间的账本操作通信 |

