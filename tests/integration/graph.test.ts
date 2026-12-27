import { citationWarnings, citationNodeDiameter, couplingLinks, graphNodeIds, graphSearch, incomingCitationCounts, pageRank, rankNodeDiameter, resultWindow, semanticLinks, GRAPH_LIMIT } from "../../src/shared/graph";
import { analyzeFlow, LEAF_CAP, rootScore, rootThreshold } from "../../src/shared/flow";
import { flowLayout, flowViewport, laneOrder, visibleYears } from "../../src/renderer/components/flowLayout";
import { louvain, summarizeClusters } from "../../src/shared/communities";
import { labelGeometry, labelWidth, pickLabels, refreshLabels, LABEL_FONT_PX } from "../../src/renderer/components/graphLabels";
import { restoreNavigation } from "../../src/shared/navigation";
import { test, expect } from "bun:test";
import cytoscape from "cytoscape";
import { archiveNodeColor, subfolderColors, yearColor, TOPIC_COLORS, UNCLASSIFIED_COLOR, YEAR_RAMP } from "../../src/shared/classification";
import { defaultState } from "../../src/shared/types";
import {
  individualNodeDragging,
  capturePositions,
  forceLayout,
  placeGraph,
  reconcileGraph,
} from "../../src/renderer/components/graphLayout";

const works = [
  { id: "a", year: 2020 },
  { id: "b", year: 2021 },
  { id: "c", year: 2020 },
];
const definitions = works.map(({ id }) => ({
  data: { id, label: id },
  classes: "saved",
}));

test("node sizes count incoming citations from distinct visible papers", () => {
  const counts = incomingCitationCounts(["hub", "a", "b", "isolated"], [
    { source: "a", target: "hub" },
    { source: "b", target: "hub" },
    { source: "a", target: "hub" },
    { source: "hub", target: "a" },
    { source: "hub", target: "hub" },
    { source: "hidden", target: "hub" },
    { source: "hub", target: "hidden" },
  ]);
  expect(Object.fromEntries(counts)).toEqual({ hub: 2, a: 1, b: 0, isolated: 0 });
  expect(citationNodeDiameter(counts.get("hub")!, 2)).toBeGreaterThan(citationNodeDiameter(counts.get("a")!, 2));
});

test("log scaling keeps empty and sparse graphs usable and compresses citation outliers", () => {
  expect(citationNodeDiameter(0, 0)).toBe(24);
  expect(citationNodeDiameter(1, 1)).toBeLessThan(40);
  const diameters = [0, 1, 10, 100, 10000].map((count) => citationNodeDiameter(count, 10000));
  expect(diameters[4]).toBe(64);
  for (let i = 1; i < diameters.length; i++) {
    expect(diameters[i]).toBeGreaterThan(diameters[i - 1]);
    expect(diameters[i]).toBeLessThanOrEqual(64);
  }
  expect(citationNodeDiameter(10, 10000) - diameters[0]).toBeGreaterThan((64 - 24) * 10 / 10000);
  for (const count of [null, -1, NaN, Infinity]) {
    expect(citationNodeDiameter(count as number, 0)).toBe(24);
  }
});

test("seed and saved circles resize on refresh while retaining selection and position", () => {
  const cy = cytoscape({ headless: true, styleEnabled: true, style: [
    { selector: "node", style: { shape: "ellipse", width: "data(diameter)", height: "data(diameter)" } },
  ] });
  try {
    const definitions = [
      { data: { id: "seed", diameter: citationNodeDiameter(0, 20) }, classes: "saved seed" },
      { data: { id: "saved", diameter: citationNodeDiameter(20, 20) }, classes: "saved" },
    ];
    reconcileGraph(cy, definitions);
    const node = cy.getElementById("seed").position({ x: 44, y: 55 }).select();
    expect(node.width()).toBe(24);
    expect(cy.getElementById("saved").width()).toBe(64);
    reconcileGraph(cy, [
      { ...definitions[0], data: { id: "seed", diameter: citationNodeDiameter(20, 20) } },
      definitions[1],
    ]);
    expect(node.width()).toBe(64);
    expect(node.height()).toBe(64);
    expect(node.style("shape")).toBe("ellipse");
    expect(cy.getElementById("saved").style("shape")).toBe("ellipse");
    expect(node.position()).toEqual({ x: 44, y: 55 });
    expect(node.selected()).toBe(true);
  } finally { cy.destroy(); }
});

