/**
 * What to do with one workspace delivery (a `workspace.get` poll result) given
 * the state the view is already in.
 *
 * A delivery and the unsaved-changes confirmation can be in flight together.
 * Getting the order wrong does not throw — it silently produces the wrong
 * result, and both cases really happened:
 *
 *   ① The host brings the view to a new project and opens a file there, and the
 *      user edits **that new file**. Two seconds later a poll delivers the same
 *      group again (the host pushes nothing, see workspace.ts). Asking about the
 *      dirty buffer before comparing group identity would raise a "the project
 *      changed" confirmation here; answering "Discard" clears the dirty flag while
 *      the following apply is deduplicated to a no-op — the tree and the file
 *      stay put, yet the edits no longer count.
 *   ② The view sits on A with unsaved content and the host asks for a file in B:
 *      the confirmation goes up with "apply B + open that file" in the pending
 *      slot. If the first poll that sees B (its own `last` is still A) overwrites
 *      that slot, answering "Discard" only reloads B and the requested file is
 *      never opened.
 *
 * So the decision must run in this order:
 *   group identity already applied  → duplicate    (the delivery is a no-op; do not ask about dirt)
 *   same group already has a pending switch → keep-pending (that intent is more specific; it must not be displaced)
 *   group really changed and content is unsaved → confirm (push into the slot and ask once; a newer group still overwrites)
 *   group really changed and content is clean → apply
 *
 * The slot holds **group identity**, not arrival order: a genuinely newer group
 * overwrites the older pending intent, so the view never stays on a project the
 * user already left.
 */

/** The single slot behind the unsaved-changes confirmation. */
export type PendingTransition = {
  /** Group identity (workspaceKey) this switch applies; null = group-independent (a file change inside one project). */
  workspace: string | null;
  /** What actually runs after the user answers "discard and switch" / "save and switch". */
  run: () => void;
};

export type WorkspaceDeliveryDecision = "duplicate" | "keep-pending" | "confirm" | "apply";

export type WorkspaceDeliveryInput = {
  /** Group identity (workspaceKey) of this delivery. */
  key: string | null;
  /** Group identity the view has already applied; undefined = none applied yet. */
  appliedKey: string | null | undefined;
  /** The switch waiting for the user's answer; null = no confirmation is open. */
  pending: PendingTransition | null;
  /** The current buffer holds unsaved content. */
  dirty: boolean;
};

export function planWorkspaceDelivery(input: WorkspaceDeliveryInput): WorkspaceDeliveryDecision {
  // ① Compare group identity first: a duplicate delivery is a no-op, and "dirty"
  // must not raise a confirmation that is unable to change anything.
  if (input.key === input.appliedKey) return "duplicate";
  // ② Then protect the pending intent: a duplicate delivery of the same group
  // would only reload the group and drop "open the file the host requested".
  if (input.pending && input.pending.workspace === input.key) return "keep-pending";
  // ③ Only a group that really changed is worth one question about unsaved content.
  if (input.dirty) return "confirm";
  return "apply";
}
