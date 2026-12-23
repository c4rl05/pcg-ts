/**
 * KITS: the piece types a rig is built from, as plain JSON.
 *
 * A piece is boxes (what it fills), clearances (what must stay empty round
 * it), sockets (where other pieces may join) and tags (what rules select
 * on). The library knows none of what a piece MEANS: a truss, a lamp and a
 * scaffold board are the same record.
 *
 * A kit is checked and frozen when it is registered, and a name can be
 * registered once, so within one process a name is one kit for ever. That
 * is what lets a node cite a kit by name and still be memoised on its params
 * alone. The content hash is for everything beyond one process: a worker, a
 * saved graph, another build. A citation carrying a hash is refused when the
 * kit found under that name is not the one it was written against.
 */
import { suggestNames } from "../diagnostics/didYouMean.js";
import { withoutNegativeZero } from "../graph/paramValue.js";
import { hashCombine, hashString } from "../random/index.js";

// Type aliases rather than interfaces, here and in rules.ts: only an alias is
// assignable to the JSON a node param takes, so a typed kit needs no cast.

/** A 3-vector, in metres where it is a position or a size. */
export type Vec3 = readonly [number, number, number];

/** A box in a piece's own space. With no `out` and `up` it lies along the piece's axes. */
export type KitBox = {
  readonly center: Vec3;
  /** Full extent along the box's own x, y and z. */
  readonly size: Vec3;
  /** Where the box's own +Z points, for a box turned inside its piece. Needs `up`. */
  readonly out?: Vec3;
  /** Where the box's own +Y points. */
  readonly up?: Vec3;
};

/**
 * Where a socket sits and faces, in the piece's own space: `out` (+Z) leaves
 * the piece and `up` (+Y) is square to it. The socket's +X is `up x out`,
 * and is the way a rail runs.
 */
export type SocketFrame = {
  readonly at: Vec3;
  readonly out: Vec3;
  readonly up: Vec3;
};

/**
 * How what joins a socket can move. Rest is 0, and is how a rig is built and
 * stored; the host sets the values between the limits. The axis is in the
 * socket's own frame, whose +X is `up x out`, +Y is up and +Z is out, so
 * [0, 0, 1] turns the joined piece about the join itself.
 */
export type Joint = {
  /** "hinge" turns about the axis, "slide" moves along it, "ball" twists about it and leans any way off it. */
  readonly type: "hinge" | "slide" | "ball";
  readonly axis: Vec3;
  /** Degrees for a hinge and for a ball's twist, metres for a slide; from `min` of 0 or less to `max` of 0 or more. A ball's default is 0. */
  readonly min?: number;
  readonly max?: number;
  /** Balls only, and required there: how many degrees the axis may lean, 0 to 180. */
  readonly swing?: number;
  /**
   * Metres round the pivot in which what moves is not tested against the body
   * it moves on: the two meet there, whatever the angle. Default 0.
   */
  readonly keepOut?: number;
};

/** A place on a piece where another may join. */
export type Socket = {
  readonly id: string;
  /**
   * "point": one spot. "rail": anywhere from `frame.at` to `length` along the
   * socket's +X. "face": anywhere on the rectangle `size` across, +X by +Y,
   * whose corner is `frame.at`: the lower left one, seen from outside.
   */
  readonly kind: "point" | "rail" | "face";
  /** What rules select sockets by. */
  readonly tag: string;
  readonly frame: SocketFrame;
  /** Rails only, and required there: metres along the socket's +X. */
  readonly length?: number;
  /** Faces only, and required there: metres along the socket's +X and +Y. */
  readonly size?: readonly [number, number];
  /** Rails and faces: the least distance between two children, in metres. Default 0. */
  readonly spacing?: number;
  /** How many children it takes: 1 for a point by default, no limit for a rail or a face. */
  readonly capacity?: number;
  /**
   * How deep, in metres, this piece may be entered at the join. A join's two
   * depths add up. Default 0: the two pieces may touch and no more.
   */
  readonly contact?: number;
  /** What joins here can move. Of the two sockets of a join, one may have a joint. */
  readonly joint?: Joint;
};

