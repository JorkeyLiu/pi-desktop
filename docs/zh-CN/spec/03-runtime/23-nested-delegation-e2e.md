# 嵌套委托 — 生产路径 E2E 场景（ADR 0353 机制；ADR 0354 组织）

> **翻译说明：** 本页是与 [英文源规格](/spec/03-runtime/23-nested-delegation-e2e) 一一对应的机器辅助翻译。代码、协议字段和标识符保持原文；如翻译与英文源事实有歧义，以英文版本为准。

确定性场景以真正证明每项行为的最低层级覆盖嵌套委托，不为每个单元运行 Electron。生产路径套件（`pnpm test:e2e:nested-delegation`、`scripts/e2e-nested-delegation.mjs`）驱动真实构建的 `DesktopAgentRuntime` 及其真实 `Task`/`TaskWait`/`TaskList`/`TaskStop`/`TaskSteer` 工具面，对接确定性回环脚本化模型（`scripts/e2e/nested-delegation-model.mjs`）；只有模型服务是脚本化的。没有伪造的 `SubagentRun` 队列、没有用户应用、没有真实 provider 或付费 API，也没有 `verify:ui:*`。工具副作用是 throwaway git 项目中的真实文件写入；host worktree 阶段（S11）在存在本源码树构建的二进制时，使用真实 host-core 经 NDJSON 提供真实 SQLite 与 git worktree。

**受测组织合同（ADR 0354）。** 委托资格源自全局单父 `AgentOrganization` 森林：调用方只能委托给当前项目启用集合中可达的严格后代，且遍历永不穿透缺失或被禁用的中间节点。没有数字深度上限，也没有仅 leaf 的层级；权限对每个执行中的 agent 都取环境会话的有效值。用户可以根启动任何已启用的 agent。下文记录的证据产生于更早的 ADR 0353 有界模型，只对它运行过的代码成立；不为统一合同重新主张。在 ADR 0354 下，专用产品 E2E 此后已运行并记录（run16，2026-12-22：`scripts/e2e-agent-organization-product.mjs`，11/11 PASS）——被测源码、环境与逐项证据指针见 `docs/spec/03-runtime/24-agent-organization-acceptance.md` 的 E2E 节（深于两条边的链与并发上限依据同一文档点名的单元/运行时集成证据，而非产品运行）。下文历史证据与免责声明原样保留。

**测试装配与随附目录。** PI-Desktop 只内置 `default` 与 `general` 两个定义，随附组织为 `general -> default`；没有随附的内置 `nexus`/`main` 预设。本套件场景标签中的 `Main` 指根会话，`Nexus` 是仅供测试的协调者角色名：它通过被放到组织中、位于 leaf 之上而成为可委托者（不是由任何定义标志——定义不携带委托 opt-in）。它们从不依赖随附的内置 `nexus`，也不为让测试通过而新增产品目录项。当真实的用户自有协调者（无论名称）驱动这条链时，相同的组织派生报告与权限行为同样适用。本套件早期运行曾通过运行时/启动装配接缝注入仅供测试的定义；那段注入细节属于历史，不是现行合同。

证据层级必须区分，不能互相混同。**Level 1**（`test:e2e:nested-delegation`，场景 S1–S11）针对*fixture host 边界*驱动真实 runtime：其 `tools.execute` stub 镜像 host 权限范围合同，但不是真实 Host 进程。**Level 2**（`pnpm test:e2e:nested-delegation:fullstack`、`scripts/e2e-nested-delegation-fullstack.mjs`，场景 F1–F10）跨越真实 host-core NDJSON/SQLite 边界，经生产 `@pi-desktop/host-runtime` 传输（`HostProcess` + `AgentSidecar`，绑定在一条记录链路上，该链路对 sidecar 代理的精确 host 方法断言）进入真实 sidecar/runtime，只有模型传输与启动配置是 fixture。本套件中 Level 1 的 PASS 永不能替代同一行为的 Level 2 结果。

受测的已接受执行机制（ADR 0353，未被 ADR 0354 改变）：一条稳定的 `delegateSessionId` 链加每次启动一个 `delegationId` run；统一上下文上限与对每个执行中 agent 的会话有效权限值；显式 `TaskWait` 与隐式收尾都让所属父模型恰好消费一次每个子报告；用户在已完成祖先之下恢复 leaf 时独立运行——保留逻辑父上下文与权限，且永不自动唤醒 Main 或 Nexus；并发上限跨层级全局共享；wait/list/stop/steer 作用域仅限直接子级；停止会级联；host 在现有的 `worktree.delegate.create`/`worktree.delegate.settle` RPC 之后记录持久化的已验证合并谱系，不盲目回退到会话根；subagent 页签恢复共享 Composer（图片选择/粘贴/预览、IME、自动高度、发送/停止），steer/continue 带 `attachments?: AgentPromptAttachment[]` 并由 `expectedTurnId` 守卫。本套件不要求任何不支持的主模型选择器/队列界面。

## 生产路径场景
> **关于逐定义权限行（S8、F2、F5–F8、F11，以及引用它们的验收 E 行与最终验证表述）的说明：** 这些行记录的是 ADR 0353 时期的证据。它们的前提——定义（或省略的定义权限）附加一个权限范围、再由会话模式上限钳制——已被 ADR 0354 取代：定义不携带 `permission` 字段，权限只源自 ADE 环境对每个执行中 agent 的有效会话值。记录的结局原样保留，只作为它们本来的历史证据；不重新主张为统一权限语义的证明，统一权限语义由 `24-agent-organization-acceptance.md` 记录的 ADR 0354 验收工作覆盖（产品 E2E run16，2026-12-22，加其中点名的单元/运行时集成证据）。

