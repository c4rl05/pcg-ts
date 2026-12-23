var e=`{
  "formatVersion": 1,
  "seed": 3,
  "meta": {
    "title": "Choose which sockets a rig builds on",
    "description": "LAMPS WHERE A FIELD SAYS, NOT WHERE A NAME DOES. A rule in rigAttach picks sockets by tag, which cannot say \\"near the singer\\". So \`places\` (rigSockets) lists every open place on the rails under the beams as a point, one each half metre, and from there it is ordinary point work. \`heat\` writes a number on each, 1 at the target and falling to 0 at 5 m. \`near\` keeps those above 0. What is left goes into the \`sockets\` pin of \`lamps\`, which then builds THERE AND NOWHERE ELSE. The numbers go along too: the rule's two options weigh themselves by \`heat\`, so spots crowd round the target and bulbs take over at the rim, a mix no rule could draw from the sockets' names. THE RIG IS WIRED TWICE, to \`places\` and to \`lamps\`, because the points only name places on it (\`pieceId\`, \`socket\`, \`socketAt\`); moving one moves no lamp. The rule still has to match, and still decides what is hung and how it is turned. TRY: another target in \`heat\`; \`chance\` in the rule set to the same attribute, for a rim that thins out; or a selfPrune between \`near\` and \`lamps\`, for lamps that keep their distance across beams.",
    "tags": ["basics", "rig", "sockets", "filter", "weights", "json", "instancing"]
  },
  "params": [
    {
      "name": "kit",
      "value": {
        "name": "beams",
        "pieces": [
          {
            "id": "beam",
            "tags": ["beam"],
            "solid": [{ "center": [1, 0, 0], "size": [1.996, 0.16, 0.16] }],
            "sockets": [
              {
                "id": "a",
                "kind": "point",
                "tag": "end",
                "frame": { "at": [0, 0, 0], "out": [-1, 0, 0], "up": [0, 1, 0] }
              },
              {
                "id": "b",
                "kind": "point",
                "tag": "end",
                "frame": { "at": [2, 0, 0], "out": [1, 0, 0], "up": [0, 1, 0] }
              },
              {
                "id": "under",
                "kind": "rail",
                "tag": "under",
                "frame": { "at": [0, -0.08, 0], "out": [0, -1, 0], "up": [0, 0, -1] },
                "length": 2,
                "spacing": 0.3
              }
            ]
          },
          {
            "id": "spot",
            "tags": ["lamp"],
            "solid": [{ "center": [0, -0.35, 0], "size": [0.3, 0.7, 0.3] }],
            "sockets": [
              {
                "id": "mount",
                "kind": "point",
                "tag": "mount",
                "frame": { "at": [0, 0, 0], "out": [0, 1, 0], "up": [0, 0, 1] }
              }
            ]
          },
          {
            "id": "bulb",
            "tags": ["lamp"],
            "solid": [{ "center": [0, -0.09, 0], "size": [0.14, 0.18, 0.14] }],
            "sockets": [
              {
                "id": "mount",
                "kind": "point",
                "tag": "mount",
                "frame": { "at": [0, 0, 0], "out": [0, 1, 0], "up": [0, 0, 1] }
              }
            ]
          }
        ]
      },
      "targets": [
        { "node": "beams", "param": "kit" },
        { "node": "places", "param": "kit" },
        { "node": "lamps", "param": "kit" }
      ],
      "description": "A 2 m beam with a rail to hang things from along its underside, and two lamps that hang."
    }
  ],
  "nodes": [
    {
      "id": "starts",
      "type": "pointList",
      "params": { "positions": [-7, 0, -4.4, -7, 0, -2.2, -7, 0, 0.0, -7, 0, 2.2, -7, 0, 4.4] }
    },
    {
      "id": "first",
      "type": "setAttribute",
      "params": { "name": "pieceType", "type": "string", "stringValue": "beam" }
    },
    {
      "id": "beams",
      "type": "rigGrow",
      "params": {
        "rules": [
          {
            "name": "on",
            "from": { "socket": "b" },
            "place": [{ "piece": "beam", "socket": "a" }],
            "maxDepth": 6
          }
        ]
      }
    },
    { "id": "places", "type": "rigSockets", "params": { "from": { "tag": "under" }, "at": { "every": 0.5 } } },
    {
      "id": "heat",
      "type": "setAttribute",
      "params": {
        "name": "heat",
        "value": {
          "fn": "sub",
          "args": [
            1,
            {
              "fn": "div",
              "args": [
                {
                  "fn": "length",
                  "args": [{ "fn": "sub", "args": [{ "fn": "position" }, { "fn": "vec", "args": [1.5, 0, -0.6] }] }]
                },
                5
              ]
            }
          ]
        }
      }
    },
    {
      "id": "near",
      "type": "filterByExpression",
      "params": { "predicate": { "fn": "gt", "args": [{ "fn": "attribute", "name": "heat" }, 0] } }
    },
    {
      "id": "lamps",
      "type": "rigAttach",
      "params": {
        "rules": [
          {
            "name": "lamp",
            "from": { "tag": "under" },
            "place": [
              {
                "piece": "spot",
                "socket": "mount",
                "weight": {
                  "fn": "mul",
                  "args": [{ "fn": "attribute", "name": "heat" }, { "fn": "attribute", "name": "heat" }]
                }
              },
              {
                "piece": "bulb",
                "socket": "mount",
                "weight": {
                  "fn": "mul",
                  "args": [{ "fn": "sub", "args": [1, { "fn": "attribute", "name": "heat" }] }, 0.6]
                }
              }
            ]
          }
        ]
      }
    },
    { "id": "draw", "type": "spawnInstances", "params": { "assetAttr": "pieceType" } },
    {
      "id": "beamBox",
      "type": "pointList",
      "params": {
        "positions": [0, 0, 0],
        "columnNames": ["boundsMin", "boundsMax"],
        "columnTypes": ["vec3", "vec3"],
        "columnValues": [0, -0.08, -0.08, 1.98, 0.08, 0.08]
      }
    },
    { "id": "beamMesh", "type": "boxesToMesh" },
    {
      "id": "spotBox",
      "type": "pointList",
      "params": {
        "positions": [0, 0, 0, 0, 0, 0],
        "columnNames": ["boundsMin", "boundsMax"],
        "columnTypes": ["vec3", "vec3"],
        "columnValues": [-0.03, -0.2, -0.03, -0.15, -0.7, -0.15, 0.03, 0, 0.03, 0.15, -0.2, 0.15]
      }
    },
    { "id": "spotMesh", "type": "boxesToMesh" },
    {
      "id": "bulbBox",
      "type": "pointList",
      "params": {
        "positions": [0, 0, 0],
        "columnNames": ["boundsMin", "boundsMax"],
        "columnTypes": ["vec3", "vec3"],
        "columnValues": [-0.07, -0.18, -0.07, 0.07, 0, 0.07]
      }
    },
    { "id": "bulbMesh", "type": "boxesToMesh" }
  ],
  "connections": [
    { "from": ["starts", "out"], "to": ["first", "in"] },
    { "from": ["first", "out"], "to": ["beams", "rig"] },
    { "from": ["beams", "rig"], "to": ["places", "rig"] },
    { "from": ["places", "sockets"], "to": ["heat", "in"] },
    { "from": ["heat", "out"], "to": ["near", "in"] },
    { "from": ["near", "out"], "to": ["lamps", "sockets"] },
    { "from": ["beams", "rig"], "to": ["lamps", "rig"] },
    { "from": ["beams", "bodies"], "to": ["lamps", "bodies"] },
    { "from": ["beams", "volumes"], "to": ["lamps", "volumes"] },
    { "from": ["lamps", "rig"], "to": ["draw", "in"] },
    { "from": ["beamBox", "out"], "to": ["beamMesh", "in"] },
    { "from": ["spotBox", "out"], "to": ["spotMesh", "in"] },
    { "from": ["bulbBox", "out"], "to": ["bulbMesh", "in"] }
  ],
  "outputs": [
    { "id": "draw", "pin": "instances", "name": "rig" },
    { "id": "beamMesh", "pin": "out", "name": "beam", "role": "asset" },
    { "id": "spotMesh", "pin": "out", "name": "spot", "role": "asset" },
    { "id": "bulbMesh", "pin": "out", "name": "bulb", "role": "asset" }
  ]
}
`;export{e as default};