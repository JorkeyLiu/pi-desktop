# 04. 内置命令

> **翻译说明：** 本页与[英文源规格](/spec/04-ux/04-builtin-commands)一一对应。代码、协议字段和标识符保持原文；如翻译与英文源事实有歧义，以英文版本为准。

## 1. 目标

定义无需插件即可使用的五条第一方命令。它们也会出现在输入框的 `/` 菜单中。

快捷键：**Cmd/Ctrl + Shift + P**（D014）

## 2. 命令 ID 约定

```text
builtin.<domain>.<action>
```

## 3. 核心内置目录

内置 registry 有意只包含以下五条命令。插件命令会动态扩展可搜索的命令列表；
应用导航、项目管理、设置、插件管理和诊断不属于内置命令契约。

| id | 标题 | 关键词 | 类别 | 风险 | 行为 |
|---|---|---|---|---|---|
| `builtin.session.new` | 新建任务 | new、chat、task | Session | 低 | 复用当前分组最新空会话，否则立即露出空首页并创建持久空会话，然后聚焦输入框 |
| `builtin.agent.compact` | 压缩对话上下文 | compact、context、tokens | Session | 低 | 为当前空闲会话创建模型上下文检查点 |
| `builtin.mode.agent` | 切换到 Agent | mode、agent | Session | 低 | 将空闲会话模式设为 Agent |
| `builtin.agent.rebuildContext` | 从转录重建上下文 | rebuild、context、task flow、reproject | Session | 低 | 从基线（最近一次实际压缩加其后的原始行，没有压缩时为完整转录）为当前空闲会话重新投影模型上下文，生成确定性的任务流检查点（**D671**、ADR 0344） |
| `builtin.agent.undoContextRebuild` | 撤销上下文重建（`commands.undoContextRebuild`） | undo、rebuild、context、restore | Session | 低 | 通过追加确定性的 `context_restore` 检查点反向撤销唯一活动任务流重建，恢复最近一次实际压缩前缀及其后全部原始行（没有压缩时为完整转录），绝不恢复更早的重建投影；仅在存在唯一活动重建时可用（**D672**、ADR 0344） |

## 4. 可见性与执行规则

- 五个 ID 构成完整的第一方 registry。移除的 ID 不会出现在命令面板结果中，
  也不再有渲染器 dispatch case；插件命令仍可独立发现。
- `New Task` 使用当前项目或临时分组。若该组最新会话为空则选中复用；否则
  在第一帧露出空首页并创建持久空会话。同一分组内该操作是幂等的。
- `Compact Conversation Context` 在当前会话空闲时可用；活动回合或检查点期间
  继续遵循既有的忙碌与压缩契约。
- `Rebuild Context from Transcript` 与压缩共享空闲路径，但在回合流式进行时不会被拒绝：
  请求被接受，并在下一个安全回合边界执行。它不发提供商请求、与 `/compact` 相互独立，
  并追加一个标记 `details.strategy = "task_flow"` 的检查点，带 `taskFlow` 投影计数与
  `task_flow_v1` 重放尾部。后续重建移动唯一活动重建线，绝不增加第二行（**D671**，
  由 **D672** 修订、ADR 0344）。
- `Undo Context Rebuild` 共享相同的空闲与流式边界。唯一活动重建存在时可用，重启后同样
  如此，并追加一个标记 `details.strategy = "context_restore"` 的检查点。一次撤销恢复
  最近一次实际压缩前缀及其后全部原始行（没有压缩时为完整原始转录），并清除活动重建，
  因此在新重建之前第二次撤销不可用。它绝不恢复更早的重建投影、不改写转录、不删除检查点
  历史（**D672**）。成功的实际压缩会清除该可用性；失败或取消的压缩保持其不变。
- `Switch to Agent` 使用与 Composer 主代理选择器相同的活动会话配置路径：立即把空闲
  会话的 `agentId` 重置为内置 `agent`，provider、模型与思考等级保持不变；没有活动
  会话时更新下一个会话的持久默认值 `defaultAgentId`，运行中的会话不会被修改。
- `SubmitPlan` 和 `SubmitGoal` 是模型工具，不是命令面板命令。没有 Chat 模式或
  request-changes 别名。
- 原有的应用、项目、设置、插件和日志操作（仍适用时）通过各自的专用界面提供，
  但不属于命令面板或输入框的内置命名空间。

## 5. 执行结果

命令返回：

