/**
 * Pins what `pcg-ts/rig` publishes, values and types both, and what importing
 * it registers. See ../publicSurface.testsupport.ts for the rationale and
 * for what to do when it fails.
 *
 * The last block is about the case where it was NOT imported: the core names
 * the missing import from a copied list, and a node added here without
 * joining that list would be refused with a plain "unknown node type".
 */
import path from "node:path";
import { describe, expect, it } from "vitest";
import { getNodeType, listNodeTypes } from "../index.js";
import { subpathNodeTypes } from "../nodes/subpathTypes.js";
import { surfaceDiff, surfaceOf } from "../publicSurface.testsupport.js";
import { entryPointSurface } from "../publicTypeSurface.testsupport.js";
import * as rig from "./index.js";

const RIG_SURFACE = [
  // Kits, registered by name by the application.
  "getKit", "listKits", "registerKit",
  // The nodes, for a graph written in TypeScript.
  "rigAttach", "rigGrow", "rigLink", "rigPorts", "rigPrune", "rigReserve", "rigSockets",
  // The curve of a link, for a host whose ends move.
  "linkCurve",
  // A finished rig moving, for the same host.
  "RigMotion",
] as const;

const RIG_TYPE_SURFACE = [
  // What a kit is made of.
  "Joint", "Kit", "KitBox", "KitRef", "PieceType", "RegisteredKit", "Socket", "SocketFrame", "Vec3",
  // What the nodes' json params hold: `rules`, `must` and `limits`.
  "PerWay", "RigLimit", "RigMust", "RigOption", "RigPlaces", "RigRule", "RigSelector", "RuleNumber",
  "RigLinkMust", "RigLinkRule", "RigPortMust", "RigPortRule", "RigReserveRule",
  // The nodes' params, with those types in place.
  "RigAttachParams", "RigGrowParams", "RigLinkParams", "RigPortsParams", "RigPruneParams", "RigReserveParams",
  "RigSocketsParams",
  "RigJointType", "RigMotion", "RigMotionLinks",
] as const;

describe("public surface: pcg-ts/rig", () => {
  it("exports exactly the reviewed values", () => {
    const drift = surfaceDiff(surfaceOf(rig), RIG_SURFACE);
    expect(drift, drift).toBe("");
  });

  // Reading types builds a TypeScript program, which takes seconds.
  it("exports exactly the reviewed types", { timeout: 120_000 }, () => {
    const root = process.cwd();
    const { types, values } = entryPointSurface(path.join(root, "src/rig/index.ts"), path.join(root, "tsconfig.json"));
    const drift = surfaceDiff([...types], RIG_TYPE_SURFACE);
    expect(drift, drift).toBe("");
    // The checker and the module agree on the values, so it read this entry.
    expect([...values].sort()).toEqual(surfaceOf(rig));
  });
});

describe("importing pcg-ts/rig", () => {
  const registered = listNodeTypes()
    .filter((t) => t.category === "rig")
    .map((t) => t.type)
    .sort();

  it("registers the nodes it exports, beside the standard ones", () => {
    expect(registered).toEqual(["rigAttach", "rigGrow", "rigLink", "rigPorts", "rigPrune", "rigReserve", "rigSockets"]);
    expect(getNodeType("rigGrow").def).toBe(rig.rigGrow);
    expect(getNodeType("rigAttach").def).toBe(rig.rigAttach);
    expect(getNodeType("rigLink").def).toBe(rig.rigLink);
    expect(getNodeType("rigPorts").def).toBe(rig.rigPorts);
    expect(getNodeType("rigReserve").def).toBe(rig.rigReserve);
    expect(getNodeType("rigSockets").def).toBe(rig.rigSockets);
    expect(getNodeType("rigPrune").def).toBe(rig.rigPrune);
    expect(getNodeType("setAttribute")).toBeDefined();
  });

  it("registers only types the missing-import hint knows by name", () => {
    expect(subpathNodeTypes("pcg-ts/rig").sort()).toEqual(registered);
  });
});
