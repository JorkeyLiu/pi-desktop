/**
 * How a delegate transcript's *loaded* rows reach the DOM.
 *
 * A scoped page is one contiguous interval of a chain's child rows, and a
 * 500-row page is the fetch cadence, so mounting every loaded row at once puts
 * that page's Markdown parses, tool rows, disclosures, and syntax trees into
 * the DOM forever - the steady state the pane pays on every streamed frame and
 * every scroll. The loaded interval and its cursors are unchanged; what is
 * bounded is only the mounted slice (`lib/subagent-row-window`): the rows
 * intersecting the viewport band plus a bounded overscan, with measured
 * spacers standing in for the rows outside it. The slice is always one
 * contiguous run of the loaded rows, `[start, end)`, keyed by the rows'
 * stable identities, so a prepend shifts indices but never identities.
 *
 * Selection and find therefore see the mounted slice, exactly as a
 * virtualized list behaves; disclosures do not, because their choices live in
 * the tab's `TranscriptDisclosureProvider`, keyed by message id, outside the
 * row components - a row that is expanded when it leaves the slice comes back
 * expanded. A turn's prompt mounts in the same commit as its first mounted
 * child and at its real position; the walk back to it is over keys, never
 * over mounted rows, so a very long turn is never mounted whole to reach its
 * opening.
 *
 * Nothing creates more than one bounded step of new row elements in one
 * commit while travelling, and no gesture is exempt: a boundary reach, a
 * search hit, and the first commit of a page all travel through the same
 * stepped window. The steps pause while the pane has no visible box - its own
 * layout, or the window it sits in - and resume when that changes: a pane
 * nobody can see must not keep parsing Markdown nobody reads.
 */
import type { UiMessage } from "@pi-desktop/shared";
import type { SubagentTranscriptTurn } from "./subagent-transcript";



/**
 * How the loaded row list changed since the previous commit.
 *
 * A list that still contains the previously loaded rows as one contiguous run
 * keeps the rows it mounted; `hiddenAbove` is how many new rows landed above
 * that run and `retained` is how many of the previous rows are still there.
 * `retained` can be shorter than the previous list: a live row belongs to the
 * loaded interval until the durable page that names the same rows replaces it,
 * and the reader must keep their place across that swap. A list that keeps no
 * previous row at all is a different interval, not growth of this one.
 */
export type SubagentRowChange =
  | { readonly kind: "replace"; readonly rowCount: number }
  | {
      readonly kind: "growth";
      readonly rowCount: number;
      readonly hiddenAbove: number;
      readonly retained: number;
    };

/**
 * Classify a rebuilt row list against the previous one, by row identity.
 *
 * Only the boundary keys are compared: rows carry stable identities, so a
 * prepended page, an appended live row, a dropped live tail, and a replaced
 * window are all decided by where the previously loaded run now starts and
 * where its last surviving row sits.
 */
export function classifySubagentRowChange(
  previous: readonly string[],
  next: readonly string[],
): SubagentRowChange {
  if (!previous.length || !next.length) return { kind: "replace", rowCount: next.length };
  const offset = next.indexOf(previous[0]);
  if (offset < 0) return { kind: "replace", rowCount: next.length };
  const retained = Math.min(previous.length, next.length - offset);
  if (!retained) return { kind: "replace", rowCount: next.length };
  if (next[offset + retained - 1] !== previous[retained - 1]) {
    return { kind: "replace", rowCount: next.length };
  }
  return { kind: "growth", rowCount: next.length, hiddenAbove: offset, retained };
}

/**
 * Whether a pane's window steps should be running now.
 *
 * Two facts decide it, both read from the pane's own owner rather than from any
 * app-wide flag: the box the rows are drawn in must have layout, and the window
 * the box sits in must not be hidden. A pane that is neither - collapsed during
 * a panel transition, or a window the user minimized - keeps the rows it has
 * already mounted and schedules nothing more, so background parsing never
 * competes with whatever the user is actually looking at.
 */
export function subagentPaneVisible(input: {
  /** `document.visibilityState !== "hidden"`. */
  readonly windowVisible: boolean;
  /** The pane's own layout box, in CSS pixels. */
  readonly width: number;
  readonly height: number;
}): boolean {
  return input.windowVisible && input.width > 0 && input.height > 0;
}

/** A prompt row of a turn: the `Task` call's own user row. */
export type SubagentPromptUnit = {
  readonly kind: "prompt";
  readonly key: string;
  readonly messageId: string;
  readonly task: string;
  readonly attachments?: SubagentTranscriptTurn["attachments"];
};

