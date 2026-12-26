import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Library } from "../db/database";
import { mergeWorks, restoreMerge, type MergeRecord } from "../db/merge";
import type { PdfDownloads } from "../fulltext/jobs";
import type { RetrievedPdf } from "../fulltext/engine";
import { hashFile } from "../interchange/pdf";
import type { FetchLike } from "../search/web-search";
import type { FileRow, Shelf } from "../shelf/indexer";
import { parentRel } from "../shelf/scanner";
import { parseInfo, type ShelfSorter } from "../shelf/sorter";
import { PublishedFinder, sharedAuthors, type PreprintQuery, type Published } from "./find";
import { AppError, now, type AppEvent, type Attachment, type Work } from "../../shared/types";
import { normalizeDoi, titleSimilarity } from "../../shared/domain";
import { SHELF_DUPLICATED, titleKey } from "../../shared/shelf";
import {
  isPreprintDoi, isPreprintRecord, isPreprintUrl, preprintBase, preprintStamp, withoutPreprintCopies,
  type PublishedItem, type PublishedJob, type PublishedRecord, type PublishedSwap, type PublishedUndoResult, type PublishedView,
} from "../../shared/published";

// 출판본 확인: finds preprints of the shelf and the archives that have been published,
// and replaces the ones the person approves. The record keeps its id and citekey, so
// notes, tags, collections, chats and ScholarPen citations stay. A preprint PDF moves
// to `_duplicated` only after the published PDF is stored in its folder, and every
// replacement can be taken back.

const STATE_KEY = "published";
const JOB_KEY = "published:job";
const IGNORED_KEY = "published:ignored";
const TRIED_KEY = "published:tried";
const EVERY = 30 * 86400_000;
/** After a check that failed, wait this long before the next automatic one. */
const RETRY = 86400_000;
const TICK = 10 * 60_000;
const ITEM_MS = 5 * 60_000;
/** Replacements listed for undoing; older ones stay in the library. */
const SHOWN = 100;
/** BibTeX fields that described the preprint; the published record fills them again. */
const PREPRINT_FIELDS = /^(?:title|author|year|date|month|journal|journaltitle|booktitle|volume|number|issue|pages|doi|url|urldate|eprint|eprinttype|archiveprefix|primaryclass|howpublished|publisher|institution|issn|abstract|note|type)$/i;

type StoredItem = PublishedItem & { found: Work };
interface State {
  job: PublishedJob;
  checkedAt: string | null;
  /** Last automatic or manual attempt, successful or not. */
  triedAt: string | null;
  checked: number;
  failed: number;
  items: StoredItem[];
}
interface Target {
  kind: "record" | "pdf";
  work: Work;
  query: PreprintQuery;
}
type KeptFile = { row: FileRow; dois: string[] };
/** What undoing one replacement needs. */
interface Swap extends PublishedSwap {
  before: Work;
  /** Edits right after the replacement; later ones are kept when it is undone. */
  edits: Work["edits"];
  snapshot: string;
  identifiers: { provider: string; value: string }[];
  citations: string[];
  merge: { record: MergeRecord; state: string } | null;
  /** Preprint PDFs of the shelf, as indexed; `movedTo` is set once they are in `_duplicated`. */
  removed: { row: FileRow; attachments: Attachment[]; movedTo?: string }[];
  /** Preprint PDFs kept outside the shelf: unlinked, the files stay. */
  dropped: Attachment[];
  added: { attachmentId: string; fileId: string | null; fresh: boolean } | null;
}

const recordOf = (work: Work): PublishedRecord => ({ title: work.title, authors: work.authors.slice(0, 6), year: work.year, venue: work.venue, doi: work.doi });
const job = (phase: PublishedJob["phase"], status: PublishedJob["status"], message: string, done?: number, total?: number): PublishedJob =>
  ({ phase, status, message, ...(total ? { done, total } : {}), updatedAt: now() });
const emptyState = (): State => ({ job: job("check", "idle", ""), checkedAt: null, triedAt: null, checked: 0, failed: 0, items: [] });
const empty = (value: unknown) => value === null || value === undefined || value === "" || (Array.isArray(value) && !value.length);

/** The kept record with the published version's bibliography. Edits survive only where the published record says nothing. */
export function publishedRecord(old: Work, found: Work): Work {
  const next: Work = { ...old };
  for (const key of ["openalex", "doi", "pmid", "title", "authors", "year", "type", "venue", "abstract", "citations", "topics", "references", "related", "url", "publisher"] as const)
    if (!empty(found[key])) (next as unknown as Record<string, unknown>)[key] = found[key];
  // Absent here means absent in print: a volume or page range of the preprint must not stay.
  const { volume, issue, pages, oaUrl, retracted, source, fetchedAt } = found;
  const edits = Object.fromEntries(Object.entries(old.edits).filter(([key]) => empty(found[key as keyof Work])));
  return {
    ...next, volume, issue, pages, oaUrl, source, fetchedAt,
    retracted: retracted || old.retracted,
    raw: {
      ...found.raw,
      ...(found.abstract ? {} : old.raw?.abstractSource ? { abstractSource: old.raw.abstractSource } : {}),
      preprint: { title: old.title, venue: old.venue, year: old.year, doi: old.doi, at: now() },
    },
    bibFields: old.bibFields ? Object.fromEntries(Object.entries(old.bibFields).filter(([key]) => !PREPRINT_FIELDS.test(key))) : undefined,
    bibType: undefined,
    edits,
    ...edits,
    id: old.id,
    citekey: old.citekey,
  } as Work;
}

