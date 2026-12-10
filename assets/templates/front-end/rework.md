# 返工要求

- 任务：{taskId}（{taskTitle}）
- 原结果：{resultFile}
- 当前为第 {attempt} 次返工

## 问题与证据

{reviewNote}

## 需要修正

（逐条列出必须解决的问题，每条写明判定标准。）

## 修改范围与验收

遵循原任务已确认的范围和验收标准；若信息不足以定位问题，暂停并向主 Agent 报告，不擅自扩大改动范围。

## 完成后

将新结果写入 {nextResultFile}，使用本次返工输出的运行 ID 执行 lm-spec task submit {taskId} --run-id RUN_ID 回写结论，再由主 Agent review。
