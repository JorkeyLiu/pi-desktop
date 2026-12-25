/**
 * The spent-gesture lifecycle of one newer (forward) page read.
 *
 * A touch of the loaded bottom spends exactly one read. The gate releases
 * on the read's own end - never on a second copy of the host's pending
 * flag, and never on a new loaded array landing: a failed read, a joined
 * read, a discarded answer, and a page that publishes nothing all settle
 * their promise the same way a landed page does, so every ending releases
 * the reader's next gesture. Gestures stamped while the answer was held
 * or while the appended rows were still mounting are spent at the end and
 * at the mount settle respectively, so the landing's own clamp and layout
 * scrolls cannot re-read them as a fresh reach. Only a gesture stamped
 * after the release arms the next page.
 *
 * The lifecycle is bound to the tab identity that began it: switching the
 * source drops it without stamping, and a late end from the old source (or
 * a stale generation of the same source) cannot release or spend anything
 * in the new one.
 */
export type NewerBoundaryState = {
  /** Latest reader-intent stamp already spent by a read or its settle. */
  spentGestureAt: number;
  /** The read lifecycle currently armed, or null between reads. */
  read: { identity: string; generation: number; ended: boolean } | null;
};

export type NewerBoundaryView = {
  /** The host entry still reports a read in flight. */
  refreshing: boolean;
  /** The mounted slice is still travelling or a focus jump is owed. */
  windowPending: boolean;
  /** The published slice was computed for the currently loaded rows. */
  sliceNamesLoaded: boolean;
};

export function initialNewerBoundaryState(): NewerBoundaryState {
  return { spentGestureAt: -Infinity, read: null };
}

/** Spend the arming gesture and open the read's lifecycle. */
export function beginNewerBoundaryRead(
  state: NewerBoundaryState,
  identity: string,
  generation: number,
  intentAt: number,
): NewerBoundaryState {
  return {
    spentGestureAt: intentAt,
    read: { identity, generation, ended: false },
  };
}

/**
 * Mark the read ended and spend every gesture stamped up to now. A stale
 * generation or a previous identity ending late changes nothing.
 */
export function endNewerBoundaryRead(
  state: NewerBoundaryState,
  identity: string,
  generation: number,
  intentAt: number,
): NewerBoundaryState {
  if (state.read?.identity !== identity || state.read.generation !== generation) {
    return state;
  }
  return {
    spentGestureAt: intentAt,
    read: { ...state.read, ended: true },
  };
}

/**
 * Release the gate once the host is idle, the slice names the loaded rows,
 * and the mount travel is done - spending any gesture stamped during the
 * mount. Until then the lifecycle stays armed and no scroll can re-arm on
 * a spent stamp, whatever arrived while it was pending.
 */
export function settleNewerBoundaryRead(
  state: NewerBoundaryState,
  identity: string,
  view: NewerBoundaryView,
  intentAt: number,
): NewerBoundaryState {
  if (!state.read?.ended || state.read.identity !== identity) return state;
  if (view.refreshing || view.windowPending || !view.sliceNamesLoaded) return state;
  return { spentGestureAt: intentAt, read: null };
}

/** Drop the lifecycle for a superseding explicit read, spending its reach. */
export function discardNewerBoundaryRead(
  state: NewerBoundaryState,
  identity: string,
  intentAt: number,
): NewerBoundaryState {
  if (state.read?.identity !== identity) return state;
  return { spentGestureAt: intentAt, read: null };
}

/**
 * Adopt a new source identity: the old lifecycle is dropped unstamped, so
 * a gesture the new source already stamped is never spent by the old read.
 */
export function resetNewerBoundaryIdentity(
  state: NewerBoundaryState,
  identity: string,
): NewerBoundaryState {
  void state;
  void identity;
  return initialNewerBoundaryState();
}

/** Whether this intent stamp may arm the next page: fresh, and no read live. */
export function canArmNewerBoundary(state: NewerBoundaryState, intentAt: number): boolean {
  return state.read === null && intentAt > state.spentGestureAt;
}