test("topic colors distinguish classified, unclassified and unsaved works without changing node positions", () => {
  const topics = [{ id: "t", name: "Topic", description: "", color: TOPIC_COLORS[0], count: 1 }];
  const saved = { state: { ...defaultState(), screening: "included" as const }, archiveTopicId: "t" };
  expect(archiveNodeColor(saved, topics)).toBe(TOPIC_COLORS[0]);
  expect(archiveNodeColor({ ...saved, archiveTopicId: undefined }, topics)).toBe(UNCLASSIFIED_COLOR);
  expect(archiveNodeColor({ ...saved, state: defaultState() }, topics)).toBeNull();
  const cy = cytoscape({ headless: true, styleEnabled: true, style: [
    { selector: "node", style: { shape: "ellipse", "background-color": "#111111" } },
    { selector: "node.color-mapped", style: { "background-color": "data(mappedColor)" } },
  ] });
  try {
    reconcileGraph(cy, [{ data: { id: "a", mappedColor: TOPIC_COLORS[0] }, classes: "saved seed color-mapped" }]);
    const node = cy.getElementById("a").position({ x: 44, y: 55 }).select();
    expect(node.style("background-color")).toBe("rgb(78,145,208)");
    expect(node.style("shape")).toBe("ellipse");
    reconcileGraph(cy, [{ data: { id: "a", mappedColor: TOPIC_COLORS[1] }, classes: "saved seed color-mapped" }]);
    expect(node.style("background-color")).toBe("rgb(225,147,66)");
    expect(node.position()).toEqual({ x: 44, y: 55 });
    expect(node.selected()).toBe(true);
    reconcileGraph(cy, [{ data: { id: "a", mappedColor: TOPIC_COLORS[1] }, classes: "saved seed" }]);
    expect(node.hasClass("color-mapped")).toBe(false);
    expect(node.style("background-color")).toBe("rgb(17,17,17)");
  } finally { cy.destroy(); }
});

test("graph refresh retains node identity, selection and dragged positions", () => {
  const cy = cytoscape({ headless: true });
  try {
    reconcileGraph(cy, definitions);
    const node = cy.getElementById("a");
    node.select().position({ x: 230, y: 140 });
    reconcileGraph(cy, [
      ...definitions,
      { data: { id: "ab", source: "a", target: "b" }, classes: "similarity" },
    ]);
    expect(cy.getElementById("a")[0]).toBe(node[0]);
    expect(node.selected()).toBe(true);
    expect(node.position()).toEqual({ x: 230, y: 140 });
    expect(node.grabbable()).toBe(true);
    reconcileGraph(cy, definitions);
    expect(cy.edges().length).toBe(0);
    expect(cy.getElementById("a")[0]).toBe(node[0]);
  } finally {
    cy.destroy();
  }
});

test("timeline round trip restores network coordinates, including a prior drag", () => {
  const cy = cytoscape({ headless: true });
  try {
    reconcileGraph(cy, definitions);
    const saved = {
      a: { x: 20, y: 320 },
      b: { x: 260, y: 30 },
      c: { x: 420, y: 280 },
    };
    const lanes = flowLayout(works, [], [], []).positions;
    placeGraph(cy, works, null, null, saved);
    cy.getElementById("b").position({ x: 350, y: 60 });
    const dragged = capturePositions(cy);
    placeGraph(cy, works, lanes, false, dragged);
    // a and c are of one year, b of another: their columns do not mix.
    const x = (id: string) => cy.getElementById(id).position().x;
    expect(Math.sign(x("a") - x("b"))).toBe(Math.sign(x("c") - x("b")));
    expect(Math.abs(x("a") - x("c"))).toBeLessThanOrEqual(62);
    expect(capturePositions(cy)).not.toEqual(dragged);
    placeGraph(cy, works, null, true, dragged);
    expect(capturePositions(cy)).toEqual(dragged);
    // Entering timeline first must compute a network instead of reusing its rows.
    placeGraph(cy, works, lanes, null, {});
    const timeline = capturePositions(cy);
    placeGraph(cy, works, null, true, {});
    expect(capturePositions(cy)).not.toEqual(timeline);
  } finally {
    cy.destroy();
  }
});

test("legacy timeline positions are discarded without losing selection or filters", () => {
  const legacy = {
    scope: "archive",
    view: "graph",
    selected: ["a", "b"],
    positions: { a: { x: 50, y: 80 }, b: { x: 190, y: 80 } },
    localQuery: "lithium",
  };
  const history = restoreNavigation({
    navigation: { keys: ["archive:"], index: 0, views: { "archive:": legacy } },
  });
  const view = history.views["archive:"];
  expect(view.networkPositions).toEqual({});
  expect(view.selected).toEqual(["a", "b"]);
  expect(view.localQuery).toBe("lithium");
  expect(restoreNavigation(legacy).views["archive:"].networkPositions).toEqual(
    {},
  );
  const saved = { ...view, networkPositions: { a: { x: 85, y: 220 } } };
  expect(restoreNavigation(saved).views["archive:"].networkPositions).toEqual(
    saved.networkPositions,
  );
});

test("dragging one of several selected papers moves only that node and releases all temporary locks", () => {
  const cy = cytoscape({ headless: true });
  const cleanup = individualNodeDragging(cy);
  try {
    reconcileGraph(cy, definitions);
    cy.nodes().select();
    const before = capturePositions(cy);
    const node = cy.getElementById("a");
    node.emit("grabon");
    cy.nodes(":selected").shift({ x: 80, y: 60 });
    node.emit("freeon");
    expect(node.position()).toEqual({ x: before.a.x + 80, y: before.a.y + 60 });
    expect(cy.getElementById("b").position()).toEqual(before.b);
    expect(cy.getElementById("c").position()).toEqual(before.c);
    expect(cy.nodes(":selected").length).toBe(3);
    expect(cy.nodes(":locked").length).toBe(0);
    // A previously stationary node can be dragged next.
    cy.getElementById("b").emit("grabon");
    cy.nodes(":selected").shift({ x: 30, y: 20 });
    cy.getElementById("b").emit("freeon");
    expect(cy.getElementById("b").position()).toEqual({
      x: before.b.x + 30,
      y: before.b.y + 20,
    });
    expect(cy.nodes(":locked").length).toBe(0);
  } finally {
    cleanup();
    cy.destroy();
  }
});

