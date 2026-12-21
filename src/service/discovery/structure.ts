import type { Work } from "../../shared/types";

/**
 * Citation structure around the seeds, read from the reference lists the run has already fetched.
 * After citation-snowball (Andy-LZH/citation-snowball): what the seed and its own references cite
 * in common is the field's base, and a paper that cites none of it is from another field.
 */

/** Works OpenAlex indexes, near enough: the denominator of a paper's specificity. */
export const CORPUS = 250_000_000;
/** A paper of unknown citations counts as one cited a thousand times. */
const UNKNOWN_CITATIONS = 1000;

/**
 * How little a citation of this paper says by itself: ln(corpus / citations). Being co-cited counts
 * for more when a paper is not cited everywhere: DSM-5 or SPM (tens of thousands) score about 8-9,
 * a paper with 200 citations about 14.
 */
export const specificity = (citations: number | null | undefined) =>
  Math.log(CORPUS / Math.max(1, citations ?? UNKNOWN_CITATIONS));

/**
 * A paper cited everywhere, whose citers are a whole literature rather than the seeds' field:
 * at least 5,000 citations and ten times the most cited seed's.
 */
export const isHub = (work: Work, seeds: Work[]) =>
  (work.citations ?? 0) >= Math.max(5000, 10 * Math.max(0, ...seeds.map((s) => s.citations ?? 0)));

/** Reference lists a co-citation count rests on: the seeds' and those of their references in the pool. */
export function backwardLists(seeds: Work[], pool: Work[]): Work[] {
  const refs = new Set(seeds.flatMap((s) => s.references || []));
  const seen = new Set<string>();
  return [...seeds, ...pool.filter((w) => w.openalex && refs.has(w.openalex))].filter((w) => {
    if (!w.references?.length || seen.has(w.id)) return false;
    seen.add(w.id);
    return true;
  });
}

/** How many of the lists cite each paper, seeds left out. */
export function backwardCounts(lists: Work[], seeds: Work[]): Map<string, number> {
  const own = new Set(seeds.map((s) => s.openalex).filter(Boolean));
  const counts = new Map<string, number>();
  for (const w of lists)
    for (const ref of new Set(w.references)) if (!own.has(ref)) counts.set(ref, (counts.get(ref) || 0) + 1);
  return counts;
}

/** The co-citations the same-area check reads: cited by at least 2 lists and a tenth of them. */
export const AREA_SIZE = 30;
export const areaThreshold = (lists: number) => Math.max(2, Math.ceil(lists * 0.1));

/**
 * The strongest co-citations, which a paper must cite one of to count as work in the seeds' field.
 * With fewer than 3 lists there is nothing to count in common, so the seeds' own references stand in.
 */
export function areaTargets(seeds: Work[], lists: Work[], counts: Map<string, number>, weight: (id: string) => number = () => 1): string[] {
  if (lists.length < 3) return [...new Set(seeds.flatMap((s) => s.references || []))];
  const min = areaThreshold(lists.length);
  return [...counts]
    .filter(([, k]) => k >= min)
    .map(([id, k]) => [id, (k / lists.length) * weight(id)] as const)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, AREA_SIZE)
    .map(([id]) => id);
}

export interface AreaCheck {
  /** How many of the area's co-citations the paper cites. */
  coupling: number;
  /** False when the check does not apply: a seed, a seed's own reference, one of the area's papers, a foundation or latest paper, or no reference list. */
  checked: boolean;
}

export function areaCheck(work: Work, seeds: Work[], area: Set<string>): AreaCheck {
  const refs = new Set(seeds.flatMap((s) => s.references || []));
  const exempt =
    !area.size ||
    work.references === null ||
    seeds.some((s) => s.id === work.id) ||
    // The seeds' authors chose their references, and the area's own papers are what it is
    // made of: both are in the field by definition.
    (!!work.openalex && (refs.has(work.openalex) || area.has(work.openalex)));
  const coupling = (work.references || []).filter((r) => area.has(r)).length;
  return { coupling, checked: !exempt };
}

const MONTH = 30.44 * 86400000;
/** Months since publication: OpenAlex's date when there is one, else July of the year. */
export function monthsSince(work: Work, at = Date.now()): number | null {
  const date = typeof work.raw?.publication_date === "string" ? Date.parse(work.raw.publication_date) : NaN;
  const t = Number.isFinite(date) ? date : work.year ? Date.UTC(work.year, 6, 1) : NaN;
  return Number.isFinite(t) ? Math.max(0, (at - t) / MONTH) : null;
}

