# 验收清单 — 统一智能体定义与组织（ADR 0354）

> **翻译说明：** 本页是与 [英文源规格](/spec/03-runtime/24-agent-organization-acceptance) 一一对应的机器辅助翻译。代码、协议字段和标识符保持原文；如翻译与英文源事实有歧义，以英文版本为准。

状态：**仅记录。** 本文档记录基线、stage 1（共享合同）已验证的内容、stage 2–4 的工作，以及下方 E2E 章节记录的专用产品 E2E 运行（run16/run17/run18，2026-12-22）。它不主张整体完成。一个场景只有在本文记录了证据、并指明证据类型（产品 E2E vs 单元/合同 vs 运行时集成）时才标记为完成；没有此类证据的一切均为 pending / NOT RUN。

## 基线

- 被测源码（stage 1）：仅 `packages/shared`，基线提交 `1d38b5a5f` 之上（任务开始时工作树干净）。
- 基线（Base）：`1d38b5a5f`
- 环境：宿主开发检出，Node/pnpm 工具链已预置；未执行依赖安装，未创建第二个环境。

## Stage 1 — 共享合同（本阶段）

已通过 `packages/shared` 自动化测试/类型检查完成并验证：

- [x] 单一 `AgentDefinition` 合同：稳定的机器 `id`（primary 语法，≤64 字符，拒绝保留 id）、不作为键使用的显示名 `name`、`description`、`prompt`。
- [x] `tools` 三态：`"*"`（所有适用的普通环境工具，排除 Task/委托与执行位置控制工具）、显式列表（可能为空）、无 `inheritTools`。
- [x] 统一对象模型 pin `model?: { providerId, modelId }`；compact 的 `provider/model` frontmatter 被解析器接受并规范化为对象形式。存在 `fallbackModels`、`thinkingLevel`、`maxTokens`。过渡性的 `idleTimeoutSeconds` / `maxDurationSeconds` 仅因当前跨领域接缝消费它们而存在；本阶段不扩展。
- [x] 沿既有 Primary 接缝的来源信息（provenance）：`scope`（`builtin|global|project`）、`projectPath`、`source`、`enabled`、`enabledSource`、`globalEnabled`。定义上没有 `canDelegate`、`permission`、`availability`、`parent` 或深度参数。
- [x] 独立的全局 `AgentOrganization { parents: Record<childId, parentId> }`：严格单父森林，允许指向缺失/禁用智能体的悬空引用，全量映射 id 的注册校验拒绝无效 id、自我父级与长环。
- [x] 相对于当前项目启用集合的后代计算：缺失/禁用的中间节点阻断向其子树的穿透；仅调用方相对的严格后代；环安全。
- [x] 内置仅 `default` 与 `general`；初始组织 `general -> default`；显式保存的空组织真正为空。
- [x] RPC 方法名锁定：`agents.catalog`、`agents.list`、`agents.read`、`agents.create`、`agents.update`、`agents.remove`、`agents.setEnabled`、`agents.resetEnabled`、`agents.transfer`、`agents.organization.get`、`agents.organization.set`。旧的双家族 RPC 名不属于新合同。
- [x] 新增类型化 IPC 通道（`pi-desktop/agent/...` catalog/list/read/create/update/remove/setEnabled/resetEnabled/transfer/organization 以及 `changed` 事件）。旧通道暂时保留以便顺序迁移（见删除清单）；不设永久兼容层。
- [x] `resolveAgentLaunch` 语义：按 id 直接解析（永不按显示名），禁用/缺失时回退到启用的默认行或内置 `default`，永不产生空白 prompt。

证据（stage 1）：

- `pnpm --filter @pi-desktop/shared exec vitest run src/agent-definition.test.ts src/protocol.test.ts` — PASS。
- `pnpm --filter @pi-desktop/shared typecheck` — PASS。
- `ModelSelectionSource`（`"user" | "agent" | "default"`，可空）已添加到 `SessionSummary` 上 `providerId`/`modelId` 旁的同名字段、`AgentSteerRequest.modelSelection`、以及定时任务运行参数上的同名透传字段；`isModelSelectionSource` 只接受这三个已知值。序列化测试：`pnpm --filter @pi-desktop/shared exec vitest run src/model-selection-source.test.ts` — PASS。
- `pnpm --filter @pi-desktop/shared test` — PASS（127 个文件，1631 个测试）。
- 模块拆分（无接口变化）：`agent-definition.ts` 现在是一个 27 行的入口桶文件，重新导出 `agent-definition-types.ts`（202 行：类型 + RPC 面）、`agent-tools.ts`（118：id/启用/工具解析/边界）、`agent-definition-parse.ts`（294：文档解析器）、`agent-organization.ts`（175：森林校验/后代）、`agent-launch.ts`（105：内置 + 启动）。与拆分前文件对照验证导出名一致（80 个导出名）；现有导入路径不变。

## Stage 2 — Rust host-core

