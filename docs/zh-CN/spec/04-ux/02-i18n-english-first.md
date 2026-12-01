# 02. i18n（英语优先）

> **翻译说明：** 本页是与 [英文源规格](/spec/04-ux/02-i18n-english-first) 一一对应的机器辅助翻译。代码、协议字段和标识符保持原文；如翻译与英文源事实有歧义，以英文版本为准。

## 1. 政策

PI-Desktop 是一款全球产品。

- **默认区域设置：** `en`
- **支持的外壳语言：** `en` 与 `zh-CN` —— 唯一随包发布的外壳目录、产品更新日志目录
  以及打包的 Electron/Chromium 语言环境包
- **源语言：** 英语
- **specs/UI/source 字符串的创作语言：** 英语
- `zh-CN` 是英文源的翻译；英语同样是所有其他操作系统语言的回退
- 支持语言的缩减、操作系统标签映射以及已保存偏好的兼容性记录在 ADR 0345（D674）中

## 2. 框架要求

UI 必须使用 **i18next + React-i18next** (D012)。

规则：

1. 没有硬编码的面向用户的英文句子长期散落无 ID
2. 每个可见的字符串都有一个稳定的键
3. 区域设置切换不得需要代码编辑
4. 每个已发布语言都具有与英语相同的扁平化键集合
5. 插值变量名称和集合在每个语言环境中都匹配
6. 日期和时间使用活动应用程序区域设置而不是主机默认值
7. Electron 应用程序菜单自定义标签和渲染器窗口控件
   使用目录键；本机角色标签可以使用 Electron/OS 本地化
8. 已发布语言集合是同一个事实：渲染器注册表、产品更新日志目录
   和打包的 Electron 语言环境包一起跟随 `en` + `zh-CN`（§3.1）

规范的思考等级值是可见字符串规则的一个有意例外：Composer、模型配置和
委派界面直接显示协议值 `off`、`minimal`、`low`、`medium`、`high`、`xhigh`
和 `max`。这些稳定的技术值不得加入语言目录或进行翻译。

## 3. 目录结构

```text
packages/i18n/src/locales/
├── en/index.ts
└── zh-CN/index.ts
```

英文目录是翻译目录的源类型。`packages/i18n` 中的注册表列出每个已发布语言（id、
本地名称、英文名称）。自动化测试会校验每个已发布语言的目录键和插值变量一致性。
新增支持语言只需加一份目录和一行注册表；语言选择器读取该注册表。

### 3.1 语言解析与已保存偏好

英语是源目录、默认值和回退。

- 「跟随系统」通过主进程 (`app.getLocale()`) 解析操作系统区域设置。
  每个中文标签 —— `zh`、`zh-CN`、`zh-Hans`、`zh-SG`、`zh-TW`、`zh-Hant`、
  `zh-HK`、`zh-MO` —— 解析为 `zh-CN`；其他任何标签解析为 `en`。
- 已保存的显式选择通过同一张表解析：保存的 `zh-TW` 读取为 `zh-CN`，
  已不再发布的 id（`tr`、`de`、`es`、`fr`、`ko`、`pt-BR`）读取为 `en`，
  与操作系统区域设置无关。
- 解析是对已保存值的读取时归一化。旧 id 在存有 `AppSettings.language` 的位置仍可读取；
  应用不会迁移、改写或删除已保存的偏好，选择器按有效语言呈现它。
  选择任一选项保存的是已发布的 id。
- 只有两种已发布语言时，语言选择器只列出「跟随系统」、English 和 简体中文；
  已移除的语言不会再作为选项出现。

## 4. 关键约定

```text
domain.section.item
```

示例：

- `chat.composer.placeholder`
- `settings.providers.add`
- `plugins.permissions.fs.write`
- `errors.tool.denied`
- `composer.mode.agent`
- `composer.mode.plan`
- `plan.approval.title`
- `plan.approval.artifactPath`
- `plan.approval.openArtifact`
- `plan.approval.approve`
- `plan.approval.reject`
- `plan.approval.permissionAutoWarning`
- `settings.shell.default`
- `settings.shell.unavailable`
- `errors.COMMAND_SHELL_CHANGED`
- `errors.COMMAND_SHELL_INVALID`
- `errors.SHELL_NOT_FOUND`
- `errors.PLAN_ARTIFACT_WRITE_FAILED`
- `errors.PLAN_EXECUTION_INTERRUPTED`
- `errors.PLAN_REQUIRES_INTERACTIVE_SESSION`

## 5. 非 UI 语言界面

同样是英语优先：

- docs/spec
- ADR
- 提交消息
- issue/PR 模板
- 插件示例文档
- 核心产品中的命令标题

插件身份文案（`manifest.i18n`）由宿主解析（ADR 0267）。插件自有界面从宿主语言自行
本地化（`pi.app.getLocale`，ADR 0280）。扁平身份字段仍须提供英文。插件身份契约
保持 `en` + `zh-CN`：每个中文外壳语言在到达插件界面之前都归一化为 `zh-CN`，
英语保持契约回退，插件无需为任何其他外壳语言提供翻译。

## 6. 验收

1. 应用在每个非中文操作系统语言下以英语启动，在任何中文操作系统语言下以简体中文启动
2. 英语与简体中文目录存在，英语为源
3. 切换架构支持额外语言；新增已发布语言是一份目录加一行注册表，而不是重写选择器
4. 核心 UI 路径无中文硬依赖
5. 目录测试拒绝丢失键或不匹配的插值变量
6. 导入、项目和临时会话在每个已发布语言中公开本地化的可见和无障碍标签
7. macOS 系统菜单自定义命令和 Windows/Linux 窗口控件在每个已发布语言中公开本地化标签
8. 启动启动画面和渲染器崩溃 chrome 使用目录键（`app.starting`、
   `app.shellName`、`app.tagline`、`app.uiCrashed`）；项目、临时会话
   和无会话空主页的英雄标题/副标题在每个已发布语言中都有翻译
9. 用户可见的目录文案优先使用朴素的产品语言，而不是内部工程术语
   （`host`/`backend`/`repo refresh`/`workspace`，在 UI 已经说项目的地方）。
   状态、空状态、错误和设置提示说明发生了什么以及下一步该做什么 (D149)
10. 主代理选择器、Bash/Auto 变更警告、外壳目录/不可用状态以及故障关闭恢复
    在每个已发布语言中都有匹配的键；不发布任何聊天操作模式键或命令。
    *（历史 —— D670 / ADR 0343：Agent/Plan/Goal 选择器、合约状态、
    批准模式操作以及 Plan/Goal 错误码已移除。）*
11. 已移除语言的已保存语言 id 无需迁移即可安全解析 —— `zh-TW` 为简体中文，
    `tr` / `de` / `es` / `fr` / `ko` / `pt-BR` 为英语且与操作系统区域设置无关 ——
    同时选择器只列出「跟随系统」、English 和 简体中文
