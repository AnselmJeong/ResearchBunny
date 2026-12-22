import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AppError, now, type AppEvent, type LibraryState, type Work } from "../../shared/types";
import type { PassageSearchResult } from "../../shared/passages";
import { foldText, quoteIn } from "../passages/answer";
import { rrf } from "../shelf/search";
import type { Library } from "../db/database";
import type { OpenAlex } from "../providers/openalex";
import type { PdfDownloads } from "../fulltext/jobs";
import type { GenealogyStore } from "../genealogy/store";
import { Meter, type GenealogyAI } from "../genealogy/llm";
import { EPUB_CSS, renderFiles } from "../genealogy/render";
import { VANCOUVER_CSL } from "../genealogy/csl";
import type { FetchLike } from "../search/web-search";
import {
  DEPTHS,
  OPEN_FLAGS,
  RESEARCH_BASIS,
  RESEARCH_STEPS,
  RESEARCH_STEP_NAMES,
  evidenceIds,
  expandRanges,
  mapMarks,
  reportOrder,
  withoutMarks,
  type Research,
  type ResearchEvidence,
  type ResearchFlag,
  type ResearchJob,
  type ResearchPaper,
  type ResearchQuestion,
  type ResearchReview,
  type ResearchSection,
  type ResearchSettings,
  type ResearchStep,
  type ResearchSynthesis,
  type ResearchView,
} from "../../shared/research";
import {
  CHECK_INSTRUCTION,
  CHECK_SCHEMA,
  CRITIC_SCHEMA,
  EVIDENCE_INSTRUCTION,
  EVIDENCE_SCHEMA,
  JUDGE_INSTRUCTION,
  JUDGE_SCHEMA,
  PLAN_SCHEMA,
  SECTION_SCHEMA,
  SUMMARY_SCHEMA,
  SYNTHESIS_SCHEMA,
  checkShape,
  criticInstruction,
  criticLenses,
  criticShape,
  evidenceShape,
  judgeShape,
  planInstruction,
  planShape,
  reviseInstruction,
  sectionInstruction,
  sectionShape,
  summaryInstruction,
  summaryShape,
  synthesisInstruction,
  synthesisShape,
} from "./prompts";
import { PaperReader } from "./reader";
import { bibliography, reportFileName, reportMarkdown } from "./report";
import { EMPTY_RESEARCH_OUTPUTS, type ResearchStore } from "./store";
import { applyPatches, dropNumericCitations, numericCitations, rankPassages, sentencesOf, strayNumbers, type Passage, type Patch } from "./text";

export interface ResearchDeps {
  db: Library;
  store: ResearchStore;
  ai: GenealogyAI;
  oa: Pick<OpenAlex, "page">;
  downloads: PdfDownloads;
  /** PMC full texts already fetched for genealogy reports. */
  texts: GenealogyStore;
  workerPath: string;
  emit: (event: AppEvent) => void;
  /** Hybrid search of the shelf's passages. */
  search: (query: string, options: { limit: number; perWork: number; works?: Set<string>; signal: AbortSignal }) => Promise<PassageSearchResult>;
  /** Papers in a shelf folder and its subfolders. */
  folderWorks: (folderId: string) => string[];
  /** Which of the papers have passages in the shelf index. */
  indexed: (ids: string[]) => Set<string>;
  /** False while a configured shelf is offline: downloads would have nowhere to go. */
  shelfWritable: () => Promise<boolean>;
  /** Other work that must not overlap a download (discovery, imports, sorting). */
  busy: () => boolean;
  fetcher?: FetchLike;
  tools?: () => { pandoc: string | null; typst: string | null };
  /** Milliseconds between looks at a running download; tests shorten it. */
  pollMs?: number;
}

/** Stops the job without calling it a failure. */
class Pause extends Error {}

/** Questions, sections or batches handled at the same time. */
const CONCURRENCY = 3;
/** PDFs outside the shelf index read for a collection or archive report. */
const DIRECT_PDFS = 40;
const LEDGER = 400;
/** AI errors that spoil one answer, not the job. */
const LOCAL_ERRORS = new Set(["AI_FORMAT", "AI_REFUSAL"]);
const isLocal = (error: unknown): error is AppError => error instanceof AppError && LOCAL_ERRORS.has(error.code);

async function pool<T>(items: T[], size: number, run: (item: T) => Promise<void>) {
  let next = 0;
  let failed: unknown;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length && failed === undefined) {
      const item = items[next++];
      try {
        await run(item);
      } catch (error) {
        failed ??= error;
      }
    }
  }));
  if (failed !== undefined) throw failed;
}

export const paperLabel = (p: Pick<ResearchPaper, "authors" | "year" | "title">) => {
  const first = p.authors[0];
  const name = first ? (first.includes(",") ? first.split(",")[0] : first.split(/\s+/).at(-1)!) : "Unknown";
  return `${name}${p.authors.length > 1 ? " et al." : ""} (${p.year ?? "n.d."}) ${p.title}`;
};

/**
 * Deep reports: a question is split, answered from the shelf's passages,
 * filled in with new papers, argued in sections whose every finding names a
 * checked quote, criticised, and checked sentence by sentence.
 */
export class ResearchEngine {
  active = new Map<string, AbortController>();
  private reader: PaperReader;
  constructor(private deps: ResearchDeps) {
    this.reader = new PaperReader(deps);
    for (const r of deps.store.all())
      if (r.job?.status === "running") {
        r.job = { ...r.job, status: "interrupted", message: "앱 종료로 중단되었습니다. 저장된 지점에서 이어서 진행할 수 있습니다." };
        deps.store.save(r);
      }
  }
  get store() {
    return this.deps.store;
  }

  // --- views and commands ---

  view(id: string): ResearchView {
    const research = this.store.get(id);
    const evidence = this.store.state(id, "evidence") ?? [];
    const texts = this.store.texts(id);
    const keyOf = new Map(evidence.map((e) => [e.id, e.key]));
    const cited = new Set(Object.values(texts).flatMap(evidenceIds).map((e) => keyOf.get(e)));
    const counts = new Map<string, number>();
    for (const e of evidence) counts.set(e.key, (counts.get(e.key) ?? 0) + 1);
    return {
      research,
      questions: this.store.state(id, "questions") ?? [],
      papers: this.store.papers(id).map((p) => ({ ...p, evidence: counts.get(p.key) ?? 0, cited: cited.has(p.key), received: this.received(p) })),
      evidence: evidence.map((e) => ({ ...e, text: undefined })),
      synthesis: this.store.state(id, "synthesis"),
      texts,
      review: this.store.state(id, "review"),
      outputs: this.store.state(id, "outputs") ?? EMPTY_RESEARCH_OUTPUTS,
      coverage: this.store.state(id, "coverage"),
      scopeName: this.scopeName(research),
    };
  }

  /** Read without its full text, and a PDF is there now. */
  private received(p: ResearchPaper) {
    return !!p.workId && !!p.request && (p.basis === "abstract" || p.basis === "none") && this.deps.db.attachments(p.workId).some((a) => a.exists && !p.request!.tried?.includes(a.hash) && existsSync(a.path));
  }

  private scopeName(r: Research) {
    const scope = r.settings.scope;
    if (scope.kind === "shelf") return "서고 전체";
    if (scope.kind === "archive") return "이 프로젝트의 아카이브";
    if (scope.kind === "collection") return `컬렉션 · ${this.deps.db.collections(r.projectId).find((c) => c.id === scope.collectionId)?.name ?? "삭제됨"}`;
    const folder = this.deps.db.db.prepare("SELECT rel_path FROM shelf_folders WHERE id=?").get(scope.folderId) as { rel_path: string } | undefined;
    return `서고 폴더 · ${folder ? folder.rel_path || "수신함" : "사라진 폴더"}`;
  }

  create(projectId: string, settings: ResearchSettings) {
    const r = this.store.create(projectId, settings);
    // A scope that no longer exists is refused before any AI call.
    try {
      this.scopeIds(r);
    } catch (error) {
      this.store.remove(r.id);
      throw error;
    }
    return r;
  }