test("citation warnings isolate future citations without changing the source records", () => {
  const papers = [
    { id: "old", year: 2018 },
    { id: "new", year: 2020 },
    { id: "same", year: 2020 },
    { id: "unknown", year: null },
  ];
  const edges = [
    { source: "old", target: "new" },
    { source: "new", target: "old" },
    { source: "new", target: "same" },
    { source: "same", target: "new" },
    { source: "unknown", target: "old" },
  ];
  const original = JSON.stringify(edges);
  const flagged = citationWarnings(papers, edges);
  expect(flagged.has("old:new")).toBe(true);
  expect(flagged.has("new:old")).toBe(false);
  expect(flagged.has("new:same")).toBe(true);
  expect(flagged.has("same:new")).toBe(true);
  expect(flagged.has("unknown:old")).toBe(false);
  expect(JSON.stringify(edges)).toBe(original);
});

test("graph query ignores list pagination while list window is preserved", () => {
  expect(resultWindow(true, 50, 100)).toEqual({ graph: true, limit: 50, offset: 0 });
  expect(resultWindow(false, 50, 100)).toEqual({ graph: false, limit: 50, offset: 100 });
});

test("graph nodes skip singletons and keep papers linked only to a starting paper", () => {
  const edges = [
    { source: "a", target: "b" },
    { source: "b", target: "a" },
    { source: "c", target: "seed" },
    { source: "d", target: "d" },
    { source: "e", target: "outside" },
  ];
  expect(graphNodeIds(["e", "d", "c", "b", "a"], ["seed"], edges)).toEqual({ ids: ["c", "b", "a"], connected: 3 });
  expect(graphNodeIds(["a", "b"], [], [])).toEqual({ ids: [], connected: 0 });
  expect(GRAPH_LIMIT).toBe(1000);
});

test("past the node limit the best-connected papers win without leaving new singletons", () => {
  // hub links h1..h4; x-y is a separate pair; z only links to y.
  const edges = [
    ...["h1", "h2", "h3", "h4"].map((id) => ({ source: id, target: "hub" })),
    { source: "x", target: "y" },
    { source: "z", target: "y" },
  ];
  const ids = ["x", "h1", "h2", "z", "hub", "h3", "y", "h4"];
  // hub (4) and y (2) rank first; degree-1 ties then follow the scope order, which the result keeps.
  expect(graphNodeIds(ids, [], edges, 6)).toEqual({ ids: ["x", "h1", "h2", "z", "hub", "y"], connected: 8 });
  // With room for three, every neighbour of hub falls past the cut, so hub would be drawn alone.
  expect(graphNodeIds(ids, [], edges, 3).ids).toEqual(["x", "y"]);
});

test("subfolder colours go to the largest drawn folders and the rest stay neutral", () => {
  const folders = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`w${i}`, `Root/F${String(i).padStart(2, "0")}`]));
  Object.assign(folders, { extra: "Root/F11" });
  const palette = subfolderColors([...Object.keys(folders), "loose"], folders);
  expect(palette.groups.length).toBe(TOPIC_COLORS.length);
  expect(palette.groups[0]).toEqual({ path: "Root/F11", name: "F11", color: TOPIC_COLORS[0] });
  expect(palette.groups[1].path).toBe("Root/F00");
  expect(palette.others).toBe(2);
  expect(palette.loose).toBe(true);
  expect(palette.color("extra")).toBe(TOPIC_COLORS[0]);
  expect(palette.color("w10")).toBe(UNCLASSIFIED_COLOR);
  expect(palette.color("loose")).toBe(UNCLASSIFIED_COLOR);
  expect(subfolderColors(["a"], {}).groups).toEqual([]);
});

test("force layout spreads a thousand linked papers quickly and reproducibly", () => {
  const elements = [
    ...Array.from({ length: 1000 }, (_, i) => ({ data: { id: `n${i}`, diameter: 24 + (i % 5) * 8 } })),
    ...Array.from({ length: 1500 }, (_, i) => ({ data: { id: `e${i}`, source: `n${(i * 7) % 1000}`, target: `n${(i * 13 + 1) % 1000}` } })),
  ].filter((element) => !("source" in element.data) || element.data.source !== element.data.target);
  const run = () => {
    const cy = cytoscape({ headless: true, styleEnabled: true, elements, style: [
      { selector: "node", style: { width: "data(diameter)", height: "data(diameter)" } },
    ] });
    try {
      const started = performance.now();
      forceLayout(cy);
      return { positions: capturePositions(cy), elapsed: performance.now() - started };
    } finally { cy.destroy(); }
  };
  const first = run(), second = run();
  expect(second.positions).toEqual(first.positions);
  expect(first.elapsed).toBeLessThan(5000);
  const points = Object.values(first.positions);
  expect(points.every((point) => Number.isFinite(point.x) && Number.isFinite(point.y))).toBe(true);
  let overlapping = 0;
  for (let i = 0; i < points.length; i++)
    for (let j = i + 1; j < points.length; j++)
      if (Math.hypot(points[i].x - points[j].x, points[i].y - points[j].y) < 24) overlapping++;
  expect(overlapping).toBe(0);
});

