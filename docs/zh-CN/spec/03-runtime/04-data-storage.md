# 04. 数据存储（架构 v23）

> **翻译说明：** 本页是与 [英文源规格](/spec/03-runtime/04-data-storage) 一一对应的机器辅助翻译。代码、协议字段和标识符保持原文；如翻译与英文源事实有歧义，以英文版本为准。


## 0. 所有权决定

**Rust host-core 独家拥有 SQLite (D002)，以及转录文件
与它一起存储（D119）。 Plan/Goal 工件和队列记录也是主机拥有的
（D189）； shell 默认值是主机设置 (D190)。**

- Node pi sidecar 不直接打开数据库或转录文件
- Electron main 不直接写入 DB 或转录文件
- 所有持久应用程序数据 - 会话、设置、提供程序、计划任务、
  工件、通知、审核 — 通过主机 RPC。 （v1 违规
  已修复：以前位于 Electron 拥有的计划任务
  `scheduled-tasks.json`.)

## 1. 目标

本地优先、重启后可恢复、敏感数据隔离 — 另外，对于
架构 v7、v8、v11 和 v14：

1. **无损转录** — 存储运行时消息形状（内容块），
   不是 UI 投影； UI 形状是在 RPC 边界处导出的。
2. **SQLite 是一个索引，而不是有效负载存储 (D119)** — 消息内容有效
   每个会话一个 JSONL 文件（codex/claude-code 样式）：人类可读，
   可 grepable、可复制，并且无论数据库大小如何，数据库都保持很小
   聊天。
3. **高性能** — O(1) 文件追加，覆盖每个热点的索引
   查询、整数倍、单写入器 WAL、热路径上没有 JSON 扫描。
4. **可扩展，无需迁移**，成本低廉（块词汇、JSONL 行
   类型、kv 命名空间、`config_json` 列），**带有迁移**，其中
结构（新实体），由 `PRAGMA user_version` 版本化。
5. **Plan/Goal 检查点是不可变的主机工件**，具有记录的路径，
   哈希值和大小；现有的批准行还带有执行字段。
   启动中断是进程纪元栅栏，并且不会重播任何工作。

## 2. 文件布局

正式打包版把上述目录树放在 `~/.pi-desktop`；开发构建放在 `~/.pi-desktop-dev`，
因为正式版与 `pnpm dev` 是两个需要同时运行的安装（D599、ADR 0094）。
`PI_DESKTOP_DATA_DIR` 会整体替换任一默认根目录，并在作为子进程环境变量传给
host-core 之前被解析为绝对路径。

```text
~/.pi-desktop/
 ├── pi.sqlite            # index database (WAL: + -wal/-shm) — host-core only
 ├── pi.sqlite.v6.bak     # archived pre-v7 database (D119 breaking reset)
 ├── pi.sqlite.v8.bak     # exact readable backup before v8→v15 destructive work
 ├── pi.sqlite.v9.bak     # exact readable backup before v9→v15 destructive work
 ├── pi.sqlite.v10.bak    # exact readable backup before v10→v15 destructive work
 ├── sessions/            # transcript file store (D119) — host-core only
 │    ├── <sessionId>.jsonl           # live transcript (header + messages)
 │    ├── <sessionId>.jsonl.layout    # 可丢弃的版本化字节偏移缓存
 │    ├── <sessionId>.revisions.jsonl # regenerate branches, append-only
 │    ├── <sessionId>.snapshots.jsonl # 仅追加的委派 Task 快照（ADR 0335，schema 1）
 │    └── <sessionId>.inflight.json   # streaming reply checkpoint (D299), transient
 ├── secrets/             # encrypted secret blobs + .machine-key (unchanged)
 ├── attachments/         # content-addressed blobs (sha256 name), refs from messages
 ├── plugins/             # code + data + registry.json (unchanged, spec 07-11)
 ├── logs/                # NDJSON app/<category>, host/<category>, agent/<category> logs
 ├── cache/               # disposable caches
 ├── crash-dumps/         # local Crashpad minidumps (never uploaded; D602)
 ├── crash-dumps.json     # last-reported dump mtime (best-effort marker)
 ├── review-changes/<sessionId>/<snapshotId>/
 │    ├── before          # bounded pre-tool bytes, when reversible
 │    └── meta.json       # path, hashes, diff state, and ownership
 └── scratch/<sessionId>/ # per-session agent temp files (D114), including
                          # composer pasted files under pasted/ — deleted
                          # with the session; startup sweep removes orphans

                          # with the session; startup sweep removes orphans
                          # and stale dirs
```

一个数据库文件保持跨实体写入事务性（例如会话+
一次提交中的转+工件）。数据库存储**没有大的有效负载**：消息
内容存在于 `sessions/` 中，附件和工具输出超出限制
[16-tool-result-limits](/zh-CN/spec/03-runtime/16-tool-result-limits) 存在于磁盘上，已引用
由 path/hash 提供。

### 2.0 消息拥有的评论快照 (ADR 0043)

成功的工作区 `PRAGMA user_version`/Plan/Goal 工具结果携带有界
[03-工具和权限](/zh-CN/spec/03-runtime/03-tools-and-permissions) 中描述的 `details.review` 记录。
转录本 JSONL 是可见卡片的持久索引；上一个
字节和哈希位于工作区之外
`review-changes/<sessionId>/<snapshotId>/`。主机删除会话的
带有 `session.delete` 的快照目录并扫描其会话的目录
启动时不再存在。快照永远不会从 Git 推断出来，所以稍后
commit 不会删除历史审查证据。

### 2.1 转录文件 (D119)

`sessions/<sessionId>.jsonl` — 第一行是会话标头，然后是一行
每条消息； `seq` 由行顺序隐含：

```jsonl
{"type":"session","schema":1,"sessionId":"0b0e…","createdAt":"2026-07-26T09:00:00.000Z"}
{"type":"message","id":"m1","role":"user","createdAt":"…","blocks":[{"type":"text","text":"…"}]}
{"type":"message","id":"m2","role":"tool","toolName":"Write","blocks":[{"type":"tool_call","callId":"c1","args":{},"result":{},"status":"success"}]}
{"type":"message","id":"m3","role":"assistant","createdAt":"…","blocks":[{"type":"thinking","text":"…"},{"type":"text","text":"…"}],"meta":{"usage":{},"modelId":"…"}}
{"type":"compaction","id":"cp1","summary":"…","firstKeptMessageId":"m2","throughMessageId":"m3","tokensBefore":917000,"retainedTail":[…],"providerId":"…","modelId":"…","createdAt":"…"}
```

`sessions/<sessionId>.inflight.json` — 会话中正在流式输出的助手回复，是一个
`{ schema, sessionId, turnId, savedAt, message }` 对象，host-core 在每次
`session.saveInflightMessage` 时原子替换（临时文件 + 重命名）（D299）。当
`message_update` 事件携带可见文本时，Electron 主进程至多每 1.5 秒发送一次检查点，
因此回复中途退出或崩溃最多丢失最后一个间隔的输出，而不是整条回复。该文件是临时的：
同一 id 的最终行的 `session.appendMessage` 会移除它；`completed`/`error` 的回合
结束仅在该 id 已索引时才移除它（D327）；启动扫描以及 sidecar 丢失时的回合结束
（`recoverInflight`）会把最终行从未落盘的残留检查点提升写入转录——回合已
`completed` 时为 `complete`，否则为该回合下的 `aborted` 助手消息。它从不追加、
从不被 sidecar 读取、也从不镜像进 SQLite；针对已被索引的 id 的迟到检查点会被丢弃。
子代理回复不做检查点。

`sessions/<sessionId>.revisions.jsonl` — 仅附加，每个存档一行
重新生成分支； *active* 标志仅存在于数据库索引中，因此切换
修订版永远不会重写此文件：

```jsonl
{"type":"revision","rootUserId":"u1","revisionIndex":1,"createdAt":"…","messages":[…message records…],"turns":{"<messageId>":"<turnId>"}}
```

规则：

- `blocks` 是规范的块词汇表 (§4.7) — 不是 UiMessage
  投影。 `meta` 是解析后的元数据对象（usage/modelId/
  提供商 ID / 状态 / 错误 / 修订字段）。
- 文件中的时间戳是 RFC3339 有线拼写（可读性）；数据库索引
  保持整数毫秒。
- 读者跳过未知的 `type` 行和撕裂的尾行：新的行类型
  不需要迁移，并且附加过程中的崩溃不会毒害文件。
- `compaction` 是模型上下文检查点，不是消息；它会以分隔行而不是聊天气泡
  呈现（D203）。读取时，每条消息都会原样返回，同时单独返回所有仍然有效的
  检查点，并按从旧到新的顺序排列。最新检查点是活动检查点，整条检查点链会
  参与转录本行的渲染，因此某个检查点的生命周期可以长于创建它的那次压缩。
  如果某条记录的 `throughMessageId` 锚点已不存在，则在读取和分叉时按记录丢弃。
  `throughMessageId` 是持久转录本边界；
  `firstKeptMessageId` 和 `retainedTail` 重现摘要+适用的
  重启后的上下文。活动回合的 `retainedTail` 最多保存最新的用户消息；
  已完成回合的检查点尾部为空。`details.retainedTailMode`（`active_turn` 或
  `completed_turn`）持久化该边界；没有该字段的旧记录归一化为最新的用户消息。
  当绑定模型需要 DeepSeek 风格推理回放时，`details.retainedReasoning` 可保存有界的
  先前思考回合（仅 text + thinking），以便压缩后的 Completions 请求能回传可用推理
  而不恢复 tool-call 对（ADR 0256 / #296）。
  活动消息超过保留限制时，将以标记、截断的形式存储；UI/diagnostics 的原始消息行
  保持完整和权威。
  自动压缩失败可能会存储 `details.fallback = "retained_tail"`
  以及简短的恢复摘要，而不是 LLM 生成的摘要；完整的
  转录本仍然具有权威性，后备尾部只是模型上下文
恢复视图。 `details` 还携带检查点生成和
  压缩族，两者对主机都是不透明的。
  每个检查点家族都可额外携带 `details.contextUsage`，一个可选的
  `{version: 1, beforeTokens, afterTokens, measurement: "estimate"}` 估算：它记录被替换的
  请求输入与安装后请求输入的大小。两个数值均来自运行时自身的上下文预算估算器，包含系统
  提示与工具定义；绝不是提供商计费用量、缓存总量或消息计数。旧记录没有该值，缺失或格式
  错误的值按缺失处理而不是零，宿主按不透明细节存储，不产生记录模式版本或迁移。
  任务流重建（**D671**、ADR 0344）追加一个同形状的检查点，其 `details` 携带
  `strategy: "task_flow"`、`retainedTailShape: "task_flow_v1"` 标记与重放该投影所需的
  `retainedTail`，以及 `taskFlow` 投影计数（`version: 1` 加纯数字，绝不携带对话文本；
  运行时 §5.1a）。该形状标记让恢复整段原样重放投影尾部，而不是把它收窄成近期的用户消息
  窗口；其中的回执计数只统计本投影自己生成的标签——原始用户与助手消息按原样存储、不被
  缩短。投影尾部以一条固定运行时边界通知收尾，它持久化在同一个 `retainedTail` 字段中并
  随之重放；不新增细节键，也不产生记录模式版本。重建从最近一次**实际压缩**检查点（
  `summary`、`fresh_window` 或保留尾部回退）作为摘要/窗口携带，加上该边界之后的原始转录行；
  没有实际压缩时读取完整原始转录。更早的
  摘要仍然保存且可读，但不会再喂给之后的重建；更早的 `task_flow` / `context_restore`
  记录也绝不是来源，因此压缩后的重建不能复活该边界之前的原始行。
  `context_restore` 检查点（**D672**、ADR 0344）是唯一活动任务流重建的反向操作：其
  `details` 携带 `strategy: "context_restore"`、它所反向的那一次重建的身份元数据，以及
  恢复最近一次实际压缩前缀及其后全部原始行（没有实际压缩时为完整原始转录）的可重放尾部。
  它不把任何更早的任务流检查点指为恢复目标。该记录像其他检查点一样追加；不删除或改写任何
  转录行、检查点或更早的压缩。读取方仍按最旧到最新返回每个持久检查点，因此全部追加记录都
  留在链历史中，但渲染器把该历史当作存储而不是用户可见的撤销栈：它最多选择唯一活动重建，
  不为反向检查点绘制重建行，并把 `context_restore` 排除在普通压缩次数之外。所有细节对宿主
  不透明，因此不随之产生记录模式版本或迁移。
- 写入者使用flush + fsync追加（消息持久性≈WAL
  `synchronous=NORMAL`);完整的转录本重写（regenerate/edit，修订
  切换、导入）执行同级临时文件 + 原子重命名。一个正常的
  上下文检查点是一个附加行，并且永远不会重写可见消息。
  重写会延续每个仍然有效的检查点
  重写的消息，而不仅仅是最新的消息。
- 排序：文件在数据库索引事务**之前**写入。两者之间发生崩溃时，最多只会丢失
  一个派生索引行，不会丢失内容；下一次完整重写会自行修复。读取转录本时，
  对重复的消息 ID 去重并保留最后一条。
- 转录本文件是用户数据：仅在删除其会话时删除，
  绝不会被年龄或孤儿横扫（与 `scratch/` 不同）。
```jsonl
{"type":"child_ref","v":1,"gen":<u64>,"pay":"<sha256hex>","off":<u64>,"len":<u64>,"id":"<msg id>","role":"tool","toolName":"Read","isError":false,"parentToolCallId":"<call id>","delegationId":"<opt>","resume":"<opt>","toolArgs":<read tools only>,"hasContent":true,"hasThinking":false,"readResultLineCount":<read tools only>,"announceOrder":<opt>,"contextAnchor":<opt>,"createdAt":"…","meta":{…}}
```

