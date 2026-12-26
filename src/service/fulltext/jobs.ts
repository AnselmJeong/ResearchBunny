import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { Library } from "../db/database";
import { extractPdf, hashFile, verifyPdf, hasValidPdf, type Extracted } from "../interchange/pdf";
import { cleanDoi, DEFAULT_SCIHUB_MIRRORS, FulltextEngine, isBook, SciHubError, sciHubMirrors } from "./engine";
import type { BrowserRetrieval, RetrievalOptions } from "./chrome";
import { LocalDownloads, downloadDirectories, isAuxiliaryPdf } from "./local-downloads";
import type { RetrievedPdf } from "./engine";
import { titleSimilarity } from "../../shared/domain";
import { AppError, DEFAULT_FILTERS, now, type AppEvent, type Attachment, type MissingPdfs, type PdfDownloadItem, type PdfDownloadPreview, type PdfDownloadScope, type Run, type Work } from "../../shared/types";

export interface DownloadTarget {
  projectId: string;
  scope: PdfDownloadScope;
  ids?: string[];
  scopeId?: string;
  includeBooks?: boolean;
  useBrowser?: boolean;
  downloadDirectory?: string;
  /** Try Sci-Hub mirrors after every other route fails; remembered with the mirror list. */
  useSciHub?: boolean;
  sciHubMirrors?: string[];
  /** False when nobody is watching (e.g. a genealogy report): Chrome never shows its window. */
  interactive?: boolean;
}
export interface ShelfLinker {
  /** Shelf files holding the paper; `own` is the paper's own (already linked) shelf file. */
  match(work: Work): { fileId: string; name: string; folder: string; own: boolean }[];
  attach(fileId: string, workId: string): void;
  /** A shelf is configured: verified PDFs go to its inbox instead of the app's folder. */
  configured(): boolean;
  deposit(path: string, workId: string, options: { hash: string; signal: AbortSignal; fields: Partial<Attachment> }): Promise<Attachment>;
}
const via = (retrieved: RetrievedPdf) => retrieved.mirror
  ? `Sci-Hub(${retrieved.mirror})${retrieved.method === 'chrome' ? ' · Chrome' : ''}에서 `
  : retrieved.method === 'chrome' ? 'Chrome에서 ' : '';