test("graph search matches every word in any order, ignoring case and accents", () => {
  const works = [
    { id: "a", title: "Dopamine neurons and prediction error", authors: ["Ménard, Caroline"], year: 2019, venue: "Neuron", citekey: "menard2019" },
    { id: "b", title: "Prediction in the hippocampus", authors: ["Lodge, Daniel J"], year: 2011, venue: "J Neurosci" },
    { id: "c", title: "도파민과 보상 예측", authors: ["김철수"], year: 2020 },
  ];
  expect(graphSearch(works, "menard")).toEqual(["a"]);
  expect(graphSearch(works, "ERROR dopamine")).toEqual(["a"]);
  expect(graphSearch(works, "prediction")).toEqual(["a", "b"]);
  expect(graphSearch(works, "lodge 2011")).toEqual(["b"]);
  expect(graphSearch(works, "j neurosci")).toEqual(["b"]);
  expect(graphSearch(works, "보상 도파민")).toEqual(["c"]);
  expect(graphSearch(works, "lodge 2019")).toEqual([]);
  expect(graphSearch(works, "   ")).toEqual([]);
});

test("labels never overlap except forced ones, stay on screen and respect the limit", () => {
  const viewport = { width: 800, height: 600 };
  const at = (id: string, x: number, y: number, forced = false) => ({ id, x, y, radius: 12, text: `${id} · 2020`, forced });
  // b sits right under a, c is far away, d is off screen, e collides with forced f.
  const chosen = pickLabels([at("f", 400, 400, true), at("a", 100, 100), at("b", 104, 106), at("c", 600, 100), at("d", 1200, 100), at("e", 402, 402)], viewport);
  expect([...chosen].sort()).toEqual(["a", "c", "f"]);
  // A forced label shows even when it overlaps an earlier forced one.
  expect([...pickLabels([at("x", 10, 10, true), at("y", 12, 12, true)], viewport)].sort()).toEqual(["x", "y"]);
  // The limit counts optional labels only.
  const grid = Array.from({ length: 40 }, (_, i) => at(`n${i}`, 60 + (i % 5) * 150, 40 + Math.floor(i / 5) * 70));
  expect(pickLabels([at("hover", 5, 590, true), ...grid], viewport, 10).size).toBe(11);
  // Hangul takes about a full em per glyph, Latin less.
  expect(labelWidth("가나다라")).toBeGreaterThan(labelWidth("abcd"));
});

test("labels keep one on-screen size at any zoom and follow priority, toggle and fading", () => {
  const cy = cytoscape({ headless: true, styleEnabled: true, style: [
    { selector: "node", style: { width: 20, height: 20, label: "data(label)", "font-size": "data(labelSize)" } },
  ] });
  try {
    const ids = ["hub", "mid", "leaf", "far"];
    cy.add(ids.map((id, i) => ({ data: { id, label: "", fullLabel: `${id} · 2020`, ...labelGeometry(1) }, position: { x: i * 200, y: 100 } })));
    cy.add({ data: { id: "near", label: "", fullLabel: "near · 2020", ...labelGeometry(1) }, position: { x: 4, y: 104 } });
    const viewport = { width: 1000, height: 400 };
    cy.zoom(0.5);
    cy.pan({ x: 0, y: 0 });
    let chosen = refreshLabels(cy, { order: ["hub", "near", "mid", "leaf", "far"], enabled: true, viewport });
    // "near" collides with "hub", which ranks first.
    expect([...chosen].sort()).toEqual(["far", "hub", "leaf", "mid"]);
    expect(cy.$id("hub").data("label")).toBe("hub · 2020");
    expect(cy.$id("near").data("label")).toBe("");
    expect(cy.$id("hub").data("labelSize") * cy.zoom()).toBeCloseTo(LABEL_FONT_PX);
    expect(cy.$id("hub").style("font-size")).toBe(`${LABEL_FONT_PX / 0.5}px`);

    // Turning ordinary labels off keeps the forced and boosted ones, and clears the rest.
    chosen = refreshLabels(cy, { order: ids, enabled: false, forced: ["leaf"], boosted: ["near"], viewport });
    expect([...chosen].sort()).toEqual(["leaf", "near"]);
    expect(cy.$id("hub").data("label")).toBe("");

    // Faded papers lose ordinary labels but keep a forced one.
    cy.$id("mid").addClass("faded");
    cy.$id("far").addClass("hover-dim");
    chosen = refreshLabels(cy, { order: ids, enabled: true, forced: ["far"], viewport });
    expect([...chosen].sort()).toEqual(["far", "hub", "leaf"]);
  } finally {
    cy.destroy();
  }
});

