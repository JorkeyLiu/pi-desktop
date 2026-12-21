# 有界嵌套委托 — 生产路径 E2E 场景（ADR 0353）

> **翻译说明：** 本页是与 [英文源规格](/spec/03-runtime/23-nested-delegation-e2e) 一一对应的机器辅助翻译。代码、协议字段和标识符保持原文；如翻译与英文源事实有歧义，以英文版本为准。

确定性场景以真正证明每项行为的最低层级覆盖有界嵌套委托，不为每个单元运行 Electron。生产路径套件（`pnpm test:e2e:nested-delegation`、`scripts/e2e-nested-delegation.mjs`）驱动真实构建的 `DesktopAgentRuntime` 及其真实 `Task`/`TaskWait`/`TaskList`/`TaskStop`/`TaskSteer` 工具面，对接确定性回环脚本化模型（`scripts/e2e/nested-delegation-model.mjs`）；只有模型服务是脚本化的。没有伪造的 `SubagentRun` 队列、没有用户应用、没有真实 provider 或付费 API，也没有 `verify:ui:*`。工具副作用是 throwaway git 项目中的真实文件写入；host worktree 阶段（S11）在存在本源码树构建的二进制时，使用真实 host-core 经 NDJSON 提供真实 SQLite 与 git worktree。

**测试装配与内置目录。** 产品只内置一个子代理（`general`）和一个主代理（`default`），没有内置的 `nexus`/`main` 预设。本套件场景标签中的 `Main` 指根会话，`Nexus` 是仅供测试的委派定义角色名：脚本以 `source: "user"`、`canDelegate: true` 通过运行时/启动装配接点注入，相当于用户自己在全局级定义的委派子代理文档（既有用户文档加载机制见 `subagent-definitions.test.ts`）。它们不依赖任何产品内置 `nexus`，也不为通过测试新增内置目录项；用户自己的（如 `~/.agents/subagents` 中）委派子代理走相同的深度、报告与权限链路。

证据层级必须区分，不能互相替代。**Level 1**（`test:e2e:nested-delegation`，场景 S1–S11）针对*fixture host 边界*驱动真实 runtime：其 `tools.execute` stub 镜像 host 权限范围契约，但不是真实 Host 进程，因此 Level 1 不是完整的跨进程 E2E。**Level 2**（`pnpm test:e2e:nested-delegation:fullstack`、`scripts/e2e-nested-delegation-fullstack.mjs`，场景 F1–F4）跨越真实 host-core NDJSON/SQLite 边界进入真实 sidecar/runtime，只有模型传输与启动配置是 fixture。Level 1 的 PASS 不能替代同一行为的 Level 2 结果。

受测的已接受语义（ADR 0353）：一条稳定的 `delegateSessionId` 链加每次启动一个 `delegationId` run；统一的上下文/权限上限（子级永不超过调用方权限）；显式 `TaskWait` 与隐式收尾都让所属父模型恰好消费一次每个子报告；用户在已完成祖先之下恢复 leaf 时独立运行——保留逻辑父上下文与权限，且永不自动唤醒 Main 或 Nexus；并发上限跨层级全局共享；wait/list/stop/steer 作用域仅限直接子级；停止会级联；host 在现有的 `worktree.delegate.create`/`worktree.delegate.settle` RPC 之后记录持久化的已验证合并谱系，不盲目回退到会话根；subagent 页签恢复共享 Composer（图片选择/粘贴/预览、IME、自动高度、发送/停止），steer/continue 带 `attachments?: AgentPromptAttachment[]` 并由 `expectedTurnId` 守卫。本套件不要求任何不支持的主模型选择器/队列界面。

## 生产路径场景

