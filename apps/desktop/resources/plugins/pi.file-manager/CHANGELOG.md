# Changelog

## 0.5.3-pi.1 — PI-Desktop local revision

This section is local to the copy bundled with PI-Desktop. It is not an
upstream release: the base is upstream 0.5.2 (`d36ebe9f`, see `UPSTREAM.md`)
and the version is deliberately below the next stable release, so the
marketplace can still offer a newer upstream build as an update.

- **In-pane way back after a host open request**: when the host asks the view
  to show a file, the left file list is collapsed and persisted. If that file
  then cannot be opened — for example right after a project switch — the pane
  used to keep only its "type a search term" hint, and the only way back was
  the same small toolbar toggle that had just collapsed the list. The empty
  state now offers **Show file list** next to the hint when, and only when,
  the list is collapsed and no file is open; an open file still keeps the list
  collapsed as before.
- **Host open requests resolve against the current project**: the group the
  view is displaying can lag behind `workspace.get()` right after a project
  switch, and a relative path used to be resolved against the previous
  project's primary root — opening a same-named file of the previous
  project, which the following poll then cleared away together with the tree
  and the file. The request is now planned against the live workspace and
  the group is applied first, so the poll no longer throws the opened file
  away. The dirty-buffer guard, the stale-request guard, and the folder
  switch confirm are unchanged.
- **One pending switch at a time**: the two-second project poll and the
  dirty-buffer guard could overwrite each other's intent. A poll that
  delivered the group already on screen asked again about the file the host
  had just opened there, and a poll arriving while the guard was open
  replaced the pending open request, so answering "Discard" applied the new
  group without opening the requested file. The delivery decision now
  compares the applied group first, keeps an explicit host-open intent for
  the same group while the guard is open, and only then asks about unsaved
  edits; a genuinely newer group still replaces the pending one, and
  cancelling leaves the view on the current project with the buffer intact.
- **Copy full text**: a toolbar action on text files writes the buffer the
  editor currently holds — including unsaved edits — to the clipboard
  through the host's public `clipboard.writeText` bridge call, with
  `clipboard.write` declared in the manifest, write-only (nothing is read
  back, no `clipboard.read`). An empty file copies an empty string and still
  reports success. Success and failure are shown in place and localized, and
  a result that arrives after the user switched files is dropped instead of
  being attached to the newly opened file.

## 0.5.2

- **修掉「切了文件夹但列表没跟着换」**：宿主报的目录是正斜杠（`C:/Users/…`），而插件把记忆写盘时用 Node 的
  `path.resolve()` 存成了反斜杠（`C:\Users\…`）；两边比较只做「原样」与「忽略大小写」两次比对，没有统一
  分隔符，于是记忆匹配不上任何一个 root，包含基点退回主文件夹——视图用自己那份原样字符串还能匹配，所以
  头部名字换了、列表与编辑器却停在主文件夹，关掉重开也记不住。现在路径比较与分隔符无关（`samePath` /
  `matchRoot`，`main.js` 与 `lib/roots.ts` 同步改），**已经写坏的旧记忆也一并救回**，无需用户重新切一次。
- 用例补上这条链路：`verify-roots.mjs` 断言分隔符不同的同一个目录算命中；`verify-jail.mjs` 的桩宿主改成
  **正斜杠**（跟真实宿主一致）并断言切换后列的是兄弟文件夹自己的文件——修复前这一节必然失败。

## 0.5.1

- **修掉换文件夹后「用默认应用打开」/「在文件夹中显示」打开错文件**：这两条通道由宿主执行、只接受
  工作区相对路径，基点切到项目组里的兄弟文件夹时，相对路径会被宿主按**主文件夹**解析——两个文件夹
  里有同名文件就会打开另一个（0.5.0 的缺陷）。现在基点不是主文件夹时改送绝对路径，宿主对「本项目
  已注册文件夹根」下的绝对路径有对应的窄放行（ADR 0253）；基点仍是主文件夹时行为与 0.5.0 / 0.4
  完全一致。
- **换文件夹会把编辑器一起清干净**：树、展开、选中、搜索与已打开的文件整体重来，编辑器缓冲区也随
  文件关闭而清空（面板显示空态时不再留着上一个文件夹的文档），未保存的改动照旧先问过才切。

