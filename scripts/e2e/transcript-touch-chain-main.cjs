/*
  Electron main driver for the chained touch handoff probe (audit F2).

  Isolated window: own temporary profile, no preload, no host, no provider.
  Touch drags are real Chromium input (CDP Input.dispatchTouchEvent),
  never synthetic DOM events. A finger travelling down asks the
  content up (-1); a finger travelling up asks it down (+1).

  Sequence: pinned at the bottom with the long checklist card in view.
  1. Card mid-range: a downward finger drag is consumed by the card itself;
     the outer scroller and follow are untouched.
  2. Card at its top: the same drag chains to the transcript. With the
     direction known at attribution the gesture releases follow at the
     gesture itself (jump-to-latest appears); with a directionless answer
     the outer scroll reads as a programmatic clamp and follow re-bottoms.
  3. Q3: a drag interrupted by hiding the retained pane (its touchend lost)
     must not strand the tracked touch; a fresh touch on revisit retakes the
     chained edge exactly like step 2.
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
    win.webContents.executeJavaScript("window.transcriptTouchChainProbe." + expression);
  // Real touch through Chromium's input pipeline via CDP. Electron's
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  // sendInputEvent rejects touchStart objects in this build, so the
  // allowlisted Input.dispatchTouchEvent carries the same real gesture.
  const dbg = win.webContents.debugger;
  dbg.attach("1.3");
  const touchDrag = async (point, dy, steps = 4, id = 1) => {
    await dbg.sendCommand("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: point.x, y: point.y, id }],
    });
    for (let step = 1; step <= steps; step++) {
      await dbg.sendCommand("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x: point.x, y: Math.round(point.y + (dy * step) / steps), id }],
      });
      await wait(50);
    }
    await dbg.sendCommand("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
  };
  // A drag the pane hide interrupts: touchStart + moves with the tracked
  // finger, then the caller flips paneVisible (SessionPane switch) and only
  // then lifts the finger — through the real CDP pipeline, to a hidden/inert
  // pane, so no touchend reaches the wrap. `id` is parameterised so the
  // interrupted finger and the fresh finger after the revisit differ, which
  // is exactly the stale-identifier condition (advanceTrackedTouch never
  // lets a new start steal a tracked drag).
  const touchDragInterrupted = async (point, dy, id, hidePane) => {
    await dbg.sendCommand("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: point.x, y: point.y, id }],
    });
    for (let step = 1; step <= 2; step++) {
      await dbg.sendCommand("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x: point.x, y: Math.round(point.y + (dy * step) / 4), id }],
      });
      await wait(50);
    }
    await hidePane();
    await dbg.sendCommand("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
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
      const file = path.join(probeDir, "touch-chain-" + label + ".png");
      fs.writeFileSync(file, image.toPNG());
      result.screenshots.push(file);
    } catch {}
  };

  try {
    await win.loadFile(path.join(probeDir, "index.html"));
    result.environment.viewport = win.getContentSize();

    const mounted = await probe("mount()");
    check(
      "mounts pinned with the checklist card rendered",
      mounted.scrollers === 1 &&
        mounted.distanceFromBottom < 2 &&
        mounted.longCard !== null &&
        mounted.errors.length === 0,
      mounted,
    );

    // ── Mid-range: the card consumes the drag ──
    await probe("setCardScrollTop(200)");
    const beforeMid = await probe("read()");
    const midPoint = await probe("cardPoint()");
    await touchDrag(midPoint, 160);
    const afterMid = await probe("read()");
    check(
      "a downward drag mid-list scrolls the checklist itself",
      afterMid.longCard !== null &&
        beforeMid.longCard !== null &&
        afterMid.longCard.scrollTop < beforeMid.longCard.scrollTop,
      { before: beforeMid.longCard, after: afterMid.longCard },
    );
    check(
      "the mid-list drag leaves the outer scroller and follow untouched",
      afterMid.outer.scrollTop === beforeMid.outer.scrollTop && afterMid.jump === false,
      { before: beforeMid.outer, after: afterMid.outer, jump: afterMid.jump },
    );

    // ── At the card's top: the drag chains to the transcript ──
    await probe("setCardScrollTop(0)");
    const beforeEdge = await probe("read()");
    const edgePoint = await probe("cardPoint()");
    await touchDrag(edgePoint, 160);
    const afterEdge = await probe("read()");
    check(
      "a downward drag at the list's top moves the transcript up",
      afterEdge.outer.scrollTop < beforeEdge.outer.scrollTop && afterEdge.distanceFromBottom > 100,
      { before: beforeEdge.outer, after: afterEdge.outer },
    );
    check(
      "the chained drag releases follow and surfaces jump-to-latest",
      afterEdge.jump === true,
      afterEdge,
    );
    if (afterEdge.jump !== true || afterEdge.distanceFromBottom <= 100) await shoot("edge");
    check("no renderer errors during the touch chain", afterEdge.errors.length === 0, afterEdge.errors);

    // ── Real jump press restores follow after the chained drag ──
    const jumpPoint = await probe("jumpPoint()");
    check("jump button has a pressable point", jumpPoint !== null, jumpPoint);
    if (jumpPoint) await press(jumpPoint);
    const restored = await probe("read()");
    check(
      "jump-to-latest re-pins after the chained touch",
      restored.distanceFromBottom < 2 && restored.jump === false,
      restored,
    );

    // ── Q3: pane hidden mid-drag, its touchend missed ──
    // Finger 7 starts a downward drag on the card at its top (the chained
    // edge) and is lifted only after the pane is hidden, so no touchend
    // reaches the wrap. The hide must end the tracked touch. On revisit a
    // fresh finger (id 3) repeats the edge drag: if the stale identifier
    // survived, it names no direction, the card keeps the gesture
    // (direction 0) and follow is never released — the outer scroller stays
    // pinned at the bottom and no jump control appears.
    await probe("setCardScrollTop(0)");
    const beforeHide = await probe("read()");
    const hidePoint = await probe("cardPoint()");
    await touchDragInterrupted(hidePoint, 160, 7, () => probe("setPaneVisible(false)"));
    await probe("setPaneVisible(true)");
    await probe("setCardScrollTop(0)");
    const beforeFresh = await probe("read()");
    const freshPoint = await probe("cardPoint()");
    await touchDrag(freshPoint, 160, 4, 3);
    const afterFresh = await probe("read()");
    check(
      "a fresh touch after a mid-drag hide takes over at the list's top",
      afterFresh.outer.scrollTop < beforeFresh.outer.scrollTop && afterFresh.distanceFromBottom > 100,
      { before: beforeFresh.outer, after: afterFresh.outer, hiddenDragStart: beforeHide.outer },
    );
    check(
      "the fresh touch after the hide releases follow and surfaces jump-to-latest",
      afterFresh.jump === true,
      afterFresh,
    );
    if (afterFresh.jump !== true || afterFresh.distanceFromBottom <= 100) await shoot("q3-fresh-after-hide");
  } catch (error) {
    result.failures.push("probe error: " + (error && error.stack ? error.stack : String(error)));
  }

  if (result.failures.length) await shoot("final");
  console.log("TOUCH_CHAIN_PROBE " + JSON.stringify(result));
  app.exit(result.failures.length === 0 ? 0 : 1);
});
