var e=`{
  "formatVersion": 1,
  "seed": 1208,
  "meta": {
    "title": "Let cabinets, their pipes and signs compete for a wall",
    "description": "\`pruneBoxes\` keeps the higher-priority piece when two pieces' boxes overlap. Two layers land anywhere on one wall: 30 cabinets, each of them two boxes (\`parts\`: the cabinet, and a pipe rising out of its top), and 160 signs. \`claim\` settles who stays: cabinets beat pipes and pipes beat signs, because \`priority\` reads \`part\` (0 and 1 on a cabinet, and -1 on a sign, which has none of its own). \`margin\` asks for 0.1 of clearance between neighbours.\\n\\nA cabinet and its own pipe do overlap, and must not compete. \`excludeAttr\` says so: boxes with the same \`unit\` ignore each other. Each is still judged on its own, so a few pipes outlive their cabinet. EVERY layer gets its \`unit\` before the merge, counted up from 0 for the cabinets and down from -1 for the signs. Leave the signs without one and \`mergePoints\` gives them all the default, 0: one huge assembly whose signs pile up on each other.",
    "tags": ["basics", "filter", "bounds", "priority"]
  },
  "nodes": [
    {
      "id": "cabinets",
      "type": "pointScatterInBounds",
      "params": { "count": 30, "boundsMin": [-10, 1, 0], "boundsMax": [10, 5, 0] }
    },
    { "id": "cabinetUnit", "type": "setAttribute", "params": { "name": "unit", "value": { "fn": "index" } } },
    { "id": "parts", "type": "repeatPoints", "params": { "count": 2, "indexAttr": "part" } },
    {
      "id": "cabinetBoxes",
      "type": "setBounds",
      "params": {
        "boundsMin": {
          "fn": "vec",
          "args": [
            { "fn": "ramp", "args": [{ "fn": "attribute", "name": "part" }], "stops": [[0, -0.55], [1, -0.12]] },
            { "fn": "ramp", "args": [{ "fn": "attribute", "name": "part" }], "stops": [[0, -0.75], [1, 0.5]] },
            0
          ]
        },
        "boundsMax": {
          "fn": "vec",
          "args": [
            { "fn": "ramp", "args": [{ "fn": "attribute", "name": "part" }], "stops": [[0, 0.55], [1, 0.12]] },
            { "fn": "ramp", "args": [{ "fn": "attribute", "name": "part" }], "stops": [[0, 0.75], [1, 2.5]] },
            { "fn": "ramp", "args": [{ "fn": "attribute", "name": "part" }], "stops": [[0, 0.5], [1, 0.25]] }
          ]
        }
      }
    },
    {
      "id": "signs",
      "type": "pointScatterInBounds",
      "params": { "count": 160, "boundsMin": [-10, 1, 0], "boundsMax": [10, 7, 0] }
    },
    {
      "id": "signUnit",
      "type": "setAttribute",
      "params": { "name": "unit", "value": { "fn": "sub", "args": [-1, { "fn": "index" }] } }
    },
    {
      "id": "signBoxes",
      "type": "setBounds",
      "params": { "boundsMin": [-0.8, -0.3, 0], "boundsMax": [0.8, 0.3, 0.1] }
    },
    { "id": "wall", "type": "mergePoints", "params": {} },
    {
      "id": "claim",
      "type": "pruneBoxes",
      "params": {
        "priority": { "fn": "ramp", "args": [{ "fn": "attribute", "name": "part" }], "stops": [[-1, 0], [0, 2], [1, 1]] },
        "margin": [0.1, 0.1, 0],
        "excludeAttr": "unit"
      }
    },
    {
      "id": "tint",
      "type": "setAttribute",
      "params": {
        "name": "color",
        "tupleSize": 4,
        "value": {
          "fn": "vec",
          "args": [
            { "fn": "ramp", "args": [{ "fn": "attribute", "name": "part" }], "stops": [[-1, 0.95], [0, 0.3], [1, 0.8]] },
            { "fn": "ramp", "args": [{ "fn": "attribute", "name": "part" }], "stops": [[-1, 0.75], [0, 0.5], [1, 0.35]] },
            { "fn": "ramp", "args": [{ "fn": "attribute", "name": "part" }], "stops": [[-1, 0.25], [0, 0.6], [1, 0.25]] },
            1
          ]
        }
      }
    },
    { "id": "mesh", "type": "boxesToMesh", "params": {} }
  ],
  "connections": [
    { "from": ["cabinets", "out"], "to": ["cabinetUnit", "in"] },
    { "from": ["cabinetUnit", "out"], "to": ["parts", "in"] },
    { "from": ["parts", "out"], "to": ["cabinetBoxes", "in"] },
    { "from": ["signs", "out"], "to": ["signUnit", "in"] },
    { "from": ["signUnit", "out"], "to": ["signBoxes", "in"] },
    { "from": ["cabinetBoxes", "out"], "to": ["wall", "in"] },
    { "from": ["signBoxes", "out"], "to": ["wall", "in"] },
    { "from": ["wall", "out"], "to": ["claim", "in"] },
    { "from": ["claim", "out"], "to": ["tint", "in"] },
    { "from": ["tint", "out"], "to": ["mesh", "in"] }
  ],
  "outputs": [{ "id": "mesh", "pin": "out", "name": "wall" }]
}
`;export{e as default};