/** A row the delegate produced under a turn. */
export type SubagentRowUnit = {
  readonly kind: "tool" | "thinking" | "steering-user" | "answer";
  readonly key: string;
  readonly messageId: string;
  readonly message: SubagentTranscriptTurn["rows"][number]["message"];
};

export type SubagentTranscriptUnit = SubagentPromptUnit | SubagentRowUnit;

/**
 * Flatten the turns into the one ordered list the pane mounts.
 *
 * A turn contributes its prompt row first - the opening of a turn whose
 * children are on screen - and then its own rows in physical order, so the
 * flat list is the transcript, and a batch boundary is just a row offset
 * inside it.
 */
export function buildSubagentTranscriptUnits(
  turns: readonly SubagentTranscriptTurn[] | undefined,
): readonly SubagentTranscriptUnit[] {
  if (!turns?.length) return [];
  const units: SubagentTranscriptUnit[] = [];
  for (const turn of turns) {
    if (turn.showPrompt) {
      units.push({
        kind: "prompt",
        key: `prompt-${turn.messageId}`,
        messageId: turn.messageId,
        task: turn.task,
        ...(turn.attachments ? { attachments: turn.attachments } : {}),
      });
    }
    for (const row of turn.rows) {
      units.push({
        kind: row.kind,
        key: `${row.kind}-${row.message.id}`,
        messageId: row.message.id,
        message: row.message,
      });
    }
  }
  return units;
}

/**
 * The pinned live-activity strip's units: the in-flight rows the mounted
 * slice has not drawn yet, in transcript order.
 *
 * The strip reuses the transcript's own units instead of re-deriving row
 * kinds from live messages, so a streaming reply keeps the conversion the
 * history list uses (a thinking-only reply is a thinking unit, a reply
 * with both reasoning and text is two units). Exclusion is by the stable
 * unit key, never by message id: one message can own two units, and a
 * slice that cuts between them must keep the undrawn half visible here
 * rather than hiding it behind its drawn sibling. A separately mounted
 * prompt excludes only its own key.
 *
 * Membership stays the caller's: `liveActivity` is the in-flight
 * projection, so a settled row is already absent and renders nothing.
 * Returns the very unit objects from `allUnits`, keeping their stabilized
 * identity across commits.
 */
export function liveActivityStripUnits(
  allUnits: readonly SubagentTranscriptUnit[],
  liveActivity: readonly UiMessage[],
  mountedUnits: readonly SubagentTranscriptUnit[],
  promptUnit: SubagentTranscriptUnit | null,
): readonly SubagentRowUnit[] {
  if (!liveActivity.length) return [];
  const liveIds = new Set<string>();
  for (const row of liveActivity) liveIds.add(row.id);
  const mountedKeys = new Set<string>(mountedUnits.map((unit) => unit.key));
  if (promptUnit) mountedKeys.add(promptUnit.key);
  return allUnits.filter(
    (unit): unit is SubagentRowUnit =>
      unit.kind !== "prompt" && liveIds.has(unit.messageId) && !mountedKeys.has(unit.key),
  );
}

/**
 * Reuse the units that describe the same row as they did last commit.
 *
 * The transcript is rebuilt whenever any message changes, so every unit object
 * is new even though a hydration batch grows only the mounted run. Reusing the
 * units of unchanged rows lets the memoized row components bail out, which is
 * what keeps a batch commit proportional to the batch instead of to the page.
 *
 * The common rebuild keeps the loaded rows in the same order with the same
 * keys at the same positions, so reuse is decided positionally first, without
 * indexing the previous list by key. That positional reading is only valid
 * when the previous keys are distinct: the keyed pass this replaces resolves
 * a duplicated key to its last previous unit, so a repeated key in either
 * list silently takes that winner, and positional matching would read a
 * different unit at the earlier duplicate. Distinctness is therefore checked
 * before the positional result is kept, over the previous keys plus any
 * appended tail key that repeats one of them; on any repeat, or on any
 * positional key mismatch (a prepend, an insertion, a reorder, a deletion
 * that shifts rows), the keyed pass runs exactly as before.
 */