## 0.5.0

- **项目组多文件夹**：宿主可以把一个项目注册成多个本地文件夹（`workspace.get()` 与首次握手带上 `roots` /
  `projectId`）。面板左上角的文件夹名成了切换器：组的文件夹多于一个时点开就是这组 folder 的菜单
  （标出主文件夹、当前在看的那个打勾），键盘可达、带 `aria-haspopup` / `aria-expanded`，Escape 与点到
  外面都能关；只有一个文件夹（或老宿主不送组信息）时头部与 0.4.0 完全一样，不留点了没反应的入口。
- **看的是哪个 folder 按项目记住**：键 `p:<projectId>`（宿主没给 projectId 时用 `r:<主根路径>`），值必须
  命中当前 roots 才被信任、否则退回主根，最多 20 条、按最近写入淘汰；新项目从主文件夹开始。
- **包含基点始终只有一个 root**：树 / 读 / 写 / 新建 / 重命名 / 移动 / 搜索 / SQLite 一律相对当前选中的
  那个 root 解析，`..`、符号链接与 junction 逃逸、凭据黑名单一条都没放松；落在同项目另一个 root 下的
  绝对路径会先把基点切过去，再按「相对该 root」解析。
- **切换会重建视图状态**（树、展开、选中、搜索、已打开的文件），并照旧先过「未保存改动」确认——取消就
  什么都不换。

## 0.4.0

- **宿主驱动的打开请求**：入口 URL 的 `?piViewOpen=` 载荷与 `view:open` 推送两条路径都接住（挂载时同步读
  一次，加载完成后用于实时更新；加载完成前宿主改写 URL 重新加载），同一条请求重复投递只处理一次。项目
  内路径照旧展开并加载祖先目录，脏缓冲守卫照旧生效。
- **项目外的绝对路径也能打开与保存**：宿主自己选定的会话临时目录 / 附件路径带 `external` 标记，插件对它
  不做根内包含校验——它本来就在根外——凭据类黑名单照旧在原始、规范化与 realpath 三态全量生效。
- **左侧文件列表可整块收起**：宿主请求打开文件时自动收起并持久化，分栏宽度保留、展开即恢复，工具栏新增
  键盘可达的切换按钮。

## 0.3.1

- **「用默认应用打开」与「在文件夹中显示」**：文件右键即可（走宿主的 `fs.openDefault` / `fs.reveal`）。
  这两个动作只能由宿主代为执行，因此 manifest 首次声明 `fs.read`（root `workspace`、scope `**`）
  ——与内置 Files 视图逐项相同；插件自身的读写仍走自己进程内的 Node fs，网关不介入。
  目录对这两个动作无效（宿主返回 `INVALID_ARGUMENT`），所以只对文件提供。

## 0.3.0

**从「只能编辑文本」扩到「看得见各种文件」**：图片、音视频、分隔符文本、JSON 各自有了
自己的查看方式；剩下的二进制（zip / apk / exe）明确说「不支持预览」，不再含糊成
「疑似二进制」。

- **图片查看**：png / jpg / jpeg / gif / webp / avif / bmp / ico / svg。默认适应窗口，
  可切「实际大小」（超出即滚动），底部显示像素尺寸与体积，舞台铺棋盘格让透明区域可见。
  字节由主进程读成 **data URI** 随响应带过来——面板是 `file://` 的沙箱页，没有文件系统，
  相对路径只会指回视图自己，这也是本插件以前「检测得到图片但显示不出来」的根因。
- **音视频播放**：mp4 / m4v / mov / webm / ogv / mkv 用 `<video>`，mp3 / m4a / aac /
  wav / flac / ogg / opus / weba 用 `<audio>`。不自动播放（面板可能在用户没留意时切到
  媒体文件上，出声是越界的）；编码或封装不被支持时给出明确提示，而不是留一块黑框。
- **分隔符文本表格视图**：`.csv` / `.tsv` 打开即表格，首行当表头，表头吸顶、悬停整行。
  手写解析器支持引号包裹、`""` 转义、字段内换行、CRLF、参差的行；行数封顶 1000、
  列数封顶 60，超出时在表下说明。