| # | 场景 | 证明（验收） |
|---|---|---|
| S1 | 基础 Main→leaf，显式 `TaskWait` | 普通单边流程不变；报告到达后续 Main 模型请求（C） |
| S2 | Main→Nexus→两个 leaf 分支，显式等待 | 合成报告的唯一标记出现在真实 Main 请求中；leaf 报告留在 Nexus；Nexus 有委托工具、leaf 没有（C、E） |
| S3 | Nexus 不调用 `TaskWait` 即结束本轮；其后 leaf 结算 | 隐式收尾重新进入 Nexus；Main 消费合成报告，永不消费初步文本（C） |
| S4 | 嵌套 leaf 调用 `ReadParentConversation` | 仅直接父级（Nexus）上下文——Nexus 标记存在、根专属标记缺失（C） |
| S5 | leaf 在 Nexus 下运行时根调用 `TaskList` | 直接子级作用域/跨分支拒绝：根列表只列 Nexus，永不列 leaf id（C、E） |
| S6 | leaf 仍在执行时根停止 Nexus | 级联结算整条链；`executingDelegationIds` 为空、无孤儿（C、H） |
| S7 | Nexus 生成 10 个被挂起的 leaf，再生成第 11 个 | 全局上限以编码消息拒绝额外启动；释放后无死锁（E、H） |
| S8 | 会话 `ask`、Nexus 权限省略（继承）、leaf 定义显式 `auto`；leaf 新鲜写入与直接恢复后写入 | 被审计的确切条件：有效范围在两条路径上都必须把 leaf 限制在 `ask`——host 边界拒绝且无文件落盘。（前置条件对照、不是审计条件：Nexus 显式 `ask`——S8-control，场景 id `S8-control`）（E、安全） |
| S9 | 对运行中的嵌套 leaf 做用户 steer，结算后做用户 continue | 过期的 `expectedTurnId` 被拒绝；steer/resume 按 `messageId` 幂等；steer 文本被 leaf 消费；已完成 leaf 的恢复独立运行且不自动唤醒 Main/Nexus（C、D） |
| S10 | 销毁一个有 leaf 在途的 runtime，再用其历史重新打开 | 重启：中断的工作按 `[]` 式历史恢复——无幽灵 worker 运行、无 executing id、恢复后的 `TaskList` 如实陈述；无父字段的遗留行按根属恢复（F） |
| S11 | 真实 host：隔离会话、Nexus delegate worktree、其下的 leaf delegate worktree | leaf 先合并进所属 worktree，owner 再合并到会话根；父级清理后 leaf 续跑或遵循已验证谱系或 fail-closed——永不盲目回退到根（D、F） |

Fullstack（Level 2）场景——相同脚本化模型，真实 Host/sidecar：

| # | 场景 | 证明（验收） |
|---|---|---|
| F1 | 跨真实 Host 边界的隐式收尾（cf. S3） | Main 在真实 Main 模型请求中消费 Nexus 合成报告（不是初步文本），且 leaf `Write` 经真实 host 文件系统落盘（C） |
| F2 | 会话 `ask`、Nexus 权限省略、leaf 显式 `auto`；新鲜写入与直接恢复写入（cf. S8） | 真实 Host 发起提示（`permissions.pending`/`permissions.request`）；经 `permissions.resolve` 拒绝后两条路径都不落文件——Host 权限边界上的真实批准/拒绝（E、安全） |
| F3 | 完整运行后真实 Host 重启（同一 SQLite 数据目录）+ 全新 sidecar，再直接恢复 leaf（cf. S9+S10） | 父级清理后的续跑经重启后的 Host 独立恢复；不自动唤醒 Main；持久化 SQLite 历史完整（C、D、F） |
| F4 | 会话 `auto`：新鲜 leaf `auto` 写入落盘，随后会话收紧为 `ask` 并直接恢复 leaf（不经根 prompt）（cf. F2） | 收紧在真实 Host 上限制已生成的 leaf：恢复写入被提示并拒绝、无文件、不自动唤醒 Main（E、安全） |

## 代表性用户路径（复用，不增殖）

1. **并行调查**——S2（加 S5 作用域）：Main 经 Nexus 向分支 leaf 扇出并合成；另见现有的 `pnpm test:e2e:subagents` ReadParentConversation 变体。
2. **带 worktree 的代码变更/纠正**——S11（host 合并谱系）加会话级旅程的 `pnpm test:e2e:worktree-live`；S8/F2 覆盖被权限限制的纠正路径。
3. **重启后次日独立续跑**——S10（无幽灵的恢复）接着 S9 中空闲祖先之下的已完成 leaf 恢复。

恢复后的 Composer 与 direct-input IPC 的 Electron/renderer 跨进程证据留在 renderer 的隔离测试环境（`scripts/e2e/subagent-direct-input*`，归 renderer 专家所有）；本套件不重复它。

## 低层覆盖映射（A–H）