export function stabilizeSubagentTranscriptUnits(
  previous: readonly SubagentTranscriptUnit[] | null,
  next: readonly SubagentTranscriptUnit[],
): readonly SubagentTranscriptUnit[] {
  if (!previous?.length) return next;
  const overlap = Math.min(previous.length, next.length);
  let stable: SubagentTranscriptUnit[] | null = null;
  for (let index = 0; index < overlap; index += 1) {
    const before = previous[index];
    const unit = next[index];
    if (unit.key !== before.key) return stabilizeByKey(previous, next);
    let reuse: SubagentTranscriptUnit | null = null;
    if (before.kind === "prompt") {
      if (
        unit.kind === "prompt" &&
        before.task === unit.task &&
        before.attachments === unit.attachments
      ) {
        reuse = before;
      }
    } else if (unit.kind !== "prompt" && before.message === unit.message) {
      reuse = before;
    }
    if (reuse) {
      if (!stable) {
        stable = next.slice(0, index);
        stable.length = next.length;
      }
      stable[index] = reuse;
    } else if (stable) {
      stable[index] = unit;
    }
  }
  // The positional reading assumed distinct previous keys and no appended
  // row repeating one; a duplicate in either place resolves through the
  // keyed pass instead.
  const seen = new Set<string>();
  for (const unit of previous) {
    if (seen.has(unit.key)) return stabilizeByKey(previous, next);
    seen.add(unit.key);
  }
  for (let index = overlap; index < next.length; index += 1) {
    if (seen.has(next[index].key)) return stabilizeByKey(previous, next);
    if (stable) stable[index] = next[index];
  }
  return stable ?? next;
}

/** The key-indexed reuse pass: every next unit is resolved by its stable key. */
function stabilizeByKey(
  previous: readonly SubagentTranscriptUnit[],
  next: readonly SubagentTranscriptUnit[],
): readonly SubagentTranscriptUnit[] {
  const reusable = new Map<string, SubagentTranscriptUnit>();
  for (const unit of previous) reusable.set(unit.key, unit);
  let changed = false;
  const stable = next.map((unit) => {
    const before = reusable.get(unit.key);
    if (!before || before.kind !== unit.kind) return unit;
    if (before.kind === "prompt" && unit.kind === "prompt") {
      if (before.task !== unit.task || before.attachments !== unit.attachments) return unit;
      changed = true;
      return before;
    }
    if (before.kind !== "prompt" && unit.kind !== "prompt" && before.message === unit.message) {
      changed = true;
      return before;
    }
    return unit;
  });
  return changed ? stable : next;
}

/**
 * Per-instance reuse of rendered row elements, keyed by the row's stable key.
 *
 * The unit list is rebuilt on every streamed frame, but stabilized units keep
 * their object identity. A flat `units.map` would create one React element
 * per mounted row per frame even when every row component then bails out;
 * grouping rows into chunks instead remounts unchanged rows whenever a row
 * appends or prepends. This cache is the flat-list equivalent: for each row
 * the caller asks `resolve` with a factory, and a hit requires the very same
 * unit object, the same handoff ordinal, and the same running flag — the
 * factory then does not run and the exact element object from the previous
 * commit is handed back, preserving React's keyed sibling identity (and
 * local state) across prepend, append, insert, and delete. Misses create and
 * store a fresh element. The cache holds only the last resolved list's keys,
 * so it stays bounded to the mounted run and drops rows that leave it.
 */
export type SubagentRowElementCache = {
  resolve<T, E>(
    key: string,
    unit: T,
    ordinal: number | undefined,
    running: boolean,
    create: () => E,
    lifecycleKey?: string,
  ): E;
  /** Drop every cached row not resolved since the last `commit`. */
  commit(): void;
  size(): number;
};

export function createSubagentRowElementCache(): SubagentRowElementCache {
  type Entry = {
    unit: unknown;
    ordinal: number | undefined;
    running: boolean;
    lifecycleKey: string | undefined;
    element: unknown;
    stamp: number;
  };
  const entries = new Map<string, Entry>();
  let generation = 0;
  return {
    resolve(key, unit, ordinal, running, create, lifecycleKey) {
      const hit = entries.get(key);
      if (
        hit &&
        hit.unit === unit &&
        hit.ordinal === ordinal &&
        hit.running === running &&
        hit.lifecycleKey === lifecycleKey
      ) {
        hit.stamp = generation;
        return hit.element as never;
      }
      const element = create();
      entries.set(key, { unit, ordinal, running, lifecycleKey, element, stamp: generation });
      return element;
    },
    commit() {
      generation += 1;
      for (const [key, entry] of entries) {
        if (entry.stamp < generation - 1) entries.delete(key);
      }
    },
    size() {
      return entries.size;
    },
  };
}
