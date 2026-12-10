<!-- lm-spec:begin · written by lm-spec init -->
以下内容由 lm-spec 初始化管理，请勿在标记内手工修改。

- 需求、方案、任务与验收按 lm-spec 技能的流程执行。
- 缺少必要资源时如实标注为未验证或 blocked，不编造资料。
- 本项目依赖 lm-spec CLI（命令 `lm-spec`）。命令不存在时先安装（需 Node ≥ 24.9）：`npm install --global lm-spec`，
  然后在项目根执行 `lm-spec setup` 补齐本机技能与 MCP 配置，再开始需求开发。

<!-- lm-spec:end -->
# 项目研发约定

本文件由 lm-spec 初始化生成，请按项目实际情况补充，后续初始化不会覆盖修改。

- 需求、方案、任务与验收记录位于配置指定的文档目录，流程由 `.spec/config.yaml` 选择。
- 修改代码前先确认范围与验收标准；无法确认的关键问题交用户决定，不做无依据猜测。
- 执行 lm-spec 流程节点时按节点声明使用技能与 MCP，缺失资料时如实标注为未验证。
