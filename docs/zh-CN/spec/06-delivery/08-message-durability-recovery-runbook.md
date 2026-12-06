# 消息持久性恢复运行手册

> **翻译说明：** 本页是与 [英文源规格](/spec/06-delivery/08-message-durability-recovery-runbook) 一一对应的机器辅助翻译。代码、协议字段和标识符保持原文；如翻译与英文源事实有歧义，以英文版本为准。

> 状态：**仅计划 —— 没有任何代码改动恢复、重放、清除或以其他方式触碰过任何数据。** 本仓库目前不提供重放或恢复命令；见第 6 节。

本运行手册针对旧构建遗留的配置：Host 拒绝的排队 transcript 追加，以及被隔离（“死信”）的追加。它不改变产品行为或持久化 schema。修复后代码的行为见 `docs/spec/03-runtime/04-data-storage.md` 中关于 outbox 持久性的段落（`## Active-turn steering transcript reservations`、“The outbox likewise keeps…”）以及 `docs/spec/03-runtime/02-agent-runtime.md`。

## 1. 修复后的构建本身已经做到的事

- Host 在 append、inflight、revision、replace 和 import 时接受运行时真实的带小数 `durationMs`（`f64`，有限且非负；旧的整数值仍然可以加载）。旧的 `i64` 类型会以 `INVALID_PARAMS` 拒绝小数，待处理行正是这样累积起来的。
- 正常启动后 `session-message-outbox.json` 会自动排空：队列按入队顺序排序，Host 可达后按顺序排空。
- 修复后的 Host 仍然拒绝的负载（`INVALID_PARAMS`）会在首次拒绝时被隔离，不再阻塞其他会话或行。
- `session-message-outbox.dead-letter.json` **永远不会被自动重放。** 没有任何重试、定时器、启动路径或关闭路径会重新入队死信。
- 达到 1024 条目上限时，新的追加会被拒绝并记录日志（`session persistence outbox is full`，含 key/session）；它不会被报告为已保存。死信保留最新的 256 个负载（最旧的先丢弃）。入队时被拒绝的 id 只记录在日志中，因此 **被拒绝消息的完整集合并未完整保留** —— 第 5 节的清点不能承诺完整性。

两个 Main 进程共享同一个数据目录存在最后写入者胜出的风险（outbox JSON 是整文件重写），但尚未确认发生过覆盖。把它当作前置条件（第 2 节），而不是已证实的丢失原因。

### 1a. 已经交错的历史记录不会被修复

旧构建可能在前一轮的排队行到达 host 之前就追加了新一轮的用户行，导致已完成的旧回复在物理位置上排在同一会话中用户的下一条消息之后。`03-runtime/04-data-storage.md`（`## 5. Write paths`）所述的准入栅栏可以阻止新的交错；它 **不能** 修复已经包含交错的配置。

栅栏会运行两次：一次是在 turn 行存在之前的预检，另一次是在直接追加用户行之前紧邻的准入检查，因此前一轮在提示处于启动/`beginTurn` 窗口期间结算的行，要么被写在用户行之前，要么拒绝该提示。它关闭了这种正常回复的竞态；它并不承诺对准入之后可能入队的每一个后台流都保持顺序。

因此，已存在的交错 turn 属于恢复场景，而不是显示缺陷：

- 绝不原地重排、重写或“排序”transcript 行或 `seq` 值，也绝不为匹配预期顺序而编辑 `pi.sqlite` —— transcript 文件是事实来源，索引是派生的，因此原地编辑会让两者失同步。渲染器保持它读取到的物理顺序。
- 仅在第 3 节的离线备份副本上诊断：识别较后 turn 的行（它们自己的 `createdAt`/消息 id）以及落在它们之后的较早 turn 的行。在做任何决定之前先统计这两类（第 4 节）。
- 任何修复都属于重放类操作，需要第 6 节的前置条件：经过验证的、读取备份的工具，有序计划，逐项的 host 结果，以及用户明确批准。工具没有产出该证据时，绝不把消息报告为已保存、已移动或已恢复。
- 如果修复无法在不臆造 id、重写负载或猜测 turn 归属的情况下规划出来，请停止（第 8 节）并保持原始数据不变。

## 2. 前置条件（全部必需，需用户协调）

1. 与用户协调，让所有写入者静默：停止 Desktop 应用以及任何指向同一数据目录的第二个 Main/host 进程、agent 运行时或脚本。不要按猜测的 PID 杀进程；先按命令行、数据目录（`~/.pi-desktop`、选定的 `data/` 目录或 `PI_DESKTOP_DATA_DIR`）及其子进程 `pi-desktop-host-core` 逐一识别。
2. 确认只剩下恰好一个配置 / 一个写入者，并且它已停止。
3. 与用户商定备份目的地：一个安全、经用户批准、位于仓库之外且位于会话临时目录之外的位置。

## 3. 任何检查或编辑之前的一致备份

作为一个一致集合备份 —— 单独的 SQLite 文件不是恢复单元：

```text
<profile>/pi.sqlite (+ -wal / -shm)
<profile>/sessions/<sessionId>.jsonl
<profile>/sessions/<sessionId>.revisions.jsonl
<profile>/sessions/<sessionId>.snapshots.jsonl
<profile>/sessions/<sessionId>.inflight.json
<profile>/session-message-outbox.json
<profile>/session-message-outbox.dead-letter.json
```

