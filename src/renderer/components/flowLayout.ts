import type { ClusterSummary } from "../../shared/communities";
import type { GraphPositions } from "./graphLayout";

/** Clusters past this many, and smaller than `LANE_MIN`, share the last lane. */
export const LANE_LIMIT = 8;
const LANE_MIN = 3;
const STEP_X = 62;
const STEP_Y = 60;
const YEAR_GAP = 8;
const LANE_GAP = 20;
/** The canvas is about this many times wider than tall. */
const ASPECT = 2.8;
const MAX_COLUMNS = 12;

export interface FlowLane {
  /** Cluster number, or null for the lane of everything else. */
  cluster: number | null;
  label: string;
  count: number;
  top: number;
  bottom: number;
}
export interface FlowLayout {
  positions: GraphPositions;
  lanes: FlowLane[];
  years: { year: number | null; x: number }[];
}

/** Neighbouring lanes share the most links, so branches that split or join sit side by side. */
export function laneOrder(ids: number[], weight: (a: number, b: number) => number): number[] {
  const rest = [...ids];
  if (rest.length < 3) return rest;
  let pair: [number, number] = [rest[0], rest[1]];
  for (const a of rest) for (const b of rest) if (a < b && weight(a, b) > weight(...pair)) pair = [a, b];
  const order = [...pair];
  const left = rest.filter((id) => !order.includes(id));
  while (left.length) {
    let pick = { id: left[0], front: false, value: -1 };
    for (const id of left)
      for (const front of [false, true]) {
        const value = weight(id, front ? order[0] : order[order.length - 1]);
        if (value > pick.value) pick = { id, front, value };
      }
    if (pick.front) order.unshift(pick.id);
    else order.push(pick.id);
    left.splice(left.indexOf(pick.id), 1);
  }
  return order;
}

/**
 * Years run left to right and clusters top to bottom. Papers of one year and
 * cluster fill a block from its middle row outward, the emphasised ones
 * first, so the main path runs along the middle of its lanes. How many papers
 * of one year stand side by side is what lets the whole be drawn largest.
 */
