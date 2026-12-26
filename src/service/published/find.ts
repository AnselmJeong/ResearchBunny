import type { ShelfResolver } from "../shelf/resolver";
import type { FetchLike } from "../search/web-search";
import { AppError, type Work } from "../../shared/types";
import { doiPath, normalizeDoi, safeWebUrl, titleSimilarity } from "../../shared/domain";
import { authorMatches, familyName } from "../../shared/shelf";
import { isPreprintDoi, isPreprintUrl, isPreprintVenue, preprintBase } from "../../shared/published";

// Which preprints have appeared in a journal or proceedings. OpenAlex usually merges
// both into one work and says so in `locations`; bioRxiv and Crossref name the
// published DOI for some it does not; a title search covers the rest and is only a hint.

export interface PreprintQuery {
  workId: string;
  title: string;
  authors: string[];
  year: number | null;
  venue: string;
  openalex: string | null;
  /** Preprint DOIs of the record and its PDFs. */
  dois: string[];
}
export interface Published {
  work: Work;
  how: "linked" | "title";
  similarity: number;
  open: boolean;
}
type Location = {
  source?: { id?: string | null; display_name?: string | null; type?: string | null; host_organization_name?: string | null } | null;
  doi?: string | null; version?: string | null; is_oa?: boolean | null; pdf_url?: string | null; landing_page_url?: string | null;
};
const VENUES = new Set(["journal", "conference", "book series"]);
const PARALLEL = 3;
/** A title search result this unlike the preprint's title is another paper. */
const MIN_SIMILARITY = 0.75;
/** Years a published version may follow its preprint. */
const LATEST = 8;
/** Notices and replies that repeat a paper's title are not its published version. */
const isCorrection = (title: string) =>
  /^\W*(?:(?:author|publisher)(?:'s|’s)? correction|correction|corrigend(?:um|a)|errat(?:um|a)|retract(?:ion|ed)|expression of concern|repl(?:y|ies) to|response to|comment(?:ary)? on|review (?:for|of))\b/i.test(title);

const locationDoi = (l: Location): string | null => normalizeDoi(l.doi) ?? (/doi\.org\//i.test(l.landing_page_url ?? "") ? normalizeDoi(l.landing_page_url) : null);
const isPreprintLocation = (l: Location) =>
  l.version === "submittedVersion" || isPreprintVenue(l.source?.display_name) || isPreprintDoi(locationDoi(l)) || isPreprintUrl(l.pdf_url) || isPreprintUrl(l.landing_page_url);

/**
 * The published version an OpenAlex work describes, or null while it is only a preprint.
 * The top DOI may still be arXiv's, and a university repository also claims
 * `publishedVersion`, so only a journal or proceedings location counts. Preprint
 * addresses are left out of the record: later downloads must not fetch them again.
 */
export function publishedVersion(work: Work): { work: Work; open: boolean; primary: boolean } | null {
  const raw = work.raw as { locations?: Location[]; best_oa_location?: Location | null; primary_location?: Location | null; id?: unknown; ids?: unknown; type?: unknown; is_retracted?: unknown };
  const locations = (Array.isArray(raw.locations) ? raw.locations : []).filter(Boolean);
  const at = locations.find((l) => VENUES.has(l.source?.type ?? "") && !isPreprintLocation(l));
  if (!at) return null;
  const kept = locations.filter((l) => !isPreprintLocation(l)).slice(0, 8)
    .map((l) => ({ pdf_url: l.pdf_url ?? null, landing_page_url: l.landing_page_url ?? null, is_oa: l.is_oa ?? null, version: l.version ?? null }));
  const pdf = kept.find((l) => l.pdf_url && l.is_oa !== false);
  const doi = locationDoi(at) ?? (isPreprintDoi(work.doi) ? null : work.doi);
  return {
    work: {
      ...work,
      doi,
      type: work.type === "preprint" ? "article" : work.type,
      venue: at.source?.display_name || work.venue,
      publisher: at.source?.host_organization_name || work.publisher,
      url: safeWebUrl(at.landing_page_url ?? null) || (doi ? `https://doi.org/${doi}` : work.url),
      oaUrl: safeWebUrl(pdf?.pdf_url ?? null),
      raw: { id: raw.id, ids: raw.ids, type: raw.type, is_retracted: raw.is_retracted, best_oa_location: pdf ?? null, locations: kept, ...(work.raw.abstractSource ? { abstractSource: work.raw.abstractSource } : {}) },
    },
    open: !!pdf,
    primary: raw.primary_location?.source?.id === at.source?.id,
  };
}
export const sharedAuthors = (a: string[], b: string[]) => {
  const names = a.map(familyName).filter(Boolean);
  return names.length ? names.filter((name) => b.some((other) => authorMatches(name, other))).length / names.length : 0;
};

export class PublishedFinder {
  constructor(private resolver: ShelfResolver, private onCall: () => void, private fetcher: FetchLike = fetch) {}

  private async json(url: string, signal: AbortSignal): Promise<any> {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      const response = await this.fetcher(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]) }).catch((error) => {
        signal.throwIfAborted();
        if (attempt) throw error;
        return null;
      });
      if (response?.ok) return response.json();
      if (response?.status === 404) return null;
      if (attempt || (response && response.status !== 429 && response.status < 500)) throw new AppError("PROVIDER", `응답 오류 (${response?.status})`, true);
      await new Promise((resolve) => setTimeout(resolve, response?.status === 429 ? 5000 : 1000));
    }
  }
  /** bioRxiv and medRxiv record the journal DOI of a preprint once they notice it. */
  private async fromServer(query: PreprintQuery, doi: string, signal: AbortSignal): Promise<string | null> {
    const servers = /medrxiv/i.test(query.venue) ? ["medrxiv", "biorxiv"] : ["biorxiv", "medrxiv"];
    for (const server of servers) {
      const data = await this.json(`https://api.biorxiv.org/details/${server}/${preprintBase(doi)}`, signal);
      const versions = Array.isArray(data?.collection) ? data.collection : [];
      if (versions.length) return normalizeDoi(versions.at(-1)?.published);
    }
    return null;
  }
  /** Research Square, PsyArXiv, SSRN and others register `is-preprint-of` with Crossref. */
  private async fromRelation(doi: string, signal: AbortSignal): Promise<string | null> {
    const data = await this.json(`https://api.crossref.org/works/${doiPath(doi)}`, signal);
    const linked = data?.message?.relation?.["is-preprint-of"];
    return (Array.isArray(linked) ? linked : []).map((r: { id?: unknown }) => normalizeDoi(r?.id)).find((d: string | null) => d && !isPreprintDoi(d)) ?? null;
  }
  /** Crossref needs no key and spends none of the OpenAlex budget kept for the person's searches. */
  private async fromTitle(query: PreprintQuery, signal: AbortSignal): Promise<{ doi: string; similarity: number } | null> {
    if (query.title.length < 20 || !query.authors.length) return null;
    const url = new URL("https://api.crossref.org/works");
    url.searchParams.set("query.bibliographic", `${query.title} ${familyName(query.authors[0])}`);
    url.searchParams.set("rows", "6");
    url.searchParams.set("select", "DOI,title,type,container-title,issued,author");
    const data = await this.json(url.href, signal);
    const items = (Array.isArray(data?.message?.items) ? data.message.items : []) as { DOI?: string; title?: string[]; type?: string; "container-title"?: string[]; issued?: { "date-parts"?: number[][] }; author?: { family?: string; given?: string }[] }[];
    return items.flatMap((item) => {
      const doi = normalizeDoi(item.DOI), title = String(item.title?.[0] ?? ""), venue = item["container-title"]?.[0], year = item.issued?.["date-parts"]?.[0]?.[0];
      if (!doi || !venue || isPreprintDoi(doi) || isPreprintVenue(venue) || !["journal-article", "proceedings-article", "book-chapter"].includes(item.type ?? "")) return [];
      if (isCorrection(title) && !isCorrection(query.title)) return [];
      if (query.year && year && (year < query.year - 1 || year > query.year + LATEST)) return [];
      const similarity = titleSimilarity(title, query.title);
      const authors = (item.author ?? []).map((a) => [a.given, a.family].filter(Boolean).join(" "));
      // The first author must be among them: two groups may share a title and a co-author.
      return similarity >= MIN_SIMILARITY && sharedAuthors(query.authors.slice(0, 1), authors) === 1 && sharedAuthors(query.authors, authors) >= 0.5 ? [{ doi, similarity }] : [];
    }).sort((a, b) => b.similarity - a.similarity)[0] ?? null;
  }

  /** Published versions by work id. `failed` counts papers no service could answer for. */
  async find(queries: PreprintQuery[], signal: AbortSignal, progress: (done: number) => void): Promise<{ found: Map<string, Published>; failed: number }> {
    const found = new Map<string, Published>();
    // One request covers 50 papers, so every preprint goes through OpenAlex first.
    const byDoi = await this.resolver.byDoi(queries.flatMap((q) => q.dois.flatMap((d) => [d, preprintBase(d)])), signal, this.onCall);
    const byId = await this.resolver.byId(queries.map((q) => q.openalex).filter((id): id is string => !!id), signal, this.onCall);
    const settle = async (query: PreprintQuery, work: Work, how: Published["how"], similarity: number, doi?: string) => {
      const published = publishedVersion(work);
      let record = published?.work ?? null;
      const known = doi ?? record?.doi ?? null;
      // The record's own year and pages may still be the preprint's: take the journal's registration.
      if (known && (!published?.primary || (doi && record?.doi !== doi))) {
        const csl = await this.resolver.doiRecord(known, signal).catch(() => { signal.throwIfAborted(); return null; });
        if (csl) record = record
          ? { ...record, doi: known, title: csl.title, authors: csl.authors.length ? csl.authors : record.authors, year: csl.year ?? record.year, venue: csl.venue || record.venue, volume: csl.volume, issue: csl.issue, pages: csl.pages, publisher: csl.publisher || record.publisher }
          : csl;
      }
      if (!record || isPreprintVenue(record.venue) || isPreprintDoi(record.doi)) return false;
      // A link to a paper with another title and other authors is a mistake in the source more often than a rewrite.
      const doubtful = titleSimilarity(record.title, query.title) < 0.3 && sharedAuthors(query.authors, record.authors) < 0.5;
      found.set(query.workId, { work: record, how: doubtful ? "title" : how, similarity: Math.round(similarity * 100) / 100, open: !!published?.open });
      return true;
    };
    const rest: PreprintQuery[] = [];
    for (const query of queries) {
      const works = [...query.dois.flatMap((d) => [byDoi.get(d), byDoi.get(preprintBase(d))]), query.openalex ? byId.get(query.openalex) : undefined];
      const work = works.find((w): w is Work => !!w && !!publishedVersion(w));
      if (!work || !(await settle(query, work, "linked", titleSimilarity(work.title, query.title)))) rest.push(query);
    }
    let done = queries.length - rest.length, failed = 0;
    progress(done);
    const dois = new Map<string, { doi: string; how: Published["how"]; similarity: number }>();
    const queue = [...rest];
    await Promise.all(Array.from({ length: PARALLEL }, async () => {
      for (let query = queue.shift(); query; query = queue.shift()) {
        try {
          const own = query.dois.find((d) => !d.startsWith("10.48550/"));
          let doi: string | null = null;
          if (own && /^10\.(?:1101|64898)\//.test(own)) doi = await this.fromServer(query, own, signal);
          if (!doi && own) doi = await this.fromRelation(own, signal);
          if (doi) dois.set(query.workId, { doi, how: "linked", similarity: 1 });
          else {
            const match = await this.fromTitle(query, signal);
            if (match) dois.set(query.workId, { ...match, how: "title" });
          }
        } catch {
          signal.throwIfAborted();
          failed++;
        }
        progress(++done);
      }
    }));
    const works = await this.resolver.byDoi([...dois.values()].map((d) => d.doi), signal, this.onCall);
    for (const query of rest) {
      const hit = dois.get(query.workId);
      if (!hit) continue;
      const work = works.get(hit.doi) ?? (await this.resolver.doiRecord(hit.doi, signal).catch(() => { signal.throwIfAborted(); return null; }));
      if (work) await settle(query, work, hit.how, hit.similarity, hit.doi);
      else failed++;
    }
    await this.resolver.abstracts([...found.values()].map((f) => f.work).filter((w) => !w.abstract), signal);
    return { found, failed };
  }
}
