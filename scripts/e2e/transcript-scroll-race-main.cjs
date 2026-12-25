/*
  Electron main driver for the upward-gesture scroll race probe.

  Isolated window: own temporary profile, no preload, no host, no provider —
  not the user's desktop and not a full provider E2E. Stream growth is
  injected at the page by the fixture (appended React commits). Wheel and
  jump-button activation are real input events through Chromium's input
  pipeline (`sendInputEvent`), never synthetic DOM events or `.click()`.

  Sequence mirrors spec 09 §9.1: pinned streaming → a follow frame is queued
  by a stream commit → a real upward wheel lands before that frame/scroll
  event exchange settles → past the 200 ms gesture window, more stream
  growth and a window resize arrive. The reader's position must not be
  reversed; jump-to-latest then restores follow.
*/
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
const fs = require("node:fs");

const probeDir = process.env.PROBE_DIR;
if (!probeDir) throw new Error("PROBE_DIR is required");
app.setPath("userData", path.join(probeDir, "profile"));

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: 1000,
    height: 760,
    useContentSize: true,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  win.webContents.on("console-message", (event) => console.error(event.message));

  const result = { steps: [], failures: [], screenshots: [], environment: {} };
  const probe = (expression) =>
    win.webContents.executeJavaScript("window.transcriptScrollRaceProbe." + expression);
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  // Same real-mouse wheel delivery as transcript-tool-wheel-main.cjs.
  const wheel = async (point, deltaY, times = 1) => {
    win.webContents.sendInputEvent({ type: "mouseMove", x: point.x, y: point.y });
    for (let index = 0; index < times; index++) {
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
      await wait(60);
    }
  };
  const press = async (point) => {
    win.webContents.sendInputEvent({ type: "mouseMove", x: point.x, y: point.y });
    win.webContents.sendInputEvent({
      type: "mouseDown",
      x: point.x,
      y: point.y,
      button: "left",
      clickCount: 1,
    });
    win.webContents.sendInputEvent({
      type: "mouseUp",
      x: point.x,
      y: point.y,
      button: "left",
      clickCount: 1,
    });
  };
  const check = (name, ok, detail) => {
    result.steps.push({ name, ok, detail });
    if (!ok) result.failures.push(name + " :: " + JSON.stringify(detail));
  };
  const shoot = async (label) => {
    try {
      const image = await win.webContents.capturePage();
      const file = path.join(probeDir, "scroll-race-" + label + ".png");
      fs.writeFileSync(file, image.toPNG());
      result.screenshots.push(file);
    } catch {}
  };

  try {
    await win.loadFile(path.join(probeDir, "index.html"));
    result.environment.viewport = win.getContentSize();

    // ── Mount pinned, then prove follow is live ──
    const mounted = await probe("mount()");
    check("mount", mounted.scrollers === 1 && mounted.errors.length === 0, mounted);
    check(
      "initially pinned to the bottom with no jump control",
      mounted.distanceFromBottom < 2 && mounted.jump === false,
      mounted,
    );
    await probe("append(2)");
    const followed = await probe("read()");
    check(
      "stream append while pinned stays at the bottom",
      followed.distanceFromBottom < 2 && followed.jump === false,
      followed,
    );

    // ── Nested consumable wheel must not release the outer transcript ──
    // A real upward wheel releases follow first: while pinned, the follow
    // machinery would re-bottom during the placement read and the wheel
    // point would land on stale rows (the tool-wheel probe reaches the same
    // state through its earlier upward wheels). Placement then sticks.
    const gutter0 = await probe("gutterPoint()");
    await wheel(gutter0, -480, 2);
    await probe("placeLongCard()");
    const nestedPoint = await probe("longCardPoint()");
    const nestedDiag = await probe("nestedDiagnostics(" + JSON.stringify(nestedPoint) + ")");
    check("nested wheel point hits the checklist scroller", nestedDiag.hitInsideCard === true, nestedDiag);
    const beforeNested = await probe("read()");
    await wheel(nestedPoint, 120, 2);
    const afterNested = await probe("read()");
    check(
      "nested wheel scrolls the checklist itself",
      afterNested.longCard !== null &&
        beforeNested.longCard !== null &&
        afterNested.longCard.scrollTop > beforeNested.longCard.scrollTop,
      { before: beforeNested.longCard, after: afterNested.longCard },
    );
    check(
      "nested wheel does not move the outer scroller or change jump state",
      afterNested.outer.scrollTop === beforeNested.outer.scrollTop &&
        afterNested.jump === beforeNested.jump,
      { before: beforeNested, after: afterNested },
    );
    if (!nestedDiag.hitInsideCard || afterNested.outer.scrollTop !== beforeNested.outer.scrollTop) {
      await shoot("nested");
    }
    // A real jump-to-latest press restores follow; later growth re-bottoms.
    const nestedJumpPoint = await probe("jumpPoint()");
    if (nestedJumpPoint) await press(nestedJumpPoint);
    await probe("append(2)");
    const repinned = await probe("read()");
    check(
      "outer follow still re-bottoms after the nested wheel",
      repinned.distanceFromBottom < 2,
      repinned,
    );

    // ── The race: queued follow gated, real upward wheel, held scroll ──
    // Fixture-controlled delivery: follow frames are held in a rAF gate and
    // content ResizeObserver deliveries behind the same gate, and
    // the wheel's native scroll event is held at the window while the real
    // wheel moves the scroller. Flushing the gate runs the queued follow
    // exactly as the browser would have raced it; only then is the held
    // scroll event delivered, aged past the 200 ms gesture window. Without
    // the synchronous takeover the flushed follow re-bottoms (baseline);
    // with it the follow was already cancelled at the wheel (current).
    const gutter = await probe("gutterPoint()");
    await probe("armRaceControl()");
    await probe("queueAppend(2)");
    const queuedState = await probe("raceState()");
    check("a follow frame is queued behind the gate before the wheel", queuedState.queuedFrames >= 1, queuedState);
    await wheel(gutter, -480, 2);
    let heldState = await probe("raceState()");
    for (let attempt = 0; attempt < 50 && !(heldState.heldCount >= 1 && heldState.distanceFromBottom > 120); attempt++) {
      await wait(20);
      heldState = await probe("raceState()");
    }
    check(
      "the wheel's scroll event is held after the real wheel moved the scroller",
      heldState.heldCount >= 1 && heldState.distanceFromBottom > 120,
      heldState,
    );
    const flushed = await probe("flushRafGate()");
    const afterFlush = await probe("raceState()");
    check(
      "the queued follow frame cannot re-bottom after the upward wheel",
      afterFlush.distanceFromBottom > 120,
      { flushed, ...afterFlush },
    );
    if (afterFlush.distanceFromBottom <= 120) await shoot("race");
    await probe("releaseHeldScroll()");
    await probe("restoreRaceControl()");
    await probe("append(2)");
    const anchor = await probe("anchorAtCenter()");
    check(
      "the upward wheel moved the viewport and surfaced jump-to-latest",
      anchor.visible === true,
      anchor,
    );
    await probe("pastGestureWindow()");
    // Past the 200 ms window: more stream growth plus a real window resize.
    await probe("append(3)");
    const size = win.getContentSize();
    win.setSize(size[0], size[1] + 60);
    await wait(120);
    const afterRace = await probe("read()");
    const anchorAfter = anchor.id ? await probe(`anchorRect(${JSON.stringify(anchor.id)})`) : null;
    check(
      "stream growth and resize after the gesture window do not re-bottom",
      afterRace.distanceFromBottom > 120,
      afterRace,
    );
    check("jump-to-latest is showing after the upward wheel", afterRace.jump === true, afterRace);
    check(
      "the row the reader landed on is still readable in the viewport",
      anchorAfter !== null && anchorAfter.mounted === true && anchorAfter.visible === true,
      { anchor, anchorAfter },
    );
    check("no renderer errors during the race", afterRace.errors.length === 0, afterRace.errors);

    // ── Real jump-to-latest press restores follow ──
    const jumpPoint = await probe("jumpPoint()");
    check("jump button has a pressable point", jumpPoint !== null, jumpPoint);
    if (jumpPoint) await press(jumpPoint);
    await probe("append(2)");
    const restored = await probe("read()");
    check(
      "jump-to-latest re-pins and later stream growth follows again",
      restored.distanceFromBottom < 2,
      restored,
    );

    // ── Dispose/remount: no duplicate scroller, no error, wheel works once ──
    const unmounted = await probe("unmount()");
    check("unmount removes the scroller", unmounted.scrollers === 0, unmounted);
    win.setSize(size[0], size[1]);
    const remounted = await probe("remount()");
    check(
      "remount mounts exactly one scroller, pinned",
      remounted.scrollers === 1 && remounted.distanceFromBottom < 2 && remounted.errors.length === 0,
      remounted,
    );
    const gutter2 = await probe("gutterPoint()");
    await wheel(gutter2, -480, 2);
    const afterRemountWheel = await probe("read()");
    check(
      "after remount one upward wheel releases follow exactly once",
      afterRemountWheel.scrollers === 1 &&
        afterRemountWheel.jump === true &&
        afterRemountWheel.distanceFromBottom > 100 &&
        afterRemountWheel.errors.length === 0,
      afterRemountWheel,
    );
  } catch (error) {
    result.failures.push("probe error: " + (error && error.stack ? error.stack : String(error)));
  }

  if (result.failures.length) await shoot("final");
  console.log("SCROLL_RACE_PROBE " + JSON.stringify(result));
  app.exit(result.failures.length === 0 ? 0 : 1);
});