**有界最新 `main` 事实读取的 pack 预规划。** 英文版 §2.1「Delegated histories: compact references and the owner payload pack」规定：子行以 `child_ref` 引用代替内联行，完整行体存放在 owner-scoped 的 append-only pack 代中，引用以 `(gen, off, len, pay)` 定位帧，保留行读取时逐帧校验 SHA-256 与 id 并失败关闭。`projectChildFacts` 显示投影只在合格路径上（字面 `true`、`historyScope` 为 `{kind:"main"}`、`messageLimit` 为正、无 `messageBefore`/`messageAround`/`announceOrder`、非 canonical）在 pack 反序列化之前规划省略：同一份 `child_facts` 策略同时处理物化行（旧路径）与被省略的 pack 行，按页内顺序折叠，`childRunFacts` 形状与胜出者选择一致。新的 `child_ref` 行携带紧凑的可选事实提示（`childFactsHint`，同一引用版本 1 的增量字段，旧读取方忽略它、无此字段的旧记录照常解出为无提示并完整物化），由 `build_ref` 在打包时从完整记录经同一 `record_to_ui` 转换派生一次，且只对可精确证明的单块类别形状盖戳：普通可省略子形状（assistant 文本/thinking、普通命名 `tool`、`user` steering）、至多一块 thinking、内容定义块之前至多一块 text、非 `tool` 行不得携带 `tool_call` 块，排除委派起始/结构化委派行及超大保留值（agent 名 >128 字符，或 usage accounting >16 键、键 >64 字符、序列化值 >256 字节）。提示只携带事实规则的纯函数原语（role、首个 agent 名、未裁剪的 has-content/has-thinking 结论、未裁剪的内容/thinking 字符长度、error 是否存在、有效子 assistant 时的 valid usage）以及引用自身的身份字段（id、父调用、嵌套父级 lineage）。不存在进程全局或持久化缓存：提示是引用行上的持久证据，重启后仍在，提示出现前的行只是没有提示。盖戳提示的帧本身在正文之前携带额外顶层字段 `childFactsHintBind`：用既有 SHA-256 工具（无新密码学）对帧 id、引用父调用、嵌套父级的存在与取值（缺失与空字符串不同）及规范提示做域分隔、长度前缀编码。bind 在帧字节内，故既有 `pay` 覆盖它；把提示复制到旧的无戳帧上无 bind 可匹配。从未命名该字段的旧读取方在反序列化时忽略它，新写帧对旧读取方照常可读；该字段永不出现在已服务的消息中，也不进入以记录值（非帧字节）计算的前缀摘要投影。无提示的帧保持无戳。规划器只从 layout 读取这些字段（layout 在扫描时索引每条引用的帧定位、id、父级、嵌套标志与提示；磁盘 layout 缓存格式 7 携带同一批字段，旧缓存自动失效）。pack 候选行只有在 layout 证明页内父级为页内唯一、非嵌套的精确 `Task` 调用（`functions.Task`/`subagent` 等别名在 layout 中不可见，其 pack 子行永不规划，走旧折叠）、该行无嵌套父级 lineage、携带提示、且其 id 在页内 pack 行中只出现一次（重复 id 保持 keep-last 去重语义，任何副本都不省略）时才被规划；随后按读取的 `contentLimit` 由存储长度重新裁剪结论，与物化路径一致。**完整性按每次读取校验——没有 prime、没有缓存信任。** 规划本身不做 pack IO；校验确实读取每一个被省略的帧，但对合格行反序列化零条 pack 记录。投影读取在折叠前用该行自己的引用逐帧校验每一个被省略的帧——pack 存在且非 symlink、帧 SHA-256 等于 `pay`、帧顶层 id 等于引用 id、且引用带提示时帧的 `childFactsHintBind` 等于由该引用 id、父级、嵌套 lineage 与提示重算的 bind（有界深度一探测，不反序列化行体）——任一失败都像已解析行的损坏帧一样失败关闭：此前成功读取之后的帧体篡改、被改动的 `pay`/`off`/`len`、外国帧或 owner id 不符、仅改提示的篡改（usage、首个 agent 名或内容/thinking/error 结论）、父级篡改、或把提示移植到无戳帧都报错，永不折叠外来事实，也没有重新物化该省略行的第二通道回退。规划未省略的行（无提示的旧引用、不合格/不支持形状、多块行、嵌套行、别名/重复父级、重复 id）与从前一样完整解析反序列化。唯一修复情形是同一 id 跨被省略 pack 行与已服务内联行重复：该行单独由定向读取物化并撤销其省略，以保持 keep-last 去重。`runtimeProjection` 冷运行时读取不走此路径，保持不变，仍解析它保留的每一帧。

**可选委派运行记录（ADR 0362）。** 对 06-host-rpc-protocol §4 `session.get` 的两种 `delegationRuns: true` 读取形状（最新有界 `main` 显示读取，须经渲染器空闲门；以及普通无界 `runtimeProjection` 冷启动读取），受支持的历史可由新增、持久、自校验的每 `Task` 调用执行记录服务：记录关联既有 `callId`/`delegationId`/resume/嵌套身份，不新建会话或实体 id，不重写既有转录、`child_ref` 行或 pack（它们仍是规范物理正文权威）。这是对上文「不引入第二持久索引」与 ADR 0359 §7 推迟持久摘要的唯一狭窄取代，仅限该可选 opt-in。受支持历史的运行记录读取不做 pack IO、不做逐子行规划；缺失或不支持的旧数据走精确旧路径（是否真正由运行记录服务以响应回显 `delegationRuns: true` 为准，06 §4）；记录存在但无效则失败关闭，绝不空回退。该读取不打开子行正文，故仅正文的 pack 损坏推迟到真正访问正文的规范/详情/子行读取时检出；完整、详情与 resume 读取保持完整校验。记录重启后追加安全：重启后的真实追加——包括同 id `Task` 结算快照刷新与迟到的子行追加——必须安全更新或失效受影响记录，绝不服务已被取代的事实或最终行。落盘格式细节见下段（schema 2，已实现；验收与实测成本另行进行，不主张基准结果）。本节不新增数据库迁移，schema v28 门保持不变。

**保留帧聚合证明（retained proof，仅限普通显式 scoped `turn`/`after` 拼接）。** 证明可由发布转录的 rewrite funnel 建立（写发布时由记录序列化成帧并从同一记录派生索引列），也可由严格显式 scoped `turn`/`after` 准备建立，普通读取路径不播种证明；无证明命中时严格准备在验证前捕获精确来源键（owner 身份/长度/mtime + 每代 pack 戳）并逐帧校验保留帧，末端来源戳复验通过后仅在内存中于原键下建立证明（`store_digest_with_captured_key` 非发布；离锁准备永不持久发布，未落地的 commit 不留下 sidecar）；仅锁定拼接 commit 重命名成功后才把相同摘要按重命名后来源键持久重新登记，rewrite funnel 同理。各登记均须重捕仍等于验证前捕获的键。命中者可登记为有界聚合证明：仅存摘要（登记围栏仍为验证前捕获的精确来源键：owner 身份/长度/mtime + 每代 pack 戳，须重捕相等才登记；可复用证据只含每代 pack 戳、有序 packed ref 摘要 `(id, gen, off, len, pay)` 及 call/tool/lineage/hint 元数据、派生索引列摘要），不留帧正文、不复制子历史。已登记证明同时以版本化、自校验的 schema 2 sidecar 持久化（`<session_id>.retained-proof.json`，原子替换，仅含 session id、每代 pack 戳、两份摘要及其无密钥校验和，不含 owner 戳与路径）：它是可丢弃的派生状态、永不作为消息事实、随会话删除（sidecar 及发布临时文件一并清除）；重启后的持久命中须通过与内存命中相同的 pack 戳 + packed 摘要围栏（自校验有效、存入 pack 与当前 pack 全等、当前有序引用哈希与存入摘要全等），且提交前仍以存储索引列复核（内联幸存行同遍逐行比较），sidecar 缺失、损坏、自校验失败、版本不符（含 schema 1）或与当前 pack 戳/摘要不符均为普通失配。schema 1 sidecar 永不迁移或播种为 schema 2（加载、启动与普通读取均不转换），严格路径运行至下一次持久发布（锁定拼接 commit 重命名成功后，或锁定 rewrite funnel）才把 sidecar 改写为 schema 2；离锁准备仅在内存登记、永不持久发布，未落地的 commit 不留下 sidecar；重复发布相同 schema 2 证据不重写 sidecar。sidecar 只以有界普通文件读取（symlink 末组件、非普通文件、超界、非 UTF-8 及读取中增长均普通失配，来源戳同样要求普通文件），证明键以 PathBuf 携带数据目录、从不做有损字符串转换。自校验只是无密钥校验和而非 MAC/签名：能重算它的本地写入者与转录文件处于同一受信本地边界，自校验有效的 sidecar 也不授予围栏以外的任何东西，保留帧正文只在登记时、严格回退时与真正读取时校验哈希/形状。owner 戳刻意不属于可复用证据：仅追加 owner 的写入（内联行、检查点，如反复 `appendCompaction`）跨重启携带证明而不使其失配，而拼接操作本身仍由完整的 owner+packs+snapshot 操作戳围栏；缺证、过期、超界或任一不符都走原严格逐帧校验（哈希+严格形状/列解码）不变。已接受的可见性边界：无关保留帧仅正文同长度损坏且引用与文件戳不变时，证明命中拼接不检出（不服务也不改动该正文），该行在下一次真正读取/resume/物化时失败关闭——即该无关子历史的损坏检出由拼接时延至真正访问时；这不是篡改防护，引用篡改（身份或 call/tool/lineage/hint 元数据）、pack 戳移动与重打包都会使 pack 戳或摘要失配而走严格路径，仅追加 owner 不使可复用证明失配（在途拼接仍由操作戳围栏）。tail 拼接、legacy ids-only 删除与 `revision` 删除不因此放宽（幸存为空的 revision 拼接保留其侧车排除，且无侧车时仍逐帧严格校验、无证明命中）。删除选项菜单的光投影只对所有来源一致证明为非 `Task` 的 pack 行预筛跳帧，packed `Task` 行永不预筛，身份缺失或不一致一律读帧并由既有覆盖校验决定，可观察菜单答案不变。

**格式具体化（schema 4，域 `pi-desktop.delegation-runs.v4`，已实现；schema 3 与更早均为 Stale）。** 每会话两文件（symlink 全路径围栏）：`<id>.delegation-runs.head`（一行 JSON、自付、含 `sessionId` 与代号、最后原子发布）指向 session+gen 作用域的 `.gen<N>.snap`（头行+每运行一行，整文件由 head 快照 hash/len 绑定）。没有 tail/日志：子行追加与 Task 快照结算不向运行文件写入任何内容。快照仅在需要它的 opted-in 读取时构建一次（缺失、栅栏过期、或本次读取需要的调用未终局时）：于 session write lock、snapshot write guard 与 per-session build lock 下，对本次需要的已结算调用以有界批次从 canonical layout + pack + snapshot overlay 折叠（`ensure_runs`），重查 live owner stamp、pack 代与 layout 范围后整快照作为一代发布（快照 temp+同步+重命名、目录同步、head temp+同步+重命名、目录同步、删上一代）；head 重命名前崩溃则旧 head+代保持权威，未被引用的新快照留待下次构建覆盖。每记录另有 `taskBind` 绑定 Task 行三元身份；head 绑定覆盖消息数、pack 代与 owner 栅栏 `ownerStamp=identity|len|mtime_ns|ctime_ns`（等长须精确匹配，否则 Stale）。保留最终 assistant 行上限 256KiB，超限该运行不合格走旧路径（不截断入记录）；快照序列化由写入方界定于 64MiB 加载上限内（超预算运行降级为 slim 终局不合格记录或省略，永不发布不可读状态，头行本身超限则不发布、先前快照保持权威）；`readFiles` 按 distinct 目标总字节界定（64MiB 全局上限、保序去重、哈希集查找，无文件数量上限，如 276 条短路径仍合格，超字节界则不合格走旧路径、绝不截断列表）；既有调用记为不合格（PREEXISTING）。栅栏过期重建时，仅当 stamp/pack 代门通过且运行的一份有序 `coveredDigest` 与从 fresh layout 一趟重算的摘要仍精确一致（每条已覆盖条目哈希 index/id/gen/off/len/pay/nested/kind/hint，域分离且长度定界；Task 行在覆盖数内、该调用无新增子行）才复用既有运行而不读 pack——无关追加（如新 Task B）不丢弃可证稳定的 Task A，重复打开 A 不重读 pack；引用有变、内联子行或旧 schema 一律重折叠/旧路径回退，绝不信任已变更引用。每记录恰携一份紧凑 `coveredDigest`（64 位十六进制）而非每子行一份已存引用，故快照占用按调用固定、不随已覆盖子行数增长（23,406 条合成夹具原先有 22,068 条冗余覆盖条目占 7.535 MB 快照的 95.6%）。摘要于折叠时由已验记录构建，仅在对 append 后缀复验先前子集时从 fresh layout 重算；无关追加不读 pack。携带旧逐子行 `coveredChildren` 列表的更早未发布 sidecar 仍可读：加载时在内存中由其条目重建等价摘要（内联列表重建为无摘要并重折叠），列表不再写入。不升 schema：owner/DB schema 与 v28 门不变。发布前按折叠走查前捕获的 stamp/pack 代复验，不采纳并发突变。build/delete/invalidate 共用按键哈希的固定条纹锁（同 key 必同条纹、恒定加锁，含 delete；每操作仅取一条条纹且在 session write lock 与 snapshot guard 之后，无锁序反转）。记录另携缩短后回显 `delegationRunHistory` 所需每调用元数据（06 §4）：含保留最终行的直接子行 distinct `childCount`、按运行时 `extractReadFiles` 规则的 `readFiles`/`readLineCount`（仅读工具、保序去重、`details.agent` 权威）、`lastRowAt` 为全部子行 epoch-ms `createdAt` 最大值（非最后追加行）。栅栏过期与无效分治：栅栏不符绝不服务陈旧快照，opted-in 读取于锁下从 live 源重建一次并服务新视图（走查期间源移动则放弃发布、该次走旧路径）；present v4 head 下校验和/bind/覆盖/symlink 任一失败失败关闭（先验校验和后查栅栏）。schema 2 中间日志格式、schema 3 与 schema 1 均为 Stale（永不服务，下次构建整代替换），>4 硬错误。Canonical 子行 frame 在折叠时校验（frame id 对 ref、记录 parent 对调用、无 nested/structural 误归属、已 stamps 的 hint 须与派生 hint 一致，无 hint 的 v2 ref 由派生 hint 折叠）；结算可经 snapshot sidecar overlay 到达。已结算调用变为 eligible 或终局不合格（只记一次，重访零 pack IO）；仍活跃、重复、分发被拒（无 delegation id）或含糊的调用保持旧路径。不修改 owner/pack/snapshots。会话删除/owner 重写迁移/fork 替换随 owner 删除全部运行文件（head 优先、于 per-session build lock 下，构建中任务不能复活已删文件），`ownerStamp` 为第二道防线。写入成本：每子行追加零额外 sync；每次 opted-in 构建一次快照发布。兼容性：新增同级文件不改变 schema 门；含运行文件的配置档在旧构建/降级下的行为不主张，备份/复制/迁移路径须随 owner 文件携带或删除运行文件。本节不新增迁移，v28 门不变。