export class PublishedVersions {
  active: AbortController | null = null;
  private replacing = false;
  private timer?: ReturnType<typeof setInterval>;
  private first?: ReturnType<typeof setTimeout>;
  private finder: PublishedFinder;

  constructor(private deps: {
    db: Library;
    shelf: Shelf;
    sorter: ShelfSorter;
    downloads: PdfDownloads;
    emit: (event: AppEvent) => void;
    /** Another job that moves files or downloads is running. */
    busy: () => boolean;
    chromeReady: () => boolean;
    fetcher?: FetchLike;
  }) {
    this.finder = new PublishedFinder(deps.shelf.resolver, () => deps.db.usage("openalex", "published"), deps.fetcher);
    const saved = this.state();
    if (saved.job.status === "running")
      this.save({ ...saved, job: job(saved.job.phase, "failed", saved.job.phase === "check" ? "앱 종료로 확인이 중단되었습니다. 다시 확인하세요." : "앱 종료로 바꾸기가 중단되었습니다. 이미 바꾼 논문은 그대로이고, 남은 논문은 목록에 있습니다.") });
  }

  // ---- state ----
  private cached?: State;
  /** Only this class writes it, and every snapshot asks: read once. */
  private state(): State {
    return (this.cached ??= { ...emptyState(), ...this.deps.db.pref<State>(STATE_KEY), job: this.deps.db.pref<PublishedJob>(JOB_KEY) ?? emptyState().job });
  }
  private save(state: State) {
    this.cached = state;
    const { job: current, ...rest } = state;
    this.deps.db.pref(STATE_KEY, rest);
    this.deps.db.pref(JOB_KEY, current);
    this.deps.emit({ type: "shelf" });
  }
  /** Progress alone: the proposal, which holds whole records, is not written again. */
  private say(message: string, done?: number, total?: number) {
    const state = this.state();
    this.cached = { ...state, job: job(state.job.phase, "running", message, done, total) };
    this.deps.db.pref(JOB_KEY, this.cached.job);
    this.deps.emit({ type: "shelf" });
  }
  private map(key: string) {
    return this.deps.db.pref<Record<string, string>>(key) ?? {};
  }
  private swaps(limit?: number): Swap[] {
    return (this.deps.db.db.prepare(`SELECT data FROM published_swaps WHERE work_id IN (SELECT id FROM works) ORDER BY created_at DESC, rowid DESC${limit ? ` LIMIT ${limit}` : ""}`).all() as { data: string }[])
      .map((r) => JSON.parse(r.data) as Swap);
  }
  private saveSwap(swap: Swap) {
    this.deps.db.db.prepare("INSERT OR REPLACE INTO published_swaps VALUES(?,?,?,?)").run(swap.id, swap.workId, swap.at, JSON.stringify(swap));
  }
  /** Items whose paper is still in the library, with what happened to them since. */
  private items(state = this.state()): StoredItem[] {
    const ignored = this.map(IGNORED_KEY), tried = this.map(TRIED_KEY);
    const known = new Set((this.deps.db.db.prepare("SELECT id FROM works WHERE id IN (SELECT value FROM json_each(?))").all(JSON.stringify(state.items.map((i) => i.workId))) as { id: string }[]).map((r) => r.id));
    return state.items.filter((i) => known.has(i.workId) && !ignored[i.workId])
      .map((i) => ({ ...i, ...(i.kind === "pdf" && tried[i.workId] ? { tried: tried[i.workId] } : {}) }));
  }
  view(): PublishedView {
    const state = this.state();
    return {
      job: state.job, checkedAt: state.checkedAt, checked: state.checked, failed: state.failed,
      items: this.items(state).map(({ found: _, ...item }) => item),
      hidden: Object.keys(this.map(IGNORED_KEY)).length,
      swaps: this.swaps(SHOWN).map(({ id, workId, at, from, to, pdf, merged, waiting, note }) => ({ id, workId, at, from, to, pdf, merged, waiting, ...(note ? { note } : {}) })),
      shelf: !!this.deps.shelf.root(),
      chromeReady: this.deps.chromeReady(),
      sciHub: this.deps.downloads.sciHub().enabled,
    };
  }
  /** For the sidebar: published versions a database confirms and nobody has decided on. */
  summary() {
    return { count: this.items().filter((i) => i.kind === "record" && i.how === "linked").length, replacing: this.replacing };
  }
  /** Files are being downloaded or moved; a check alone holds nothing up. */
  busy() {
    return this.replacing;
  }

