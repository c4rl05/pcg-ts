/**
 * Node types the library ships behind a subpath of its own, which registers
 * them when it is imported. The core cannot import those modules without
 * registering what they hold, so the names are copied here, for the one
 * purpose of telling a loader that misses one which import is missing.
 * `src/rig/publicSurface.test.ts` holds the list to what the subpath
 * registers.
 */
const SUBPATH_NODE_TYPES: ReadonlyMap<string, string> = new Map([
  ["rigAttach", "pcg-ts/rig"],
  ["rigGrow", "pcg-ts/rig"],
  ["rigLink", "pcg-ts/rig"],
  ["rigPorts", "pcg-ts/rig"],
  ["rigPrune", "pcg-ts/rig"],
  ["rigReserve", "pcg-ts/rig"],
  ["rigSockets", "pcg-ts/rig"],
]);

/** The types {@link unknownNodeTypeImportFix} knows, sorted, for the test that checks them. */
export function subpathNodeTypes(subpath: string): string[] {
  return [...SUBPATH_NODE_TYPES].filter(([, s]) => s === subpath).map(([type]) => type);
}

/**
 * The `fix` for an unknown node type when it ships with the library and its
 * subpath was never imported; `undefined` for every other name, where the
 * ordinary did-you-mean is the better fix.
 */
export function unknownNodeTypeImportFix(type: string): string | undefined {
  const subpath = SUBPATH_NODE_TYPES.get(type);
  return subpath === undefined
    ? undefined
    : `add import "${subpath}" before loading the graph, which registers it (the pcg CLI and the library's cook workers import it automatically)`;
}