| 验收 | 嵌套委托下由何证明 |
|---|---|
| A. 应用启动 | `pnpm test:e2e:boot`（界面不变；嵌套委托不新增启动路径） |
| B. 模型配置 | 无新模型界面：定义沿用现有目录（`packages/shared/src/subagent-definition.test.ts`、`nested-delegation.test.ts`）；主模型选择器/队列明确不要求 |
| C. 会话与流式聊天 | 上述 S1–S6、S9；`packages/agent-runtime/src/runtime.test.ts` 的 "bounded nested delegation (ADR 0353)" 与 `delegation-recovery.test.ts` 在单元层证明链接、作用域、级联与恢复 |
| D. 工作区 | S11 host 阶段；`crates/host-core/src/session_worktrees/delegate/tests.rs`（真实 git worktree、向 owner 合并、缺失 owner 时 fail-closed） |
| E. 工具与权限 | S7 上限、S8 确切条件 ask 上限（S8-control 是显式 ask 前置对照）、F2 在新鲜与恢复 leaf 上的真实 Host 提示/拒绝；`nested-delegation.test.ts` 中的 shared 权限钳制测试 |
| F. 持久化 | S10 重启恢复；`delegation-recovery.test.ts` 的历史 `TaskList`/`TaskWait` 读取；S11 中的 host delegate 谱系行 |
| G. 插件系统 | 界面不变；无嵌套委托场景（插件不能加入委托链） |
| H. 诊断 | S6/S7 的无死锁与无孤儿断言；编码工具错误记录在场景输出中 |

## 证据记录

### 基线运行 — 未完成源码，不是交付门禁（2026-12-21）

- 被测源码：worktree `nested-delegation-convergence` @ `fd87aba32`（构建为该树自带的 `packages/agent-runtime/dist`）。
- 基线（Base）：`fd87aba32`。
- 套件：`PI_NESTED_DELEGATION_ONLY=<id> node scripts/e2e-nested-delegation.mjs` 逐场景运行（各专家当时仍在并行修改 runtime/Host/renderer，故未在稳定源码上把全套件作为一次门禁运行）。
- 环境：本地开发机（macOS）；仅回环脚本化模型；每场景一个 throwaway git 项目；无用户 Desktop、无付费 API、无 `verify:ui:*`。
- 结果：
  - PASS：S1、S2（两项检查）、S4、S5、S6、S7、S8-control（仅显式 Nexus `ask` 前置对照——此 PASS 不覆盖被审计条件）、S10 无幽灵执行检查、S9 陈旧守卫接受半边（S1/S2 在下述 S8 改写后复查仍 PASS）。
  - FAIL（确切条件基线，2026-12-21 在同一编译出的 `fd87aba32` dist 上记录）：S8 会话 `ask`/Nexus 权限省略/leaf `auto`——runtime 在新鲜与直接恢复的 leaf `Write` 上都发送了 `permissionScope: "auto"`（`writeScopes=auto,auto`），两文件都落盘、均未被拒绝。这是 Level 1 上复现的被审计缺陷；须由所属 runtime/Host 层对会话模式钳制范围（或让会话模式到达 runtime），而不是 fixture。
  - NOT RUN：F1–F3 fullstack——本源码树没有构建出的 host-core 二进制，`test:e2e:nested-delegation:fullstack` 退出 NOT RUN。在任何 fullstack 主张之前必须对同源二进制运行；不得静默替换为不同源二进制。
  - FAIL（待所属层修复的基线缺陷，此处不予迁就）：S3 隐式收尾——prompt 超时（本源码上 Nexus 的初步返回不重新进入并合成）；S9 steer 文本从未出现在 leaf 的模型请求中，且已完成 leaf 的 `continueSubagent` 被接受却在 10 秒内没有产生恢复的 worker 运行；S10 恢复的 `TaskList` 对包含中断委托的历史回答 "No subagents have been started in this session"。
  - NOT RUN：S11——本 worktree 在 `fd87aba32` 没有 host-core 二进制（`target/debug/pi-desktop-host-core` 缺失；未用主检出目录的不同源二进制替代）。同时期的替代验证：上述 Rust delegate worktree 测试。剩余风险：NDJSON/SQLite 合并谱系行为在 S11 对同源二进制运行之前未经端到端证明。
- 更早的 ADR 0353 检查点证据（2026-12-21，基线 `59c183146`：`test:e2e:subagents` 70/70、`test:e2e:send-now-subagents` PASS、IPC 门禁测试 7/7）仍记录在该源码的 git 历史中；不转移到本树。

### 最终源码门禁 — PASS（2026-12-21）

