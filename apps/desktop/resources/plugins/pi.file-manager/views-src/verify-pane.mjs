/**
 * 编辑面板的空态恢复、复制全文与「宿主打开请求以当下项目为准」的离线校验。
 *
 * All of these are places where a wrong decision throws nothing and silently returns
 * a wrong result:
 *   - with the list collapsed and no file open, an empty state without an exit leaves the
 *     user hunting for the small toolbar toggle just used to collapse it, easy to miss
 *     on an empty panel;
 *   - 空文件与「没有可复制正文」如果共用同一个空值，复制空文件会被报成失败；
 *   - copying is asynchronous: if the user switches file before the clipboard responds, a
 *     late result would light up the new file's header while describing the old content;
 *   - 宿主请求若按视图里**还没轮询到**的旧组解析相对路径，会打开另一个项目里的
 *     同名文件，紧接着的轮询再把树和文件一起清掉。
 *   - workspace polling and the dirty-buffer confirmation can be in flight together: when a
 *     duplicate delivery of the same group asks about the dirty buffer before comparing
 *     group identity, it prompts on the file the user just edited for a switch that would
 *     change nothing; and when a duplicate delivery overwrites the pending slot while the
 *     confirmation is open, discarding never opens the file the host requested.
 *
 * 断言的是纯函数返回值，不需要 DOM（与 verify-viewers.mjs 同样的做法）。
 *
 * 用法：pnpm verify:pane
 */

import { build } from "esbuild";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

async function loadModule() {
  const dir = mkdtempSync(join(tmpdir(), "pifm-pane-"));
  const entry = join(dir, "entry.ts");
  const out = join(dir, "bundle.mjs");
  const src = join(process.cwd(), "src", "lib");

  writeFileSync(
    entry,
    `export * as hostOpen from ${JSON.stringify(join(src, "hostOpen.ts"))};\n` +
      `export * as paneActions from ${JSON.stringify(join(src, "paneActions.ts"))};\n` +
      `export * as workspace from ${JSON.stringify(join(src, "workspace.ts"))};\n` +
      `export * as workspaceTransition from ${JSON.stringify(join(src, "workspaceTransition.ts"))};\n` +
      `export * as i18n from ${JSON.stringify(join(process.cwd(), "src", "i18n.ts"))};\n`,
  );

  await build({
    entryPoints: [entry],
    bundle: true,
    format: "esm",
    platform: "node",
    outfile: out,
    logLevel: "silent",
  });

  return import(pathToFileURL(out).href);
}

let failures = 0;
const check = (ok, label, detail) => {
  if (!ok) failures += 1;
  console.log(`${ok ? "ok  " : "FAIL"} ${label}${!ok && detail !== undefined ? `  → ${detail}` : ""}`);
};

const textFile = (overrides = {}) => ({
  path: "README.md",
  kind: "text",
  text: "on disk",
  eol: "lf",
  bom: false,
  size: 7,
  mtimeMs: 1,
  loadToken: 7,
  ...overrides,
});

const projectA = {
  path: "/proj-a",
  name: "proj-a",
  projectId: "A",
  roots: [{ path: "/proj-a", name: "proj-a", primary: true }],
};

const projectB = {
  path: "/proj-b",
  name: "proj-b",
  projectId: "B",
  roots: [
    { path: "/proj-b", name: "proj-b", primary: true },
    { path: "/docs-b", name: "docs", primary: false },
  ],
};