/** The window of the "recent area": what the field's papers of the last 30 months cite. */
export const RECENT_MONTHS = 30;
const AREA_CAP = 1000;

/**
 * The recent area: papers of the last 30 months with a reference list that cite a seed, or cite
 * at least two of the field's common references.
 */
export function recentArea(seeds: Work[], pool: Work[], checks: Map<string, AreaCheck>, at = Date.now()): Work[] {
  const own = new Set(seeds.map((s) => s.openalex).filter(Boolean));
  const seedIds = new Set(seeds.map((s) => s.id));
  return pool
    .map((w) => ({ w, months: monthsSince(w, at) }))
    .filter(({ w, months }) =>
      months !== null && months <= RECENT_MONTHS && !seedIds.has(w.id) && !!w.references?.length &&
      (w.references.some((r) => own.has(r)) || (checks.get(w.id)?.coupling ?? 0) >= 2))
    .sort((a, b) => a.months! - b.months!)
    .slice(0, AREA_CAP)
    .map(({ w }) => w);
}

/** How many recent area papers cite a paper, against how many were published after it. */
export interface Usage {
  support: number;
  eligible: number;
  /** support / eligible, with eligible floored at 10 so 2 of 3 does not read as 67%. */
  share: number;
}

/** The recent area indexed once per ranking: its papers' ages, and who cites what. */
export class AreaIndex {
  /** Ages of the area's papers, youngest first. */
  private ages: number[];
  private citers = new Map<string, number[]>();
  constructor(public papers: Work[], private at = Date.now()) {
    this.ages = papers.map((w) => monthsSince(w, at) ?? Infinity).sort((a, b) => a - b);
    for (const w of papers) {
      const m = monthsSince(w, at) ?? Infinity;
      for (const r of new Set(w.references)) {
        const list = this.citers.get(r);
        if (list) list.push(m);
        else this.citers.set(r, [m]);
      }
    }
  }
  get size() { return this.papers.length; }
  /** Area papers citing each paper, for the ones the run has not fetched. */
  supports() { return new Map([...this.citers].map(([id, ages]) => [id, ages.length])); }
  usage(target: Work): Usage {
    const months = monthsSince(target, this.at);
    // Only papers published after the target could cite it.
    const younger = (m: number) => months === null || m < months;
    let eligible = 0;
    while (eligible < this.ages.length && younger(this.ages[eligible])) eligible++;
    const support = (target.openalex ? this.citers.get(target.openalex) || [] : []).filter(younger).length;
    return { support, eligible, share: support / Math.max(10, eligible) };
  }
}

export const FOUNDATION_CAP = 12;
/** A foundation is cited by at least 3 of the lists and a tenth of them. */
export const foundationThreshold = (lists: number) => Math.max(3, Math.ceil(lists * 0.1));
const MIN_FOUNDATION_CITATIONS = 100;

export interface Foundation {
  id: string;
  /** How many reference lists of the seeds and their references cite it, of how many. */
  cited: number;
  lists: number;
  usage: Usage;
  path: "cocited" | "consensus";
  strength: number;
}

/**
 * What the field builds on, two ways: (a) co-cited by the seeds and their references, and still
 * cited by 5% of the recent area; or (b) older than the window and cited by a quarter of it.
 * The recent-area confirmation is skipped when fewer than 10 area papers have reference lists.
 */
export function foundations(seeds: Work[], pool: Work[], lists: number, counts: Map<string, number>, area: AreaIndex, at = Date.now()): Foundation[] {
  const seedIds = new Set(seeds.map((s) => s.id));
  const min = foundationThreshold(lists);
  const found: Foundation[] = [];
  for (const w of pool) {
    if (seedIds.has(w.id) || !w.openalex || (w.citations ?? 0) < MIN_FOUNDATION_CITATIONS) continue;
    const cited = counts.get(w.openalex) || 0;
    const use = area.usage(w);
    const months = monthsSince(w, at);
    const cocited = lists >= 3 && cited >= min && (area.size < 10 || (use.share >= 0.05 && use.support >= 3));
    const consensus = months !== null && months > RECENT_MONTHS && use.eligible >= 10 && use.share >= 0.25 && use.support >= 3;
    if (!cocited && !consensus) continue;
    found.push({
      id: w.id, cited, lists, usage: use,
      path: cocited ? "cocited" : "consensus",
      strength: ((lists ? cited / lists : 0) + use.share) * specificity(w.citations),
    });
  }
  return found.sort((a, b) => b.strength - a.strength || a.id.localeCompare(b.id)).slice(0, FOUNDATION_CAP);
}

