/**
 * `pcg-ts/rig`: structures that grow and know what is around them.
 *
 * Importing it registers the rig nodes (`rigGrow`, `rigAttach`), which is why
 * it is not in the root import: a graph that uses them loads only where this
 * has been imported, a worker included. Kits are registered beside them, by
 * the application.
 */
import { ensureStandardNodesRegistered } from "../nodes/registerAll.js";

// A graph with a rig in it has ordinary nodes round it.
ensureStandardNodesRegistered();

export {
  type Kit,
  type KitBox,
  type KitRef,
  type PieceType,
  type RegisteredKit,
  type Socket,
  type SocketFrame,
  type Vec3,
  getKit,
  listKits,
  registerKit,
} from "./kit.js";
export type { RailPlaces, RigLimit, RigMust, RigOption, RigRule, RuleNumber } from "./rules.js";
export { type RigAttachParams, type RigGrowParams, rigAttach, rigGrow } from "./nodes.js";
