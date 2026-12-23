/** Where to look from, then at what. */
export type CameraPose = readonly [x: number, y: number, z: number, tx: number, ty: number, tz: number];

/** The pose in `?cam=x,y,z,tx,ty,tz`, or undefined where there is none or it is not six numbers. */
export function cameraPose(query: URLSearchParams): CameraPose | undefined {
  const pose = query.get("cam")?.split(",").map(Number);
  return pose?.length === 6 && pose.every(Number.isFinite) ? (pose as unknown as CameraPose) : undefined;
}