  update(id: string, patch: { title?: string; settings?: Partial<ResearchSettings> }) {
    if (this.active.has(id)) throw new AppError("BUSY", "진행 중에는 설정을 바꿀 수 없습니다. 멈춘 뒤 바꾸세요.");
    const r = this.store.get(id);
    if (patch.title?.trim()) r.title = patch.title.trim();
    if (patch.settings) r.settings = { ...r.settings, ...patch.settings };
    this.store.save(r);
    this.changed(id);
    return r;
  }

  remove(id: string) {
    if (this.active.has(id)) throw new AppError("BUSY", "진행 중인 리서치를 멈춘 뒤 삭제하세요.");
    this.store.remove(id);
  }

  /** The person's version of the questions; what was collected and written for the old ones is dropped. */
  savePlan(id: string, questions: { id?: string; question: string; queries: string[]; counter?: string }[]) {
    if (this.active.has(id)) throw new AppError("BUSY", "진행 중에는 조사 계획을 바꿀 수 없습니다.");
    const r = this.store.get(id);
    const prior = new Map((this.store.state(id, "questions") ?? []).map((q) => [q.id, q]));
    let n = 0;
    const used = new Set(questions.map((q) => q.id));
    const fresh = () => {
      do n++;
      while (used.has(`Q${n}`) || prior.has(`Q${n}`));
      return `Q${n}`;
    };
    this.deps.db.transaction(() => {
      this.store.setState(id, "questions", questions.map((q) => {
        const old = q.id ? prior.get(q.id) : undefined;
        const text = q.question.trim();
        const queries = q.queries.map((x) => x.trim()).filter(Boolean);
        return this.question(old?.id ?? fresh(), text, old?.why ?? "", queries.length ? queries : [text], q.counter?.trim() ?? "");
      }));
      // The report cites the evidence dropped here, so it goes too; its files stay in the workspace.
      for (const key of ["evidence", "synthesis", "review", "reviewed"] as const) this.store.setState(id, key, null);
      this.store.clearTexts(id);
      this.store.setState(id, "rounds", null);
      this.store.setState(id, "judged", null);
      this.store.clearPapers(id);
      r.completed = { plan: r.completed.plan ?? now() };
      this.store.save(r);
    });
    this.changed(id);
  }

  waive(id: string, key: string, waived: boolean) {
    const paper = this.store.papers(id).find((p) => p.key === key);
    if (!paper?.request) throw new AppError("NOT_FOUND", "요청한 논문을 찾을 수 없습니다.");
    this.store.savePaper(id, { ...paper, request: { ...paper.request, status: waived ? "waived" : "needed" } });
    this.changed(id);
  }

  /** `update` takes in full texts that arrived since and writes the report anew from the larger ledger. */
  start(id: string, mode: "continue" | "update" | "render") {
    const r = this.store.get(id);
    this.free();
    let first: ResearchStep;
    if (mode === "render") {
      if (!r.completed.write) throw new AppError("NOT_READY", "아직 쓴 리포트가 없습니다.");
      first = "render";
    } else if (mode === "update") {
      if (!this.store.papers(id).some((p) => this.received(p))) throw new AppError("NOTHING_NEW", "새로 받은 원문이 없습니다. PDF를 연결한 뒤 다시 누르세요.");
      for (const step of ["synthesize", "write", "review", "render"] as const) delete r.completed[step];
      first = "synthesize";
    } else first = RESEARCH_STEPS.find((s) => !r.completed[s]) ?? "render";
    return this.launch(r, first, (signal, meter) => this.steps(r, first, signal, meter));
  }

  /** Changes one section as asked, checks it, and renders again. */
  rewrite(id: string, uid: string, request: string) {
    const r = this.store.get(id);
    const synthesis = this.store.state(id, "synthesis");
    if (!synthesis?.sections.some((s) => s.uid === uid && s.written)) throw new AppError("NOT_FOUND", "고칠 절을 찾을 수 없습니다.");
    if (!r.completed.write) throw new AppError("NOT_READY", "리포트를 새로 쓰는 중입니다. 이어서 진행해 끝낸 뒤 절을 고치세요.");
    this.free();
    return this.launch(r, "write", async (signal, meter) => {
      const section = synthesis.sections.find((s) => s.uid === uid)!;
      this.progress(r, { message: `‘${section.title}’ 고치는 중` });
      await this.writeSection(r, synthesis, section, signal, meter, request);
      this.progress(r, { step: "review", message: "고친 절의 인용 확인 중", calls: meter.calls });
      const review = this.reviewState(id);
      review.flags = review.flags.filter((f) => f.section !== uid);
      this.store.setState(id, "review", review);
      await this.checkSection(r, uid, signal, meter);
      this.finishReview(id, uid);
      // A review stopped halfway through other sections still has them to do.
      if (["summary", ...synthesis.sections.map((s) => s.uid)].every((x) => this.store.state(id, "reviewed")?.includes(x))) r.completed.review = now();
      this.tally(id);
      this.progress(r, { step: "render", message: "파일 만드는 중", calls: meter.calls });
      const summary = await this.render(r, signal);
      if (r.completed.review) r.completed.render = now();
      this.progress(r, { status: "completed", calls: meter.calls, message: `절을 고쳤습니다 · ${summary}` });
    });
  }

  output(id: string, kind: "epub" | "pdf" | "markdown" | "bib") {
    const path = this.store.state(id, "outputs")?.[kind];
    if (!path || !existsSync(path)) throw new AppError("NOT_FOUND", "아직 만든 파일이 없습니다. 파일 만들기를 다시 실행하세요.");
    return path;
  }
  workspace(id: string) {
    return this.store.get(id).workspace;
  }

  cancel(id: string) {
    this.active.get(id)?.abort();
  }
  close() {
    for (const control of this.active.values()) control.abort();
  }

  // --- job ---

  private free() {
    if (this.active.size) throw new AppError("BUSY", "진행 중인 리서치가 끝나거나 멈춘 뒤 실행하세요.");
  }
  private changed(id: string) {
    this.deps.emit({ type: "research", id });
  }
  private progress(r: Research, patch: Partial<ResearchJob>) {
    if (!r.job) return;
    r.job = { ...r.job, ...patch, updatedAt: now() };
    this.store.save(r);
    this.changed(r.id);
  }
  private launch(r: Research, step: ResearchStep, work: (signal: AbortSignal, meter: Meter) => Promise<void>) {
    r.job = { step, status: "running", message: `${RESEARCH_STEP_NAMES[step]} 준비 중`, done: 0, total: 0, calls: 0, startedAt: now(), updatedAt: now() };
    this.store.save(r);
    const control = new AbortController();
    this.active.set(r.id, control);
    const meter = new Meter({ maxCalls: r.settings.maxCalls, maxInputBytesPerCall: 900_000 });
    void work(control.signal, meter)
      .catch((error) => {
        const e = error instanceof AppError ? error : null;
        if (control.signal.aborted) this.progress(r, { status: "cancelled", calls: meter.calls, message: "멈춤 · 이미 만든 결과는 남아 있고 이어서 진행할 수 있습니다." });
        else if (error instanceof Pause || e?.code === "BUDGET") this.progress(r, { status: "paused", calls: meter.calls, message: (error as Error).message });
        else this.progress(r, { status: "failed", calls: meter.calls, message: e?.message ?? `작업을 완료하지 못했습니다: ${error instanceof Error ? error.message : String(error)}` });
      })
      .finally(() => {
        this.active.delete(r.id);
        this.changed(r.id);
      });
    return r;
  }

  private async steps(r: Research, first: ResearchStep, signal: AbortSignal, meter: Meter) {
    const run: Record<ResearchStep, () => Promise<string>> = {
      plan: () => this.plan(r, signal, meter),
      collect: () => this.collect(r, signal, meter),
      expand: () => this.expand(r, signal, meter),
      synthesize: () => this.synthesize(r, signal, meter),
      write: () => this.write(r, signal, meter),
      review: () => this.review(r, signal, meter),
      render: () => this.render(r, signal),
    };
    for (const step of RESEARCH_STEPS.slice(RESEARCH_STEPS.indexOf(first))) {
      signal.throwIfAborted();
      this.progress(r, { step, status: "running", message: `${RESEARCH_STEP_NAMES[step]} 시작`, done: 0, total: 0 });
      const summary = await run[step]();
      signal.throwIfAborted();
      r.completed[step] = now();
      this.progress(r, { calls: meter.calls, message: step === "render" ? summary : `${RESEARCH_STEP_NAMES[step]} 완료 · ${summary}` });
      if (step === "plan" && r.settings.pauseAtPlan) throw new Pause("조사 계획을 만들었습니다. 조사 계획 탭에서 확인하고 이어서 진행하세요.");
      if (step === "expand" && r.settings.waitForPdfs) {
        const waiting = this.store.papers(r.id).filter((p) => p.essential && p.request?.status === "needed" && !this.received(p));
        if (waiting.length) throw new Pause(`답을 좌우하는 논문 ${waiting.length}편의 원문을 받지 못했습니다. 문헌 탭에서 PDF를 넣고 이어서 진행하세요. 그대로 이어서 진행하면 초록만으로 씁니다.`);
      }
    }
    this.progress(r, { status: "completed", calls: meter.calls });
    this.deps.emit({ type: "research", id: r.id, finished: this.finished(r) });
  }

