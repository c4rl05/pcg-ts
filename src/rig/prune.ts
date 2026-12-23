/**
 * PRUNING: pieces taken out of a rig with all that hangs from them.
 *
 * A piece stands on its parent, so what grew from a removed piece goes too,
 * and so does every link with an end on something that went. The exception is
 * what a closure still holds: a closure says two sockets already meet, so a
 * part cut off from its root that is closed onto a part that stays is held from
 * there. It keeps every piece, and the joins between the closure and the cut
 * are turned round, the child of each becoming its parent.
 */
import type { Geometry } from "../data/index.js";
import { gatherPoints, gatherPrimitives } from "../nodes/util.js";
import type { ReadRig } from "./columns.js";
import { column } from "./inputs.js";
import { CLOSURE } from "./links.js";
import { across, ownPlace, slotTaken } from "./places.js";

const STAYS = 0;
/** Asked for by the caller. */
const REMOVED = 1;
/** Cut off, and gone unless a closure holds it. */
const FALLS = 2;

export interface Pruned {
  readonly rig: Geometry;
  /** Undefined where nothing in them changed. */
  readonly bodies: Geometry | undefined;
  readonly volumes: Geometry | undefined;
  readonly removed: number;
}

/** Remove the pieces `doomed` marks, at least one, from `src`, which `rig` was read from. */
export function prune(node: string, src: Geometry, bodies: Geometry | undefined, volumes: Geometry | undefined, rig: ReadRig, doomed: Uint8Array): Pruned {
  const { pieces: s, bodies: b } = rig;
  const n = s.count;
  const state = Uint8Array.from(doomed, (d) => (d === 1 ? REMOVED : STAYS));
  const stack: number[] = [];
  for (let p = 0; p < n; p++) if (state[p] === REMOVED) stack.push(p);
  while (stack.length > 0) {
    const p = stack.pop()!;
    for (let c = s.firstChild[p]; c >= 0; c = s.nextSibling[c]) {
      if (state[c] !== STAYS) continue;
      state[c] = FALLS;
      stack.push(c);
    }
  }
  const { used, changed } = hold(rig, state);

  const kept: number[] = [];
  for (let p = 0; p < n; p++) if (state[p] === STAYS) kept.push(p);
  // A link's row counts the links, not the primitives, of which some may be the caller's own.
  const kinds = src.attrs.primitive.get("linkKind");
  const prims: number[] = [];
  for (let q = 0, l = 0; q < src.primitiveCount; q++) {
    const link = kinds?.type === "string" && kinds.getString(q) !== "" ? l++ : -1;
    if (used.has(link)) continue;
    const [v, count] = [src.primVertexStart[q], src.primVertexCount[q]];
    let whole = true;
    for (let i = v; i < v + count && whole; i++) whole = state[src.vertexToPoint[i]] === STAYS;
    if (whole) prims.push(q);
  }
  const out = gatherPrimitives(src, prims, kept);
  const row = new Int32Array(n).fill(-1);
  kept.forEach((p, i) => (row[p] = i));
  if (changed.length > 0) writeParents(node, out, rig, row, changed);

  const standing = bodiesLeft(rig, state);
  if (!standing.includes(0)) return { rig: out, bodies: undefined, volumes: undefined, removed: n - kept.length };
  const rows: number[] = [];
  const index = new Int32Array(b.count);
  standing.forEach((stands, i) => {
    index[i] = rows.length;
    if (stands === 1) rows.push(i);
  });
  const bodyIndex = column(node, "rig", out, "bodyIndex", "i32", 1)?.writable();
  if (bodyIndex !== undefined) kept.forEach((p, i) => (bodyIndex[i] = index[s.body[p]]));
  return { rig: out, bodies: gatherPoints(bodies!, rows), volumes: volumesLeft(node, volumes, rig, standing), removed: n - kept.length };
}

/** Keep what falls and is closed onto what stays, and turn its joins to hang from there. Returns the closures that became joins, and the pieces whose columns changed. */
function hold(rig: ReadRig, state: Uint8Array): { used: ReadonlySet<number>; changed: readonly number[] } {
  const { pieces: s, links } = rig;
  const used = new Set<number>();
  const changed = new Set<number>();
  const closures: number[] = [];
  for (let l = 0; l < links.count; l++) if (links.kind[l] === CLOSURE && links.joined.has(l)) closures.push(l);
  // By id, so the order of the input changes nothing.
  closures.sort((x, y) => (links.before(x, y) ? -1 : 1));
  for (let again = true; again; ) {
    again = false;
    for (const l of closures) {
      const [i, j] = links.joined.get(l)!;
      const [a, b] = [links.a[l], links.b[l]];
      const flip = state[a] === FALLS;
      const [x, y] = flip ? [a, b] : [b, a];
      if (state[x] !== FALLS || state[y] !== STAYS || !hangs(rig, state, x, y)) continue;
      reroot(rig, state, x, flip ? i : j, y, flip ? j : i);
      used.add(l);
      const stack = [x];
      while (stack.length > 0) {
        const p = stack.pop()!;
        if (state[p] !== FALLS) continue;
        state[p] = STAYS;
        changed.add(p);
        follow(rig, p);
        for (let c = s.firstChild[p]; c >= 0; c = s.nextSibling[c]) stack.push(c);
      }
      again = true;
    }
  }
  return { used, changed: [...changed] };
}

