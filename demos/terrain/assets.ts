/**
 * The nine things the dress level places, built from three's own
 * primitives — no model files.
 *
 * EACH ASSET'S FRAME IS THE CONTRACT WITH ITS RULE in `levels.ts`:
 *
 *   pine, broadleaf, bush, grass, boulder, crystal, reed
 *       base at the origin, growing along +Y; the rule either leaves +Y
 *       upright (trees, reeds) or stands it along the surface normal. A
 *       trunk runs 0.8 below the origin, so a tree on a slope has no gap
 *       under its downhill side.
 *   vine    hangs from the origin along -Y, one unit long, and the rule
 *           scales Y by the clearance the field measured under the ceiling.
 *   fern    leaves the wall along +Y with its fronds lifting toward +Z;
 *           the rule points +Y along a cliff face's normal and +Z at the sky.
 *
 * Colour is per vertex (trunk against foliage, base against tip) and the
 * graph multiplies a per-instance tint over it, so one asset id covers a
 * whole population.
 */
import {
  BufferAttribute,
  BufferGeometry,
  Color,
  ConeGeometry,
  CylinderGeometry,
  DoubleSide,
  IcosahedronGeometry,
  MeshLambertMaterial,
  MeshStandardMaterial,
  type Material,
} from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { Pcg32 } from "pcg-ts";
import type { AssetMap } from "pcg-ts/three";

/** Paint every vertex of `geo`, blending `lo` to `hi` over its own Y extent. */
function tintY(geo: BufferGeometry, lo: number, hi: number): BufferGeometry {
  const g = geo.index ? geo.toNonIndexed() : geo;
  const pos = g.getAttribute("position");
  let y0 = Infinity;
  let y1 = -Infinity;
  for (let i = 0; i < pos.count; i++) {
    y0 = Math.min(y0, pos.getY(i));
    y1 = Math.max(y1, pos.getY(i));
  }
  const a = new Color(lo);
  const b = new Color(hi);
  const c = new Color();
  const col = new Float32Array(pos.count * 3);
  for (let i = 0; i < pos.count; i++) {
    const t = y1 > y0 ? (pos.getY(i) - y0) / (y1 - y0) : 0;
    c.copy(a).lerp(b, t);
    col[i * 3] = c.r;
    col[i * 3 + 1] = c.g;
    col[i * 3 + 2] = c.b;
  }
  g.setAttribute("color", new BufferAttribute(col, 3));
  g.deleteAttribute("uv");
  return g;
}

function merge(parts: BufferGeometry[]): BufferGeometry {
  const out = mergeGeometries(parts, false);
  if (out === null) throw new Error("terrain assets: geometries did not merge");
  out.computeVertexNormals();
  return out;
}

/** Push every vertex along its own direction by a seeded amount: a lump, not a ball. */
function lumpy(geo: BufferGeometry, rng: Pcg32, amount: number): BufferGeometry {
  const g = geo.index ? geo.toNonIndexed() : geo;
  const pos = g.getAttribute("position");
  // Coincident corners must move together or the surface tears, so the
  // offset is keyed by the rounded position rather than drawn per vertex.
  const seen = new Map<string, number>();
  for (let i = 0; i < pos.count; i++) {
    const key = `${pos.getX(i).toFixed(3)},${pos.getY(i).toFixed(3)},${pos.getZ(i).toFixed(3)}`;
    let k = seen.get(key);
    if (k === undefined) {
      k = 1 + (rng.nextF32() * 2 - 1) * amount;
      seen.set(key, k);
    }
    pos.setXYZ(i, pos.getX(i) * k, pos.getY(i) * k, pos.getZ(i) * k);
  }
  return g;
}

/** A flat blade: a tall triangle from two base points to a tip. */
function blade(
  base: readonly [number, number, number],
  half: readonly [number, number, number],
  tip: readonly [number, number, number],
): number[] {
  return [
    base[0] - half[0], base[1] - half[1], base[2] - half[2],
    base[0] + half[0], base[1] + half[1], base[2] + half[2],
    tip[0], tip[1], tip[2],
  ];
}

function bladesGeometry(tris: number[], lo: number, hi: number, normal: readonly [number, number, number]): BufferGeometry {
  const g = new BufferGeometry();
  g.setAttribute("position", new BufferAttribute(new Float32Array(tris), 3));
  const count = tris.length / 3;
  const col = new Float32Array(count * 3);
  const nrm = new Float32Array(count * 3);
  const a = new Color(lo);
  const b = new Color(hi);
  for (let i = 0; i < count; i++) {
    // Every third vertex is a tip.
    const c = i % 3 === 2 ? b : a;
    col[i * 3] = c.r;
    col[i * 3 + 1] = c.g;
    col[i * 3 + 2] = c.b;
    // One shared normal: a tuft is lit like the ground it stands on, not
    // like a fan of mirrors each catching the sun at its own angle.
    nrm[i * 3] = normal[0];
    nrm[i * 3 + 1] = normal[1];
    nrm[i * 3 + 2] = normal[2];
  }
  g.setAttribute("color", new BufferAttribute(col, 3));
  g.setAttribute("normal", new BufferAttribute(nrm, 3));
  return g;
}

