/**
 * How a node material reads the records of `PooledInstances`, for
 * WebGPURenderer. The same reading as `pooledShaders.ts`, in the other
 * language; `tests/pooledInstancesRender.test.ts` holds the two together.
 */
import type { Node } from "three/webgpu";
import { POOL_ATTRIBUTES, type PooledInstances } from "./pooledInstances.js";

/** What the shaders of one `PooledInstances` can read. Every node is for the vertex stage; three carries one to the fragments when a colour uses it. */
export interface PooledNodes {
  /** The `positionNode` of a material that draws instances. It turns the normal and the tangent too. */
  readonly position: Node;
  /** The `positionNode` of a material that draws links; see `PooledInstances.links` for the geometry. */
  readonly linkPosition: Node;
  /** Whatever the host gave `add`, in instances and links alike. */
  readonly birth: Node;
  /** 0 to 1, the same for a piece in every cook. */
  readonly random: Node;
  readonly linkRandom: Node;
  /** Metres from the root. */
  readonly along: Node;
  /** int, -1 for none. */
  readonly group: Node;
  /** int, -1 for none. */
  readonly groupIndex: Node;
  /** int: -1, 0 or 1. */
  readonly side: Node;
}

/** Nodes over the records of `pools`. Loads `three/tsl`, so a WebGL app pays nothing for it. One set does for all its materials. */
export async function pooledNodes(pools: PooledInstances): Promise<PooledNodes> {
  // TSL's types do not follow a value through its own operators, so the chains below are untyped and the results are not.
  const T = (await import("three/tsl")) as unknown as Record<string, any>;
  const { Fn, If, attribute, cosh, cross, dot, float, int, ivec2, mat3, mat4, mix, normalLocal, normalize, positionGeometry, positionLocal, select, sign, sinh, tangentLocal, texture, uintBitsToFloat, uvec2, vec2, vec3, vec4 } = T;
  const [A, B, C, D] = POOL_ATTRIBUTES.map((name) => attribute(name, "uvec4"));
  // Word by word: on WebGPURenderer's WebGL side, three has the function for one and not for a vector.
  const floats = (v: any, words: string) => {
    const each = [...words].map((w) => uintBitsToFloat(v[w]));
    return each.length === 1 ? each[0] : each.length === 2 ? vec2(...each) : each.length === 3 ? vec3(...each) : vec4(...each);
  };

  const table = texture(pools.bodies.value);
  // The texture is replaced when bodies outgrow it: the node asks, so that it never holds one that was disposed.
  Object.defineProperty(table, "value", { get: () => pools.bodies.value, set: () => undefined });
  const body = () => {
    const x = int(A.w.bitAnd(255)).mul(4);
    const y = int(A.w.shiftRight(8));
    const row = (k: number) => table.load(ivec2(x.add(k), y));
    return mat4(row(0), row(1), row(2), row(3)).toVar();
  };
  const linear = (m: any) => mat3(m[0].xyz, m[1].xyz, m[2].xyz);
  const turned = (q: any, v: any) => v.add(cross(q.xyz, cross(q.xyz, v).add(q.w.mul(v))).mul(2));

  const position = Fn((builder: any) => {
    const m = body();
    const q = floats(B, "xyzw").toVar();
    const size = floats(C, "xyz").toVar();
    const flip = sign(size.x.mul(size.y).mul(size.z));
    normalLocal.assign(linear(m).mul(turned(q, normalLocal.mul(flip).mul(size.yzx).mul(size.zxy).toVar())));
    if (builder.geometry.hasAttribute("tangent")) tangentLocal.assign(linear(m).mul(turned(q, tangentLocal.mul(size).toVar())));
    // Not the geometry's position but what morphs and displacement have made of it, as three's own instancing has it.
    const onBody = floats(A, "xyz").add(turned(q, positionLocal.mul(size).toVar()));
    return m.mul(vec4(onBody, 1)).xyz;
  })();

  const sh = (x: any) => select(x.abs().lessThan(0.25), x.mul(float(1).add(x.mul(x).div(6).mul(float(1).add(x.mul(x).div(20))))), sinh(x));
  const alongLink = (f: any) => {
    const a = floats(A, "xyz").toVar();
    const s = floats(C, "xyzw").toVar();
    const p = mix(a, floats(B, "xyz"), f).toVar();
    If(s.y.notEqual(0), () => {
      const g = s.y.mul(f.sub(1)).toVar();
      p.y.assign(a.y.add(s.x.mul(sh(s.y.mul(f).toVar())).mul(s.z.mul(sh(g)).add(s.w.mul(cosh(g))))));
    });
    return p;
  };
  const linkPosition = Fn(() => {
    const m = body();
    const at = positionGeometry;
    const ahead = alongLink(at.x.add(0.004)).sub(alongLink(at.x.sub(0.004))).toVar();
    const t = select(dot(ahead, ahead).greaterThan(0), normalize(ahead), vec3(0, 1, 0)).toVar();
    const over = floats(B, "xz").sub(floats(A, "xz")).toVar();
    const side = select(dot(over, over).lessThan(1e-8), vec3(1, 0, 0), normalize(vec3(over.y.negate(), 0, over.x))).toVar();
    const round = side.mul(at.y).add(cross(t, side).mul(at.z)).toVar();
    normalLocal.assign(linear(m).mul(round));
    return m.mul(vec4(alongLink(at.x).add(round.mul(floats(B, "w"))), 1)).xyz;
  })();

  const halves = uvec2(D.z.bitAnd(65535), D.z.shiftRight(16));
  const orNone = (g: any) => select(g.equal(65535), int(-1), int(g));
  return {
    position,
    linkPosition,
    birth: floats(D, "y"),
    random: floats(C, "w"),
    linkRandom: floats(D, "x"),
    along: floats(D, "x"),
    group: orNone(halves.x),
    groupIndex: orNone(halves.y),
    side: int(D.w.shiftRight(1).bitAnd(3)).sub(1),
  } as PooledNodes;
}
