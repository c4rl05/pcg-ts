var e=`{
  "formatVersion": 1,
  "seed": 11,
  "meta": {
    "title": "Two blocks of an endless rig that fit",
    "description": "TWO BLOCKS OF AN ENDLESS RIG, SOLVED WITHOUT EACH OTHER, THAT FIT. Everything orange comes from \`portsLeft\` and \`growLeft\`, everything blue from \`portsRight\` and \`growRight\`, and no wire runs between the two chains. Yet wherever an orange pipe reaches the border between them, the plane x = 0, a blue one goes on from it, and nowhere does orange enter blue. rigPorts DOES BOTH. It is given its own block (\`boundsMin\`, \`boundsMax\`) and decides where pipes cross each of the six faces from what the blocks on both sides can read: where the face is, and \`seed\`, which is 4 in both. So the two work out the same crossings, and each stands a straight there on its own side, back to back with the other's. Then it sends the block itself on, on \`volumes\`, and every rig node that reads it keeps all it places inside. THAT WIRE IS THE ONE THAT MATTERS: cut \`volumes\` between \`portsLeft\` and \`growLeft\` and the cook is refused, because orange would grow into blue. THE GRID: \`at: { cells: 2 }\` lays one grid over every face, the block is 12 m, six whole cells, and a straight is 2 m, so pipes from any two ports are on one lattice. \`max: [2, 3]\` draws how many cross each face. rigGrow then runs from every open end, straight 3 to 2 against a bend in one of four turns, and an end with nowhere left to go gets a cap. A run stops inside its block, or against another; only what stands at a port crosses. IN A WORLD this is one graph and one chain, not two: a level of cells 12 m wide binds each cell's \`min\` and \`max\` to the block, \`levelSeed\` to \`seed\`, and cooks them in any order, on any worker. The pipes over the other ten faces here stop dead at the border because the blocks they lead into are not drawn. TRY: another \`seed\` in ONE of the two, and the crossings no longer match; the same in both, and they do again.",
    "tags": ["basics", "rig", "growth", "streaming", "json", "instancing"]
  },
  "params": [
    {
      "name": "kit",
      "value": {
        "name": "pipes",
        "pieces": [
          {
            "id": "straight",
            "tags": ["pipe"],
            "solid": [{ "center": [1, 0, 0], "size": [2, 0.4, 0.4] }],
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
              }
            ]
          },
          {
            "id": "bend",
            "tags": ["pipe"],
            "solid": [
              { "center": [0.6, 0, 0], "size": [1.2, 0.4, 0.4] },
              { "center": [1, 0, 0.6], "size": [0.4, 0.4, 0.8] }
            ],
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
                "frame": { "at": [1, 0, 1], "out": [0, 0, 1], "up": [0, 1, 0] }
              }
            ]
          },
          {
            "id": "cap",
            "tags": [],
            "solid": [{ "center": [0.05, 0, 0], "size": [0.1, 0.4, 0.4] }],
            "sockets": [
              {
                "id": "a",
                "kind": "point",
                "tag": "cap",
                "frame": { "at": [0, 0, 0], "out": [-1, 0, 0], "up": [0, 1, 0] }
              }
            ]
          }
        ]
      },
      "targets": [
        { "node": "portsLeft", "param": "kit" },
        { "node": "growLeft", "param": "kit" },
        { "node": "portsRight", "param": "kit" },
        { "node": "growRight", "param": "kit" }
      ],
      "description": "The pieces, in metres: what each fills (\`solid\`) and where others join (\`sockets\`). A straight is 2 m, one cell of the grid the ports stand on."
    }
  ],
  "nodes": [
    {
      "id": "portsLeft",
      "type": "rigPorts",
      "params": {
        "boundsMin": [-12, -6, -6],
        "boundsMax": [0, 6, 6],
        "seed": 4,
        "rules": [
          {
            "name": "pipe",
            "at": { "cells": 2 },
            "max": [2, 3],
            "place": [{ "piece": "straight", "socket": "a" }]
          }
        ]
      }
    },
    {
      "id": "growLeft",
      "type": "rigGrow",
      "params": {
        "rules": [
          {
            "name": "run",
            "from": { "tag": "end" },
            "place": [
              { "piece": "straight", "socket": "a", "weight": 3 },
              { "piece": "bend", "socket": "a", "turns": [0, 90, 180, 270], "weight": 2 }
            ],
            "else": { "piece": "cap", "socket": "a" },
            "maxDepth": 12,
            "retreat": 2
          }
        ]
      }
    },
    {
      "id": "tintLeft",
      "type": "setAttribute",
      "params": {
        "name": "tint",
        "domain": "point",
        "type": "f32",
        "tupleSize": 3,
        "value": { "fn": "vec", "args": [0.9, 0.3, 0.08] }
      }
    },
    {
      "id": "portsRight",
      "type": "rigPorts",
      "params": {
        "boundsMin": [0, -6, -6],
        "boundsMax": [12, 6, 6],
        "seed": 4,
        "rules": [
          {
            "name": "pipe",
            "at": { "cells": 2 },
            "max": [2, 3],
            "place": [{ "piece": "straight", "socket": "a" }]
          }
        ]
      }
    },
    {
      "id": "growRight",
      "type": "rigGrow",
      "params": {
        "rules": [
          {
            "name": "run",
            "from": { "tag": "end" },
            "place": [
              { "piece": "straight", "socket": "a", "weight": 3 },
              { "piece": "bend", "socket": "a", "turns": [0, 90, 180, 270], "weight": 2 }
            ],
            "else": { "piece": "cap", "socket": "a" },
            "maxDepth": 12,
            "retreat": 2
          }
        ]
      }
    },
    {
      "id": "tintRight",
      "type": "setAttribute",
      "params": {
        "name": "tint",
        "domain": "point",
        "type": "f32",
        "tupleSize": 3,
        "value": { "fn": "vec", "args": [0.1, 0.4, 0.85] }
      }
    },
    { "id": "both", "type": "mergePoints" },
    { "id": "draw", "type": "spawnInstances", "params": { "assetAttr": "pieceType", "colorAttr": "tint" } },
    {
      "id": "straightBox",
      "type": "pointList",
      "params": {
        "positions": [0, 0, 0],
        "columnNames": ["boundsMin", "boundsMax"],
        "columnTypes": ["vec3", "vec3"],
        "columnValues": [0.0, -0.2, -0.2, 2.0, 0.2, 0.2]
      }
    },
    { "id": "straightMesh", "type": "boxesToMesh" },
    {
      "id": "bendBox",
      "type": "pointList",
      "params": {
        "positions": [0, 0, 0, 0, 0, 0],
        "columnNames": ["boundsMin", "boundsMax"],
        "columnTypes": ["vec3", "vec3"],
        "columnValues": [0, -0.2, -0.2, 0.8, -0.2, 0.2, 1.2, 0.2, 0.2, 1.2, 0.2, 1]
      }
    },
    { "id": "bendMesh", "type": "boxesToMesh" },
    {
      "id": "capBox",
      "type": "pointList",
      "params": {
        "positions": [0, 0, 0],
        "columnNames": ["boundsMin", "boundsMax"],
        "columnTypes": ["vec3", "vec3"],
        "columnValues": [0.0, -0.2, -0.2, 0.1, 0.2, 0.2]
      }
    },
    { "id": "capMesh", "type": "boxesToMesh" }
  ],
  "connections": [
    { "from": ["portsLeft", "rig"], "to": ["growLeft", "rig"] },
    { "from": ["portsLeft", "bodies"], "to": ["growLeft", "bodies"] },
    { "from": ["portsLeft", "volumes"], "to": ["growLeft", "volumes"] },
    { "from": ["growLeft", "rig"], "to": ["tintLeft", "in"] },
    { "from": ["portsRight", "rig"], "to": ["growRight", "rig"] },
    { "from": ["portsRight", "bodies"], "to": ["growRight", "bodies"] },
    { "from": ["portsRight", "volumes"], "to": ["growRight", "volumes"] },
    { "from": ["growRight", "rig"], "to": ["tintRight", "in"] },
    { "from": ["tintLeft", "out"], "to": ["both", "in"] },
    { "from": ["tintRight", "out"], "to": ["both", "in"] },
    { "from": ["both", "out"], "to": ["draw", "in"] },
    { "from": ["straightBox", "out"], "to": ["straightMesh", "in"] },
    { "from": ["bendBox", "out"], "to": ["bendMesh", "in"] },
    { "from": ["capBox", "out"], "to": ["capMesh", "in"] }
  ],
  "outputs": [
    { "id": "draw", "pin": "instances", "name": "rig" },
    { "id": "straightMesh", "pin": "out", "name": "straight", "role": "asset" },
    { "id": "bendMesh", "pin": "out", "name": "bend", "role": "asset" },
    { "id": "capMesh", "pin": "out", "name": "cap", "role": "asset" }
  ]
}
`;export{e as default};