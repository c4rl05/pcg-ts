var e=`{
  "formatVersion": 1,
  "seed": 5,
  "meta": {
    "title": "Cut a hole in a rig, and what still holds stays",
    "description": "ONE CUT, TWICE. A lattice of knots and bars grows from the corner nearest the hole, \`cut\` writes a number on each piece, above 0 within 1.7 m of a point, and \`rigPrune\` takes those out. On the left it was given the rig as it grew, on the right the same rig after \`loops\`. GROWTH IS A TREE: each piece hangs from the one it was placed on, and nothing else is recorded, even where two arms met end to end. So on the left everything that grew through the hole goes with it, \`rigPrune\` having no way to know the far side was also joined the other way round. \`loops\` IS THE DIFFERENCE. It is a rigLink with one rule of kind \`closure\`, which draws nothing and only records which open sockets already meet. On the right each part that the cut set loose is found closed onto something that stays, and hangs from there. COLOUR IS \`depth\`, joins from the root, orange to blue: past the hole on the right the count runs a longer way round, because \`rigPrune\` wrote \`depth\`, \`along\` and the parent columns again for what it rehung. The solids here end 2 mm short of their sockets, so that f32 rounding never makes a meeting an overlap. TRY: move the centre in \`cut\`; let \`where\` read \`depth\` to trim the tips; or wire a second rigGrow after \`kept\`, as the sockets round the hole are open again.",
    "tags": ["basics", "rig", "prune", "links", "json", "instancing"]
  },
  "params": [
    {
      "name": "kit",
      "value": {
        "name": "lattice",
        "pieces": [
          {
            "id": "knot",
            "tags": [],
            "solid": [{ "center": [0, 0, 0], "size": [0.396, 0.4, 0.396] }],
            "sockets": [
              {
                "id": "e",
                "kind": "point",
                "tag": "end",
                "frame": { "at": [0.2, 0, 0], "out": [1, 0, 0], "up": [0, 1, 0] }
              },
              {
                "id": "w",
                "kind": "point",
                "tag": "end",
                "frame": { "at": [-0.2, 0, 0], "out": [-1, 0, 0], "up": [0, 1, 0] }
              },
              {
                "id": "n",
                "kind": "point",
                "tag": "end",
                "frame": { "at": [0, 0, 0.2], "out": [0, 0, 1], "up": [0, 1, 0] }
              },
              {
                "id": "s",
                "kind": "point",
                "tag": "end",
                "frame": { "at": [0, 0, -0.2], "out": [0, 0, -1], "up": [0, 1, 0] }
              }
            ]
          },
          {
            "id": "bar",
            "tags": [],
            "solid": [{ "center": [0.8, 0, 0], "size": [1.596, 0.2, 0.2] }],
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
                "frame": { "at": [1.6, 0, 0], "out": [1, 0, 0], "up": [0, 1, 0] }
              }
            ]
          }
        ]
      },
      "targets": [
        { "node": "grow", "param": "kit" },
        { "node": "loops", "param": "kit" },
        { "node": "bare", "param": "kit" },
        { "node": "kept", "param": "kit" }
      ],
      "description": "A knot with a socket on each of four sides, and a bar that joins two of them. Knots stand 2 m apart."
    }
  ],
  "nodes": [
    { "id": "corner", "type": "pointList", "params": { "positions": [-6, 0, -6] } },
    {
      "id": "first",
      "type": "setAttribute",
      "params": { "name": "pieceType", "type": "string", "stringValue": "knot" }
    },
    {
      "id": "grow",
      "type": "rigGrow",
      "params": {
        "rules": [
          {
            "name": "bars",
            "from": { "piece": "knot" },
            "place": [{ "piece": "bar", "socket": "a" }],
            "chance": 0.85
          },
          { "name": "knots", "from": { "piece": "bar" }, "place": [{ "piece": "knot", "socket": "w" }] }
        ],
        "must": [
          {
            "rule": "inside",
            "region": {
              "fn": "sub",
              "args": [
                6.3,
                { "fn": "abs", "args": [{ "fn": "component", "index": 0, "args": [{ "fn": "position" }] }] }
              ]
            }
          },
          {
            "rule": "inside",
            "region": {
              "fn": "sub",
              "args": [
                6.3,
                { "fn": "abs", "args": [{ "fn": "component", "index": 2, "args": [{ "fn": "position" }] }] }
              ]
            }
          }
        ]
      }
    },
    {
      "id": "cut",
      "type": "setAttribute",
      "params": {
        "name": "cut",
        "value": {
          "fn": "sub",
          "args": [
            1.7,
            {
              "fn": "length",
              "args": [{ "fn": "sub", "args": [{ "fn": "position" }, { "fn": "vec", "args": [-3, 0, -3] }] }]
            }
          ]
        }
      }
    },
    {
      "id": "loops",
      "type": "rigLink",
      "params": { "rules": [{ "name": "meet", "kind": "closure", "from": { "tag": "end" } }] }
    },
    { "id": "bare", "type": "rigPrune", "params": { "where": { "fn": "attribute", "name": "cut" } } },
    { "id": "kept", "type": "rigPrune", "params": { "where": { "fn": "attribute", "name": "cut" } } },
    {
      "id": "tintBare",
      "type": "setAttribute",
      "params": {
        "name": "tint",
        "type": "f32",
        "tupleSize": 3,
        "value": {
          "fn": "lerp",
          "args": [
            { "fn": "vec", "args": [0.95, 0.45, 0.08] },
            { "fn": "vec", "args": [0.08, 0.3, 0.9] },
            {
              "fn": "clamp",
              "args": [{ "fn": "div", "args": [{ "fn": "attribute", "name": "depth" }, 26] }, 0, 1]
            }
          ]
        }
      }
    },
    {
      "id": "tintKept",
      "type": "setAttribute",
      "params": {
        "name": "tint",
        "type": "f32",
        "tupleSize": 3,
        "value": {
          "fn": "lerp",
          "args": [
            { "fn": "vec", "args": [0.95, 0.45, 0.08] },
            { "fn": "vec", "args": [0.08, 0.3, 0.9] },
            {
              "fn": "clamp",
              "args": [{ "fn": "div", "args": [{ "fn": "attribute", "name": "depth" }, 26] }, 0, 1]
            }
          ]
        }
      }
    },
    { "id": "left", "type": "transformPoints", "params": { "translate": [-7.5, 0, 0] } },
    { "id": "right", "type": "transformPoints", "params": { "translate": [7.5, 0, 0] } },
    { "id": "both", "type": "mergePoints" },
    { "id": "draw", "type": "spawnInstances", "params": { "assetAttr": "pieceType", "colorAttr": "tint" } },
    {
      "id": "knotBox",
      "type": "pointList",
      "params": {
        "positions": [0, 0, 0],
        "columnNames": ["boundsMin", "boundsMax"],
        "columnTypes": ["vec3", "vec3"],
        "columnValues": [-0.2, -0.2, -0.2, 0.2, 0.2, 0.2]
      }
    },
    { "id": "knotMesh", "type": "boxesToMesh" },
    {
      "id": "barBox",
      "type": "pointList",
      "params": {
        "positions": [0, 0, 0],
        "columnNames": ["boundsMin", "boundsMax"],
        "columnTypes": ["vec3", "vec3"],
        "columnValues": [0, -0.1, -0.1, 1.6, 0.1, 0.1]
      }
    },
    { "id": "barMesh", "type": "boxesToMesh" }
  ],
  "connections": [
    { "from": ["corner", "out"], "to": ["first", "in"] },
    { "from": ["first", "out"], "to": ["grow", "rig"] },
    { "from": ["grow", "rig"], "to": ["cut", "in"] },
    { "from": ["cut", "out"], "to": ["bare", "rig"] },
    { "from": ["cut", "out"], "to": ["loops", "rig"] },
    { "from": ["grow", "bodies"], "to": ["bare", "bodies"] },
    { "from": ["grow", "volumes"], "to": ["bare", "volumes"] },
    { "from": ["grow", "bodies"], "to": ["loops", "bodies"] },
    { "from": ["grow", "volumes"], "to": ["loops", "volumes"] },
    { "from": ["loops", "rig"], "to": ["kept", "rig"] },
    { "from": ["loops", "bodies"], "to": ["kept", "bodies"] },
    { "from": ["loops", "volumes"], "to": ["kept", "volumes"] },
    { "from": ["bare", "rig"], "to": ["tintBare", "in"] },
    { "from": ["kept", "rig"], "to": ["tintKept", "in"] },
    { "from": ["tintBare", "out"], "to": ["left", "in"] },
    { "from": ["tintKept", "out"], "to": ["right", "in"] },
    { "from": ["left", "out"], "to": ["both", "in"] },
    { "from": ["right", "out"], "to": ["both", "in"] },
    { "from": ["both", "out"], "to": ["draw", "in"] },
    { "from": ["knotBox", "out"], "to": ["knotMesh", "in"] },
    { "from": ["barBox", "out"], "to": ["barMesh", "in"] }
  ],
  "outputs": [
    { "id": "draw", "pin": "instances", "name": "rig" },
    { "id": "knotMesh", "pin": "out", "name": "knot", "role": "asset" },
    { "id": "barMesh", "pin": "out", "name": "bar", "role": "asset" }
  ]
}
`;export{e as default};