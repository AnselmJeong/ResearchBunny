import { normalizeDoi } from "./domain";
import type { ShelfSortJob } from "./shelf";
import type { Work } from "./types";

// 출판본 확인: papers kept as an arXiv/bioRxiv/… preprint whose journal or
// conference version has appeared, and what replacing one does.

/** Preprint servers by DOI. bioRxiv shares 10.1101 with Cold Spring Harbor's journals, whose DOIs carry letters (`10.1101/gad.…`). */
const PREPRINT_DOI = /^10\.(?:48550\/arxiv\.|1101\/(?:\d{4}\.\d{2}\.\d{2}\.)?\d{5,8}(?:v\d+)?$|64898\/|31234\/|31219\/|31222\/|31235\/|21203\/rs\.|2139\/ssrn\.|20944\/preprints|26434\/chemrxiv|36227\/techrxiv|22541\/au\.)/;
const PREPRINT_VENUE = /\b(?:arxiv|biorxiv|medrxiv|psyarxiv|chemrxiv|techrxiv|socarxiv|metaarxiv|osf preprints|research square|ssrn|preprints\.org|authorea)\b|^corr$/i;
const PREPRINT_HOST = /(?:^|\.)(?:arxiv\.org|biorxiv\.org|medrxiv\.org|osf\.io|psyarxiv\.com|researchsquare\.com|ssrn\.com|preprints\.org|chemrxiv\.org|techrxiv\.org|authorea\.com)$/i;

export const isPreprintDoi = (doi: string | null | undefined) => !!doi && PREPRINT_DOI.test(doi);
export const isPreprintVenue = (venue: string | null | undefined) => !!venue && PREPRINT_VENUE.test(venue);
export function isPreprintUrl(url: string | null | undefined): boolean {
  try {
    return !!url && PREPRINT_HOST.test(new URL(url).hostname);
  } catch {
    return false;
  }
}
/** The same preprint in any version: bioRxiv `…v2`, PsyArXiv `…_v1`, Research Square `…/v1`. */
export const preprintBase = (doi: string) => doi.replace(/(?:v|_v|\/v)\d+$/, "");
/**
 * The record describes the preprint, not a published version. A conference paper
 * may keep its arXiv DOI (NeurIPS and ICML register none), so the DOI alone does not decide.
 */
export function isPreprintRecord(work: Pick<Work, "type" | "doi" | "venue">): boolean {
  if (isPreprintVenue(work.venue)) return true;
  if (!work.venue && isPreprintDoi(work.doi)) return true;
  return work.type === "preprint" && (!work.venue || !work.doi || isPreprintDoi(work.doi));
}
/** The record without its preprint copies, so looking for the published PDF does not fetch the preprint again. */
export function withoutPreprintCopies(work: Work): Work {
  type Place = { pdf_url?: string | null; landing_page_url?: string | null; version?: string | null } | null;
  const raw = work.raw as { locations?: Place[]; best_oa_location?: Place };
  const kept = (place: Place | undefined) => !!place && place.version !== "submittedVersion" && !isPreprintUrl(place.pdf_url) && !isPreprintUrl(place.landing_page_url);
  return {
    ...work,
    doi: isPreprintDoi(work.doi) ? null : work.doi,
    url: isPreprintUrl(work.url) || isPreprintDoi(normalizeDoi(work.url)) ? null : work.url,
    oaUrl: isPreprintUrl(work.oaUrl) || isPreprintDoi(normalizeDoi(work.oaUrl)) ? null : work.oaUrl,
    raw: { ...work.raw, locations: (Array.isArray(raw?.locations) ? raw.locations : []).filter(kept), best_oa_location: kept(raw?.best_oa_location) ? raw.best_oa_location : null },
  };
}
/** Marks preprint servers print on page 1. */
export const preprintStamp = (text: string) =>
  /\barxiv:\s*(?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z]{2})?\/\d{7})(?:v\d+)?\s*\[[a-z-]+(?:\.[a-z-]+)?\]/i.test(text) ||
  /\b(?:bio|med)rxiv preprint\b|not certified by peer review|preprint not peer reviewed/i.test(text);

/** Where a record came from before it was replaced, kept in `raw.preprint`. */
export interface PreprintOrigin {
  title: string;
  venue: string;
  year: number | null;
  doi: string | null;
  at: string;
}
export function preprintOrigin(work: Pick<Work, "raw">): PreprintOrigin | null {
  const origin = work.raw?.preprint as PreprintOrigin | undefined;
  return origin && typeof origin === "object" ? { ...origin, doi: normalizeDoi(origin.doi) } : null;
}

export interface PublishedRecord {
  title: string;
  authors: string[];
  year: number | null;
  venue: string;
  doi: string | null;
}
export interface PublishedItem {
  workId: string;
  /** `pdf`: the record is the published one already; only the PDF is still the preprint. */
  kind: "record" | "pdf";
  /** `linked`: a database names the published version. `title`: found by title and authors, so the person decides. */
  how: "linked" | "title";
  similarity: number;
  now: PublishedRecord;
  next: PublishedRecord;
  titleChanged: boolean;
  /** `fetch`: a preprint PDF is kept and the published one must be downloaded; `have`: it is on the shelf already; `none`: no PDF. */
  pdf: "fetch" | "have" | "none";
  /** An open copy of the published PDF is known. */
  open: boolean;
  /** Shelf folder of the preprint PDF. */
  folder: string | null;
  /** The published version is a separate record, merged with this one on approval. */
  other: { title: string; folder: string | null } | null;
  /** When the published PDF could not be obtained before. */
  tried?: string;
}
export interface PublishedJob extends ShelfSortJob {
  phase: "check" | "replace";
}
/** A replacement that was made. */
export interface PublishedSwap {
  id: string;
  workId: string;
  at: string;
  from: PublishedRecord;
  to: PublishedRecord;
  /** `replaced`: published PDF in, preprint PDF in `_duplicated`; `kept`: still the preprint PDF; `none`: no PDF. */
  pdf: "replaced" | "kept" | "none";
  merged: boolean;
  /** The preprint PDF is still to be moved to `_duplicated`. */
  waiting: boolean;
  note?: string;
}
export interface PublishedView {
  job: PublishedJob;
  checkedAt: string | null;
  /** Preprints looked up in the last check, and those no service answered for. */
  checked: number;
  failed: number;
  items: PublishedItem[];
  /** Papers the person chose to leave as they are. */
  hidden: number;
  swaps: PublishedSwap[];
  shelf: boolean;
  /** The app's Chrome has been opened to log in. */
  chromeReady: boolean;
  sciHub: boolean;
}
export interface PublishedUndoResult {
  /** What could not be put back, in the person's words. */
  notes: string[];
}