| # | 场景 | 证明（验收） |
|---|----------|---------------------|
| S1 | 基础 Main→leaf，显式 `TaskWait` | 普通单边流程不变；报告到达后续 Main 模型请求（C） |
| S2 | Main→Nexus→两个 leaf 分支，显式等待 | 合成报告的唯一标记出现在真实 Main 请求中；leaf 报告留在 Nexus；Nexus 有委托工具、leaf 没有（C、E） |
| S3 | Nexus 不调用 `TaskWait` 即结束本轮；其后 leaf 结算 | 隐式收尾重新进入 Nexus；Main 消费合成报告，永不消费初步文本（C） |
| S4 | 嵌套 leaf 调用 `ReadParentConversation` | 仅直接父级（Nexus）上下文——Nexus 标记存在、根专属标记缺失（C） |
| S5 | leaf 在 Nexus 下运行时根调用 `TaskList` | 直接子级作用域/跨分支拒绝：根列表只列 Nexus，永不列 leaf id（C、E） |
| S6 | leaf 仍在执行时根停止 Nexus | 级联结算整条链；`executingDelegationIds` 为空、无孤儿（C、H） |
| S7 | Nexus 逐轮启动被挂起的 leaf 直到 working 上限将满，再启动一个 | Working-slot 上限（ADR 0354，`agent-organization.ts` 的 `recordHoldsWorkingSlot`/`tryAdmitWorkingSpawn`）：只有 working 运行占槽位（10），等待直接子级的协调者不占槽位，因此第 11 次 working 启动以上限消息带内拒绝、不启动 worker 且不死锁（E、H） |
| S8 | 会话 `ask`、Nexus 权限省略（继承）、leaf 定义显式 `auto`；leaf 新鲜写入与直接恢复后写入 | 被审计的确切条件：有效范围在两条路径上都必须把 leaf 限制在 `ask`——host 边界拒绝且无文件落盘。（前置条件对照、不是审计条件：Nexus 显式 `ask`——S8-control，场景 id `S8-control`）（E、安全） |
| S9 | 对运行中的嵌套 leaf 做用户 steer，结算后做用户 continue | 过期的 `expectedTurnId` 被拒绝；steer/resume 按 `messageId` 幂等；steer 文本被 leaf 消费；已完成 leaf 的恢复独立运行且不自动唤醒 Main/Nexus（C、D） |
| S10 | 销毁一个有 leaf 在途的 runtime，再用其历史重新打开 | 重启：中断的工作按 `[]` 式历史恢复——无幽灵 worker 运行、无 executing id、恢复后的 `TaskList` 如实陈述；无父字段的遗留行按根属恢复（F） |
| S11 (F16-DEEP-LINEAGE-E2E) | 真实 host（仅 Host 直连 NDJSON/SQLite/git 证据——不是运行时全链主张；运行时深链是 F12）：隔离会话、六边 owner 链接委托链 L1..L6 各自写入自己的文件，随后在会话根上直接做一次结算后的无关提交 | 每一层都以 merge=true 逐步结算进其 owner（L6→L5→…→L1→会话根），六个文件全在会话根；按原 `delegationId` 复活最深层时从当前会话 tip 分叉（无关提交 + 六个文件齐在，永不取陈旧 tip）；复活的工作合并回来时每个文件完好且无残留 delegate worktree/分支（D、F） |
| S14 (F13-PARALLEL-COORDINATORS) | 同一协调者定义的两个实例在根下并行、各分发自己的 leaf，外加根直连的独立 Auditor 分支；门禁强制 B 先于 A 完成；实例 A 经显式 `TaskWait` 消费 leaf A1、结束本轮后隐式消费 leaf A2 | 乱序完成顺序由门禁强制并记录（B1→SYNTH-B→A1→A2→SYNTH-A）；根恰好收获每个协调者合成与 auditor 报告各一次（按投递记录，不是原始文本计数）；A2 脚本化的工具失败（写入缺失目录）由其自身协调者消费并在其合成中转述；兄弟哨兵永不串扰（根处无 leaf 哨兵、协调者处无跨分支/auditor 泄漏）（C、E） |
| S15 (F15-STOP-REPORT-RESUME-GUARDS) | Nexus 对其被挂起的 leaf 调用 `TaskStop`；随后在全新目录快照与重建历史中禁用/再启用 leaf 定义（S10 重启接缝）；随后同一 `messageId` 被续跑两次 | (a) 恰好一条收获的 `TaskStop` 工具结果条目到达协调者、零条到达根（没有 `TaskStop` 条目、没有带 leaf id 的 `Task`/`TaskWait` 条目），父级空闲时无重复唤醒；隐式子报告文本标准由单元测试覆盖，不由本计数覆盖；(b) 定义被禁用时：`continueSubagent` 以 disabled 拒绝且零 worker 模型请求，重新启用后接受并恰好运行 leaf 一次；(c) 同 `messageId` 重试×2 恰好再运行 leaf 一次（强计数；S9 的遗留弱界不变）（C、D） |
| S16 (F17-ROOT-MAXTOKENS-WIRE) | 根定义经 fixture 目录在 Responses 适配器上声明 `maxTokens=1234`；对照根不声明 | 回环记录器下的线级证据：每个根请求都带 `max_output_tokens=1234`；未声明的对照保持通用目录默认值 `8192`（与 `root-definition-max-tokens.test.ts` 互补）（B） |
| S17（草案——场景已记录，未运行；不主张任何结果） | 父链恢复到更新的运行之后的用户续跑；以及父运行在预留时仍运行中的用户续跑（仅新数据） | Nexus 运行 1 分发 leaf L 的第 1 段并结算；Nexus 恢复为运行 2 并结算且未触碰 L；用户续跑 L：新段的记录与合成 `Task` 行命名 Nexus 运行 1（L 最新有效段上记录的父级），永不命名运行 2、也永不只命名稳定链 id，卡片位于同一父级之下，且不唤醒运行 2。对照：第二个 leaf 在其 Nexus 运行于预留时仍在运行期间被续跑时，按现有预留语义命名那个正在运行的运行。没有直接父级出处的历史行不予重新归属（C、D） |

Fullstack（Level 2）场景——相同脚本化模型，真实 Host/sidecar：