export function flowLayout(
  works: { id: string; year: number | null }[],
  clusters: ClusterSummary[],
  links: { source: string; target: string }[],
  /** Papers for the middle rows, most important first. */
  emphasis: string[],
): FlowLayout {
  const clusterOf = new Map<string, number>();
  const kept = clusters.filter((cluster) => cluster.ids.length >= LANE_MIN).slice(0, LANE_LIMIT);
  for (const cluster of kept) for (const id of cluster.ids) clusterOf.set(id, cluster.id);
  const between = new Map<string, number>();
  const key = (a: number, b: number) => (a < b ? `${a}:${b}` : `${b}:${a}`);
  for (const { source, target } of links) {
    const a = clusterOf.get(source), b = clusterOf.get(target);
    if (a !== undefined && b !== undefined && a !== b) between.set(key(a, b), (between.get(key(a, b)) ?? 0) + 1);
  }
  const byId = new Map(kept.map((cluster) => [cluster.id, cluster]));
  const rows: { cluster: number | null; label: string }[] = laneOrder(kept.map((cluster) => cluster.id), (a, b) => between.get(key(a, b)) ?? 0)
    .map((id) => ({ cluster: id, label: byId.get(id)!.label }));
  if (works.some((work) => !clusterOf.has(work.id))) rows.push({ cluster: null, label: kept.length ? "그 밖" : "전체" });

  const rank = new Map(emphasis.map((id, index) => [id, index]));
  const cells = new Map<string, string[]>();
  const cell = (year: number | null, cluster: number | null) => `${year}|${cluster}`;
  for (const work of [...works].sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity) || 0)) {
    const at = cell(work.year, clusterOf.get(work.id) ?? null);
    const list = cells.get(at);
    if (list) list.push(work.id);
    else cells.set(at, [work.id]);
  }
  const years = [...new Set(works.map((work) => work.year))].sort((a, b) => (a ?? Infinity) - (b ?? Infinity));
  const size = (year: number | null, cluster: number | null) => cells.get(cell(year, cluster))?.length ?? 0;
  const deepest = rows.map(({ cluster }) => Math.max(...years.map((year) => size(year, cluster))));
  const widest = years.map((year) => Math.max(...rows.map(({ cluster }) => size(year, cluster))));
  let perYear = 1, extent = Infinity;
  for (let columns = 1; columns <= MAX_COLUMNS; columns++) {
    const height = deepest.reduce((sum, n) => sum + Math.ceil(n / columns) * STEP_Y + LANE_GAP, 0);
    const width = widest.reduce((sum, n) => sum + Math.min(n, columns) * STEP_X + YEAR_GAP, 0);
    const needed = Math.max(width / ASPECT, height);
    if (needed < extent) { extent = needed; perYear = columns; }
  }
  const lanes: FlowLane[] = [];
  const depth: number[] = [];
  let y = 0;
  for (const [lane, { cluster, label }] of rows.entries()) {
    const sizes = years.map((year) => size(year, cluster));
    const rowCount = Math.max(1, Math.ceil(deepest[lane] / perYear));
    depth.push(rowCount);
    lanes.push({ cluster, label, count: sizes.reduce((sum, n) => sum + n, 0), top: y, bottom: y + rowCount * STEP_Y });
    y += rowCount * STEP_Y + LANE_GAP;
  }
  const positions: GraphPositions = {};
  const columns: FlowLayout["years"] = [];
  let x = 0;
  years.forEach((year, index) => {
    const before = years[index - 1];
    // A long silence reads as a gap without costing its full width.
    if (index && year !== null && before != null) x += Math.min(5, year - before - 1) * 10;
    const width = Math.max(...rows.map(({ cluster }, lane) => Math.ceil(size(year, cluster) / depth[lane])));
    columns.push({ year, x: x + ((width - 1) * STEP_X) / 2 });
    rows.forEach(({ cluster }, lane) => {
      const ids = cells.get(cell(year, cluster)) ?? [];
      const used = Math.ceil(ids.length / depth[lane]);
      const high = Math.ceil(ids.length / Math.max(1, used));
      const middle = (high - 1) / 2;
      const slots = Array.from({ length: high * used }, (_, slot) => ({ row: slot % high, column: Math.floor(slot / high) }))
        .sort((a, b) => Math.abs(a.row - middle) - Math.abs(b.row - middle) || a.row - b.row || a.column - b.column);
      ids.forEach((id, i) => {
        positions[id] = {
          x: x + ((width - used) / 2 + slots[i].column) * STEP_X,
          y: lanes[lane].top + ((depth[lane] - high) / 2 + slots[i].row + 0.5) * STEP_Y,
        };
      });
    });
    x += (width - 1) * STEP_X + STEP_X + YEAR_GAP;
  });
  return { positions, lanes, years: columns };
}

/** Year labels far enough apart to read at this zoom; the ends always show. */
export function visibleYears(years: FlowLayout["years"], zoom: number, spacing = 38): FlowLayout["years"] {
  const shown: FlowLayout["years"] = [];
  const last = years.at(-1);
  for (const entry of years) {
    const previous = shown.at(-1);
    if (previous && (entry.x - previous.x) * zoom < spacing) continue;
    if (last && entry !== last && (last.x - entry.x) * zoom < spacing) continue;
    shown.push(entry);
  }
  return shown;
}

/** Zoom and pan that show every paper beside the lane names and below the year labels. */
export function flowViewport(positions: GraphPositions, view: { width: number; height: number }) {
  const all = Object.values(positions);
  if (!all.length || view.width <= 0 || view.height <= 0) return null;
  const margin = { left: Math.min(190, view.width * 0.3), right: 28, top: 40, bottom: 18 };
  const xs = all.map((p) => p.x), ys = all.map((p) => p.y);
  const [left, right] = [Math.min(...xs) - STEP_X / 2, Math.max(...xs) + STEP_X / 2];
  const [top, bottom] = [Math.min(...ys) - STEP_Y / 2, Math.max(...ys) + STEP_Y / 2];
  const width = Math.max(40, view.width - margin.left - margin.right);
  const height = Math.max(40, view.height - margin.top - margin.bottom);
  const zoom = Math.min(1.4, width / (right - left), height / (bottom - top));
  return {
    zoom,
    pan: {
      x: margin.left + (width - (right - left) * zoom) / 2 - left * zoom,
      y: margin.top + (height - (bottom - top) * zoom) / 2 - top * zoom,
    },
  };
}