- 首选：在应用关闭时复制，并保留文件元数据。
- 存在读取者时的替代方案：通过 SQLite 在线备份 API（`.backup` / `VACUUM INTO`）以 **只读** 方式打开源数据库进行备份，这样 WAL checkpoint 不会撕裂副本。
- 在副本旁记录一份离线台账：每个文件的大小、SHA-256 以及行/消息计数。该台账是之后每次计数比较（第 8 节）的参照。
- 绝不把配置文件、transcript 或台账提交到仓库；绝不把 outbox/死信内容倾倒进共享日志（负载包含用户文本）。

## 4. 先使用修复后的写入者，再离线检查

1. 升级到包含 `f64` 吞吐量契约的构建，然后针对已确认的单一配置启动一次，让排队的待处理行排空。这是唯一写入配置的步骤，且它通过正常的 host 路径写入。
2. 离线针对 **备份副本** 检查，绝不针对在线配置：把每个未处理项分类为

   | Class | Evidence |
   | --- | --- |
   | 持久化（durable） | 消息 id 存在于 `sessions/<id>.jsonl` 中并在 `pi.sqlite` 中建立索引 |
   | 待处理（pending） | 仍只存在于 `session-message-outbox.json` |
   | 死信（dead letter） | 存在于 `session-message-outbox.dead-letter.json` |
   | 检查点（checkpoint） | 仅存在于 `<sessionId>.inflight.json` |
   | 未找到（not found） | 仅由日志或运行时状态声称存在 |

   在做任何决定之前，先按类别报告计数。
3. 通过修复后的 Host，针对备份的 **隔离副本**（第 7 节）验证候选负载，绝不针对在线配置。

## 5. 被拒绝的最新条目清点

被上限拒绝的 id 会出现在应用日志中；把它们与 `pi.sqlite`、JSONL transcript 和运行时检查点关联起来：

- 只使用精确键 —— `sessionId` + `messageId` —— 且绝不臆造或重写 id。
- host 把 `session.appendMessage` 视为按 id 键控的幂等更新；它不比较已存储的内容，因此同 id 但内容不同的行是一种静默冲突。对每个要重放的 id，在重放前比较内容。
- `usage` 条目不会脱离其台账被重放；从 host 记录中核实 turn/usage 的幂等性，而不是假设它。
- append 的幂等性不能修复以错误负载存在的消息：这类 id 需要用户明确决定，而不是强制覆盖。

## 6. 重放：允许什么，以及尚不存在什么

本仓库中不存在重放、恢复或压缩命令（`scripts/` 没有重放入口；`session-message-outbox.dead-letter.json` 除了 `session.delete` 之外没有其他消费者）。不要手工编辑 JSON 队列：这些文件是整文件重写，带有顺序、最新 256 条截断和去重规则，手工编辑会破坏它们。

因此，**本文档不授权生产环境重放**。它首先需要：读取备份、规划有序列表并报告逐项结果的经过验证的工具；然后把这些结果与持久化类别进行核对；最后是用户明确批准。重放必须保持：

- 入队顺序，父项先于子项（user → assistant → tool result → 后续 turn）；
- 该顺序内的每个会话顺序；
- 有效的 `sessionId`/`turnId`；缺失或跨会话的 turn 会被 host 省略，这会改变用户看到的内容，因此必须报告，而不能假设。

## 7. 试运行

把第 3 节的备份恢复到临时目录，仅针对该副本运行修复后的 Host，并生成带计数的计划。试运行必须让生产配置保持逐字节相同（通过第 3 节的台账验证）。试运行中的任何内容都不得被报告为已恢复的消息。

## 8. 停止条件

出现以下任一情况时停止并返回给用户：

- 备份台账计数与在线配置不一致，或备份之后某个文件哈希发生变化（写入者实际上并未静默）；
- 发现任何顺序违规或同 id 内容冲突；
- 旧的写入者或第二个 Main 进程再次出现在同一数据目录上；
- 修复后的 Host 拒绝了台账归类为可恢复的某类负载；
- 重放路径需要臆造 id，或需要丢弃吞吐量/usage 统计以强制接受。消息的统计被剥离时，绝不报告为已保存。

## 9. 不可变隔离与审计

死信文件和备份是不可变原件：只复制，绝不原地编辑或截断，也绝不在用户签字确认前删除。在原件旁保留哈希/计数台账、试运行计划和重放台账（重放了什么、host 结果、落在何处）。`session.delete` 也会删除该会话被隔离的追加，因此删除会话即丢弃其恢复来源。

## 10. 回滚

回滚会在所有写入者静默期间恢复第 3 节的一致集合。切勿只恢复 `pi.sqlite`：数据库在没有匹配的 transcript 和队列的情况下恢复，会用错误的来源重建索引。恢复后，核实每个会话的消息计数、一次 `session.get` 作用域读取、日志中没有新的拒绝，以及 UI 中没有暴露持久化错误。

## 11. 验证参考

本次恢复所依赖的契约可以在没有任何在线实例、provider 或网络的情况下复查 —— 仅使用临时数据目录：

```bash
PI_DESKTOP_HOST_BIN=target/debug/pi-desktop-host-core \
  node scripts/e2e-message-durability-contract.mjs
```

它证明真实的带小数 `durationMs` 能在 append 和 replace 之后留存，并且负数 / 小数计数 / 非数值的吞吐量负载会以 `INVALID_PARAMS` 被拒绝，而不是带着被剥离的统计被存储（`docs/spec/06-delivery/04-e2e-test-plan.md`）。