| # | 场景 | 证明（验收） |
|---|----------|---------------------|
| F1 | 跨真实 Host 边界的隐式收尾（cf. S3） | Main 在真实 Main 模型请求中消费 Nexus 合成报告（不是初步文本），且 leaf `Write` 经真实 host 文件系统落盘（C） |
| F2 | 会话 `ask`、Nexus 权限省略、leaf 显式 `auto`；新鲜写入与直接恢复写入（cf. S8） | 真实 Host 发起提示（`permissions.pending`/`permissions.request`）；经 `permissions.resolve` 拒绝后两条路径都不落文件——Host 权限边界上的真实批准/拒绝（E、安全） |
| F3 | 完整运行后真实 Host 重启（同一 SQLite 数据目录）+ 全新 sidecar，再直接恢复 leaf（cf. S9+S10）；Day-3 扩展追加第二次完整重启（runtime+sidecar+Host 再重建）与一次带全新 `ReadParentConversation` 的独立 leaf 续跑 | 父级清理后的续跑经重启后的 Host 独立恢复；不自动唤醒 Main；持久化 SQLite 历史完整；第二次重启后历史行数单调（无丢失），深 leaf 再次续跑且祖先仍沉默，全新的 Day-3 直接父级读取仍带 Nexus 标记且永不带根专属标记（C、D、F） |
| F4 | 会话 `auto`：新鲜 leaf `auto` 写入落盘，随后会话收紧为 `ask` 并直接恢复 leaf（不经根 prompt）（cf. F2） | 收紧在真实 Host 上限制已生成的 leaf：恢复写入被提示并拒绝、无文件、不自动唤醒 Main（E、安全） |
| F5 | 会话 `inherit`、全局 `defaultPermissionMode: ask`（经真实 Host `settings.set` 写入）、Nexus 权限省略、leaf 显式 `auto`；新鲜写入被拒，随后直接恢复 leaf 写入获批准 | `inherit` 上限在 sidecar 内准入时解析全局默认（投影的 `settings.get`）：新鲜 leaf `Write` 在真实 Host 被提示且拒绝后不落文件；获批准的恢复写入落盘（E、安全） |
| F6 | 会话 `inherit`、全局 `auto`、Nexus 省略、leaf 显式 `auto` | 继承的全局 `auto` 准入 leaf 写入且无 Host 提示；文件落盘（E、安全） |
| F7 | 会话显式 `auto`、全局 `ask`、leaf 显式 `auto` | 显式会话模式胜过全局默认：无 Host 提示，文件落盘（E、安全） |
| F8 | 会话 `auto`、全局 `auto`、leaf 定义显式 `ask` | 显式子级 `ask` 在 `auto` 会话下仍受限：leaf `Write` 在真实 Host 被提示且拒绝后不落文件（E、安全） |
| F9 | 隔离会话（启动时播种 `workspaceRoot`）、Nexus 省略权限、leaf `Write`+`Edit`（cf. S11） | `worktree.delegate.create`/`settle` 只跨生产 AgentSidecar 代理：leaf create 以 Nexus 链为 owner，leaf 先于 Nexus 结算（merge），编辑内容先到达 Nexus 分支 tip、再到达隔离会话根 worktree——永不进入主检出（D、安全） |
| F11 | 会话具体 `ask` 配全局 `auto`；新鲜 leaf `auto` 写入，随后运行中会话经真实 Host 删除，再直接恢复 leaf | 准入经窄代理 `session.getPermissionMode` 读取持久化模式（准入永不用 `session.get`）：新鲜 leaf `Write` 被提示且拒绝后不落文件；删除后恢复准入 fail-closed，无模型请求、无文件、没有更宽的全局 `auto` 回退（E、安全、性能） |
| F10 | 隔离会话；阶段 A 委托完成后，用户在空闲根下直接续跑 leaf，real HostProcess 保持存活时 sidecar 子进程中途被 SIGKILL | 生产结算把 executing 状态重置为权威空集、不唤醒任何祖先、未结算的 delegate worktree 保持未合并且文件完好，并留下中断历史（续跑在场、无伪造成功）；已死的 leaf 拒绝 steer/stop-as-running 且之后可安全恢复（D、安全） |
| F12 (F12-DEEP5-WORKTREE) | 隔离会话；经真实 Host→Sidecar→Runtime 链的五边可写链 root→L1→L2→L3→L4→leaf，每层在自己的 delegate worktree 写入自己的文件（永不直连 `delegate.create` 绕过——create/settle 在记录 sidecar 链路上断言） | owner 链接的 create 链有全部五条边；代理结算为 merge=true 且严格单调 leaf→root（root-to-leaf 结算索引 4,3,2,1,0，推广 F9）；隔离会话根最终有全部五层文件；主检出没有中间文件（D、安全） |
| F13 (F14-DYNAMIC-ORG-MIDRUN) | 真实 Host agents `nexus`/`lead`/`explorer`（经 `agents.create` 创建）；root→nexus→explorer 且 leaf 在模型处被门禁，随后在门禁释放前做中途 Host RPC 编辑（`agents.setEnabled` nexus=false、`organization.set` explorer→lead）并对照真实目录核验；随后同一会话下一次启动、新根会话、组织恢复 | 在途 leaf 在中途编辑后仍在其原 nexus/root 下结算（文件落盘、合成恰好一次交付 nexus、`executingDelegationIds` 为空、无孤儿）；冻结在重新启动时结束——同会话下一次启动遵循全新目录（nexus 分发以 `not a subordinate` 拒绝、零 nexus 请求；lead→explorer 可行）；新根会话不能穿透已禁用的 nexus，经新 lead 边直接分发 explorer（恰好一次交付根）；恢复后 nexus 分发再次可行且根 `TaskList` 仍列出编辑前的直接子级历史（C、E、F） |
| F14 (F18-CATALOG-DEGRADE) | Root 在 Host 目录模式下启动，harness 记录 sidecar 链路上恰好注入一次 `agents.catalog` 失败（计数拦截，抛向 `fetchAgentCatalog`） | 启动经生产回退降级到 `degradedAgentCatalog()`：内置 `default`+`general` 配空组织（不臆造 `general->default` 边；唯一诊断为 `agent catalog unavailable; using the builtin agents`）；根会话仍启动并只以父级请求完成一轮普通回合；诊断与注入失败文本都不出现在持久化 transcript 或任何模型请求中，且回复被持久化（B、F、安全） |
| F15 (A-ROADMAP) | 根下并行的两个协调者实例、各带一个被门禁的 leaf（真实 Host→Sidecar→Runtime 链上门禁强制顺序）；两 leaf 在途时中途 `session.configure` 把会话 `auto`→`ask` 收紧；随后分支 A 新分发一个写入 leaf；完整 runtime+sidecar+Host 重启加根 `TaskList` 回合 | 在途 leaf 保持其捕获的 `auto` 范围（两写入都无提示落盘且内容精确，在收紧后于 Host 观察为 `permissionScope=auto`）；新分发在 `ask` 下运行，在真实 Host 被提示并拒绝（零文件、拒绝报告由分支 A 消费、每个合成恰好一次交付根、分支 B 不受影响）；重启后根 `TaskList` 点名两条协调者分支（`recovered from history`），持久化历史保留被拒报告，`executingDelegationIds` 为空，且无幽灵模型请求（C、E、F、安全） |
| F16 (B-MULTIDOMAIN-GIT) | 隔离会话；root→三个领域协调者→delegate worktree 中的 writers 写不相交文件，逐步结算 writer→协调者→会话根。阶段 1：协调者 A 被挂起时领域 B/C 在 `auto` 下并行落盘，随后会话收紧为 `ask` 且 A 的新鲜 writer 被拒。阶段 2：A 被挂起的 writer 经协调者 `TaskStop` 取消，替换 leaf 完成同一任务。阶段 3：A/B writers 写同一文件并顺序结算 | (1) 被拒 writer：恰好一次 Host 提示被拒，会话根与主检出零文件，协调者 A 消费拒绝，B/C 精确内容未动。(2) 替换 leaf 在协调者消费 `TaskStop` 报告后合并精确内容。(3) 同文件冲突按 `delegate.rs`/`DelegateSettlement::Conflict` fail-closed：后结算返回点名该文件的 `conflict`，会话根逐字节保留首个合并版本，父级看到显式 NOT-merged 说明，失败方分支/worktree 仍可发现且含失败方内容——永不静默覆盖或删除。最终会话根树按精确内容逐文件核验；主检出不含任何领域文件（D、E、F、安全） |
| F18 (F18-CROSS-RUN-SAME-IDS) | 根并行分发两个 `nexus` 实例且根 Task id 不同（cf. F15 门禁）；每个 nexus 发出其嵌套 inspector 的 `Task` 且模型可见 id 相同，每个 inspector 发出普通 Host `Write` 且模型可见 id 相同（路径/内容不同）；完整 runtime+sidecar+Host 重启，然后是根恢复回合（cf. F17）与对已结算分支 A inspector 的直接恢复 | 按分支证明（永不只看行计数）：根/嵌套任务参数、嵌套直接父级＝其自身根的执行 id、互不相同的执行/委派 id，以及该分支自身成功的 Write（代理的 `tools.execute` 结果为 `ok` 且无错误码，实时事件与持久化行都挂到嵌套执行 id 且路径/内容精确）——在实时、持久化与重启后完全一致（执行/委派 id 不被重启改变）。根 `Task` 行保持原始执行 id（`f18-ptask-a`/`f18-ptask-b`）且永不携带 `providerToolCallId`；只有 subagent 行（嵌套 `Task`、`Write`）铸造新的执行 id，并把提供商签发的 id 原样携带在顶层（`providerToolCallId`：`f18-ntask`、`f18-write`），与该执行 id 不同；全部六个执行 id（2 个根 + 2 个嵌套 + 2 个 Write）互不相同。这些初始根/subagent 字段已经在被检查的已结算/完成快照上断言（实时、持久化、重启后），故结算必须保留它们；提供商字段不改变执行身份与父链。后续请求在原始 id 下单独核验：`Task` 结果是携带该分支 delegationId 的 started 收据，只有 `TaskWait` 结果携带该分支的 inspector 报告，inspector 的 Write 结果是实际成功载荷（tag/path、无错误）——永不只是非空。恢复的 inspector 的首个请求按原始 `f18-write` 重放其自身分支 A 的 Write 调用+结果且参数为分支 A 的参数，没有分支 B 的调用/结果/参数，线上也不以执行 id 替代。任何嵌套 Task 提供商或执行 id/调用/结果或 inspector 文本都不出现在任何根模型请求中，且两份 nexus 合成在重启后存活。只跨运行复用 id——永不在同一 agent 内复用（C、D、F） |