  // ---- monthly check ----
  start() {
    if (this.timer) return;
    this.first = setTimeout(() => void this.tick(), 3 * 60_000);
    this.timer = setInterval(() => void this.tick(), TICK);
    this.first.unref?.();
    this.timer.unref?.();
  }
  stop() {
    clearTimeout(this.first);
    clearInterval(this.timer);
    this.timer = undefined;
    this.cancel();
  }
  cancel() {
    this.active?.abort();
  }
  async tick(at = Date.now()) {
    if (this.active || this.deps.busy() || this.deps.shelf.active) return;
    await this.flush().catch(() => {});
    const { checkedAt, triedAt } = this.state();
    if (checkedAt && at - Date.parse(checkedAt) < EVERY) return;
    if (triedAt && at - Date.parse(triedAt) < RETRY) return;
    await this.run();
  }

  // ---- finding ----
  /** Preprint DOIs printed in a shelf PDF, unless it also carries the published DOI. */
  private isPreprintFile(file: KeptFile, published: string | null) {
    return file.dois.some(isPreprintDoi) && !(published && file.dois.includes(published));
  }
  private files(workIds?: string[]): Map<string, KeptFile[]> {
    const root = this.deps.shelf.root();
    const map = new Map<string, KeptFile[]>();
    if (!root) return map;
    const scope = workIds ? " AND work_id IN (SELECT value FROM json_each(?))" : "";
    for (const row of this.deps.db.db.prepare(`SELECT * FROM shelf_files WHERE root_id=? AND work_id IS NOT NULL AND status NOT IN ('missing','hidden','auxiliary')${scope} ORDER BY json_extract(info,'$.duplicateOf') IS NOT NULL, rel_path`)
      .all(...(workIds ? [root.id, JSON.stringify(workIds)] : [root.id])) as FileRow[]) {
      const dois = (parseInfo(row).dois ?? []).map(normalizeDoi).filter((d): d is string => !!d);
      map.set(row.work_id!, [...(map.get(row.work_id!) ?? []), { row, dois }]);
    }
    return map;
  }
  /** Preprints in the shelf or any project's archive, and published records whose PDF is still the preprint. */
  private targets(): Target[] {
    const { db } = this.deps;
    const files = this.files();
    const marked = new Set((db.db.prepare("SELECT DISTINCT work_id FROM attachments WHERE json_extract(data,'$.version')='submittedVersion'").all() as { work_id: string }[]).map((r) => r.work_id));
    const ids = new Set([...files.keys(), ...(db.db.prepare("SELECT DISTINCT work_id FROM project_works WHERE json_extract(state,'$.screening')='included'").all() as { work_id: string }[]).map((r) => r.work_id)]);
    const rows = db.db.prepare("SELECT id,json_extract(data,'$.type') AS type,json_extract(data,'$.doi') AS doi,json_extract(data,'$.venue') AS venue FROM works").all() as { id: string; type: string; doi: string | null; venue: string | null }[];
    return rows.flatMap((r): Target[] => {
      if (!ids.has(r.id)) return [];
      const own = files.get(r.id) ?? [], doi = normalizeDoi(r.doi), venue = r.venue ?? "";
      const printed = own.flatMap((f) => (this.isPreprintFile(f, isPreprintDoi(doi) ? null : doi) ? f.dois.filter(isPreprintDoi).slice(0, 1) : []));
      // A PDF named by its file alone, with a preprint server's mark, is a preprint record too.
      const record = isPreprintRecord({ type: r.type, doi, venue }) || (!doi && !venue && printed.length > 0);
      if (!record && !printed.length && !marked.has(r.id)) return [];
      const work = db.get(r.id);
      return [{
        kind: record ? "record" : "pdf", work,
        query: { workId: r.id, title: work.title, authors: work.authors, year: work.year, venue, openalex: work.openalex, dois: [...new Set([...(isPreprintDoi(doi) ? [doi!] : []), ...printed])] },
      }];
    });
  }
  check(): PublishedView {
    if (this.active) throw new AppError("BUSY", this.replacing ? "출판본으로 바꾸는 중입니다. 끝난 뒤 다시 확인하세요." : "이미 확인하고 있습니다.");
    void this.run();
    return this.view();
  }
  private async run() {
    if (this.active) return;
    const control = (this.active = new AbortController());
    const { signal } = control;
    this.save({ ...this.state(), triedAt: now(), job: job("check", "running", "프리프린트를 고르는 중") });
    try {
      const targets = this.targets();
      const records = targets.filter((t) => t.kind === "record");
      const pdfs = targets.filter((t) => t.kind === "pdf");
      this.say(`프리프린트 ${records.length.toLocaleString()}편의 출판 여부 확인`, 0, records.length);
      let said = Date.now();
      const { found, failed } = await this.finder.find(records.map((t) => t.query), signal, (done) => {
        if (Date.now() - said < 700) return;
        said = Date.now();
        this.say(`프리프린트 ${records.length.toLocaleString()}편의 출판 여부 확인`, done, records.length);
      });
      const confirmed = await this.confirmPdfs(pdfs, signal);
      signal.throwIfAborted();
      const items = [
        ...records.flatMap((t) => { const f = found.get(t.query.workId); return f ? [this.item(t, f)] : []; }),
        ...pdfs.flatMap((t) => (confirmed.has(t.work.id) ? [this.item(t, { work: t.work, how: "linked", similarity: 1, open: confirmed.get(t.work.id)! })] : [])),
      ].filter((i) => i !== null).sort((a, b) => (b.next.year ?? 0) - (a.next.year ?? 0) || a.next.title.localeCompare(b.next.title));
      const count = items.filter((i) => i.kind === "record").length;
      this.save({
        ...this.state(), items, checkedAt: now(), checked: records.length, failed,
        job: job("check", "ready", `프리프린트 ${records.length.toLocaleString()}편 가운데 ${count.toLocaleString()}편이 출판되었습니다.${failed ? ` ${failed.toLocaleString()}편은 응답이 없어 확인하지 못했습니다.` : ""}`),
      });
    } catch (error) {
      const message = signal.aborted ? "확인을 취소했습니다." : error instanceof AppError ? error.message : "출판본 확인에 실패했습니다. 인터넷 연결을 확인하고 다시 시도하세요.";
      this.save({ ...this.state(), job: job("check", signal.aborted ? "cancelled" : "failed", message) });
    } finally {
      if (this.active === control) this.active = null;
    }
  }
  /**
   * Published records with a preprint DOI in their PDF: is it this paper's own
   * preprint, or one it cites? OpenAlex answers; a PDF already marked needs no question.
   */
  private async confirmPdfs(targets: Target[], signal: AbortSignal): Promise<Map<string, boolean>> {
    const confirmed = new Map<string, boolean>();
    const works = await this.deps.shelf.resolver.byDoi(targets.flatMap((t) => t.query.dois.flatMap((d) => [d, preprintBase(d)])), signal, () => this.deps.db.usage("openalex", "published"));
    for (const { work, query } of targets) {
      const open = ((work.raw as { locations?: { pdf_url?: string; version?: string }[] })?.locations ?? []).some((l) => l?.pdf_url && l.version !== "submittedVersion" && !isPreprintUrl(l.pdf_url));
      if (!query.dois.length) confirmed.set(work.id, open);
      for (const doi of query.dois) {
        const own = works.get(doi) ?? works.get(preprintBase(doi));
        if (own && ((own.openalex && own.openalex === work.openalex) || (own.doi && own.doi === work.doi) || titleSimilarity(own.title, work.title) >= 0.85)) confirmed.set(work.id, open);
      }
    }
    return confirmed;
  }
  /** Other records of the published version: the same DOI or OpenAlex id, or a shelf paper with exactly its title, year and author. */
  private others(workId: string, found: Work): string[] {
    const { db } = this.deps;
    const ids = new Set(db.identities(found).map(([p, v]) => db.findIdentifier(p, v)).filter((id): id is string => !!id && id !== workId));
    const key = titleKey(found.title);
    if (key.length >= 20 && found.year)
      for (const r of db.db.prepare("SELECT id,json_extract(data,'$.title') AS title FROM works WHERE id!=? AND json_extract(data,'$.year') BETWEEN ? AND ?").all(workId, found.year - 1, found.year + 1) as { id: string; title: string }[]) {
        if (titleKey(r.title ?? "") !== key || ids.has(r.id)) continue;
        const work = db.get(r.id);
        if (!isPreprintRecord(work) && !work.doi && sharedAuthors(work.authors, found.authors) >= 0.5) ids.add(r.id);
      }
    return [...ids];
  }
  /** What replacing this paper would involve now. */
  private plan(workId: string, kind: Target["kind"], found: Work) {
    const others = kind === "record" ? this.others(workId, found) : [];
    const files = this.files([workId, ...others]);
    const mine = files.get(workId) ?? [];
    const marked = new Set(this.deps.db.attachments(workId).filter((a) => a.version === "submittedVersion").map((a) => a.shelfFileId ?? a.id));
    // Every PDF of a preprint record is the preprint unless it prints the published DOI.
    const old = mine.filter((f) => marked.has(f.row.id) || (kind === "record" ? !(found.doi && f.dois.includes(found.doi)) : this.isPreprintFile(f, found.doi)));
    const published = [...mine.filter((f) => !old.includes(f)), ...others.flatMap((id) => files.get(id) ?? []).filter((f) => !this.isPreprintFile(f, found.doi))];
    const loose = this.deps.db.attachments(workId).filter((a) => !a.shelfFileId && a.exists && (kind === "record" || marked.has(a.id)));
    return { others, old, published, loose, folder: old[0] ? parentRel(old[0].row.rel_path) ?? "" : null };
  }
  private item(target: Target, found: Published): StoredItem | null {
    const { work, kind } = target;
    const plan = this.plan(work.id, kind, found.work);
    if (kind === "pdf" && !plan.old.length && !plan.loose.length) return null;
    const other = plan.others[0] ? this.deps.db.get(plan.others[0]) : null;
    const theirs = other ? this.files([other.id]).get(other.id)?.[0] : undefined;
    return {
      workId: work.id, kind, how: found.how, similarity: found.similarity, now: recordOf(work), next: recordOf(found.work),
      titleChanged: titleKey(work.title) !== titleKey(found.work.title),
      pdf: plan.published.length ? "have" : plan.old.length || plan.loose.length ? "fetch" : "none",
      open: found.open, folder: plan.folder === "" ? "수신함" : plan.folder,
      other: other ? { title: other.title, folder: theirs ? parentRel(theirs.row.rel_path) || "수신함" : null } : null,
      found: found.work,
    };
  }
  ignore(workId: string | undefined, ignored: boolean) {
    const map = workId || ignored ? this.map(IGNORED_KEY) : {};
    if (workId && ignored) map[workId] = now();
    else if (workId) delete map[workId];
    this.deps.db.pref(IGNORED_KEY, map);
    this.deps.emit({ type: "shelf" });
  }
  /** Where the person can look at the published version before deciding. */
  url(workId: string): string {
    const item = this.state().items.find((i) => i.workId === workId);
    const url = item?.found.doi ? `https://doi.org/${item.found.doi}` : item?.found.url;
    if (!url || !/^https?:\/\//i.test(url)) throw new AppError("NO_URL", "이 출판본의 링크가 없습니다.");
    return url;
  }

  // ---- replacing ----
  async apply(input: { workIds: string[]; useBrowser: boolean }): Promise<PublishedView> {
    if (this.active || this.deps.busy()) throw new AppError("BUSY", "진행 중인 작업이 끝난 뒤 바꾸세요.");
    const items = new Map(this.items().map((i) => [i.workId, i]));
    const chosen = [...new Set(input.workIds)].map((id) => items.get(id));
    if (!chosen.length || chosen.some((i) => !i)) throw new AppError("INVALID", "확인 목록이 바뀌었습니다. 다시 고르세요.");
    // A shelf that is away would leave records changed and PDFs not.
    if (this.deps.shelf.root()) await this.deps.shelf.writableRoot();
    if (this.active || this.deps.busy()) throw new AppError("BUSY", "진행 중인 작업이 끝난 뒤 바꾸세요.");
    void this.replaceAll(chosen as StoredItem[], input.useBrowser);
    return this.view();
  }
  private async replaceAll(items: StoredItem[], useBrowser: boolean) {
    const control = (this.active = new AbortController());
    const { signal } = control;
    this.replacing = true;
    const result = { replaced: 0, kept: 0, none: 0, failed: [] as string[] };
    this.save({ ...this.state(), job: job("replace", "running", `출판본으로 바꾸는 중`, 0, items.length) });
    try {
      await this.deps.downloads.borrow({ useBrowser }, async (fetch) => {
        for (const [index, item] of items.entries()) {
          signal.throwIfAborted();
          const progress = (message: string) => this.say(`${index + 1}/${items.length} · ${item.next.title} · ${message}`, index, items.length);
          progress("준비");
          try {
            const swap = await this.replace(item, fetch, progress, signal);
            result[swap.pdf]++;
            this.save({ ...this.state(), items: this.state().items.filter((i) => i.workId !== item.workId) });
          } catch (error) {
            signal.throwIfAborted();
            if (error instanceof AppError && error.code === "SHELF_OFFLINE") throw error;
            result.failed.push(`${item.next.title}: ${error instanceof AppError ? error.message : "기록하지 못했습니다."}`);
          }
          this.deps.emit({ type: "changed" });
        }
      });
      await this.finish("ready", this.report(result));
    } catch (error) {
      await this.finish(signal.aborted ? "cancelled" : "failed",
        `${signal.aborted ? "나머지는 취소했습니다." : error instanceof AppError ? error.message : "바꾸는 중에 문제가 생겨 멈췄습니다."} ${this.report(result)}`);
    } finally {
      this.replacing = false;
      if (this.active === control) this.active = null;
      this.deps.emit({ type: "changed" });
    }
  }
  private report({ replaced, kept, none, failed }: { replaced: number; kept: number; none: number; failed: string[] }) {
    return [
      `${(replaced + kept + none).toLocaleString()}편을 출판본으로 바꿨습니다.`,
      kept ? `그중 ${kept.toLocaleString()}편은 출판본 PDF를 받지 못해 프리프린트 PDF를 그대로 두었습니다.` : "",
      failed.length ? `바꾸지 못한 논문 ${failed.length}편 · ${failed.slice(0, 3).join(" / ")}` : "",
    ].filter(Boolean).join(" ");
  }
  /** All preprint PDFs move in one go: each move stops indexing and rescans the shelf. */
  private async finish(status: PublishedJob["status"], message: string) {
    this.say("프리프린트 PDF를 _duplicated로 옮기는 중");
    const left = await this.flush().catch(() => true);
    this.save({ ...this.state(), job: job("replace", status, message + (left ? " 프리프린트 PDF는 서고 작업이 끝나는 대로 _duplicated로 옮깁니다." : "")) });
  }
  /** Move preprint PDFs whose published PDF is in place. True when some still wait. */
  private async flush(): Promise<boolean> {
    const waiting = this.swaps().filter((s) => s.waiting);
    if (!waiting.length) return false;
    const { shelf, sorter } = this.deps;
    const moves = waiting.flatMap((s) => s.removed.filter((r) => !r.movedTo && shelf.file(r.row.id)).map((r) => ({ fileId: r.row.id, target: SHELF_DUPLICATED })));
    const done = moves.length
      ? await sorter.move(moves, { from: () => true, outside: "", changed: "파일이 바뀌었습니다.", special: true, create: [], heading: "published" })
      : { files: [], skipped: [] };
    const moved = new Map(done.files.map((f) => [f.fileId, f.to]));
    for (const swap of waiting) {
      for (const file of swap.removed) if (moved.has(file.row.id)) file.movedTo = moved.get(file.row.id);
      const stuck = swap.removed.filter((r) => !r.movedTo);
      // A file refused now (renamed, changed or gone) would be refused again: say so instead of trying forever.
      if (stuck.length) swap.note = `프리프린트 PDF를 _duplicated로 옮기지 못했습니다: ${stuck.map((r) => r.row.rel_path).join(", ")}`;
      swap.waiting = false;
      this.saveSwap(swap);
    }
    return false;
  }

  private async replace(item: StoredItem, fetch: Parameters<Parameters<PdfDownloads["borrow"]>[1]>[0], progress: (message: string) => void, signal: AbortSignal): Promise<Swap> {
    const { db, shelf } = this.deps;
    const plan = this.plan(item.workId, item.kind, item.found);
    if (plan.others.length > 1) throw new AppError("INVALID", "같은 출판본의 기록이 둘 이상입니다. 문헌 상세의 중복 관리에서 먼저 하나로 합치세요.");
    const before = db.get(item.workId);
    const wanted = (plan.old.length > 0 || plan.loose.length > 0) && !plan.published.length;
    const path = join(db.root, "downloads", `published-${randomUUID()}.pdf`);
    let pdf: { retrieved: RetrievedPdf; hash: string } | null = null, note = "";
    try {
      if (wanted) {
        const itemSignal = AbortSignal.any([signal, AbortSignal.timeout(ITEM_MS)]);
        const hashes = new Set([...plan.old.map((f) => f.row.hash), ...plan.loose.map((a) => a.hash)]);
        const known = new Set([before.doi, ...plan.old.flatMap((f) => f.dois)].filter((d): d is string => isPreprintDoi(d)).map(preprintBase));
        const target = withoutPreprintCopies(item.kind === "record" ? publishedRecord(before, item.found) : before);
        await mkdir(join(db.root, "downloads"), { recursive: true });
        try {
          const retrieved = await fetch(target, path, itemSignal, progress, async (inspected, candidate) => {
            const dois = inspected.dois.map(normalizeDoi).filter((d): d is string => !!d);
            const printsOwn = !!target.doi && dois.includes(target.doi);
            // The kept file's own bytes are the published version only when they say so.
            if (isPreprintUrl(candidate.sourceUrl) || preprintStamp(inspected.text) || (!printsOwn && (dois.some((d) => known.has(preprintBase(d))) || hashes.has(await hashFile(path, itemSignal)))))
              throw new AppError("PREPRINT_PDF", "찾은 PDF가 출판본이 아니라 프리프린트였습니다.");
          });
          pdf = { retrieved, hash: await hashFile(path, itemSignal) };
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof AppError && error.code === "SHELF_OFFLINE") throw error;
          note = `출판본 PDF를 받지 못했습니다. ${error instanceof AppError ? error.message : "원문 서버가 응답하지 않습니다."}`;
        }
      }
      progress("서지 바꾸는 중");
      // As they are now, before a merge gives them another record: a download may have taken minutes.
      const removed = plan.old.flatMap(({ row }) => {
        const current = shelf.file(row.id);
        return current && current.status !== "missing" && current.hash !== pdf?.hash ? [{ row: current, attachments: this.attachmentsOf(row.id) }] : [];
      });
      const loose = db.attachments(item.workId).filter((a) => plan.loose.some((b) => b.id === a.id));
      const swap = this.rewrite(item, plan, before);
      if (pdf) {
        try {
          swap.added = await this.store(swap.workId, path, pdf.hash, plan.folder, pdf.retrieved, signal);
        } catch (error) {
          note = `출판본 PDF를 저장하지 못했습니다. ${error instanceof AppError ? error.message : ""}`.trim();
        }
      }
      const ready = !!swap.added || plan.published.length > 0;
      if (ready) {
        db.transaction(() => {
          swap.removed = removed;
          swap.dropped = loose.filter((a) => a.id !== swap.added?.attachmentId);
          for (const a of swap.dropped) db.db.prepare("DELETE FROM attachments WHERE id=?").run(a.id);
          swap.waiting = swap.removed.length > 0;
          swap.pdf = "replaced";
          this.saveSwap(swap);
        });
      } else if (wanted) {
        // The paper keeps its preprint PDF, and says so until a published one arrives.
        for (const a of db.attachments(swap.workId)) if (a.version !== "submittedVersion") db.saveAttachment({ ...a, version: "submittedVersion" });
        db.pref(TRIED_KEY, { ...this.map(TRIED_KEY), [swap.workId]: now() });
        swap.pdf = "kept";
        if (note) swap.note = note;
        // Nothing changed for a record that was published already: there is nothing to list or undo.
        if (item.kind === "pdf") {
          db.db.prepare("DELETE FROM published_swaps WHERE id=?").run(swap.id);
          throw new AppError("PDF_UNAVAILABLE", note);
        }
        this.saveSwap(swap);
      }
      return swap;
    } finally {
      await rm(path, { force: true });
    }
  }
  private attachmentsOf(fileId: string): Attachment[] {
    return (this.deps.db.db.prepare("SELECT data FROM attachments WHERE json_extract(data,'$.shelfFileId')=?").all(fileId) as { data: string }[]).map((r) => JSON.parse(r.data) as Attachment);
  }
  private identifiers(workId: string) {
    return this.deps.db.db.prepare("SELECT provider,value FROM identifiers WHERE work_id=?").all(workId) as { provider: string; value: string }[];
  }
  private citations(workId: string) {
    return (this.deps.db.db.prepare("SELECT cited_external AS id FROM citations WHERE citing_id=?").all(workId) as { id: string }[]).map((r) => r.id);
  }
  private archived(workId: string) {
    return !!this.deps.db.db.prepare("SELECT 1 FROM project_works WHERE work_id=? AND json_extract(state,'$.screening')='included' LIMIT 1").get(workId);
  }
  /** What the person did to a paper by hand; a merge is undone only while this is unchanged. */
  private handled(workId: string) {
    const sql = this.deps.db.db;
    return JSON.stringify([
      sql.prepare("SELECT project_id,state FROM project_works WHERE work_id=? ORDER BY project_id").all(workId),
      sql.prepare("SELECT collection_id FROM collection_works WHERE work_id=? ORDER BY collection_id").all(workId),
      sql.prepare("SELECT project_id,topic_id FROM archive_topic_works WHERE work_id=? ORDER BY project_id").all(workId),
      sql.prepare("SELECT count(*) AS n FROM chat_threads WHERE work_id=?").get(workId),
    ]);
  }
  /** The record becomes the published one, merged with a separate record of it if there is one. */
  private rewrite(item: StoredItem, plan: { others: string[] }, before: Work): Swap {
    const { db, shelf } = this.deps;
    return db.transaction(() => {
      const other = plan.others[0];
      // The record in a project keeps its citekey: that is the one manuscripts cite.
      const keep = other && !this.archived(item.workId) && this.archived(other) ? other : item.workId;
      const swap: Swap = {
        id: randomUUID(), workId: keep, at: now(), from: recordOf(before), to: recordOf(item.found), pdf: "none", merged: !!other, waiting: false,
        before, edits: {}, snapshot: "", identifiers: this.identifiers(keep), citations: this.citations(keep), merge: null, removed: [], dropped: [], added: null,
      };
      if (item.kind === "record") {
        const record = other ? mergeWorks(db, keep, keep === other ? item.workId : other) : null;
        // The merge belongs to this replacement and is undone with it, not by 직전 병합 되돌리기.
        if (record) db.db.prepare("DELETE FROM merge_history").run();
        const merged = db.get(keep);
        const next = keep === item.workId ? publishedRecord({ ...before, abstract: before.abstract || merged.abstract }, item.found)
          : { ...merged, raw: { ...merged.raw, preprint: { title: before.title, venue: before.venue, year: before.year, doi: before.doi, at: swap.at } } };
        db.db.prepare("UPDATE works SET data=? WHERE id=?").run(JSON.stringify(next), keep);
        for (const [provider, value] of db.identities(next)) db.db.prepare("INSERT OR IGNORE INTO identifiers VALUES(?,?,?)").run(provider, value, keep);
        for (const cited of next.references ?? []) db.db.prepare("INSERT OR IGNORE INTO citations VALUES(?,?)").run(keep, cited);
        // Identity checks compare titles with the latest snapshot, which must be the published one.
        swap.snapshot = randomUUID();
        db.db.prepare("INSERT INTO metadata_snapshots VALUES(?,?,?,?,?)").run(swap.snapshot, keep, item.found.source, JSON.stringify(item.found), now());
        swap.edits = next.edits;
        swap.to = recordOf(next);
        if (record) swap.merge = { record, state: this.handled(keep) };
        db.touch();
        shelf.ftsRefresh(keep);
      }
      this.saveSwap(swap);
      return swap;
    });
  }
  private async store(workId: string, path: string, hash: string, folder: string | null, retrieved: RetrievedPdf, signal: AbortSignal): Promise<Swap["added"]> {
    const { db, shelf } = this.deps;
    const fields = { sourceUrl: retrieved.sourceUrl, retrievalMethod: retrieved.method, fetchedAt: now(), version: "publishedVersion" };
    const root = shelf.root();
    if (root) {
      const fresh = !db.db.prepare("SELECT 1 FROM shelf_files WHERE root_id=? AND hash=? AND status!='missing' LIMIT 1").get(root.id, hash);
      const attachment = await shelf.deposit(path, workId, { hash, signal, folder: folder ?? "", fields: { ...fields, status: "출판본 PDF 확보 · 프리프린트 자리에 저장" } });
      return { attachmentId: attachment.id, fileId: attachment.shelfFileId ?? null, fresh };
    }
    const destination = join(db.root, "attachments", `${hash}.pdf`);
    const size = (await stat(path)).size;
    if (await hashFile(destination, signal).catch(() => null) !== hash) await rename(path, destination);
    const id = randomUUID();
    db.saveAttachment({ id, workId, name: `${db.get(workId).title}.pdf`, path: destination, hash, mode: "managed", size, status: "출판본 PDF 확보 · PDF 검증됨", exists: true, ...fields });
    return { attachmentId: id, fileId: null, fresh: true };
  }