  private finished(r: Research) {
    const view = this.view(r.id);
    const cited = view.papers.filter((p) => p.cited).length;
    const needed = view.papers.filter((p) => p.request?.status === "needed").length;
    const open = view.review?.flags.filter((f) => OPEN_FLAGS.includes(f.kind)).length ?? 0;
    return {
      title: "리서치 리포트를 완성했습니다",
      body: [r.title, `인용 문헌 ${cited}편`, ...(needed ? [`직접 받을 논문 ${needed}편`] : []), ...(open ? [`확인할 문장 ${open}개`] : [])].join(" · "),
    };
  }

  // --- scope ---

  /** Papers the report may draw on; null is the whole shelf. */
  private scopeIds(r: Research): string[] | null {
    const { db } = this.deps;
    const scope = r.settings.scope;
    if (scope.kind === "shelf") return null;
    if (scope.kind === "folder") return this.deps.folderWorks(scope.folderId);
    if (scope.kind === "archive")
      return (db.db.prepare("SELECT work_id AS id FROM project_works WHERE project_id=? AND json_extract(state,'$.screening')='included'").all(r.projectId) as { id: string }[]).map((x) => x.id);
    if (!db.collections(r.projectId).some((c) => c.id === scope.collectionId)) throw new AppError("INVALID", "대상 컬렉션을 찾을 수 없습니다.");
    return (
      db.db
        .prepare("SELECT cw.work_id AS id FROM collection_works cw JOIN project_works pw ON pw.work_id=cw.work_id AND pw.project_id=? WHERE cw.collection_id=? AND json_extract(pw.state,'$.screening')!='trash'")
        .all(r.projectId, scope.collectionId) as { id: string }[]
    ).map((x) => x.id);
  }

  /** Text of scoped papers the shelf index does not hold: some PDFs, abstracts of the rest. */
  private async unindexed(r: Research, ids: string[], questions: ResearchQuestion[], signal: AbortSignal): Promise<Passage[]> {
    const indexed = this.deps.indexed(ids);
    const works = ids.filter((id) => !indexed.has(id)).map((id) => this.deps.db.get(id));
    if (!works.length) return [];
    const abstracts = works.flatMap((w) => this.reader.abstract(w));
    // The PDFs read here are those whose titles and abstracts fit the questions best.
    const order = rankPassages(works.map((w) => ({ id: w.id, workId: w.id, basis: "abstract", page: null, pageEnd: null, section: w.title, text: w.abstract ?? "" })), questions.flatMap((q) => q.queries), works.length, 1).map((p) => p.workId);
    const withPdf: string[] = [];
    for (const id of new Set([...order, ...works.map((w) => w.id)])) {
      if (withPdf.length >= DIRECT_PDFS) break;
      if (await this.reader.pdf(id)) withPdf.push(id);
    }
    const read = new Map<string, Passage[]>();
    let done = 0;
    await pool(withPdf, 2, async (id) => {
      signal.throwIfAborted();
      this.progress(r, { message: `서고 밖 PDF 읽는 중 · ${++done}/${withPdf.length}편` });
      const paper = await this.reader.read(this.deps.db.get(id), null, signal);
      if (paper.basis === "pdf") read.set(id, paper.passages);
    });
    return [...abstracts.filter((p) => !read.has(p.workId)), ...[...read.values()].flat()];
  }

  // --- plan ---

  private question(id: string, question: string, why: string, queries: string[], counter: string): ResearchQuestion {
    return { id, question, why, queries, counter, finding: "", sufficient: null, gaps: [], collected: false, error: "" };
  }

  private async plan(r: Research, signal: AbortSignal, meter: Meter): Promise<string> {
    this.progress(r, { message: "질문을 하위 질문과 검색어로 나누는 중" });
    const plan = await this.deps.ai.json({
      route: r.settings.routes.write,
      runId: r.id,
      meter,
      signal,
      schema: PLAN_SCHEMA,
      instruction: planInstruction(r.settings.depth),
      input: JSON.stringify({ question: r.settings.question, brief: r.settings.brief, reader: r.settings.reader, searched: this.scopeName(r) }),
      parse: (value) => planShape.parse(value),
    });
    this.deps.db.transaction(() => {
      this.store.setState(r.id, "questions", plan.questions.map((q, i) => this.question(`Q${i + 1}`, q.question, q.why, q.queries, q.counter)));
      this.store.setState(r.id, "evidence", []);
    });
    r.title = plan.title;
    return `하위 질문 ${plan.questions.length}개`;
  }

  private questions(id: string) {
    return this.store.state(id, "questions") ?? [];
  }
  private saveQuestion(id: string, questionId: string, patch: Partial<ResearchQuestion>) {
    this.store.setState(id, "questions", this.questions(id).map((q) => (q.id === questionId ? { ...q, ...patch } : q)));
  }

  // --- collect ---

  private async collect(r: Research, signal: AbortSignal, meter: Meter): Promise<string> {
    const all = this.questions(r.id);
    if (!all.length) throw new AppError("NOT_READY", "조사 계획이 없습니다. 하위 질문을 하나 이상 넣으세요.");
    const todo = all.filter((q) => !q.collected);
    const scope = this.scopeIds(r);
    if (scope && !scope.length) throw new AppError("EMPTY_SCOPE", "고른 범위에 논문이 없습니다. 범위를 바꾸거나 논문을 넣은 뒤 이어서 진행하세요.");
    const works = scope ? new Set(scope) : undefined;
    const outside = scope ? await this.unindexed(r, scope, all, signal) : [];
    const depth = DEPTHS[r.settings.depth];
    let done = all.length - todo.length;
    this.progress(r, { message: "서고 본문에서 근거 찾는 중", done, total: all.length });
    await pool(todo, CONCURRENCY, async (q) => {
      signal.throwIfAborted();
      const queries = [...q.queries, ...(q.counter ? [q.counter] : [])];
      const hits = new Map<string, Passage>();
      const lists: string[][] = [];
      for (const query of queries) {
        signal.throwIfAborted();
        const result = await this.deps.search(query, { limit: 20, perWork: 3, works, signal });
        this.store.setState(r.id, "coverage", { docs: result.coverage.docs, total: result.coverage.total, semantic: result.semantic, scope: scope?.length ?? null });
        if (!scope && result.coverage.total && !result.coverage.docs) throw new Pause("서고 PDF의 본문 색인이 아직 없습니다. 설정 → 서고에서 본문 색인을 켜고, 색인이 진행된 뒤 이어서 진행하세요.");
        lists.push(result.hits.map((h) => {
          const id = `s${h.passageId}`;
          hits.set(id, { id, workId: h.workId, basis: "pdf", attachmentId: h.attachmentId, page: h.page, pageEnd: h.pageEnd, section: h.section, text: h.text });
          return id;
        }));
      }
      const near = rankPassages(outside, queries, depth.passages);
      for (const p of near) hits.set(p.id, p);
      if (near.length) lists.push(near.map((p) => p.id));
      const passages = [...rrf(lists)].sort((a, b) => b[1] - a[1]).slice(0, depth.passages).map(([id]) => hits.get(id)!);
      await this.extract(r, q.id, passages, signal, meter);
      this.saveQuestion(r.id, q.id, { collected: true });
      this.progress(r, { done: ++done, calls: meter.calls, message: `서고 본문에서 근거 찾는 중 · 근거 ${this.store.state(r.id, "evidence")?.length ?? 0}건` });
    });
    const evidence = this.store.state(r.id, "evidence") ?? [];
    return `근거 ${evidence.length}건 · 문헌 ${new Set(evidence.map((e) => e.key)).size}편`;
  }