## 3. 连接引导

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;      -- durable enough under WAL; app-crash safe
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA temp_store = MEMORY;
PRAGMA cache_size = -16000;       -- 16 MB page cache
PRAGMA trusted_schema = ON;       -- required by the FTS triggers (§4.8); the DB
                                  -- is app-owned at a fixed path, never an
                                  -- untrusted input, so schema trust is safe
PRAGMA auto_vacuum = INCREMENTAL; -- set at creation, before any table
```

- 架构版本位于 `PRAGMA user_version` (v15 = `15`) 中。 v1 `meta`
  桌子不见了。
- host-core 是**单一作者**；语句使用 `prepare_cached`；每个
  多行写入在一个事务中运行。
- 启动维护在 RPC 服务之前运行：一个事务标记每个
  `plan_approvals` 行，其中 `status='pending'` 为 `interrupted` 以及每一行
  将 `execution_state IN ('queued', 'running')` 设为 `interrupted`；它也
  中止正在运行的轮次并附加恢复审核记录。无进程纪元
已连载。已批准的 queued/running Plan/Goal 中断离开
`sessions.mode = 'agent'`。然后交易就进入正常状态
  `PRAGMA incremental_vacuum` 和审计保留修剪 (§9)。

## 4. 架构

### 4.1 kv — 命名空间配置

替换 v1 `settings` + `meta`，并托管插件设置（规范 07-11 §5）。

```sql
CREATE TABLE kv (
  ns         TEXT NOT NULL,
  key        TEXT NOT NULL,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (ns, key)
) WITHOUT ROWID;
```

| 纳秒 | 内容 |
|---|---|
| `app` | 设置 blob (`settings.get/set`)、`currentProjectId` |
| `ui` | 渲染器要求主机保留的非关键 UI 状态 |
| `cache` | 模型刷新标记，最近的模型参考（规范 13 §3） |
| `plugin:<id>` | 每个插件的设置；卸载=`DELETE WHERE ns = ?` |
| `projectMemory` | 按规范项目路径键控的持久用户创作上下文；结构化值包含 `format: "entries-v1"`、视觉 `entries`、派生 `content` 与 `updatedAt` |

新的配置域（例如 MCP 服务器）作为命名空间启动；他们毕业到
仅当表需要关系或索引时才使用它们。

#### Renderer 侧边栏首选项 (D093)

侧边栏组织是非权威的呈现状态存储
渲染器 localStorage 键下的尽力而为
`pi.desktop.sidebarPreferences`：

```ts
type SidebarPreferences = {
  sessionMeta: Record<string, {
    pinned?: boolean;
    archived?: boolean;
    order?: number; // renderer-local manual order
  }>;
  projectMeta: Record<string, {
    pinned?: boolean;
    archived?: boolean;
    collapsed?: boolean;
    order?: number; // renderer-local manual order
  }>;
  projectSort: "recent" | "created" | "oldest" | "name" | "manual";
  sessionView: {
    sort: "recent" | "created" | "oldest" | "name" | "manual";
    archived: boolean;
  };
  openProjectPaths: string[];
};
```

- 项目密钥和保留路径使用规范化的完整路径；会话密钥使用
  持久会话 ID。 Duplicate/slash-variant 路径在加载时被丢弃。
- `projectSort: "manual"` 和 `projectMeta[*].order` 保存渲染器本地的项目显示顺序。
  拖动项目标题或在该标题上使用键盘箭头会为可见的规范化路径写入连续顺序值。
  缺失或无效值回落到稳定路径顺序；置顶和归档优先级仍在手动顺序之前应用。
  会话 `manual`/`order` 仍是兼容性字段，侧边栏不会公开会话手动重排。
- 缺失、格式错误或不可写的首选项回退到空元数据，
  `recent`，存档隐藏，以及主机选择的项目。偏好失败
  永远不会阻止主机操作。
- 记录从不包含转录内容、工具参数、提供商
  配置或秘密。清除它仅更改显示。
- `openProjectPaths` 保留侧边栏选项卡。选定的工作空间仍然存在
  主机拥有的 `kv(app, currentProjectId)` 并通过以下方式恢复
  `workspace.get`；渲染器不会保留竞争的活动路径。

### 4.2 projects — 工作发生的地方

替换 v1 `workspace` 单例。提供设置项目存档索引
(D066/D133)、侧边栏按项目分组（基准§3.8）以及未来的每个项目
默认值。

```sql
CREATE TABLE projects (
  id             INTEGER PRIMARY KEY,
  path           TEXT NOT NULL UNIQUE,
  name           TEXT NOT NULL,
  pinned         INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL,
  last_opened_at INTEGER NOT NULL
);
```

- 每当打开工作区、会话时，行都会按路径自动插入
  使用项目路径或导入引用创建。
- 项目路径被修剪，分隔符标准化为 `/`，并且尾随
  在唯一路径更新插入之前删除分隔符。因此进口
  为每个不同的路径实现一个持久的逻辑项目目录。
- `projects.list` 是项目存档索引的真实来源。 Renderer
  首选项可能会从默认侧边栏隐藏已存档的项目，但不能
  删除或隐藏其持久的项目索引行。
- 项目行是逻辑索引条目。导入永远不会创建操作
  系统目录：历史路径可能丢失、远程或只读。
- *当前*可见工作空间是 `kv(app, currentProjectId)` — 无单例
  表，没有部分唯一标志。保留的选项卡不会添加更多当前项目
  字段。

### 4.3 providers

与v1作用相同； `headers_json` + `compatibility_json` 合二为一
可扩展的 `config_json`（形状符合 [12-provider-config-schema](/zh-CN/spec/03-runtime/12-provider-config-schema)）。

```sql
CREATE TABLE providers (
  id               TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  vendor_key       TEXT NOT NULL DEFAULT 'custom',
  type             TEXT NOT NULL DEFAULT 'openai_compatible',
  protocol         TEXT NOT NULL DEFAULT 'openai_compatible',
  api_style        TEXT,
  auth_kind        TEXT NOT NULL DEFAULT 'api_key_and_base_url',
  base_url         TEXT,
  enabled          INTEGER NOT NULL DEFAULT 1,
  secret_ref       TEXT,
  default_model_id TEXT,
  config_json      TEXT NOT NULL DEFAULT '{}',
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  -- 插件在 `contributes.providers` 中声明该行时的所属插件 id
  --（架构 v17，ADR 0259）。NULL 表示用户自有的行：插件每次加载都会刷新
  -- 自己的字段，而用户路径只能编辑或删除自己拥有的行。
  owner_plugin_id  TEXT
);
CREATE INDEX idx_providers_owner ON providers(owner_plugin_id)
  WHERE owner_plugin_id IS NOT NULL;
```

### 4.4 models — 目录缓存

实现 [13 模型目录和选择](/zh-CN/spec/03-runtime/13-model-catalog-and-selection)
（v1 已死，`provider_models` 从未死过）。

```sql
CREATE TABLE models (
  provider_id       TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  model_id          TEXT NOT NULL,
  display_name      TEXT NOT NULL,
  source            TEXT NOT NULL DEFAULT 'user',  -- bundled | discovered | user
  capabilities_json TEXT NOT NULL DEFAULT '[]',
  context_window    INTEGER,
  max_output_tokens INTEGER,
  deprecated        INTEGER NOT NULL DEFAULT 0,
  updated_at        INTEGER NOT NULL,
  PRIMARY KEY (provider_id, model_id)
) WITHOUT ROWID;
```

刷新（规范 13 §6/§9）更新插入 `discovered` 行并且**从不覆盖
`source='user'`** 行。最新模型的 MRU 保留在 `kv(cache)` — 这是一个
有界显示列表，而不是关系数据。

### 4.5 sessions

```sql
CREATE TABLE sessions (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL DEFAULT '',
  project_id  INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  provider_id TEXT,                            -- loose ref, see below
  model_id    TEXT,
  mode        TEXT NOT NULL DEFAULT 'agent',   -- plan | agent
  title_source TEXT NOT NULL DEFAULT 'legacy'  -- legacy | default | manual | generated
               CHECK (title_source IN ('legacy', 'default', 'manual', 'generated')),
  thinking_level TEXT NOT NULL DEFAULT 'off'
                CHECK (thinking_level IN ('off', 'minimal', 'low', 'medium',
                                          'high', 'xhigh', 'max', 'omit')),
  permission_mode TEXT NOT NULL DEFAULT 'inherit' -- D115: inherit follows settings
                CHECK (permission_mode IN ('inherit', 'ask', 'accept-edits', 'auto')),
  source      TEXT,                            -- import origin: claude-code | codex | opencode | pi
  deleted_at  INTEGER,                         -- plugin trash marker; null means active
  pinned      INTEGER NOT NULL DEFAULT 0,
  last_seq    INTEGER NOT NULL DEFAULT 0,      -- message ordinal allocator
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX idx_sessions_updated_id ON sessions(updated_at DESC, id DESC);
CREATE INDEX idx_sessions_project ON sessions(project_id) WHERE project_id IS NOT NULL;
CREATE INDEX idx_sessions_deleted ON sessions(deleted_at) WHERE deleted_at IS NOT NULL;
```

`title_source` 记录 `legacy`、`default`、`manual` 或 `generated`。架构 v23 会将已有的
已知占位标题归类为 `default`，其余标题归类为 `manual`，不改写标题。新建会话和手动重命名
会写入相应来源。`default` 表示“非用户选择、仍可替换”：它既覆盖新会话的占位标题，也覆盖
确定性的首条提示兜底标题（host-core 只在存储标题仍是可识别占位标题时才写入）。占位标题在
所有已发布的语言下都会被识别，因为渲染器创建会话时会写入本地化的 `chat.untitledTask` 文案。
独立标题插件只能读取 `default` 会话的首轮文本，并且只能用精确标题比较并设置，因此并发手动
重命名会胜出。
会胜出。

插件导入增加一个由主机拥有的来源 sidecar。它与核心会话身份分离，
每次插件读写都必须匹配创建该行的 `plugin_id`：

```sql
CREATE TABLE session_import_origins (
  plugin_id    TEXT NOT NULL,
  source_id    TEXT NOT NULL,
  external_id  TEXT NOT NULL,
  session_id   TEXT NOT NULL UNIQUE REFERENCES sessions(id) ON DELETE CASCADE,
  source_label TEXT,
  origin_json  TEXT,
  created_at   INTEGER NOT NULL,
  UNIQUE(plugin_id, source_id, external_id)
);
CREATE INDEX idx_session_import_origins_plugin
  ON session_import_origins(plugin_id, source_id, created_at DESC);
```

- `source='user'`/`kv(cache)` 是**松散引用**（无 FK），就像 `turns` 一样：
  根据规范 13 选择 `(providerId, modelId)`，始终带有自定义 ID
  允许，并且内置运行时（例如 `pi`）永远不会存在于 `providers` 中。
- `thinking_level` 是持久会话选择器。新的和 v2 迁移的
  会话默认为 `off`；能力分辨率可能会限制有效
  请求而不重写存储的首选项。

- `project_id` 规范化 v1 的自由文本 `project_path`（分组、徽章、
  将hover-`+` new-session-in-project全部变为索引查找）。
- 导入将每个非空标准化 `projectPath` 绑定到 `project_id`；
  无路径导入仍为 `NULL`。重新导入确定性会话 ID
  既不创建另一个会话，也不创建另一个项目行。
- 保留模式 `pinned` 列用于项目索引排序和
  迁移兼容性。 D093 侧边栏 pin/archive/collapse 状态为
  渲染器首选项覆盖，不需要架构迁移。否
  `status` 列：实时 running/waiting 状态是运行时真相，不持久
  真相；徽章数据来自最新的 `turns` 行 (§4.6) 以及内存中
  状态。
- `source` + 确定性导入 id 保持重新导入幂等性并让
  UI 徽章导入会话。
- `deleted_at` 是插件 `trash` 操作使用的主机时间戳。软删除的插件会话
  从普通列表和插件读取中隐藏，但其转录本和来源会一直保留到归属插件
  执行 purge。核心会话删除会级联清理 sidecar；purge 也会移除转录文件。
- `session_import_origins` 保存插件/来源/外部 id 幂等键，以及原始
  `projectPath`、`modelId`、`providerId` 历史 JSON；这些值不会成为插件
  导入会话的活动绑定。插件可以显式提供宿主创建的 `projectId`；只有该 id
  会成为活动 `project_id`，历史字段保持不变。
- `project_id` 也是该会话的工具根权限。切换
  可见工作区无法重定向正在进行或稍后的工具调用
到另一个会话。
- 分叉会话将其当前活动记录复制到新会话中
  行，同时保留精确的 `project_id`、provider/model、模式、思维、
  和权限配置。未存储 parent/child 列：结果
  是一个独立的会话，不是持久的导航树。
- `mode` 是权威的操作模式。 `plan` 和 `goal` 表示相同的 pi
  Agent 正在谈判此类合同；双方都没有选择另一个
  运行时。实时 `pending` 行
  在 `plan_approvals` 项目 `awaiting_approval` 中； `execution_state` 值
  `project_id`/provider/model 项目审批后执行。否则为 Plan 或 Goal
  会话为 `planning` 时
  Agent 处于活动状态或准备就绪。该行的 `kind` 可以区分两者，因为
  预测状态是共享的。终端审批行已成为历史
  持久记录，而不是渲染器门；拒绝、过期或待中断
  将实时计划返回到可编辑状态。渲染器可能会保留最新的
  proposal/execution 每个会话的快照仅适用于其当前生命周期
  现场主持活动； `plans.pending` 仅重新水化挂起的行。
- 新会话默认为 `agent`。导入的旧 `chat` 值已标准化
  至 `plan`；分叉会话复制持久模式，但从不复制挂起模式，
  已排队或正在运行批准行。
- 消息范围的分叉仅复制所选内容的规范前缀
  消息。 Assistant Edit 使用该子项并记录 original/edited
  子级现有 `message_revisions` 存储中的响应尾部；来源
  抄本和源版本的修订永远不会被重写。
- 分支将已有且被引用的 `scratch/<sourceId>/pasted/` 文件复制到
  `scratch/<childId>/pasted/`，在建立索引前更新消息和检查点中的路径。
  删除原任务不会删除子任务的副本。未引用文件、截断点之后独有的输入和其他
  scratch 输出不复制；已过期的文件仍不可用，不新增跨任务读取授权。
  分支失败时清理已复制的输入及子任务转录本。

### 4.6 turns — 每次 agent 运行一行

[10-session-state-machine](/zh-CN/spec/03-runtime/10-session-state-machine) 的持久性一半
（旧逻辑模型中的 `turn_runs`）以及 usage/cost 的汇总点。

```sql
CREATE TABLE turns (
  id            TEXT PRIMARY KEY,
  session_id    TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  status        TEXT NOT NULL DEFAULT 'running', -- running | completed | aborted | error
  provider_id   TEXT,                            -- snapshot at run time, no FK
  model_id      TEXT,                            -- snapshot at run time
  error_code    TEXT,
  input_tokens  INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  usage_json    TEXT,                            -- full provider usage (cached breakdown, …)
  started_at    INTEGER NOT NULL,
  ended_at      INTEGER
);
CREATE INDEX idx_turns_session ON turns(session_id, started_at DESC);
```

### 4.6a plan_approvals — 不可变的检查点和执行字段（模式 v11）

主机将每个提交的 Markdown 快照写入到一个新的唯一文件中
提案类型的目录：`<workspaceRoot>/.pi/plan/` 用于计划和
`<workspaceRoot>/.pi/goal/` 实现目标。现有 `plan_approvals` 行存储
种类、结构化 title/question、工件元数据和批准后
执行描述符。文件路径是相对于会话工作空间的
始终采用 `.pi/<kind>/<unique-name>.md` 形式。一张桌子提供两种服务
(D198)，所以单待批准不变量、执行队列和每个
索引是共享的而不是重复的。

```sql
CREATE TABLE plan_approvals (
  request_id               TEXT PRIMARY KEY,
  session_id               TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  turn_id                  TEXT NOT NULL,
  tool_call_id             TEXT NOT NULL UNIQUE,
  kind                     TEXT NOT NULL DEFAULT 'plan'
                             CHECK (kind IN ('plan', 'goal')),
  plan_json                TEXT NOT NULL, -- exact submitted Markdown snapshot
  title                    TEXT NOT NULL DEFAULT '',
  question                 TEXT NOT NULL DEFAULT '',
  status                   TEXT NOT NULL CHECK (status IN (
    'pending', 'approved', 'changes_requested', 'rejected',
    'expired', 'interrupted'
  )),
  action                   TEXT CHECK (action IN ('approve', 'request_changes', 'reject')),
  target_permission_mode  TEXT CHECK (target_permission_mode IN ('ask', 'accept-edits', 'auto')),
  feedback                 TEXT,
  created_at               INTEGER NOT NULL,
  updated_at               INTEGER NOT NULL,
  expires_at               INTEGER,
  resolved_at              INTEGER,
  error_code               TEXT,
  artifact_relative_path   TEXT,
  artifact_sha256          TEXT,
  artifact_size_bytes      INTEGER,
  version                  INTEGER NOT NULL DEFAULT 1,
  execution_id             TEXT UNIQUE,
  execution_state          TEXT CHECK (execution_state IN (
    'queued', 'running', 'completed', 'interrupted'
  ))
);
CREATE INDEX idx_plan_approvals_session
  ON plan_approvals(session_id, created_at DESC);
CREATE INDEX idx_plan_approvals_pending
  ON plan_approvals(status, created_at DESC);
CREATE UNIQUE INDEX idx_plan_approvals_one_pending_session
  ON plan_approvals(session_id) WHERE status = 'pending';
CREATE INDEX idx_plan_approvals_execution_queue
  ON plan_approvals(execution_state, created_at DESC)
  WHERE execution_state IN ('queued', 'running');
CREATE INDEX idx_plan_approvals_execution_id
  ON plan_approvals(execution_id) WHERE execution_id IS NOT NULL;
```

`plan_json` 是为 approval/execution 保留的确切 Markdown 快照
记录；它不是规范的包装器。 `title` 和 `question` 是分开的
结构化字段。每个工件文件都是不可变且唯一的，因此稍后
Plan/Goal 又创建一个新的完整 snapshot/approval 行，并且永远不会替换
较早的文件。哈希值和字节大小在批准之前对文件进行身份验证，但是
审批UI可以简单地打开相对路径。

批准将 `status` 更改为 `approved`，设置 `execution_id` 并
`execution_state = 'queued'`，将 `sessions.mode` 更新为 `agent`，并存储
一笔交易中的显式许可模式。 Reject/expiry 离开
会话处于合约模式 — Plan 保持 Plan，Goal 保持 Goal — 并关闭
主动门；稍后的提示可以创建新的待处理行。新协议
没有请求更改操作；兼容性列保留用于旧记录。

启动时，在提供 RPC 之前，一个事务将每个 `pending` 行更改为
`interrupted` 和每个 `queued` 或 `running` 的执行状态为 `interrupted`。
相关的运行回合被中止。没有序列化的进程纪元
专栏并且没有重播。待处理的中断使会话保留在其合同中
模式，而已批准的 queued/running 中断则将其保留为 Agent。
Renderer 重新加载
在同一主机内可以列出挂起的行及其原始`expires_at`；
`plans.pending` 不返回任何终端行，因此被拒绝、过期、批准，
已完成且中断的卡片不会再水化。

服务：中间会话模型开关（“仅下一回合”，规范 13 §4），
每条消息成本芯片的会话汇总（基准§3.2），failed/aborted 徽章
（§3.8），并重试谱系。

### 4.6b turn_queue —— Host 拥有的回合队列（架构 v15）

```sql
CREATE TABLE turn_queue (
  id               TEXT PRIMARY KEY,
  session_id       TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  principal        TEXT NOT NULL,
  idempotency_key  TEXT,
  input_hash       TEXT NOT NULL,
  content          TEXT NOT NULL,
  attachments_json TEXT,
  permission_mode  TEXT NOT NULL,
  position         INTEGER NOT NULL,
  priority         INTEGER,
  created_at       INTEGER NOT NULL
);
CREATE INDEX idx_turn_queue_session ON turn_queue(session_id, position);
CREATE UNIQUE INDEX idx_turn_queue_idempotency
  ON turn_queue(session_id, principal, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
```

- 每条在活动回合之后准入的 prompt 一行（D375 / ADR 0213）。无头 Agent Host 模块是唯一
  写入方，经 `session.queuePush`、`session.queueList`、`session.queueRemove`、
  `session.queuePrioritize`、`session.queueReorder` 操作；存储本身绝不启动回合。
- `position` 按会话只增不减，删除一条不会重排其余条目。`principal` 加 `idempotency_key`
  使重试的 push 返回同一行；同一 key 配不同 `input_hash` 则以 `IDEMPOTENCY_CONFLICT`
  失败。每个会话最多八条。
- `priority`（架构 v18，ADR 0265）在被“立即发送”提升之前为 `NULL`；提升写入会话内的
  `MAX(priority) + 1`，因此已优先条目按点击顺序最先投递，其余条目保持 `position` 顺序。
  `queueReorder` 交换两个相邻的未优先条目的 `position`，并拒绝已优先条目。
- `attachments_json` 保存 prompt 的附件引用；字节和其他 prompt 附件一样留在会话 scratch
  或项目根下。
- 重启后模块列出全部条目，把每个会话的队列挂起到 controller 接入，并在活动回合终止事件
  之后释放一条。删除会话会级联删除其条目。

**会话 Todo 清单——存储架构 v21**

```sql
CREATE TABLE session_todo (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK (position >= 0 AND position < 50),
  content TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'in_progress', 'completed', 'cancelled')),
  priority TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('high', 'medium', 'low')),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, position)
);
```

`sessions.todo_revision` 和 `sessions.todo_updated_at` 即使清单为空也保留顺序元数据。
主机事务会更新这些字段、删除旧行并插入归一化后的替换清单；每次成功写入都会推进
revision，包括清空。唯一的部分 `in_progress` 索引在数据库边界保证只有一个活动项。
分叉会话从 revision 0 和空清单开始；删除会话会级联删除清单行。

行内容在存储前会裁剪空白，限制为 500 个 Unicode 标量值且不得包含 NUL。
TodoWrite 是唯一写入方；渲染器和 sidecar 只能通过 host RPC 访问该状态。

### 4.6c 会话协作 ledger —— 宿主拥有的投递状态（架构 v16）

```sql
CREATE TABLE session_collaboration_links (
  session_id            TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  created_by_session_id TEXT NOT NULL,
  plugin_id             TEXT NOT NULL,
  created_at            INTEGER NOT NULL
);