## 代表性用户路径（复用，不增殖）

1. **并行调查**——S2（加 S5 作用域）：Main 经 Nexus 向分支 leaf 扇出并合成；另见现有的 `pnpm test:e2e:subagents` ReadParentConversation 变体。
2. **带 worktree 的代码变更/纠正**——S11（host 合并谱系）加会话级旅程的 `pnpm test:e2e:worktree-live`；S8/F2 覆盖被权限限制的纠正路径。
3. **重启后次日独立续跑**——S10（无幽灵的恢复）接着 S9 中空闲祖先之下的已完成 leaf 恢复。

恢复后的 Composer 与 direct-input IPC 的 Electron/renderer 跨进程证据留在 renderer 的隔离测试环境（`scripts/e2e/subagent-direct-input*`，归 renderer 专家所有）；本套件不重复它。

## 会话存储场景——证据记录

状态：**在下述限制下 PASS**（SS3/SS4/SS7 为部分通过）。被测源码：基线 `366e3eb70` 上的未提交树（host sha `c4956c6b…`，rust 源码 `c2ed574d…`，JS 聚合 `af9d412f…`）；darwin-arm64、node v24.12.0；仅隔离 Electron 与临时 profile，永不使用真实 profile。证据重跑：8 个套件通过（rebuild、undo、transcript-delete、nested-delegation 37/37、nested-fullstack 65/65、storage、transcript-cache、subagents 82/82；重跑前后源码哈希未变），另有专用存储演练 13/13 项断言通过。下文的演练标签与 SS 编号不同；映射按场景，不按标签。

- **SS1 PASS（单层形式）。** 遗留混合会话首次读取时迁移；完整读取等于迁移前基线，遗留检查点链原样保留。演练链是单层的：没有嵌套委托、没有 `Task(resume)` 等价性，也没有跨恢复别名证明稳定根。
- **SS2 PASS（截断包形式，部分）。** 包被截断时，`getCompactionSource` 仅凭父行成功。包是被截断、不是被移除，且主作用域显示没有与该读取分开断言。
- **SS3 PARTIAL。** 截断包与未知引用版本（v99）在完整读取时 fail-closed。哈希翻转、悬空引用与头部 `schema` 3 只依托树内单测；它们不在演练中。
- **SS4 PARTIAL。** 重启持久化已被证明：重新打开后，完整消息与混合 legacy+v1 检查点链存活。惰性水合与逐行 resume-from-shells 等价性依托树内运行时恢复/读取测试加上面重跑的嵌套套件，不依托演练断言；没有嵌套链，也没有实际的 `Task(resume)` 模型请求等价性检查。
- **SS5 PASS（减去篡改用例）。** 遗留 `sha256:` 证明经完整混合读取慢路径验证，其后串联的 `sha256-main-v1:` 证明在其后验证，两者跨迁移与重启均成立。被篡改遗留基底的用例不在演练中。
- **SS6 PASS（打开时拒绝）。** 守卫前主机拒绝 schema-28 的 profile，owner、pack 与数据库不变。单独的守卫前扫描主张未被演练。
- **SS7 PARTIAL（单元层面）。** 经打包子级分叉且 id 重映射，由已落地的回归测试 `fork_through_a_packed_child_preserves_content_with_remapped_ids`（位于 `crates/host-core/src/sessions/child_storage_tests.rs`）覆盖；重写回收与删除由树内 pack 测试覆盖。未运行任何产品路径的 SS7 演练。
- **SS8 PASS（自动化等价物）。** 恢复的升级前副本可被守卫前主机读取并等于基线。这是恢复演练的自动化等价物，不是升级指南的字面手工走查。

| # | 场景 | 证明（验收） |
|---|----------|---------------------|
| SS1 | 含混合父/子行的遗留行内会话、嵌套委托与 `Task(resume)` 续跑；首次有用读取迁移到转录 schema v2；其后完整读取 | 与迁移前读取的精确逻辑相等（id、物理顺序、块、元数据）；所有运行中一个稳定 owner 会话 id 与一个稳定根委派 id；嵌套祖先仅凭布局事实解析 |
| SS2 | 同一已迁移会话：移除 `.children.gen<N>.pack` 文件后做主作用域显示读取与检查点捕获，再恢复文件 | 主投影与仅主证明零 pack I/O 成功；pack 缺失时完整读取 fail-closed（错误、无部分 transcript） |
| SS3 | 已迁移会话的损坏电池：翻转 pack 字节（哈希不匹配）、截断 pack、悬空引用、未知引用版本、头部 `schema` 3 | 每项都是硬错误；无一服务截断的或静默丢弃子级的 transcript；损坏前文件不动 |
| SS4 | 完整运行、真实 Host 重启（cf. F3），然后 `Task(resume)` 一个已结算、其冷种子携带 shells 的 leaf | 惰性水合只在恢复时读取完整链；恢复后的模型请求与完整历史种子的逐行一致，包括读取工具目标与行数以及最终助理报告；不唤醒祖先；不预取任何其他链 |
| SS5 | 同一会话跨迁移与重写的一个遗留 `sha256:` 源头检查点与一个拆分后 `sha256-main-v1:` 检查点 | 遗留证明在迁移前后都经完整混合读取慢路径同样验证；v1 证明仅凭主切片验证；被篡改的遗留基底恰如往常使后继失效；没有检查点因拆分被静默失效 |
| SS6 | Schema 门禁：schema 28 的 profile 被守卫前构建打开；以及扫描证明门禁通过之前不存在任何 schema-v2 transcript 文件 | 守卫前构建在打开时拒绝（“database schema version 28 is newer than supported”），不做任何读取/写入/删除；没有 profile 能在未过门禁时到达 v2 文件 |
| SS7 | 丢弃子行的重写；`session.delete`；已迁移会话的 fork/复制 | 丢弃帧的字节被回收且完整读取精确；删除连同 owner 文件一并移除 pack；fork/复制携带 pack 且复制出的委派历史读取一致 |
| SS8 | 面向用户的回滚演练（手工、隔离 profile 副本）：完整升级前备份、升级、然后把备份集作为一整体恢复 | 恢复把守卫前 profile 逐字节带回（数据库与 transcripts 一起）；被移开的 schema-28 profile 不动；没有任何步骤手工编辑 `user_version`、transcript 头或 pack 文件 |