  /** Checked findings from passages, added to the ledger; the question learns what is still missing. */
  private async extract(r: Research, questionId: string, passages: Passage[], signal: AbortSignal, meter: Meter) {
    const q = this.questions(r.id).find((x) => x.id === questionId)!;
    if (!passages.length) {
      if (q.sufficient === null) this.saveQuestion(r.id, q.id, { sufficient: false, finding: "", gaps: q.queries.slice(0, 2).map((query) => ({ need: q.question, query })) });
      return;
    }
    const works = new Map([...new Set(passages.map((p) => p.workId))].map((id) => [id, this.deps.db.get(id)]));
    try {
      const reply = await this.deps.ai.json({
        route: r.settings.routes.cards,
        runId: r.id,
        meter,
        signal,
        schema: EVIDENCE_SCHEMA,
        instruction: EVIDENCE_INSTRUCTION,
        input: JSON.stringify({
          mainQuestion: r.settings.question,
          brief: r.settings.brief,
          subQuestion: q.question,
          why: q.why,
          ...(q.finding ? { priorFinding: q.finding } : {}),
          passages: passages.map((p, i) => ({ n: i + 1, paper: paperLabel(works.get(p.workId)!), readFrom: RESEARCH_BASIS[p.basis], section: p.section, text: p.text })),
        }),
        parse: (value, attempt) => {
          const parsed = evidenceShape.parse(value);
          const kept = parsed.findings.filter((f) => {
            const p = passages[f.n - 1];
            return p && quoteIn(f.quote, p.text) && !strayNumbers(f.claim, [p.text, works.get(p.workId)!.title, String(works.get(p.workId)!.year ?? "")]).length;
          });
          if (!attempt && parsed.findings.length && kept.length < parsed.findings.length / 2)
            throw new Error(`${parsed.findings.length - kept.length} of ${parsed.findings.length} findings had a quote that is not an exact excerpt of passage n, or a number the passage does not contain; copy quotes character for character`);
          return { ...parsed, findings: kept };
        },
      });
      this.deps.db.transaction(() => {
        this.record(r, q.id, reply.findings.map((f) => ({ ...f, passage: passages[f.n - 1], work: works.get(passages[f.n - 1].workId)! })));
        this.saveQuestion(r.id, q.id, { finding: reply.finding.trim(), sufficient: reply.sufficient, gaps: reply.gaps, error: "" });
      });
    } catch (error) {
      if (!isLocal(error)) throw error;
      // One unusable answer leaves this question to the new-paper search, not the whole report undone.
      this.saveQuestion(r.id, q.id, { sufficient: false, error: error.message, gaps: q.gaps.length ? q.gaps : q.queries.slice(0, 1).map((query) => ({ need: q.question, query })) });
    }
  }

  private record(r: Research, questionId: string, found: { claim: string; quote: string; kind: string; stance: ResearchEvidence["stance"]; passage: Passage; work: Work }[]) {
    const evidence = this.store.state(r.id, "evidence") ?? [];
    const papers = new Map(this.store.papers(r.id).map((p) => [p.workId, p]));
    let next = Math.max(0, ...evidence.map((e) => Number(e.id.slice(1)))) + 1;
    for (const f of found) {
      let paper = papers.get(f.work.id);
      if (!paper) {
        paper = this.store.paperFrom(f.work, { origin: this.screening(r.projectId, f.work.id) === "included" ? "archive" : "shelf", basis: f.passage.basis });
        papers.set(f.work.id, paper);
        this.store.savePaper(r.id, paper);
      }
      const quote = foldText(f.quote);
      const same = evidence.find((e) => e.key === paper.key && (foldText(e.quote).includes(quote) || quote.includes(foldText(e.quote))));
      if (same) {
        if (!same.questions.includes(questionId)) same.questions.push(questionId);
        // The same finding, now read in the full text: the citation gains its page.
        if (same.basis === "abstract" && f.passage.basis !== "abstract")
          Object.assign(same, { quote: f.quote.trim(), basis: f.passage.basis, attachmentId: f.passage.attachmentId ?? null, page: f.passage.page, pageEnd: f.passage.pageEnd, section: f.passage.section, text: f.passage.text.slice(0, 2400) });
        continue;
      }
      evidence.push({
        id: `E${next++}`,
        key: paper.key,
        questions: [questionId],
        claim: f.claim,
        quote: f.quote.trim(),
        kind: f.kind,
        stance: f.stance,
        basis: f.passage.basis,
        attachmentId: f.passage.attachmentId ?? null,
        page: f.passage.page,
        pageEnd: f.passage.pageEnd,
        section: f.passage.section,
        text: f.passage.text.slice(0, 2400),
      });
    }
    this.store.setState(r.id, "evidence", evidence);
  }

  private screening(projectId: string, workId: string): LibraryState["screening"] | null {
    const row = this.deps.db.db.prepare("SELECT json_extract(state,'$.screening') AS s FROM project_works WHERE project_id=? AND work_id=?").get(projectId, workId) as { s: LibraryState["screening"] } | undefined;
    return row?.s ?? null;
  }

  // --- expand ---

  private async expand(r: Research, signal: AbortSignal, meter: Meter): Promise<string> {
    const rounds = DEPTHS[r.settings.depth].rounds;
    if (r.settings.expand)
      for (let round = this.store.state(r.id, "rounds") ?? 0; round < rounds; round++) {
        // Papers added before an interruption are finished first.
        await this.readNew(r, signal, meter);
        const added = this.store.papers(r.id).filter((p) => p.reason).length;
        const room = Math.ceil((r.settings.maxNew - added) / (rounds - round));
        const gaps = this.questions(r.id).filter((q) => !q.sufficient || q.gaps.length);
        if (room > 0 && gaps.length) await this.findPapers(r, gaps, room, signal, meter);
        this.store.setState(r.id, "rounds", round + 1);
      }
    await this.readNew(r, signal, meter);
    const papers = this.store.papers(r.id);
    const added = papers.filter((p) => p.reason);
    const needed = papers.filter((p) => p.request?.status === "needed").length;
    return `${r.settings.expand ? `새 논문 ${added.length}편` : "새 논문 찾기 꺼짐"}${needed ? ` · 직접 받아야 할 논문 ${needed}편` : ""}`;
  }

  private async openAlex(params: Record<string, string>, signal: AbortSignal) {
    try {
      return (await this.deps.oa.page(params, signal, () => {})).works;
    } catch (error) {
      if (signal.aborted) throw error;
      if (error instanceof AppError && ["RATE_LIMIT", "DAILY_BUDGET"].includes(error.code)) throw new Pause(`OpenAlex 사용 한도: ${error.message}`);
      return null;
    }
  }