/** Whether all from `x` up to the cut is on the body of `y`: a join that moves cannot be turned round. */
function hangs({ pieces: s }: ReadRig, state: Uint8Array, x: number, y: number): boolean {
  for (let p = x; p >= 0 && state[p] === FALLS; p = s.parent[p]) if (s.body[p] !== s.body[y]) return false;
  return true;
}

/** Join `x` by its socket `own` to socket `on` of `y`, and turn every join from there up to the cut round. */
function reroot({ pieces: s, table: t }: ReadRig, state: Uint8Array, x: number, own: number, y: number, on: number): void {
  let [p, parent, ownSocket, parentSocket] = [x, y, own, on];
  const at = new Float64Array(2);
  const next = new Float64Array(2);
  while (p >= 0) {
    const above = s.parent[p];
    const [wasOwn, wasOn] = [s.ownSocket[p], s.parentSocket[p]];
    // Hung by a rail or a face, from an earlier turn, it is back on a place of that.
    if (wasOwn >= 0 && t.socketWide[wasOwn] === 1) ownPlace(t, s, p, next);
    else next.fill(0);
    s.unlink(p);
    let slot = 0;
    while (parentSocket >= 0 && t.socketWide[parentSocket] === 0 && slot + 1 < t.socketCapacity[parentSocket] && slotTaken(s, parent, parentSocket, slot)) slot++;
    s.link(p, parent);
    s.parentHi[p] = s.idHi[parent];
    s.parentLo[p] = s.idLo[parent];
    s.ownSocket[p] = ownSocket;
    s.parentSocket[p] = parentSocket;
    s.slot[p] = slot;
    [s.at[p], s.atY[p]] = at;
    at.set(next);
    if (above < 0 || state[above] !== FALLS) return;
    [p, parent, ownSocket, parentSocket] = [above, p, wasOn, wasOwn];
  }
}

/** Work out what of `p` follows from its parent. */
function follow({ pieces: s, table: t }: ReadRig, p: number): void {
  const parent = s.parent[p];
  s.depth[p] = s.depth[parent] + 1;
  let step = 0;
  if (s.parentSocket[p] >= 0) step = across(t, s, parent, s.parentSocket[p], s.at[p], s.atY[p]);
  else {
    // A rig whose columns do not say which sockets were joined.
    for (let a = 0; a < 3; a++) step += (s.P[p * 3 + a] - s.P[parent * 3 + a]) ** 2;
    step = Math.sqrt(step);
  }
  s.along[p] = s.along[parent] + step;
}

function writeParents(node: string, out: Geometry, rig: ReadRig, row: Int32Array, changed: readonly number[]): void {
  const { pieces: s, table: t } = rig;
  const col = (name: string, type: "u32" | "i32" | "f32" | "string", size: number) => column(node, "rig", out, name, type, size) ?? out.attrs.point.add(name, type, size);
  const [parentSocket, ownSocket] = [col("parentSocket", "string", 1), col("ownSocket", "string", 1)];
  const [parentId, slot, depth] = [col("parentId", "u32", 2).writable(), col("socketSlot", "i32", 1).writable(), col("depth", "i32", 1).writable()];
  const [at, along] = [col("socketAt", "f32", 2).writable(), col("along", "f32", 1).writable()];
  for (const p of changed) {
    const i = row[p];
    parentId[i * 2] = s.parentHi[p];
    parentId[i * 2 + 1] = s.parentLo[p];
    parentSocket.setString(i, s.parentSocket[p] < 0 ? "" : t.socketId[s.parentSocket[p]]);
    ownSocket.setString(i, s.ownSocket[p] < 0 ? "" : t.socketId[s.ownSocket[p]]);
    slot[i] = s.slot[p];
    at[i * 2] = s.at[p];
    at[i * 2 + 1] = s.atY[p];
    depth[i] = s.depth[p];
    along[i] = s.along[p];
  }
}

/** 1 for each body that is left: all but those every piece of which went, and those that hung from them. */
function bodiesLeft({ pieces: s, bodies: b }: ReadRig, state: Uint8Array): Uint8Array {
  const had = new Uint8Array(b.count);
  const has = new Uint8Array(b.count);
  for (let p = 0; p < state.length; p++) {
    had[s.body[p]] = 1;
    if (state[p] === STAYS) has[s.body[p]] = 1;
  }
  has[0] = 1;
  // Parents come first, so one walk up and one down reach all of them.
  for (let i = b.count - 1; i > 0; i--) if (has[i] === 1) has[b.parent[i]] = 1;
  for (let i = 1; i < b.count; i++) if (had[i] === 0 && has[b.parent[i]] === 1) has[i] = 1;
  return has;
}

/** The volumes without those of bodies that went, or undefined when all stay. */
function volumesLeft(node: string, volumes: Geometry | undefined, { bodies: b }: ReadRig, standing: Uint8Array): Geometry | undefined {
  if (volumes === undefined) return undefined;
  const id = column(node, "volumes", volumes, "body", "u32", 2)?.data;
  if (id === undefined) return undefined;
  const rows: number[] = [];
  for (let i = 0; i < volumes.pointCount; i++) {
    const body = b.find(id[i * 2], id[i * 2 + 1]);
    if (body < 0 || standing[body] === 1) rows.push(i);
  }
  return rows.length === volumes.pointCount ? undefined : gatherPoints(volumes, rows);
}
