# 项目地图与文档管理

## 职责与边界

该能力管理单次需求文档、验收证据和长期维护的项目地图。流程 YAML 声明节点应产出什么，项目配置决定文档根目录与命名格式，模板提供内容骨架；CLI 解析路径、检查门禁并执行经确认的文档变更。

## 文档类型

| 文档 | 作用 | 常见位置 |
|---|---|---|
| 需求入口 | 背景、确认结论、方案和交付摘要 | `docs/design/<designId>/index.md` |
| task 说明与结果 | 编码范围、执行结果和审查依据 | `tasks/`、`results/` |
| 返工记录 | 关联原 task 的每轮返工要求 | `reworks/<taskId>/` |
| 验收证据 | 记录验证、审查和交付依据 | `evidence/` |
| 项目地图入口 | 能力摘要、代码入口和能力/设计文档链接 | `{output.root}/{output.guide.dir}/{output.guide.readme}` |
| 术语表 | 多个能力共享的术语和状态定义 | `output.guide.glossary` |
| 能力说明 | 单项能力的业务规则、状态流转与代码入口 | `output.guide.capability` |
| 跨能力场景 | 串联多个能力的端到端业务流程 | `output.guide.scenario` |

实际路径由 `.spec/project.yaml` 的输出配置和生效流程 `outputs` 共同决定，缓存流程会展开项目路径；Agent 应读取 `.spec/.cache/config.yaml` 与 `.spec/.cache/flow/<flow>.yaml`。

## 项目地图更新流程

```mermaid
flowchart LR
    Change[已审查的实现变更] --> Preview[guide preview 生成差异预览]
    Preview --> Confirm{用户确认}
    Confirm -->|确认| Apply[guide apply 写入]
    Confirm -->|不确认| Stop[不写入]
```

`guide preview` 按配置的 guide 根目录解析相对目标，展示新旧内容差异；只有用户确认后执行 `guide apply` 才写文件。能力说明、术语表和场景文档按 `output.guide` 的文件格式定位，不再使用 page/module 模式或页面注册表。项目地图 README 是能力入口；流程 doc 节点声明的 README 被应用后，CLI 才记录 `docApplied` 并推进节点。

项目地图建议采用以下结构：

```text
docs/guide/
├── README.md                 # 项目概览与能力地图
├── glossary.md               # 跨能力共享术语
├── capabilities/             # 每个能力一份文档
└── scenarios/                # 需要串联多个能力的端到端场景
```

能力文档按场景说明参与者操作、系统响应、数据/状态变化、结果与代码入口。存在分支时可加业务流程图，存在状态流转时可加状态机图，涉及多参与者或异步交互时可加时序图；不为每个场景强制重复绘制三类图。

## 代码入口

| 位置 | 职责 |
|---|---|
| `src/documents/design/` | 需求目录上下文、输出位置和运行时变量解析 |
| `src/documents/templates/index.ts` | 模板查找、优先级、列表与占位符渲染 |
| `src/documents/guide/index.ts` | 项目地图目标解析、预览差异和确认后应用 |
| `src/nodes/outputs.ts`、`src/nodes/document.ts` | 节点产出路径与文档节点门禁 |
| `assets/templates/standard/`、`assets/templates/front-end/` | 内置流程文档模板 |
| `assets/templates/guide/` | 项目地图 README、术语表、能力和场景模板 |

