/**
 * RunControl: the single steering-wake owner of one active agent run.
 *
 * Every active run instance owns exactly one control, created with the
 * run and disposed when that run ends: a main prompt run mints its
 * control at prompt start and disposes it as the prompt unwinds at
 * settlement — normal completion, abort-driven unwind, fatal error,
 * or runtime disposal (note `abort()` itself only wakes waits; the
 * dispose runs in the settling prompt's `finally`); a
 * delegate's control lives inside its `SubagentRun` and dies with it.
 * The next prompt / resumed run always gets a fresh control instance.
 * There is no per-wait control and no hierarchy fork: main and child
 * runs use the identical contract, and a control only ever wakes
 * `TaskWait`s registered on its own run.
 *
 * Queue fact source stays with pi-agent-core: no message queue is
 * mirrored here. `hasPendingSteer` is the owner's `SteerLifecycle`
 * above: an accepted steer is pending from pi's successful enqueue
 * until its own `message_end` confirms it — including the window
 * where pi has drained its queue into the next turn but delivery has
 * not yet been observed. That is the same judgment for the main run
 * and for a delegate, and follow-ups never enter a lifecycle, so a
 * follow-up can never read as pending steer (this package enqueues
 * no follow-ups today; the separation keeps that true by
 * construction, not by assumption).
 *
 * Wake contract — `wakeWaiters()` may be called only by:
 * - the receiving run itself, at the moment its own loop successfully
 *   enqueues an accepted immediate steer: the main run's `steer()`
 *   ingress and each delegate's `SubagentRun.steer()` (panel steering
 *   and parent-model TaskSteer both reach the delegate's `steer()`).
 *   The wake is part of the enqueue, before any outer echo work, so a
 *   later failure cannot strand the run's waits. Rejected and
 *   idempotent-repeat inputs never reach the enqueue, hence never wake.
 * - teardown of this run (runtime `abort()` wake, prompt settlement,
 *   runtime dispose, parent fatal error), where callers' guards
 *   suppress any `interrupted` report.
 *
 * Everything else never wakes a wait through this control: ordinary
 * prompts (`agent.prompt`), extension `queuePrioritize` host-queue
 * input, internal report/heartbeat prompts, and follow-up queueing.
 * Those enter the loop through their existing paths unchanged.
 *
 * Notification is not consumption: a woken `TaskWait` still assembles
 * any settled reports into its result and registers only a delivery
 * receipt; delivery is marked solely by the accepted `toolResult`
 * message. A wake with a report arriving in the same tick therefore
 * carries the report instead of empty-consuming it. After disposal a
 * late wake is a no-op and can never affect a later wait — including
 * a later wait on a resumed run, which owns a fresh control.
 */
/**
 * The one pending-steer lifecycle of a run: accepted (pi enqueued) ->
 * queued -> delivered (`message_end` with the message already in the
 * loop's history). Registration happens only after pi's own `steer()`
 * accepts the message object, so a failed enqueue leaves no ghost
 * pending entry and fires no wake; confirmation happens only at the
 * owner's delivery boundary, matched by message-object identity, so
 * pi draining its queue ahead of that boundary ("drained") never reads
 * as delivered, and identical texts from different sends confirm
 * independently. Clearing is the run-end discard: entries leave
 * unconfirmed, and a late delivery afterwards matches nothing.
 *
 * This registry is deliberately not a message queue: pi-agent-core's
 * steering queue remains the only place messages wait to execute. The
 * lifecycle only remembers, per owner run, which accepted objects are
 * still unconsumed and the metadata each owner attaches to its own
 * (root: row id / deferred tools / image references; delegate: causal
 * anchor id). Owner policies built on top — root retain-on-abort,
 * delegate handoff absorption via the steering ledger — stay with
 * their owners and read this registry / its confirmations.
 */
export class SteerLifecycle<TMessage, TMeta> {
  private readonly pending = new Map<TMessage, TMeta>();

  constructor(
    private readonly deps?: { onRegister?: (message: TMessage, meta: TMeta) => void },
  ) {}

  /** Number of accepted steers not yet delivered in this run. */
  get size(): number {
    return this.pending.size;
  }

  /** Whether any accepted steer is still unconsumed in this run. */
  hasPending(): boolean {
    return this.pending.size > 0;
  }

  /** Whether this exact message object is an unconsumed accepted steer. */
  has(message: TMessage): boolean {
    return this.pending.has(message);
  }

  /** The metadata recorded for an unconsumed accepted steer, if any. */
  get(message: TMessage): TMeta | undefined {
    return this.pending.get(message);
  }

  /** Live pending entries in acceptance order (snapshot before mutating). */
  entries(): IterableIterator<readonly [TMessage, TMeta]> {
    return this.pending.entries() as IterableIterator<readonly [TMessage, TMeta]>;
  }

  /**
   * Record a steer pi has just accepted. Registration is the pending
   * fact; any owner bookkeeping keyed to acceptance (causal-tracker
   * registration) runs through `onRegister` here, once per identity.
   */
  register(message: TMessage, meta: TMeta): void {
    if (this.pending.has(message)) return;
    this.pending.set(message, meta);
    this.deps?.onRegister?.(message, meta);
  }

  /**
   * Confirm delivery of exactly this message object: removes it from
   * pending and returns its metadata. `undefined` for anything not
   * pending (ordinary prompts, late deliveries after discard), so a
   * late `message_end` can never confirm a successor run's steer.
   */
  confirm(message: TMessage): TMeta | undefined {
    const meta = this.pending.get(message);
    if (meta === undefined) return undefined;
    this.pending.delete(message);
    return meta;
  }

  /** Run-end discard: every unconsumed steer leaves without confirming. */
  clear(): void {
    this.pending.clear();
  }
}

export class RunControl {
  private readonly waiters = new Set<() => void>();
  private disposed = false;

  constructor(
    private readonly deps: { hasPendingSteer: () => boolean },
  ) {}

  /** Whether an accepted immediate steer is still unconsumed in this run. */
  hasPendingSteer(): boolean {
    return !this.disposed && this.deps.hasPendingSteer();
  }


  /**
   * Wake every `TaskWait` currently registered on this run. See the
   * module contract for the only callers allowed to invoke this.
   */
  wakeWaiters(): void {
    if (this.disposed) return;
    for (const waiter of [...this.waiters]) waiter();
  }

  /** Register one wait's wake listener. Returns its unregister. */
  registerWakeWaiter(listener: () => void): () => void {
    if (this.disposed) return () => undefined;
    this.waiters.add(listener);
    return () => {
      this.waiters.delete(listener);
    };
  }

  /** End of life: late wakes and registrations become no-ops. */
  dispose(): void {
    this.disposed = true;
    this.waiters.clear();
  }

  get isDisposed(): boolean {
    return this.disposed;
  }
}
