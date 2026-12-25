/**
 * One persistent balanced-tree primitive behind the two immutable snapshot
 * collections a retained projection needs: an indexed sequence and an
 * ordered-key map. A single implicit/explicit treap (split/merge by size for
 * the sequence, by key for the map) covers both, so there is exactly one
 * node shape, one update discipline, and one place where path copying
 * happens — no separate HAMT/RRB pair and no versioned mutable maps.
 *
 * Every update returns a new root and path-copies nodes along the touched
 * path; the previous root keeps answering for its own generation.
 * Priorities are a deterministic function of the key (for maps) or of
 * insertion order (for sequences), never a runtime hash: equal keys
 * collide on the key itself, and sequence order is positional, so no
 * hash-quality assumption can break either collection. Path length is
 * expected O(log n) under these pseudo-random priorities (splitmix of the
 * position, FNV-1a of the key) — it is not a worst-case guarantee: an input
 * whose priorities happened to align badly would degenerate toward O(n).
 * No current input does that (priorities derive only from positions and
 * session ids/keys, never from adversarially chosen values), and the
 * copy-bound tests assert the realized node counts at fixed sizes rather
 * than relying on the expectation.
 */

type SeqNode<T> = {
  value: T;
  priority: number;
  size: number;
  left: SeqNode<T> | undefined;
  right: SeqNode<T> | undefined;
};

type MapNode<K, V> = {
  key: K;
  value: V;
  priority: number;
  size: number;
  left: MapNode<K, V> | undefined;
  right: MapNode<K, V> | undefined;
};

const seqSize = <T>(node: SeqNode<T> | undefined): number => node?.size ?? 0;
const mapSize = <K, V>(node: MapNode<K, V> | undefined): number => node?.size ?? 0;

function seqNode<T>(
  value: T,
  priority: number,
  left: SeqNode<T> | undefined,
  right: SeqNode<T> | undefined,
): SeqNode<T> {
  return { value, priority, size: 1 + seqSize(left) + seqSize(right), left, right };
}

function mapNode<K, V>(
  key: K,
  value: V,
  priority: number,
  left: MapNode<K, V> | undefined,
  right: MapNode<K, V> | undefined,
): MapNode<K, V> {
  return { key, value, priority, size: 1 + mapSize(left) + mapSize(right), left, right };
}

// ---------------------------------------------------------------------------
// Persistent indexed sequence
// ---------------------------------------------------------------------------

function seqSplit<T>(
  node: SeqNode<T> | undefined,
  count: number,
): [SeqNode<T> | undefined, SeqNode<T> | undefined] {
  if (!node) return [undefined, undefined];
  const leftSize = seqSize(node.left);
  if (count <= leftSize) {
    const [left, right] = seqSplit(node.left, count);
    return [left, seqNode(node.value, node.priority, right, node.right)];
  }
  const [left, right] = seqSplit(node.right, count - leftSize - 1);
  return [seqNode(node.value, node.priority, node.left, left), right];
}

function seqMerge<T>(
  left: SeqNode<T> | undefined,
  right: SeqNode<T> | undefined,
): SeqNode<T> | undefined {
  if (!left) return right;
  if (!right) return left;
  if (left.priority < right.priority) {
    return seqNode(left.value, left.priority, left.left, seqMerge(left.right, right));
  }
  return seqNode(right.value, right.priority, seqMerge(left, right.left), right.right);
}

function seqAt<T>(node: SeqNode<T> | undefined, index: number): T | undefined {
  let current = node;
  let remaining = index;
  while (current) {
    const leftSize = seqSize(current.left);
    if (remaining < leftSize) {
      current = current.left;
    } else if (remaining === leftSize) {
      return current.value;
    } else {
      remaining -= leftSize + 1;
      current = current.right;
    }
  }
  return undefined;
}

/** Deterministic per-position priority (splitmix64 of the index). */
function seqPriority(index: number): number {
  let x = (index + 0x9e3779b9) >>> 0;
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b);
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
  return (x ^ (x >>> 16)) >>> 0;
}