- [x] 已实现 `agents.catalog/list/read/create/update/remove/setEnabled/resetEnabled/transfer` 与 `agents.organization.get/set` RPC；旧的双家族 RPC 已删除。（证据：产品 E2E run16 — SO-CREATE / SO-COPY-AS-MINE 经真实 Main → Host RPC 路径行使 create/list/read/remove；见下方 E2E。）
- [x] 目录扫描沿 Primary 接缝（`~/.agents/agents`、项目 `.agents/agents`），带作用域屏蔽与启用来源语义。（证据：产品 E2E run16 — SO-CREATE / S4-DISABLED-NEXUS 在隔离的 HOME/项目中行使目录与启用/禁用；作用域屏蔽边界为单元/合同证据，见上方 stage 1。）
- [x] 组织持久化于 `~/.agents/organization.json`；以相同的校验写入（写入时拒绝无效 id / 自我父级 / 环）。（证据：产品 E2E run16 — SO-CREATE 经 Settings UI 创建组织、重启、重开后仍持久化；写入校验规则为单元/合同证据，见上方 stage 1。）
- [x] 初始组织 `general -> default` 仅在不存在组织文件时物化；显式保存的空组织保持为空。（证据：单元/合同测试，见上方 stage 1 — 未由产品 E2E 证明。）
- [x] 定义配置文件无需兼容过渡；用户数据与历史记录保留。（证据：产品 E2E run16 — SO-CREATE / SO-COPY-AS-MINE 在隔离配置中跨应用重启往返；更广的历史保留边界为上方单元证据。）

## Stage 3 — 智能体运行时

- [x] 根启动与委托使用单一启动/准入路径；用户可根启动任意启用的节点。（证据：产品 E2E run16 — S2-DIRECT-INSPECTOR 与 S3-WRITER 根启动在 Composer 中选择的启用节点。）
- [x] 委托准入 = 当前项目启用集合中调用方相对的严格后代；不穿透缺失/禁用节点。（证据：产品 E2E run16 — S1-LAYERED 仅准入后代；S4-DISABLED-NEXUS 阻断经禁用节点的派发；S5-DANGLING 使悬空父级不被遍历且直接启动不受影响。）
- [x] Task 工具由可达后代 / 现有下级派生；`"*"` 工具展开排除 Task 与位置专用控制工具。（证据：产品 E2E run16 — S1-LAYERED / S3-WRITER 的工具集接线；`"*"` / 非普通工具排除合同亦为 stage 1 单元证据。）
- [x] 深于两层的链可用；零工具协调者可用；并发不被深度上限隐藏。（证据：零工具 — 产品 E2E run16 S3-WRITER（`tools: []` 直接完成；见 E2E 章节的 S3 断言语义）。更深的链 — 产品 E2E run18 S7-DEEP5-PRODUCT（五层链 main -> nexus -> link-a -> link-b -> leaf，逐层派发/合成、brief 隔离、单调深度 dock；见 E2E 章节）。并发上限仍为运行时集成/单元证据（`nested-delegation.test.ts`，见上方 stage 1 证据）— 未由产品 E2E 证明。）
- [x] 模型优先级：主会话显式选择 > 被启动智能体的默认；委托调用自身的 pin > 会话回退。（证据：产品 E2E run16 — S6-MODEL-OVERRIDE：显式根模型覆盖不改变智能体 pin 并记录来源。）
- [x] 权限 = 仅有效的环境/会话值；无逐定义权限字段。运行时收紧会话权限仅作用于新派发与恢复：已在运行的 delegate 保持其启动时捕获的权限范围直至该次运行结束（与 ADR 0354 一致，其中权限为准入时的有效会话值；Composer 在切换时显示“下一轮生效”提示）。（证据：单元/合同测试 — 见上方 stage 1 与 `nested-delegation.test.ts`；合同中不存在逐定义权限字段。run16 未主张产品 E2E 已证明。）
- [x] 系统 prompt 只陈述启动事实；不规定用户的工作风格。（证据：单元证据 — 已迁入 `agent-definition.test.ts` 的宿主 prompt 一致性断言，见下方旧表面删除。未由产品 E2E 证明。）
- [x] 恢复/归属身份在组织编辑后保持稳定；历史记录保留且可读。（证据：产品 E2E run16 — S4-DISABLED-NEXUS 在派发被阻断时保持历史 `TaskList` 管理可用、重新启用后恢复派发；组织编辑归属稳定性边界为运行时集成/单元证据。）

## Stage 4 — UI

- [x] 所有智能体的统一目录/编辑器（无双池 UI）。（证据：产品 E2E run16 — SO-CREATE / SO-COPY-AS-MINE 经单一 Settings 目录/编辑器创建、复制、持久化与删除智能体。）
- [x] 单父森林的组织视图/编辑器，包括以悬空引用原样呈现。（证据：产品 E2E run16 — SO-CREATE 跨重启在其 Settings 章节编辑组织；S5-DANGLING 覆盖合法的悬空父级。）
- [x] 任意启用的智能体可直接从 UI 启动。（证据：产品 E2E run16 — S2-DIRECT-INSPECTOR / S3-WRITER 在 Composer 中选择智能体并直接运行。）

## 旧表面删除（共享侧）— 本轮完成，外部引用已清点