test("PageRank favours papers cited by well-cited papers and keeps a total of one", () => {
  // hub is cited by a, b, c; star is cited only by hub; lone is cited by a paper nobody cites.
  const ids = ["a", "b", "c", "hub", "star", "lone", "d"];
  const ranks = pageRank(ids, [
    { source: "a", target: "hub" },
    { source: "b", target: "hub" },
    { source: "c", target: "hub" },
    { source: "hub", target: "star" },
    { source: "d", target: "lone" },
    // Ignored: a repeat, a self-citation and a link leaving the graph.
    { source: "a", target: "hub" },
    { source: "star", target: "star" },
    { source: "star", target: "elsewhere" },
  ]);
  const total = [...ranks.values()].reduce((sum, value) => sum + value, 0);
  expect(total).toBeCloseTo(1, 9);
  expect(ranks.get("hub")!).toBeGreaterThan(ranks.get("lone")!);
  // One citation from the hub outweighs one citation from an uncited paper.
  expect(ranks.get("star")!).toBeGreaterThan(ranks.get("lone")!);
  expect(ranks.get("a")).toBeCloseTo(ranks.get("d")!, 12);
  expect(pageRank([], []).size).toBe(0);
  // Without links every paper keeps an equal share.
  expect([...pageRank(["x", "y"], []).values()]).toEqual([0.5, 0.5]);
});

test("PageRank sizes start at the lowest score and stay modest in a flat graph", () => {
  expect(rankNodeDiameter(0.4, 0.4, 12)).toBe(24);
  expect(rankNodeDiameter(12, 0.4, 12)).toBe(64);
  expect(rankNodeDiameter(3, 0.4, 12)).toBeGreaterThan(rankNodeDiameter(1, 0.4, 12));
  // A spread under one average share never reaches full size.
  expect(rankNodeDiameter(1.2, 0.9, 1.2)).toBeLessThan(50);
  expect(rankNodeDiameter(NaN, 0.4, 12)).toBe(24);
});

