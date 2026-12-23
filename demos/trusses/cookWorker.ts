/**
 * The cook worker: the library's own browser worker entry, and the rig nodes,
 * which are not in the root import and so have to be registered here too. So
 * has the kit, which the graph names and does not carry.
 */
import "pcg-ts/rig";
import "pcg-ts/worker/browser";
import "./kit.js";