共享侧删除已完成：`primary-agents.ts`、`subagent-definition.ts` 与 `subagent-presets.ts`（及其测试）已删除；旧 frontmatter 字段（`canDelegate`、`inheritTools`、定义上的 `permission`、`availability`、`parent`、`tools: inherit`）仅作为一个解析器中被诊断并忽略的已退休键存在；双目录已消失（一个 `AgentDefinition` 池、一个 `AgentOrganization`）；旧 IPC 通道 `subagent/*`、`primaryAgent/*` 与 `primaryAgent/event/changed` 已从 `protocol.ts` 删除。已删测试文件中有效的断言已迁入 `agent-definition.test.ts`（pin 拼写、回退链、输出上限/超时钳制、影子 id 启动、无名/空白 prompt 启动、宿主 prompt 一致性）与 `nested-delegation.test.ts`（组织派生的候选资格，含 >2 边链与缺失中间节点隔离、委托工具排除、用户直连线形）。通用常量已先在中性名下重新安置：`AgentScope`、`AgentId`/`DEFAULT_AGENT_ID`（会话身份在 `types/common.ts`）、`BUILTIN_DEFAULT_AGENT_PROMPT`（`agent-tools.ts`）、`AGENT_THINKING_LEVELS`/`AgentThinkingLevel`（`types/models.ts`），以及执行常量在 `agent-execution.ts`（`agentModelKey`、`MAX_AGENT_CONCURRENCY`、`MAX_AGENT_PINNED_PROVIDERS`、`MAX_RESUMABLE_CHAINS_PER_AGENT`、`MAX_RESUMABLE_LISTED_FILES`）。执行记录（`SubagentRun`、`Task` 控制通道）与会话权限范围不是定义表面，予以保留。

仍待迁移的外部引用（已汇报，此处未改）：

- `PrimaryAgentId` / `DEFAULT_PRIMARY_AGENT_ID` → `AgentId` / `DEFAULT_AGENT_ID`：`apps/desktop/electron/main/ipc/session-ipc.ts`、`apps/desktop/electron/main/remote/remote-transcript.ts`、`apps/desktop/electron/main/runtime/session-launch.ts`、`packages/agent-runtime/src/{native-pi-session,runtime,sidecar}.ts`、`packages/agent-runtime/src/runtime{-context-rebuild,-context-undo}.test.ts`、`packages/host-runtime/src/launch-resolver.ts`。
- `BUILTIN_PRIMARY_AGENT_PROMPT` → `BUILTIN_DEFAULT_AGENT_PROMPT`：`packages/agent-runtime/src/mode-prompts.ts`（+ 测试）、`packages/host-runtime/src/launch-resolver.test.ts`。
- `BUILTIN_PRIMARY_AGENT_ID` → `BUILTIN_DEFAULT_AGENT_ID`：`packages/host-runtime/src/host-ports.test.ts`、`packages/host-runtime/src/launch-resolver.test.ts`。（更新：host-core 中的 Rust 兼容别名 `BUILTIN_PRIMARY_AGENT_ID` 此后已被彻底删除；每个生产用处均直接使用 `BUILTIN_DEFAULT_AGENT_ID`（同一 `"default"` 值）。）
- `SubagentThinkingLevel` → `AgentThinkingLevel`、`SUBAGENT_THINKING_LEVELS` → `AGENT_THINKING_LEVELS`：`packages/agent-runtime/src/{runtime,subagent,subagent-model-binding,subagent-progress}.ts`、`packages/agent-runtime/src/delegation-recovery.ts`、`apps/desktop/src/components/settings/AgentEditorSheet.tsx`。
- `subagentModelKey` → `agentModelKey`：`packages/agent-runtime/src/{runtime,sidecar,subagent-definitions}.ts`、`packages/host-runtime/src/launch-resolver.test.ts`。
- `normalizeSubagentName`：`packages/agent-runtime/src/delegation-history.ts`、`delegation-recovery.ts`（运行时拥有的 helper，无共享替代）。
- `MAX_SUBAGENT_PROVIDERS` → `MAX_AGENT_PINNED_PROVIDERS`：`packages/agent-runtime/src/subagent-definitions.test.ts`；`DEFAULT_SUBAGENT_IDLE_TIMEOUT_SECONDS` → `DEFAULT_AGENT_IDLE_TIMEOUT_SECONDS`：`packages/agent-runtime/src/runtime.test.ts`。
- Electron 本地的 `PrimaryAgentFallbackReason`（在 `apps/desktop/electron/main/runtime/primary-agent-launch.ts`）→ 共享的 `AgentLaunchFallbackReason`（`agent-launch.ts`）。
- 脚本 fixture（最后一次过手不得重复写入）：`scripts/e2e/composer-agent-layout.tsx`、`scripts/e2e/fixtures/composer-agent-layout-{api,store}.ts`（`PrimaryAgentDefinition`、`primaryAgentCatalog`）、`scripts/e2e/tool-review-inline.tsx`（`subagentList`）。
- Rust 旧 RPC 已迁移：`agents.update` / `agents.read` / `agents.remove` / `agents.setEnabled` 在 `crates/host-core/src/rpc/mod.rs`（约 5313-5360）现由统一的 `st.agents` 支撑，生产调用方在 `apps/desktop/electron/main/ipc/agent-definition-ipc.ts`，且 `crates/host-core/src/user_subagents.rs` 已删除。`agents.setScope` 无 handler、无生产或测试消费者。`agents.disabledBuiltins` 与 `agents.active` 同样无 handler、无生产调用方；它们仅作为测试 mock 存活（`jev-session-launch.test.mjs`、`isolated-session-launch.test.mjs`、`session-permission-scope-launch.test.mjs`），本轮保持不变。

揭露（Reveal）：`IPC.invoke.agentReveal`（`pi-desktop/agent/reveal`）已在共享侧新增，带 `AgentRevealParams`/`AgentRevealResult`，复用 `AgentRead`/`AgentTarget` 形状（`{ id } & AgentTarget` → `{ ok }`）。未新增 `agents.*` reveal RPC；Electron 从权威的 `agents.read` 来源解析路径，并在 `showItemInFolder` 之前校验（handler 由 host/Electron 所有者接线）。