  /** Searches OpenAlex for what the questions lack and adds the best papers to the archive. */
  private async findPapers(r: Research, questions: ResearchQuestion[], room: number, signal: AbortSignal, meter: Meter) {
    const queries = [...new Set(questions.flatMap((q) => (q.gaps.length ? q.gaps.map((g) => g.query) : q.queries.slice(0, 1))))].slice(0, { quick: 5, standard: 12, deep: 20 }[r.settings.depth]);
    const judged = new Set(this.store.state(r.id, "judged") ?? []);
    const held = new Set(this.store.papers(r.id).map((p) => p.workId));
    const works = new Map<string, Work>();
    const lists: string[][] = [];
    let failed = 0;
    for (const [i, query] of queries.entries()) {
      signal.throwIfAborted();
      this.progress(r, { message: `부족한 근거를 OpenAlex에서 찾는 중 · ${query}`, done: i, total: queries.length });
      const found = (await this.openAlex({ "search.semantic": query, per_page: "25" }, signal)) ?? (await this.openAlex({ search: query, per_page: "25" }, signal));
      if (!found) failed++;
      const usable = (found ?? []).filter((w) => w.openalex && !w.retracted && w.abstract && !judged.has(w.openalex) && w.title !== "제목 미확인");
      for (const w of usable) works.set(w.openalex!, w);
      lists.push(usable.map((w) => w.openalex!));
    }
    if (failed === queries.length) throw new Pause("OpenAlex에 연결하지 못해 새 논문을 찾지 못했습니다. 연결을 확인하고 이어서 진행하세요. 설정에서 새 논문 찾기를 끄면 서고 근거만으로 씁니다.");
    const candidates = [...rrf(lists)].sort((a, b) => b[1] - a[1]).map(([id]) => works.get(id)!).filter((w) => {
      const id = this.deps.db.match(w).id;
      // Papers the person excluded or trashed in this project stay out.
      return !id || (!held.has(id) && !["excluded", "trash"].includes(this.screening(r.projectId, id) ?? ""));
    }).slice(0, 60);
    const picks: { work: Work; relevance: number; questions: string[]; essential: boolean; reason: string }[] = [];
    const known = new Set(questions.map((q) => q.id));
    for (let i = 0; i < candidates.length; i += 30) {
      signal.throwIfAborted();
      const batch = candidates.slice(i, i + 30);
      this.progress(r, { message: `후보 논문 고르는 중 · ${Math.min(i + 30, candidates.length)}/${candidates.length}편`, calls: meter.calls });
      try {
        const verdicts = await this.deps.ai.json({
          route: r.settings.routes.light,
          runId: r.id,
          meter,
          signal,
          schema: JUDGE_SCHEMA,
          instruction: JUDGE_INSTRUCTION,
          input: JSON.stringify({
            question: r.settings.question,
            brief: r.settings.brief,
            subQuestions: questions.map((q) => ({ id: q.id, question: q.question, soFar: q.finding, missing: q.gaps.map((g) => g.need) })),
            candidates: batch.map((w) => ({ id: w.openalex, title: w.title, year: w.year, venue: w.venue, type: w.type, abstract: (w.abstract ?? "").slice(0, 1200) })),
          }),
          parse: (value) => judgeShape.parse(value).papers,
        });
        const byId = new Map(batch.map((w) => [w.openalex!, w]));
        for (const v of verdicts) {
          const work = byId.get(v.id);
          if (!work || v.relevance < 0.6) continue;
          byId.delete(v.id);
          picks.push({ work, relevance: v.relevance, questions: v.questions.filter((id) => known.has(id)), essential: v.essential, reason: v.reason.trim() });
        }
      } catch (error) {
        if (!isLocal(error)) throw error;
      }
    }
    picks.sort((a, b) => Number(b.essential) - Number(a.essential) || b.relevance - a.relevance);
    let added = 0;
    for (const pick of picks) {
      if (added >= room) break;
      let work: Work;
      try {
        work = this.deps.db.upsert(pick.work).work;
      } catch (error) {
        if (error instanceof AppError && error.code === "IDENTITY_CONFLICT") continue;
        throw error;
      }
      const before = this.screening(r.projectId, work.id);
      const onShelf = !!(await this.reader.pdf(work.id));
      this.deps.db.transaction(() => {
        // A paper without a PDF needs an archive entry for the download and for the person to fill in.
        if (!onShelf && before !== "included") this.deps.db.mutate(r.projectId, [work.id], { screening: "included" });
        this.store.savePaper(r.id, this.store.paperFrom(work, {
          origin: before === "included" ? "archive" : onShelf ? "shelf" : "new",
          basis: "none",
          reason: pick.reason || "부족한 근거를 채울 논문",
          questions: pick.questions.length ? pick.questions : questions.map((q) => q.id),
          essential: pick.essential,
        }));
      });
      added++;
    }
    this.store.setState(r.id, "judged", [...judged, ...candidates.map((w) => w.openalex!)]);
    if (added) this.deps.emit({ type: "changed" });
  }

  /** Papers in the report not yet read in full and not yet asked for: download, read, extract, or ask the person. */
  private async readNew(r: Research, signal: AbortSignal, meter: Meter) {
    const waiting = this.store.papers(r.id).filter((p) => p.workId && !p.request && (p.basis === "none" || p.basis === "abstract"));
    if (!waiting.length) return;
    const lacking: ResearchPaper[] = [];
    for (const p of waiting) if (!(await this.reader.pdf(p.workId!))) lacking.push(p);
    const failures = r.settings.expand ? await this.download(r, lacking, signal) : new Map<string, string>();
    await this.read(r, waiting, (p) => failures.get(p.workId!) ?? "PDF가 없어 초록만 읽었습니다.", signal, meter);
  }

  /** Runs the app's download job on the papers and returns why each failed. */
  private async download(r: Research, papers: ResearchPaper[], signal: AbortSignal): Promise<Map<string, string>> {
    const failures = new Map<string, string>();
    const ids = papers.map((p) => p.workId!).filter((id) => this.screening(r.projectId, id) === "included");
    if (!ids.length) return failures;
    if (!(await this.deps.shelfWritable())) {
      for (const id of ids) failures.set(id, "서고가 연결되지 않아 내려받지 못했습니다.");
      return failures;
    }
    const { downloads } = this.deps;
    const wait = this.deps.pollMs ?? 1000;
    while (downloads.active.size || this.deps.busy()) {
      signal.throwIfAborted();
      this.progress(r, { message: "다른 원문 확보·가져오기 작업이 끝나기를 기다리는 중" });
      await Bun.sleep(wait * 2);
    }
    const run = downloads.start({
      projectId: r.projectId,
      scope: "selected",
      ids,
      includeBooks: false,
      useBrowser: r.settings.useBrowser,
      // Nobody watches a report being built, so Chrome never shows a robot check.
      interactive: false,
      useSciHub: downloads.sciHub().enabled,
    });
    while (true) {
      const current = this.deps.db.run(run.id);
      this.progress(r, { done: current.count, total: ids.length, message: `새 논문 PDF 내려받는 중 · ${current.message}` });
      if (!["queued", "running"].includes(current.status)) {
        for (const item of current.download!.items) if (!["completed", "existing"].includes(item.status)) failures.set(item.workId, item.message);
        return failures;
      }
      if (signal.aborted) {
        downloads.control(run.id, "cancel");
        signal.throwIfAborted();
      }
      await Bun.sleep(wait);
    }
  }

  private async read(r: Research, papers: ResearchPaper[], why: (p: ResearchPaper) => string, signal: AbortSignal, meter: Meter) {
    const works = new Map(papers.map((p) => [p.key, this.deps.db.get(p.workId!)]));
    const lacking: Work[] = [];
    for (const w of works.values()) if (!(await this.reader.pdf(w.id))) lacking.push(w);
    const pmcids = lacking.length ? await this.reader.pmcids(lacking, signal) : new Map<string, string>();
    const texts = new Map<string, Passage[]>();
    const read: ResearchPaper[] = [];
    let done = 0;
    await pool(papers, 2, async (p) => {
      signal.throwIfAborted();
      const work = works.get(p.key)!;
      const got = await this.reader.read(work, pmcids.get(work.id) ?? null, signal);
      texts.set(p.key, got.passages);
      const full = got.basis === "pdf" || got.basis === "pmc";
      const tried = this.deps.db.attachments(work.id).filter((a) => a.exists).map((a) => a.hash);
      read.push({
        ...p,
        basis: got.basis,
        request: full ? null : { status: p.request?.status ?? "needed", message: tried.length ? "PDF에서 텍스트를 읽지 못했습니다(스캔본일 수 있음). 텍스트가 있는 다른 PDF를 넣어 주세요." : why(p), ...(tried.length ? { tried } : {}) },
      });
      this.progress(r, { message: `새 논문 읽는 중 · ${++done}/${papers.length}편`, done, total: papers.length });
    });
    const evidence = this.store.state(r.id, "evidence") ?? [];
    const questionsOf = (p: ResearchPaper) => new Set(p.questions.length ? p.questions : evidence.filter((e) => e.key === p.key).flatMap((e) => e.questions));
    const limit = DEPTHS[r.settings.depth].passages;
    await pool(this.questions(r.id), CONCURRENCY, async (q) => {
      signal.throwIfAborted();
      // An abstract already read from the collection has nothing new to give.
      const mine = read.filter((p) => questionsOf(p).has(q.id) && !(p.basis === "abstract" && evidence.some((e) => e.key === p.key && e.questions.includes(q.id))));
      const queries = [q.question, ...q.queries, q.counter, ...q.gaps.map((g) => g.query), ...q.gaps.map((g) => g.need)];
      const per = Math.max(2, Math.min(6, Math.floor(limit / Math.max(1, mine.length))));
      // Ranked within each paper, so a long one does not crowd out the others.
      const passages = mine.flatMap((p) => {
        const own = texts.get(p.key) ?? [];
        const best = rankPassages(own, queries, per, per);
        return best.length ? best : own.slice(0, 1);
      });
      if (passages.length) await this.extract(r, q.id, passages.slice(0, limit * 2), signal, meter);
      this.progress(r, { calls: meter.calls, message: "새 논문에서 근거 뽑는 중" });
    });
    // Marked read only once their findings are in the ledger, so an interrupted run reads them again.
    this.deps.db.transaction(() => {
      for (const p of read) this.store.savePaper(r.id, p);
    });
  }