/** One type of piece. */
export type PieceType = {
  /** Unique in the kit; also the asset id the host draws. */
  readonly id: string;
  readonly tags: readonly string[];
  /** What the piece fills. */
  readonly solid: readonly KitBox[];
  /** What must stay empty round it, such as the room a lamp swings in. */
  readonly clearance?: readonly KitBox[];
  readonly sockets: readonly Socket[];
  /** What the piece counts for against a limit `by: "cost"`. Default 1. */
  readonly cost?: number;
};

/** A named set of piece types. */
export type Kit = {
  readonly name: string;
  readonly pieces: readonly PieceType[];
};

/** A kit as it is cited: a name, and optionally the hash it must have. */
export type KitRef = {
  readonly name: string;
  readonly hash?: string;
};

/** A registered kit: the frozen record and its content hash. */
export interface RegisteredKit {
  readonly kit: Kit;
  /** 16 lowercase hex digits over everything in the kit but its name. */
  readonly hash: string;
}

const registry = new Map<string, RegisteredKit>();

/** The least squareness two frame axes need, as |cos| of the angle between them. */
const SQUARE_EPS = 1e-6;

function kitError(name: string, message: string): Error {
  return new Error(`rig kit "${name}": ${message}`);
}

export function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Refuse a key nothing reads: a misspelt `clearence` would otherwise be a piece with none. */
function checkKeys(o: Record<string, unknown>, known: readonly string[], fail: (m: string) => Error, what: string): void {
  for (const key of Object.keys(o)) {
    if (known.includes(key) || o[key] === undefined) continue;
    throw fail(`${what} has an unknown key "${key}"; ${suggestNames(key, known).clause}known keys: ${known.join(", ")}`);
  }
}

/** Kit keys the design reserves and this version does not solve: refused, because ignoring one would build a different rig. */
const UNSUPPORTED_PIECE: Readonly<Record<string, string>> = {
  stretch: "stretched pieces are not supported yet; give the kit one piece per length",
};

/** Metres past which positions and sizes are refused: f32 is 64 m coarse there already. */
export const FARTHEST = 1e9;

export function checkVec(v: unknown, what: string, fail: (m: string) => Error): Vec3 {
  if (!Array.isArray(v) || v.length !== 3 || !v.every((c) => typeof c === "number" && Number.isFinite(c))) {
    throw fail(`${what} must be three finite numbers [x, y, z], got ${JSON.stringify(v)}`);
  }
  if (v.some((c) => Math.abs(c as number) > FARTHEST)) throw fail(`${what} must be within ${FARTHEST} of 0, got ${JSON.stringify(v)}`);
  return [v[0] as number, v[1] as number, v[2] as number];
}

function unit(v: Vec3, what: string, fail: (m: string) => Error): Vec3 {
  const len = Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]);
  if (!(len > 1e-9)) throw fail(`${what} is ${JSON.stringify(v)}, which has no direction`);
  return [v[0] / len, v[1] / len, v[2] / len];
}

function checkSquare(out: unknown, up: unknown, what: string, fail: (m: string) => Error): { out: Vec3; up: Vec3 } {
  const o = unit(checkVec(out, `${what} out`, fail), `${what} out`, fail);
  const u = unit(checkVec(up, `${what} up`, fail), `${what} up`, fail);
  const dot = o[0] * u[0] + o[1] * u[1] + o[2] * u[2];
  if (Math.abs(dot) > SQUARE_EPS) {
    throw fail(`${what} has out ${JSON.stringify(out)} and up ${JSON.stringify(up)}, which are not square to each other`);
  }
  return { out: o, up: u };
}

export function checkBox(v: unknown, what: string, fail: (m: string) => Error): KitBox {
  if (!isObject(v)) throw fail(`${what} must be a box { center, size }, got ${JSON.stringify(v)}`);
  checkKeys(v, ["center", "size", "out", "up"], fail, what);
  const center = checkVec(v.center, `${what} center`, fail);
  const size = checkVec(v.size, `${what} size`, fail);
  if (size.some((s) => s <= 0)) throw fail(`${what} size must be above 0 on every axis, got ${JSON.stringify(v.size)}`);
  if ((v.out === undefined) !== (v.up === undefined)) {
    throw fail(`${what} sets only one of "out" and "up"; a turned box needs both, and a straight one neither`);
  }
  return v.out === undefined ? { center, size } : { center, size, ...checkSquare(v.out, v.up, what, fail) };
}

