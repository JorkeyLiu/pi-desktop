/*
  Electron main process for the keyboard-paging probe.

  The window is isolated: its own temporary profile, no preload, no host, no
  provider, and it is not the user's desktop. Keys are delivered as real
  `keyDown`/`keyUp` input events through Chromium's input pipeline, so native
  keyboard scrolling and the transcript's own key handling decide what moves.
*/
const { app, BrowserWindow } = require("electron");
const path = require("node:path");

const probeDir = process.env.PROBE_DIR;
if (!probeDir) throw new Error("PROBE_DIR is required");
app.setPath("userData", path.join(probeDir, "profile"));

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: 1000,
    height: 820,
    useContentSize: true,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  const consoleLines = [];
  win.webContents.on("console-message", (event) => {
    consoleLines.push(event.message);
    console.error(event.message);
  });

  const result = { records: {}, steps: [], failures: [], console: consoleLines, environment: {} };
  const probe = (expression) =>
    win.webContents.executeJavaScript("window.transcriptKeyboardPagingProbe." + expression);
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const key = async (keyCode, modifiers) => {
    win.webContents.sendInputEvent({ type: "keyDown", keyCode, ...(modifiers ? { modifiers } : {}) });
    await wait(40);
    win.webContents.sendInputEvent({ type: "keyUp", keyCode, ...(modifiers ? { modifiers } : {}) });
    await wait(120);
  };
  const wheel = async (point, deltaY) => {
    win.webContents.sendInputEvent({ type: "mouseMove", x: point.x, y: point.y });
    win.webContents.sendInputEvent({
      type: "mouseWheel",
      x: point.x,
      y: point.y,
      deltaX: 0,
      deltaY: -deltaY,
      wheelTicksX: 0,
      wheelTicksY: -Math.sign(deltaY),
      canScroll: true,
      hasPreciseScrollingDeltas: false,
      modifiers: [],
    });
    await wait(150);
  };
  const check = (name, ok, detail) => {
    result.steps.push({ name, ok, detail });
    if (!ok) result.failures.push(name + " :: " + JSON.stringify(detail));
  };
  const atBottom = (snap) =>
    snap.scrollHeight - snap.scrollTop - snap.clientHeight <= 1;

  try {
    await win.loadFile(path.join(probeDir, "index.html"));
    const mounted = await probe("mount()");
    result.environment = {
      viewport: win.getContentSize(),
      outer: mounted.outer,
      electron: process.versions.electron,
      chrome: process.versions.chrome,
    };

    // ── Focus on the page itself: PageUp must leave the pinned bottom ──
    let before = await probe("focusBodyAtBottom()");
    result.records.bodyBeforePageUp = before;
    await key("PageUp");
    let after = await probe("read()");
    result.records.bodyAfterPageUp = after;
    check(
      "body focus: PageUp from the pinned bottom scrolls the transcript up",
      atBottom(before) && after.scrollTop < before.scrollTop - 50,
      { before: before.scrollTop, after: after.scrollTop, active: after.activeElement },
    );
    check(
      "body focus: PageUp releases follow (jump control appears)",
      after.jump === true,
      { jump: after.jump },
    );

    // ── And PageDown walks back toward the bottom from there ──
    before = after;
    await key("PageDown");
    after = await probe("read()");
    result.records.bodyAfterPageDown = after;
    check(
      "body focus: PageDown scrolls the transcript back down",
      after.scrollTop > before.scrollTop + 50,
      { before: before.scrollTop, after: after.scrollTop },
    );

    // ── Focus inside the transcript (the scroller itself) ──
    before = await probe("focusBodyAtBottom()");
    await win.webContents.executeJavaScript(
      "document.querySelector('.thread-scroll').focus()",
    );
    await wait(120);
    await key("PageUp");
    after = await probe("read()");
    result.records.scrollerAfterPageUp = after;
    check(
      "scroller focus: PageUp from the pinned bottom scrolls the transcript up",
      after.scrollTop < before.scrollTop - 50 && after.jump === true,
      {
        before: before.scrollTop,
        after: after.scrollTop,
        active: after.activeElement,
        jump: after.jump,
      },
    );

    // ── Focus in the sibling editor: its keys stay its own ──
    before = await probe("focusEditorAtBottom()");
    result.records.editorBeforePageUp = before;
    await key("PageUp");
    after = await probe("read()");
    result.records.editorAfterPageUp = after;
    check(
      "editor focus: PageUp leaves the transcript where it was (editor owns the key)",
      after.scrollTop === before.scrollTop,
      { before: before.scrollTop, after: after.scrollTop, active: after.activeElement },
    );
    check(
      "editor focus: the editor text is unchanged by PageUp",
      after.editorText === before.editorText,
      { beforeLen: before.editorText.length, afterLen: after.editorText.length },
    );

    // ── Nested chained owner: a key inside it is not the transcript's ──
    // Release follow with real wheel input first, the way a reader does, so
    // the probe's own positioning writes are not re-bottomed by follow.
    for (let attempt = 0; attempt < 12; attempt++) {
      const state = await probe("read()");
      if (state.scrollTop === 0) break;
      await wheel(await probe("gutterPoint()"), -600);
    }
    before = await probe("showNestedList()");
    // Wheel over the list first: the list consumes it, the transcript must not
    // move and must not release follow.
    const point = await probe("listPoint()");
    await wheel(point, 120);
    after = await probe("read()");
    result.records.nestedWheel = after;
    check(
      "nested owner: a wheel the chained list consumes does not move the transcript",
      after.scrollTop === before.scrollTop && after.listScrollTop > before.listScrollTop,
      {
        outerBefore: before.scrollTop,
        outerAfter: after.scrollTop,
        listBefore: before.listScrollTop,
        listAfter: after.listScrollTop,
      },
    );
    await probe("focusNestedListAtBottom()");
    before = await probe("showNestedList()");
    await win.webContents.executeJavaScript(
      "document.querySelector('.tool-todo-list').focus()",
    );
    await wait(120);
    await key("PageUp");
    after = await probe("read()");
    result.records.nestedKey = after;
    check(
      "nested owner: PageUp inside the chained list pages the list, not the transcript",
      after.scrollTop === before.scrollTop &&
        after.listScrollTop < before.listScrollTop,
      {
        outerBefore: before.scrollTop,
        outerAfter: after.scrollTop,
        listBefore: before.listScrollTop,
        listAfter: after.listScrollTop,
        active: after.activeElement,
      },
    );

    // ── Modified PageUp is not paging (shortcut semantics preserved) ──
    before = await probe("focusBodyAtBottom()");
    await key("PageUp", ["meta"]);
    await key("PageUp", ["control"]);
    await key("PageUp", ["alt"]);
    await key("PageUp", ["shift"]);
    after = await probe("read()");
    result.records.modifiedPageUp = after;
    check(
      "modified PageUp: Cmd/Ctrl/Alt/Shift+PageUp does not page the transcript",
      after.scrollTop === before.scrollTop,
      { before: before.scrollTop, after: after.scrollTop },
    );
    // ── Sibling scroller: native paging stays with the sibling ──
    before = await probe("focusSiblingAtMid()");
    result.records.siblingBeforePageUp = before;
    await key("PageUp");
    after = await probe("read()");
    result.records.siblingAfterPageUp = after;
    check(
      "sibling scroller: PageUp pages the sibling natively, transcript unmoved",
      after.scrollTop === before.scrollTop &&
        after.siblingScrollTop < before.siblingScrollTop,
      {
        outerBefore: before.scrollTop,
        outerAfter: after.scrollTop,
        siblingBefore: before.siblingScrollTop,
        siblingAfter: after.siblingScrollTop,
        active: after.activeElement,
      },
    );

    // ── Native select: the key stays with the select ──
    before = await probe("focusSelectAtBottom()");
    await key("PageUp");
    after = await probe("read()");
    result.records.selectAfterPageUp = after;
    check(
      "select: PageUp leaves the transcript where it was (select owns the key)",
      after.scrollTop === before.scrollTop,
      {
        before: before.scrollTop,
        after: after.scrollTop,
        selectBefore: before.selectIndex,
        selectAfter: after.selectIndex,
        active: after.activeElement,
      },
    );

    // ── Blocking overlay owner: a press inside it is not paging ──
    before = await probe("focusOverlayAtBottom()");
    await key("PageUp");
    after = await probe("read()");
    result.records.overlayAfterPageUp = after;
    check(
      "blocking overlay: PageUp inside an overlay does not page the transcript and reaches the overlay surface",
      after.scrollTop === before.scrollTop && after.overlayKeys > before.overlayKeys,
      {
        before: before.scrollTop,
        after: after.scrollTop,
        keysBefore: before.overlayKeys,
        keysAfter: after.overlayKeys,
        active: after.activeElement,
      },
    );

    // ── Aria-hidden subtree: a press inside it is not paging ──
    before = await probe("focusHiddenAtBottom()");
    await key("PageUp");
    after = await probe("read()");
    result.records.hiddenAfterPageUp = after;
    check(
      "aria-hidden: PageUp inside an aria-hidden subtree does not page the transcript and reaches the hidden surface",
      after.scrollTop === before.scrollTop && after.hiddenKeys > before.hiddenKeys,
      {
        before: before.scrollTop,
        after: after.scrollTop,
        keysBefore: before.hiddenKeys,
        keysAfter: after.hiddenKeys,
        active: after.activeElement,
      },
    );

    // ── Menu inside the wrap: a press in a menu context is not paging ──
    before = await probe("focusMenuAtBottom()");
    await key("PageUp");
    after = await probe("read()");
    result.records.menuAfterPageUp = after;
    check(
      "menu: PageUp inside a menu in the transcript does not page it and reaches the menu item",
      after.scrollTop === before.scrollTop && after.menuKeys > before.menuKeys,
      {
        before: before.scrollTop,
        after: after.scrollTop,
        keysBefore: before.menuKeys,
        keysAfter: after.menuKeys,
        active: after.activeElement,
      },
    );

  } catch (error) {
    result.failures.push("probe error: " + (error && error.stack ? error.stack : String(error)));
  }

  console.log("KEYBOARD_PAGING_PROBE " + JSON.stringify(result));
  app.exit(result.failures.length === 0 ? 0 : 1);
});