export interface TerrainAssets {
  readonly map: AssetMap;
  /** Asset ids whose instances throw shadows; the small ones would only cost. */
  readonly castsShadow: ReadonlySet<string>;
  dispose(): void;
}

export function createTerrainAssets(): TerrainAssets {
  const rng = new Pcg32(0x7e22a1);
  const flat = (): MeshLambertMaterial => new MeshLambertMaterial({ vertexColors: true, flatShading: true });
  const leaf = (): MeshLambertMaterial => new MeshLambertMaterial({ vertexColors: true, side: DoubleSide });

  // -- pine: a trunk and five skirts --------------------------------------
  const pineParts: BufferGeometry[] = [
    tintY(new CylinderGeometry(0.11, 0.22, 3.8, 6, 1, true).translate(0, 1.1, 0), 0x2b1d12, 0x3a281a),
  ];
  for (let i = 0; i < 5; i++) {
    const t = i / 4;
    const r = 1.75 - 1.15 * t;
    const h = 2.3 - 0.5 * t;
    const y = 1.5 + i * 1.45;
    pineParts.push(tintY(new ConeGeometry(r, h, 7, 1, false).translate(0, y + h / 2, 0), 0x1a4420, 0x4d8a3a));
  }
  const pine = merge(pineParts);

  // -- broadleaf: a trunk and three lumps of crown -------------------------
  const crown = (r: number, x: number, y: number, z: number): BufferGeometry =>
    tintY(lumpy(new IcosahedronGeometry(r, 1), rng, 0.16).translate(x, y, z), 0x1d3d12, 0x4d7a22);
  const broadleaf = merge([
    tintY(new CylinderGeometry(0.16, 0.3, 4.2, 6, 1, true).translate(0, 1.3, 0), 0x33241a, 0x40301f),
    crown(1.9, 0, 4.6, 0),
    crown(1.35, 1.2, 3.7, 0.5),
    crown(1.25, -0.9, 3.9, -0.9),
  ]);

  // -- bush: two lumps sitting in the ground -------------------------------
  const bush = merge([
    tintY(lumpy(new IcosahedronGeometry(0.75, 1), rng, 0.2).scale(1, 0.8, 1).translate(0, 0.38, 0), 0x16300f, 0x47702a),
    tintY(lumpy(new IcosahedronGeometry(0.5, 1), rng, 0.2).translate(0.55, 0.25, 0.2), 0x16300f, 0x3f6626),
  ]);

  // -- boulder: one lump, a third of it below the surface -------------------
  const boulder = merge([
    tintY(lumpy(new IcosahedronGeometry(1, 1), rng, 0.22).scale(1, 0.8, 1).translate(0, 0.3, 0), 0x9a9a9a, 0xffffff),
  ]);

  // -- grass: nine blades leaning out of one root ---------------------------
  const grassTris: number[] = [];
  for (let i = 0; i < 9; i++) {
    const a = (i / 9) * Math.PI * 2 + rng.nextF32() * 0.5;
    const lean = 0.18 + rng.nextF32() * 0.3;
    const h = 0.5 + rng.nextF32() * 0.45;
    const r = 0.06 + rng.nextF32() * 0.16;
    const cx = Math.cos(a);
    const cz = Math.sin(a);
    grassTris.push(
      ...blade([cx * r, -0.05, cz * r], [-cz * 0.07, 0, cx * 0.07], [cx * (r + lean), h, cz * (r + lean)]),
    );
  }
  const grass = bladesGeometry(grassTris, 0x4c5c22, 0xb8c460, [0, 1, 0]);

  // -- reed: seven thin stems, nearly vertical ------------------------------
  const reedTris: number[] = [];
  for (let i = 0; i < 7; i++) {
    const a = rng.nextF32() * Math.PI * 2;
    const r = rng.nextF32() * 0.3;
    const h = 1.1 + rng.nextF32() * 0.9;
    const cx = Math.cos(a) * r;
    const cz = Math.sin(a) * r;
    const b = rng.nextF32() * Math.PI;
    reedTris.push(
      ...blade([cx, -0.1, cz], [Math.cos(b) * 0.035, 0, Math.sin(b) * 0.035], [cx * 1.5, h, cz * 1.5]),
    );
  }
  const reed = bladesGeometry(reedTris, 0x55602a, 0xc2b070, [0, 1, 0]);

  // -- vine: three strands and their leaves, one unit long, hanging ---------
  const vineTris: number[] = [];
  for (let s = 0; s < 3; s++) {
    const a = rng.nextF32() * Math.PI * 2;
    const ox = Math.cos(a) * 0.22 * s * 0.6;
    const oz = Math.sin(a) * 0.22 * s * 0.6;
    const len = 1 - 0.28 * s;
    const b = rng.nextF32() * Math.PI;
    const hx = Math.cos(b) * 0.035;
    const hz = Math.sin(b) * 0.035;
    // The strand, as a long thin triangle pointing down.
    vineTris.push(...blade([ox, 0.05, oz], [hx, 0, hz], [ox, -len, oz]));
    for (let k = 1; k <= 4; k++) {
      const y = -(k / 5) * len;
      const c = rng.nextF32() * Math.PI * 2;
      const lx = Math.cos(c);
      const lz = Math.sin(c);
      vineTris.push(...blade([ox, y, oz], [-lz * 0.05, 0, lx * 0.05], [ox + lx * 0.15, y - 0.05, oz + lz * 0.15]));
    }
  }
  const vine = bladesGeometry(vineTris, 0x3f6a26, 0x9cc04a, [0, 1, 0]);

  // -- fern: seven fronds arching out along +Z ------------------------------
  const fernTris: number[] = [];
  for (let i = 0; i < 7; i++) {
    const spread = ((i - 3) / 3) * 1.15;
    const lift = 0.25 + rng.nextF32() * 0.35;
    const len = 0.9 + rng.nextF32() * 0.5;
    const dx = Math.sin(spread);
    const dz = Math.cos(spread);
    // Written as (x, out, up): +Y leaves the wall, +Z is the side the fronds lift toward.
    fernTris.push(
      ...blade([0, -0.05, 0], [dz * 0.16, -dx * 0.16, 0], [dx * len * 0.6, dz * len * 0.6, lift]),
      ...blade([dx * len * 0.5, dz * len * 0.5, lift * 0.85], [dz * 0.13, -dx * 0.13, 0], [dx * len, dz * len, lift - 0.45]),
    );
  }
  const fern = bladesGeometry(fernTris, 0x2a4a1a, 0x8ab040, [0, 0.8, 0.6]);

  // -- crystal: five leaning hexagonal spikes --------------------------------
  const spikes: BufferGeometry[] = [];
  for (let i = 0; i < 5; i++) {
    const h = i === 0 ? 1.5 : 0.6 + rng.nextF32() * 0.6;
    const r = i === 0 ? 0.26 : 0.12 + rng.nextF32() * 0.1;
    const spike = new ConeGeometry(r, h, 6, 1, false).translate(0, h / 2 - 0.1, 0);
    if (i > 0) {
      const a = (i / 4) * Math.PI * 2 + rng.nextF32();
      spike.rotateZ(0.35 + rng.nextF32() * 0.45).rotateY(a).translate(Math.cos(a) * 0.12, 0, -Math.sin(a) * 0.12);
    }
    spikes.push(tintY(spike, 0x2f8f9a, 0xc8fff4));
  }
  const crystal = merge(spikes);
  const glow = new MeshStandardMaterial({
    vertexColors: true,
    flatShading: true,
    roughness: 0.25,
    emissive: 0x39d6c8,
    emissiveIntensity: 0.5,
  });

  // -- the forest beyond the near ring: one cone per tree -------------------
  const treeFar = merge([tintY(new ConeGeometry(2.0, 9.5, 6, 1, false).translate(0, 4.2, 0), 0x1a4420, 0x4d8a3a)]);
  /** Leaves that hang in the dark keep a little of their own green. */
  const hanging = (): MeshLambertMaterial =>
    new MeshLambertMaterial({ vertexColors: true, side: DoubleSide, emissive: 0x16260c });

  const map: AssetMap = {
    pine: { geometry: pine, material: flat() },
    broadleaf: { geometry: broadleaf, material: flat() },
    bush: { geometry: bush, material: flat() },
    boulder: { geometry: boulder, material: flat() },
    grass: { geometry: grass, material: leaf() },
    reed: { geometry: reed, material: leaf() },
    vine: { geometry: vine, material: hanging() },
    fern: { geometry: fern, material: hanging() },
    treeFar: { geometry: treeFar, material: flat() },
    crystal: { geometry: crystal, material: glow },
  };
  return {
    map,
    castsShadow: new Set(["pine", "broadleaf", "bush", "boulder"]),
    dispose() {
      for (const asset of Object.values(map)) {
        asset.geometry.dispose();
        for (const m of ([] as Material[]).concat(asset.material)) m.dispose();
      }
    },
  };
}
