/**
 * 编辑面板的两个纯判定：复制全文取哪一份文本、空态要不要给「显示文件列表」的出口。
 *
 * 两者都必须离开 DOM 也能算：它们的边界（空文件、脏缓冲、加载 token 对不上、
 * 列表收起又没有文件）写错不会抛异常，只会安静地给出错的结果——空文件被当成
 * 「没有可复制的正文」而报错，或者收起列表后整块面板变成一个没有任何入口的死角。
 * 判定写在这里、渲染留在组件，verify-pane.mjs 断言的就只是这些返回值。
 *
 * A third judgment was added locally: whether a copy result may still attach to
 * the file the user is looking at. It is the only one that crosses an `await` —
 * while the clipboard round-trip is in flight the user may have switched files,
 * or closed the file. If a late result still lit the feedback, "Copied" would
 * appear on another file's title bar while describing the previous file's text.
 */

import { isDocumentLoaded, type OpenFile } from "./openFile";

/**
 * 复制全文的来源：编辑器里当前那份缓冲区，因此未保存的改动也会被复制。
 *
 * 空文件是有内容的（`""`），所以返回对象而不是字符串——`null` 只表示「这个文件
 * 没有可复制的正文」（二进制、图片、音视频、过大、sqlite）。加载 token 对不上时
 * 编辑器里装的是上一个文件，退回 `file.text`（保存后它也是刚写下去的那份）。
 */
export function copyableText(
  file: OpenFile | null,
  loadedToken: number | null,
  editorText: string | null | undefined,
): { text: string } | null {
  if (!file || file.kind !== "text") return null;
  const loaded = isDocumentLoaded(file, loadedToken);
  const live = loaded && typeof editorText === "string" ? editorText : file.text;
  return { text: typeof live === "string" ? live : "" };
}

/**
 * 空态要不要给「显示文件列表」按钮：只有列表收起来、又没有打开文件时才需要。
 *
 * 有文件时列表保持收起是既有约定（宿主请求打开文件时收起并持久化，用户重新展开
 * 后一直保持到下一次宿主请求），这里不能顺手把它展开。
 */
export function needsTreeReveal(treeCollapsed: boolean, file: OpenFile | null): boolean {
  return treeCollapsed && !file;
}

/** How a copy request landed. */
export type CopyOutcome = "done" | "failed";

/**
 * Whether a copy result may still attach to the file currently on screen.
 *
 * The path open when the request was sent is remembered and compared once the
 * clipboard round-trip returns: only if the same file is still on screen may
 * success or failure be spoken. After a file switch (or after the file was
 * closed) neither lands — the switch already reset the feedback to idle, and a
 * late result must light neither "Copied" nor "Could not copy".
 */
export function copyFeedback(
  outcome: CopyOutcome,
  requestedPath: string | null,
  openPath: string | null,
): CopyOutcome | null {
  if (requestedPath === null || requestedPath !== openPath) return null;
  return outcome;
}