## 最终旧表面删除清单

- [x] 共享侧：`PrimaryAgentDefinition`/`SubagentDefinition` 解析器+类型与旧 IPC 通道已删除（Rust 旧 RPC 已迁移至统一 `st.agents` 表面 — 见上方清点）。
- [x] 共享侧旧 IPC 通道已删除（见上方清点）。
- [x] 共享侧：`PrimaryAgentDefinition`、`SubagentDefinition`、`UserSubagentRecord`、`UserSubagentInput`、`parseSubagentDefinition`、`resolveSubagentToolNames`、subagent 预设与旧启用存储已从共享层删除。
- [x] 运行时 `@deprecated` 别名已从 `packages/agent-runtime/src/subagent-definitions.ts` 删除（`loadSubagentDefinitions`、`resolveSubagentProviders`、`subagentDefinitionDir`、`UserSubagentDocument`、`LoadSubagentOptions`）：生产调用方现直接使用 `resolveAgentProviders`，且 `git grep -n -E 'resolveSubagentProviders|loadSubagentDefinitions|subagentDefinitionDir|UserSubagentDocument|LoadSubagentOptions' -- ':!docs'` 返回零命中。
- [x] 运行时内已死的目录加载器已从 `packages/agent-runtime/src/subagent-definitions.ts` 删除（`loadAgentCatalog`、`LoadAgentCatalogOptions`、`UserAgentDocument` 及其文件/组织文件 helper）：零生产调用方（已由全仓 grep 验证；只有其自身测试与一条启动路径接线断言引用过它），且其合并语义与 host-core 扫描路径分歧，后者是唯一目录来源。`resolveAgentProviders`、内置行与定义目录 helper 保留。
- [x] 旧表面无永久兼容垫片残留（上方注记的 `agents.active` / `agents.disabledBuiltins` 测试 mock 是测试替身中的未用分支，不是生产垫片）。

## E2E — 产品路径运行（run16，2026-12-22）

- 被测源码：HEAD `1ce90cd8e` 加上未提交工作树变更（统一智能体重构，运行时 246 条 `git status` 记录；运行期间未改生产代码）。
- 基线（Base）：`1ce90cd8e`（分支 `jorkey/integration`）。
- 套件：`scripts/e2e-agent-organization-product.mjs`（全量运行，退出码 0；未使用 `PI_ORG_E2E_FORCE`）— **11/11 PASS**：SO-CREATE、SO-COPY-AS-MINE、S1-LAYERED、S1-DOCK、S1-LEAF-ISOLATION、S2-DIRECT-INSPECTOR、S3-WRITER、S4-DISABLED-NEXUS、S5-DANGLING、S6-MODEL-OVERRIDE、RENDERER-EXCEPTIONS。
- 结果：PASS（11/11，退出码 0）。S3-WRITER 断言语义：`tools: []` 的 writer 获得零*普通*工具；执行位置工具（TodoWrite、asktool、ToolSearch 等）在 `AGENT_NON_ORDINARY_TOOLS` 合同下豁免（`packages/shared/src/agent-tools.ts`；在 `scripts/e2e-agent-organization-product.mjs` 的 S3-WRITER 中断言）。writer 线上出现任何普通工具仍会使断言失败。
- 环境：真实构建的 Electron Renderer + Preload + 生产 Main + AgentSidecar + HostProcess + Rust/SQLite + Git，隔离的临时 HOME/profile/dataDir。唯一模型 mock 是回环 SSE fixture（`scripts/e2e/agent-organization-model.mjs`）；provider 经 Host RPC 外部边界一次性种子化。智能体定义与组织仅经真实 Settings UI 创建。未使用真实 provider、未使用用户的运行中 Desktop 实例；未运行 `verify:ui:*`。
- 剩余风险：这 11 个产品场景未行使的行为（深于两边的链、并发上限、权限解析、prompt 内容规则）依赖上方 stage 清单命名的单元/运行时集成证据，不依赖本次产品运行。真实 provider 与用户实例行为仍未验证。

## E2E — 设置层扩展（2026-12-22，run17）