function checkNonNegative(v: unknown, what: string, fail: (m: string) => Error): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw fail(`${what} must be a number of 0 or more, got ${JSON.stringify(v)}`);
  return v;
}

const SOCKET_KINDS = ["point", "rail", "face"] as const;
const JOINT_TYPES = ["hinge", "slide", "ball"] as const;

function checkJoint(v: unknown, what: string, fail: (m: string) => Error): Joint {
  if (!isObject(v)) throw fail(`${what} must be { type, axis, min, max }, got ${JSON.stringify(v)}`);
  checkKeys(v, ["type", "axis", "min", "max", "swing", "keepOut"], fail, what);
  const type = JOINT_TYPES.find((t) => t === v.type);
  if (type === undefined) throw fail(`${what} type must be one of: ${JOINT_TYPES.join(", ")}; got ${JSON.stringify(v.type)}`);
  const ball = type === "ball";
  if (!ball && v.swing !== undefined) throw fail(`${what} is a ${type}, and "swing" belongs to a ball`);
  const [most, unitName] = type === "slide" ? [FARTHEST, "metres"] : [180, "degrees"];
  const limit = (key: "min" | "max", sign: 1 | -1): number => {
    const at = v[key];
    if (at === undefined && ball) return 0;
    if (typeof at !== "number" || !(at * sign >= 0 && at * sign <= most)) {
      throw fail(
        `${what} ${key} must be ${unitName} from ${sign < 0 ? `-${most} to 0` : `0 to ${most}`}, got ${JSON.stringify(at)}; 0 is the pose the piece is placed in, so draw it at a pose it can reach`,
      );
    }
    return at;
  };
  const min = limit("min", -1);
  const max = limit("max", 1);
  if (ball && !(typeof v.swing === "number" && v.swing >= 0 && v.swing <= 180)) {
    throw fail(`${what} is a ball and needs a swing of 0 to 180 degrees, got ${JSON.stringify(v.swing)}`);
  }
  return {
    type,
    axis: unit(checkVec(v.axis, `${what} axis`, fail), `${what} axis`, fail),
    min,
    max,
    ...(ball ? { swing: v.swing as number } : {}),
    ...(v.keepOut !== undefined ? { keepOut: checkNonNegative(v.keepOut, `${what} keepOut`, fail) } : {}),
  };
}

function checkSocket(v: unknown, piece: string, fail: (m: string) => Error): Socket {
  if (!isObject(v) || typeof v.id !== "string" || v.id === "") {
    throw fail(`piece "${piece}" has a socket with no id: ${JSON.stringify(v)}`);
  }
  const what = `piece "${piece}" socket "${v.id}"`;
  checkKeys(v, ["id", "kind", "tag", "frame", "length", "size", "spacing", "capacity", "contact", "joint"], fail, what);
  const kind = SOCKET_KINDS.find((k) => k === v.kind);
  if (kind === undefined) throw fail(`${what} kind must be one of: ${SOCKET_KINDS.join(", ")}; got ${JSON.stringify(v.kind)}`);
  if (typeof v.tag !== "string" || v.tag === "") throw fail(`${what} needs a tag: rules select sockets by it`);
  if (!isObject(v.frame)) throw fail(`${what} needs a frame { at, out, up }`);
  checkKeys(v.frame, ["at", "out", "up"], fail, `${what} frame`);
  const at = checkVec(v.frame.at, `${what} frame at`, fail);
  const frame = { at, ...checkSquare(v.frame.out, v.frame.up, `${what} frame`, fail) };
  const extent = (m: unknown): m is number => typeof m === "number" && m > 0 && m <= FARTHEST;
  if (kind === "rail" && !extent(v.length)) {
    throw fail(`${what} is a rail and needs a length above 0 and at most ${FARTHEST}, got ${JSON.stringify(v.length)}`);
  }
  if (kind === "face" && !(Array.isArray(v.size) && v.size.length === 2 && v.size.every(extent))) {
    throw fail(`${what} is a face and needs a size [along +X, along +Y], both above 0 and at most ${FARTHEST}, got ${JSON.stringify(v.size)}`);
  }
  if (kind !== "rail" && v.length !== undefined) throw fail(`${what} is a ${kind}, and "length" belongs to a rail${kind === "face" ? "; a face has a size" : ""}`);
  if (kind !== "face" && v.size !== undefined) throw fail(`${what} is a ${kind}, and "size" belongs to a face${kind === "rail" ? "; a rail has a length" : ""}`);
  if (kind === "point" && v.spacing !== undefined) throw fail(`${what} is a point, and "spacing" belongs to a rail or a face`);
  if (v.capacity !== undefined && !(Number.isInteger(v.capacity) && (v.capacity as number) >= 1 && (v.capacity as number) <= 1024)) {
    throw fail(`${what} capacity must be a whole number from 1 to 1024, got ${JSON.stringify(v.capacity)}`);
  }
  return {
    id: v.id,
    kind,
    tag: v.tag,
    frame,
    ...(kind === "rail" ? { length: v.length as number } : {}),
    ...(kind === "face" ? { size: [...(v.size as [number, number])] as const } : {}),
    ...(v.spacing !== undefined ? { spacing: checkNonNegative(v.spacing, `${what} spacing`, fail) } : {}),
    ...(v.capacity !== undefined ? { capacity: v.capacity as number } : {}),
    ...(v.contact !== undefined ? { contact: checkNonNegative(v.contact, `${what} contact`, fail) } : {}),
    ...(v.joint !== undefined ? { joint: checkJoint(v.joint, `${what} joint`, fail) } : {}),
  };
}

