/**
 * The numbers the three city levels agree on. Renderer-free.
 *
 * One world unit is one metre. Every level is cut on the same lattice:
 * a DISTRICT cell is four superblocks on a side, a SUPERBLOCK is the
 * ground between four major roads, and a STREET cell is a quarter of a
 * superblock. The major roads run on the superblock lattice, so a
 * superblock cell owns exactly the ground inside its four centrelines and
 * nothing a neighbour could also claim.
 */
import {
  fieldFromJson,
  parseFieldText,
  type Field,
  type Graph,
  type NodeDef,
  type NodeHandle,
} from "pcg-ts";

/** Superblock edge: the cell of the `blocks` level. */
export const CELL = 320;
/** District edge: the cell of the `districts` level (4 x 4 superblocks). */
export const DISTRICT = CELL * 4;
/** Street-level cell: a quarter of a superblock. */
export const STREET_CELL = CELL / 2;

/** District kinds, as the `kind` attribute stores them. */
export const KIND = { core: 0, midrise: 1, residential: 2, industrial: 3, park: 4 } as const;

/** Height of a pavement above the carriageway. */
export const KERB = 0.16;
/** Width of the pavement ring a block keeps round its lots. */
export const PAVE = 4.5;

/** Every `RIVER_EVERY`th row of superblocks carries the river. */
export const RIVER_EVERY = 5;
/** Half the river's width, and the quay kept clear beyond each bank. */
export const RIVER_HALF = 26;
export const QUAY = 7;
/** Spacing of the river centreline's points along x. */
export const RIVER_STEP = 8;

/** The seed the page opens on, and the one its named views are posed against. */
export const HOME_SEED = 20261109;

/** How far `seed` is from home, spread over 32 bits: 0 at home, and unrelated for neighbouring seeds. */
function away(seed: number): number {
  return Math.imul((seed >>> 0) - HOME_SEED, 0x9e3779b1) >>> 0;
}

/**
 * The seed of one of the city's noises. It is a function of the CITY's
 * seed and of nothing else. A noise seeded by the node that reads it would
 * be a different noise in each node, and two superblocks have to agree on
 * how central the road between them is.
 */
export function noiseSeed(base: number, seed: number): number {
  return (base + away(seed)) >>> 0;
}

/** Which row of each {@link RIVER_EVERY} carries the river: 2 at home. */
export function riverRow(seed: number): number {
  return (2 + (away(seed) % RIVER_EVERY)) % RIVER_EVERY;
}

/**
 * Where downtown's middle stands, [x, z] in metres: the origin at home, and
 * up to 380 m off it along each axis anywhere else. That is near enough
 * that the origin is always downtown.
 */
export function downtown(seed: number): readonly [number, number] {
  const a = away(seed);
  return [Math.round((((a << 16) >> 16) / 32768) * 380), Math.round(((a >> 16) / 32768) * 380)];
}

/**
 * A field written as text. The grammar is the library's own
 * (`parseFieldText`), which reads like the TypeScript combinators and
 * carries the box names (`box("sx")`) that have no constructor.
 */
export function F(text: string): Field {
  return fieldFromJson(parseFieldText(text));
}

/** Field text: this cell's `kind` is one of the listed kinds. */
export function kindIs(...kinds: number[]): string {
  return `(${kinds.map((k) => `(attribute("kind") == ${k})`).join(" + ")})`;
}

/** `lookup` over a per-kind table: [core, midrise, residential, industrial, park]. */
export function byKind(table: readonly number[]): string {
  return `lookup(attribute("kind"), [${table.join(", ")}])`;
}

/** Shorthand: `then(from, def, params, id)` adds a node fed from `from`'s `out`. */
export function chain(g: Graph) {
  return <P extends object>(
    from: NodeHandle<never> | NodeHandle,
    def: NodeDef<P>,
    params: Partial<P>,
    id: string,
  ): NodeHandle<P> => {
    const node = g.add(def, params, id);
    g.connect(from, "out", node, "in");
    return node;
  };
}