- 被测源码：HEAD `8327c37fb`（`jorkey/integration`）加上既有的未提交审计修复工作树（构建产物 `apps/desktop/out` 与 host 二进制早于本任务的编辑；本任务未改生产代码 — 仅改 `scripts/e2e-agent-organization-product.mjs`、`scripts/e2e/agent-organization-ui.mjs` 与本文档）。
- 基线（Base）：`e98d83a05f7ed048a1d54611e169dca450b59579`（`origin/main`，按运行器来源采集记录）。
- 套件：`scripts/e2e-agent-organization-product.mjs`（全量运行，退出码 0，未用 `PI_ORG_E2E_FORCE`）— 单次运行 **16/16 PASS**：11 个 run16 场景加上 SO-CYCLE-REJECT、SO-EDIT-CLEAR-RESTART、SO-GENERAL-TOGGLE、SO-DIAGNOSTICS、SO-PROJECT-SWITCH。`--check` PASS；编辑过的脚本按仓库配置被 biome 忽略（既有）、`node --check` 干净。
- 新场景证据（全部断言均为产品可见 UI/线形）：
  - SO-CYCLE-REJECT：探得行为是成环的父级选项仍被提供（`parentChoicesFor`），`agent-org-issues` 警报渲染 “Organization cycle: org-inspector -> org-nexus -> org-main -> org-inspector”，且组织 Save 保持禁用。取消后，三个组织选择读回不变（No parent / Organization Main / Organization Nexus）。
  - SO-EDIT-CLEAR-RESTART：Inspector 经真实编辑器表单编辑（prompt 追加标记、工具 Read+Glob+Grep -> Read+Grep、模型 pin inspectorPin -> override）；应用重启后重开的 prompt 与编辑文本逐字一致，行元数据显示 `tools: Read, Grep`。随后父级清空为 No parent（root），重启：行不再显示 `Parent:` 元数据，组织选择读为 “No parent (root)”。直接 Composer 启动随后在编辑过的 override pin 上以编辑过的 persona 完成真实一轮，Read 被提供、Glob 不再被提供、fixture 内容被读取。
  - SO-GENERAL-TOGGLE：内置 `general` 禁用后，其行开关关闭，Composer 选择器的 option id 恰为 `[default, org-inspector, org-main, org-nexus, org-writer]`；重启后 `general` 仍禁用且仍缺席；重新启用后恢复到选择器列表。未断言 RPC 层持久化细节。
  - SO-DIAGNOSTICS：四个文件种子化到隔离 HOME 的 agents 边界（一份缺 description、两份同 id `org-diag-dup`、一份格式良好的邻居），应用重启。设置诊断注记读为 “3 agent definition notices; review the listed files”，其 tooltip 标题每项问题携一行 `path: message` — 畸形文件名带 `missing-description`，两个重复文件名带 `duplicate: agent id "org-diag-dup" ...`。种子邻居行（`org-diag-neighbor`）渲染为启用，既有 `org-main` 行不受影响。随后在 `finally` 中删除种子文件。
  - SO-PROJECT-SWITCH：探得的可复用机制是设置页自身项目选择器（`AgentProjectPicker` / `useAgentProjects`：当前 + 已注册项目），它作用域化目录与每个启用开关。项目 B 仅被*注册*（重启边界上的 `projects.create`）；应用工作区全程保持项目 A — 这是应用内设置项目视图切换，**不是**工作区切换，也不是降级的跨启动形态。证据：基线时 writer 在两视图均启用；B 视图选中时禁用；切回 A 显示重新启用；再切回 B 仍禁用；末尾清除 B 覆盖（A 视图启用）。
- NOT RUN：五个新场景无一。SO-PROJECT-SWITCH 的降级跨启动变体未运行，因为选择器形态已被证明可行；若需要真正的工作区切换，它仍是回退形态。
- 环境：macOS arm64，Node v24.12.0；真实构建的 Electron + 生产 Main + AgentSidecar + HostProcess + Rust/SQLite + Git，隔离的临时 HOME/profile/dataDir；唯一模型 mock 是回环 SSE fixture；无真实 provider、无用户运行中 Desktop 实例、无 `verify:ui:*`、无提交或推送。
- 剩余风险：SO-PROJECT-SWITCH 未证明应用工作区变化下的 Composer 作用域（选择器切换按设计仅限设置视图）；诊断细节超出计数者仅由注记 tooltip 标题承载，与生产渲染一致。其余承自上方 run16 剩余风险注记。

## E2E — 深链 + dock 控制 + 重启图片续跑（2026-12-22，run18）