/**
 * Yield the values at absolute positions `[from, to)` of the tree rooted
 * at `node` (`lo` = absolute position of the subtree's first element).
 * The single traversal shared by `toArray()` and the iterator: subtrees
 * that do not intersect the range are pruned at entry, so a bounded view
 * visits only range-overlapping nodes plus the O(log n)-expected descent
 * path to them — never the hidden history outside the view. This range
 * awareness is the whole point of the view: it is what keeps a mounted
 * tail window's materialization proportional to the window, not to the
 * sequence behind it.
 */
function* seqWalkRange<T>(
  node: SeqNode<T> | undefined,
  lo: number,
  from: number,
  to: number,
): Generator<T> {
  if (!node || lo >= to || lo + node.size <= from) return;
  const position = lo + seqSize(node.left);
  if (position > from) yield* seqWalkRange(node.left, lo, from, to);
  if (position >= from && position < to) yield node.value;
  if (position + 1 < to) yield* seqWalkRange(node.right, position + 1, from, to);
}

/**
 * An immutable indexed sequence. `range` is an O(1) view (root + bounds);
 * `append`/`set` on a full-root sequence path-copy expected O(log n)
 * nodes (see the file header). `append`/`set` through a bounded view
 * materialize the view's own range first — they never silently drop the
 * elements the view hides, and they never touch the hidden prefix/suffix.
 * `toArray` is the one explicit materialization, for cold/test boundaries
 * and mounted windows, and it walks only this view's range.
 */
export type SnapshotSequence<T> = {
  readonly length: number;
  at(index: number): T | undefined;
  /** The sub-sequence `[start, end)` as a view sharing this snapshot's root. */
  range(start: number, end?: number): SnapshotSequence<T>;
  append(value: T): SnapshotSequence<T>;
  set(index: number, value: T): SnapshotSequence<T>;
  toArray(): T[];
  [Symbol.iterator](): IterableIterator<T>;
};

class SequenceView<T> implements SnapshotSequence<T> {
  readonly length: number;
  private readonly root: SeqNode<T> | undefined;
  private readonly offset: number;

  constructor(root: SeqNode<T> | undefined, length: number, offset: number) {
    this.root = root;
    this.length = length;
    this.offset = offset;
  }

  at(index: number): T | undefined {
    if (!Number.isInteger(index)) return undefined;
    const resolved = index < 0 ? this.length + index : index;
    if (resolved < 0 || resolved >= this.length) return undefined;
    return seqAt(this.root, this.offset + resolved);
  }

  range(start: number, end?: number): SnapshotSequence<T> {
    const from = Math.max(0, Math.min(this.length, Math.trunc(start) || 0));
    const to = end === undefined
      ? this.length
      : Math.max(from, Math.min(this.length, Math.trunc(end) || 0));
    return new SequenceView(this.root, to - from, this.offset + from);
  }

  append(value: T): SnapshotSequence<T> {
    if (this.offset !== 0 || this.length !== seqSize(this.root)) {
      // Appending through a bounded view would silently drop the tail the
      // view hides; materialize the view's own range instead.
      return snapshotSequenceOf(this.toArray()).append(value);
    }
    const priority = seqPriority(this.length);
    return new SequenceView(seqMerge(this.root, seqNode(value, priority, undefined, undefined)), this.length + 1, 0);
  }

  set(index: number, value: T): SnapshotSequence<T> {
    if (!Number.isInteger(index) || index < 0 || index >= this.length) {
      throw new RangeError(`snapshot sequence index ${index} out of bounds for length ${this.length}`);
    }
    // A bounded view first materializes its own range (see the type
    // comment): splitting the shared root at the view-local index would
    // address the hidden prefix, not this view. A full-root view's local
    // index is already its absolute index.
    const base = this.offset === 0 && this.length === seqSize(this.root)
      ? this.root
      : seqFromArray(this.toArray());
    const [head, tail] = seqSplit(base, index);
    const [, rest] = seqSplit(tail, 1);
    const node = seqNode(value, seqPriority(index), undefined, undefined);
    return new SequenceView(seqMerge(seqMerge(head, node), rest), this.length, 0);
  }

  toArray(): T[] {
    const result: T[] = new Array(this.length);
    let index = 0;
    for (const value of seqWalkRange(this.root, 0, this.offset, this.offset + this.length)) {
      result[index] = value;
      index += 1;
    }
    return result;
  }

  *[Symbol.iterator](): IterableIterator<T> {
    yield* seqWalkRange(this.root, 0, this.offset, this.offset + this.length);
  }
}

