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
  /** False when the check does not apply: a seed, a seed's own reference, or no reference list. */
  checked: boolean;
}

export function areaCheck(work: Work, seeds: Work[], area: Set<string>): AreaCheck {
  const refs = new Set(seeds.flatMap((s) => s.references || []));
  const exempt =
    !area.size ||
    work.references === null ||
    seeds.some((s) => s.id === work.id) ||
    // The seeds' authors chose their references; they are in the field by definition.
    (!!work.openalex && refs.has(work.openalex));
  const coupling = (work.references || []).filter((r) => area.has(r)).length;
  return { coupling, checked: !exempt };
}

export interface Structure {
  lists: number;
  area: string[];
  checks: Map<string, AreaCheck>;
}

export function analyze(seeds: Work[], pool: Work[]): Structure {
  const lists = backwardLists(seeds, pool);
  const counts = backwardCounts(lists, seeds);
  const citations = new Map(pool.flatMap((w) => (w.openalex ? [[w.openalex, w.citations] as const] : [])));
  const area = areaTargets(seeds, lists, counts, (id) => specificity(citations.get(id)));
  const set = new Set(area);
  return {
    lists: lists.length,
    area,
    checks: new Map(pool.map((w) => [w.id, areaCheck(w, seeds, set)])),
  };
}
