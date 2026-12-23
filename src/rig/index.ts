/**
 * `pcg-ts/rig`: structures that grow and know what is around them.
 *
 * Importing it registers the rig nodes (`rigGrow`, `rigAttach`, `rigLink`,
 * `rigReserve`, `rigPorts`, `rigSockets`, `rigPrune`), which is why it is not in
 * the root import: a graph that uses them loads only where this has been imported, a worker included. Kits are registered beside them, by
 * the application.
 */
import { ensureStandardNodesRegistered } from "../nodes/registerAll.js";

// A graph with a rig in it has ordinary nodes round it.
ensureStandardNodesRegistered();

export {
  type Joint,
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
export type { PerWay, RigLimit, RigMust, RigOption, RigPlaces, RigRule, RigSelector, RuleNumber } from "./rules.js";
export type { RigLinkMust, RigLinkRule } from "./linkRules.js";
export type { RigReserveRule } from "./reserve.js";
export type { RigPortMust, RigPortRule } from "./ports.js";
export { linkCurve } from "./catenary.js";
export { type RigJointType, RigMotion, type RigMotionLinks } from "./motion.js";
export {
  type RigAttachParams,
  type RigGrowParams,
  type RigLinkParams,
  type RigPortsParams,
  type RigPruneParams,
  type RigReserveParams,
  type RigSocketsParams,
  rigAttach,
  rigGrow,
  rigLink,
  rigPorts,
  rigPrune,
  rigReserve,
  rigSockets,
} from "./nodes.js";