/** Citations a month since publication: how fast a paper is taken up, which favours strong new work. */
export function citationRate(work: Work, at = Date.now()): number | null {
  const months = monthsSince(work, at);
  return months === null ? null : (work.citations ?? 0) / Math.max(1, months);
}

/**
 * The ranking among follow-ups: log citation rate, half a point for the last 12 months, half a
 * point off for a review, so original work leads.
 */
export function influence(work: Work, at = Date.now()): number {

  const months = monthsSince(work, at);
  const rate = citationRate(work, at) ?? 0;
  return Math.log10(1 + rate) + (months !== null && months <= 12 ? 0.5 : 0) - (work.type === "review" ? 0.5 : 0);
}

/** Bars by age: [months, citations]. A paper older than the last bracket meets the any-age bar. */
export const SEED_GATE = { recent: [12, 10], mid: [24, 25], any: 50 } as const;

/** Whether a paper citing a seed has enough citations for its age. */
export function influential(work: Work, at = Date.now()): boolean {
  const months = monthsSince(work, at);
  const cites = work.citations ?? 0;
  if (cites >= SEED_GATE.any) return true;
  if (months === null) return false;
  return (months <= SEED_GATE.recent[0] && cites >= SEED_GATE.recent[1]) || (months <= SEED_GATE.mid[0] && cites >= SEED_GATE.mid[1]);
}

/**
 * Bars for a widened row, a paper citing one of the seeds' references rather than a seed: 20
 * citations within 12 months, 40 within 24; older ones are left out, since widening is for the
 * recent work a new seed has not had time to gather.
 */
export const EXPAND_GATE = { recent: [12, 20], mid: [24, 40] } as const;
export function expandInfluential(work: Work, at = Date.now()): boolean {
  const months = monthsSince(work, at);
  const cites = work.citations ?? 0;
  if (months === null) return false;
  return (months <= EXPAND_GATE.recent[0] && cites >= EXPAND_GATE.recent[1]) || (months <= EXPAND_GATE.mid[0] && cites >= EXPAND_GATE.mid[1]);
}

/** Widening runs when fewer than 8 papers citing the seeds pass, or fewer than 30 recent ones cite them. */
export const MIN_FOLLOWUPS = 8;
export const MIN_RECENT_CITERS = 30;
/** How many of the seeds' references widening reads the recent citers of. */
export const WIDEN_SOURCES = 3;

/** Papers of the last 30 months that cite a seed. */
export function recentCiters(seeds: Work[], pool: Work[], at = Date.now()): number {
  const own = new Set(seeds.map((s) => s.openalex).filter(Boolean));
  return pool.filter((w) => {
    const m = monthsSince(w, at);
    return m !== null && m <= RECENT_MONTHS && !!w.references?.some((r) => own.has(r));
  }).length;
}

/**
 * The seeds' references whose recent citers widening reads: their closest by text and topic,
 * hubs left out, since a hub's citers are a whole literature.
 */
export function widenSources(seeds: Work[], refs: { work: Work; score: number | null }[]): Work[] {
  const own = new Set(seeds.flatMap((s) => s.references || []));
  return refs
    .filter(({ work }) => work.openalex && own.has(work.openalex) && !isHub(work, seeds))
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || (b.work.citations ?? 0) - (a.work.citations ?? 0))
    .slice(0, WIDEN_SOURCES)
    .map(({ work }) => work);
}

export const FOLLOWUP_CAP = 15;

export interface Followup {
  id: string;
  rate: number;
  score: number;
  /** "seed": cites a seed. "expand": a widened row, building on a seed's reference. */
  route: "seed" | "expand";
}

/**
 * Influential follow-ups: papers citing a seed, from its field, with enough citations for their
 * age; then widened rows, which fill what is left. Best influence first, at most one review.
 */
export function followups(seeds: Work[], pool: Work[], checks: Map<string, AreaCheck>, widened: Set<string> = new Set(), at = Date.now()): Followup[] {
  const own = new Set(seeds.map((s) => s.openalex).filter(Boolean));
  const seedIds = new Set(seeds.map((s) => s.id));
  const ranked = pool
    .flatMap((w): { w: Work; route: Followup["route"] }[] => {
      if (seedIds.has(w.id)) return [];
      const area = checks.get(w.id);
      if (area?.checked && !area.coupling) return [];
      if (w.references?.some((r) => own.has(r))) return influential(w, at) ? [{ w, route: "seed" }] : [];
      return widened.has(w.id) && expandInfluential(w, at) ? [{ w, route: "expand" }] : [];
    })
    .map((x) => ({ ...x, score: influence(x.w, at) }))
    .sort((a, b) => (a.route === b.route ? 0 : a.route === "seed" ? -1 : 1) || b.score - a.score || a.w.id.localeCompare(b.w.id));
  const kept: Followup[] = [];
  let reviews = 0;
  for (const { w, score, route } of ranked) {
    if (kept.length >= FOLLOWUP_CAP) break;
    if (w.type === "review" && reviews++) continue;
    kept.push({ id: w.id, rate: citationRate(w, at) ?? 0, score, route });
  }
  return kept;
}