## 低层覆盖映射（A–H）

| 验收 | 嵌套委托下由何证明 |
|---|---|
| A. 应用启动 | `pnpm test:e2e:boot`（界面不变；嵌套委托不新增启动路径） |
| B. 模型配置 | 无新模型界面：定义沿用现有目录（`packages/shared/src/subagent-definition.test.ts`、`nested-delegation.test.ts`）；主模型选择器/队列明确不要求 |
| C. 会话与流式聊天 | 上述 S1–S6、S9；`packages/agent-runtime/src/runtime.test.ts` 的 "bounded nested delegation (ADR 0353)" 与 `delegation-recovery.test.ts` 在单元层证明链接、作用域、级联与恢复 |
| D. 工作区 | S11 host 阶段；F9 生产 sidecar 嵌套 worktree（leaf 先合并进所属 Nexus worktree、Nexus 再合并到会话根，由代理的 create/settle 断言）；`crates/host-core/src/session_worktrees/delegate/tests.rs`（真实 git worktree、向 owner 合并、缺失 owner 时 fail-closed） |
| E. 工具与权限 | S7 上限、S8 确切条件 ask 上限（S8-control 是显式 ask 前置对照）、F2 在新鲜与恢复 leaf 上的真实 Host 提示/拒绝、F5–F8 全局默认/`inherit` 解析与真实 Host 上的显式子级上限；`nested-delegation.test.ts` 中的 shared 权限钳制测试；`agent-sidecar-host-proxy.test.ts` 中的 sidecar 代理投影/拒绝单元测试 |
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

### 生产 sidecar 边界收敛 — 单元与全栈均绿（2026-12-21）

- 被测源码：主检出 @ `7e45267dd` 加有界 sidecar 收敛变更（`packages/host-runtime/src/agent-sidecar.ts`、`agent-sidecar-host-proxy.test.ts`、本 fullstack harness）及配套修复，使 sidecar 消费者读取 `defaultPermissionMode`（而不是不存在的 `permissionMode` 设置字段）。`pnpm build:js` 一并重建了 shared dist；host-core 二进制与 Rust 源码树一致（没有比二进制更新的 `crates/*.rs`），故无需重建 Rust。
- 单元证据（已运行）：真实 stdio `AgentSidecar` 上的 `agent-sidecar-host-proxy.test.ts`——投影前为红（完整 settings blob 跨入 sidecar）、投影后为绿：`settings.get` 只投影为 `{ defaultPermissionMode }`（缺失/无效时省略该键），`worktree.delegate.create`/`settle` 转发，`secrets.get` 与 `settings.set` 以 `-32601` 拒绝且永不到达 host 链路。Host-runtime typecheck 通过。
- 全栈证据（已运行）：`node scripts/e2e-nested-delegation-fullstack.mjs`——**29/29 PASS**（F1–F10，退出 0），经生产 `HostProcess`/`AgentSidecar` 传输，回环模型与 throwaway HOME/data/git 状态。F5–F8 对真实 Host 权限边界覆盖全局默认矩阵（inherit+ask 提示且拒绝后不落文件；inherit+auto 与显式会话-auto 无提示落盘；显式子级 `ask` 在会话 `auto` 下仍受限）。F9 经真实 `AgentSidecar` 代理跨越 `worktree.delegate.create`/`settle`，并在向上结算前的运行中途观察到 leaf 内容出现在 Nexus worktree 中（成功的结算会退役 delegate 行并删除其分支）。F10 在空闲根下续跑中途 SIGKILL sidecar 子进程、Host 保持存活：全新 sidecar 报告空 executing 集、不唤醒任何祖先、未结算 delegate worktree 保持未合并、leaf 可安全恢复。重置 renderer 可见 executing 状态的 Electron-main 崩溃结算经真实 Electron 主进程中的生产接线覆盖（`apps/desktop/test/sidecar-crash-electron-main.mjs`，21/21 PASS）：真实 `AgentSidecar` 子进程在真实 stdio `status` 帧之后被 SIGKILL，生产 `onExit` 向 renderer sink 发出权威空状态——空闲根恰好一次（无伪造回合、无 error/`agent_end` 信封），并行既有的活跃根回合 `settleCrashedSession` 收尾，且被取代实例的迟到帧/退出被丢弃。红色形态（在旧退出路径上中和 tracker 馈送 + 重置发出）恰好在重置断言上失败，而先前存在的活跃回合结算仍通过。历史派生对照既有 renderer 合同已证明（`subagent-execution-view.ts`）：在捕获的空权威下，持久化的 `running` 标记解析为 `aborted`，已结算快照保持其真实结局——没有新增持久化枚举。渲染出的 dock 像素本身仍归 renderer，不在此运行。
- 环境：macOS 检出主机；仅回环模型；throwaway HOME/data/git 目录；无真实 provider、无用户实例。
- 此处未覆盖：Electron UI / 渲染的权限对话框。Level 2 经 NDJSON 解析真实 Host `permissions.pending`/`permissions.resolve`；渲染的提示界面仍归 renderer 自有测试。不曾运行 `verify:ui:*`。

### 最终验证覆盖（有界主张）

下文结果对应记录 HEAD 处、本地工具链下的源码树；完整 desktop 套件未运行，故不主张整个仓库全绿。重试语义是仅对当前运行的 renderer 侧意图固定——不作跨应用重启的 exactly-once 承诺。F10 按设计把 delegate worktree 留在未结算状态：崩溃路径永不合并它、永不唤醒祖先。`auto` 根会话经规范权限字段遵循全局默认；显式子级 `ask` 在会话 `auto` 下仍受限，运行中途的权限模式变更从下一回合而非当前运行回合生效。

