var e=`{
  "formatVersion": 1,
  "seed": 7,
  "meta": {
    "title": "Grow a truss rig, hang the lamps and sling the cables",
    "description": "FOUR PIECES ARE PLACED BY HAND AND THE REST GROW FROM THEM, in passes that each take the rig the last one made. A RIG IS ORDINARY GEOMETRY, one point per piece with its type in \`pieceType\`, so the hand-placed start is four points standing on end (\`stand\`) and labelled \`section\` (\`start\`). THE KIT, the graph param \`kit\`, says what the pieces are in metres: \`solid\` boxes nothing else may enter, \`clearance\` boxes that must stay empty, and SOCKETS where others join, a point at each end of a truss and a rail along each side. One declaration drives every pass. A PASS IS A LIST OF RULES, and the first rule whose \`from\` matches an open socket has it. \`mains\` (rigGrow) sends each start up as a mast: \`maxDepth\` ends the \`mast\` rule after three joins, so the next socket falls to \`shoulder\`, which turns the corner, and everything after that to \`span\`, which weighs running straight 6 to 1 against a corner and is held level by a \`must\` that keeps it inside a slab 0.6 m deep around 7.79 m. The foot plate under a mast is that same \`mast\` rule's \`else\`: a joiner there would go through the floor, so the cap is placed instead. \`branches\` (rigGrow) starts on the side rails of the first pass only, which is what \`from.pass\` is for. A branch leaves sideways at deck height or drops by one section, and a drop's end is told from every other end by its HEIGHT: \`weight\` is a field read at the open socket, 1 for a corner there and 0 anywhere else. \`lights\` (rigAttach) places one generation, up to three lamps to a rail (a drop leaves room for two), and \`must\` upright with the lamp's own -x up refuses the top and both sides of a level truss and all four sides of a mast. \`beams\` (rigReserve) places nothing: it fixes a 2 m box to the front of every lamp and sends the boxes on, tagged \`beam\`, on the \`volumes\` pin. \`cables\` (rigLink) then ties up to 18 cables between the \`front\` and \`back\` rails of trusses that are not in one straight line, one to a piece at most, each longer than the gap it crosses by a \`slack\` drawn from 4 to 20 percent, so it sags. A cable is tested along the curve it hangs in, and one that would touch a truss, a lamp, a beam or another cable is not hung; \`must\` keeps them all above 4.5 m. The rig keeps a cable as a line between two pieces, and \`curves\` is the same cables as they hang, which \`cableTint\` colours and \`cableSkin\` sweeps at the \`radius\` each one carries. Nothing overlaps because every candidate is tested against all placed boxes; a truss with no room for its next piece ends in a dark cap, and so does a branch whose draw picks one. The colours are the types: grey sections, blue joiners, orange corners, green stubs, dark caps, yellow lamps, pink cables. The meshes come from the graph too, each named after the piece it draws and filling that piece's boxes: the trusses from \`tubeLines\`, a table of tube centre lines swept once and split by \`piece\`, the cap and the lamp from their boxes. TRY: another graph seed for another rig, \`chance\` in \`branches\` for more or fewer of them, \`slack\` in \`cables\` for tighter or looser ones, or the \`rejects\` output of a pass for the pieces that were refused and why. The rules are JSON, so a height is written in each rule that needs it: a graph param cannot reach a number inside them.",
    "tags": ["examples", "rig", "growth", "cables", "json", "instancing"]
  },
  "params": [
    {
      "name": "kit",
      "value": {
        "name": "truss",
        "pieces": [
          {
            "id": "section",
            "tags": ["truss"],
            "solid": [{ "center": [0, 0, 0], "size": [2, 0.3632, 0.3632] }],
            "sockets": [
              {
                "id": "a",
                "kind": "point",
                "tag": "end",
                "frame": { "at": [-1, 0, 0], "out": [-1, 0, 0], "up": [0, 1, 0] }
              },
              {
                "id": "b",
                "kind": "point",
                "tag": "end",
                "frame": { "at": [1, 0, 0], "out": [1, 0, 0], "up": [0, 1, 0] }
              },
              {
                "id": "under",
                "kind": "rail",
                "tag": "side",
                "frame": { "at": [-0.9, -0.1816, 0], "out": [0, -1, 0], "up": [0, 0, 1] },
                "length": 1.8,
                "spacing": 0.5
              },
              {
                "id": "front",
                "kind": "rail",
                "tag": "side",
                "frame": { "at": [-0.9, 0, 0.1816], "out": [0, 0, 1], "up": [0, 1, 0] },
                "length": 1.8,
                "spacing": 0.5
              },
              {
                "id": "back",
                "kind": "rail",
                "tag": "side",
                "frame": { "at": [-0.9, 0, -0.1816], "out": [0, 0, -1], "up": [0, -1, 0] },
                "length": 1.8,
                "spacing": 0.5
              },
              {
                "id": "over",
                "kind": "rail",
                "tag": "side",
                "frame": { "at": [-0.9, 0.1816, 0], "out": [0, 1, 0], "up": [0, 0, -1] },
                "length": 1.8,
                "spacing": 0.5
              }
            ]
          },
          {
            "id": "joiner",
            "tags": ["truss"],
            "solid": [{ "center": [0, 0, 0], "size": [0.7, 0.3632, 0.3632] }],
            "sockets": [
              {
                "id": "a",
                "kind": "point",
                "tag": "joint",
                "frame": { "at": [-0.35, 0, 0], "out": [-1, 0, 0], "up": [0, 1, 0] }
              },
              {
                "id": "b",
                "kind": "point",
                "tag": "joint",
                "frame": { "at": [0.35, 0, 0], "out": [1, 0, 0], "up": [0, 1, 0] }
              }
            ]
          },
          {
            "id": "corner",
            "tags": ["truss"],
            "solid": [
              { "center": [-0.0842, 0, 0], "size": [0.5316, 0.3632, 0.3632] },
              { "center": [0, 0, 0.2658], "size": [0.3632, 0.3632, 0.1684] }
            ],
            "sockets": [
              {
                "id": "a",
                "kind": "point",
                "tag": "joint",
                "frame": { "at": [-0.35, 0, 0], "out": [-1, 0, 0], "up": [0, 1, 0] }
              },
              {
                "id": "b",
                "kind": "point",
                "tag": "joint",
                "frame": { "at": [0, 0, 0.35], "out": [0, 0, 1], "up": [0, 1, 0] }
              }
            ]
          },
          {
            "id": "stub",
            "tags": ["truss"],
            "solid": [{ "center": [0.175, 0, 0], "size": [0.35, 0.3632, 0.3632] }],
            "sockets": [
              {
                "id": "base",
                "kind": "point",
                "tag": "base",
                "frame": { "at": [0, 0, 0], "out": [-1, 0, 0], "up": [0, 1, 0] }
              },
              {
                "id": "b",
                "kind": "point",
                "tag": "joint",
                "frame": { "at": [0.35, 0, 0], "out": [1, 0, 0], "up": [0, 1, 0] }
              }
            ]
          },
          {
            "id": "cap",
            "tags": [],
            "solid": [{ "center": [0.02, 0, 0], "size": [0.04, 0.3632, 0.3632] }],
            "sockets": [
              {
                "id": "a",
                "kind": "point",
                "tag": "cap",
                "frame": { "at": [0, 0, 0], "out": [-1, 0, 0], "up": [0, 1, 0] }
              }
            ]
          },
          {
            "id": "head",
            "tags": ["light"],
            "solid": [
              { "center": [0.0569, 0, 0], "size": [0.1137, 0.3016, 0.3286] },
              { "center": [0.3358, 0, 0], "size": [0.4442, 0.2296, 0.394] }
            ],
            "clearance": [{ "center": [0.375, 0, 0], "size": [0.5, 0.52, 0.52] }],
            "sockets": [
              {
                "id": "mount",
                "kind": "point",
                "tag": "mount",
                "frame": { "at": [0, 0, 0], "out": [-1, 0, 0], "up": [0, 1, 0] },
                "contact": 0.01
              }
            ]
          }
        ]
      },
      "targets": [
        { "node": "mains", "param": "kit" },
        { "node": "branches", "param": "kit" },
        { "node": "lights", "param": "kit" },
        { "node": "beams", "param": "kit" },
        { "node": "cables", "param": "kit" }
      ],
      "description": "The pieces, in metres: what each fills (\`solid\`), what must stay empty round it (\`clearance\`) and where others join (\`sockets\`). Every pass reads this one kit."
    }
  ],
  "nodes": [
    {
      "id": "feet",
      "type": "pointList",
      "params": { "positions": [-8.1, 1.04, -5.4, 8.1, 1.04, -5.4, 8.1, 1.04, 5.4, -8.1, 1.04, 5.4] }
    },
    {
      "id": "stand",
      "type": "orientAlongVector",
      "params": { "direction": [0, 1, 0], "axis": "+x", "up": [0, 0, 1] }
    },
    {
      "id": "start",
      "type": "setAttribute",
      "params": { "name": "pieceType", "domain": "point", "type": "string", "stringValue": "section" }
    },
    {
      "id": "mains",
      "type": "rigGrow",
      "params": {
        "rules": [
          {
            "name": "mast",
            "from": { "tag": "end" },
            "place": [{ "piece": "joiner", "socket": "a" }],
            "else": { "piece": "cap", "socket": "a" },
            "maxDepth": 3
          },
          {
            "name": "shoulder",
            "from": { "tag": "end" },
            "place": [{ "piece": "corner", "socket": "a", "turns": [0, 90, 180, 270] }],
            "maxDepth": 5
          },
          {
            "name": "span",
            "from": { "tag": "end" },
            "place": [
              { "piece": "joiner", "socket": "a", "weight": 6 },
              { "piece": "corner", "socket": "a", "turns": [0, 90, 180, 270], "weight": 1 }
            ],
            "else": { "piece": "cap", "socket": "a" },
            "retreat": 2,
            "must": [
              {
                "rule": "inside",
                "region": {
                  "fn": "sub",
                  "args": [
                    0.3,
                    {
                      "fn": "abs",
                      "args": [
                        {
                          "fn": "sub",
                          "args": [{ "fn": "component", "args": [{ "fn": "position" }], "index": 1 }, 7.79]
                        }
                      ]
                    }
                  ]
                }
              }
            ]
          },
          {
            "name": "run",
            "from": { "tag": "joint" },
            "place": [{ "piece": "section", "socket": "a" }],
            "retreat": 1
          }
        ],
        "must": [
          {
            "rule": "inside",
            "region": {
              "fn": "min",
              "args": [
                {
                  "fn": "min",
                  "args": [
                    {
                      "fn": "sub",
                      "args": [
                        8.5,
                        { "fn": "abs", "args": [{ "fn": "component", "args": [{ "fn": "position" }], "index": 0 }] }
                      ]
                    },
                    {
                      "fn": "sub",
                      "args": [
                        5.800000000000001,
                        { "fn": "abs", "args": [{ "fn": "component", "args": [{ "fn": "position" }], "index": 2 }] }
                      ]
                    }
                  ]
                },
                { "fn": "add", "args": [{ "fn": "component", "args": [{ "fn": "position" }], "index": 1 }, 0.01] }
              ]
            }
          }
        ],
        "limits": [{ "tag": "truss", "max": 64 }],
        "pass": "mains"
      }
    },
    {
      "id": "branches",
      "type": "rigGrow",
      "params": {
        "rules": [
          {
            "name": "branch",
            "from": { "tag": "side", "pass": "mains" },
            "chance": 0.3,
            "place": [{ "piece": "stub", "socket": "base" }],
            "must": [
              {
                "rule": "inside",
                "region": {
                  "fn": "sub",
                  "args": [
                    0.4,
                    {
                      "fn": "abs",
                      "args": [
                        {
                          "fn": "sub",
                          "args": [{ "fn": "component", "args": [{ "fn": "position" }], "index": 1 }, 7.6]
                        }
                      ]
                    }
                  ]
                }
              }
            ]
          },
          {
            "name": "turn or run on",
            "from": { "tag": "end", "pass": "branches" },
            "place": [
              {
                "piece": "corner",
                "socket": "a",
                "turns": [0, 90, 180, 270],
                "weight": {
                  "fn": "lt",
                  "args": [
                    {
                      "fn": "abs",
                      "args": [
                        {
                          "fn": "sub",
                          "args": [{ "fn": "component", "args": [{ "fn": "position" }], "index": 1 }, 5.26]
                        }
                      ]
                    },
                    0.1
                  ]
                }
              },
              {
                "piece": "joiner",
                "socket": "a",
                "weight": {
                  "fn": "sub",
                  "args": [
                    1,
                    {
                      "fn": "lt",
                      "args": [
                        {
                          "fn": "abs",
                          "args": [
                            {
                              "fn": "sub",
                              "args": [{ "fn": "component", "args": [{ "fn": "position" }], "index": 1 }, 5.26]
                            }
                          ]
                        },
                        0.1
                      ]
                    }
                  ]
                }
              },
              {
                "piece": "cap",
                "socket": "a",
                "weight": {
                  "fn": "mul",
                  "args": [
                    0.4,
                    {
                      "fn": "sub",
                      "args": [
                        1,
                        {
                          "fn": "lt",
                          "args": [
                            {
                              "fn": "abs",
                              "args": [
                                {
                                  "fn": "sub",
                                  "args": [{ "fn": "component", "args": [{ "fn": "position" }], "index": 1 }, 5.26]
                                }
                              ]
                            },
                            0.1
                          ]
                        }
                      ]
                    }
                  ]
                }
              }
            ],
            "else": { "piece": "cap", "socket": "a" },
            "retreat": 2
          },
          {
            "name": "run",
            "from": { "tag": "joint", "pass": "branches" },
            "place": [{ "piece": "section", "socket": "a" }],
            "retreat": 1
          }
        ],
        "must": [
          {
            "rule": "inside",
            "region": {
              "fn": "min",
              "args": [
                {
                  "fn": "min",
                  "args": [
                    {
                      "fn": "min",
                      "args": [
                        {
                          "fn": "sub",
                          "args": [
                            8.5,
                            {
                              "fn": "abs",
                              "args": [{ "fn": "component", "args": [{ "fn": "position" }], "index": 0 }]
                            }
                          ]
                        },
                        {
                          "fn": "sub",
                          "args": [
                            5.800000000000001,
                            {
                              "fn": "abs",
                              "args": [{ "fn": "component", "args": [{ "fn": "position" }], "index": 2 }]
                            }
                          ]
                        }
                      ]
                    },
                    { "fn": "add", "args": [{ "fn": "component", "args": [{ "fn": "position" }], "index": 1 }, 0.01] }
                  ]
                },
                {
                  "fn": "sub",
                  "args": [
                    1.76,
                    {
                      "fn": "abs",
                      "args": [
                        {
                          "fn": "sub",
                          "args": [{ "fn": "component", "args": [{ "fn": "position" }], "index": 1 }, 6.35]
                        }
                      ]
                    }
                  ]
                }
              ]
            }
          }
        ],
        "limits": [{ "tag": "truss", "max": 130 }],
        "pass": "branches"
      }
    },
    {
      "id": "lights",
      "type": "rigAttach",
      "params": {
        "rules": [
          {
            "name": "lamp",
            "from": { "tag": "side" },
            "at": { "count": 3 },
            "place": [{ "piece": "head", "socket": "mount" }],
            "must": [{ "rule": "upright", "axis": [-1, 0, 0] }]
          }
        ],
        "pass": "lights"
      }
    },
    {
      "id": "beams",
      "type": "rigReserve",
      "params": {
        "rules": [{ "from": { "piece": "head" }, "box": { "center": [1.6, 0, 0], "size": [2, 0.4, 0.4] } }],
        "tag": "beam"
      }
    },
    {
      "id": "cables",
      "type": "rigLink",
      "params": {
        "rules": [
          {
            "name": "slung",
            "from": { "socket": ["front", "back"], "pieceTag": "truss" },
            "at": { "every": 0.6 },
            "distance": [3, 8],
            "facing": 80,
            "slack": [0.04, 0.2],
            "radius": 0.04,
            "sameRun": false,
            "perPiece": 1,
            "pick": "random",
            "max": 18
          }
        ],
        "must": [
          {
            "rule": "inside",
            "region": {
              "fn": "sub",
              "args": [{ "fn": "component", "args": [{ "fn": "position" }], "index": 1 }, 4.5]
            }
          }
        ]
      }
    },
    {
      "id": "cableTint",
      "type": "setAttribute",
      "params": {
        "name": "color",
        "domain": "point",
        "type": "f32",
        "tupleSize": 3,
        "value": { "fn": "vec", "args": [1, 0.08, 0.4] }
      }
    },
    {
      "id": "cableSkin",
      "type": "sweepProfile",
      "params": { "profile": "circle", "sides": 8, "radius": { "fn": "attribute", "name": "radius" }, "caps": true }
    },
    {
      "id": "tint",
      "type": "setAttribute",
      "params": {
        "name": "tint",
        "domain": "point",
        "type": "f32",
        "tupleSize": 3,
        "value": {
          "fn": "byAttribute",
          "name": "pieceType",
          "cases": {
            "section": [0.4, 0.44, 0.52],
            "joiner": [0.07, 0.3, 0.68],
            "corner": [0.85, 0.2, 0.07],
            "stub": [0.1, 0.48, 0.2],
            "cap": [0.05, 0.06, 0.08],
            "head": [1, 0.72, 0.16]
          },
          "default": [1, 1, 1]
        }
      }
    },
    { "id": "rig", "type": "spawnInstances", "params": { "assetAttr": "pieceType", "colorAttr": "tint" } },
    {
      "id": "tubeLines",
      "type": "pointList",
      "params": {
        "positions": [-1, 0.1596, 0.1596, 1, 0.1596, 0.1596, -1, 0.1596, -0.1596, 1, 0.1596, -0.1596, -1, -0.1596, -0.1596, 1, -0.1596, -0.1596, -1, -0.1596, 0.1596, 1, -0.1596, 0.1596, -0.978, 0.1496, 0.1496, -0.652, 0.1496, -0.1496, -0.326, 0.1496, 0.1496, 0, 0.1496, -0.1496, 0.326, 0.1496, 0.1496, 0.652, 0.1496, -0.1496, 0.978, 0.1496, 0.1496, -0.978, 0.1496, -0.1496, -0.652, -0.1496, -0.1496, -0.326, 0.1496, -0.1496, 0, -0.1496, -0.1496, 0.326, 0.1496, -0.1496, 0.652, -0.1496, -0.1496, 0.978, 0.1496, -0.1496, -0.978, -0.1496, -0.1496, -0.652, -0.1496, 0.1496, -0.326, -0.1496, -0.1496, 0, -0.1496, 0.1496, 0.326, -0.1496, -0.1496, 0.652, -0.1496, 0.1496, 0.978, -0.1496, -0.1496, -0.978, -0.1496, 0.1496, -0.652, 0.1496, 0.1496, -0.326, -0.1496, 0.1496, 0, 0.1496, 0.1496, 0.326, -0.1496, 0.1496, 0.652, 0.1496, 0.1496, 0.978, -0.1496, 0.1496, -0.978, 0.1596, 0.1596, -0.978, 0.1596, -0.1596, -0.978, -0.1596, -0.1596, -0.978, -0.1596, 0.1596, -0.978, 0.1596, 0.1596, 0.978, 0.1596, 0.1596, 0.978, 0.1596, -0.1596, 0.978, -0.1596, -0.1596, 0.978, -0.1596, 0.1596, 0.978, 0.1596, 0.1596, -0.35, 0.1596, 0.1596, 0.35, 0.1596, 0.1596, -0.35, 0.1596, -0.1596, 0.35, 0.1596, -0.1596, -0.35, -0.1596, -0.1596, 0.35, -0.1596, -0.1596, -0.35, -0.1596, 0.1596, 0.35, -0.1596, 0.1596, -0.328, 0.1496, 0.1496, 0, 0.1496, -0.1496, 0.328, 0.1496, 0.1496, -0.328, 0.1496, -0.1496, 0, -0.1496, -0.1496, 0.328, 0.1496, -0.1496, -0.328, -0.1496, -0.1496, 0, -0.1496, 0.1496, 0.328, -0.1496, -0.1496, -0.328, -0.1496, 0.1496, 0, 0.1496, 0.1496, 0.328, -0.1496, 0.1496, -0.328, 0.1596, 0.1596, -0.328, 0.1596, -0.1596, -0.328, -0.1596, -0.1596, -0.328, -0.1596, 0.1596, -0.328, 0.1596, 0.1596, 0.328, 0.1596, 0.1596, 0.328, 0.1596, -0.1596, 0.328, -0.1596, -0.1596, 0.328, -0.1596, 0.1596, 0.328, 0.1596, 0.1596, 0, 0.1596, 0.1596, 0.35, 0.1596, 0.1596, 0, 0.1596, -0.1596, 0.35, 0.1596, -0.1596, 0, -0.1596, -0.1596, 0.35, -0.1596, -0.1596, 0, -0.1596, 0.1596, 0.35, -0.1596, 0.1596, 0.022, 0.1496, 0.1496, 0.328, 0.1496, -0.1496, 0.022, 0.1496, -0.1496, 0.328, -0.1496, -0.1496, 0.022, -0.1496, -0.1496, 0.328, -0.1496, 0.1496, 0.022, -0.1496, 0.1496, 0.328, 0.1496, 0.1496, 0.022, 0.1596, 0.1596, 0.022, 0.1596, -0.1596, 0.022, -0.1596, -0.1596, 0.022, -0.1596, 0.1596, 0.022, 0.1596, 0.1596, 0.328, 0.1596, 0.1596, 0.328, 0.1596, -0.1596, 0.328, -0.1596, -0.1596, 0.328, -0.1596, 0.1596, 0.328, 0.1596, 0.1596, -0.35, 0.1596, -0.1596, 0.1596, 0.1596, -0.1596, 0.1596, 0.1596, 0.35, -0.35, 0.1596, 0.1596, -0.1596, 0.1596, 0.1596, -0.1596, 0.1596, 0.35, -0.1596, 0.1596, 0.1596, 0.1596, 0.1596, -0.1596, -0.35, -0.1596, -0.1596, 0.1596, -0.1596, -0.1596, 0.1596, -0.1596, 0.35, -0.35, -0.1596, 0.1596, -0.1596, -0.1596, 0.1596, -0.1596, -0.1596, 0.35, -0.1596, -0.1596, 0.1596, 0.1596, -0.1596, -0.1596, 0.1596, -0.1596, -0.1596, 0.1596, 0.1596, -0.1596, -0.1596, -0.1596, 0.1596, -0.1596, 0.1596, 0.1596, 0.1596, -0.1596, 0.1596, 0.1596, 0.1596, 0.1596, -0.1596, -0.1596, -0.1596, -0.1596, 0.1596, -0.1596, -0.328, 0.1596, 0.1596, -0.328, 0.1596, -0.1596, -0.328, -0.1596, -0.1596, -0.328, -0.1596, 0.1596, -0.328, 0.1596, 0.1596, 0.1596, 0.1596, 0.328, -0.1596, 0.1596, 0.328, -0.1596, -0.1596, 0.328, 0.1596, -0.1596, 0.328, 0.1596, 0.1596, 0.328],
        "columnNames": ["stroke", "piece"],
        "columnTypes": ["i32", "i32"],
        "columnValues": [0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 4, 4, 4, 4, 4, 5, 5, 5, 5, 5, 5, 5, 6, 6, 6, 6, 6, 6, 6, 7, 7, 7, 7, 7, 7, 7, 8, 8, 8, 8, 8, 9, 9, 9, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13, 14, 14, 14, 15, 15, 15, 16, 16, 16, 17, 17, 17, 18, 18, 18, 18, 18, 19, 19, 19, 19, 19, 20, 20, 21, 21, 22, 22, 23, 23, 24, 24, 25, 25, 26, 26, 27, 27, 28, 28, 28, 28, 28, 29, 29, 29, 29, 29, 30, 30, 30, 31, 31, 31, 32, 32, 33, 33, 33, 34, 34, 34, 35, 35, 36, 36, 37, 37, 38, 38, 39, 39, 40, 40, 40, 40, 40, 41, 41, 41, 41, 41, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2]
      }
    },
    { "id": "tubePaths", "type": "pointsToPath", "params": { "groupAttr": "stroke" } },
    {
      "id": "tubes",
      "type": "sweepProfile",
      "params": { "profile": "circle", "sides": 8, "radius": 0.022, "caps": true }
    },
    {
      "id": "tubePiece",
      "type": "promoteAttribute",
      "params": { "name": "piece", "from": "point", "to": "primitive", "mode": "first" }
    },
    {
      "id": "sectionMesh",
      "type": "filterPrimitivesByAttribute",
      "params": { "attribute": "piece", "comparison": "eq", "value": 0, "unreferencedPoints": "drop" }
    },
    {
      "id": "joinerMesh",
      "type": "filterPrimitivesByAttribute",
      "params": { "attribute": "piece", "comparison": "eq", "value": 1, "unreferencedPoints": "drop" }
    },
    {
      "id": "cornerMesh",
      "type": "filterPrimitivesByAttribute",
      "params": { "attribute": "piece", "comparison": "eq", "value": 2, "unreferencedPoints": "drop" }
    },
    {
      "id": "stubMesh",
      "type": "filterPrimitivesByAttribute",
      "params": { "attribute": "piece", "comparison": "eq", "value": 3, "unreferencedPoints": "drop" }
    },
    {
      "id": "capBox",
      "type": "pointList",
      "params": {
        "positions": [0, 0, 0],
        "columnNames": ["boundsMin", "boundsMax"],
        "columnTypes": ["vec3", "vec3"],
        "columnValues": [0, -0.1816, -0.1816, 0.04, 0.1816, 0.1816]
      }
    },
    { "id": "capMesh", "type": "boxesToMesh" },
    {
      "id": "headBoxes",
      "type": "pointList",
      "params": {
        "positions": [0, 0, 0, 0, 0, 0],
        "columnNames": ["boundsMin", "boundsMax"],
        "columnTypes": ["vec3", "vec3"],
        "columnValues": [0.00005, -0.1508, -0.1643, 0.1137, -0.1148, -0.197, 0.11375, 0.1508, 0.1643, 0.5579, 0.1148, 0.197]
      }
    },
    { "id": "headMesh", "type": "boxesToMesh" }
  ],
  "connections": [
    { "from": ["feet", "out"], "to": ["stand", "in"] },
    { "from": ["stand", "out"], "to": ["start", "in"] },
    { "from": ["start", "out"], "to": ["mains", "rig"] },
    { "from": ["mains", "rig"], "to": ["branches", "rig"] },
    { "from": ["mains", "bodies"], "to": ["branches", "bodies"] },
    { "from": ["mains", "volumes"], "to": ["branches", "volumes"] },
    { "from": ["branches", "rig"], "to": ["lights", "rig"] },
    { "from": ["branches", "bodies"], "to": ["lights", "bodies"] },
    { "from": ["branches", "volumes"], "to": ["lights", "volumes"] },
    { "from": ["lights", "rig"], "to": ["beams", "rig"] },
    { "from": ["lights", "bodies"], "to": ["beams", "bodies"] },
    { "from": ["lights", "volumes"], "to": ["beams", "volumes"] },
    { "from": ["beams", "rig"], "to": ["cables", "rig"] },
    { "from": ["beams", "bodies"], "to": ["cables", "bodies"] },
    { "from": ["beams", "volumes"], "to": ["cables", "volumes"] },
    { "from": ["cables", "curves"], "to": ["cableTint", "in"] },
    { "from": ["cableTint", "out"], "to": ["cableSkin", "in"] },
    { "from": ["cables", "rig"], "to": ["tint", "in"] },
    { "from": ["tint", "out"], "to": ["rig", "in"] },
    { "from": ["tubeLines", "out"], "to": ["tubePaths", "in"] },
    { "from": ["tubePaths", "out"], "to": ["tubes", "in"] },
    { "from": ["tubePiece", "out"], "to": ["sectionMesh", "in"] },
    { "from": ["tubePiece", "out"], "to": ["joinerMesh", "in"] },
    { "from": ["tubePiece", "out"], "to": ["cornerMesh", "in"] },
    { "from": ["tubePiece", "out"], "to": ["stubMesh", "in"] },
    { "from": ["tubes", "out"], "to": ["tubePiece", "in"] },
    { "from": ["capBox", "out"], "to": ["capMesh", "in"] },
    { "from": ["headBoxes", "out"], "to": ["headMesh", "in"] }
  ],
  "outputs": [
    { "id": "rig", "pin": "instances", "name": "rig" },
    { "id": "cableSkin", "pin": "out", "name": "cables" },
    { "id": "sectionMesh", "pin": "out", "name": "section", "role": "asset" },
    { "id": "joinerMesh", "pin": "out", "name": "joiner", "role": "asset" },
    { "id": "cornerMesh", "pin": "out", "name": "corner", "role": "asset" },
    { "id": "stubMesh", "pin": "out", "name": "stub", "role": "asset" },
    { "id": "capMesh", "pin": "out", "name": "cap", "role": "asset" },
    { "id": "headMesh", "pin": "out", "name": "head", "role": "asset" }
  ]
}
`;export{e as default};