- 被测源码：worktree 分支 `jorkey/refactor/nested-delegation-convergence` @ `fd87aba3257a37a3a57802a0c5ca30a90e151e37` 加未提交的收敛变更。组合源码清单（apps/packages/crates/scripts 加根配置；docs 自我排除）sha256 `a71a39cd6a6e1e20eb8ff702bb5c914450ea056507c204e6b75a0f52c6dd30e3`（2822 文件）。与 stage-1 清单（`bc4a20ed0180e5f57c6c452577c31bc346901830ad8caaad29393cb7825a634e`，其上 build/typecheck/lint/diff-check 为绿）仅在 `scripts/e2e-nested-delegation-fullstack.mjs`（harness 持久化接线，见下）不同；生产源码不变——仅生产部分的组合哈希 `aed2a37b079c84a8e9b8e42759150b8b575624cb1bae409f8f9c09ea61166a32` 在两份清单中相同，只有 harness 脚本不同，故全代码哈希不同（即上）。
- 基线（Base）：`fd87aba3257a37a3a57802a0c5ca30a90e151e37`。
- 套件与结果（在被测源码上顺序运行）：
  - `pnpm test:e2e:nested-delegation`——**18/18 PASS**（S1–S11 含 S8-control；确切条件 S8 把新鲜与直接恢复的 leaf 写入限制在 `ask,ask` 且无文件；S10 恢复了中断的 `TaskList`；S11 在哈希固定的 Host 二进制上谱系保持续跑与 owner-tip 合并回退）。
  - `pnpm test:e2e:nested-delegation:fullstack`——**14/14 PASS**（F1 经真实 Host/sidecar 路径由 Main 消费一次隐式收尾；F2 在新鲜与直接恢复的 leaf 写入上 Host `ask` 提示并拒绝、无文件；F3 重启后独立 leaf 恢复——Day-2 `ReadParentConversation` 携带 Nexus 标记/历史且永不携带根专属标记，Main/Nexus 请求计数不变、无关提交完整；F4 新鲜 leaf `auto` 写入在会话 `auto` 下无提示落盘，随后收紧后的恢复在真实 Host 被提示并拒绝、无文件）。
  - `pnpm test:e2e:subagents`——**71/71 PASS**。
  - `pnpm test:e2e:send-now-subagents`——**PASS**（两个场景）。
  - `node scripts/e2e-subagent-parent-error.mjs`——**ok**（error、abort、stop、direct 四种模式各恢复 2/2 delegate，0 拒绝）。
  - 工作区门禁（在同一被测源码上由协调者运行、此处记录、不在本 E2E 门禁内重跑）：全部 12 个包——agent-runtime 2124 通过、shared 1606 通过、Host Rust 1203 通过 / 6 忽略；desktop 5394 中 5381 通过 / 11 失败 / 2 跳过，11 个失败被分类为已知基线（known-baseline）。因此 desktop 套件并非全绿，本记录不主张整个仓库可交付。渲染后的 Electron 共享 Composer 用户路径被明确重跑为绿色（1/1）。
- 环境：macOS 开发机；由本源码树构建的 host 二进制（`target/debug/pi-desktop-host-core`，sha256 `eb41cbefec693cdae9b754bbf583434f762b0b82f466f93a343916b5b9aedbc9`，Host schema v26）；仅回环脚本化模型；系统临时目录下的 throwaway HOME/data/git；无用户 Desktop、profile 或付费 API；无 `verify:ui:*`。
- 受测的权限播种：Level-1 S8 经新的 `sessionPermissionScope` 启动选项传入实际会话模式；fullstack F2/F4 读取持久化的 Host 会话 `permissionMode`（`session.get`）并在启动时提供恰好验证过的该值，与生产启动一致。有效范围取会话种子、逻辑父链上限、调用方与定义中的最严者，新鲜生成与恢复皆然。
- 基线 → 绿色：上文 `fd87aba32` 基线失败（S3、S9、S10 与确切条件 S8 的 `auto,auto`）在本源码上全部转绿。中间的临时红色均已解决并被取代：sidecar/Electron 懒 continue 启动已落地（取代先前的 "No active runtime" F3 红；没有加入 prompt/预启动变通）；随后的 F3 `DELEGATION_NOT_FOUND` 是 harness 持久化缺口——fixture 只经 bridge 摄入事件、从未运行生产 `persistAgentEvent`，故没有 `Task` 行到达 Host SQLite 供重启后的 runtime 重建链——已仅在脚本层修复，方法是镜像 Main 的真实 `PersistenceOutbox` + `createEventPersistence` 接线（先前 F4 fresh-`auto` 异常同为 fixture 脚本切换同步竞态，以阶段同步等待修复；两处修复均未弱化断言）。
- 本记录范围：上述五套 E2E 在本门禁内对被测源码运行；工作区/包门禁是上文记录的协调者运行结果，不在此重跑。本门禁内未运行 `verify:ui:*`。
- 已知残余兼容性：schema-v26 无委托谱系的遗留 transcript 行重建不出链，故继续这类委托会 fail-closed 被拒绝（`DELEGATION_NOT_FOUND`）——永不盲目回退到会话根（cf. S11 父级清理后的 fail-closed 检查）。恢复的父上下文有意有界：`ReadParentConversation` 返回分页的、纯数据的父窗口，不是完整 transcript。