| 界面 | 结果 | 真实链 → 可观察断言 |
| --- | --- | --- |
| Level 1 进程内（`pnpm test:e2e:nested-delegation`） | 18/18 PASS | runtime + fixture host；S1–S11 场景结局 |
| 生产全栈（`pnpm test:e2e:nested-delegation:fullstack`） | 29/29 PASS（F1–F10） | 真实 Host NDJSON/SQLite 上的生产 `HostProcess`/`AgentSidecar`；权限矩阵 F5–F8、真实代理 worktree F9、崩溃 F10 |
| 普通 subagents | 75/75 PASS | 非嵌套委托路径不受影响 |
| 隔离的真实 Electron main 崩溃结算 | 21/21 PASS | 真实 Electron 43 main 导入生产 `sidecar.ts`；真实 `AgentSidecar` SIGKILL → 权威空状态 → renderer 派生 `running`→`aborted`（见上） |
| Desktop 定向（8 文件） | 32/32 PASS | 真实 store + 选择器 pending badge；跨模式的真实 compositor 意图 lost-ack；权威空状态驱动 Dock 隐藏 / 详情 `aborted` |
| 接收方收敛（`delegation-convergence`，13 测试） | PASS | 真实 `DesktopAgentRuntime` + `SubagentRun` 循环：同 id 的终态/后继重试不执行任何新内容；新 id 正常执行 |

lost-ack 证据的边界纪律：renderer 测试使用 fake IPC 传输，故只证明 renderer 发出稳定的意图标识；backend 循环测试单独证明接收方幂等接受该标识。这是两个不同的接缝，不主张为一个端到端 Electron→model lost-ack 系统测试。

最终门禁（全部运行、全部通过）：`pnpm build:js`；shared、agent-runtime、host-runtime、i18n 与 desktop 的 typecheck；`pnpm lint`；包测试——shared 1610、agent-runtime 2165、host-runtime 191、i18n 28。Rust：`cargo build -p host-core --locked` 核实了源码构建的 host 二进制（sha256 `6c4ff80cdd52808bafa86231e5816d988fea46dd3207f8727edead3719dc034e`）；本变更集中 Rust 源码未变，故最终通过复用该构建、不重跑 `cargo test`。环境：本地 macOS 检出、隔离数据目录、回环模型；无真实 provider、无 `verify:ui:*`、无用户 desktop 实例。

隔离 Electron-main 脚本按精确命令运行，不由测试运行器收集（其名不是 `*.test.*` 文件，根测试命令也不收集它）：

```bash
./node_modules/.bin/electron apps/desktop/test/sidecar-crash-electron-main.mjs
```

未覆盖：`verify:ui:*` 下渲染的 Electron UI（对话框、Dock 像素）；完整 desktop 套件；跨重启重试 exactly-once；F10 崩溃路径上的任何自动合并/唤醒。

### 窄准入权限读取 — 单元、Rust 与全栈均绿（2026-12-21）

- 被测源码：主检出 @ `36b2d4c55` 加窄读取变更集（Rust `session.getPermissionMode`、sidecar 代理投影、sidecar 准入解析器、本规格）。`pnpm build:js` 重建 JS dist；`cargo build -p host-core --locked` 从同一源码树重建 host 二进制。
- 测试先行证据：Rust RPC 测试（`session_get_permission_mode_reads_only_the_index_row`）、sidecar 解析器测试与 host 代理测试变更前为红（方法未找到 / 解析器仍调用 `session.get` / 代理拒绝该方法）、变更后为绿。
- Rust 证据（已运行）：新 RPC 测试覆盖 `inherit` 默认值、`session.configure` 后的具体模式重读、未知会话（`1007`）、空白/缺失 id（`1002`）、不可读 transcript（以目录冒充 JSONL 文件）以零次完整 transcript 解析作答（`read_stats`）、以及被软删除行被拒绝。完整套件：`cargo test -p host-core --locked`——1205 通过、6 忽略。`cargo fmt --check` 与 `cargo clippy -p host-core --all-targets` 干净。
- Sidecar 证据（已运行）：解析器测试证明具体模式永不读取设置，`inherit` 解析投影的全局默认（缺失时 fail-closed 为 `ask`），host 故障与畸形回答拒绝而非回退，且每次准入都重读（无缓存）。真实 stdio `AgentSidecar` 上的代理测试证明只投影为 `{ permissionMode }`、拒绝无效回答，敏感方法（`secrets.get`、`settings.set`）仍以 `-32601` 拒绝。
- 全栈证据（已运行）：`node scripts/e2e-nested-delegation-fullstack.mjs`——**33/33 PASS**（F1–F11，退出 0），经生产 `HostProcess`/`AgentSidecar` 传输，回环模型与 throwaway HOME/data/git 状态。F11 另外证明准入只用了窄代理读取（唯一的代理 `session.get` 是初始历史加载），且已删除会话的直接恢复在无模型请求、无文件的情况下被拒。
- 隔离性能样本（非产品门禁）：debug host-core 构建上合成的 4000 条消息 / 约 33 MB transcript——完整 `session.get` 中位数 1146.92 ms 返回 33,371,008 字节，对比 `session.getPermissionMode` 中位数 0.21 ms 返回 24 字节。这隔离了准入读取的成本；不确立任一用户多秒级 Task 延迟仅由这次读取引起。CI 未添加任何时序阈值。
- 未运行：`verify:ui:*`（无 UI 变更）；真实 provider 或用户运行中实例（无需——仅回环模型）。

### 整合创建路径性能收敛 — 最终证据（2026-12-21）

本节记录与上文窄准入读取并行运行的更广有界性能审计。它不重复该节合同；它补上另外两处已落地修复、一次只读 Host worktree 测量与最终统一验证状态。

被测源码：基线 `36b2d4c55e94d9b1748c957ad0733cdde97589a3`（`jorkey/integration`）加当前 17 文件工作 diff。生产源码哈希在最终验证起止间核实未变（清单保存在仓库之外）。环境：Darwin arm64、Node 24.12.0、pnpm 12.8.1、cargo 1.94.1。

窄权限 RPC 之外的已落地修复：

- `delegation-history.ts`（`chainDeliveryDirectives`）：每次调用构建单个本地索引，取代重复扫描，保持首匹配、跳过 echo 与出处语义。等价性由针对旧实现的固定种子差分测试（15 个生成用例）固定。进程内隔离基准（50,000 行、50 次调用）：旧副本 28 ms 对当前 esbuild 输出 0.68 ms。（另一个 harness 的约 105 ms 数字不混入本比较。）
- Subagent Dock（`subagent-dock-model.ts` / `subagent-index.ts`）：Dock 复用既有 WeakMap/增量名册索引；没有新增持久缓存。同一脚本隔离样本：无候选的 50,000 行 34.443 ms → 约 0.001 ms；另一个非空 75,000 行样本测得 0.230 ms（存活 leaf）与 2.353 ms（用户 leaf + 失败祖先）。非空样本没有旧实现基准，故不为它主张加速倍数。剩余成本如实保留：存活回合状态计算、轻量历史条目标识检查、对缺失祖先的生命周期过滤——不主张完全 O(1)。skeleton→creating 的 UI 时序不变；没有引入伪造就绪。