  /** Full texts that arrived for papers read without them. */
  private async absorb(r: Research, signal: AbortSignal, meter: Meter) {
    const papers = this.store.papers(r.id).filter((p) => this.received(p));
    if (papers.length) await this.read(r, papers, (p) => p.request?.message ?? "", signal, meter);
    return papers.length;
  }

  // --- synthesis ---

  /** The evidence one prompt can hold. Every paper gives its first finding before any gives a second, the latest read first. */
  private shortlist(evidence: ResearchEvidence[]): ResearchEvidence[] {
    if (evidence.length <= LEDGER) return evidence;
    const byPaper = new Map<string, ResearchEvidence[]>();
    for (const e of evidence) byPaper.set(e.key, [...(byPaper.get(e.key) ?? []), e]);
    const papers = [...byPaper.values()].reverse();
    const kept = new Set<string>();
    for (let i = 0; kept.size < LEDGER; i++) for (const own of papers) if (own[i] && kept.size < LEDGER) kept.add(own[i].id);
    return evidence.filter((e) => kept.has(e.id));
  }

  private ledger(r: Research, evidence: ResearchEvidence[]) {
    const papers = new Map(this.store.papers(r.id).map((p) => [p.key, p]));
    return evidence.map((e) => ({ id: e.id, paper: papers.has(e.key) ? paperLabel(papers.get(e.key)!) : e.key, kind: e.kind, readFrom: RESEARCH_BASIS[e.basis], stance: e.stance, questions: e.questions, claim: e.claim }));
  }

  private async synthesize(r: Research, signal: AbortSignal, meter: Meter): Promise<string> {
    const absorbed = await this.absorb(r, signal, meter);
    const all = this.store.state(r.id, "evidence") ?? [];
    const evidence = this.shortlist(all);
    if (!evidence.length) throw new Pause("질문에 답할 근거를 찾지 못했습니다. 조사 계획의 질문·검색어를 고치거나, 직접 받을 논문의 PDF를 넣고 이어서 진행하세요.");
    this.progress(r, { message: `근거 ${evidence.length}건으로 답과 목차를 정하는 중`, calls: meter.calls });
    const ids = new Set(evidence.map((e) => e.id));
    const plan = await this.deps.ai.json({
      route: r.settings.routes.write,
      runId: r.id,
      meter,
      signal,
      schema: SYNTHESIS_SCHEMA,
      instruction: synthesisInstruction(r.settings),
      input: JSON.stringify({
        question: r.settings.question,
        brief: r.settings.brief,
        subQuestions: this.questions(r.id).map((q) => ({ id: q.id, question: q.question, finding: q.finding, missing: q.gaps.map((g) => g.need) })),
        evidence: this.ledger(r, evidence),
      }),
      parse: (value, attempt) => {
        const parsed = synthesisShape.parse(value);
        const unknown = [...parsed.sections.flatMap((s) => s.evidence), ...parsed.tensions.flatMap((t) => t.sides.flatMap((x) => x.evidence))].filter((id) => !ids.has(id));
        const bare = parsed.sections.filter((s) => !s.evidence.some((id) => ids.has(id)));
        if (!attempt && unknown.length) throw new Error(`evidence ids not in the ledger: ${unknown.slice(0, 10).join(", ")}`);
        if (!attempt && bare.length) throw new Error(`sections without evidence: ${bare.map((s) => s.title).join("; ")}`);
        const known = (list: string[]) => [...new Set(list)].filter((id) => ids.has(id));
        const sections = parsed.sections.filter((s) => !bare.includes(s)).map((s) => ({ ...s, evidence: known(s.evidence) }));
        if (!sections.length) throw new Error("no section has evidence");
        return { ...parsed, sections, tensions: parsed.tensions.map((t) => ({ ...t, sides: t.sides.map((x) => ({ ...x, evidence: known(x.evidence) })) })) };
      },
    });
    const synthesis: ResearchSynthesis = {
      ...plan,
      considered: evidence.length,
      sections: plan.sections.map((s): ResearchSection => ({ ...s, uid: randomUUID(), summary: "", written: false, problem: "" })),
    };
    this.deps.db.transaction(() => {
      this.store.setState(r.id, "synthesis", synthesis);
      this.store.setState(r.id, "review", null);
      this.store.setState(r.id, "reviewed", null);
      this.store.clearTexts(r.id);
    });
    r.title = plan.title;
    return `${absorbed ? `받은 원문 ${absorbed}편 반영 · ` : ""}절 ${synthesis.sections.length}개 · 쟁점 ${synthesis.tensions.length}개${evidence.length < all.length ? ` · 근거 ${all.length}건 중 ${evidence.length}건 사용` : ""}`;
  }

  // --- write ---

  private evidenceInput(r: Research, items: ResearchEvidence[], withText: (e: ResearchEvidence) => boolean) {
    const papers = new Map(this.store.papers(r.id).map((p) => [p.key, p]));
    return items.map((e) => ({
      id: e.id,
      paper: papers.has(e.key) ? paperLabel(papers.get(e.key)!) : e.key,
      kind: e.kind,
      readFrom: RESEARCH_BASIS[e.basis],
      stance: e.stance,
      claim: e.claim,
      quote: e.quote,
      ...(withText(e) ? { passage: e.text } : {}),
    }));
  }

  /** Markers must name listed evidence; the second answer has stray ones removed instead. */
  private citedText(draft: string, allowed: Set<string>, attempt: number): string {
    const markdown = expandRanges(draft);
    const numeric = numericCitations(markdown).map((m) => m[0]);
    const unknown = evidenceIds(markdown).filter((id) => !allowed.has(id));
    if (!attempt) {
      if (unknown.length) throw new Error(`ids not in evidence: ${unknown.join(", ")}`);
      if (numeric.length) throw new Error(`numeric citations are not allowed: ${numeric.slice(0, 5).join(" ")}; use [E12]`);
      if (/\[@/.test(markdown)) throw new Error("cite only as [E12]");
    }
    const text = dropNumericCitations(mapMarks(markdown, (ids) => {
      const kept = [...new Set(ids)].filter((id) => allowed.has(id));
      return kept.length ? `[${kept.join("; ")}]` : "";
    })).replace(/\[@[^\]]*\]/g, "").trim();
    if (!evidenceIds(text).length) throw new Error("no sentence cites evidence");
    return text;
  }