- 被测源码：HEAD `8327c37fb`（`jorkey/integration`）加上既有的未提交审计修复工作树（构建产物 `apps/desktop/out` 与 host 二进制早于本任务编辑；本任务未改生产代码 — 仅改 `scripts/e2e-agent-organization-product.mjs`、`scripts/e2e/agent-organization-ui.mjs`、`scripts/e2e/agent-organization-model.mjs` 与本文档）。
- 基线（Base）：`origin/main`，按运行器来源采集记录（具体基线 sha 在运行的 RESULT 来源中）。
- 套件：`scripts/e2e-agent-organization-product.mjs` 全量运行，退出码 1 — 最终运行 **18/19 PASS**：16 个 run17 场景全过，加上新增的 S7-DEEP5-PRODUCT 与 S8-DOCK-CONTROL；S9-CONTINUE-RESTART-IMAGE 因真实产品缺陷 FAIL（见下），如实记录、不弱化断言。`--check` PASS（14 项脚本检查 + 5 条接缝）。共三轮全量运行：run18a 暴露本任务自身造成的两个 harness bug（`readDockRows` 模板字面量中丢失的 `\s` 转义把空白正则变成了 `s` 串正则，以及一个把面板 handler 的 `preventDefault` 误认作拒绝的粘贴接受检查），外加点击行 Stop 时 S8 dock 处于折叠状态；run18b 使 S8 完全通过并暴露 S7 历史回声细微差别与 S9 线形缺陷；run18c 为上方记录的最终状态。运行间的 harness 修复仅改测试脚本，从未改生产代码或关于产品行为的断言（S7 隔离断言现允许协调者自身发出的 Task 调用 — 在其扁平化历史中可见 — 回显其直接子级的 brief，而其他每一层 brief 哨兵、根 prompt 与仅根 token 仍被禁止）。
- 新场景证据（全部断言均为产品可见 UI/线形）：
  - S7-DEEP5-PRODUCT PASS：链上智能体经 Settings UI 创建（org-link-a、org-link-b、org-leaf、org-leaf-sib；组织 main -> nexus -> link-a -> link-b -> leaf，sibling 也在 link-b 之下）。模型 fixture 由一张参数化层表（persona + 自身 brief 标记）驱动该链，而非逐层分支。线形证据：五个 pin 全部使用，无会话默认模型；每层请求仅携自身 brief（加其自身 Task 调用回显的直接子级 brief）；无层看到根 prompt 或仅根 token；leaf 被提供 Read，其 post-Read 请求含 fixture 文件内容；根最终 assistant 文本恰各携一次 ORG-CHAIN-SYNTH-1/2/3 与 ORG-CHAIN-LEAF-REPORT。Dock 证据（泛化的 S1 读取器，任意深度）：DOM 顺序 4 行、深度 0,1,2,3，标题为四个 Task 描述，行数等于根会话之外的四个活跃委托数。
  - S8-DOCK-CONTROL PASS，三段均经真实 DOM 控件：
    - steer-leaf：leaf 的 Read 流被 fixture hold 挂起期间，leaf transcript 面板 Composer（placeholder “Message the running subagent…”，Send aria “Send to subagent”）接受输入文本与真实 CDP Send 点击；leaf 下一请求携 steer 文本与 Read 结果，四祖先 pin 在 steer 时刻均无新请求。
    - stop-leaf：link-b 向被挂起的 leaf 与 sibling leaf 扇出；leaf 的 dock 行 Stop 按钮（紧凑 `button.stop-btn`，行类型 `active`）在 hold 仍开启时以真实 CDP 输入点击 — 无需释放 hold 即可使 stop 结算。sibling 完成，根投递携 stop 报告（由中止委托合成的 `ORG-CHAIN-STOPPED`）与 sibling 合成，已停止 leaf 未贡献完成报告，空闲后 dock 清空。
    - stop-branch：运行中的协调者分支（org-link-a）从其 dock 行停止；整棵子树执行消失，根收到分支 stop 报告，dock 清空，随后新会话中的一轮全新普通链运行完成（无孤儿）。
  - S9-CONTINUE-RESTART-IMAGE FAIL（真实缺陷，段在失败断言处停止）：普通链一轮完成；真实应用重启后，深层 leaf 的 transcript 页签重开且历史可见（leaf 报告在场）。经真实 DOM 粘贴事件粘贴的 1x1 PNG 在面板 composer 条中暂存，输入文本并点击 Send；leaf 续跑请求到达时携文本但**结构化图片部件为零**，leaf 回答 `ORG-CHAIN-IMAGE-DONE (no-image-part)` — fixture 的无图片分支，在记录层证明线形。根因，已在源码核实：Electron main 将子代理图片准备到 `attachments`（仅引用、无字节）与单独携 base64 的 `images` 字段（`prepareSubagentImages`，agent-ipc.ts），但 sidecar 对 `agent.steerSubagent`/`agent.continueSubagent` 仅转发 `params.attachments`（`packages/agent-runtime/src/sidecar.ts` 从不读取 `params.images`），而运行时的 `parseChildInputImages`（delegation-user-input.ts）仅接受 `attachments[].data` — renderer/main 路径从不填充该字段。既有单元证据（delegation-convergence.test.ts 的图片续跑用例）直接在运行时 API 注入 `data`，绕过 main+sidecar，故在产品路径丢图时仍绿。同一丢图影响带图面板 steer（共用 `parseChildInputImages`）。这是属主批次的产品缺陷；场景断言未弱化以求通过。
- NOT RUN：
  - S9 草稿持久化子断言：真实重启前后对两 Composer 探得（主 Composer 与 leaf 面板中输入未发送标记文本）。重启后两草稿均消失 — 语义一致、非缺陷：主 Composer 缓存按合同仅存于 renderer 内存（“Nothing here is written to disk; a full renderer reload still starts blank”，composer-draft-cache.ts），子代理面板草稿同样按委托/会话重置（useSubagentComposerController 的 identity-reset 效应）。在场景细节中记录为 NOT RUN（`draftProbe`），从未强行。只有分裂（主保留、面板丢失）才会被报告为缺陷；未发生。
  - S9 祖先计数与面板可见性尾断言（在图片部件断言之后）：因场景在上方缺陷处停止（按不弱化规则）未到达。
  - S8 任一段：每个探得控件都存在于真实 DOM（leaf 与协调者分支的 dock 行 Stop；面板 Composer steer），故无段回退为 NOT RUN，无 IPC 调用替代点击。
- 环境：macOS arm64，Node v24.12.0；真实构建的 Electron + 生产 Main + AgentSidecar + HostProcess + Rust/SQLite + Git，隔离的临时 HOME/profile/dataDir（为失败的 S9 截图保留）；唯一模型 mock 是回环 SSE fixture；无真实 provider、无用户运行中 Desktop 实例、无 `verify:ui:*`、无提交或推送。
- 剩余风险：S9 图片缺陷同路径覆盖带图 steer（因 S8a 为纯文本 steer，本次未证明）；在属主批次转发 `images`（或填充 `attachments[].data`）于 sidecar/main 边界之前，向运行中或已结算子代理的面板图片输入静默降级为纯文本。其余承自 run17 剩余风险注记，唯深于两边的链现由 S7 产品 E2E 证明。

## E2E — S9 图片续跑修复（2026-12-22，run19）