function checkPiece(v: unknown, index: number, fail: (m: string) => Error): PieceType {
  if (!isObject(v) || typeof v.id !== "string" || v.id === "") throw fail(`piece ${index} has no id`);
  const what = `piece "${v.id}"`;
  for (const [key, why] of Object.entries(UNSUPPORTED_PIECE)) if (v[key] !== undefined) throw fail(`${what}: ${why}`);
  checkKeys(v, ["id", "tags", "solid", "clearance", "sockets", "cost"], fail, what);
  const { tags, solid, clearance = [], sockets } = v;
  if (!Array.isArray(tags) || !tags.every((t) => typeof t === "string" && t !== "")) throw fail(`${what} tags must be a list of names`);
  if (!Array.isArray(solid)) throw fail(`${what} solid must be a list of boxes ([] for a piece that fills nothing)`);
  if (!Array.isArray(clearance)) throw fail(`${what} clearance must be a list of boxes`);
  if (!Array.isArray(sockets)) throw fail(`${what} sockets must be a list`);
  const list = sockets.map((s) => checkSocket(s, v.id as string, fail));
  const seen = new Set<string>();
  for (const s of list) {
    if (seen.has(s.id)) throw fail(`${what} has two sockets named "${s.id}"`);
    seen.add(s.id);
  }
  return {
    id: v.id,
    tags: [...(tags as string[])],
    solid: solid.map((b, i) => checkBox(b, `${what} solid ${i}`, fail)),
    ...(clearance.length > 0 ? { clearance: clearance.map((b, i) => checkBox(b, `${what} clearance ${i}`, fail)) } : {}),
    sockets: list,
    ...(v.cost !== undefined ? { cost: checkNonNegative(v.cost, `${what} cost`, fail) } : {}),
  };
}

function deepFreeze<T>(v: T): T {
  if (typeof v === "object" && v !== null) {
    for (const child of Object.values(v)) deepFreeze(child);
    Object.freeze(v);
  }
  return v;
}