test("year colours run along the theme's one-hue ramp and leave unknown years grey", () => {
  expect(yearColor(1990, [1990, 2020], false)).toBe(YEAR_RAMP.light[0]);
  expect(yearColor(2020, [1990, 2020], false)).toBe(YEAR_RAMP.light[YEAR_RAMP.light.length - 1]);
  expect(yearColor(2020, [1990, 2020], true)).toBe(YEAR_RAMP.dark[YEAR_RAMP.dark.length - 1]);
  expect(yearColor(2005, [1990, 2020], false)).toBe(YEAR_RAMP.light[2]);
  expect(yearColor(null, [1990, 2020], false)).toBe(UNCLASSIFIED_COLOR);
  expect(yearColor(2000, null, false)).toBe(UNCLASSIFIED_COLOR);
  // A single year takes the newest colour; years outside the range clamp.
  expect(yearColor(2000, [2000, 2000], false)).toBe(YEAR_RAMP.light[YEAR_RAMP.light.length - 1]);
  expect(yearColor(1950, [1990, 2020], false)).toBe(YEAR_RAMP.light[0]);
  // Between stops the colour is a blend, still a valid hex.
  expect(yearColor(1994, [1990, 2020], false)).toMatch(/^#[0-9a-f]{6}$/);
  expect(yearColor(1994, [1990, 2020], false)).not.toBe(YEAR_RAMP.light[0]);
});

test("laying out the timeline never rewrites the saved network positions it was given", () => {
  const cy = cytoscape({ headless: true });
  try {
    const saved = { a: { x: 5, y: 7 }, b: { x: -40, y: 12 } };
    const snapshot = JSON.parse(JSON.stringify(saved));
    reconcileGraph(cy, [
      { data: { id: "a" }, position: saved.a },
      { data: { id: "b" }, position: saved.b },
    ]);
    // A fresh graph opened in the flow view moves the nodes into year columns.
    const flow = flowLayout([{ id: "a", year: 2020 }, { id: "b", year: 2021 }], [], [], []).positions;
    placeGraph(cy, [{ id: "a" }, { id: "b" }], flow, null, saved);
    expect(cy.$id("b").position()).toEqual(flow.b);
    expect(flow.b.x).toBeGreaterThan(flow.a.x);
    expect(saved).toEqual(snapshot);
    // Returning to the network view restores the untouched coordinates.
    placeGraph(cy, [{ id: "a" }, { id: "b" }], null, true, saved);
    expect(capturePositions(cy)).toEqual(snapshot);
  } finally {
    cy.destroy();
  }
});

test("coupling links papers sharing enough references, by Salton strength, without a mesh", () => {
  const refs = (...names: string[]) => names;
  const links = couplingLinks(new Map([
    ["a", refs("r1", "r2", "r3", "r4")],
    ["b", refs("r1", "r2", "r3", "x1", "x2", "x3", "x4", "x5", "x6")],
    ["c", refs("r1", "r2", "y1")], // shares only two with a and b
    ["d", refs("z1")],
  ]));
  expect(links).toHaveLength(1);
  expect(links[0]).toMatchObject({ source: "a", target: "b", kind: "coupling", shared: 3 });
  expect(links[0].weight).toBeCloseTo(3 / Math.sqrt(4 * 9), 9);

  // A hub coupled with five papers keeps its three strongest, but each paper keeps its only partner.
  // Each paper shares its own three of the hub's fifteen references, and none with the others.
  const hub = new Map<string, string[]>([["hub", Array.from({ length: 15 }, (_, k) => `h${k}`)]]);
  for (let i = 1; i <= 5; i++)
    hub.set(`p${i}`, [`h${3 * i - 3}`, `h${3 * i - 2}`, `h${3 * i - 1}`, ...Array.from({ length: i }, (_, k) => `own${i}-${k}`)]);
  expect(couplingLinks(hub)).toHaveLength(5);
  expect(couplingLinks(hub, { perNode: 1 }).map((link) => link.target)).toEqual(["p1", "p2", "p3", "p4", "p5"]);

  // A reference nearly everyone here cites says nothing about who belongs together.
  const field = new Map<string, string[]>();
  for (let i = 0; i < 30; i++) field.set(`f${i}`, ["classic1", "classic2", "classic3", `own${i}`]);
  expect(couplingLinks(field)).toEqual([]);
});

test("semantic links keep only the closest pairs of this set, a few per paper", () => {
  const unit = (...values: number[]) => Float32Array.from(values);
  const vectors = new Map([
    ["a", unit(1, 0, 0, 0.05)],
    ["b", unit(0.98, 0.02, 0, 0.04)],
    ["c", unit(0, 1, 0, 0)],
    ["d", unit(0.01, 0.99, 0.02, 0)],
    ["e", unit(0, 0, 1, 0)],
    ["f", unit(0.3, 0.3, 0.3, 0.8)],
  ]);
  // Of the 15 pairs, the top 10% (two) clear the floor.
  const links = semanticLinks(vectors);
  expect(links.map((link) => `${link.source}-${link.target}`).sort()).toEqual(["a-b", "c-d"]);
  expect(links.every((link) => link.kind === "semantic" && link.weight > 0.9)).toBe(true);
  expect(semanticLinks(new Map([["solo", unit(1, 0)]]))).toEqual([]);
});

test("louvain finds two dense groups joined by one bridge, largest first and reproducibly", () => {
  const ids = ["a1", "a2", "a3", "a4", "b1", "b2", "b3", "alone"];
  const clique = (names: string[]) => names.flatMap((x, i) => names.slice(i + 1).map((y) => ({ source: x, target: y, weight: 1 })));
  const edges = [...clique(["a1", "a2", "a3", "a4"]), ...clique(["b1", "b2", "b3"]), { source: "a4", target: "b1", weight: 0.5 }];
  const groups = louvain(ids, edges);
  expect(new Set(["a1", "a2", "a3", "a4"].map((id) => groups.get(id)))).toEqual(new Set([0]));
  expect(new Set(["b1", "b2", "b3"].map((id) => groups.get(id)))).toEqual(new Set([1]));
  expect(groups.get("alone")).toBe(2);
  expect(louvain(ids, edges)).toEqual(groups);
  // No links at all: everyone alone, numbered in order.
  expect([...louvain(["x", "y"], []).values()]).toEqual([0, 1]);
});

test("cluster summaries name clusters by distinctive title terms and report their folder share", () => {
  const works = [
    { id: "w1", title: "Working memory in prefrontal cortex", year: 1995, topics: [{ name: "Memory" }] },
    { id: "w2", title: "Prefrontal working memory and persistent activity", year: 2001, topics: [{ name: "Memory" }] },
    { id: "w3", title: "Working memory capacity", year: 2010, topics: [{ name: "Memory" }] },
    { id: "d1", title: "Dopamine neurons and reward prediction", year: 1997, topics: [{ name: "Reward" }] },
    { id: "d2", title: "Reward prediction error signals of dopamine", year: 2005, topics: [] },
    { id: "lone", title: "Something else entirely", year: null },
  ];
  const membership = new Map([["w1", 0], ["w2", 0], ["w3", 0], ["d1", 1], ["d2", 1], ["lone", 2]]);
  const folder: Record<string, string> = { w1: "WM", w2: "WM", w3: "Other", d1: "Reward", d2: "Reward" };
  const order = ["w2", "w1", "w3", "d2", "d1", "lone"];
  const [memory, reward, ...rest] = summarizeClusters(works, membership, {
    rank: (id) => order.indexOf(id),
    group: (id) => folder[id] ?? null,
  });
  expect(rest).toEqual([]);
  expect(memory.keywords[0]).toBe("working memory");
  expect(memory.label.startsWith("working memory")).toBe(true);
  expect(memory.years).toEqual([1995, 2010]);
  expect(memory.topic).toBe("Memory");
  expect(memory.group?.name).toBe("WM");
  expect(memory.group?.share).toBeCloseTo(2 / 3, 9);
  expect(memory.top).toEqual(["w2", "w1", "w3"]);
  expect(reward.keywords).toContain("reward prediction");
  expect(reward.label).not.toContain("working");
});

test("cluster names do not repeat a word inside one name or reuse a larger cluster's terms", () => {
  const titles = [
    "Reward prediction error in dopamine neurons",
    "Reward prediction error and learning",
    "Dopamine reward prediction error signals",
  ];
  const works = [
    ...titles.map((title, i) => ({ id: `a${i}`, title, year: 2000 })),
    // A smaller half of the same topic with one extra theme of its own.
    { id: "b0", title: "Reward prediction error under ketamine", year: 2010 },
    { id: "b1", title: "Ketamine and reward prediction error", year: 2012 },
    { id: "c0", title: "Sleep spindles and memory", year: 2015 },
    { id: "c1", title: "Sleep spindles during learning", year: 2016 },
  ];
  const membership = new Map([...works.map((work) => [work.id, work.id[0] === "a" ? 0 : work.id[0] === "b" ? 1 : 2] as const)]);
  const [first, second] = summarizeClusters(works, membership);
  const words = (label: string) => label.split(" · ").flatMap((term) => term.split(" "));
  expect(new Set(words(first.label)).size).toBe(words(first.label).length);
  expect(second.label).not.toBe(first.label);
  expect(second.keywords).toContain("ketamine");
});

test("coupling ignores references cited by more than 150 papers, even under half of a large set", () => {
  const refs = new Map<string, string[]>();
  // 160 of 400 papers cite the same three works: under half, but past the cap.
  for (let i = 0; i < 400; i++) refs.set(`p${i}`, i < 160 ? ["wide1", "wide2", "wide3", `own${i}`] : [`own${i}`]);
  expect(couplingLinks(refs)).toEqual([]);
  // The same three works shared by only 100 papers do couple them.
  for (let i = 100; i < 160; i++) refs.set(`p${i}`, [`own${i}`]);
  expect(couplingLinks(refs).length).toBeGreaterThan(0);
});

test("a paper that joins an arranged graph is fitted in without moving the others", () => {
  const cy = cytoscape({ headless: true });
  try {
    reconcileGraph(cy, [...definitions, { data: { id: "ab", source: "a", target: "b" } }, { data: { id: "cb", source: "c", target: "b" } }]);
    const arranged = { a: { x: 20, y: 320 }, b: { x: 260, y: 30 } };
    placeGraph(cy, works, null, false, arranged);
    const after = capturePositions(cy);
    expect(after.a).toEqual(arranged.a);
    expect(after.b).toEqual(arranged.b);
    expect(Number.isFinite(after.c.x) && Number.isFinite(after.c.y)).toBe(true);
    // The newcomer lands by the paper it links to, not at the far side of the layout.
    expect(Math.hypot(after.c.x - arranged.b.x, after.c.y - arranged.b.y)).toBeLessThan(400);
    // With too little placed to anchor on, or on a reset, the whole graph is laid out.
    placeGraph(cy, works, null, false, { a: arranged.a });
    expect(capturePositions(cy).a).not.toEqual(arranged.a);
    placeGraph(cy, works, null, false, arranged, true);
    expect(capturePositions(cy).b).not.toEqual(arranged.b);
  } finally {
    cy.destroy();
  }
});

/** Two founding papers, a bridge everything recent goes through, and a recent front. */
const field = {
  works: [
    { id: "origin", year: 1999, citations: 900 },
    { id: "second", year: 2001, citations: 700 },
    { id: "bridge", year: 2012, citations: 300 },
    { id: "middle", year: 2016, citations: 200 },
    ...[1, 2, 3, 4].map((n) => ({ id: `new${n}`, year: 2024, citations: n })),
    { id: "forgotten", year: 2003, citations: 1 },
  ],
  edges: [
    ["bridge", "origin"], ["bridge", "second"], ["middle", "bridge"], ["middle", "origin"], ["middle", "second"],
    ["new1", "middle"], ["new2", "middle"], ["new3", "middle"], ["new4", "bridge"], ["new4", "second"],
    ["new1", "origin"], ["forgotten", "origin"], ["forgotten", "second"],
  ].map(([source, target]) => ({ source, target })),
};

test("the flow finds roots, trunk and recent leaves, and a main path from oldest to newest", () => {
  const { roles, path } = analyzeFlow(field.works, field.edges);
  expect(roles.get("origin")).toBe("root");
  expect(roles.get("second")).toBe("root");
  expect(roles.get("bridge")).toBe("trunk");
  expect(roles.get("middle")).toBe("trunk");
  expect(roles.get("new1")).toBe("leaf");
  // Nobody here cites it, but it is no front: it came out decades before the newest paper.
  expect(roles.has("forgotten")).toBe(false);
  expect(path.slice(1, 3)).toEqual(["bridge", "middle"]);
  const years = path.map((id) => field.works.find((work) => work.id === id)!.year);
  expect(years).toEqual([...years].sort((a, b) => a - b));
  for (let i = 1; i < path.length; i++)
    expect(field.edges).toContainEqual({ source: path[i], target: path[i - 1] });
});

test("a citation loop or a reversed year costs one link, never the founding paper", () => {
  const broken = [
    ...field.edges,
    { source: "origin", target: "bridge" },
    { source: "origin", target: "second" },
    { source: "new2", target: "new3" },
    { source: "new3", target: "new2" },
    { source: "new1", target: "new1" },
    { source: "new1", target: "elsewhere" },
  ];
  const { roles, path } = analyzeFlow(field.works, broken);
  expect(roles.get("origin")).toBe("root");
  expect(path[0]).toMatch(/origin|second/);
  expect(new Set(path).size).toBe(path.length);
  // Unknown years cannot say which way is wrong, so only the loop itself is cut.
  const undated = analyzeFlow([{ id: "a", year: null }, { id: "b", year: null }, { id: "c", year: null }], [
    { source: "a", target: "b" }, { source: "b", target: "c" }, { source: "c", target: "a" },
  ]);
  expect(undated.path.length).toBe(3);
  expect(analyzeFlow(field.works, [])).toEqual({ roles: new Map(), path: [] });
});

test("roots favour a field's own papers over methods cited everywhere, but not obscure ones", () => {
  expect(rootScore(20, 7000)).toBeGreaterThan(rootScore(25, 140000));
  expect(rootScore(4, 5)).toBe(rootScore(4, 200));
  expect(rootThreshold(20)).toBe(3);
  expect(rootThreshold(100)).toBe(5);
  expect(rootThreshold(5000)).toBe(10);
});

test("a dense thousand-paper field is analysed quickly without overflowing route counts", () => {
  const works = Array.from({ length: 1000 }, (_, i) => ({ id: `w${i}`, year: 1980 + Math.floor(i / 22), citations: 100 }));
  const edges = works.flatMap((work, i) => Array.from({ length: 40 }, (_, k) => ({ source: work.id, target: `w${(i * 7919 + k * 104729) % Math.max(1, i)}` })));
  const start = performance.now();
  const { roles, path } = analyzeFlow(works, edges);
  expect(performance.now() - start).toBeLessThan(1500);
  expect(path.length).toBeGreaterThan(5);
  expect([...roles.values()].filter((role) => role === "leaf").length).toBeLessThanOrEqual(LEAF_CAP);
  expect([...roles.values()]).toContain("trunk");
});

test("flow lanes keep years in order, clusters apart and papers off each other", () => {
  const works = Array.from({ length: 60 }, (_, i) => ({ id: `p${i}`, year: i === 59 ? null : 2000 + (i % 6) * (i % 6) }));
  const cluster = (id: number, ids: string[]) => ({ id, ids, label: `c${id}`, keywords: [], years: null, topic: null, group: null, top: [] });
  const clusters = [
    cluster(0, works.slice(0, 30).map((work) => work.id)),
    cluster(1, works.slice(30, 50).map((work) => work.id)),
    cluster(2, ["p50", "p51"]),
  ];
  const { positions, lanes, years } = flowLayout(works, clusters, [], ["p6"]);
  expect(Object.keys(positions).length).toBe(60);
  expect(lanes.map((lane) => [lane.label, lane.count])).toEqual([["c0", 30], ["c1", 20], ["그 밖", 10]]);
  expect(years.at(-1)!.year).toBeNull();
  expect(years.map((entry) => entry.x)).toEqual([...years].map((entry) => entry.x).sort((a, b) => a - b));
  for (const lane of lanes.slice(1)) expect(lane.top).toBeGreaterThan(lanes[lanes.indexOf(lane) - 1].bottom);
  for (const id of clusters[1].ids) {
    expect(positions[id].y).toBeGreaterThan(lanes[1].top);
    expect(positions[id].y).toBeLessThan(lanes[1].bottom);
  }
  const placed = Object.values(positions);
  for (let i = 0; i < placed.length; i++)
    for (let j = i + 1; j < placed.length; j++)
      expect(Math.hypot(placed[i].x - placed[j].x, placed[i].y - placed[j].y)).toBeGreaterThan(48);
  // An emphasised paper sits on a middle row of its lane.
  expect(Math.abs(positions.p6.y - (lanes[0].top + lanes[0].bottom) / 2)).toBeLessThanOrEqual(30);
});

test("lanes that cite each other sit together, and year labels thin out when zoomed out", () => {
  const weights: Record<string, number> = { "0:3": 9, "1:3": 5, "1:2": 4 };
  expect(laneOrder([0, 1, 2, 3], (a, b) => weights[a < b ? `${a}:${b}` : `${b}:${a}`] ?? 0)).toEqual([0, 3, 1, 2]);
  const years = Array.from({ length: 30 }, (_, i) => ({ year: 1990 + i, x: i * 100 }));
  expect(visibleYears(years, 1).length).toBe(30);
  const few = visibleYears(years, 0.12);
  expect(few.length).toBeLessThan(12);
  expect([few[0].year, few.at(-1)!.year]).toEqual([1990, 2019]);
});

test("a graph refresh updates flow roles and main path on nodes and links already drawn", () => {
  const cy = cytoscape({ headless: true });
  try {
    const nodes = [{ data: { id: "a" }, classes: "role-leaf outside hollow" }, { data: { id: "b" } }];
    reconcileGraph(cy, [...nodes, { data: { id: "a-b", source: "a", target: "b" }, classes: "flow-path" }]);
    cy.$id("a").addClass("found");
    reconcileGraph(cy, [{ data: { id: "a" }, classes: "role-trunk saved" }, nodes[1], { data: { id: "a-b", source: "a", target: "b" }, classes: "" }]);
    expect(cy.$id("a").classes().sort()).toEqual(["found", "role-trunk", "saved"]);
    expect(cy.$id("a-b").hasClass("flow-path")).toBe(false);
  } finally {
    cy.destroy();
  }
});

test("the flow view fits every paper beside the lane names and below the years", () => {
  const positions = { a: { x: 0, y: 0 }, b: { x: 2000, y: 400 } };
  const { zoom, pan } = flowViewport(positions, { width: 1000, height: 400 })!;
  for (const point of Object.values(positions)) {
    const x = point.x * zoom + pan.x, y = point.y * zoom + pan.y;
    expect(x).toBeGreaterThan(180);
    expect(x).toBeLessThan(1000);
    expect(y).toBeGreaterThan(30);
    expect(y).toBeLessThan(400);
  }
  expect(flowViewport({}, { width: 1000, height: 400 })).toBeNull();
  expect(flowViewport(positions, { width: 0, height: 0 })).toBeNull();
});