只读 Host worktree 审计（无锁变更；仅测量）：

- 装配：APFS 上微型 scratch git 仓库，经真实 `HostProcess` → debug host-core 驱动。时序为含排队、commit 与 checkout 的总 RPC 延迟；sidecar 不参与。
- 干净顺序创建：100.8 / 100.3 / 99.5 ms（n=3）。200 文件的脏树：244.5 ms（n=1）。加 2,000 文件的脏树：1204.4 ms（n=1）——checkpoint + checkout 的复合值，此处不分解。
- 同仓库并发（仓库锁串行化）：干净树、4 并发——总计 397.7 ms，单调用 99.2 / 202.7 / 300.3 / 397.5 ms。2,200 已提交文件、4 并发——总计 1391.9 ms（单轮）。
- 这些是小样本，不外推。仓库锁的正确性保护不变。等待活跃工具 5 秒的静默等待与 settle 竞争未测量。隔离工作区中没有 `Write`/`Edit` 的只读工具不取 delegate worktree（静态 `delegateNeedsWorktree` 判断，不是名称启发式）。

最终统一验证（针对上文 17 文件 diff 运行）：

- `pnpm build:js`、desktop typecheck 与 `pnpm lint`——全部通过。
- Rust（在相同源码哈希上更早运行；因 Rust 源码之后未变而不重跑）：`cargo test -p host-core --locked` 1205 通过 / 6 忽略；`cargo fmt --check` 与 clippy 干净。
- Backend 包测试（独立验证通过、源码哈希已持有）：agent-runtime 2171、host-runtime 197、shared 1610（src + dist）——全部通过。
- Renderer 测试组（8 组）：108 通过。
- E2E：nested-delegation 18 检查、fullstack 33 检查、subagents 75——全部通过。既有的隔离 hidden-Electron 工作负载（`node scripts/e2e-transcript-event-workload.mjs`）通过其 11 个场景，包括 `dockClearedOnAgentEnd`。

未运行：

- 真实 provider 与用户运行中实例（仅回环/fixture 模型）。
- `verify:ui:*`。
- 广域 desktop 套件（已知基线问题；此处范围外）。
- Electron 中专用的完整应用 Dock 交互路径（没有既有场景覆盖点击/展开）。替代证据为 108 个组件/模型检查加上文真实 hidden-Electron 工作负载；点击/展开行为明确不主张已验证。
- 本纯文档变更之后没有重跑任何代码测试。

### 深五、并行协调者、停止/恢复守卫、根 maxTokens 线级 — 新场景（2026-12-22）

被测源码：主检出 `jorkey/integration` @ `8327c37fb` 加该检出中未提交的审计修复工作 diff（未还原）。运行前已从该源码重建 `pnpm build:js` 与 `cargo build -p host-core --locked`，故两个套件都锻炼当前树，而非更早构建遗留的陈旧 dist/二进制。环境：macOS 开发机；仅回环脚本化模型；throwaway HOME/data/git 状态；无用户 Desktop、无付费 API、无 `verify:ui:*`。

编号：所要求的场景家族落在各脚本既有方案的下一个空位——F12-DEEP5-WORKTREE 作为 fullstack F12、F13-PARALLEL-COORDINATORS 作为 nested S14、F15-STOP-REPORT-RESUME-GUARDS 作为 nested S15、F17-ROOT-MAXTOKENS-WIRE 作为 nested S16。只有两个 harness 脚本、共享回环模型 fixture（`scripts/e2e/nested-delegation-model.mjs`：请求体/url 记录加 Responses 线级回复分支）与本文档变更；没有产品代码、没有改动任何既有断言。

结果（完整运行，本源码）：

- `node scripts/e2e-nested-delegation.mjs`——**34/34 PASS**（原 24；+S14 ×4、+S15 ×4、+S16 ×2）。S14 完成顺序为 `B1→SYNTH-B→A1→A2→SYNTH-A`，根向合成/audit 投递各恰好收获一次；S15 停止投递按收获记录计数为 parent=1/root=0，禁用定义的 continue 以零 worker 请求被拒，且重复 `messageId` 只产生恰好一次额外 leaf 运行；S16 线级值为声明的 `[1234]` 与对照的 `[8192]`。
- `node scripts/e2e-nested-delegation-fullstack.mjs`——**35/36 PASS**（更早源码上原 33 检查 / 33 PASS）。新 F12 通过（五边 create 链；root→leaf settle 索引 `4,3,2,1,0`；隔离会话根中五个文件；主检出中没有）。唯一失败是既有的 F10 检查 “leaf resumes safely after the crash and settles into the session root without waking ancestors”：崩溃后直接恢复现在以 `lineage_unverified — the delegating ancestor chain has no verifiable worktree owner` 被拒且没有文件结算。此失败**不是**新场景引起的：它确定性复现（完整运行加两次隔离 `PI_NESTED_DELEGATION_FS_ONLY=F10` 运行），且在 stash 掉 fullstack harness 编辑后同一错误、同一检查地复现。它在此记录为当前树上暴露的缺陷，归所属层；F10 断言未弱化，也未改动任何产品代码来迁就它。其余 F10 检查（崩溃结算、空 executing 集、保留的未结算 worktree、中断历史、已死 leaf 的 steer/stop 拒绝）都通过。

未运行：`verify:ui:*`（无 UI 变更）；真实 provider 或用户运行中实例（仅回环模型）；`scripts/e2e-subagents.mjs` 在本门禁中未重跑（在所要求的两个套件之外）。

### 动态组织中途运行、深层 Host 谱系、目录降级 — 新场景（2026-12-22）

被测源码：主检出 `jorkey/integration` @ `8327c37fb` 加该检出中未提交的审计修复工作 diff（树中已有的 F12 / S14 / S15 / S16 场景与 F10 低熵修复已保留、未还原）。运行前已从该源码重建 `pnpm build:js` 与 `cargo build -p host-core --locked`。环境：macOS 开发机；仅回环脚本化模型；throwaway HOME/data/git 状态（F13 经真实 Host `agents.create` 在该 throwaway HOME 中创建其 `nexus`/`lead`/`explorer` agents）；无用户 Desktop、无付费 API、无 `verify:ui:*`。

编号：所要求的家族落在各脚本既有方案的下一个空位（家族名保留所要求的编号、槽位 = 目标脚本中下一个空位，如 F13→S14 / F15→S15 / F17→S16 那样）：F14-DYNAMIC-ORG-MIDRUN 作为 fullstack **F13**、F16-DEEP-LINEAGE-E2E 作为 nested **S11** 的扩展（不新增槽位）、F18-CATALOG-DEGRADE 作为 fullstack **F14**。本轮只有 `scripts/e2e-nested-delegation-fullstack.mjs`、`scripts/e2e-nested-delegation.mjs` 与本文档变更；没有产品代码、没有新 harness，也没有被取代的双轨断言（S11 的弱 fail-closed-或-谱系检查已被强复活断言取代）。