const main = async () => {
  const { hostOpen, paneActions, workspace, workspaceTransition, i18n } = await loadModule();

  console.log("--- 空态恢复入口 ---");
  check(paneActions.needsTreeReveal(true, null), "列表收起且没有文件 → 给出「显示文件列表」入口");
  check(!paneActions.needsTreeReveal(false, null), "列表展开时不需要入口（树就在旁边）");
  check(
    !paneActions.needsTreeReveal(true, textFile()),
    "打开文件时列表保持收起 → 不需要入口（宿主请求收起列表的约定不变）",
    String(paneActions.needsTreeReveal(true, textFile())),
  );

  console.log("\n--- 复制全文 ---");
  const dirty = paneActions.copyableText(textFile(), 7, "edited in the buffer");
  check(dirty?.text === "edited in the buffer", "脏缓冲复制的是编辑器里那一份", dirty?.text);
  const empty = paneActions.copyableText(textFile({ text: "", size: 0 }), 7, "");
  check(empty !== null && empty.text === "", "空文件也能复制（空串 ≠ 没有可复制正文）", JSON.stringify(empty));
  check(
    paneActions.copyableText(textFile({ kind: "binary" }), 7, undefined) === null,
    "二进制没有可复制的正文",
  );
  check(
    paneActions.copyableText(textFile(), 6, "stale buffer")?.text === "on disk",
    "加载 token 对不上 → 退回 file.text（编辑器里还是上一个文件）",
  );
  check(
    paneActions.copyableText(textFile(), 7, undefined)?.text === "on disk",
    "编辑器还没挂载 → 退回 file.text",
  );

  console.log("\n--- a clipboard result must not attach to a switched file ---");
  check(
    paneActions.copyFeedback("done", "README.md", "README.md") === "done",
    "same file still open → success still reports \"Copied\"",
  );
  check(
    paneActions.copyFeedback("failed", "README.md", "README.md") === "failed",
    "same file still open → failure still reports \"Copy failed\"",
  );
  check(
    paneActions.copyFeedback("done", "README.md", "notes.md") === null,
    "success arriving only after a switch → not rendered (must not claim the new file was copied)",
    String(paneActions.copyFeedback("done", "README.md", "notes.md")),
  );
  check(
    paneActions.copyFeedback("failed", "README.md", "notes.md") === null,
    "failure arriving only after a switch → likewise not rendered",
    String(paneActions.copyFeedback("failed", "README.md", "notes.md")),
  );
  check(
    paneActions.copyFeedback("done", "README.md", null) === null,
    "file closed while waiting → not rendered (there is no file to attach feedback to)",
  );

  // Timing reproduction of the same rule the component uses: request sent → clipboard has
  // not answered → the user switches file (the component resets feedback to idle) → the
  // result lands. Waiting uses a real deferred promise, not setTimeout.
  const deferredGate = () => {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
  const copyRequest = async (gate, currentPath) => {
    const requestedPath = "README.md";
    try {
      await gate.promise;
    } catch {
      return paneActions.copyFeedback("failed", requestedPath, currentPath());
    }
    return paneActions.copyFeedback("done", requestedPath, currentPath());
  };

  let open = "README.md";

  const sameGate = deferredGate();
  const sameFile = copyRequest(sameGate, () => open);
  sameGate.resolve();
  check((await sameFile) === "done", "clipboard returns while the same file is open → reports \"Copied\"");

  const switchGate = deferredGate();
  const switchedFile = copyRequest(switchGate, () => open);
  open = "notes.md"; // the user switched file; the switch cleanup already reset feedback to idle
  switchGate.resolve();
  check((await switchedFile) === null, "deferred success landing after a switch → new file stays unmarked");

  const failSwitchGate = deferredGate();
  const failedAfterSwitch = copyRequest(failSwitchGate, () => open);
  open = "empty.txt";
  failSwitchGate.reject(new Error("clipboard refused"));
  check((await failedAfterSwitch) === null, "deferred failure landing after a switch → new file stays unmarked too");

  open = "README.md";
  const failGate = deferredGate();
  const failedSameFile = copyRequest(failGate, () => open);
  failGate.reject(new Error("clipboard refused"));
  check((await failedSameFile) === "failed", "failure on the same file → reports \"Copy failed\"");

  console.log("\n--- 宿主打开请求以当下项目为准 ---");
  const keyA = workspace.workspaceKey(projectA);
  const keyB = workspace.workspaceKey(projectB);

  // 轮询还没投递项目切换：视图里应用的是 A，workspace.get 已经返回 B。
  const switched = hostOpen.planHostOpen("README.md", projectB, keyA, {});
  check(switched.needsApply === true, "刚切过项目（轮询还没到）→ 要先应用当下这个组");
  check(
    switched.base?.path === "/proj-b" && switched.relPath === "README.md",
    "先应用再解析：相对路径的基准是新组的主根",
    JSON.stringify([switched.base?.path, switched.relPath]),
  );
  check(
    switched.workspace?.projectId === "B",
    "计划里带着要应用的那一份（调用方据此 resetExplorer 之前先过守卫）",
  );
  check(
    hostOpen.planHostOpen("README.md", projectB, keyB, {}).needsApply === false,
    "同一个组重复投递 → 不需要再应用（轮询不会清掉刚打开的文件）",
  );

  const sibling = hostOpen.planHostOpen("/docs-b/guide.md", projectB, keyB, {});
  check(
    sibling.base?.path === "/docs-b" && sibling.relPath === "guide.md",
    "落在组内兄弟 folder 的绝对路径 → 切到那个 root 再按相对它解析",
    JSON.stringify([sibling.base?.path, sibling.relPath]),
  );

  const external = hostOpen.planHostOpen("/tmp/scratch/session.js", projectB, keyB, {});
  check(
    external.base === null && external.external === true && external.relPath === "/tmp/scratch/session.js",
    "组外绝对路径 → 不切基点，按外部路径打开",
    JSON.stringify([external.base, external.external]),
  );

  const noProject = hostOpen.planHostOpen("README.md", null, null, {});
  check(
    noProject.base === null && noProject.external === false && noProject.relPath === "README.md",
    "没有项目 → 不崩，按原样路径",
  );

  console.log("\n--- workspace polling vs the dirty-buffer confirmation ---");
  // Two timings that actually happened; the decision order lives in src/lib/workspaceTransition.ts.
  check(
    workspaceTransition.planWorkspaceDelivery({ key: keyB, appliedKey: keyB, pending: null, dirty: true }) ===
      "duplicate",
    "host just opened a file in B and the user edited it in place, next poll delivers B again → no-op (no group-switch prompt)",
  );
  check(
    workspaceTransition.planWorkspaceDelivery({ key: null, appliedKey: null, pending: null, dirty: true }) ===
      "duplicate",
    "a duplicate delivery with no project is likewise a no-op (null is a legitimate group identity)",
  );

  // Timing 1: A has unsaved content and the host asks to open a file in B → the confirmation
  // appears and its slot is bound to B.
  const executed = [];
  const slot = { workspace: keyB, run: () => executed.push("apply:B", "open:README.md") };
  const firstPoll = workspaceTransition.planWorkspaceDelivery({
    key: keyB,
    appliedKey: keyA,
    pending: slot,
    dirty: true,
  });
  check(
    firstPoll === "keep-pending",
    "a poll seeing B while the confirmation is open → keeps the \"apply B + open file\" slot (not a plain group reload)",
    firstPoll,
  );
  // The user picks "Discard and switch": the confirmation handler clears the slot and the
  // dirty flag, then runs the slot's action.
  slot.run();
  check(
    executed.join(",") === "apply:B,open:README.md",
    "after the answer, what actually runs is applying B and opening the file the host requested",
    executed.join(","),
  );

  // Timing 2: a genuinely newer group in the same moment still replaces the stale pending
  // slot — the view never stays on a project it has already left.
  const fresherKey = workspaceTransition.planWorkspaceDelivery({
    key: "p:C\u0000/proj-c",
    appliedKey: keyA,
    pending: slot,
    dirty: true,
  });
  check(fresherKey === "confirm", "a newer group still asks again (it replaces the stale pending slot)", fresherKey);
  check(
    workspaceTransition.planWorkspaceDelivery({
      key: "p:C\u0000/proj-c",
      appliedKey: keyA,
      pending: slot,
      dirty: false,
    }) === "apply",
    "a newer group with no unsaved content → applied directly",
  );
  // Cancelling the confirmation only clears the slot; group identity and the dirty flag stay
  // untouched, so the next delivery still counts as a new group rather than a no-op.
  check(
    workspaceTransition.planWorkspaceDelivery({ key: keyB, appliedKey: keyA, pending: null, dirty: true }) ===
      "confirm",
    "cancelling the confirmation → the view stays on A, and the same B delivered again is still a prompt rather than a no-op",
  );

  // 基点取自这个组自己的记忆；视图里那份旧的 activeRoot 不能参与判断。
  const remembered = hostOpen.planHostOpen("README.md", projectB, keyB, {
    "p:B": "/docs-b",
  });
  check(
    remembered.activeRoot?.path === "/docs-b" && remembered.base?.path === "/proj-b",
    "当前基点来自这个组的记忆 → 相对路径仍要先切回主根",
    JSON.stringify([remembered.activeRoot?.path, remembered.base?.path]),
  );

  console.log("\n--- 新文案 ---");
  const en = i18n.makeT("en");
  const zh = i18n.makeT("zh");
  for (const key of ["copyAll", "copyAllDone", "copyAllFailed"]) {
    check(en(key) !== key && zh(key) !== key, `${key} 有中英文案`, `${en(key)} / ${zh(key)}`);
  }

  console.log(`\n${failures === 0 ? "PANE VERIFY PASSED" : `${failures} FAILURE(S)`}`);
  process.exit(failures === 0 ? 0 : 1);
};

main().catch((error) => {
  console.error("VERIFY HARNESS ERROR:", error);
  process.exit(1);
});