- **JSON 折叠树**：`.json` / `.jsonc` / `.json5` 可切换树视图。默认展开两层，单节点
  最多直接渲染 100 个键，超长字符串截断显示（完整值在 title 里）。解析失败不是崩溃
  而是结果——`//` 注释、尾逗号这类非严格 JSON 会显示「解析失败 + 原因」，源码视图照常可编辑。
- **二进制文件说清楚**：zip / apk / exe 这类没有可预览形态的文件，提示改为
  「二进制文件（zip、apk、exe 等），暂不支持预览」，并给出该类型是否超限的具体数字。
- **体积上限分档**：文本 2 MiB、图片 8 MiB、音视频 24 MiB（后两类要走 base64，
  膨胀约 1/3，所以单独设限）。超限时提示里带上具体上限值。

### SQLite：只读浏览 + 结构 + 自定义 SQL 查询

- **新预览类型 `kind: "sqlite"`**：`.db` / `.sqlite` / `.sqlite3` / `.db3`，扩展名 + 文件头
  `SQLite format 3\0` 双重判定（Windows 的 `thumbs.db` 其实是 OLE 文件，只看扩展名会误判；
  魔数不对就退回普通文件处理）。fm.read 只读 100 字节的头部就返回概览，**因此不做体积限制**
  ——这是插件里唯一能打开大文件（几百 MB 的库）的预览类型。
- **字节不进视图**：数据库留在主进程里查，新增 `fm.sqlite.open` / `.rows` / `.query` 三个通道，
  每次只把一页行发给视图。分页与排序因此必须下推到 SQL。
- **浏览**：表/视图清单（`sqlite_schema`），分页取数（每页行数沿用表格那档偏好）、点表头排序、
  最左 `rowid` 列（视图与 WITHOUT ROWID 表自动退回普通取数）、`NULL` 灰显、BLOB 只显示体积、
  列类型与 PK/NOT NULL 放在表头悬停里。
- **结构面板**：列与类型、索引、触发器，以及 `CREATE` 原文（都在 schema 里，顺手就能给）。
- **只读 SQL 查询框**：`Ctrl/Cmd+Enter` 运行，可选行数上限（100–5000），显示耗时与截断提示；
  结果网格复用同一套表格（本地分页 + 本地排序，因为结果已被上限截断）。
- **只读是三层钉的**：`readOnly: true` 打开 → `PRAGMA query_only = 1`（实测 `DROP`/`INSERT`
  被 SQLite 拒绝）→ 语句白名单（只放行 `select`/`with`/`values`/`explain` 与只读 `pragma`，
  并强制**单条**语句：`node:sqlite` 的 prepare 对多语句是放行的，实测 `select 1; select 2`
  只执行第一条且不报错）。表名/列名先与 schema 核对再拼引号，排序方向只认 `asc`/`desc`。
- **性能与边界**：句柄 LRU（最多 2 个、闲置 60 秒关闭、文件被外部改动后自动重开）、
  单次取数上限 5000 行、单元格 4 KB 截断、OFFSET ≤ 10 万行（同步 API 没有中断接口，
  只能让查询天生有界）、行数用 `max(rowid)` 估算而非精确 `COUNT(*)`。
- **优雅降级**：运行时探测 `node:sqlite`，拿不到就只显示概览并说明原因，绝不让插件崩。

### CSV / TSV：分页 + 排序 + 布局重做

- **分页取代截断**。以前是「只显示前 1000 行」——第 1001 行往后就永远看不到了。现在整份
  文件一次解析、按页渲染，默认**每页 1000 行**；底部工具条给出「当前范围 / 总行数」
  「第几页 / 共几页」与前五页翻页，并能改每页行数（100 / 200 / 500 / 1000 / 2000 / 5000，
  选择会记住）。分页同时也是性能上限：文件再大，一次也只铺一页的单元格。