/**
 * Bulk cold build over an in-order array: create each node exactly once and
 * link them into the Cartesian tree of their priorities (the same tree the
 * incremental `seqMerge` fold produces) with a monotonic stack — O(N)
 * creations and links rather than the O(N log N) path copies of folding
 * `seqNode`+`seqMerge` one append at a time. The nodes are unpublished while
 * they are linked here: nothing outside this function can observe them until
 * the root is returned, so wiring `left`/`right`/`size` in place never
 * mutates a published snapshot. Equal priorities are not popped, so a tied
 * node becomes its predecessor's right child — heap order still holds
 * (parent <= child) and in-order position is what `seqAt`/walks read.
 * Priorities are exactly `seqPriority(index)`, so the built tree is
 * indistinguishable from the previously folded one by every read and update.
 */
function seqFromArray<T>(values: readonly T[]): SeqNode<T> | undefined {
  const stack: SeqNode<T>[] = [];
  for (let index = 0; index < values.length; index++) {
    const node = seqNode(values[index], seqPriority(index), undefined, undefined);
    let left: SeqNode<T> | undefined;
    while (stack.length > 0 && stack[stack.length - 1].priority > node.priority) {
      left = stack.pop();
    }
    node.left = left;
    if (stack.length > 0) {
      stack[stack.length - 1].right = node;
    }
    stack.push(node);
  }
  const root = stack[0];
  if (root) {
    // One iterative post-order pass assigns subtree sizes bottom-up. The
    // stack depth is the tree height (expected O(log n) for these
    // priorities), but the explicit stack keeps even a degenerate build
    // off the call stack.
    const order: SeqNode<T>[] = [];
    const pending: SeqNode<T>[] = [root];
    while (pending.length > 0) {
      const node = pending.pop() as SeqNode<T>;
      order.push(node);
      if (node.left) pending.push(node.left);
      if (node.right) pending.push(node.right);
    }
    for (let index = order.length - 1; index >= 0; index--) {
      const node = order[index];
      node.size = 1 + seqSize(node.left) + seqSize(node.right);
    }
  }
  return root;
}

export function snapshotSequenceOf<T>(values: readonly T[]): SnapshotSequence<T> {
  return new SequenceView<T>(seqFromArray(values), values.length, 0);
}

// ---------------------------------------------------------------------------
// Persistent ordered-key map (string keys)
// ---------------------------------------------------------------------------

function compareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Deterministic key priority: FNV-1a over the key's code units. */
function keyPriority(key: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < key.length; index++) {
    hash ^= key.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0x5bd1e995);
  return (hash ^ (hash >>> 15)) >>> 0;
}

function mapSplit<K extends string, V>(
  node: MapNode<K, V> | undefined,
  key: K,
): [MapNode<K, V> | undefined, MapNode<K, V> | undefined, V | undefined] {
  if (!node) return [undefined, undefined, undefined];
  const cmp = compareKeys(node.key, key);
  if (cmp === 0) return [node.left, node.right, node.value];
  if (cmp > 0) {
    const [left, mid, value] = mapSplit(node.left, key);
    return [left, mapNode(node.key, node.value, node.priority, mid, node.right), value];
  }
  const [mid, right, value] = mapSplit(node.right, key);
  return [mapNode(node.key, node.value, node.priority, node.left, mid), right, value];
}

function mapMerge<K extends string, V>(
  left: MapNode<K, V> | undefined,
  right: MapNode<K, V> | undefined,
): MapNode<K, V> | undefined {
  if (!left) return right;
  if (!right) return left;
  if (left.priority < right.priority) {
    return mapNode(left.key, left.value, left.priority, left.left, mapMerge(left.right, right));
  }
  return mapNode(right.key, right.value, right.priority, mapMerge(left, right.left), right.right);
}

/**
 * An immutable string-keyed map. `set` overwrites in place (path copy),
 * `delete` removes; neither assumes keys are unique-on-arrival or
 * append-only — repeated tool-call ids simply overwrite, exactly like the
 * `Map` this replaces. Lookup/update are O(log n) expected (treap by
 * deterministic key priority).
 */