  // ---- undo ----
  /** Take one replacement back: the record, then the preprint PDF to its folder and the published PDF to `_duplicated`. */
  async undo(id: string): Promise<PublishedUndoResult> {
    const { db, shelf, sorter } = this.deps;
    if (this.active || this.deps.busy()) throw new AppError("BUSY", "진행 중인 작업이 끝난 뒤 되돌리세요.");
    const swap = this.swaps().find((s) => s.id === id);
    if (!swap) throw new AppError("NOT_FOUND", "되돌릴 기록이 없습니다.");
    if (this.swaps().find((s) => s.workId === swap.workId)!.id !== id) throw new AppError("LATER_EDITS", "이 논문은 그 뒤에 한 번 더 바뀌었습니다. 나중 것부터 되돌리세요.");
    if (swap.merge && this.handled(swap.workId) !== swap.merge.state)
      throw new AppError("LATER_EDITS", "두 기록을 합친 뒤에 노트·태그·컬렉션이나 대화가 바뀌어 되돌릴 수 없습니다. 되돌리면 그 내용이 사라집니다.");
    const control = (this.active = new AbortController());
    this.replacing = true;
    const notes: string[] = [];
    try {
      const moved = swap.removed.filter((r) => r.movedTo);
      const files = moved.map((r) => ({ path: r.movedTo!, folder: parentRel(r.row.rel_path) ?? "" }));
      let returned = true;
      const commit = (placed: Map<string, { relPath: string; mtime: number }>) => {
        returned = moved.every((r) => placed.has(r.movedTo!));
        db.db.pragma("foreign_keys=OFF");
        try {
          db.transaction(() => {
            this.restoreRecord(swap);
            for (const file of moved) {
              const at = placed.get(file.movedTo!);
              if (at) shelf.readopt(file.row, file.attachments, at.relPath, at.mtime);
            }
            for (const a of swap.dropped) db.saveAttachment(a);
            if (swap.added && !swap.added.fileId) db.db.prepare("DELETE FROM attachments WHERE id=?").run(swap.added.attachmentId);
            // A merge undone puts back the attachments of its time; files stored since need theirs again.
            for (const workId of new Set([swap.workId, swap.before.id]))
              for (const { row } of this.files([workId]).get(workId) ?? []) shelf.ensureAttachment(row.id);
            for (const workId of new Set([swap.workId, swap.before.id])) shelf.ftsRefresh(workId);
            db.db.prepare("DELETE FROM published_swaps WHERE id=?").run(id);
            db.touch();
          });
        } finally {
          db.db.pragma("foreign_keys=ON");
        }
      };
      if (files.length) await sorter.restore(files, "undo published", commit);
      else commit(new Map());
      if (!returned) notes.push("_duplicated에 프리프린트 PDF가 없어 서지만 되돌렸습니다. 출판본 PDF는 그대로 둡니다.");
      const stored = swap.added?.fresh && swap.added.fileId ? shelf.file(swap.added.fileId) : null;
      if (stored && returned) {
        const away = await sorter.move([{ fileId: stored.id, target: SHELF_DUPLICATED }], { from: () => true, outside: "", changed: "파일이 바뀌었습니다.", special: true, create: [], heading: "undo published" });
        if (away.skipped.length) notes.push(`출판본 PDF를 _duplicated로 옮기지 못했습니다: ${away.skipped[0].relPath}`);
      }
      const tried = this.map(TRIED_KEY);
      delete tried[swap.workId];
      db.pref(TRIED_KEY, tried);
      // Undone on purpose: the next check must not offer the same replacement as if it were new.
      this.ignore(swap.before.id, true);
      return { notes };
    } finally {
      this.replacing = false;
      if (this.active === control) this.active = null;
      this.deps.emit({ type: "changed" });
    }
  }
  private restoreRecord(swap: Swap) {
    const { db } = this.deps;
    if (swap.merge) return restoreMerge(db, swap.merge.record);
    // Edits made after the replacement are the person's, whichever version the record describes.
    const later = Object.fromEntries(Object.entries(db.get(swap.workId).edits).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(swap.edits[key as keyof Work["edits"]])));
    const work: Work = { ...swap.before, ...later, edits: { ...swap.before.edits, ...later } } as Work;
    db.db.prepare("UPDATE works SET data=? WHERE id=?").run(JSON.stringify(work), swap.workId);
    db.db.prepare("DELETE FROM metadata_snapshots WHERE id=?").run(swap.snapshot);
    db.db.prepare("DELETE FROM identifiers WHERE work_id=?").run(swap.workId);
    for (const { provider, value } of swap.identifiers) db.db.prepare("INSERT OR IGNORE INTO identifiers VALUES(?,?,?)").run(provider, value, swap.workId);
    db.db.prepare("DELETE FROM citations WHERE citing_id=? AND cited_external NOT IN (SELECT value FROM json_each(?))").run(swap.workId, JSON.stringify(swap.citations));
  }
}