- **点击表头排序**：整格是按钮，一下升序、两下降序、**三下回到文件原序**（行号列会把原序
  显出来，所以「取消排序」是有意义的一档，不只是复位）。排序只重排数据行，表头不动，
  翻页自动回到第 1 页。
  - 整列都是数字 → 按数值比：`10` 排在 `2` 后面、`-10` 排在 `-5` 前面、`9.25` 排在 `9.5` 前面。
  - 否则按自然序文本比：`file2` 排在 `file10` 前面，大小写不敏感。
  - **空值永远沉底**，升序降序都一样（不然一按降序，空行全飘到最前面）。
  - 数字位与右对齐共用「整列都是数字」这一条判据，不会出现「右对齐却按文本排」的错位。
  - 排序键先算一遍再排（O(n) + 排序），并复用单个 `Intl.Collator` 实例——比较函数会被
    调用几十万次，每次新建 collator 会让大文件卡住。
- **布局改成「滚动区 + 钉在底部的工具条」**。以前行数说明写在表格后面，得滚到最底下才
  看得见；现在工具条固定，翻页、范围、每页行数一直在。
- **最左一列行号**（吸左）：横向滚动和翻页时都知道自己在第几行，序号跨页连续。
- **表头吸顶 + 行号吸左同时生效**：宽表两个方向都固定得住。吸顶/吸左的格子用不透明底色，
  不会透出下层内容。
- **斑马纹 + 整行悬停**：横向扫一行时不串行。
- **数字列自动右对齐**：整列（当前页、允许空值）都是数字才右对齐，小数点对得齐、量级一
  眼看得出来；混进一个非数字就退回左对齐。
- **单元格补 `title`**：被省略号截断的值，悬停可看全。
- 列数上限仍是 60，超出在工具条说明；解析上限改为 200,000 行（文件本身已被 2 MiB 限制，
  这里只是内存兜底）。

### 保存链路：深度检查后修掉的问题

- **保存后编辑器内容会退回旧版本（严重）**。保存成功时 `openFile` 必须换新对象——要把
  新的 `mtime` / `size` 作为下一次乐观锁的期望值——而 `EditorPane` 的 effect 依赖
  `[file]`，于是重新执行 `setDocument(file.text, …)`，把整个文档换成了**打开时那份旧文本**：
  光标归零、滚动回顶，界面却同时显示「已保存」。更糟的是紧接着再按一次 `Ctrl+S`
  （保存当时没有脏检查），会把这份旧文本写回磁盘，真的丢改动。
  现在「从磁盘装载」单独带一个 `loadToken`：换文件 / 重新加载 → 新 token；保存 →
  token 不变，编辑器据此跳过重装。
- **没有改动也会写盘**：习惯性按一下 `Ctrl+S` 就会抬一次 `mtime`、写一行审计；如果文件
  正好在别处被改过，还会莫名弹出冲突框。现在没有改动直接返回（冲突框里的「覆盖」是
  显式意图，照写）。
- **连按两下 `Ctrl+S` 会自己撞出冲突**：第二次用的是同一个 `mtime` 期望值。现在同一个
  文件的重复请求复用正在进行的那次保存，不发出第二次写。
- **保存回来时用户可能已经切走**：元数据、脏标记、冲突框会落到新打开的文件上，导致
  下一次保存必然误报冲突。现在只在目标文件仍是当前文件时才应用结果。
- **`Ctrl+S` 只在编辑器有焦点时有效**：点了工具栏按钮、或停在预览 / 表格 / 树视图上就按
  不动。现在窗口级也监听（编辑器内部照旧，已 `preventDefault` 的会跳过，不会存两次）。
- **「从磁盘重新加载」在干净文件上是灰的**：外部改了文件反而拉不进来。现在一直可用
  （有未保存改动时仍先弹确认）。

### 顺带修掉的两个真问题

- **长 Markdown 预览被裁掉且滚不动**：`.md-scroll` 是普通流里的子块（`height:auto`），
  父级又是定高 + `overflow:hidden`，于是内容一旦超过一屏就被裁掉，而 `overflow:auto`
  因为高度没被约束根本不出现滚动条。现改为四种查看器统一绝对定位铺满内容区。
- **预览渲染的是「打开时」的文本**：改了内容再切到预览，看到的是磁盘上的旧版本。现改为
  读编辑器里的当前文本（文件刚换、编辑器还没装载新内容时退回文件内容，不会串文件）。

### 校验

- 新增 **`pnpm verify:viewers`**（已并入 `pnpm verify`）：CSV 解析的 12 个用例、
  JSON 合法/非法、「哪个文件有哪几种看法、默认落在哪一侧」的判定，以及**保存不得更换
  `loadToken`** 这条不变式（它一旦被破，上面那个「保存后内容回退」就会回来），全部离线断言。