- 被测源码：HEAD `8327c37fb`（`jorkey/integration`）加上既有的未提交审计修复工作树与本修复本身：`packages/agent-runtime/src/sidecar-subagent-input.ts`（新增边界适配器）、`packages/agent-runtime/src/sidecar.ts`（steer/continue 接线）、`packages/agent-runtime/src/sidecar-subagent-input.test.ts`（新增单元测试）与本文档。未改 Electron main 的发出形状、运行时的 `parseChildInputImages` 或任何 S9 断言。
- 基线（Base）：`e98d83a05f7ed048a1d54611e169dca450b59579`（`origin/main`），按运行器来源采集记录。
- 套件：`pnpm build:js` PASS；`@pi-desktop/agent-runtime` 类型检查 PASS；定向 vitest PASS（新增 sidecar-subagent-input 6 个测试，加 delegation-convergence 与 sidecar-prompt）；`--check` PASS；`scripts/e2e-agent-organization-product.mjs` 全量运行，退出码 0 — **19/19 PASS**，含 S9-CONTINUE-RESTART-IMAGE（run18：18/19）。
- 根因（run18，修复前已在源码确认）：Electron main 的 `prepareSubagentImages`（agent-ipc.ts）在同一顺序的同一 `prepared` 数组上发出两个字段 — `attachments` 仅携持久引用（无字节），单独的 `images` 字段携 base64 — 而 sidecar 对 `agent.steerSubagent`/`agent.continueSubagent` 仅转发 `params.attachments`（`params.images` 从不读取），运行时 `parseChildInputImages` 仅接受 `attachments[].data`。既有运行时层单元证据直接注入 `data`，绕过 main+sidecar，故在产品路径丢图时仍绿。
- 修复（单一边界层）：sidecar 现于任一运行时调用前经 `resolveSubagentInputAttachments` 规范化线形 — 按序对应的 `images` 项填充缺失的 `attachments[].data`（与缺失的 `mimeType`）；已携 `data` 的 attachment 永不被覆盖；无 `images` 字段时（无头直调形态）attachments 原样通过。运行时校验（`parseChildInputImages` 中的图片上限、mime 检查）未动且仍在下游。
- 本运行 S9 证据：真实重启后，深层 leaf 经面板粘贴+发送续跑；leaf 续跑请求携 `imagePartCount: 1` 与图片文本（run18：图片部件为零，fixture 回答其无图片分支）；续跑结果在 transcript 面板可见；续跑间祖先请求数不变（org-model-main 3、org-model-nexus 4、org-model-link-a 4、org-model-link-b 4；leaf 2 -> 3）。run18 从未到达的尾断言（祖先计数不变性、面板可见结果）现未弱化地通过。
- NOT RUN：
  - S9 草稿持久化子断言：与 run18 相同的语义一致探得（两 Composer 跨重启均仅 renderer 内存；记录于场景细节 `draftProbe`/`notRunSegments`，从未强行）。这仍是唯一 NOT RUN 段。
  - 无产品 E2E 段以图片 steer 运行中的 leaf（S8a 为纯文本 steer）；带图 steer 走相同的规范化路径，由新增边界单元测试（steer 用例）覆盖，而非专用产品段。
- 环境：macOS arm64，Node v24.12.0；真实构建的 Electron + 生产 Main + AgentSidecar + HostProcess + Rust/SQLite + Git，隔离的临时 HOME/profile/dataDir；唯一模型 mock 是回环 SSE fixture；无真实 provider、无用户运行中 Desktop 实例、无 `verify:ui:*`、无提交或推送。

## 剩余风险

- 根 `fallbackModels` 仅启动时：根定义的 `[model, ...fallbackModels]` pin 在会话启动时一次性选定；若被启动模型随后失败，运行中无回退。
- 升级前持久化、重启后在隔离会话恢复的嵌套可写链以 `lineage_unverified` 被拒（fail-closed、无自愈），因其升级前行不携可验证的 worktree 所有者；根拥有的旧链不受影响。

## 最终回归记录（2026-12-22）

- 被测源码：HEAD `1ce90cd8e`（`jorkey/integration`）加上未提交的统一智能体工作树（验证开始时 250 条 `git status` 记录；之后唯一变更是 `packages/agent-runtime/src/subagent-definitions.ts` 的 EOF 空行修复，以 `git diff --check` 与其单文件测试复核 — 行为中性）。
- 基线（Base）：`1ce90cd8e`。
- 套件：单次运行，2026-12-22 16:46–16:54 Asia/Shanghai，无重试、无 FORCE：
  - `pnpm build:js` PASS；desktop 类型检查 PASS；`pnpm lint` PASS。
  - 包测试全过：shared 1568、agent-runtime 2147、host-runtime 210、agent-host 66、i18n 28。
  - `cargo test -p host-core --locked agents` — 45 passed。（host-core 全套此前在同一源码运行：1200 passed，唯一失败为对截止敏感的 flaky、单次复跑通过；本轮未重跑全套。）
  - E2E：nested-delegation 24/24；fullstack 33/33；subagents 82/82；agent-organization-product 11/11（`force=false`）。
  - Desktop 全套：5451 个测试，5442 passed，9 failed，0 skipped。9 个失败逐项对应此前在基线 `b41514e33` 确认的失败清单：
    - `apps/desktop/test/agent-runtime-bundle-package.test.mjs:81` — “split sidecar starts outside node_modules and loads native session chunks on demand”（split sidecar 体积断言）。
    - `apps/desktop/test/anthropic-oauth-retry.test.mjs:139` — “token requests identify the client instead of inheriting a browser User-Agent”。
    - `apps/desktop/test/plugin-action-slots.test.mjs:95` — “a bar keeps exactly its host keys when no plugin adds to its slot”。
    - `apps/desktop/test/plugin-action-slots.test.mjs:133` — “past three items a side folds the rest into a ⋯ menu at the bar's outer end”。
    - `apps/desktop/test/plugin-action-slots.test.mjs:169` — “a reply's items act on the answer message the host keys act on”。
    - `apps/desktop/test/session-transcript-empty-read.test.mjs:52` — “the empty read is retried once and then recovered instead of committed”。
    - `apps/desktop/test/transcript-style.test.mjs:341` — “stopping a turn undoes an unanswered prompt or settles the partial reply”。
    - `apps/desktop/test/transcript-style.test.mjs:605` — “conversation minimap hides until content overflows one viewport”。
    - `apps/desktop/test/vendor-oauth-login.test.mjs:870` — “the pi-ai OAuth catalog supplies wire identities, not model limits”。