  private async writeSection(r: Research, synthesis: ResearchSynthesis, section: ResearchSection, signal: AbortSignal, meter: Meter, request?: string) {
    const evidence = this.store.state(r.id, "evidence") ?? [];
    const current = this.store.texts(r.id)[section.uid];
    const wanted = new Set([...section.evidence, ...(request ? evidenceIds(current ?? "") : [])]);
    // A request may ask for something the section did not use; the whole ledger is then open, by claim.
    const short = new Set(request ? this.shortlist(evidence).map((e) => e.id) : []);
    const items = evidence.filter((e) => wanted.has(e.id) || short.has(e.id));
    const allowed = new Set(items.map((e) => e.id));
    const at = synthesis.sections.indexOf(section);
    const reply = await this.deps.ai.json({
      route: r.settings.routes.write,
      runId: r.id,
      meter,
      signal,
      schema: SECTION_SCHEMA,
      instruction: request ? reviseInstruction(r.settings) : sectionInstruction(r.settings),
      input: JSON.stringify({
        question: r.settings.question,
        brief: r.settings.brief,
        report: { title: synthesis.title, answer: synthesis.answer, confidence: synthesis.confidence, sections: synthesis.sections.map((s) => ({ title: s.title, thesis: s.thesis })) },
        section: { number: at + 1, title: section.title, thesis: section.thesis },
        tensions: synthesis.tensions.filter((t) => t.sides.some((x) => x.evidence.some((id) => wanted.has(id)))),
        previousSections: synthesis.sections.slice(0, at).map((s) => ({ title: s.title, summary: s.summary })),
        ...(request ? { current, request } : {}),
        evidence: this.evidenceInput(r, items, (e) => wanted.has(e.id)),
      }),
      parse: (value, attempt) => {
        const parsed = sectionShape.parse(value);
        const body = parsed.markdown.replace(/^#{1,3}\s+(.*)\n+/, (line, title: string) => (title.includes(section.title.slice(0, 12)) ? "" : line));
        return { markdown: this.citedText(body, allowed, attempt), summary: parsed.summary.trim() };
      },
    });
    this.deps.db.transaction(() => {
      this.store.setText(r.id, section.uid, reply.markdown);
      Object.assign(section, { written: true, problem: "", summary: reply.summary, evidence: [...new Set([...section.evidence, ...evidenceIds(reply.markdown)])] });
      this.store.setState(r.id, "synthesis", synthesis);
      if (request) {
        // Stopped before the check, "continue" has this section to check and the files to make.
        delete r.completed.review;
        delete r.completed.render;
        this.store.setState(r.id, "reviewed", (this.store.state(r.id, "reviewed") ?? []).filter((x) => x !== section.uid));
        this.store.save(r);
      }
    });
  }

  private async write(r: Research, signal: AbortSignal, meter: Meter): Promise<string> {
    const synthesis = this.store.state(r.id, "synthesis");
    if (!synthesis) throw new AppError("NOT_READY", "목차가 없습니다. 쟁점·목차 단계부터 이어서 진행하세요.");
    const total = synthesis.sections.length;
    for (const [i, section] of synthesis.sections.entries()) {
      signal.throwIfAborted();
      if (section.written) continue;
      this.progress(r, { message: `쓰는 중 · ${i + 1}. ${section.title}`, done: i, total, calls: meter.calls });
      try {
        await this.writeSection(r, synthesis, section, signal, meter);
      } catch (error) {
        if (!isLocal(error)) throw error;
        section.problem = error.message;
        this.store.setState(r.id, "synthesis", synthesis);
      }
    }
    const missing = synthesis.sections.filter((s) => !s.written);
    if (missing.length) throw new AppError("WRITE_INCOMPLETE", `절 ${missing.length}개를 쓰지 못했습니다(${missing.map((s) => s.title).join(", ")}). 이어서 진행하면 그 절만 다시 씁니다.`);
    return `절 ${total}개`;
  }

  // --- review ---

  private reviewState(id: string): ResearchReview {
    return this.store.state(id, "review") ?? { cited: 0, supported: 0, edits: [], flags: [] };
  }
  private finishReview(id: string, mark: string) {
    this.store.setState(id, "reviewed", [...(this.store.state(id, "reviewed") ?? []), mark]);
  }

  private async review(r: Research, signal: AbortSignal, meter: Meter): Promise<string> {
    const done = () => new Set(this.store.state(r.id, "reviewed") ?? []);
    const lenses = criticLenses(DEPTHS[r.settings.depth].critics);
    const order = reportOrder(this.store.state(r.id, "synthesis"));
    const total = lenses.length + 1 + order.length;
    const step = (message: string) => this.progress(r, { message, done: done().size, total, calls: meter.calls });
    for (const [i, lens] of lenses.entries()) {
      signal.throwIfAborted();
      if (done().has(`critic:${i}`)) continue;
      step(`비평하며 고치는 중 · ${i + 1}/${lenses.length}`);
      try {
        await this.criticise(r, lens, signal, meter);
      } catch (error) {
        if (!isLocal(error)) throw error;
      }
      this.finishReview(r.id, `critic:${i}`);
    }
    if (!done().has("opening")) {
      step("요약 답변 쓰는 중");
      await this.writeSummary(r, signal, meter);
      this.finishReview(r.id, "opening");
    }
    await pool(order.filter((uid) => !done().has(uid)), CONCURRENCY, async (uid) => {
      signal.throwIfAborted();
      step("문장마다 인용 근거를 대조하는 중");
      await this.checkSection(r, uid, signal, meter);
      this.finishReview(r.id, uid);
    });
    const review = this.tally(r.id);
    const open = review.flags.filter((f) => OPEN_FLAGS.includes(f.kind)).length;
    return `인용 문장 ${review.cited}개 중 ${review.supported}개 확인${open ? ` · 확인할 문장 ${open}개` : ""}`;
  }

  private async criticise(r: Research, lens: string, signal: AbortSignal, meter: Meter) {
    const synthesis = this.store.state(r.id, "synthesis")!;
    const evidence = this.shortlist(this.store.state(r.id, "evidence") ?? []);
    const texts = this.store.texts(r.id);
    const byId = new Map(evidence.map((e) => [e.id, e]));
    const sentences = new Map(synthesis.sections.map((s) => [s.uid, sentencesOf(texts[s.uid] ?? "")]));
    const reply = await this.deps.ai.json({
      route: r.settings.routes.write,
      runId: r.id,
      meter,
      signal,
      schema: CRITIC_SCHEMA,
      instruction: criticInstruction(lens),
      input: JSON.stringify({
        question: r.settings.question,
        brief: r.settings.brief,
        answer: synthesis.answer,
        tensions: synthesis.tensions,
        report: synthesis.sections.map((s) => ({ section: s.uid, title: s.title, sentences: sentences.get(s.uid)!.map((text, n) => ({ n, text })) })),
        evidence: this.ledger(r, evidence),
      }),
      parse: (value) => criticShape.parse(value),
    });
    const review = this.reviewState(r.id);
    const patches = new Map<string, Patch[]>();
    for (const raw of reply.edits) {
      const edit = { ...raw, text: expandRanges(raw.text) };
      const own = sentences.get(edit.section);
      const list = patches.get(edit.section) ?? [];
      if (!own || edit.n < 0 || edit.n >= own.length || list.some((p) => p.n === edit.n)) continue;
      // A table row can be reworded, not dropped or split.
      if (own[edit.n].startsWith("|") && (edit.action !== "replace" || edit.text.trim().split("|").length !== own[edit.n].split("|").length)) continue;
      const ids = evidenceIds(edit.text);
      // A critic's sentence meets the writer's rules: listed evidence and its numbers only.
      if (edit.action !== "delete" && (!edit.text.trim() || ids.some((id) => !byId.has(id)) || this.stray(r, edit.text, ids, byId).length)) continue;
      patches.set(edit.section, [...list, { n: edit.n, action: edit.action, text: edit.text }]);
      review.edits.push({ section: edit.section, reason: edit.reason.trim() });
    }
    this.deps.db.transaction(() => {
      for (const [uid, list] of patches) this.store.setText(r.id, uid, applyPatches(texts[uid], list));
      synthesis.limitations = [...new Set([...synthesis.limitations, ...reply.limitations.map((l) => l.trim()).filter(Boolean)])];
      this.store.setState(r.id, "synthesis", synthesis);
      this.store.setState(r.id, "review", review);
    });
  }

  private async writeSummary(r: Research, signal: AbortSignal, meter: Meter) {
    const synthesis = this.store.state(r.id, "synthesis")!;
    const texts = this.store.texts(r.id);
    const used = new Set(synthesis.sections.flatMap((s) => evidenceIds(texts[s.uid] ?? "")));
    const reply = await this.deps.ai.json({
      route: r.settings.routes.write,
      runId: r.id,
      meter,
      signal,
      schema: SUMMARY_SCHEMA,
      instruction: summaryInstruction(r.settings),
      input: JSON.stringify({
        question: r.settings.question,
        brief: r.settings.brief,
        answer: synthesis.answer,
        confidence: synthesis.confidence,
        limitations: synthesis.limitations,
        report: synthesis.sections.map((s) => ({ title: s.title, text: texts[s.uid] })),
      }),
      parse: (value, attempt) => this.citedText(summaryShape.parse(value).markdown.replace(/^#{1,3}\s+.*\n+/, ""), used, attempt),
    });
    this.store.setText(r.id, "summary", reply);
  }

  /** Numbers in a sentence that its evidence, the papers' years and the question do not contain. */
  private stray(r: Research, sentence: string, ids: string[], byId: Map<string, ResearchEvidence>) {
    const papers = new Map(this.store.papers(r.id).map((p) => [p.key, p]));
    return strayNumbers(withoutMarks(sentence), [
      r.settings.question,
      ...ids.flatMap((id) => {
        const e = byId.get(id);
        const p = e && papers.get(e.key);
        return e ? [e.quote, e.text ?? "", p?.title ?? "", String(p?.year ?? "")] : [];
      }),
    ]);
  }

  /** Compares every sentence with the evidence it cites, corrects what goes too far and removes what nothing supports. */
  private async checkSection(r: Research, uid: string, signal: AbortSignal, meter: Meter) {
    const text = this.store.texts(r.id)[uid];
    if (!text) return;
    const evidence = this.store.state(r.id, "evidence") ?? [];
    const byId = new Map(evidence.map((e) => [e.id, e]));
    const section = this.store.state(r.id, "synthesis")?.sections.find((s) => s.uid === uid);
    const listed = new Set([...(section?.evidence ?? []), ...evidenceIds(text)]);
    const sentences = sentencesOf(text);
    const flags: ResearchFlag[] = [];
    const patches: Patch[] = [];
    const fixed = new Map<number, { text: string; note: string }>();
    // A correction may be two sentences; each is flagged as the text will hold it, so the counts match.
    const flag = (kind: ResearchFlag["kind"], text: string, note: string) => {
      for (const sentence of sentencesOf(text)) flags.push({ kind, section: uid, text: withoutMarks(sentence).trim(), note });
    };

    const judge = async (batch: { n: number; text: string }[], strict: boolean) => {
      const used = new Set(batch.flatMap((s) => evidenceIds(s.text)));
      try {
        return await this.deps.ai.json({
          route: r.settings.routes.write,
          runId: r.id,
          meter,
          signal,
          schema: CHECK_SCHEMA,
          instruction: CHECK_INSTRUCTION,
          input: JSON.stringify({
            question: r.settings.question,
            sentences: batch.map((s) => {
              const cites = evidenceIds(s.text);
              const missing = cites.length ? this.stray(r, s.text, cites, byId) : [];
              return { n: s.n, text: s.text, cites, ...(missing.length ? { numbersNotFound: missing } : {}) };
            }),
            evidence: this.evidenceInput(r, evidence.filter((e) => (strict ? listed : used).has(e.id)), (e) => used.has(e.id)),
          }),
          parse: (value, attempt) => {
            const verdicts = new Map(checkShape.parse(value).sentences.map((v) => [v.n, { ...v, fix: expandRanges(v.fix) }]));
            const left = batch.filter((s) => evidenceIds(s.text).length && !verdicts.has(s.n));
            if (!attempt && left.length) throw new Error(`no verdict for sentences ${left.map((s) => s.n).join(", ")}`);
            return verdicts;
          },
        });
      } catch (error) {
        if (!isLocal(error)) throw error;
        return null;
      }
    };

    for (let i = 0; i < sentences.length; i += 30) {
      signal.throwIfAborted();
      const batch = sentences.slice(i, i + 30).map((s, k) => ({ n: i + k, text: s }));
      const verdicts = await judge(batch, true);
      for (const s of batch) {
        const v = verdicts?.get(s.n);
        const cites = evidenceIds(s.text);
        if (!v) {
          if (cites.length) flag("unchecked", s.text, "검사 답을 받지 못했습니다.");
          continue;
        }
        if (v.verdict === "supported" || v.verdict === "neutral") {
          const numbers = cites.length ? this.stray(r, s.text, cites, byId) : [];
          if (numbers.length) flag("numbers", s.text, `인용한 구절에 없는 수치: ${numbers.join(", ")}`);
          continue;
        }
        const ids = evidenceIds(v.fix);
        const usable = ids.length > 0 && ids.every((id) => listed.has(id) && byId.has(id)) && !this.stray(r, v.fix, ids, byId).length && (!s.text.startsWith("|") || v.fix.split("|").length === s.text.split("|").length);
        if (usable) fixed.set(s.n, { text: v.fix.trim().replace(/\s*\n\s*/g, " "), note: v.note });
        else if (v.verdict === "unsupported" && !s.text.startsWith("|")) {
          patches.push({ n: s.n, action: "delete", text: "" });
          flag("removed", s.text, v.note);
        } else flag(v.verdict === "uncited" ? "uncited" : "partial", s.text, v.note);
      }
    }
    // Corrected sentences are read once more; what still does not hold is shown to the person.
    if (fixed.size) {
      signal.throwIfAborted();
      const verdicts = await judge([...fixed].map(([n, f]) => ({ n, text: f.text })), false);
      for (const [n, f] of fixed) {
        patches.push({ n, action: "replace", text: f.text });
        const v = verdicts?.get(n);
        if (!v) flag("unchecked", f.text, "고친 문장을 다시 확인하지 못했습니다.");
        else if (v.verdict === "supported") flag("fixed", f.text, f.note);
        else flag("partial", f.text, v.note || f.note);
      }
    }
    this.deps.db.transaction(() => {
      if (patches.length) this.store.setText(r.id, uid, applyPatches(text, patches));
      const review = this.reviewState(r.id);
      review.flags = [...review.flags.filter((f) => f.section !== uid), ...flags];
      this.store.setState(r.id, "review", review);
    });
  }

  /** Counts over the text as it now stands. */
  private tally(id: string): ResearchReview {
    const review = this.reviewState(id);
    const texts = this.store.texts(id);
    const doubtful = new Set(review.flags.filter((f) => OPEN_FLAGS.includes(f.kind)).map((f) => `${f.section}\n${f.text}`));
    review.cited = 0;
    review.supported = 0;
    for (const uid of reportOrder(this.store.state(id, "synthesis")))
      for (const s of sentencesOf(texts[uid] ?? ""))
        if (evidenceIds(s).length) {
          review.cited++;
          if (!doubtful.has(`${uid}\n${withoutMarks(s).trim()}`)) review.supported++;
        }
    this.store.setState(id, "review", review);
    return review;
  }

  // --- render ---

  private async render(r: Research, signal: AbortSignal): Promise<string> {
    this.progress(r, { message: "원고와 참고문헌 정리 중", done: 0, total: 3 });
    const synthesis = this.store.state(r.id, "synthesis");
    if (!synthesis) throw new AppError("NOT_READY", "아직 쓴 리포트가 없습니다.");
    const view = this.view(r.id);
    const name = reportFileName(r.title);
    await mkdir(join(r.workspace, "build"), { recursive: true });
    const cited = view.papers.filter((p) => p.cited);
    await writeFile(join(r.workspace, `${name}.bib`), bibliography(cited, (id) => this.deps.db.get(id)));
    await writeFile(join(r.workspace, "vancouver.csl"), VANCOUVER_CSL);
    await writeFile(join(r.workspace, "build", "epub.css"), EPUB_CSS);
    const markdown = `${name}.md`;
    const path = join(r.workspace, markdown);
    const document = reportMarkdown(view, { bib: `${name}.bib`, csl: "vancouver.csl" });
    // An earlier report, or one the person edited, is kept beside the new one.
    const before = await readFile(path, "utf8").catch(() => null);
    if (before !== null && before !== document) {
      await mkdir(join(r.workspace, "versions"), { recursive: true });
      await copyFile(path, join(r.workspace, "versions", `${now().slice(0, 19).replace(/[:T]/g, "-")}-${markdown}`));
    }
    await writeFile(path, document);
    const made = await renderFiles({
      tools: this.deps.tools?.() ?? { pandoc: null, typst: null },
      workspace: r.workspace,
      markdown,
      name,
      signal,
      onStep: (step) => this.progress(r, step === "epub" ? { message: "EPUB 만드는 중", done: 1 } : { message: "PDF 만드는 중", done: 2 }),
    });
    this.store.setState(r.id, "outputs", { markdown: path, bib: join(r.workspace, `${name}.bib`), epub: made.epub, pdf: made.pdf, renderedAt: now(), errors: made.errors });
    this.progress(r, { done: 3 });
    return `${[made.epub && "EPUB", made.pdf && "PDF", "Markdown·bib"].filter(Boolean).join("·")} · 인용 문헌 ${cited.length}편${made.errors.length ? ` · 오류 ${made.errors.length}건` : ""}`;
  }
}