/** JSON with object keys sorted, so a kit's hash does not depend on how it was typed. */
function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (!isObject(v)) return JSON.stringify(v);
  const keys = Object.keys(v).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(",")}}`;
}

function hash32(s: string, salt: string): string {
  let h = hashCombine(hashString(salt), s.length);
  for (let i = 0; i < s.length; i++) h = hashCombine(h, s.charCodeAt(i));
  return h.toString(16).padStart(8, "0");
}

/** Check a kit and freeze a clean copy of it, with its hash. Registers nothing. */
export function prepareKit(given: unknown): RegisteredKit {
  const kit = withoutNegativeZero(given);
  const name = isObject(kit) && typeof kit.name === "string" ? kit.name : "";
  if (!isObject(kit) || name === "") throw new Error("rig kit: a kit is { name, pieces } and needs a name");
  const fail = (m: string): Error => kitError(name, m);
  if (name.includes("@")) throw fail('a name may not contain "@", which separates a name from its hash');
  checkKeys(kit, ["name", "pieces"], fail, "the kit");
  if (!Array.isArray(kit.pieces) || kit.pieces.length === 0) throw fail("pieces must be a list of at least one piece type");
  const pieces = kit.pieces.map((p, i) => checkPiece(p, i, fail));
  const seen = new Set<string>();
  for (const p of pieces) {
    if (seen.has(p.id)) throw fail(`two pieces are named "${p.id}"`);
    seen.add(p.id);
  }
  const canonical = canonicalJson(pieces);
  return deepFreeze({ kit: { name, pieces }, hash: hash32(canonical, "pcg-ts/kit/lo") + hash32(canonical, "pcg-ts/kit/hi") });
}

/**
 * Register a kit under its name, checked and frozen. Registering the same
 * content again returns the first record; other content under a taken name
 * is refused, so a name never changes meaning while graphs hold cooked
 * results that cite it. Call it in every worker that cooks a rig, too.
 */
export function registerKit(kit: Kit): RegisteredKit {
  const entry = prepareKit(kit);
  const existing = registry.get(entry.kit.name);
  if (existing !== undefined) {
    if (existing.hash === entry.hash) return existing;
    throw kitError(entry.kit.name, `already registered with other content (hash ${existing.hash}, this one is ${entry.hash}); give the changed kit a new name`);
  }
  registry.set(entry.kit.name, entry);
  return entry;
}

/** Names of every registered kit, sorted. */
export function listKits(): string[] {
  return [...registry.keys()].sort();
}

/** The registered kit of that name; throws naming the registered ones when there is none. */
export function getKit(ref: string | KitRef): RegisteredKit {
  const { name, hash } = typeof ref === "string" ? parseKitKey(ref) : ref;
  const entry = registry.get(name);
  if (entry === undefined) {
    const names = listKits();
    throw new Error(
      `rig kit "${name}" is not registered; ${suggestNames(name, names).clause}registered kits: ${names.join(", ") || "none"}. ` +
        "Call registerKit from pcg-ts/rig before the cook, in every worker too, or write the whole kit in the node's `kit` param",
    );
  }
  if (hash !== undefined && hash !== entry.hash) {
    throw kitError(name, `cited with hash ${hash}, but the kit registered here has ${entry.hash}: it was changed since, or a worker registered another version`);
  }
  return entry;
}

/** How a rig's `kit` column names a kit: `name@hash`. */
export function kitKey(entry: RegisteredKit): string {
  return `${entry.kit.name}@${entry.hash}`;
}

function parseKitKey(key: string): KitRef {
  const at = key.indexOf("@");
  return at < 0 ? { name: key } : { name: key.slice(0, at), hash: key.slice(at + 1) };
}

const inline = new WeakMap<object, RegisteredKit>();

/** Whether nothing in a value can ever change. */
const isDeepFrozen = (v: unknown): boolean => typeof v !== "object" || v === null || (Object.isFrozen(v) && !ArrayBuffer.isView(v) && Object.values(v).every(isDeepFrozen));

/** The kit a node's `kit` param means: a name, `{ name, hash? }`, or a whole kit. */
export function resolveKitParam(value: unknown, node: string): RegisteredKit {
  if (typeof value === "string" && value !== "") return getKit(value);
  if (isObject(value)) {
    if (value.pieces !== undefined) {
      // Frozen all through, as a graph's own params are, one object is one kit however many blocks it cooks.
      const known = inline.get(value);
      if (known !== undefined) return known;
      const entry = prepareKit(value);
      if (isDeepFrozen(value)) inline.set(value, entry);
      return entry;
    }
    if (typeof value.name === "string" && value.name !== "" && (value.hash === undefined || typeof value.hash === "string")) {
      return getKit(value as unknown as KitRef);
    }
  }
  throw new Error(
    `${node}: param "kit" must be the name of a registered kit, { name, hash } or a whole kit { name, pieces }, got ${JSON.stringify(value)}` +
      `; registered kits: ${listKits().join(", ") || "none"}`,
  );
}