- 结果：本轮统一智能体范围全过；9 个 desktop 失败为基线失败，非本轮引入。披露：别名清理轮中产品 E2E 首跑在 S4/S6 flake、同一代码复跑 11/11；本收尾轮单次 11/11 通过。
- 环境：macOS arm64，Asia/Shanghai；E2E 使用隔离临时 HOME 加回环 SSE 模型 fixture，与真实 Host/SQLite/Git 配合；无真实 provider、无用户运行中 Desktop 实例；未运行 `verify:ui:*`。

## 工业级审查与最终回归记录（2026-12-22）

- 被测源码：`jorkey/integration` @ `8327c37fb` 加上未提交的审计修复工作树（窄幅复跑时点为 77 个文件、+4724/-982；该时点 `git status` 还包含新增的未跟踪文档/测试文件）。
- 基线（Base）：`origin/main` `e98d83a05`（产品 E2E 来源溯源基线），与桌面基线 `b41514e33` 的 9 项已知失败（见下方最终结果表的 desktop 行）。
- 环境：darwin-arm64、Node v24.12.0、cargo 1.94.1；真实 Electron/Host/SQLite/Git 隔离实例加回环模型。
- 审计闭合：
  - Phase 1：13 条不变量成立；别名、死 loader 与 deprecated 字段已清理；`normalizeMode` 存储折叠与已删除的 mode echo 如实记录，不包装为兼容层。
  - Phase 2：3 个 P1 + 5 个 P2 关闭——root `maxTokens` 生效、目录失败降级统一、Rust 扫描诊断覆盖 retired-key、IPC scope 统一、resume enabled 检查就位、提示词能力陈述修复。
  - Phase 3：2 个 P1 + 2 个 P2 关闭——owner 解析为单一谓词并以持久化的 `sessionWorktree` 事实为依据、隐式消费统一谓词、谱系无深度上限、创建窗口复查；F10 回归由该低熵修复消除，自该时点起全栈 36/36 起全绿。
  - 复核：三路独立复核确认可交付，下方接受残余清单保留为已知项。
- 验证期新发现并修复：S9 产品 E2E 暴露图片附件跨进程丢失，修复为 sidecar 单一边界适配（见上方 run19 章节），产品 E2E 现 19/19。
- 最终结果：

| 检查 | 范围 | 结果 |
| --- | --- | --- |
| `pnpm build:js` | 构建 | PASS |
| 类型检查（desktop、shared、agent-runtime、host-runtime） | 类型检查 | PASS |
| `pnpm lint` | Lint | PASS |
| 单元测试 | shared | 1570 passed |
| 单元测试 | agent-runtime | 2169 passed |
| 单元测试 | host-runtime | 218 passed |
| 单元测试 | i18n | 28 passed |
| 单元测试 | plugin-sdk | 382 passed |
| 单元测试 | plugin-devkit | 52 passed |
| 单元测试 | voice-runtime | 51 passed |
| 单元测试 | racp | 33 passed |
| 单元测试 | agent-host | 66 passed |
| 单元测试 | pi-host | 68 passed，1 skipped |
| 单元测试 | desktop | 5443 passed / 9 failed（共 5452）；9 个失败恰为基线 `b41514e33` 同名失败 |
| 单元测试 | docs | 13/13 PASS |
| `cargo fmt --check` | Rust 格式 | PASS |
| `cargo test -p host-core --locked` | host-core | 1204 passed，6 ignored |
| `cargo clippy -p host-core --all-targets` | clippy | 仅 `crates/host-core/src/sessions.rs` 1 条既有警告 |
| E2E nested delegation | E2E | 34/34 PASS |
| E2E fullstack | E2E | 54/54 PASS |
| E2E subagents | E2E | 82/82 PASS |
| E2E agent-organization product | E2E | 19/19 PASS |
| E2E send-now subagents | E2E | 2/2 PASS |
| `git diff --check` | 空白检查 | PASS |

- 接受残余（已知项，不隐藏）：
  - root `fallbackModels` 仅启动期择一，无运行时中途 fallback。
  - 运行中权限切换仅作用于新派发/续行（UI 已提示、规格已明示）。
  - 升级前持久化嵌套可写链在隔离会话重启续跑时 fail-closed 被拒（安全方向），root-owned legacy 不受影响。
  - `crates/host-core/src/sessions.rs` 的 clippy 既有警告 1 条。
- NOT RUN：
  - `verify:ui:*` 未授权、未跑。
  - 真实供应商与用户运行中桌面实例未跑；上方全部 E2E 均仅用回环 fixture。
- 排除范围：按用户决定未做第 8/9/10/12 节（性能浸泡、生成式/变异测试、真实模型行为评估、覆盖率规划）。