export const LATEST_CAP = 8;

export interface Latest {
  id: string;
  usage: Usage;
}

/**
 * The latest papers the area builds on: from the last 30 months, cited by at least 15% (and 4) of
 * the area papers published after them, of at least 10 that could have. Found from the citing
 * side, this reaches new trials, reviews and methods no citation path from the seeds leads to.
 */
export function latest(seeds: Work[], pool: Work[], area: AreaIndex, exclude: Set<string>, at = Date.now()): Latest[] {
  const seedIds = new Set(seeds.map((s) => s.id));
  const found: Latest[] = [];
  for (const w of pool) {
    if (seedIds.has(w.id) || exclude.has(w.id)) continue;
    const months = monthsSince(w, at);
    if (months === null || months > RECENT_MONTHS) continue;
    const use = area.usage(w);
    if (use.support >= 4 && use.eligible >= 10 && use.share >= 0.15) found.push({ id: w.id, usage: use });
  }
  return found.sort((a, b) => b.usage.share - a.usage.share || a.id.localeCompare(b.id)).slice(0, LATEST_CAP);
}

/** At most this many unfetched papers are fetched to be judged, in one OpenAlex call. */
export const PENDING_CAP = 100;
const PENDING_EACH = 40;

/**
 * Papers the counts point at that the run has not fetched, so their citations and dates are
 * unknown: the most co-cited, then the most cited by the recent area.
 */
export function pending(seeds: Work[], pool: Work[], lists: number, counts: Map<string, number>, area: AreaIndex): string[] {
  const have = new Set([...seeds, ...pool].map((w) => w.openalex).filter(Boolean));
  const min = foundationThreshold(lists);
  const backward = lists >= 3
    ? [...counts].filter(([id, k]) => k >= min && !have.has(id)).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, PENDING_EACH).map(([id]) => id)
    : [];
  const forward = [...area.supports()].filter(([id, k]) => k >= 3 && !have.has(id)).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, PENDING_EACH).map(([id]) => id);
  return [...new Set([...backward, ...forward])].slice(0, PENDING_CAP);
}

export interface Structure {
  lists: number;
  area: string[];
  checks: Map<string, AreaCheck>;
  recent: number;
  foundations: Map<string, Foundation>;
  latest: Map<string, Latest>;
  followups: Map<string, Followup>;
  /** How many papers citing a seed pass the influence gate and the same-area check (up to the cap). */
  passing: number;
  pending: string[];
}

/** `widened`: ids of papers a widening task found, which may be follow-ups by the widening bars. */
export function analyze(seeds: Work[], pool: Work[], at = Date.now(), widened: Set<string> = new Set()): Structure {
  const lists = backwardLists(seeds, pool);
  const counts = backwardCounts(lists, seeds);
  const citations = new Map(pool.flatMap((w) => (w.openalex ? [[w.openalex, w.citations] as const] : [])));
  const area = areaTargets(seeds, lists, counts, (id) => specificity(citations.get(id)));
  const set = new Set(area);
  const checks = new Map(pool.map((w) => [w.id, areaCheck(w, seeds, set)]));
  const recent = new AreaIndex(recentArea(seeds, pool, checks, at), at);
  const found = foundations(seeds, pool, lists.length, counts, recent, at);
  const follow = followups(seeds, pool, checks, widened, at);
  // A follow-up the area already builds on stays a follow-up, rather than appearing twice.
  const newest = latest(seeds, pool, recent, new Set([...found, ...follow].map((f) => f.id)), at);
  // Foundations and latest papers are what the field cites, not papers that must cite the field.
  for (const { id } of [...found, ...newest]) checks.set(id, { ...checks.get(id)!, checked: false });
  return {
    lists: lists.length,
    area,
    checks,
    recent: recent.size,
    foundations: new Map(found.map((f) => [f.id, f])),
    latest: new Map(newest.map((l) => [l.id, l])),
    followups: new Map(follow.map((f) => [f.id, f])),
    passing: follow.filter((f) => f.route === "seed").length,
    pending: pending(seeds, pool, lists.length, counts, recent),
  };
}
