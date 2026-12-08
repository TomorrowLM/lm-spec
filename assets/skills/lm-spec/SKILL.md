---
name: lm-spec
description: 使用 lm-spec 流程完成需求、方案、任务、验收与返工；直接读取 .spec/.cache/config 与 .spec/.cache/flow。
---

# lm-spec 流程技能

本项目已确认的配置：启用流程 {flows}，默认流程 {defaultFlow}，文档根目录 {docsRoot}，功能说明{featuresModeLabel}。{resourceLine}

## 配置怎么读

`.spec/.cache/config.yaml` 是 CLI 合并后的生效配置；`.spec/.cache/flow/<flow>.yaml` 是对应流程的执行模板，已按合并配置中的 `resources.skills` 与 `resources.mcps` 过滤节点声明。**Agent 优先读这两个缓存文件，不要自己合并 config/user，也不要再按原始 flow 推断可用资源。** 只在缓存缺失、需要复核生成过程或修改配置时，才回读 `.spec/config.yaml` 与 `.spec/user.yaml`；需要重新生成缓存时运行 `lm-spec config` 或重新执行 `lm-spec init`。`lm-spec dispatch` 生成的任务简报已带齐该任务的产出路径与资源声明，执行任务时按简报即可。

## 使用步骤

1. 需要确认生效的流程、默认流程、文档目录或资源声明时，先读 `.spec/.cache/config.yaml` 与 `.spec/.cache/flow/<flow>.yaml`；缓存缺失时运行 `lm-spec config` 重建，不要手工编辑 `.spec/.cache`。
2. 需求开发先建 change：`lm-spec start <slug> --title "..." --flow <flow>`（省略 `--flow` 时使用 {defaultFlow}）；已有 change 用 `lm-spec status` 查看状态。
3. 按当前节点要求读取技能、MCP 与上游产物；缺失的必需资源按 blocked 回传，不编造资料。
4. 派发或执行任务用 `lm-spec dispatch <taskId>`；完成后必须回写结构化结论：`lm-spec submit <taskId> --status succeeded|blocked|failed --summary "..."`。
5. 结果文件必须存在且非空；节点声明 outputs 时逐项核对，产出落在 {docsRoot} 下。
6. 验收不通过用 `lm-spec review <taskId> --rework --note "..."`；返工按原任务迭代，文档中记录尝试历史。

## 边界

- 不改 `.spec` 配置和流程 YAML，除非需求明确要求；init 会重写团队默认 `config.yaml`，新格式 `user.yaml`、已有流程副本与模板不覆盖。
- 需要用户确认的节点先确认再继续。
- 无法确认的事实标注为未验证，不替换为猜测。