核实的目录冻结语义（代码优先，如 F13 断言）：目录在*运行中执行树内*冻结——后代原样继承它，故组织编辑不能给运行中的工作重挂父级（`packages/agent-runtime/src/runtime.ts` 启动冻结 + `matches()` 全目录比较；`sidecar.ts` 在委托运行时拒绝中途重建）。但目录在每次启动时全新获取（`session-launch.ts` + host-runtime `launch-resolver.ts`），故冻结在重新启动边界结束：空闲 runtime 退役，同一会话的下一次 prompt 在*新*组织下分发。F13 断言的正是这一边界（阶段 B），而不是会话生命周期冻结。

层级诚实性：F16/S11 仅是 Host 直连证据（NDJSON/SQLite/git 六边谱系 + 当前 tip 复活）。运行时深链由 fullstack F12 覆盖；不为 S11 主张全链。F18 的接缝是 harness 记录 sidecar 链路：一次计数的 `agents.catalog` 拦截抛向 `fetchAgentCatalog`，harness 启动解析镜像生产降级（来自 shared 合同的 `degradedAgentCatalog()`）。没有产品代码变更。

结果（完整运行，本源码）：

- `node scripts/e2e-nested-delegation.mjs`——**34/34 PASS**（基线 34/34；S11 以同样的 3 个检查从 2 边扩展到 6 边）。S11：逐步 L6→L1 owner 可见结算，全部六个 `levelN.txt` 在会话根；复活的 L6（原 delegationId）含结算后的无关提交与全部六个文件；复活文件合并回来时全部文件完好、残留分支为零、`git worktree list` 计数 = 2（主检出 + 会话根）。
- `node scripts/e2e-nested-delegation-fullstack.mjs`——**42/42 PASS**（基线 36/36；+F13 ×4、+F14 ×2）。F13 阶段 A：中途禁用 + 重挂父级在 leaf 被门禁时对照真实目录核实；在途 leaf 仍落盘其文件，`NEXUS-SYNTH-F13A` 恰好一次到达 nexus，`executingDelegationIds` 为空。阶段 B（同一会话、下一次启动）：nexus 以 `Agent "Nexus" (nexus) is not a subordinate of "default"… Available: general, lead, explorer.` 被拒、零 nexus 请求；lead→explorer 落盘 + `LEAD-SYNTH-F13B` 一次。阶段 C（新根会话）：nexus 再次被拒（零请求）；经新 lead 边直连 root→explorer 落盘 + 一次交付根。阶段 D（组织恢复）：nexus→explorer 再次可行且根 `TaskList` 仍列出编辑前的直接子级（recovered-from-history）。F14：恰好一次注入的 `agents.catalog` 失败；解析目录为 `default,general` 且 `parents={}`、单个内置诊断；根以仅父级请求完成一轮普通回合；诊断与注入失败文本不出现在 transcript 与模型请求中；`ROOT-OK-F14` 被持久化。F10（既有低熵修复）在完整运行中作为 42 的一部分通过。

未运行：`verify:ui:*`（无 UI 变更）；真实 provider 或用户运行中实例（仅回环模型）；`scripts/e2e-subagents.mjs` 在本门禁中未重跑（在所要求的两个套件之外）。

### Roadmap 并行 + 多域 Git + 第二次重启 Day-3 — 新场景（2026-12-22）

被测源码：主检出 `jorkey/integration` @ `8327c37fb` 加该检出中未提交的审计修复工作 diff（保留、未还原）。运行前已核实 `target/debug` 中 host-core 二进制同源（没有比二进制更新的 `crates/**/*.rs`）；JS dist 是检出的当前构建（F15/F16/F3 对它们运行、无需重建）。环境：macOS 开发机；仅回环脚本化模型；throwaway HOME/data/git 状态；无用户 Desktop、无付费 API、无 `verify:ui:*`。

编号：A-ROADMAP 作为 fullstack **F15**、B-MULTIDOMAIN-GIT 作为 fullstack **F16**（下一个空位）、C-DAY2-SECOND-RESTART 作为 **F3** 的扩展（不新增槽位）。只有 `scripts/e2e-nested-delegation-fullstack.mjs` 与本文档变更；没有产品代码、没有新 harness、没有 helper 变更——场景只组合既有的 gate/`watchPermissions`/`runTurn`/restart/settle 原语。

写断言前以代码确认的语义：

- 中途权限收紧：spawn/continue 准入重读当前持久化会话模式（`resolveSpawnAuthorityAtAdmission`，delegation-ownership.ts），而运行中委托以其 spawn 时捕获的范围执行。F15 在一次运行中恰好在 Host 边界观察这一点：收紧后在途写入以 `permissionScope=auto` 跨越，新分发以 `permissionScope=ask` 跨越。
- 同文件 delegate 冲突：`delegate.rs` 的 `DelegateSettlement::Conflict`（及其 `a_conflict_is_kept_for_the_subagent...` 测试）把冲突保留在失败方 worktree、把其行标记为 `conflict`、会话根保留首个合并版本；runtime 以显式 NOT-merged 说明（`delegateWorktreeNote`）向父级呈现。F16 阶段 3 经真实 settle 路径端到端断言此观察行为——没有静默覆盖发生。

结果（完整运行，本源码）：

- `node scripts/e2e-nested-delegation.mjs`——**34/34 PASS**（基线不变）。
- `node scripts/e2e-nested-delegation-fullstack.mjs`——**54/54 PASS**（基线 42；+F15 ×3、+F16 ×6、+F3 Day-3 扩展 ×3）。F15：收紧持久化 `auto`→`ask` 后，两个被门禁 leaf 都以捕获的 `auto` 落盘精确内容；新 ask writer 以零文件被拒一次并由分支 A 消费；重启后 `TaskList` 点名从历史恢复的两条分支、无幽灵请求。F16：B/C 精确内容逐步落盘；ask writer 以任何地方零文件被拒；`TaskStop` writer 的替换者合并精确内容；同文件冲突结算返回 `{"files":["shared-f16.txt"],"result":"conflict"}`，会话根逐字节保留 `FROM-A`，失败方分支/worktree 仍列出且含 `FROM-B` 内容；最终树逐文件核验。F3 Day-3：第二次重启保持历史行数单调（重启前后 22→22、Day-3 后 22→28），深 leaf 再次续跑且父级/nexus 请求计数不变（3→3 / 4→4），全新的 Day-3 `ReadParentConversation` 仍只带 Nexus 标记。

未运行：`verify:ui:*`（无 UI 变更）；真实 provider 或用户运行中实例（仅回环模型）；F16 阶段 3 的冲突失败方 worktree 有意留在 throwaway 树中保持冲突状态（该保留正是被断言的行为）。