CREATE TABLE session_collaboration_messages (
  id                    TEXT PRIMARY KEY,
  plugin_id             TEXT NOT NULL,
  source_session_id     TEXT NOT NULL,
  source_title          TEXT NOT NULL,
  target_session_id     TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  target_title          TEXT NOT NULL,
  kind                  TEXT NOT NULL CHECK(kind IN ('task', 'message', 'completion')),
  content               TEXT NOT NULL,
  status                TEXT NOT NULL CHECK(status IN
    ('queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted')),
  notify_on_completion  INTEGER NOT NULL DEFAULT 0,
  turn_id               TEXT REFERENCES turns(id) ON DELETE SET NULL,
  reply_to_message_id   TEXT,
  idempotency_key       TEXT NOT NULL,
  remaining_hops        INTEGER NOT NULL,
  permission_ceiling    TEXT NOT NULL CHECK(permission_ceiling IN
    ('ask', 'accept-edits', 'auto')),
  result                TEXT,
  error                 TEXT,
  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL,
  UNIQUE(plugin_id, source_session_id, idempotency_key)
);

CREATE UNIQUE INDEX idx_session_collaboration_turn
  ON session_collaboration_messages(turn_id) WHERE turn_id IS NOT NULL;
CREATE UNIQUE INDEX idx_session_collaboration_receipt
  ON session_collaboration_messages(reply_to_message_id)
  WHERE kind = 'completion';
```

- ledger 是插件协作投递的权威身份与生命周期记录。`source_session_id` 和
  `target_session_id` 是真实的持久 Session ID；标题只是显示快照。目标真正开始投递时
  才分配 `turn_id`，插件创建记录时不会提前分配。
  `source_session_id` 有意不设外键，而 `target_session_id` 会级联删除，因此投递记录及其完成回执
  在发送者被删除后仍然保留。读取投影因此把此类引用报告为 `available: false`，而不是丢弃该行。
- `turn_queue.session_message_id` 将排队的 Agent Host 准入绑定到 ledger 行。使用相同
  `(plugin_id, source_session_id, idempotency_key)` 重试会返回原投递；改变目标、正文、
  类型或回调标志则以 `IDEMPOTENCY_CONFLICT` 失败。
- 回调是 `kind = 'completion'` 的行，通过 `reply_to_message_id` 指向原投递。部分唯一
  索引和宿主结算事务使回调最多创建一次。回调正文只含有界的结果/错误投影；目标转录本
  仍是完整事实来源。
- 宿主保存发送者的有效权限上限，并拒绝当前有效模式超过该上限的目标。自主链路每跳递减
  `remaining_hops`；完成行不能再创建自动回调。
- 启动时，仍有 `turn_queue` 行的排队工作会继续由 Agent Host controller 接管但保持挂起。
  运行中工作和没有队列准入的排队投递会标记为 `interrupted`；启动栅栏不会在新的
  controller 准入前重放回合。
- 协作来源存储在转录行 `meta` 的 `sessionMessage` 中，并以
  `UiMessage.sessionMessage` 投影到 UI。宿主校验阻止伪造、剥离、编辑或重新生成协作输入
  变成人类输入。该元数据是增量字段，不需要给 `messages` 增加列。

### 4.7 messages — 转录索引

脚本本身是每个会话的 JSONL 文件（第 2.1 节）；这张表是它的
派生索引：每条消息一行携带排序、提升的过滤列，
以及提取的提供给 FTS 的纯文本。工具调用是
使用 `text = NULL` 进行流式传输（与今天一样）。

```sql
CREATE TABLE messages (
  mid          INTEGER PRIMARY KEY,             -- stable rowid: FTS anchor, VACUUM-safe
  id           TEXT NOT NULL UNIQUE,            -- 调用方 uuid（乐观 UI）；撞车的供应商 toolCallId 改写为 {sessionId}:{id}（D444）
  session_id   TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  turn_id      TEXT REFERENCES turns(id) ON DELETE SET NULL,
  seq          INTEGER NOT NULL,                -- per-session ordinal
  role         TEXT NOT NULL,                   -- user | assistant | tool | system
  tool_name    TEXT,                            -- promoted for tool rows (filters, audit joins)
  is_error     INTEGER NOT NULL DEFAULT 0,
  text         TEXT,                            -- extracted plain text (search/preview); NULL for tool rows
  created_at   INTEGER NOT NULL,
  UNIQUE (session_id, seq)
);
```

**块词汇**（开放集——新类型不需要迁移；存储在
转录文件的 `blocks` 数组）：

```ts
type Block =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "tool_call"; callId: string; name: string; args: unknown;
      status: "ok" | "error" | "denied"; result?: unknown;
      completedAt?: string; durationMs?: number;
      toolUsage?: ToolTokenUsage }
  | { type: "attachment"; kind: "image" | "file" | "session"; name: string;
      ref: string /* attachments/<sha256>、绝对路径或会话 id */;
      mimeType?: string; size?: number;
      text?: string /* 被引用对话的有界摘录 */ }
  | { type: "hostedSearch"; status: "searching" | "completed" | "failed";
      rounds: Array<{ id: string;
        status: "searching" | "completed" | "failed";
        kind?: "search" | "openPage" | "findInPage";
        query?: string; url?: string;
        sources: Array<{ url: string; title?: string }> }>;
      replay?: Array<{ type: "hostedSearch"; phase: string;
        blockId?: string; name?: string; input?: unknown;
        status?: string; isError?: boolean; wire?: unknown }> };
