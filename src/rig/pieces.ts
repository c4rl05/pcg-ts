/** The pieces of a rig as columns, and their ids. */
import { grow } from "./boxIndex.js";

/** "It hit nothing", where a hit is a piece, or -1 - i for volume i, counting on into the links after the volumes. */
export const NO_HIT = -(2 ** 31);

/** The hit to report of two, by id, so it does not depend on the order they were found in. */
export function lowerHit({ idHi, idLo }: Pieces, a: number, b: number): number {
  if (a === NO_HIT) return b;
  if (a < 0 || b < 0) return Math.max(a, b);
  return idHi[b] < idHi[a] || (idHi[b] === idHi[a] && idLo[b] < idLo[a]) ? b : a;
}

/** Ids to piece indices: open addressing on both words. */
class IdMap {
  private slots = new Int32Array(1024).fill(-1);
  private mask = 1023;
  private used = 0;

  constructor(private readonly s: Pieces) {}

  get(hi: number, lo: number): number {
    for (let k = hi & this.mask; ; k = (k + 1) & this.mask) {
      const p = this.slots[k];
      if (p < 0) return -1;
      if (this.s.idHi[p] === hi && this.s.idLo[p] === lo) return p;
    }
  }

  /** Point an id at a piece, replacing whatever held it. */
  set(p: number): void {
    if ((this.used + 1) * 2 > this.mask) {
      const old = this.slots;
      this.slots = new Int32Array(old.length * 2).fill(-1);
      this.mask = this.slots.length - 1;
      this.used = 0;
      for (const q of old) if (q >= 0) this.put(q);
    }
    this.put(p);
  }

  private put(p: number): void {
    const hi = this.s.idHi[p];
    const lo = this.s.idLo[p];
    for (let k = hi & this.mask; ; k = (k + 1) & this.mask) {
      const q = this.slots[k];
      if (q < 0) this.used++;
      else if (this.s.idHi[q] !== hi || this.s.idLo[q] !== lo) continue;
      this.slots[k] = p;
      return;
    }
  }
}

/** The pieces of a rig, input ones first, then the grown ones in the order they were placed. */
export class Pieces {
  count = 0;
  type = new Int32Array(256);
  P = new Float32Array(256 * 3);
  quat = new Float32Array(256 * 4);
  rows = new Float64Array(256 * 9);
  idHi = new Uint32Array(256);
  idLo = new Uint32Array(256);
  parentHi = new Uint32Array(256);
  parentLo = new Uint32Array(256);
  /** Its body, a row of {@link Bodies}. */
  body = new Int32Array(256);
  /** 0 for a piece whose rule gave up the room it moves in: it is tested at rest and no more. */
  sweeps = new Uint8Array(256).fill(1);
  /** Index of the parent, or -1 for a root or a piece whose parent is gone. */
  parent = new Int32Array(256);
  /** Table socket on the parent, or -1. */
  parentSocket = new Int32Array(256);
  /** The piece's own table socket that is taken by its join, or -1 for a root. */
  ownSocket = new Int32Array(256);
  slot = new Int32Array(256);
  /** Where on its parent's socket, along that one's +X and +Y. */
  at = new Float32Array(256);
  atY = new Float32Array(256);
  depth = new Int32Array(256);
  along = new Float32Array(256);
  alive = new Uint8Array(256);
  firstChild = new Int32Array(256).fill(-1);
  nextSibling = new Int32Array(256).fill(-1);
  /** The place it was grown at, and the candidate chosen there; -1 for an input piece. */
  place = new Int32Array(256);
  choice = new Int32Array(256);
  /** Its boxes in the index: `boxCount` ids from `firstBox`, and its own places. */
  firstBox = new Int32Array(256);
  /** Its first entry among what moves, when it does. */
  firstSweep = new Int32Array(256);
  firstPlace = new Int32Array(256);
  placeCount = new Int32Array(256);
  originBox = new Int32Array(256);
  readonly byId = new IdMap(this);

  /** Room for one more piece; returns its index. */
  push(): number {
    if (this.count === this.type.length) {
      for (const k of PIECE_COLUMNS) (this as unknown as Record<string, unknown>)[k] = grow(this[k]);
      this.firstChild.fill(-1, this.count);
      this.nextSibling.fill(-1, this.count);
      this.sweeps.fill(1, this.count);
    }
    return this.count++;
  }

  link(p: number, parent: number): void {
    this.parent[p] = parent;
    if (parent < 0) return;
    this.nextSibling[p] = this.firstChild[parent];
    this.firstChild[parent] = p;
  }

  unlink(p: number): void {
    const parent = this.parent[p];
    if (parent < 0) return;
    if (this.firstChild[parent] === p) this.firstChild[parent] = this.nextSibling[p];
    else {
      let c = this.firstChild[parent];
      while (this.nextSibling[c] !== p) c = this.nextSibling[c];
      this.nextSibling[c] = this.nextSibling[p];
    }
  }
}

const PIECE_COLUMNS = [
  "type", "P", "quat", "rows", "idHi", "idLo", "parentHi", "parentLo", "body", "sweeps", "parent", "parentSocket",
  "ownSocket", "slot", "at", "atY", "depth", "along", "alive", "firstChild", "nextSibling", "place", "choice", "firstBox", "firstSweep",
  "firstPlace", "placeCount", "originBox",
] as const;
