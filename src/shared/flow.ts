import { specificity } from "./specificity";

/**
 * How a field moved through a set of papers, read from who cites whom: the
 * works it grew from, the papers most citation chains run through, and the
 * recent ends. The three roles follow the Tree of Science (Core of Science,
 * go-bibx); the main path is Hummon and Doreian's search path count.
 */
export type FlowRole = "root" | "trunk" | "leaf";
export interface FlowWork {
  id: string;
  year: number | null;
  citations?: number | null;
}
interface Edge {
  source: string;
  target: string;
}
export interface Flow {
  roles: Map<string, FlowRole>;
  /** The chain of citations most routes run through, oldest first; empty when nothing is linked. */
  path: string[];
}

/** Papers of the last few years count as the front; an older paper nobody here cites is only unlinked. */
export const LEAF_YEARS = 6;
export const ROOT_CAP = 12;
export const TRUNK_CAP = 12;
export const LEAF_CAP = 20;

/**
 * Citations as an acyclic graph. A link against the publication years is left
 * out, and so is the one link that closes a loop (preprints and same-year
 * papers cite each other): dropping the papers instead, as go-bibx does, can
 * lose a field's founding paper to one wrong record.
 */
function acyclic(works: FlowWork[], edges: Edge[]) {
  const index = new Map(works.map((work, i) => [work.id, i]));
  const out: number[][] = works.map(() => []);
  const seen = new Set<number>();
  for (const { source, target } of edges) {
    const a = index.get(source), b = index.get(target);
    if (a === undefined || b === undefined || a === b || seen.has(a * works.length + b)) continue;
    const from = works[a].year, to = works[b].year;
    if (from !== null && to !== null && from < to) continue;
    seen.add(a * works.length + b);
    out[a].push(b);
  }
  // Depth-first from the newest paper; a link back to a paper still open closes a loop.
  const order: number[] = [];
  const state = new Uint8Array(works.length);
  const start = works.map((_, i) => i).sort((a, b) => (works[b].year ?? 0) - (works[a].year ?? 0) || a - b);
  for (const first of start) {
    if (state[first]) continue;
    const stack: { node: number; at: number }[] = [{ node: first, at: 0 }];
    state[first] = 1;
    while (stack.length) {
      const top = stack[stack.length - 1];
      if (top.at >= out[top.node].length) {
        state[top.node] = 2;
        order.push(top.node);
        stack.pop();
        continue;
      }
      const next = out[top.node][top.at];
      if (state[next] === 1) out[top.node].splice(top.at, 1);
      else {
        top.at++;
        if (!state[next]) {
          state[next] = 1;
          stack.push({ node: next, at: 0 });
        }
      }
    }
  }
  const into: number[][] = works.map(() => []);
  out.forEach((list, a) => { for (const b of list) into[b].push(a); });
  /** Cited papers before the ones citing them. */
  return { out, into, order };
}

/** log(e^a + e^b): route counts overflow a double in a dense field of a thousand papers. */
const addLog = (a: number, b: number) => {
  if (a === -Infinity) return b;
  if (b === -Infinity) return a;
  const high = Math.max(a, b);
  return high + Math.log1p(Math.exp(Math.min(a, b) - high));
};
/** For each paper, the log of how many routes reach an end, following `next`. */
function routes(order: number[], next: number[][], ends: (node: number) => boolean): Float64Array {
  const count = new Float64Array(next.length).fill(-Infinity);
  for (const node of order) {
    let sum = ends(node) ? 0 : -Infinity;
    for (const other of next[node]) sum = addLog(sum, count[other]);
    count[node] = sum;
  }
  return count;
}

/** How many citing papers in the set make a root: 3 in a small set, 5% up to 10 in a large one. */
export const rootThreshold = (size: number) => Math.max(3, Math.min(10, Math.ceil(size * 0.05)));
/**
 * Being cited here, weighted down for papers cited everywhere (Adam, DSM-5).
 * Below 200 citations the weight stops growing, or obscure papers would lead.
 */