export type SnapshotMap<V> = {
  readonly size: number;
  get(key: string): V | undefined;
  has(key: string): boolean;
  set(key: string, value: V): SnapshotMap<V>;
  delete(key: string): SnapshotMap<V>;
  [Symbol.iterator](): IterableIterator<[string, V]>;
};

class MapView<V> implements SnapshotMap<V> {
  readonly size: number;
  private readonly root: MapNode<string, V> | undefined;

  constructor(root: MapNode<string, V> | undefined, size: number) {
    this.root = root;
    this.size = size;
  }

  get(key: string): V | undefined {
    let node = this.root;
    while (node) {
      const cmp = compareKeys(node.key, key);
      if (cmp === 0) return node.value;
      node = cmp > 0 ? node.left : node.right;
    }
    return undefined;
  }

  has(key: string): boolean {
    return this.get(key) !== undefined || this.hasStoredUndefined(key);
  }

  private hasStoredUndefined(key: string): boolean {
    // `callFacts` legitimately stores `undefined`; membership must not
    // depend on the value being non-undefined.
    let node = this.root;
    while (node) {
      const cmp = compareKeys(node.key, key);
      if (cmp === 0) return true;
      node = cmp > 0 ? node.left : node.right;
    }
    return false;
  }

  set(key: string, value: V): SnapshotMap<V> {
    const [left, right, existing] = mapSplit(this.root, key);
    const node = mapNode(key, value, keyPriority(key), undefined, undefined);
    const root = mapMerge(mapMerge(left, node), right);
    return new MapView<V>(root, this.size + (existing === undefined && !this.has(key) ? 1 : 0));
  }

  delete(key: string): SnapshotMap<V> {
    if (!this.has(key)) return this;
    const [left, right] = mapSplit(this.root, key);
    return new MapView<V>(mapMerge(left, right), this.size - 1);
  }

  *[Symbol.iterator](): IterableIterator<[string, V]> {
    const walk = function* (node: MapNode<string, V> | undefined): Generator<[string, V]> {
      if (!node) return;
      yield* walk(node.left);
      yield [node.key, node.value];
      yield* walk(node.right);
    };
    yield* walk(this.root);
  }
}

export function emptySnapshotMap<V>(): SnapshotMap<V> {
  return new MapView<V>(undefined, 0);
}

/**
 * Bulk cold build from key/value pairs with native `Map` semantics: a later
 * pair overwrites an earlier one for the same key (values may be
 * `undefined`), then the distinct keys are sorted once (O(K log K)
 * comparisons) and linked into the Cartesian tree of their deterministic
 * key priorities — exactly one node creation per distinct key, never a
 * repeated persistent `set`. As with `seqFromArray`, the nodes are
 * unpublished while linked and only become visible when the root is
 * returned, so in-place wiring cannot mutate a published snapshot.
 * Equal priorities (only possible for distinct keys whose FNV-1a hashes
 * collide) are not popped: the tied node becomes its predecessor's right
 * child, heap order (parent <= child) holds, and key order — which is all
 * lookups and iteration read — is unaffected.
 */
export function snapshotMapOf<V>(
  entries: Iterable<readonly [string, V]>,
): SnapshotMap<V> {
  const deduped = new Map<string, V>(entries);
  const sorted = [...deduped.entries()].sort(([a], [b]) => compareKeys(a, b));
  const stack: MapNode<string, V>[] = [];
  for (const [key, value] of sorted) {
    const node = mapNode(key, value, keyPriority(key), undefined, undefined);
    let left: MapNode<string, V> | undefined;
    while (stack.length > 0 && stack[stack.length - 1].priority > node.priority) {
      left = stack.pop();
    }
    node.left = left;
    if (stack.length > 0) {
      stack[stack.length - 1].right = node;
    }
    stack.push(node);
  }
  const root = stack[0];
  if (root) {
    const order: MapNode<string, V>[] = [];
    const pending: MapNode<string, V>[] = [root];
    while (pending.length > 0) {
      const node = pending.pop() as MapNode<string, V>;
      order.push(node);
      if (node.left) pending.push(node.left);
      if (node.right) pending.push(node.right);
    }
    for (let index = order.length - 1; index >= 0; index--) {
      const node = order[index];
      node.size = 1 + mapSize(node.left) + mapSize(node.right);
    }
  }
  return new MapView<V>(root, sorted.length);
}

