/**
 * The atlas bake, off the main thread. The page sends the world seed and
 * the planet level's town list once, then strips to bake; the fields are
 * rebuilt here from the seed (`makeFields` is a pure function of it), so
 * what a worker evaluates is the same expression the graphs do.
 */
import { makeFields } from "./fields.js";
import { makeBaker, type Grid, type Strip, type TownColumns } from "./atlasBake.js";

export type AtlasRequest =
  | { readonly kind: "world"; readonly seed: number; readonly towns: TownColumns }
  | { readonly kind: "strip"; readonly id: number; readonly grid: Grid; readonly j0: number; readonly j1: number };

export type AtlasReply =
  | { readonly kind: "strip"; readonly id: number; readonly strip: Strip; readonly ms: number }
  | { readonly kind: "failed"; readonly id: number; readonly message: string };

interface Scope {
  onmessage: ((ev: MessageEvent<AtlasRequest>) => void) | null;
  postMessage(message: AtlasReply, transfer: Transferable[]): void;
}
const scope = self as unknown as Scope;

let bake: ReturnType<typeof makeBaker> | undefined;

scope.onmessage = (ev) => {
  const msg = ev.data;
  if (msg.kind === "world") {
    bake = makeBaker(makeFields(msg.seed), msg.towns);
    return;
  }
  try {
    if (bake === undefined) throw new Error("planet atlas worker: a strip was asked for before the world was sent");
    const t0 = performance.now();
    const strip = bake(msg.grid, msg.j0, msg.j1);
    scope.postMessage({ kind: "strip", id: msg.id, strip, ms: performance.now() - t0 }, [
      strip.field.buffer,
      strip.ground.buffer,
    ]);
  } catch (err) {
    scope.postMessage({ kind: "failed", id: msg.id, message: err instanceof Error ? err.message : String(err) }, []);
  }
};