export const rootScore = (citers: number, citations: number | null | undefined) =>
  citers * Math.max(1, specificity(Math.max(200, citations ?? 1000)));
/** Papers outside the set drawn beside it, at most. */
export const OUTSIDE_CAP = 20;

export function analyzeFlow(works: FlowWork[], edges: Edge[]): Flow {
  const n = works.length;
  const { out, into, order } = acyclic(works, edges);
  const roles = new Map<string, FlowRole>();
  const linked = works.map((_, i) => i).filter((i) => out[i].length || into[i].length);
  if (!linked.length) return { roles, path: [] };

  // A root is cited by many papers here and rests on few of them.
  const needed = rootThreshold(linked.length);
  const roots = linked
    .filter((i) => into[i].length >= needed && out[i].length * 4 <= into[i].length)
    .map((i) => ({ i, score: rootScore(into[i].length, works[i].citations) }))
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .slice(0, Math.min(ROOT_CAP, Math.max(3, Math.ceil(linked.length / 8))))
    .map(({ i }) => i);
  const rootSet = new Set(roots);
  for (const i of roots) roles.set(works[i].id, "root");

  if (roots.length) {
    const reached: Set<number>[] = works.map(() => new Set());
    for (const node of order) {
      if (rootSet.has(node)) reached[node].add(node);
      for (const other of out[node]) for (const root of reached[other]) reached[node].add(root);
    }
    const years = works.map((work) => work.year).filter((year): year is number => year !== null);
    const newest = years.length ? Math.max(...years) : 0;
    const leaves = linked
      .filter((i) => !into[i].length && !rootSet.has(i) && reached[i].size > 0 && (works[i].year ?? 0) > newest - LEAF_YEARS)
      .sort((a, b) => reached[b].size - reached[a].size || (works[b].year ?? 0) - (works[a].year ?? 0) || out[b].length - out[a].length || a - b)
      .slice(0, Math.min(LEAF_CAP, Math.max(3, Math.ceil(linked.length / 6))));
    const leafSet = new Set(leaves);
    for (const i of leaves) roles.set(works[i].id, "leaf");
    // The trunk carries the most routes from the front down to the roots.
    const down = routes(order, out, (i) => rootSet.has(i));
    const up = routes([...order].reverse(), into, (i) => leafSet.has(i));
    linked
      .filter((i) => !rootSet.has(i) && !leafSet.has(i) && reached[i].size >= 2 && into[i].length >= 2 && Number.isFinite(up[i] + down[i]))
      .sort((a, b) => up[b] + down[b] - up[a] - down[a] || a - b)
      .slice(0, Math.min(TRUNK_CAP, Math.max(3, Math.ceil(linked.length / 8))))
      .forEach((i) => roles.set(works[i].id, "trunk"));
  }
  return { roles, path: mainPath(n, out, into, order).map((i) => works[i].id) };
}

/**
 * Global main path: each citation weighs the number of routes from a paper
 * nobody here cites to one that cites nobody here which use it, and the path
 * is the chain of the greatest total weight.
 */
function mainPath(n: number, out: number[][], into: number[][], order: number[]): number[] {
  const down = routes(order, out, (i) => !out[i].length);
  const up = routes([...order].reverse(), into, (i) => !into[i].length);
  let peak = -Infinity;
  for (let a = 0; a < n; a++) for (const b of out[a]) peak = Math.max(peak, up[a] + down[b]);
  if (peak === -Infinity) return [];
  const best = new Float64Array(n), next = new Int32Array(n).fill(-1);
  let from = -1;
  for (const a of order) {
    for (const b of out[a]) {
      const total = Math.exp(up[a] + down[b] - peak) + best[b];
      if (total > best[a]) {
        best[a] = total;
        next[a] = b;
      }
    }
    if (from < 0 || best[a] > best[from]) from = a;
  }
  const path: number[] = [];
  for (let at = from; at >= 0; at = next[at]) path.push(at);
  return path.reverse();
}
