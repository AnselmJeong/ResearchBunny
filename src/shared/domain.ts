import type { Work, WorkView, Filters, Evidence } from "./types";
import { now, STRUCTURE_ROLES } from "./types";
import { CHARACTER_TYPES, CONTRIBUTIONS, RECOMMENDATION_NAMES, type CharacterType, type Contribution } from "./screening";
export function normalizeDoi(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let doi = value
    .trim()
    // A DOI copied out of BibTeX carries TeX escapes: `10.1007/978-3-030-1\_7`, `{10.1000/x}`.
    .replace(/\\textunderscore(?:\{\})?/g, "_")
    .replace(/[{}]/g, "")
    .replace(/\\([_%&#$~])/g, "$1")
    .replace(/^(?:https?:\/\/)?(?:dx\.|www\.)?doi\.org\//i, "")
    .replace(/^doi:\s*/i, "")
    .replace(/^(10\.\d{4,9})%2f/i, "$1/")
    .replace(/[.,;]+$/, "")
    .toLowerCase();
  // A closing bracket belongs to the sentence around the DOI unless the DOI opened it.
  while (doi.endsWith(")") && doi.split("(").length < doi.split(")").length)
    doi = doi.slice(0, -1).replace(/[.,;]+$/, "");
  return /^10\.\d{4,9}\/\S+$/.test(doi) ? doi : null;
}
/** A DOI as a URL path: `#`, `?` and `%` inside old SICI-style DOIs must not end the path. */
export const doiPath = (doi: string) =>
  doi.split("/").map(encodeURIComponent).join("/");
const ARXIV_ID = String.raw`(\d{4}\.\d{4,5}|[a-z]+(?:-[a-z]+)?(?:\.[a-z]{2})?\/\d{7})(?!\d)`;
/** Drop an old-style subject class (`math.GT/0309136` → `math/0309136`); new ids must start with YYMM. */
function arxivId(raw: string): string | null {
  const id = raw.toLowerCase().replace(/^([a-z-]+)\.[a-z]{2}\//, "$1/");
  const month = /^\d{2}(\d{2})\./.exec(id)?.[1];
  return month && (+month < 1 || +month > 12) ? null : id;
}
/** `arXiv:2610.27099v1`, `2610.27099`, an arxiv.org link or `hep-th/9901001`, without the version. */
export function normalizeArxiv(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = value.trim().match(new RegExp(String.raw`^(?:arxiv:\s*|(?:https?:\/\/)?(?:www\.|export\.)?arxiv\.org\/(?:abs|pdf)\/)?${ARXIV_ID}(?:v\d+)?(?:\.pdf)?\/?$`, "i"));
  return match ? arxivId(match[1]) : null;
}
/** arXiv registers a DataCite DOI for every paper, the pre-2022 ones included. */
export const arxivDoi = (id: string) => `10.48550/arxiv.${id}`;
/** DOIs of arXiv ids printed in PDF text: the page-1 stamp `arXiv:2610.27099v1 [cs.LG] …` or an arxiv.org link. */
export function arxivDoisIn(text: string): string[] {
  const ids = [...text.matchAll(new RegExp(String.raw`(?:\barxiv:\s*|arxiv\.org\/(?:abs|pdf)\/)${ARXIV_ID}`, "gi"))]
    .map((m) => arxivId(m[1]))
    .filter((id): id is string => !!id);
  return [...new Set(ids)].map(arxivDoi);
}
/** True when a link only resolves `doi`; OpenAlex often reports the DOI link as the landing page. */
export function isDoiLink(url: string | null | undefined, doi: string | null | undefined): boolean {
  if (!url || !doi) return false;
  let value = url;
  try {
    value = decodeURIComponent(url);
  } catch {
    // keep the raw link
  }
  const target = normalizeDoi(doi);
  return !!target && normalizeDoi(value) === target;
}
export function normalizePmid(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = value.trim().match(/^(?:pmid:\s*|https?:\/\/pubmed\.ncbi\.nlm\.nih\.gov\/)?([1-9]\d*)\/?$/i);
  return match?.[1] ?? null;
}
export function pmidOf(work: Work): string | null {
  const ids = work.raw?.ids;
  return normalizePmid(work.pmid) ?? normalizePmid(
    ids && typeof ids === "object" && "pmid" in ids ? ids.pmid : null,
  );
}
export function normalizeOpenAlex(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = value.trim().match(/^(?:https?:\/\/openalex\.org\/)?(W\d+)$/i);
  return match ? match[1].toUpperCase() : null;
}
/** Provider similarity has no citation direction and is kept out of citation_edges. */
export function similarityEdges(
  works: Work[],
): { source: string; target: string }[] {
  const ids = new Map(
    works.filter((w) => w.openalex).map((w) => [w.openalex!, w.id]),
  );
  const pairs = new Map<string, { source: string; target: string }>();
  for (const work of works)
    for (const related of work.related) {
      const target = ids.get(related);
      if (!target || target === work.id) continue;
      const [a, b] = [work.id, target].sort();
      pairs.set(`${a}:${b}`, { source: a, target: b });
    }
  return [...pairs.values()];
}
export function restoreAbstract(index: unknown): string | null {
  if (!index || typeof index !== "object" || Array.isArray(index)) return null;
  const words = new Map<number, string>();
  for (const [word, positions] of Object.entries(index)) {
    if (!Array.isArray(positions)) return null;
    for (const p of positions) {
      if (!Number.isInteger(p) || p < 0 || p > 50000 || words.has(p))
        return null;
      words.set(p, word);
    }
  }
  return words.size
    ? [...words.entries()]
        .sort((a, b) => a[0] - b[0])
        .map((x) => x[1])
        .join(" ")
    : null;
}
const STOP = new Set(
  "a an the of on in and or for to with from by is are as at that this we our study using new".split(
    " ",
  ),
);
export function tokens(text: string): string[] {
  return (
    text
      .normalize("NFKC")
      .toLowerCase()
      .match(/[\p{L}\p{N}]{2,}/gu) || []
  ).filter((t) => !STOP.has(t));
}
/** Lower case without accents, so "menard" finds "Ménard"; NFC puts Hangul syllables back together. */
const fold = (text: string) =>
  text.normalize("NFKD").replace(/\p{M}/gu, "").normalize("NFC").toLowerCase();
/** A test that every word of the query appears in a text, in any order, or null for a blank query. */
export function wordMatcher(query: string): ((text: string) => boolean) | null {
  const words = fold(query)
    .split(/\s+/)
    .map((word) => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""))
    .filter(Boolean);
  if (!words.length) return null;
  return (text) => {
    const folded = fold(text);
    return words.every((word) => folded.includes(word));
  };
}
/** Seed search queries, trimmed, de-duplicated and capped whether the model or the user wrote them. */
export function cleanQueries(queries: string[]): string[] {
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const raw of queries) {
    const query = raw.replace(/\s+/g, " ").trim();
    if (!query || seen.has(query.toLowerCase())) continue;
    seen.add(query.toLowerCase());
    kept.push(query);
  }
  return kept.slice(0, 5);
}
export function titleSimilarity(a: string, b: string): number {
  const x = new Set(tokens(a)),
    y = new Set(tokens(b));
  const union = new Set([...x, ...y]);
  return union.size ? [...x].filter((t) => y.has(t)).length / union.size : 0;
}
export function blankWork(input: Partial<Work> = {}): Work {
  return {
    id: crypto.randomUUID(),
    openalex: null,
    doi: null,
    pmid: null,
    title: "제목 미확인",
    authors: [],
    year: null,
    type: "article",
    venue: "",
    abstract: null,
    citations: null,
    topics: [],
    references: null,
    related: [],
    url: null,
    oaUrl: null,
    retracted: false,
    volume: "",
    issue: "",
    pages: "",
    publisher: "",
    citekey: "",
    source: "manual",
    fetchedAt: now(),
    raw: {},
    edits: {},
    ...input,
  };
}
/** Words that open a surname: "Ludwig van Beethoven" has the surname "van Beethoven". */
export const PARTICLES = new Set(["van", "von", "de", "der", "den", "da", "di", "del", "della", "du", "le", "la", "dos", "das", "ter", "ten", "bin", "al"]);
/** Leading title words a citekey passes over, so "The entropic brain" keys on "Entropic". */
const KEY_SKIP = new Set("a an the of on in to for and from with toward towards".split(" "));
/**
 * The citekey a new work starts with: surname, year and first title word, as
 * "CarhartHarris2014Entropic". The surname is the part before a comma
 * ("Carhart-Harris, Robin"), otherwise the last word with the particles before
 * it, written as they are ("Ludwig van Beethoven" → "vanBeethoven"). The first
 * word is always a given name, so "Di Wu" keys on "Wu".
 */
export function citekeyFor(work: Pick<Work, "authors" | "year" | "title">): string {
  const name = (work.authors[0] || "Anon").trim();
  const parts = name.split(/\s+/).filter((p) => !/^(?:jr|sr|ii|iii|iv)\.?$/i.test(p));
  let start = parts.length - 1;
  while (start > 1 && PARTICLES.has(parts[start - 1].toLowerCase())) start--;
  const family = name.includes(",") ? name.split(",")[0] : parts.slice(start).join("");
  const words = work.title.match(/[A-Za-z]{3,}/g) || [];
  const word = words.find((w) => !KEY_SKIP.has(w.toLowerCase())) || words[0];
  return `${family.replace(/[^\p{L}\p{N}]/gu, "") || "Work"}${work.year || "nd"}${word ? word[0].toUpperCase() + word.slice(1) : "Paper"}`;
}
export function relatedness(
  candidates: Work[],
  anchors: Work[],
  question: string,
): Map<string, { score: number | null; seedIds: string[]; deferred: boolean }> {
  const asked = tokens(question),
    anchorTokens = anchors.map((w) => tokens(`${w.title} ${w.abstract || ""}`));
  const docs = [
    ...candidates.map((w) => tokens(`${w.title} ${w.abstract || ""}`)),
    ...anchorTokens,
  ];
  const queries = [asked, ...anchorTokens].filter((t) => t.length);
  const all = [...docs, ...queries],
    df = new Map<string, number>();
  for (const doc of all)
    for (const t of new Set(doc)) df.set(t, (df.get(t) || 0) + 1);
  const vector = (doc: string[]) => {
    const counts = new Map<string, number>();
    for (const t of doc) counts.set(t, (counts.get(t) || 0) + 1);
    for (const [t, n] of counts)
      counts.set(
        t,
        (1 + Math.log(n)) * Math.log(1 + all.length / (df.get(t) || 1)),
      );
    return counts;
  };
  const squares = (v: Map<string, number>) => {
    let sum = 0;
    for (const x of v.values()) sum += x * x;
    return sum;
  };
  // Each query's norm is summed once, not once per candidate; whole archives and shelf folders are scored too.
  const cosine = (a: Map<string, number>, aa: number, b: Map<string, number>, bb: number) => {
    let dot = 0;
    for (const [t, v] of a) dot += v * (b.get(t) || 0);
    return aa && bb ? dot / Math.sqrt(aa * bb) : 0;
  };
  const qv = vector(asked),
    qNorm = squares(qv),
    av = anchorTokens.map(vector),
    anchorNorms = av.map(squares);
  return new Map(
    candidates.map((w, i) => {
      const v = vector(docs[i]),
        vv = squares(v);
      // An anchor is a query too, so one cosine per anchor serves both the score and its seed links.
      const toAnchors = av.map((a, j) => cosine(v, vv, a, anchorNorms[j]));
      const text = Math.max(0, cosine(v, vv, qv, qNorm), ...toAnchors);
      const wt = new Set(w.topics.map((t) => t.id));
      const topic = Math.max(
        0,
        ...anchors.map((s) =>
          s.topics.length
            ? s.topics.filter((t) => wt.has(t.id)).length / s.topics.length
            : 0,
        ),
      );
      const score =
        queries.length || anchors.length ? Math.max(text, topic * 0.65) : null;
      return [
        w.id,
        {
          score,
          seedIds: anchors
            .filter(
              (a, j) =>
                toAnchors[j] > 0.1 || a.topics.some((t) => wt.has(t.id)),
            )
            .map((a) => a.id),
          deferred: !w.abstract && (!score || score < 0.15),
        },
      ];
    }),
  );
}
const filterTerms = (value: string) =>
  value.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
/** The conditions a filter sets, in words; 조건 반전 (NOT) flips these and nothing else. */
export function filterConditions(filters: Filters): string[] {
  const conditions: string[] = [];
  if (filters.relevance)
    conditions.push(`초기 관심 관련성(${{ strict: "엄격", balanced: "균형", broad: "넓게" }[filters.strictness]})`);
  if (filters.minCitations > 0) conditions.push(`피인용 ${filters.minCitations}회 이상`);
  const { yearFrom: from, yearTo: to } = filters;
  if (from !== null || to !== null)
    conditions.push(from !== null && to !== null ? `${from}–${to}년` : from !== null ? `${from}년부터` : `${to}년까지`);
  if (!filters.unknownYear) conditions.push("연도 있는 문헌");
  if (filters.types.length) conditions.push(`유형 ${filters.types.join(", ")}`);
  const include = filterTerms(filters.include), exclude = filterTerms(filters.exclude);
  if (include.length) conditions.push(`포함어 ${include.join(", ")}`);
  if (exclude.length) conditions.push(`제외어 ${exclude.join(", ")}`);
  if (filters.minShared !== 2) conditions.push(`공통 연결 ${filters.minShared} 이상`);
  if (filters.hasAbstract) conditions.push("초록 있음");
  if (filters.hasPdf) conditions.push("보관 PDF");
  if (filters.openAccess) conditions.push("OA 링크");
  if (filters.shelf === "hide") conditions.push("서고에 없는 논문");
  if (filters.shelf === "only") conditions.push("서고에 있는 논문");
  if (filters.screen?.length)
    conditions.push(`AI ${filters.screen.map((r) => (r === "none" ? "미심사" : RECOMMENDATION_NAMES[r])).join("·")}`);
  if (filters.role?.length) conditions.push(filters.role.includes("fits") ? "목적 역할 있음" : "목적 역할 없음");
  if (filters.structure?.length) conditions.push(filters.structure.map((r) => STRUCTURE_ROLES[r]).join("·"));
  if (filters.character?.length)
    conditions.push(`성격 ${filters.character.map((c) => (c in CHARACTER_TYPES ? CHARACTER_TYPES[c as CharacterType] : CONTRIBUTIONS[c as Contribution].label)).join("·")}`);
  return conditions;
}
/** Why a paper fails the filter's conditions. */
export function conditionReasons(
  w: WorkView,
  filters: Filters,
  evidence?: Evidence,
): string[] {
  const reasons: string[] = [];
  const text = `${w.title} ${w.abstract || ""}`.toLocaleLowerCase();
  if (
    filters.minCitations > 0 &&
    (w.citations === null || w.citations < filters.minCitations)
  )
    reasons.push(w.citations === null ? "피인용수 미상" : "최소 피인용수 미달");
  if (w.year === null && !filters.unknownYear) reasons.push("연도 미상");
  if (
    w.year !== null &&
    ((filters.yearFrom !== null && w.year < filters.yearFrom) ||
      (filters.yearTo !== null && w.year > filters.yearTo))
  )
    reasons.push("출판 기간 밖");
  if (filters.types.length && !filters.types.includes(w.type))
    reasons.push("문헌 유형");
  for (const term of filterTerms(filters.include))
    if (!text.includes(term)) reasons.push(`포함어 없음: ${term}`);
  for (const term of filterTerms(filters.exclude))
    if (text.includes(term)) reasons.push(`제외어: ${term}`);
  if (filters.hasAbstract && !w.abstract) reasons.push("초록 없음");
  if (filters.hasPdf && !w.attachmentCount) reasons.push("보관 PDF 없음");
  if (filters.openAccess && !w.oaUrl) reasons.push("OA 링크 없음");
  if (filters.shelf === "hide" && w.shelf?.match === "identity")
    reasons.push("서고 보유");
  if (filters.shelf === "only" && w.shelf?.match !== "identity")
    reasons.push("서고에 없음");
  if (filters.screen?.length && !filters.screen.includes(w.screen?.recommendation ?? "none"))
    reasons.push(w.screen ? `AI ${RECOMMENDATION_NAMES[w.screen.recommendation]}` : "AI 미심사");
  if (filters.role?.length) {
    const fits = w.screen?.role.fits;
    const role = fits === true ? "fits" : fits === false ? "none" : null;
    if (!role || !filters.role.includes(role)) reasons.push(role ? "목적 역할 불일치" : "목적 역할 미판정");
  }
  if (filters.structure?.length) {
    const role = evidence?.structure?.role;
    if (!role || !filters.structure.includes(role)) reasons.push(role ? "탐색 역할 불일치" : "탐색 역할 없음");
  }
  if (filters.character?.length && !filters.character.some((c) => (c in CHARACTER_TYPES ? w.character?.type === c : w.character?.contributions.includes(c as Contribution))))
    reasons.push("논문 성격 불일치");
  if (
    filters.relevance &&
    evidence?.score !== null &&
    evidence?.score !== undefined &&
    !evidence.deferred &&
    evidence.score <
      { strict: 0.18, balanced: 0.075, broad: 0.015 }[filters.strictness]
  )
    reasons.push("초기 관심과 낮은 관련성");
  // A paper citing none of the seeds' common references is from another field unless its text says otherwise.
  if (
    filters.relevance &&
    filters.strictness !== "broad" &&
    evidence?.structure?.checked &&
    !evidence.structure.coupling &&
    (evidence.score ?? 0) < 0.18
  )
    reasons.push("출발 문헌 분야 밖");
  if (
    evidence?.relation.startsWith("common") &&
    evidence.seedIds.length < filters.minShared
  )
    reasons.push("공통 연결수 미달");
  return reasons;
}
/** Why the view leaves a paper out whatever the conditions say: the reading tab and the 숨김 options. */
export function viewReasons(w: WorkView, filters: Filters): string[] {
  const reasons: string[] = [];
  if (filters.reading && w.state.reading !== filters.reading)
    reasons.push("읽기 상태 불일치");
  if (filters.hideSaved && w.state.screening === "included")
    reasons.push("이미 저장됨");
  if (filters.hideExcluded && w.state.screening === "excluded")
    reasons.push("사용자 제외");
  if (filters.hideRetracted && w.retracted && w.state.screening !== "included")
    reasons.push("철회 표시");
  return reasons;
}
export function filterReasons(
  w: WorkView,
  filters: Filters,
  evidence?: Evidence,
): string[] {
  return [...conditionReasons(w, filters, evidence), ...viewReasons(w, filters)];
}
export function safeWebUrl(value: string | null): string | null {
  try {
    const url = new URL(value || "");
    return ["https:", "http:"].includes(url.protocol) &&
      !url.username &&
      !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
}