```ts
type CommandExecutionResult =
  | { ok: true; navigation?: string; message?: string }
  | { ok: false; error: AppError }
```

## 6. 验收

1. 内置 registry 恰好包含五个唯一且带前缀的 ID。
2. 命令面板搜索可匹配每条命令的标题和关键词。
3. Switch-to-Agent 命令立即把空闲会话的 `agentId` 重置为内置 `agent`；不存在
   Plan/Goal 命令。
4. Compact 在空闲时可用，在活动回合/检查点期间返回 `AGENT_BUSY`。
5. 被移除的 ID 以及遗留的 `newChat`、`openProject`、`openSettings` dispatch 别名，
   不会出现在 registry 或渲染器 switch 中。
6. 重建在活动回合期间通过排队到下一个安全边界被接受，追加一个标记
   `details.strategy = "task_flow"` 且 `taskFlow` 计数与投影相符的检查点，通过压缩事件
   对报告，从不回退为摘要，并移动唯一重建线而不是堆叠行。
7. 撤销在活动回合期间通过排队到同一边界被接受，追加一个
   `details.strategy = "context_restore"` 的检查点，恢复最近一次实际压缩前缀及其后原始
   行（没有压缩时为完整转录），通过压缩事件对报告，清除活动重建，并在新重建之前保持
   第二次撤销不可用。

## 7. Composer 斜杠别名（D123、ADR 0024、ADR 0106）

内置命令通过短别名显示在输入框 `/` 菜单中。别名定义在同时提供命令面板搜索的
同一 registry（`electron/main/builtin-commands.ts`）中；执行复用渲染器 switch。

| 别名 | 命令面板 ID |
|---|---|
| `/new` | `builtin.session.new` |
| `/compact` | `builtin.agent.compact` |
| `/agent-mode` | `builtin.mode.agent` |
| `/rebuild` | `builtin.agent.rebuildContext` |
| `/undo-rebuild` | `builtin.agent.undoContextRebuild` |

用户模板和插件命令。选择别名会插入 `/alias `；单独发送 `/new`、`/compact`、
`/rebuild` 或 `/undo-rebuild` 时，会在本地执行，不会创建空提示。`/agent-mode` 支持
附带提示词：
`/agent-mode <prompt>` 会切换空闲会话（或下一个会话默认值），并通过正常提示路径发送
`<prompt>`。不带正文的模式别名仍然只执行本地切换。提示正文仍是可见的用户回合；
dispatch 失败不会清除输入框草稿。旧的内置别名不再解析，除非由其他命令来源提供，
否则会作为普通未知斜杠文本处理。

命令完成时，只清除提交时的草稿，且前提是该草稿此后没有被编辑。之后发生的任何编辑都必须保留，
即使文字或附件后来又恢复成与提交时完全相同的内容；用户在完成前切换会话也一样。未编辑的命令草稿
仍会在成功后清空；执行失败时保留草稿。

## 8. 输入框中的 Skill 项

当前激活的内置、插件和用户 Skill 也会显示在输入框的 `/` 菜单中。它们使用精确的
Skill ID 作为斜杠名称，显示 Skill 名称和描述，并单独归入 **技能** 分组，排在扩展
命令之后。该分组始终位于最后；Skill 命令使用 `skill:<id>` 前缀，发送时仍解析回原始
Skill ID。同名的未加前缀命令或模板继续保留原名称。

选择 Skill 会插入 `/skill:<skill-id> `。发送 `/skill:<skill-id>`（可附带提示正文）时，输入的命令
会以可见的消息芯片保留，同时要求模型先用经过校验的 ID 调用现有的 `Skill` 工具，再
回答请求。只有当前项目已激活的 Skill 会被列出或接受，因此项目范围和插件激活状态
仍会在发送时强制校验。如果 Skill 已不再激活，文本会按普通未知斜杠提示处理。

## 9. 顿号打开斜杠菜单（D405）

中文输入法会用顿号「、」（U+3001）代替 ASCII 的 `/`，否则用户必须在书写中途切换
输入法才能唤出菜单。当输入框为空时，第 1 个字符提交的「、」会在触发检测之前被改写
为 `/`，随后按上文相同的插入、过滤与发送行为打开普通斜杠菜单。

只有空草稿的第 1 个字符会被改写。出现在草稿其他位置的「、」属于普通标点，始终不会
被改动；该别名对 `@` 文件菜单没有影响。