```

- 工具结果存储**截断后**（16 个工具结果限制）；满
  原始输出不是存储问题。
- `kind: "session"` 块是会话引用：它存储被引用的会话 id、显示标题，以及引用给模型的
  有界摘录，因此后续轮次读到的是同一份引用，而不必重新读取被引用的对话。摘录边界、
  同项目规则与 `<session_reference>` 提示块属于引用契约
  （`04-ux/08-component-spec.md` §20B）；宿主只存它拿到的东西，不会为了拼出一条引用
  去读被引用的会话。
- 辅助思维仅存储在文件内的 `thinking` 块中。的
  派生的 `text` 列包含最终答案文本，因此转录搜索和
  答案预览不会暴露或混合推理。
- 每个响应 usage/model 元数据位于文件行的 `meta` 对象中；
  `turns` 保存可求和汇总 — 查询时没有 `json_each`。可选
  保留响应流持续时间和估计的工具令牌足迹
  与消息元数据一起使用，以便上下文检查器能够重新加载。
- 排序：`seq` 在索引事务内通过以下方式分配 O(1)
  `UPDATE sessions SET last_seq = last_seq + 1 … RETURNING last_seq`；的
  文件的行顺序是相同的顺序。 `UNIQUE(session_id, seq)` 双打
  作为索引扫描的覆盖索引；转录*内容*加载自
  文件，而不是这个表。
- 索引是派生状态：丢失一行（文件追加和文件之间崩溃
  索引提交）会降低对该消息的搜索，直到下一次完全重写，
  但永远不会丢失内容。
- `mid`（显式整数主键）在 `VACUUM` 上引脚 rowid，其中
  FTS 外部内容映射取决于； `id` 保留有线格式 uuid。

### 4.7a 子代理归属（D201、ADR 0062）

子代理生成的行存储在相同的转录文件和相同的记录文件中
作为父级的索引；标记它们的是文件行 `meta` 中的两个字段
对象，当 sidecar 发送它们时由 host-core 写入：

```ts
meta.parentToolCallId?: string  // the `Task` call that spawned the delegate
meta.agentName?: string         // the definition name, e.g. "code-reviewer"
```

无列、无表、无迁移：属性是有关消息的元数据，并且
推广它会引起没人提出的疑问。

这两个字段都可以在重新加载后保存下来，这就是恢复会话嵌套的原因
就像现场一样（`04-ux/08-component-spec.md` §9.9）。两位消费者阅读了它们：

- 渲染器将属性行分组到其 `Task` 行下并渲染它们
  一级；回合流和小地图永远看不到它们。
- 会话运行时在重建模型时**排除**属性行
  恢复时的上下文。家长只看过代表的报告，即
  `Task` 工具结果并按原样存储；重播代表自己的
  rows 会歪曲对话并重新引入上下文成本
  委托的存在是为了避免。

保留和删除将它们视为普通行：已删除的会话将其
用它委托行，并使用它们所属的分支重新生成存档
到。

### 4.7b 按界面划分的读取与委派快照旁侧文件（ADR 0335）

转录文件仍是唯一的物理记录；作用域只是在其上的读取选择，因此任何界面请求读取都不会改变
写入的形状。`session.get` 带 `{ kind: "main" }` 时只选不带 `parentToolCallId` 的物理消息行；
带 `{ kind: "delegation", id }` 时选取该链的直接子代理行，链由链上 `Task` 调用 id 及其
`Task(resume)` 续跑（ADR 0279）解析得到。两种形式都不重编号，布局索引及其版本化缓存仍指向相同
偏移（ADR 0127），无作用域的读取返回与之前相同的投影。

解析不到任何链的 id 完全不返回会话；能解析但尚未产出子代理行的链返回空分页，其显示上下文就是
该链自己的 `Task` / `Task(resume)` 行。因此解析成功的链一定有这份上下文；上下文为空只说明该 id
没有命名任何链，那种读取返回的是「无会话」而不是空分页。

委派记录的运行状态（进度检查点与最终报告）从转录旁的追加式
`<sessionId>.snapshots.jsonl` 旁侧文件读取。每次被接受的更新占一行，
`{ type: "snapshot", schema: 1, sessionId, savedAt, callId, delegationId, message }`，
读取时同一 `(callId, delegationId)` 对的最新被接受行生效，与 `revisions.jsonl` 已有的
"最后记录优先"形状一致。只有当该行与它要替换的行携带相同的消息 id、`callId` 与
`delegationId`，且被替换的基础行仍为 `running`，其携带的交接检查点代次也不会倒退时，这一行才被
接受；与它将产生的行完全相同的行不会被写入，因此重复结算不会让旁侧文件反复变化。记录只追加、
不原地重写，读取也不会替换记录派发的历史根 `Task` 行：已结算的行不会重新打开，最终报告按运行
产出的原文保存（快照写入方既不做摘要也不做截断）。

转录保留完整的派发行，因此基础状态已结算的行（由较旧的构建原地结算）胜过过期的旁侧条目，并按
原样读取。只有仍为 `running` 的基础行才能被覆盖，这正是较旧构建的原地结算、会话复制与恢复的修订
不会回退的原因。

旁侧文件是派生状态，按它所描述的行对账，而不是按时间清理：`session.delete` 随会话删除该文件；
转写重写（截断、修订切换、分叉或任何完整写入）会把其保留的每个 `Task` 行的被接受覆盖折进即将写入
的行，在原子替换之前把这些有效行落定，之后才裁剪旁侧文件；裁剪失败只是警告，因为重写后的转录
已是权威，残留的已结算覆盖无害。显式单行编辑已改过的行不会被其覆盖改写 —— 调用方的内容获胜，
该条目随这次重写被丢弃 —— 而重写丢弃的派发行对应的条目会保留到修订恢复再次读到该行为止，
或随会话删除。没有基于时间的清理。撕裂的尾行、其他会话的行、或本构建无法解释的 `schema`
在读取时跳过，并在裁剪时逐字复制回去，使较新的构建仍能找到自己的数据；这类行绝不会被当作
已恢复的委派呈现。从未有过旁侧文件的会话读取行为与之前完全相同。不涉及 SQLite 表，若引入表
则需要迁移及其自身测试。

但有一条路径有意不是这种重写。以证明方式确认安全的普通显式范围 `turn`/`after` 纯丢弃（§5 拼接）同时保留内联 `Task` 启动行的原始字节，及其精确 `(callId, delegationId)` 对上已有的被接受覆盖：它不把覆盖折进 owner 文件，也不机会性地裁剪旁侧文件，因此已结算报告不会被复制进启动行，也不会被重写；有效行读取照常应用保留的覆盖，没有报告丢失。完整、legacy 与回退重写保持上文的折叠并裁剪行为；必需的单消息编辑仍会遗忘其条目；被丢弃启动行的条目按上文修订语义保留；会话删除仍会销毁整个旁侧文件。这一路径不改变旁侧文件或转写格式、缓存、公共 API 或迁移。追加触发的收敛与该裁剪分开：被取代量是每条缓存条目一个直接跟踪的 O(1) 标量（完全被接受的 schema-1 行取代同键上一现存行时，加上该上一现存行的长度；外国、畸形、新 schema 与撕裂字节从不计入；不存在第二个被接受字节总量，触发中的现存量取计划时刻的现存 span 之和），没有文件大小上限，也没有会溢出的逐更新区间集合；追加持久化后若该标量至少 8 MiB、达到折叠失败退避下限且至少为现存字节的一半，只为其会话排队合并后的后台维护并立即返回，绝不同步折叠。单个进程级维护工作线程在所有锁之外暂存：计划范围内不属于同键最新区间的本会话完整 schema-1 行被丢弃，其余每个字节（现存、外国、畸形、新 schema、无效 UTF-8、计划之后追加的、撕裂尾行）逐字复制；发布只短暂持有共享写守卫，用从钉住源句柄取得的源戳（文件身份、长度、mtime/ctime）复验，暂存期间仅增长的尾部至多 8 MiB 时逐字嫁接，其余源变化在锁外以新计划重暂存，每轮至多三次过期重暂存后重新排队。一次维护轮次最多成功发布一次：纯无增长发布（暂存期间无追加且暂存源中无计划后字节）结束本轮，且只在可确证精确时原地重基常驻缓存条目（其身份与完整长度仍描述暂存源、每个现存 span 长度不变地映射到发布文件中的对应范围，全部先证明后变更；内容、计费与撕裂尾行分类逐字保留、被取代量在新文件中清零、退避下限清除；任一不符则不触碰条目，回退保守失效——下次访问冷加载），因此无增长折叠不会重解析自己刚发布的文件，除非该证明失败；有嫁接的发布（暂存期间有增长或暂存源已有计划后字节）保守失效条目、发布这一次后结束本轮，并把该会话重新排到队列尾部（已排队会话先行，轮次期间排队的追加合并进同一尾部条目），因此有限突发即使在最后一个追加返回后仍按每轮一次发布逐轮收敛；冷的超大旁侧文件在首个合格更新时与热文件一样收敛。唯一的仅追加例外是文件身份不可用、无法安全排除删除后重建别名时，该轮不交换也不紧循环重试。失败只警告并保留解析缓存，须等被取代字节再增加 8 MiB 才重试；主机关机时在请求任务排空后有界排空已排队维护，嫁接让出或过期耗尽所排的轮次续作即使关机已开始仍被接受并随既有工作排空（新的外部排队仍拒绝），超时未排完的队列丢弃并记录错误、不挂起关机；已完成的工作不留下暂存临时文件或标记。暂存临时文件带有 `.stage-lock` 标记文件，暂存方全程持有其排他锁且先于临时文件可见地创建并锁定，崩溃孤儿只在其标记锁空闲时由之后该会话一次真有折叠计划的轮次（先算计划，无工作的任务不扫描整个 sessions 目录）或其丢弃在锁下回收，活动暂存永不删除；平台拒绝文件锁时跳过该暂存而不是盲删，其残留可能留到会话暂存被其他方式清除为止。

### 4.8 messages_fts — 全文搜索

跨记录的全局搜索（WorkBuddy-基准搜索、命令
调色板）。 Trigram 分词器涵盖 CJK 和子字符串匹配；查询更短
超过 3 个字符在 `messages.text` 上回退到 `LIKE`。
桌面会话发现（`search.sessions`）在按会话分页之前计数每条匹配的已索引 user/assistant 消息，排除 `deleted_at` 已设置的会话；标题/项目匹配与正文计数分开处理。FTS 查询是带引号的字面量，所有候选都由主机所有的 Unicode 小写字面量谓词核验；短查询与非 ASCII 大小写映射直接走该谓词，既保留标题搜索行为，也使消息检索与渲染器高亮一致。`%`、`_`、引号与反斜杠都是字面文本。片段包围匹配处（包括短 CJK 查询），而不是总取消息开头。上下文导航按物理 JSONL 位置解析稳定 ID，显示规范 JSONL 文本，不修改 SQLite 或实时转写缓存。见 [ADR session-content-search](../../../adr/session-content-search.md)。

公共搜索永远看不到只存在快照旁侧条目里的 `Task` 结算，两个搜索界面都不读旁侧文件。发现（`search.sessions`）的计数、分页与片段都来自 user/assistant 行上已索引的 `messages.text`；`Task` 工具行不存索引文本（`record_index_text` 对 `tool` 为 `None`），因此只存在于旁侧文本里的报告从构造上就不可搜索。上下文（`search.context`）按物理 JSONL 位置解析稳定 ID 并投影原始窗口，不应用快照覆盖：它从一行里提供的每个字段（`id`、`role`、`created_at`、`tool_name` 以及来自 `record_index_text` 的 `content`）对 `Task` 行都是覆盖不变的 —— 被接受的快照只替换已改变工具调用块的 `result`/`text`，而工具行的索引文本恒为 `None`，因此其 `content` 无论有无覆盖都为空。应用覆盖只会让每个上下文窗口白白付一次整旁侧文件读取。有效行仍可在暴露结果详情的普通会话读取上获得；上一条/下一条匹配导航跟随已索引文本（§5，过期的 turn outbox 重放）。

```sql
CREATE VIRTUAL TABLE messages_fts USING fts5(
  text,
  content='messages', content_rowid='mid',
  tokenize='trigram'
);
CREATE TRIGGER messages_ai AFTER INSERT ON messages WHEN new.text IS NOT NULL
  BEGIN INSERT INTO messages_fts(rowid, text) VALUES (new.mid, new.text); END;
CREATE TRIGGER messages_ad AFTER DELETE ON messages WHEN old.text IS NOT NULL
  BEGIN INSERT INTO messages_fts(messages_fts, rowid, text)
        VALUES ('delete', old.mid, old.text); END;
CREATE TRIGGER messages_au AFTER UPDATE OF text ON messages
  BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, text)
      SELECT 'delete', old.mid, old.text WHERE old.text IS NOT NULL;
    INSERT INTO messages_fts(rowid, text)
      SELECT new.mid, new.text WHERE new.text IS NOT NULL;
  END;
```

通过普通扫描搜索会话标题（会话编号在
数百；没有第二个 FTS 表）。索引维护使用触发器而不是
应用程序代码，以便**级联删除**（会话→消息）清理
也有索引；这就是为什么 `trusted_schema = ON` 是引导程序的一部分。数据定义语言
经过验证的端到端（insert/update/delete/cascade + CJK trigram match）
`sqlite3` 3.43+。

### 4.9 message_revisions — 重新生成历史索引

归档丢弃的重新生成分支，以便用户可以分页以前的变体
而不将它们堆叠在实时转录中（D105/D109）。一排就是一排
以用户回合为根的线性分支；分支**有效负载**位于
仅附加 `sessions/<id>.revisions.jsonl` (§2.1)，由
`(rootUserId, revisionIndex)`。

```sql
CREATE TABLE message_revisions (
  id              TEXT PRIMARY KEY,
  session_id      TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  root_user_id    TEXT NOT NULL,            -- wire id of the root user message
  revision_index  INTEGER NOT NULL,         -- 1-based per (session, root)
  is_active       INTEGER NOT NULL DEFAULT 0,
  message_count   INTEGER NOT NULL DEFAULT 0, -- pager label, no payload parse
  created_at      INTEGER NOT NULL,
  UNIQUE (session_id, root_user_id, revision_index)
);
CREATE INDEX idx_message_revisions_root
  ON message_revisions(session_id, root_user_id, revision_index);