const SHELF_UNREACHABLE = "서고에 있는 PDF를 지금 열 수 없습니다. 서고(NAS) 연결을 확인하세요.";
export class PdfDownloads {
  active = new Map<string, AbortController>();
  /** Set by the service when a shelf exists: shelf PDFs are linked before any download. */
  shelf?: ShelfLinker;
  private currentItems = new Map<string, AbortController>();
  private local: LocalDownloads;
  private recoveryTimer?: ReturnType<typeof setInterval>;
  private stopping = false;
  private historySync?: Promise<void>;
  constructor(
    private db: Library,
    private workerPath: string,
    private emit: (event: AppEvent) => void,
    private engine = new FulltextEngine(),
    private browser?: BrowserRetrieval,
  ) { this.local = new LocalDownloads(workerPath); }
  rememberDirectory(directory: string) {
    if (typeof directory !== 'string' || !isAbsolute(directory)) throw new AppError('DOWNLOAD_DIRECTORY', '다운로드 폴더의 절대 경로가 필요합니다.');
    this.db.pref('pdfDownloadDirectory', directory);
  }
  sciHub(): { enabled: boolean; mirrors: string[] } {
    const saved = this.db.pref<{ enabled?: boolean; mirrors?: string[] }>('sciHub');
    return { enabled: saved?.enabled ?? true, mirrors: saved?.mirrors ?? DEFAULT_SCIHUB_MIRRORS };
  }
  private rememberSciHub(enabled: boolean, mirrors?: string[]) {
    this.db.pref('sciHub', { enabled, mirrors: mirrors ? sciHubMirrors(mirrors) : this.sciHub().mirrors });
  }
  startRecoveryMonitor(blocked: () => boolean, intervalMs = 5000) {
    if (this.recoveryTimer) return;
    this.stopping = false;
    this.recoveryTimer = setInterval(() => {
      if (!this.stopping && !blocked()) void this.recoverCompleted().catch(() => {});
    }, intervalMs);
    this.recoveryTimer.unref();
  }
  stopRecoveryMonitor() { this.stopping = true; clearInterval(this.recoveryTimer); this.recoveryTimer = undefined; this.yieldRecovery(); }
  /**
   * Background reconciliation of finished runs. It is housekeeping, not a job: it is kept out of
   * `active` so that it never makes the app refuse a download, a discovery run or a merge, and
   * it steps aside as soon as the person starts one.
   */
  /** A PDF was attached: earlier runs that list the same paper are brought up to date once, when the run or pass ends. */
  private historyStale = false;
  private async settleHistory() {
    if (!this.historyStale) return;
    this.historyStale = false;
    await this.syncHistory().catch(() => {});
  }
  private recovery = new Map<string, AbortController>();
  private recovering = false;
  private yieldRecovery() { for (const control of this.recovery.values()) control.abort(); }
  private async directories(run: Run) {
    const directory = run.download!.downloadDirectory || this.db.pref<string>('pdfDownloadDirectory');
    const directories = directory ? [directory] : await downloadDirectories();
    if (directory) run.download!.downloadDirectory = directory;
    return directories;
  }
  private async validate(work: Work, path: string, signal: AbortSignal, candidate: RetrievedPdf) {
    await verifyPdf(path);
    const inspected = await extractPdf(path, this.workerPath, signal);
    if (!inspected.pages) throw new AppError('INVALID_PDF', 'PDF가 손상·암호화되어 있거나 내용을 검증할 수 없습니다.');
    if (isAuxiliaryPdf(inspected)) throw new AppError('AUXILIARY_PDF', '보충자료·정오표 PDF입니다. 본문 원문으로 첨부하지 않았습니다.');
    const expectedDoi = candidate.doi || cleanDoi(work.doi);
    const detected = inspected.dois.map(cleanDoi).filter(Boolean);
    if (candidate.requireIdentity && !(expectedDoi && detected.includes(expectedDoi)) && titleSimilarity(work.title, inspected.title) < 0.7)
      throw new AppError('WRONG_PDF', '새 다운로드의 DOI·제목이 대상 문헌과 일치하지 않아 첨부하지 않았습니다.');
    if (expectedDoi && detected.length === 1 && detected[0] !== expectedDoi && titleSimilarity(work.title, inspected.title) < 0.5)
      throw new AppError('WRONG_PDF', 'PDF의 DOI·제목이 대상 논문과 다릅니다. 직접 확인 후 연결하세요.');
    return inspected;
  }
  private async attach(run: Run, item: PdfDownloadItem, work: Work, path: string, signal: AbortSignal, retrieved: RetrievedPdf, downloadedPath?: string) {
    const hash = await hashFile(path, signal);
    if (this.shelf?.configured()) return this.store(run, item, work, path, hash, signal, retrieved, downloadedPath);
    const size = (await stat(path)).size;
    const destination = join(this.db.root, 'attachments', hash + '.pdf');
    signal.throwIfAborted();
    if (await hashFile(destination, signal).catch(() => null) !== hash) {
      signal.throwIfAborted(); await rename(path, destination);
    }
    signal.throwIfAborted();
    if (!this.isArchived(run.projectId, work.id)) { item.status = 'skipped'; item.message = '확보 중 아카이브에서 제거됨'; return; }
    this.db.transaction(() => {
      const attachment = this.db.attachments(work.id).find(a => a.hash === hash);
      this.db.saveAttachment({id:attachment?.id || randomUUID(), workId:work.id, name:work.title + '.pdf', path:destination,
        hash, mode:'managed', size, status:downloadedPath ? '다운로드 파일 복구 · PDF 검증됨' : '원문 확보 · PDF 검증됨', exists:true,
        sourceUrl:retrieved.sourceUrl, retrievalMethod:retrieved.method, fetchedAt:now(), version:retrieved.version});
      item.status = 'completed'; item.message = downloadedPath ? '다운로드 파일 자동 복구·검증·첨부 완료' : `${via(retrieved)}PDF 확보·검증·첨부 완료`;
      item.sourceUrl = retrieved.sourceUrl; item.retrievalMethod = retrieved.method;
      if (downloadedPath) item.downloadedPath = downloadedPath;
      delete item.errorCode;
      this.save(run, 'changed');
    });
    this.historyStale = true;
  }
  /** Store the verified PDF in the shelf inbox; a recovered download's original is then removed. */
  private async store(run: Run, item: PdfDownloadItem, work: Work, path: string, hash: string, signal: AbortSignal, retrieved: RetrievedPdf, downloadedPath?: string) {
    if (!this.isArchived(run.projectId, work.id)) { item.status = 'skipped'; item.message = '확보 중 아카이브에서 제거됨'; return; }
    const attachment = await this.shelf!.deposit(path, work.id, {hash, signal, fields:{
      status:downloadedPath ? '다운로드 파일 복구 · PDF 검증됨 · 서고 수신함에 저장' : '원문 확보 · PDF 검증됨 · 서고 수신함에 저장',
      sourceUrl:retrieved.sourceUrl, retrievalMethod:retrieved.method, fetchedAt:now(), version:retrieved.version}});
    this.db.transaction(() => {
      item.status = 'completed';
      item.message = `${downloadedPath ? '다운로드 파일 자동 복구·검증' : `${via(retrieved)}PDF 확보·검증`} · 서고 수신함에 저장 (${attachment.name})`;
      item.sourceUrl = retrieved.sourceUrl; item.retrievalMethod = retrieved.method;
      if (downloadedPath) item.downloadedPath = downloadedPath;
      delete item.errorCode;
      this.save(run, 'changed');
    });
    const original = downloadedPath;
    // Remove the download only while it still holds the bytes now on the shelf.
    if (original && await hashFile(original).catch(() => null) === hash) await rm(original, {force:true}).catch(() => {});
    this.historyStale = true;
  }
  /**
   * Attach PDFs the person saved themselves (their Downloads), and browser downloads set aside
   * as another paper's (`extra`), to the run's unfinished papers.
   */
  private async reconcile(run: Run, staging: string, signal: AbortSignal, extra: string[] = []) {
    const targets = run.download!.items.filter(item => this.isArchived(run.projectId, item.workId)).map(item => this.db.get(item.workId));
    const needed = run.download!.items.filter(item => ['pending', 'failed'].includes(item.status) && targets.some(w => w.id === item.workId));
    if (!needed.length) return 0;
    let recovered = 0;
    const directories = [...await this.directories(run), ...extra];
    await this.local.scan(directories, signal, extra);
    for (const item of needed) {
      signal.throwIfAborted();
      const work = this.db.get(item.workId);
      if (!run.download!.includeBooks && isBook(work)) continue;
      if (await this.existing(work.id, signal)) continue;
      // Papers the shelf holds are linked from there, never copied from the download folder.
      if (this.shelf?.match(work).length) continue;
      const path = join(staging, randomUUID() + '.part');
      try {
        const downloadedPath = await this.local.copyFor(work, targets, path, signal);
        if (!downloadedPath) continue;
        const candidate = {sourceUrl:work.url || (work.doi ? `https://doi.org/${work.doi}` : ''), doi:cleanDoi(work.doi), requireIdentity:true, method:'chrome' as const};
        await this.validate(work, path, signal, candidate);
        await this.attach(run, item, work, path, signal, candidate, downloadedPath);
        if (item.status === 'completed') recovered++;
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof AppError && item.message !== error.message) {
          item.errorCode = error.code; item.message = error.message; this.save(run, 'progress');
        }
      }
      finally { await rm(path, {force:true}); }
    }
    return recovered;
  }
  async recoverCompleted() {
    // One pass at a time: a second timer tick must not reconcile the same run alongside the first.
    if (this.active.size || this.recovering || this.stopping) return;
    this.recovering = true;
    try {
      await this.syncHistory();
      for (const run of this.db.runs()) {
        if (this.active.size || this.stopping) return;
        // Every download run, with or without the browser: the person may have saved the PDF themselves.
        if (!run.download || !['completed', 'failed'].includes(run.status) || !run.download.items.some(i => i.status === 'failed' || i.status === 'pending')) continue;
        const control = new AbortController();
        this.recovery.set(run.id, control);
        // Its own folder: a resume of the same run stages its files under the run's id.
        const staging = join(this.db.root, 'downloads', `recover-${run.id}`);
        try {
          await mkdir(staging, {recursive:true});
          const recovered = await this.reconcile(run, staging, AbortSignal.any([control.signal, AbortSignal.timeout(30000)]));
          // A resume that began meanwhile owns the run's state now.
          if (recovered && !this.active.has(run.id)) { this.summarize(run); this.save(run, 'changed'); }
        } catch (error) {
          if (!control.signal.aborted) throw error;
        } finally { await rm(staging, {recursive:true, force:true}); this.recovery.delete(run.id); }
      }
    } finally { await this.settleHistory(); this.recovering = false; }
  }
  async syncHistory() {
    if (this.stopping) return;
    if (this.historySync) return this.historySync;
    this.historySync = this.updateHistory();
    try { await this.historySync; } finally { this.historySync = undefined; }
  }
  private async updateHistory() {
    // Read every download run, including older runs outside the UI's 100-run window.
    const runs = (this.db.db.prepare("SELECT data FROM runs WHERE json_type(data,'$.download')='object'")
      .all() as { data: string }[]).map(row => JSON.parse(row.data) as Run);
    const verified = new Map<string, boolean>();
    for (const previous of runs) {
      if (this.stopping) return;
      if (this.active.has(previous.id)) continue;
      const unresolved = previous.download!.items.filter(item => !["completed", "existing"].includes(item.status));
      for (const item of unresolved) {
        if (!verified.has(item.workId)) verified.set(item.workId, await this.existing(item.workId));
        if (this.stopping) return;
      }
      // A new run/resume may have started while the files were being checked.
      if (this.active.has(previous.id)) continue;
      const run = this.db.run(previous.id);
      let changed = false;
      for (const item of run.download!.items) {
        if (["completed", "existing"].includes(item.status) || !verified.get(item.workId)) continue;
        item.status = "completed";
        item.message = "연결된 보관 PDF 검증됨";
        delete item.errorCode;
        changed = true;
      }
      if (changed) {
        this.summarize(run);
        this.save(run, "changed");
      }
    }
  }
  private summarize(run: Run) {
    const items = run.download!.items, failed = items.filter(i => i.status === 'failed').length;
    run.message = `${run.status === 'cancelled' ? '중단 · ' : ''}새 PDF ${items.filter(i => i.status === 'completed').length}편 · 기존 ${items.filter(i => i.status === 'existing').length}편 · 제외 ${items.filter(i => i.status === 'skipped').length}편 · 실패 ${failed}편${run.status !== 'completed' ? ' · 재개 가능' : failed ? ' · 실패 항목 재시도 가능' : ''}`;
  }
  private targets(target: DownloadTarget, limited = true): Work[] {
    this.db.project(target.projectId);
    let works = (this.db.db.prepare("SELECT w.data FROM works w JOIN project_works pw ON pw.work_id=w.id WHERE pw.project_id=? AND json_extract(pw.state,'$.screening')='included' ORDER BY w.id")
      .all(target.projectId) as { data: string }[]).map(r => this.db.get((JSON.parse(r.data) as Work).id));
    if (target.scope === "selected") {
      const ids = new Set(target.ids || []);
      if (!ids.size || [...ids].some(id => !works.some(w => w.id === id)))
        throw new AppError("DOWNLOAD_TARGET", "이 프로젝트의 아카이브에 저장된 문헌을 선택하세요.");
      works = works.filter(w => ids.has(w.id));
    } else if (target.scope === "topic" || target.scope === "unclassified") {
      if (target.scope === "topic" && !this.db.db.prepare("SELECT id FROM archive_topics WHERE id=? AND project_id=?").get(target.scopeId || "", target.projectId))
        throw new AppError("DOWNLOAD_TARGET", "이 프로젝트의 분류를 선택하세요.");
      const memberships = new Map((this.db.db.prepare("SELECT work_id,topic_id FROM archive_topic_works WHERE project_id=?")
        .all(target.projectId) as { work_id: string; topic_id: string }[]).map(r => [r.work_id, r.topic_id]));
      works = works.filter(w => target.scope === "unclassified" ? !memberships.has(w.id) : memberships.get(w.id) === target.scopeId);
    } else if (target.scope === "collection") {
      if (!this.db.collections(target.projectId).some(c => c.id === target.scopeId))
        throw new AppError("DOWNLOAD_TARGET", "이 프로젝트의 컬렉션을 선택하세요.");
      const members = new Set((this.db.db.prepare("SELECT work_id FROM collection_works WHERE collection_id=?").all(target.scopeId!) as { work_id: string }[]).map(r => r.work_id));
      works = works.filter(w => members.has(w.id));
    } else if (target.scope !== "archive") throw new AppError("DOWNLOAD_TARGET", "원문 확보 범위를 확인하세요.");
    if (limited && works.length > 1000) throw new AppError("DOWNLOAD_LIMIT", "한 번에 1,000편 이하를 선택하세요.");
    return works;
  }
  private async existing(workId: string, signal?: AbortSignal) {
    return hasValidPdf(this.db, workId, signal);
  }
  async missing(target: DownloadTarget): Promise<MissingPdfs> {
    const works = this.targets(target, false);
    const items: MissingPdfs["items"] = [];
    let existing = 0, books = 0, shelf = 0;
    const held = new Set<string>();
    for (const work of works) {
      if (await this.existing(work.id)) { existing++; continue; }
      const inShelf = this.shelf?.match(work) || [];
      if (inShelf[0]?.own) {
        held.add(work.id);
        items.push({ workId: work.id, title: work.title, status: "missing", message: `${SHELF_UNREACHABLE} 다운로드하지 않습니다.` });
        continue;
      }
      if (inShelf.length === 1) shelf++;
      if (!inShelf.length && !target.includeBooks && isBook(work)) books++;
      else items.push({ workId: work.id, title: work.title, status: "untried", message: inShelf.length ? `서고에서 찾음 · ${inShelf.length === 1 ? "다운로드 없이 연결할 수 있습니다." : `후보 ${inShelf.length}개 · 직접 확인 후 연결하세요.`}` : "아직 원문 확보를 시도하지 않았습니다.", ...(inShelf.length ? { shelf: inShelf.map(({ fileId, name, folder }) => ({ fileId, name, folder })) } : {}) });
    }
    // Attachment verification is authoritative. History only supplies an explanation,
    // including runs older than the snapshot's 100-run window.
    const runs = (this.db.db.prepare("SELECT data FROM runs WHERE project_id=? AND json_type(data,'$.download')='object' ORDER BY json_extract(data,'$.createdAt') DESC, rowid DESC")
      .all(target.projectId) as { data: string }[]).map(row => JSON.parse(row.data) as Run);
    const latest = new Map<string, PdfDownloadItem>();
    for (const run of [...runs.filter(r => this.active.has(r.id)), ...runs.filter(r => !this.active.has(r.id))]) {
      for (const item of run.download!.items) if (!latest.has(item.workId)) latest.set(item.workId, item);
    }
    for (const item of items) {
      const attempt = latest.get(item.workId);
      if (!attempt || item.shelf || held.has(item.workId)) continue;
      if (attempt.status === "completed" || attempt.status === "existing") {
        item.status = "missing";
        item.message = "이전에 연결한 PDF를 찾거나 검증할 수 없습니다. 다시 연결하세요.";
      } else {
        item.status = attempt.status;
        item.message = attempt.message;
      }
    }
    items.sort((a, b) => a.title.localeCompare(b.title, "ko") || a.workId.localeCompare(b.workId));
    const directory = this.db.pref<string>("pdfDownloadDirectory");
    return { total: works.length, existing, books, eligible: items.length, ...(shelf ? { shelf } : {}), items, ...(directory ? { downloadDirectory: directory } : {}), sciHub: this.sciHub() };
  }
  async preview(target: DownloadTarget): Promise<PdfDownloadPreview> {
    const works = this.targets(target);
    let existing = 0, books = 0, shelf = 0;
    for (const work of works) {
      if (await this.existing(work.id)) existing++;
      else if (this.shelf?.match(work).length === 1) shelf++;
      else if (!target.includeBooks && isBook(work)) books++;
    }
    const directory = this.db.pref<string>('pdfDownloadDirectory');
    return { total: works.length, existing, books, eligible: works.length - existing - books - shelf, ...(shelf ? { shelf } : {}), ...(directory ? {downloadDirectory:directory} : {}) };
  }
  start(target: DownloadTarget) {
    if (this.active.size) throw new AppError("BUSY", "원문 확보 작업이 진행 중입니다.");
    this.yieldRecovery();
    const works = this.targets(target);
    if (!works.length) throw new AppError("DOWNLOAD_EMPTY", "대상 아카이브에 문헌이 없습니다.");
    if (target.downloadDirectory) this.rememberDirectory(target.downloadDirectory);
    if (target.useSciHub !== undefined || target.sciHubMirrors) this.rememberSciHub(target.useSciHub ?? this.sciHub().enabled, target.sciHubMirrors);
    target = {...target, downloadDirectory:target.downloadDirectory || this.db.pref<string>('pdfDownloadDirectory')};
    const run: Run = {
      id: randomUUID(), projectId: target.projectId, mode: "search", query: `PDF 원문 확보 (${works.length}편)`,
      seedProfileId: null, inputIds: works.map(w => w.id), filters: { ...DEFAULT_FILTERS },
      status: "queued", createdAt: now(), updatedAt: now(), calls: 0, maxCalls: 0,
      maxCandidates: works.length, total: works.length, count: 0, message: "원문 확보 준비",
      tasks: [], rankingVersion: "fulltext-v1",
      download: { includeBooks: !!target.includeBooks, useBrowser: !!target.useBrowser, useSciHub: !!target.useSciHub, ...(target.interactive === false ? { interactive: false } : {}), downloadDirectory: target.downloadDirectory, items: works.map(w => ({ workId: w.id, title: w.title, status: "pending", message: "대기 중" })) },
    };
    this.db.saveRun(run);
    void this.execute(run.id);
    return run;
  }
  control(id: string, action: string, useBrowser?: boolean, downloadDirectory?: string, useSciHub?: boolean) {
    if (action === "cancel") { this.active.get(id)?.abort(); return; }
    if (action === "skip") { this.currentItems.get(id)?.abort(new AppError("DOWNLOAD_SKIPPED", "사용자가 이 문헌을 건너뛰었습니다.")); return; }
    if (action !== "resume") throw new AppError("INVALID", "원문 확보는 재시도로 이어갈 수 있습니다.");
    if (this.active.size) throw new AppError("BUSY", "원문 확보 작업이 진행 중입니다.");
    this.yieldRecovery();
    const run = this.db.run(id);
    if (!run.download) throw new AppError("INVALID", "원문 확보 작업이 아닙니다.");
    if (useBrowser !== undefined) run.download.useBrowser = useBrowser;
    if (useSciHub !== undefined) run.download.useSciHub = useSciHub;
    if (downloadDirectory !== undefined) { this.rememberDirectory(downloadDirectory); run.download.downloadDirectory = downloadDirectory; }
    else run.download.downloadDirectory ||= this.db.pref<string>('pdfDownloadDirectory');
    for (const item of run.download.items) {
      if (["pending", "running", "failed"].includes(item.status)) {
        item.status = "pending"; item.message = "재시도 대기";
      }
    }
    run.status = "queued";
    this.db.saveRun(run);
    void this.execute(id);
  }
  private save(run: Run, type: Exclude<AppEvent["type"], "chat" | "genealogy" | "research" | "attention" | "passages" | "answer"> = "progress") {
    run.count = run.download!.items.filter(i => i.status === "completed" || i.status === "existing").length;
    run.updatedAt = now();
    this.db.saveRun(run);
    this.emit({ type, runId: run.id });
  }
  /**
   * Settle an item without downloading: a verified PDF first, then the shelf's copy,
   * which is only linked. Returns false when the paper has to be downloaded.
   */
  private async settle(item: PdfDownloadItem, work: Work, signal: AbortSignal) {
    if (await this.existing(work.id, signal)) { item.status = "existing"; item.message = "검증한 보관 PDF 있음"; return true; }
    const inShelf = this.shelf?.match(work) || [];
    if (!inShelf.length) return false;
    if (inShelf.length > 1) { item.status = "skipped"; item.message = `서고에 후보 ${inShelf.length}개 · 직접 확인 후 연결하세요.`; return true; }
    try { this.shelf!.attach(inShelf[0].fileId, work.id); }
    catch (error) {
      if (!(error instanceof AppError)) throw error;
      item.status = "failed"; item.errorCode = error.code; item.message = `${error.message} 다운로드하지 않았습니다.`;
      return true;
    }
    delete item.errorCode;
    // The paper's own shelf file is already linked; the shelf itself is unreachable (e.g. an unmounted NAS).
    if (inShelf[0].own && !await this.existing(work.id, signal)) { item.status = "skipped"; item.message = `${SHELF_UNREACHABLE} 다운로드하지 않았습니다.`; return true; }
    item.status = "completed"; item.message = `서고 PDF 연결 · 다운로드 없음 (${inShelf[0].folder})`;
    return true;
  }
  /** Sci-Hub over HTTP, then in Chrome when a person can finish what stopped it, such as a robot check. */
  private async retrieveSciHub(work: Work, mirrors: string[], path: string, signal: AbortSignal, progress: (message: string) => void,
    validate: (candidate: RetrievedPdf) => Promise<void>, browse: ((start: string) => RetrievalOptions) | null): Promise<RetrievedPdf> {
    try { return await this.engine.sciHub(work, mirrors, path, signal, progress, validate); }
    catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof SciHubError) || !error.page || !browse || !this.browser) throw error;
      const mirror = new URL(error.page).hostname;
      // Nothing answers the check for the person: Chrome waits while they complete it in the tab.
      progress('앱 전용 Chrome에서 Sci-Hub 미러 열기 · 로봇 확인이 나오면 그 창에서 직접 완료하세요');
      try { return { ...await this.browser.retrieve(work, path, signal, progress, validate, browse(error.page)), mirror }; }
      catch (chrome) {
        signal.throwIfAborted();
        throw chrome instanceof AppError ? new SciHubError(chrome.code, `Sci-Hub(${mirror}) · ${chrome.message}`) : error;
      }
    }
  }
  /** One paper's PDF by every route allowed: public copies and publisher pages, the app's Chrome, then Sci-Hub mirrors. */
  private async obtain(work: Work, path: string, staging: string, signal: AbortSignal, progress: (message: string) => void, validate: (candidate: RetrievedPdf) => Promise<void>,
    options: { browser: boolean; interactive: boolean; mirrors: string[] }, chrome: { error?: AppError }): Promise<RetrievedPdf> {
    let failure: unknown;
    // Public copies need no browser; Chrome opens only the papers they leave.
    try { return await this.engine.retrieve(work, path, signal, progress, validate); }
    catch (error) { signal.throwIfAborted(); failure = error; }
    // Each browser attempt saves into a folder of its own inside the run's staging.
    const browse = (start?: string): RetrievalOptions => ({ downloads: join(staging, "chrome", randomUUID()), rejected: join(staging, "chrome-rejected"),
      interactive: options.interactive, ...(start ? { start } : {}) });
    const browser = options.browser ? this.browser : undefined;
    if (browser) {
      if (chrome.error) failure = chrome.error;
      else try { return await browser.retrieve(work, path, signal, progress, validate, browse()); }
      catch (error) {
        signal.throwIfAborted();
        const chromeFailure = error instanceof AppError ? error : new AppError("CHROME_TIMEOUT", "Chrome 원문 확보 시간이 초과되었습니다.");
        failure = chromeFailure;
        // Only a Chrome that cannot run at all disables it for the run.
        // A closed window, slow page or failed command must not poison later items.
        if (["CHROME_MISSING", "CHROME_LAUNCH"].includes(chromeFailure.code)) {
          chrome.error = chromeFailure;
          this.emit({type:"service-error", message:chromeFailure.message});
        }
      }
    }
    if (options.mirrors.length) {
      try { return await this.retrieveSciHub(work, options.mirrors, path, signal, progress, validate, browser && !chrome.error ? browse : null); }
      catch (error) {
        signal.throwIfAborted();
        const earlier = failure instanceof AppError ? failure.message : '공개 원문·출판사 경로에서 PDF를 확보하지 못했습니다.';
        failure = new AppError(error instanceof AppError ? error.code : 'SCIHUB_UNAVAILABLE', `${earlier} · ${error instanceof AppError ? error.message : 'Sci-Hub 미러에서도 PDF를 받지 못했습니다.'}`);
      }
    }
    throw failure;
  }
  /**
   * PDFs for papers that keep one already (출판본 확인): the same routes and checks as a
   * download run, but nothing is attached. `accept` may refuse a candidate, and the next
   * route is tried. Chrome is let go when `fn` ends.
   */
  async borrow<T>(options: { useBrowser: boolean }, fn: (fetch: (work: Work, path: string, signal: AbortSignal, progress: (message: string) => void,
    accept: (inspected: Extracted, candidate: RetrievedPdf) => Promise<void>) => Promise<RetrievedPdf>) => Promise<T>): Promise<T> {
    const staging = join(this.db.root, "downloads", `published-${randomUUID()}`);
    const chrome: { error?: AppError } = {};
    const { enabled, mirrors } = this.sciHub();
    await mkdir(staging, { recursive: true });
    this.yieldRecovery();
    try {
      return await fn((work, path, signal, progress, accept) => this.obtain(work, path, staging, signal, progress,
        async (candidate) => accept(await this.validate(work, path, signal, candidate), candidate),
        { browser: options.useBrowser, interactive: true, mirrors: enabled ? mirrors : [] }, chrome));
    } finally {
      await this.browser?.release?.().catch(() => {});
      await rm(staging, { recursive: true, force: true }).catch(() => {});
    }
  }
  private isArchived(projectId: string, workId: string) {
    return this.db.state(projectId, workId).screening === "included" &&
      !!this.db.db.prepare("SELECT 1 FROM project_works WHERE project_id=? AND work_id=?").get(projectId, workId);
  }
  async execute(id: string) {
    const control = new AbortController();
    this.active.set(id, control);
    const signal = control.signal;
    const run = this.db.run(id);
    let current: PdfDownloadItem | undefined;
    const chrome: { error?: AppError } = {};
    run.status = "running";
    this.save(run);
    try {
      const staging = join(this.db.root, "downloads", id);
      await mkdir(staging, { recursive: true });
      // The shelf comes first: settle every paper it holds before Chrome, the download folder or the network.
      let settled = 0;
      for (const item of this.shelf ? run.download!.items : []) {
        signal.throwIfAborted();
        if (item.status !== "pending" || !this.isArchived(run.projectId, item.workId)) continue;
        const work = this.db.get(item.workId);
        if (this.shelf!.match(work).length && await this.settle(item, work, signal)) settled++;
      }
      if (settled) this.save(run, "changed");
      await this.reconcile(run, staging, signal).catch(() => { signal.throwIfAborted(); });
      for (const [index, item] of run.download!.items.entries()) {
        signal.throwIfAborted();
        if (item.status !== "pending") continue;
        current = item;
        const itemControl = new AbortController();
        this.currentItems.set(id, itemControl);
        const itemSignal = AbortSignal.any([signal, itemControl.signal]);
        const path = join(staging, randomUUID() + ".part");
        try {
          if (!this.isArchived(run.projectId, item.workId)) {
            item.status = "skipped"; item.message = "아카이브에서 제거된 문헌"; continue;
          }
          const work = this.db.get(item.workId);
          // Check again right before any network request: indexing may have reached the file since.
          if (await this.settle(item, work, itemSignal)) continue;
          if (!run.download!.includeBooks && isBook(work)) { item.status = "skipped"; item.message = "책·챕터 기본 제외"; continue; }
          item.status = "running";
          run.message = `원문 ${index + 1}/${run.total} · ${item.title}`;
          this.save(run);
          const progress = (message: string) => {
            item.message = message;
            run.message = `${index + 1}/${run.total} · ${message} · ${item.title}`;
            this.save(run);
          };
          const validate = async (candidate: RetrievedPdf) => { await this.validate(work, path, itemSignal, candidate); };
          const retrieved = await this.obtain(work, path, staging, itemSignal, progress, validate, {
            browser: !!run.download!.useBrowser, interactive: run.download!.interactive !== false, mirrors: run.download!.useSciHub ? this.sciHub().mirrors : [],
          }, chrome);
          await this.attach(run, item, work, path, itemSignal, retrieved);
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof AppError && error.code === "SHELF_OFFLINE") {
            item.status = "pending"; item.message = error.message;
            this.emit({type:"service-error", message:error.message});
            throw error;
          }
          if (error instanceof AppError) item.errorCode = error.code;
          item.status = itemControl.signal.aborted ? "skipped" : "failed";
          item.message = itemControl.signal.aborted ? "사용자가 이 문헌을 건너뛰었습니다." : error instanceof AppError ? error.message : (error as Error)?.name === "TimeoutError"
            ? "논문당 조회 시간이 초과되었습니다. 재시도하거나 원문을 직접 연결하세요."
            : "원문 서버 연결 또는 PDF 저장·검증에 실패했습니다. 재시도하거나 직접 연결하세요.";
        } finally {
          this.currentItems.delete(id);
          await rm(path, { force: true });
          this.save(run, "progress");
        }
      }
      await this.reconcile(run, staging, signal, [join(staging, "chrome-rejected")]).catch(() => { signal.throwIfAborted(); });
      run.status = "completed";
    } catch {
      run.status = signal.aborted ? "cancelled" : "failed";
      if (current?.status === "running") { current.status = "pending"; current.message = "중단됨 · 재개 가능"; }
    } finally {
      await this.browser?.release?.().catch(() => {});
      await rm(join(this.db.root, "downloads", id), { recursive: true, force: true }).catch(() => {});
      this.summarize(run);
      this.save(run, "changed");
      this.active.delete(id);
      await this.settleHistory();
    }
  }
}