- 冒烟测试补 `[4b]`：用保存返回的 `mtimeMs` / `size` 紧接着保存第二次（视图正是这么做的，
  有偏差用户就会吃到假冲突）、CRLF 转换后的 `size` 与磁盘一致、外部删掉文件后保存会重建。

## 0.2.0

- **修复代码没有语法高亮**：根因是 `codemirror` 的 `basicSetup` 内部注册了
  `syntaxHighlighting(defaultHighlightStyle, { fallback: true })`，与插件自己的高亮样式
  形成两个 fallback 高亮器，谁生效并不确定。现改为显式组装扩展列表，高亮器只有一个。
- **语言解析改为显式注册表**：不再用 `@codemirror/language-data` 的启发式匹配
  （它会让 `.ts` 匹配到错误的语言，并且把 Angular/Jinja/Liquid/Wast 等一堆用不到的语言
  也打进包里）。现在按扩展名/文件名精确映射，产物同时从 1.87 MB 降到 1.30 MB，
  并新增 C#、Kotlin、Scala、Dart、Objective-C 支持。
- **新增 `pnpm verify`**：两个离线校验脚本，覆盖「静默失败」的两条链路——语法高亮
  （跑完整的解析→高亮 token 链路）与 Markdown 预览（断言真实元素树、链接白名单、
  无 `dangerouslySetInnerHTML`）。
- **文件列表选中态与悬停态明确区分**：悬停是淡中性底色；选中是强调色底 + 左侧强调色竖条
  + 前景色文字 + 中等字重，鼠标移开保持、悬停到选中行上再加深一档。
- **新增右键菜单**：文件/文件夹上右键可新建文件、新建文件夹、重命名、移动、打开、刷新；
  列表空白处右键提供「在此新建」与刷新。支持 ↑↓ / Home / End / Enter / Esc。
- **新增 Markdown 预览 / 编辑切换**：`.md` / `.markdown` / `.mdx` 工具栏出现切换按钮，选择会记住。
  预览支持标题、围栏代码块（复用编辑器的语法高亮）、引用、分隔线、有序/无序/任务列表
  （按缩进嵌套）、表格（含对齐）、行内 code / 粗体 / 斜体 / 删除线 / 链接 / 图片。
  预览渲染为 React 元素而非 `innerHTML`，结构上不存在注入面；链接不导航。

### 开发期修掉的两个真问题

- Markdown 行内解析在递归处理嵌套强调时共享了同一个带 `g` 的正则，内层调用破坏外层的
  `lastIndex`，导致预览卡死并吃光内存。现改为每次调用新建正则。
- 右键菜单的副作用依赖了每次渲染都新建的数组，会让方向键导航时焦点不断被拽回第一项。
  现改为用 ref 取最新值、副作用只在挂载时建立。

## 0.1.0

首个版本。

- **右侧工作面板视图**（`contributes.views` + `ui.view`）：完整目录树、左右分栏、内容可编辑保存。
- **目录树**：懒加载、目录优先、键盘导航（↑↓ Home End ←→ Enter）；行图标随文件类型变化，覆盖代码、配置、样式、标记、数据、脚本、图片、压缩包、字体、锁文件等常见类型，并对 `package.json` / `Dockerfile` / `LICENSE` 等特殊文件名单独判定。
- **编辑器**：CodeMirror 6，行号、查找替换、多光标、括号匹配、代码折叠。
- **文件操作**：新建文件、新建文件夹、重命名、移动。
- **按文件名搜索**：项目级分页搜索，结果可直接跳转并展开定位。
- **忽略规则**：按 `.gitignore` / `.ignore` 隐藏条目，可一键切回显示；没有规则文件时展示全部条目。
- **安全护栏**：路径包含校验（拒绝 `..` 与符号链接/junction 逃逸）、敏感路径黑名单、原子写（临时文件 + fsync + rename）、`mtimeMs` + size 乐观锁的冲突检测、写入审计日志、预览与写入体积上限。
- **跟随宿主外观**：亮/暗与中英文跟随 PI-Desktop 主体。