```

- 实时转录本仅保留活动分支（转录本文件+索引）。
- 切换分页器条目从修订文件中读取分支，重写
  实时转录文件，重建索引行，并翻转 `is_active` —
  修订文件本身永远不会被重写。
- `session_id` 上的级联清除索引行；文件删除取决于会话
  删除。
- `root_user_id` 是稳定的重新生成系列密钥。实时重写用户
  提示可能会携带新消息 `id`，但 `meta.revisionRootId` 会保留
  指向原始系列，以便稍后重新生成附加到一组。
- Root 用户 `meta` 还存储 `revisionCount` / `activeRevision`
  转录本寻呼机；这些字段是表示元数据，而不是第二源
  分支有效负载的真实性。
- 完成一回合的分支由 `session.saveActiveRevision` 存档，
  它读取转录本，附加修订行，并标记根的
  一次主机调用内的寻呼机元数据。标记仅重写根自己的标记
  转录行，并且文件在写入时被重新读取，因此助手或
  同时持久性发件箱附加的工具行仍然存在。一个
  从主机锁之外拍摄的快照重写整个转录本将
  删除它（ADR 0060）。
- 分支在归档之后仍会继续生长：之后的提示都追加在它上面，而以错误结束的
  回合永远到不了 `agent_end`。因此每个会丢弃实时分支的操作都先把它写回
  所属的修订（D307）：`session.activateRevision` 在切换前从持久转录本重新
  归档该系列的实时分支；重新生成路径向 `session.saveRevision` 传入
  `revisionIndex` 刷新被标记的变体；`session.saveActiveRevision` 对已归档
  的索引做刷新而不是跳过。刷新只是在追加式文件里多写一行（同一
  `(rootUserId, revisionIndex)` 以最后一条为准）并更新 `message_count`。
  被刷新的是实时根消息 `activeRevision` 标记所指的变体；已标记但还没有
  索引行的变体（其回合在归档前失败）作为新变体单独存储，绝不覆盖之前的
  变体。
- 两种发布都可中断恢复（ADR 0366，§2.1）：切换的实时家族与被丢弃其他家族归档、截断尾巴归档先计划进意图（完整载荷，`Refresh`/`Mint`，目标家族分支在先；意图绑定完整 `MessageRecord` 序列化内容链、独立 compaction 链、稳定铸造行 id 与相同 id 序列的 post 元组证明），仅在重命名后追加并经检查同步（append-once：回放重试发现记录已是最新行即不再写入，DB 中止后重试不增长），残留 running 回合中止、归档 DB 变更与 active 翻转延迟进与重排同一作用域 `synchronous=FULL` 事务（归档文件先同步、提交后才删意图；激活的两种重排分支均在内），因此在转录发布与索引
  提交之间被中断时，重开后恰好呈现一侧连贯状态——已发布的分支或保留前缀（已知
  精确 `turn_id` 链接保留，未知归属保持未知）与 active 选择，或完整旧状态
  （无泄漏的归档铸造/中止/选择副作用）——歧义（相同的 id/计数/元数据、目标分支
  缺失或损坏、意图证据缺失）时该会话 fail-closed 栅栏，不猜测分支、不作盲目
  重排回退；不支持的同级发布意图同样栅栏而非忽略。逐操作的守卫与 §2.1 一致：
  截断仅守卫第一个被丢弃行且中止而非拒绝 running 回合；切换无作用域丢弃守卫。durable turn map 仅限 post id（回放时在事务内合并当前 DB 快照以保留后缀归属）；操作在发布前验证自有 pending-evidence 槽（foreign 槽发布前拒绝，后续归档/中止仅使用自有证据）；激活时 live 分支自身变体为有效 stamped 行，否则（未标记 legacy 根）为唯一 DB-active 行。超大归档载荷/turn map 不进 16 MiB 有界意图：先同步写入内容寻址 stage blob（`<session>.pubstage-<整文件 sha256>.bin`，意图仅携 digest/offset/len 的 `StageRef`、从不携路径），stage 失败在 pending mark 前拒绝且旧状态可用、意图界检查在 pending mark 前复核且拒绝时删除刚 staged 的 blob；既有意图拥有 blob 生命周期（非平行日志）；意图清除传播其检查目录同步（`NotFound` 重试仍重新同步、不跳过屏障），finish/回放仅在该屏障落地后删除所引用 blob，会话删除先清除、失败时保留意图与 blob 供恢复并保留 pending/栅栏证据；pre-intent staging 崩溃/同步失败或 post-clear 删除中断留下的孤儿 blob 在 open 时一次性分组扫描全部会话以精确自有文件名、非阻塞 session try-lock（发布方在 staging 期间持同一锁）最终回收（普通干净读绝不枚举 sessions 目录，只付一次精确路径意图探测；同进程异常返回经已跟踪回放只删除意图命名的精确 blob），引用取磁盘意图与 pending 证据并集，意图不可读/会话未知或栅栏/锁争用时全部保留待后续重试（不保证同步清理）；staging 与加载以有界块流式进行（整文件与分段哈希随字节流更新、载荷大小不物化计数、声明范围先对实际文件长度校验再读分段），不新增大小上限、不复制整 blob，已保留的精确分段字节与解析记录即被应用的数据而非额外副本；回放先验证全部 stage 证据（整文件/分段 digest、解析记录与分支头绑定、合法 turn map）再做任何逻辑写入，仅用精确验证快照在事务内复核后重排，验证与 apply 间突变即栅栏；appendCompaction 在任何验证/迁移/锁之前先恢复，scoped/runtime 读取（含离锁捕获与 serve 复核）与 auto-title/handoff/source 等同级面均先恢复。
  修订变体删除（`scope: "revision"`）是独立范围，不由本机制日志化。检查点出处
  不变：检查点仅当其边界仍在已发布序列中且其 source 仍通过验证时才存活。

### 4.10 artifacts — 会话生成的文件

支持工件表面（基准§3.7）。 v1 计划从中得出这个
`audit_log`，但审计有效负载从未记录文件路径；明确的
预测是精确的、有索引的，并且能够经受审计修剪。

```sql
CREATE TABLE artifacts (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  path       TEXT NOT NULL,               -- absolute, workspace-resolved
  op         TEXT NOT NULL,               -- write | edit | delete
  turn_id    TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, path)
) WITHOUT ROWID;
CREATE INDEX idx_artifacts_time ON artifacts(updated_at DESC);
```

由 host-core 在与 `tool_execute` 审计行相同的事务中更新插入
每当 Write/Edit（或声明文件效果的插件工具）成功时 -
重复编辑更新 Write/Edit/`op`，每个会话每个文件保留一行。
写入会话暂存目录 (D114) 被排除：工件列表
仅工作区可交付成果。

### 4.11 scheduled_tasks + task_runs — 自动化

将计划任务移出 Electron 的 `scheduled-tasks.json`（D002 修复）并
添加自动化页面所需的运行历史记录（定时任务/运行记录选项卡）。

```sql
CREATE TABLE scheduled_tasks (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL,
  prompt      TEXT NOT NULL,
  cadence     TEXT NOT NULL DEFAULT 'manual',  -- manual | hourly | interval | daily | weekly
  enabled     INTEGER NOT NULL DEFAULT 1,
  project_id  INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  config_json TEXT NOT NULL DEFAULT '{}',      -- mode, cron expr, model override, notify policy
  last_run_at INTEGER,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE TABLE task_runs (
  id         TEXT PRIMARY KEY,
  task_id    TEXT NOT NULL REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
  session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL, -- the run's transcript
  status     TEXT NOT NULL DEFAULT 'running',  -- running | completed | aborted | error
  error_code TEXT,
  started_at INTEGER NOT NULL,
  ended_at   INTEGER
);
CREATE INDEX idx_task_runs ON task_runs(task_id, started_at DESC);
```

生成会话的运行通过 `session_id` 免费获取其转录本。
该转录本通过针对 `task_runs` 的 `EXISTS` 判断被识别为自动化产出，每个会话摘要与搜索命中都以 `scheduledRun` 返回这一归属。归属在读取时派生、不写入会话行：因此在该会话仍属于某次运行时，会话列表与会话搜索会隐藏它；删除任务后它会回到普通列表，而不会变得无法访问（issue #1291）。
`scheduled.listRuns` 提供两种形状：单任务自己的历史（`taskId`，最多 200 条）与每任务最新一次运行（`latestPerTask`，每个任务一行，不能与 `taskId` 同时使用）。任务列读取后者：`task_runs` 的全局窗口可能被某个繁忙任务填满（保留策略是按任务各留最近 100 条），那样空闲任务会被误报为「尚未运行」，所以喂给任务列的读取按任务而不是共享窗口。
保留策略按任务各留最近 100 条运行（`TASK_RUNS_KEEP`，每次打开数据库时执行）。归属由这些行派生，因此一条被清理的运行会带走两件事：它从任务历史里消失，其会话也不再带 `scheduledRun`，于是那段转写回到会话列表与全局搜索。运行速度快于保留窗口的任务——`interval` 从 5 分钟起、每小时周期约四天后——会碰到这条边界；用持久化 origin 取代派生标记的改法与 issue #1291 的后续一起跟踪。任务页每次最多读取 200 条运行，这是 `scheduled.listRuns` 对单任务历史的上限。

`config_json` 保存 `schedule: {hour, minute, weekday}`、`intervalMinutes`（5–1440，只有 `interval` 周期读取，因此保留该字段的排程会保留它的值）、毫秒时间戳 `nextRunAt`、`workspacePath`、会话模式 `sessionMode`（`perRun` 或 `reuse`，缺失按 `perRun`），以及可选的任务级 `permissionMode` 与成对的 `providerId`／`modelId`。
这些新增字段无需物理表迁移。缺少模型字段时仍在运行时读取应用默认值；缺少权限字段时，
自动运行继续使用 Ask，立即运行继续继承全局权限。每天、每周按宿主本地时区计算；每小时与间隔按准入时刻起算的经过时间计算：每小时采用 `nextRunAt = now + 3_600_000`，间隔采用 `nextRunAt = now + intervalMinutes × 60_000`，两者都忽略日历时间字段。
`interval` 任务的排程若缺少 `intervalMinutes`，写入会被拒绝，而不是保存成永不触发的任务。可选 `weekdays` 保存 1–7 个不重复的 0–6 整数，覆盖每周的旧 `weekday`；
缺失时保留单日语义，空数组、重复或越界值在写入前拒绝。无需表结构迁移。
无 `schedule` 的旧任务不会自动运行；无需修改表或迁移数据库。见 ADR 0305。

任务还可独立保存 `thinkingLevel`，取值与会话相同（包括 `off` 和 `omit`）。
模型和推理等级直接复用主对话框的完整选择器及交互逻辑，仅将保存回调接到任务草稿。
未配置此字段的旧任务仍以 `off` 运行；清空字段恢复旧行为，不需要数据库迁移。

计划任务 `config_json.mode` 是持久操作模式值。有
故意没有物理 `scheduled_tasks.mode` 列。 v7→v8
v9/v10→v11 迁移路径将旧版 `chat` 值映射到 `plan`；新预定的
任务默认为 `agent`，并且 create/update/import 标准化相同的值。
顶级线 `ScheduledTask.mode` 只是该线的标准化投影
JSON 值。
模式为合同模式（Plan 或 Goal）的计划或无人值守运行是
在提供商工作、`.pi/<kind>/*.md` 创建、批准之前明确拒绝，
或使用 `PLAN_REQUIRES_INTERACTIVE_SESSION` 进行队列插入 — 一个共享代码
对于这两种。它无法显示批准卡或自动批准提案
背景。用户必须先将 task/session 显式切换为 Agent
可以执行无人值守的运行。

### 4.12 secrets_meta

存在秘密的注册表（blob 文件以 sha256 命名，否则
不可数）。 `owner_kind/owner_id` 将 v1 的仅提供商列概括为
未来的 plugin/MCP 秘密。

```sql
CREATE TABLE secrets_meta (
  secret_ref TEXT PRIMARY KEY,
  owner_kind TEXT NOT NULL DEFAULT 'provider',
  owner_id   TEXT,
  kind       TEXT NOT NULL DEFAULT 'api_key',
  backend    TEXT NOT NULL,                -- file_fallback (safe_storage reserved)
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;
```

秘密*值*永远不会进入数据库（D028/D031）。实际交付的后端是 host-core 的文件存储：
`secrets/` 下的 AES-256-GCM 密文，密钥是 host-core 一次性生成并与密文放在一起的
机器密钥 `secrets/.machine-key`（仅属主可读写的文件模式）。host-core 对每次写入都记录
`file_fallback`；`safe_storage` 值为尚未实现的操作系统钥匙串后端保留，host-core 与
Electron main 目前都没有实现它，因此能读取数据目录的同用户进程也能解密这些秘密。

### 4.13 audit_log

仅追加；现在已编入索引并可修剪。整数自动增量 PK 取代 v1 的
随机 uuid（更便宜的插入，自然顺序）。

```sql
CREATE TABLE audit_log (
  id           INTEGER PRIMARY KEY,
  ts           INTEGER NOT NULL,
  kind         TEXT NOT NULL,              -- tool_execute | tool_denied | …
  session_id   TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX idx_audit_ts ON audit_log(ts);
CREATE INDEX idx_audit_session ON audit_log(session_id, ts)
  WHERE session_id IS NOT NULL;
```

### 4.14 notifications — 持久本地收件箱 (D117)

一行记录了一个终端代理轮转结果，该结果在
当前聊天的焦点。它仅存储结构化源数据；渲染器和
Electron 在表示边界处派生本地化的 title/body 字符串。

```sql
CREATE TABLE notifications (
  id            TEXT PRIMARY KEY,
  kind          TEXT NOT NULL
                  CHECK (kind IN ('task.completed', 'task.failed')),
  session_id    TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  session_title TEXT NOT NULL,              -- snapshot at terminal transition
  turn_id       TEXT NOT NULL UNIQUE,       -- exactly one inbox row per turn
  error_code    TEXT,                       -- populated for task.failed when known
  created_at    INTEGER NOT NULL,
  read_at       INTEGER
);
CREATE INDEX idx_notifications_created
  ON notifications(created_at DESC);
CREATE INDEX idx_notifications_unread
  ON notifications(created_at DESC) WHERE read_at IS NULL;
```

- `session.endTurn` 始终更新回合，并且当 `createNotification` 为
  true，为 `completed` 插入 `task.completed` 或为 `error` 插入 `task.failed`
  在**同一笔交易**中。仅当主窗口时 Electron 才会传递 false
  是 visible/focused 并且该确切会话是当前聊天。 `aborted`
  从不插入行。
- 重复终端更新无法复制通知，因为
  `turn_id` 是独一无二的。仅当此调用时，RPC 结果才包含记录
  插入它；否则，`notification` 字段将被省略。
- `session_title` 是通知创建时的稳定会话名称快照，
  不是本地化通知 title/body。空标题仍然有效，并且
  仅在演示时接收本地化的“无标题任务”回退。
- 不存储 title/body 散文。权限请求、预定提醒、
  插件通知和中止的回合不是通知源。
- 插入后，同一事务将除最新的 200 行之外的所有行删减
`(created_at DESC, id DESC)`。这是全球上限；会话删除也
  级联其行。
- 标记读取更新是幂等的（`read_at` 仅从 null 更改），标记所有
  read 是一项索引更新，而clear 仅删除通知行。没有一个
  这些操作会更改会话、回合或记录。

### 从 v1 中删除

| v1表 | v2首页 |
|---|---|
| `meta` | `PRAGMA user_version` |
| `settings` | `kv(ns='app')` |
| `workspace`（单例） | `projects` + `kv(app, currentProjectId)` |
| `plugins`（死代码） | `plugins/registry.json` 保持权威（规范 07-11）；插件 *设置* → `kv(ns='plugin:<id>')` |
| `provider_models`（死代码） | `models` |

## 5. 写入路径（一致性）

持久化点遵循 [10-session-state-machine](/zh-CN/spec/03-runtime/10-session-state-machine) §4；
流增量永远不会接触存储。消息写入是固定的两个步骤
顺序 — **首先是转录文件，其次是索引交易** (§2.1)：文件
是真理之源，索引衍生且自愈。

| 事件 | 文件步骤 | index/DB 交易 |
|---|---|---|
| 接受提示 | 附加用户消息行 | `last_seq` 分配（返回）+索引行+触摸 `sessions.updated_at`；然后插入 `turns(running)` |
| assistant/tool 消息结束 | 附加消息行；id 匹配时移除进行中检查点 | 校验可选 `turnId` 属于本会话；过期/缺失时记录警告并置空关联，仍写入索引并更新时间 |
| 过期 turn 下的 outbox 重放 | 将同一消息 id 的现有转录行更新为最新快照，不再追加新行 —— 例外：已存行已携带被接受快照覆盖的 `Task` 行：重放记录是旁侧证据，其结算可能只活在旁侧条目里（纯丢弃所有权，§4.7b），因此该修复不写任何转写行、不遗忘任何条目，有效行在下方回填索引。无覆盖的行保留重放修复 | 在单个事务中按转录顺序重建去重后的消息索引和 `last_seq`，仅保留有效的本会话 turn 关联；FTS 触发器保持同步。该重建索引的是有效（覆盖后）行，因此被修复的 `Task` 结算成为索引行，而不把旁侧条目折走 |
| 流式回复检查点（`session.saveInflightMessage`，D299） | 原子替换 `<id>.inflight.json`；空消息或已索引的 id 为空操作 | — |
| 上下文检查点（`session.appendCompaction`） | 在其引用的消息边界之后附加类型化检查点行 | —（检查点是不可搜索的转录本内容） |
| 工具成功（Write/Edit） | — | upsert `artifacts` + `audit_log` 行，与结果持久化相同的 tx |
| 通过 `session.endTurn` 打开终端 | `completed`/`error`：仅当该 id 已索引时才移除进行中检查点，否则留给 outbox 或启动恢复（D327）。`recoverInflight`：最终行从未落盘时，回合已 `completed` 则追加为 `complete`，否则为 `aborted` | 更新 `turns`；对于 completed/error，在同一交易中插入一个通知并修剪至 200 个；中止插入 无；被提升的检查点在该回合下获得一个索引行 |
| plan/goal 提交 | 主机将准确的 Markdown 字节写入新的唯一 `<workspaceRoot>/.pi/<kind>/*.md` 文件 | 在发出批准请求之前插入一个 `plan_approvals(pending)` 行，其中包含类型、结构化 title/question、工件 path/hash/size 和到期时间 |
| plan/goal 批准 | 验证不可变工件 path/hash/size | 原子地解析 `plan_approvals`，更新 `sessions.mode` 和显式 `permission_mode`，并设置 `execution_state = 'queued'`； reject/expiry 保持合约模式 |
| 转录本截断/重试/编辑 (`session.truncateFrom`) | 主机拥有的后缀截断：中止残留 running 回合（以中止结算而非拒绝——无 running-turn 守卫；受保护守卫仅针对第一个被丢弃行），归档被丢弃的重新生成尾巴（刷新已标记变体或铸造 inactive 变体），带日志的原子前缀重写（发布意图先于重命名持久化，索引以 `synchronous=FULL` 提交后才删除意图——ADR 0366）；只保留边界仍然存在的检查点 | 经 `replace_messages` 的 single tx：删除索引行，批量重新插入携带每个幸存消息已知精确所属的 `turn_id`（未知保持未知），重置 `last_seq`；删除进行中检查点 |
| 无应答智能停止 (`session.replaceMessages`) | 原子记录重写（临时+重命名）；只保留边界仍然存在的检查点 | single tx：删除索引行，批量重新插入携带每个幸存消息所属的 `turn_id`，重置 `last_seq`； smart Stop 仅将其结构化输入框快照保留在渲染器内存中 |
| 按 id 删除消息 (`session.deleteMessages`，D673) | 主机拥有的有界删除：在 RPC 锁内读取规范转录本并定位目标；目标是用户行时，选中该行直到下一条用户行之前（其他角色只选自身）；选中范围内只要有行携带受保护的协作 `session_message`，整段以 `PERMISSION_DENIED` 拒绝；随后原子记录重写（临时+重命名），并为这次删除丢弃的重新生成家族存档；只保留边界仍然存在的检查点 | 经与 `replace_messages` 相同的 single tx 主体：删除索引行，批量重新插入携带每个幸存消息所属的 `turn_id`，重置 `last_seq`；转录本快照不经过 JSON-RPC。显式 scoped `turn`/`after` 拼接可复用聚合保留证明（另有版本化 sidecar 持久化，见 §2.1），tail 与 legacy 不放宽；严格路径为逐行比较，或合格的显式 scoped 准备在唯一严格遍中同时折叠两份摘要且不保留 packed 列映射、提交时逐行流式复核存储行（任一摘要路径中存储 packed `is_error` 不在 0/1 均按漂移拒绝） |
| 无应答智能停止的物理切尾 (`session.deleteTailFrom`) | 主机拥有的字节截断：从转录布局解析首个待撤消息的物理偏移，就地截断文件（`set_len` + `sync_all`）并使布局缓存失效；锚点不存在返回 `NOT_FOUND`，尾巴含压缩记录、带 source 的检查点依赖被删行、快照覆盖改变尾行或存在进行中检查点时返回 `CONFLICT` | single tx：按物理 id 删除尾段索引行（`messages_fts` 的 AFTER DELETE 触发器清理 trigram 行），用幸存行数重置 `last_seq`，更新 `sessions.updated_at`；开销与幸存前缀长度无关，智能停止遇到拒绝时回退到 `session.replaceMessages` 重写 |

| 会话分叉 (`session.fork`) | 使用重新映射的 message/tool-call id 编写新的转录本； copy/remap 仅当包含其边界时才为检查点 | single tx：克隆会话配置，插入子索引行，设置`last_seq`；失败时删除子文件 |
| 重新生成分支保存 | 追加修订行（带 `revisionIndex` 时为该已有变体的刷新行） | 带有 `message_count` 的索引行（+ `is_active` 翻转）；刷新只更新 `message_count` |
| 回合完成分支存档 (`session.saveActiveRevision`) | 附加修订行（活动变体已归档时为刷新行），然后仅重写寻呼机标记的根用户的转录行 | 带有 `message_count` 的索引行（+ `is_active` 翻转）；其他消息的索引行未受影响 |
| 修订版开关 | 先为实时分支自身的变体追加刷新行（或铸造为 active 新变体），读取目标分支，带日志的原子转录重写（发布意图先于重命名持久化，两种重排分支均以 `synchronous=FULL` 提交后才删除意图——ADR 0366；不声称作用域丢弃守卫）并保留锚点仍存在的检查点 | 翻转 `is_active`，重建索引行并带上每条幸存消息已知精确所属的 `turn_id`（已知目标链接精确保留，不从载荷单独推导、不静默置空；未知/部分归档归属保持未知，不自动拒绝），重置 `last_seq` |
| 导入 | 写入转录文件 | 每个会话一笔交易：会话行 + 索引行；失败时文件将被删除 |
| 会话删除 | 行删除后删除两个会话文件 | `DELETE FROM sessions`（级联）；Electron 主进程会丢弃该会话的 outbox 条目（D318） |
| 删除项目（`projects.remove`） | 在删除各自的行之后移除每个所属会话的文件 | 每个会话一笔交易（`DELETE FROM sessions`，级联），外加项目行及其 `projectMemory` kv 条目；磁盘上的项目文件夹从不被触碰 |
| 孤立会话恢复（启动 / `session.appendMessage`，D318） | 保留现有的 JSONL 文件 | 重新插入缺失的 `sessions` 行，并依据该文件重建索引行；若文件也已不存在，追加操作会在现有 id 下插入一个占位行，使 outbox 能够排空 |

规则：回合开始前用户消息持久（fsync'd 文件行）；
assistant/tool 行在其结束事件时持久化；正在流式的助手回复另外至多每 1.5 秒
做一次检查点（D299），并且 `message_end` 的完成快照在 outbox 追加之前先做检查点
（D327），因此回合中途退出或崩溃最多丢失进行中回复的最后一个检查点
间隔，加上仍在运行的工具行。启动扫描把最终行从未落盘的残留检查点提升写入转录：
回合已完成则为 `complete`，否则为 `aborted` 回合下的 `aborted` 助手行。
`completed`/`error` 的 endTurn 不删除尚未索引的检查点。用户停止不动检查点，因为运行时自己的
中止最终行仍在路上，到达时会移除它。Electron 握手在冷启动 `session.get` 之前等待
outbox 排空。渲染器侧的停止绝不重写已有已开始回复的转录
（规格 01 §5.3）；它唯一的重写是撤销未应答提示，且从完整持久转录与实时行的合并
结果计算。
只有在追加成功后，检查点才会安装到实时运行时中；
因此 failed/crashed 检查点写入会留下先前的完整上下文或
先前的检查点具有权威性，而不是创建仅内存状态。
文件追加后索引提交失败时，转录文件仍是权威来源；后续重写，或携带过期 turn 引用的
未索引 outbox 消息重放，会修复其派生索引。重复 id 按 keep-last 规则去重。
该修复感知覆盖：已存 `Task` 行已携带被接受快照覆盖时，重放是旁侧证据，其结算可能只活在旁侧条目里，因此修复完全跳过转写行重写（那会遗忘该条目），只从有效行回填索引；无覆盖的行保留上文的重放修复。

渲染器打开一个会话时并不需要整个 JSONL 文件。它的 `session.get` 请求可以
指定一个从零开始、不含上界的 `messageBefore`，一个正数 `messageLimit`，以及
一个正数 `contentLimit`。host-core 只返回该消息窗口，并且只对派生出的
`UiMessage` 投影施加内容上限。完整转录在磁盘上仍然无损，sidecar 那条不设上限
的 `session.get` 路径保持不变，用于模型上下文、编辑、修订以及其他由主机拥有的
变更。渲染器以最新的窗口打开，并按需请求更旧的窗口；响应中的 `messageStart`
与 `hasMoreBefore` 字段就是它需要的全部分页状态。

有界窗口通过每个会话的**转录布局**提供：其中记录每条消息行与压缩行的字节
偏移量，以及记录这些偏移量时所对应的文件长度。提供窗口时直接定位到它的第一条
被选中的行，而不是解析它之前的全部历史，因此打开一个会话的开销与窗口大小成
正比，而不是与整段对话成正比。由此带来的影响：

- 该布局是派生数据，缓存在内存中，并通过扫描文件重建。`file_len` 是它的有效性
  凭据：转录在两次原子重写之间是只追加的，因此更长的文件从上一次的末尾继续
  扫描，而更短或被替换的文件则整体重新扫描。每条重写与删除路径也会丢弃缓存
  条目，因为一次重写可能落在完全相同的长度上。
- 撕裂的尾行（追加过程中崩溃）会同时被排除在偏移量和 `file_len` 之外，因此在
  写入方补全它之后，后续刷新会重新收录它。
- 行分类通过一次感知深度的扫描读取 `type` 判别字段，绝不把整行解析成值。只有
  **顶层**的 `type` 键决定行的种类：工具结果与检查点详情是开放式 JSON，可能
  嵌套一个自身带 `type` 的对象，而该 `type` 恰好是某个行种类的名字。每条新行都
  把 `type` 写在**最前面**，因此扫描通常在第一个键处就停止；在该顺序约定之前
  写入的行把它放在负载之后，由同一次扫描读取。
- 窗口偏移量是**物理消息行位置**，与布局所计数的是同一套空间。它们绝不会被
  钳制到会话索引计数器（`last_seq`）上，后者是去重后的逻辑计数：某条文件行的
  索引提交若从未落盘，会让该计数器永久落后于文件，而钳制到它会把最新的消息从
  尾部切掉。
- 无论取哪个窗口，压缩链始终整体返回，因为无论哪些消息可见，最新的检查点都
  决定着模型上下文。

重新生成或编辑重发通过**消息身份**而非计数来指明它的切点。渲染器持有的是一份
有界、去重、经过显示过滤的视图，因此其中的下标并不是转录中的位置；主机会用
自己的转录去解析被指名的消息，并在找不到该边界时拒绝，而不是在猜测的位置上
截断。

## 6. 性能说明

- 单写入者+WAL：读者永远不会阻塞；设计上没有锁争用。
- 所有时间戳 INTEGER Unix ms — 较小的行、整数比较、索引友好。
- 热门查询及其索引：
- 转录本加载 → `sessions/<id>.jsonl` 的一次连续读取（无 DB）
  - 会话列表 → `idx_sessions_updated`
  - 按项目分组 → `idx_sessions_project`
  - badges/cost 汇总 → `idx_turns_session`（每个会话的最新回合）
  - 按会话分类的工件 → PK；全球最近的工件 → `idx_artifacts_time`
  - 运行历史记录 → `idx_task_runs`
  - 审核 forensics/pruning → `idx_audit_session` / `idx_audit_ts`
  - 通知收件箱 → `idx_notifications_created`；未读 filter/count →
    `idx_notifications_unread`
- O(1) `seq` 分配；任何地方都没有 `MAX()+1` 扫描。
- 所有语句上的 `prepare_cached`；批量插入到一个 tx 中（导入，
  更换）。
- JSON 列在热路径上盲读（按原样发送到渲染器）；
  任何过滤或求和的内容都是按规则提升的列。

## 7. 版本控制、v7 重置和 v8 到 v23 迁移

- `PRAGMA user_version` 保留模式权限；未来的结构性变化
  再次添加有序的 Rust 迁移 fns，每个都在一个事务中，并带有一个
  `pi.sqlite.v<n>.bak` 在破坏性步骤之前进行复制。
- **v7 是一个中断重置 (D119)，而不是迁移。** 使用以下命令打开数据库
  `user_version` 1–6 WAL 检查点，将其重命名为 `pi.sqlite.v6.bak`
  （删除过时的 `sessions/<id>.jsonl`/`idx_sessions_updated` 同级文件），并引导一个新的 v7 文件。
  旧文件中的会话、提供程序和设置不会保留；
  存档仍保留以供手动恢复。所有 v7 之前的迁移代码
  （v1 `settings.sqlite` 导入，v2→v6 链）被删除。
- 全新安装直接运行完整的 v23 DDL。
- **架构 v15 是增量的。** 它增加 `turn_queue` 表及其两个索引（D386 / ADR 0213），使 Host
  拥有的回合队列在重启后存活；不改动任何已有行，迁移前保留 `pi.sqlite.v14.bak`。
- **架构 v16 是增量的。** 它增加会话协作 link 和投递表、生命周期索引，以及可为空的
  `turn_queue.session_message_id` 绑定（D409 / ADR 0239）。既有会话、回合、队列条目和
  插件数据保持有效。迁移前保留 `pi.sqlite.v15.bak`；启动恢复保留持久排队投递，但不会
- **架构 v17 是增量的。** 它增加可为空的 `providers.owner_plugin_id` 归属列及其部分索引
  （ADR 0259），从而把插件在 `contributes.providers` 中声明的 provider 行与用户创建的行区分开
  —— 所有 v17 之前的行保持 NULL 归属。该步骤之前保留 `pi.sqlite.v16.bak` 副本。
- **架构 v23 是增量的。** 它增加 `sessions.title_source`，并将现有占位标题归类为
  `default`；其余现有标题保持原样并归类为 `manual`。迁移前保留 v22 备份。
  v15→v16 会话协作步骤现在写入 `16`（它自己的版本）而不是最新的架构常量，
  因此 v15 文件可以在一次启动中走完两个步骤。
- **架构 v7 首先到达 v8，然后使用受保护的路径。** v7→v8
  迁移之后是相同的受保护的 v8→v15 迁移；架构-v9 和
  schema-v10 数据库采用相同的受保护路径并接收精确的可读数据
  破坏性工作之前的 `pi.sqlite.v9.bak` / `pi.sqlite.v10.bak`。
- **v8-to-v11 是就地事务迁移。** 在迁移之前，
  host-core 检查 WAL，然后创建精确的可读文件
  `pi.sqlite.v8.bak`；两者都发生在破坏性工作之前。一个原子内
  交易它：
  1. 验证每个 `sessions.mode` 值并将 `chat` 映射到 `plan`；
  2. 解析结构化应用程序设置值并映射其顶层
     `defaultMode: "chat"` 至 `"plan"`；
  3.解析每个定时任务的`config_json`并映射其顶层存储
     `mode: "chat"` 到 `"plan"`，保持嵌套扩展模式不变；
  4. preserves/migrates 现有 `plan_approvals` 表并添加其
     工件和执行 fields/indexes；
  5. 保留转录本、轮次、修订、项目、许可、赠款、
     提供商和计划任务历史记录；
  6. 将所有新模式值验证为 `plan | goal | agent`；和
  7. 验证 `defaultCommandShell` 作为已知的当前平台目录 ID，
     保留暂时不可用的有效ID以便正常运行
     Fallback可以选择第一个可用的shell；和
  8.添加`plan_approvals.kind`（`NOT NULL DEFAULT 'plan'`，对照
     `plan | goal`) 当该列不存在时，探测 `pragma_table_info`
首先是一个已经从当前 DDL 创建表的 v8 数据库
     没有被改变两次；根据定义，现有行是 Plan 合约，其中
     正是列默认值；和
  9. 仅在每次更改成功后才设置 `PRAGMA user_version = 11`。
  格式错误的应用程序设置值、格式错误的计划任务 `config_json`、
  会话或顶级计划模式无效、平台未知或错误
  `defaultCommandShell`、解析、约束或写入失败关闭失败，
  回滚事务，并保留迁移前架构
  权威；备份
  仍然可以恢复。
  旧版 `planApprovalPermissionMode` 已从应用设置 JSON 中删除
  迁移期间；所有不相关的设置保持不变。

- **架构 v14 是新增迁移。** 它增加可为空的 `sessions.deleted_at`、部分
  删除索引和 `session_import_origins`。现有会话保持活动状态且没有来源行。
  迁移使用同一个受保护事务，并在完整性检查通过前保留 v14 之前的备份。

`largePasteThreshold` 是应用设置 JSON 中的新增字段，而不是数据库 schema 字段。
主机读取设置时会将缺失、格式错误或超出范围的值规范化为 600，设置写入则验证
1–1,000,000 的整数范围。因此现有数据库会在读取时延迟获得默认值，不需要破坏性
迁移或第二个设置存储。

应用设置 JSON 可能仍包含旧版本写入的提示词增强键。为支持回退和降级，宿主保留这些值，
但不会再把它们作为有效偏好读取或写入。用户安装并授权独立的
`pi.prompt-enhancement` 插件时，Electron 会将有效旧值一次性复制到插件私有设置中
（见 `04-ux/12-prompt-enhancement.md`）。迁移标记也位于插件私有数据目录；宿主设置 schema 不变。
- Plan 和 Goal 工件永远不会根据转录内容重建。开
  启动,
  一笔交易标志着每笔 `pending` 批准和每笔 `queued` 或
  `running` `plan_approvals` 中的执行状态为 `interrupted`；关联的
  在 RPC 服务开始之前，运行回合标记为 `aborted`。待定
  会话仍处于合同模式并且已批准 queued/running
  会话仍为 Agent。之前没有批准回复或执行
  接受重新启动。
- 转录文件格式在会话中携带自己的 `schema` 字段
  标题行；未知的行类型会被跳过，因此文件格式会增加
  无需重置。

## 8. 保留和维护

-audit_log：在启动时修剪超过 90 天（可配置）的行；
  之后是 `incremental_vacuum`。
- task_runs：保留每个任务的最后 100 个（使用相同的引导通道进行修剪）。
- 通知：在每次插入后强制执行最新的 200 个全局上限
  引导作为防御性修复；否则，行将在重新启动后继续存在，直到清除，
  与会话一起修剪或级联删除。
- 转录文件：用户数据，从未修剪或清除 - 仅删除
  他们的会话（删除或计划运行的清理）。孤立文件（会话行
  消失，文件存在）被保留，而不是被垃圾收集：该文件是
  事实来源和未来的重新索引可以恢复它。
- 日志在文件层轮转（D082）；会话永远不会自动删除。
- 附件 GC（稍后）：扫描 `attachments/` 中未被任何引用的哈希值
  转录文件。

## 9. 可扩展性手册

| 需要 | 机制 | 迁移？ |
|---|---|---|
| 新的消息内容类型（引用、差异、语音） | 转录文件中的新块 `type` | 不 |
| 新的每个响应元数据 | 消息行中的 `meta` 键 | 不 |
| 新转录系类型 | 新的 JSONL `type`（读者跳过未知） | 不 |
| 新的配置域（MCP 服务器、内存） | `kv` 命名空间 | 不 |
| 新 provider/task 旋钮 | `config_json` 密钥 | 不 |
| 新模型能力 | `capabilities_json` 中的值 | 不 |
| 新 queryable/filterable 字段 | 晋升专栏 | 是（附加） |
| 具有关系的新实体（知识库、连接器） | 新表 | 是的 |

经验法则：files/JSON 适用于主机仅存储和发送的有效负载；
主机过滤、连接、求和或索引的任何内容的列。

## 10. 秘密规则（不变）

1.渲染器从不保守秘密
2. 操作系统 safeStorage 仍是目标主后端；实际交付的是加密文件后端（`file_fallback`），机器密钥与密文放在一起，设置中必须说明这一风险
3. SQLite 中不存在秘密值；仅 `secrets_meta` 记账
4. 导出的会话默认排除机密

## 11. 验收

1. 会话和转录本以相同的字节方式重新启动（块、用法、
   工具结果） — 内容从 `sessions/<id>.jsonl` 重新加载，没有
UI投影损失
2. 5k 消息会话的转录加载是一个连续的文件读取；不
   热路径上的消息内容 SQL
3.在运行回合中杀死-9：启动标记回合`aborted`，转录
   直到最后一个 fsync 消息行都完好无损；撕裂的尾线是
   读取时跳过
4. 在文件追加和索引提交之间杀死-9：消息仍然呈现
   重启后；搜索只会错过它，直到下一次转写重写或未索引重放修复回填（以该方式修复的 `Task` 结算索引其有效覆盖行，旁侧条目保持不变）为止
5. 打开 v7 之前的数据库将其存档为 `pi.sqlite.v6.bak` 并启动
   新鲜的 v7 文件；重新打开新文件就是简单的打开
6. 计划任务 CRUD + 运行历史记录仅通过主机 RPC 往返
7. FTS跨会话查找CJK和ASCII子串；删除会话
   删除其索引条目和两个会话文件
8. 插件卸载在一条语句中清除 `kv(plugin:<id>)`
9. 重置侧边栏首选项不会更改 `projects`、`sessions` 或
   转录本数据；保留的路径和组织选择在正常情况下生存
   当首选项可用时渲染器重新启动
10. 会话 A 的工具调用会解析 A 的持久项目根，即使在
    可见工作区切换到项目 B
11.会话的思维水平在重新启动后仍然存在
12.辅助思维阻止往返，独立于最终答案文本；
    派生搜索文本排除思考内容
13. 重新生成的助手变体在重新启动后仍然有效
    `sessions/<id>.revisions.jsonl`；实时 root 用户会重新加载
`revisionCount` / `activeRevision`，寻呼机可以恢复任何存档
    分支，并且切换分支永远不会重写修订文件
14. 完成和失败的回合自动创建一个持久通知；
    重复的终端更新不会重复它，中止的轮次不会创建任何内容，
    最新的 200 上限在重启后仍然存在
15.通知list/unread、标记已读、标记所有读、清除和会话
    级联删除使用记录的 indexes/transactions 而不进行更改
    转动或转录数据
16. Schema v7 首先到达 v8，然后使用受保护的 v8→v11 路径。的
    v8→v11 迁移是一个带有 WAL 检查点和精确的原子事务
    在进行破坏性工作之前可读 `pi.sqlite.v8.bak`；架构 v9 和 v10
    接收 `pi.sqlite.v9.bak` / `pi.sqlite.v10.bak`。持续会话，
    应用程序默认值和预定的 `chat`
    值映射到 `plan`、sessions/transcripts 和 `plan_approvals` 工件/
    执行字段保留，`plan_approvals.kind` 添加到现有行
    默认为 `plan`，并且应用程序 settings/scheduled 配置格式错误，
    无效的模式或无效的默认 shell 无法通过预迁移关闭
    模式完好无损
17. SubmitPlan 和 SubmitGoal 将精确的 Markdown 字节写入唯一的
    `.pi/plan/*.md` 或 `.pi/goal/*.md` 文件
    具有 SHA-256 和大小； title/question 保持结构化并重新加载渲染器
    仅保留待处理行和原始绝对截止日期
18.全流程重启标志着pending/queued/running审批行中断，
    中止关联的回合，不执行重播，将待处理的会话保留在其
合约模式，
    保留已批准的中断会话 Agent，并拒绝过时的响应
19. 计划的或无人值守的 Plan **或 Goal** 运行在 provider/artifact/ 之前失败
    使用 `PLAN_REQUIRES_INTERACTIVE_SESSION` 进行队列工作；无背景路径
    自动批准任一类型
20. 架构 v14 插件导入使用主机生成的会话 id；每个会话一个来源行；以
    `(pluginId, source, externalId)` 幂等；除非显式提供宿主创建的
    `projectId`，否则不绑定项目或模型；读取和变更按所有权限制，并支持先
    trash、后 purge。
21. 架构 v16 协作行在重试时保留源/目标 Session ID 和幂等性，将投递绑定到
    实际目标回合，持久化转录来源，不创建重复完成回调，执行权限上限和跳数限制，
    在重启后保留排队工作但不重放，并在取消时保留目标会话。
## 当前回合补充指令的转录位置预留

已接收的补充输入通过 Electron 现有消息 outbox 写入，带有 `meta.steering: true`，
并以 `UiMessage.steering` 往返传递。即使渲染器重载丢失提交状态，Smart Stop 仍保留
该输入。如果助手仍在流式回复，先加入其临时快照，为回复预留位于新用户行之前的位置。
主机保存临时行和进行中检查点，也保存空预留行，以便崩溃恢复将其落定。
只要索引中的助手仍为 `status: streaming`，后续流式检查点就仍然有效。

`session.appendMessage` 对已完成消息保持幂等重放，仅允许同一会话和消息 id 的
终态助手替换索引中的流式助手。更新仅涉及该转录行和搜索文本，保留顺序、所属回合及
其他所有行。迟到的部分快照和重复终态快照不能覆盖已落定结果。恢复时在原位置应用
最新检查点。如果主机调用尚未完成时出现更新的追加快照，outbox 同样保留该快照。
可选 `turnId` 仅在对应 turn 存在且属于目标会话时保留；缺失或跨会话时记录警告并省略，
不因此拒绝消息。旧版失败追加若已写入 JSONL，重放会更新同 id 行，并按去重后的转录顺序
重建索引，不再追加副本。若 `messages.id` 已属于另一会话，主机在写 JSONL 前改写为
`{sessionId}:{id}`；重放原始 id 对该改写行无操作。outbox 将
`UNIQUE constraint failed: messages.id` 当作确认并继续排空（D444）。带
`PERMISSION_DENIED:` 前缀的永久拒绝同样丢弃该行以便 FIFO 继续；
`PLUGIN_PERMISSION_DENIED` 和其他宿主失败在其重试额度内仍暂停（D597）。无法归类的失败在同
一 Host 代内按有界退避重试（5 秒起、翻倍、上限 60 秒），连续五次失败后写入
`session-message-outbox.dead-letter.json`（保留载荷、sessionId、隔离时间与宿主错误，最多
保留最新 256 条，超出丢最旧），随后继续排空，因此单个无法归类的队头不会饿死所有会话的
写入（D656）；Host 重启属于新代，会立即重试该队头。隔离条目不会自动重放，
`session.delete` 会连同该会话的隔离条目一起删除。1024 条上限在尝试 flush 后仍满时，
enqueue 会记录被拒 key/session 并 reject，不会谎报已入队；通用外键错误不会被当作确认。
向已认领的协作投递回合做 steering 是额外的人类输入：必须指向该投递的会话，
不受投递内容/附件契约约束，不继承投递来源，并清掉客户端带来的
`session_message`。无需存储架构迁移。

### Provider display order

`kv(ns="app", key="providers.order")` stores an ordered array of provider IDs.
Host-core owns updates through `providers.reorder`; missing metadata preserves
creation order, new IDs follow saved IDs, and deleted IDs are ignored. This
preference does not rewrite provider configuration or require a schema migration.

### 定时任务日历配置来源

可选的 `config_json.calendarConfigured` 布尔值独立记录明确的日历配置意图，
不与 Hourly 间隔内部需要的 schedule 对象混用。旧版 Daily／Weekly 行只要保存了
schedule 就推断为日历配置；旧版 Hourly 行保留字段，但转换时需要明确确认日历时间。
已知意图在周期切换和数据库重开后仍然保留。该新增 JSON 字段不需要表或 schema
版本迁移；旧版本会忽略它，也无法执行新的转换保护。


## Physical operation usage ledger

Optional operation ID, origin, physical account/model and cost status augment
existing message/turn usage. `session.recordUsage` merges identities into the
existing turn `usage_json`; no schema migration or historical rewrite is needed.
Identified records are idempotent across event replay, outbox retries, tool results
and parent/subagent rollups. Legacy token-only rows remain readable and additive.
An unknown price is distinct from a known zero price; partial known costs remain
on the individual operations. Late usage targets its captured turn and does not
revive it or debit the currently active turn. Immediate nested parent and owning
Task remain separate optional transcript/event fields.
