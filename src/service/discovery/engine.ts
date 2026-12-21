import { randomUUID } from "node:crypto";
import type { Library } from "../db/database";
import { LinkedDiscoveries } from "../providers/linked-discoveries";
import { OpenAlex, type Page } from "../providers/openalex";
import {
  AppError,
  now,
  type Run,
  type Task,
  type Evidence,
  type AppEvent,
  type Work,
  type LinkedSize,
  type StructureRole,
  STRUCTURE_ROLES,
} from "../../shared/types";
import {
  arxivDoi,
  blankWork,
  normalizeArxiv,
  normalizeDoi,
  normalizePmid,
  pmidOf,
  normalizeOpenAlex,
  relatedness,
} from "../../shared/domain";
import type { Input } from "../../shared/contracts";
import type { AIProvider } from "../providers/openai";
import type { ShelfHit } from "../../shared/shelf";
import { fetchPubMedRecords, PUBMED_PAGE, searchPubMedPage, type PubMedRecord } from "../search/pubmed-search";
import type { FetchLike } from "../search/web-search";
import {
  analyze,
  citationRate,
  expandInfluential,
  isHub,
  MIN_FOLLOWUPS,
  MIN_RECENT_CITERS,
  monthsSince,
  recentCiters,
  widenSources,
} from "./structure";
/** Local shelf lookups. They never call an API, so they sit outside the 40-call budget. */
export interface ShelfSource {
  enabled(): boolean;
  search(query: string, limit: number, signal: AbortSignal): Promise<ShelfHit[]>;
  similar(ids: string[], limit: number, signal: AbortSignal): Promise<ShelfHit[]>;
}
const SHELF_ORIGIN = "내 서고";
const PUBMED_ORIGIN = "PubMed 검색";
/** NCBI E-utilities for the PubMed search: the user's key (3 → 10 requests a second) and a fetch tests replace. */
export interface PubMedAccess {
  apiKey(): string | undefined;
  fetchFn?: FetchLike;
}
/** A paper OpenAlex has not indexed yet (often days-old), kept from PubMed's own record. */
const fromPubMed = (r: PubMedRecord): Work => blankWork({
  pmid: r.pmid,
  doi: normalizeDoi(r.doi),
  title: r.title,
  authors: r.authors,
  year: r.year,
  venue: r.journal,
  abstract: r.abstract || null,
  url: `https://pubmed.ncbi.nlm.nih.gov/${r.pmid}/`,
  source: "pubmed",
  raw: r.abstract ? { abstractSource: "pubmed" } : {},
});
const chunks = <T>(items: T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, i) =>
    items.slice(i * size, (i + 1) * size),
  );
const LINKED_ORIGIN = "PubMed 의미 이웃";
/** Each keyword search costs 10 OpenAlex credits and one of the 40 calls the citation tasks also need. */
const INITIAL_QUERIES = 3;
const LINKED_SIZES: LinkedSize[] = [20, 50, 100, 200];
/** Modes that start from seeds, where the citation structure around them can be read. */
const STRUCTURAL = ["related", "references", "commonReferences", "citedBy", "commonCiting"];
/** Origins of widening tasks start with this, which is how a widened row is known. */
const WIDEN_ORIGIN = "넓히기 · ";
const widenedIds = (entries: { work: Work; evidence: Evidence }[]) =>
  new Set(entries.filter((e) => e.evidence.origins.some((o) => o.startsWith(WIDEN_ORIGIN))).map((e) => e.work.id));
const shortTitle = (title: string) => (title.length > 40 ? `${title.slice(0, 38).trimEnd()}…` : title);
/** A paper with a part in the map ranks a little higher, so the map's papers lead the list. */
const ROLE_BONUS: Record<StructureRole, number> = { foundation: 0.08, followup: 0.06, latest: 0.06 };
/**
 * What citations add to the rank: how fast the paper is cited for its age, not its total, so a
 * strong six-month-old paper is not outranked by every older one. At most 0.06.
 */
const uptake = (work: Work) => {
  const rate = citationRate(work);
  if (rate === null) return Math.min(0.03, Math.log1p(work.citations || 0) / 400);
  const months = monthsSince(work)!;
  return Math.min(0.06, 0.03 * Math.log10(1 + rate) + (months <= 12 && rate > 0 ? 0.01 : 0));
};
/** "기반 문헌 6 · 최신 주목 3": the map's sections in the completion message. */
const structureSummary = (run: Run) => {
  const counts = run.structure?.counts || {};
  const parts = (Object.keys(STRUCTURE_ROLES) as StructureRole[]).filter((r) => counts[r]).map((r) => `${STRUCTURE_ROLES[r]} ${counts[r]}`);
  return `${parts.length ? ` · ${parts.join(" · ")}` : ""}${run.structure?.widened ? ` · ${run.structure.widened}` : ""}`;
};
export const linkedBoost = (score: number, seeds: number) =>
  Math.min(0.20, Math.max(0, score - 0.60) * 1.5) + Math.min(0.05, Math.max(0, seeds - 1) * 0.025);
export class Discovery {
  active = new Map<string, AbortController>();
  constructor(
    public library: Library,
    private oa: OpenAlex,
    private emit: (event: AppEvent) => void,
    private ai?: AIProvider,
    private ld = new LinkedDiscoveries(library),
    private shelf?: ShelfSource,
    private pubmed: PubMedAccess = { apiKey: () => undefined },
  ) {}
  start(input: Input<"startRun">): Run {
    this.library.project(input.projectId);
    if (this.active.size)
      throw new AppError(
        "BUSY",
        "진행 중인 탐색이 끝나거나 취소한 뒤 실행하세요.",
      );
    if (!["search", "ai"].includes(input.mode) && !input.ids.length)
      throw new AppError("NO_SEEDS", "확장할 논문을 먼저 선택하세요.");
    if (
      ["commonReferences", "commonCiting"].includes(input.mode) &&
      input.ids.length < 2
    )
      throw new AppError("NO_SEEDS", "공통 관계는 2편 이상을 선택하세요.");
    if (["search", "ai"].includes(input.mode) && !input.query.trim())
      throw new AppError("EMPTY_QUERY", "검색어나 연구 질문을 입력하세요.");
    const shelfReady = !!this.shelf?.enabled();
    if (input.shelfOnly && !shelfReady)
      throw new AppError("SHELF_CONFIG", "설정에서 서고 위치를 먼저 지정하세요.");
    if (input.shelfOnly && !["search", "related"].includes(input.mode))
      throw new AppError("INVALID", "서고만 검색은 검색과 관련 논문에서 사용할 수 있습니다.");
    const parentId = ["search", "ai"].includes(input.mode)
      ? undefined
      : input.parentId;
    if (parentId && this.library.run(parentId).projectId !== input.projectId)
      throw new AppError(
        "INVALID_PARENT",
        "다른 프로젝트의 탐색을 출발 단계로 사용할 수 없습니다.",
      );
    const seed = this.library.seedHistory(input.projectId)[0];
    const run: Run = {
      id: randomUUID(),
      projectId: input.projectId,
      mode: input.mode,
      query: input.query,
      seedProfileId: input.mode === "ai" ? null : seed?.id || null,
      inputIds: [...new Set(input.ids)],
      filters: input.filters,
      status: "queued",
      createdAt: now(),
      updatedAt: now(),
      calls: 0,
      maxCalls: 40,
      maxCandidates: input.mode === "ai" ? 500 : 1000,
      total: null,
      count: 0,
      message: "검색을 준비하고 있습니다.",
      tasks: [],
      rankingVersion: input.mode === "related" && this.library.pref<boolean>("linkedDiscoveries") === true
        ? "tfidf-topic-linked-v1" : "tfidf-topic-v1",
      phase: "hydrate",
      parentId,
    };
    if (input.shelfOnly) {
      run.tasks = [input.mode === "search"
        ? { kind: "shelf", query: input.query, origin: SHELF_ORIGIN }
        : { kind: "shelf", ids: run.inputIds, origin: "서고의 비슷한 논문" }];
      run.maxCalls = 0;
      run.phase = "collect";
      run.rankingVersion = "shelf-v1";
    } else if (input.mode === "search" && input.source === "pubmed") {
      // PubMed reads PMIDs and DOIs as search terms, so identifiers need no OpenAlex lookup here.
      run.source = "pubmed";
      run.tasks = [{
        kind: "pubmed",
        query: input.query,
        origin: PUBMED_ORIGIN,
        cursor: "0",
        // PubMed sorts by Best Match or date; it has no citation counts to sort by.
        ...(input.sort === "year" ? { sort: "pub_date" } : {}),
      }];
      run.phase = "collect";
    } else if (input.mode === "search") {
      const identifier =
        normalizeOpenAlex(input.query) || normalizeDoi(input.query) ||
        (normalizeArxiv(input.query) ? arxivDoi(normalizeArxiv(input.query)!) : null) ||
        (normalizePmid(input.query) ? `pmid:${normalizePmid(input.query)}` : null);
      run.tasks = [
        identifier
          ? { kind: "lookup", query: identifier, origin: "검색" }
          : {
              kind: "search",
              query: input.query,
              origin: input.semantic ? "의미 검색" : "키워드 검색",
              cursor: "*",
              sort:
                input.sort === "year"
                  ? "publication_date:desc"
                  : input.sort === "citations"
                    ? "cited_by_count:desc"
                    : undefined,
            },
      ];
      // A search asks OpenAlex only; the shelf has its own search box, and shelf papers are badged in the results.
      run.phase = "collect";
    } else if (input.mode === "ai") run.phase = "ai-plan";
    else
      for (const id of run.inputIds) {
        const w = this.library.get(id);
        if ((!w.openalex || w.references === null) && (w.doi || pmidOf(w)))
          run.tasks.push({
            kind: "lookup",
            query: w.doi || `pmid:${pmidOf(w)}`,
            seedId: id,
            origin: "서지 확인",
          });
      }
    this.library.transaction(() => {
      if (input.mode === "search" || input.mode === "ai")
        this.library.clearPending(input.projectId);
      this.library.saveRun(run);
    });
    void this.execute(run.id);
    return run;
  }
  control(id: string, action: "cancel" | "resume" | "more") {
    if (action === "cancel") {
      this.active.get(id)?.abort();
      const r = this.library.run(id);
      r.status = "cancelled";
      r.message = "취소 요청됨 · 저장된 후보는 유지됩니다.";
      this.library.saveRun(r);
      this.emit({ type: "changed" });
      return;
    }
    if (this.active.size)
      throw new AppError("BUSY", "현재 작업이 끝난 뒤 재개하세요.");
    const run = this.library.run(id);
    if (action === "more") {
      if (this.library.pref<boolean>("linkedDiscoveries") === true)
        for (const task of run.tasks) {
          if (task.kind !== "linked" || !task.done) continue;
          const next = LINKED_SIZES[LINKED_SIZES.indexOf(task.size || 20) + 1];
          if (next) { task.size = next; task.done = false; }
        }
      for (const task of run.tasks)
        if (task.cursor && ["cites", "search", "pubmed"].includes(task.kind))
          task.done = false;
      // New papers bring new counts; what they point at is looked at again.
      if (run.structure) run.structure.planned = false;
    }
    run.maxCalls = run.calls + 40;
    run.maxCandidates = run.count + (run.mode === "ai" ? 500 : 1000);
    run.status = "queued";
    this.library.saveRun(run);
    void this.execute(id);
  }
  makeTasks(run: Run): Task[] {
    const seeds = run.inputIds.map((id) => this.library.get(id));
    const enabled = this.library.pref<boolean>("linkedDiscoveries") === true;
    const size: LinkedSize = seeds.length === 1 ? 100 : seeds.length <= 3 ? 50 : 20;
    const perSeed = seeds.map((w) => {
      const result: Task[] = [];
      const pmid = pmidOf(w);
      const linked: Task[] = run.mode === "related" && enabled && pmid
        ? [{ kind: "linked", query: pmid, seedId: w.id, origin: LINKED_ORIGIN, size }] : [];
      if (!w.openalex) return linked;
      if (["references", "commonReferences", "related"].includes(run.mode))
        for (const ids of chunks(w.references || [], 100))
          result.push({ kind: "batch", ids, seedId: w.id, origin: "참고문헌" });
      if (run.mode === "related" && !linked.length)
        for (const ids of chunks(w.related, 100))
          result.unshift({
            kind: "batch",
            ids,
            seedId: w.id,
            origin: "OpenAlex 관련 주제",
          });
      if (["citedBy", "commonCiting", "related"].includes(run.mode)) {
        result.unshift({
          kind: "cites",
          query: w.openalex,
          seedId: w.id,
          origin: "후속 인용",
          cursor: "*",
          sort: "cited_by_count:desc",
        });
        result.push({
          kind: "cites",
          query: w.openalex,
          seedId: w.id,
          origin: "최근 후속 인용",
          cursor: "*",
          sort: "publication_date:desc",
        });
      }
      return [...linked, ...result];
    });
    const tasks: Task[] = [];
    while (perSeed.some((t) => t.length))
      for (const group of perSeed) {
        const task = group.shift();
        if (task) tasks.push(task);
      }
    if (run.mode === "related") {
      const anchor = this.library.seedById(run.seedProfileId);
      // A research question is prose, often Korean, and finds nothing as an OpenAlex keyword search.
      const queries = anchor?.queries?.length
        ? anchor.queries.slice(0, INITIAL_QUERIES)
        : [(anchor?.question ? "" : run.query) || seeds[0]?.title].filter(Boolean);
      tasks.unshift(...queries.map((query): Task => ({
        kind: "search",
        query: query.slice(0, 2000),
        origin: "초기 관심 검색",
        cursor: "*",
      })));
    }
    // Resolve semantic neighbors first, before citation/search tasks spend the budget.
    return [...tasks.filter((t) => t.kind === "linked"), ...tasks.filter((t) => t.kind !== "linked")];
  }
  async fetchTask(
    task: Task,
    signal: AbortSignal,
    onCall: (provider?: string) => void,
  ): Promise<Page> {
    if (task.kind === "pubmed") return this.pubmedPage(task, signal, onCall);
    if (task.kind === "lookup")
      return this.oa.lookup(task.query!, signal, onCall);
    if (task.kind === "pmidBatch")
      return this.oa.page({ filter: `pmid:${task.ids!.join("|")}`, per_page: "100" }, signal, onCall);
    if (task.kind === "batch")
      return this.oa.page(
        { filter: `openalex:${task.ids!.join("|")}`, per_page: "100" },
        signal,
        onCall,
      );
    if (task.kind === "cites")
      return this.oa.page(
        {
          filter: `cites:${task.query}${task.since ? `,from_publication_date:${task.since}` : ""}`,
          cursor: task.cursor || "*",
          ...(task.sort ? { sort: task.sort } : {}),
        },
        signal,
        onCall,
      );
    return this.oa.page(
      {
        [task.origin === "의미 검색" ? "search.semantic" : "search"]:
          task.query!,
        ...(task.origin === "의미 검색" ? {} : { cursor: task.cursor || "*" }),
        ...(task.sort ? { sort: task.sort } : {}),
      },
      signal,
      onCall,
    );
  }
  /**
   * One PubMed result page, in PubMed's order. OpenAlex fills in each paper (citations, references)
   * in one call; papers it has not indexed yet come from PubMed's own records.
   */
  private async pubmedPage(task: Task, signal: AbortSignal, onCall: (provider?: string) => void): Promise<Page> {
    const options = { apiKey: this.pubmed.apiKey(), signal, fetchFn: this.pubmed.fetchFn };
    const start = Number(task.cursor) || 0;
    onCall("pubmed");
    const { ids, total } = await searchPubMedPage(task.query!, { start, size: PUBMED_PAGE, sort: task.sort === "pub_date" ? "pub_date" : "relevance" }, options);
    const fetchedAt = now();
    const cursor = ids.length && start + ids.length < total ? String(start + ids.length) : null;
    if (!ids.length) return { works: [], cursor, total, cached: false, fetchedAt };
    const found = await this.oa.page({ filter: `pmid:${ids.join("|")}`, per_page: String(PUBMED_PAGE) }, signal, () => onCall());
    const byPmid = new Map(found.works.flatMap((w) => { const pmid = pmidOf(w); return pmid ? [[pmid, w] as const] : []; }));
    const missing = ids.filter((id) => !byPmid.has(id));
    // A paper already in the library keeps its record; a PubMed stub would overwrite its fields.
    for (const id of missing) {
      const known = this.library.findIdentifier("pmid", id);
      if (known) byPmid.set(id, this.library.get(known));
    }
    const unknown = missing.filter((id) => !byPmid.has(id));
    if (unknown.length) {
      onCall("pubmed");
      for (const record of await fetchPubMedRecords(unknown, options)) byPmid.set(record.pmid, fromPubMed(record));
    }
    return { works: ids.flatMap((id) => byPmid.get(id) ?? []), cursor, total, cached: false, fetchedAt };
  }
  async execute(id: string) {
    const controller = new AbortController();
    this.active.set(id, controller);
    const signal = controller.signal;
    const run = this.library.run(id);
    run.status = "running";
    this.library.saveRun(run);
    this.emit({ type: "progress", runId: id });
    const onCall = (provider = "openalex") => {
      signal.throwIfAborted();
      if (run.calls >= run.maxCalls)
        throw new AppError("BUDGET", "이번 탐색의 호출 예산에 도달했습니다.");
      run.calls++;
      this.library.usage(provider, id);
      this.library.saveRun(run);
    };
    try {
      if (run.phase === "ai-plan") {
        if (!this.ai)
          throw new AppError("AI_DISABLED", "설정에서 AI 기능을 활성화하세요.");
        run.message = "연구 질문을 검색식으로 정리하고 있습니다.";
        this.library.saveRun(run);
        this.emit({ type: "progress", runId: id });
        const plan = await this.ai.plan(run, signal);
        run.ai = { ...run.ai, plan };
        run.tasks = plan.queries.slice(0, 8).map((query) => ({
          kind: "search",
          query,
          origin: "AI 검색 계획",
          cursor: "*",
        }));
        run.phase = "collect";
        this.library.saveRun(run);
      }
      while (true) {
        signal.throwIfAborted();
        const task = run.tasks.find((t) => !t.done);
        if (!task) {
          if (run.mode === "ai" && !run.ai?.neighborsCollected) {
            this.rank(run);
            const representatives = this.library
              .candidates(run.id)
              .slice(0, 3)
              .map((e) => e.work);
            for (const representative of representatives) {
              if (representative.references?.length)
                run.tasks.push({
                  kind: "batch",
                  ids: representative.references.slice(0, 50),
                  seedId: representative.id,
                  origin: "AI 후보의 기반 문헌",
                });
              // A hub's newest citers are a whole literature, not this question's neighbours.
              if (representative.openalex && !isHub(representative, []))
                run.tasks.push({
                  kind: "cites",
                  query: representative.openalex,
                  seedId: representative.id,
                  origin: "AI 후보의 최근 후속",
                  cursor: "*",
                  sort: "publication_date:desc",
                });
            }
            run.ai = {
              ...run.ai,
              neighborsCollected: true,
              neighborIds: representatives.map((w) => w.id),
            };
            this.library.saveRun(run);
            continue;
          }
          if (this.planStructure(run)) continue;
          if (run.phase === "hydrate") {
            await this.fillSeedQueries(run, signal);
            run.tasks.push(...this.makeTasks(run));
            run.phase = "collect";
            this.library.saveRun(run);
            continue;
          }
          break;
        }
        if (run.count >= run.maxCandidates) {
          if (run.mode === "ai") {
            run.ai = { ...run.ai, partial: true };
            break;
          }
          throw new AppError("BUDGET", "이번 탐색의 후보 상한에 도달했습니다.");
        }
        run.message = `${task.origin} 조회 중 · 후보 ${run.count}편 · API ${run.calls}/${run.maxCalls}회`;
        this.library.saveRun(run);
        this.emit({ type: "progress", runId: id });
        if (task.kind === "shelf") {
          await this.collectShelf(run, task, signal);
          continue;
        }
        if (task.kind === "linked") {
          try {
            if (this.library.pref<boolean>("linkedDiscoveries") !== true)
              throw new AppError("DISABLED", "설정에서 PubMed 의미 이웃이 꺼졌습니다.");
            const neighborhood = await this.ld.neighbors(task.query!, task.size || 20, signal, () => onCall("linked-discoveries"));
            signal.throwIfAborted();
            if (!neighborhood.neighbors.length)
              throw new AppError("NOT_FOUND", "PubMed 의미 이웃이 없습니다.");
            run.linked ??= {};
            run.linked[task.seedId!] = { ...run.linked[task.seedId!], ...Object.fromEntries(neighborhood.neighbors.map((n) => [n.pmid, n])) };
            if (run.linkedFailures) delete run.linkedFailures[task.seedId!];
            run.tasks.splice(run.tasks.indexOf(task) + 1, 0,
              ...chunks(neighborhood.neighbors.map((n) => n.pmid), 100).map((ids): Task => ({
                kind: "pmidBatch", ids, seedId: task.seedId, origin: LINKED_ORIGIN,
              })),
            );
          } catch (error) {
            if (signal.aborted || (error instanceof AppError && ["RATE_LIMIT", "CANCELLED", "BUDGET"].includes(error.code))) throw error;
            run.linkedFailures ??= {};
            run.linkedFailures[task.seedId!] = error instanceof Error ? error.message : "조회 실패";
            const seed = this.library.get(task.seedId!);
            run.tasks.splice(run.tasks.indexOf(task) + 1, 0,
              ...chunks(seed.related, 100).map((ids): Task => ({ kind: "batch", ids, seedId: seed.id, origin: "OpenAlex 관련 주제" })),
            );
          }
          task.done = true;
          this.library.saveRun(run);
          continue;
        }
        let page: Awaited<ReturnType<Discovery["fetchTask"]>>;
        const fresh = !task.pendingPage;
        try {
          page = task.pendingPage || (await this.fetchTask(task, signal, onCall));
        } catch (error) {
          // A seed OpenAlex has not indexed yet stays unresolved; it must not fail the run on every resume.
          if (task.kind === "lookup" && task.seedId && !signal.aborted && error instanceof AppError && ["NOT_FOUND", "PROVIDER_SCHEMA"].includes(error.code)) {
            task.done = true;
            this.library.saveRun(run);
            continue;
          }
          throw error;
        }
        signal.throwIfAborted();
        // A kept page was admitted when it was fetched.
        if (task.widen && fresh) page = { ...page, works: this.admitWidened(run, page.works) };
        this.library.transaction(() => {
          let processed = 0;
          for (const input of page.works) {
            if (run.count >= run.maxCandidates) break;
            processed++;
            try {
              const { work } = this.library.upsert(input);
              if (run.phase === "hydrate") continue;
              const evidence: Evidence = {
                origins: [task.origin + (page.cached ? " · 캐시" : "")],
                seedIds: task.seedId ? [task.seedId] : [],
                sharedIds: [],
                denominator:
                  run.mode === "ai"
                    ? (run.ai?.neighborIds as string[] | undefined)?.length || 0
                    : run.inputIds.length,
                relation: run.mode,
                score: null,
                reasons: [],
                hidden: [],
                deferred: false,
                scope: `확인 시점 ${page.fetchedAt} · 확보한 이웃 안에서 계산`,
              };
              const pmid = pmidOf(work);
              const neighbor = pmid && task.seedId ? run.linked?.[task.seedId]?.[pmid] : undefined;
              if (task.kind === "pmidBatch" && neighbor)
                evidence.linked = { score: neighbor.score, seedIds: [task.seedId!], isReview: neighbor.isReview };
              this.library.candidate(run, work, evidence);
              run.count = (
                this.library.db
                  .prepare(
                    "SELECT count(*) AS n FROM candidates WHERE run_id=?",
                  )
                  .get(run.id) as { n: number }
              ).n;
            } catch (error) {
              if (
                error instanceof AppError &&
                error.code === "IDENTITY_CONFLICT"
              ) {
                run.message = "일부 식별자 충돌 문헌은 건너뛰었습니다.";
                run.ai = {
                  ...run.ai,
                  identityConflicts: Number(run.ai?.identityConflicts || 0) + 1,
                };
              } else throw error;
            }
          }
          const remaining = page.works.slice(processed);
          task.pendingPage = remaining.length
            ? { ...page, works: remaining }
            : undefined;
          if (!remaining.length) task.pages = (task.pages || 0) + 1;
          task.cursor = page.cursor || undefined;
          task.total = page.total ?? undefined;
          task.done = remaining.length === 0;
          if (run.mode === "search") run.total = page.total;
          this.library.saveRun(run);
        });
        this.rank(run);
        this.emit({ type: "changed", runId: id });
      }
      this.rank(run);
      if (run.mode === "ai" && !run.ai?.evaluated && this.ai) {
        run.message = "확인된 후보를 역할별로 평가하고 있습니다.";
        this.library.saveRun(run);
        this.emit({ type: "progress", runId: id });
        await this.ai.evaluate(run, signal);
        run.ai = { ...run.ai, evaluated: true };
      }
      const unresolved = run.inputIds.filter(
        (id) => !this.library.get(id).openalex,
      ).length;
      run.status = "completed";
      run.message = `${run.count}편 확인${run.tasks.some((t) => t.cursor || (this.library.pref<boolean>("linkedDiscoveries") === true && t.kind === "linked" && (t.size || 20) < 200)) ? " · 추가 조회할 결과가 있습니다." : ""}${run.ai?.partial ? " · 후보 상한 내 부분 결과" : ""}${unresolved ? ` · 식별자 없는 출발 문헌 ${unresolved}편은 미조회` : ""}${run.ai?.identityConflicts ? ` · 식별자 충돌 ${run.ai.identityConflicts}건 제외` : ""}${Object.keys(run.linkedFailures || {}).length ? ` · PubMed 의미 이웃 미조회 ${Object.keys(run.linkedFailures!).length}편` : ""}${run.ai?.seedQueryError ? " · 연구 질문을 검색어로 바꾸지 못해 seed 제목으로 검색" : ""}${structureSummary(run)}`;
    } catch (error) {
      const e = error instanceof AppError ? error : null;
      run.status = signal.aborted
        ? "cancelled"
        : e && ["BUDGET", "DAILY_BUDGET", "RATE_LIMIT"].includes(e.code)
          ? "paused_budget"
          : "failed";
      run.message = signal.aborted
        ? "취소됨 · 이미 확인한 후보는 유지됩니다."
        : e?.message ||
          "작업을 완료하지 못했습니다. 저장된 결과에서 재개할 수 있습니다.";
      if (e?.code === "RATE_LIMIT")
        run.retryAt = new Date(Date.now() + 60000).toISOString();
      this.rank(run);
    } finally {
      this.library.saveRun(run);
      this.active.delete(id);
      this.emit({ type: "changed", runId: id });
    }
  }
  /**
   * Once collecting is done, two steps, each once. First, a related run whose seeds have few
   * influential or recent citers widens to the recent citers of their closest references. Then
   * the papers the citation counts point at but the run has not seen are fetched, so the
   * foundations and latest papers among them can be judged. Each costs one OpenAlex call a task.
   */
  private planStructure(run: Run): boolean {
    if (run.phase !== "collect" || !STRUCTURAL.includes(run.mode) || run.rankingVersion === "shelf-v1")
      return false;
    if (run.structure?.planned && (run.mode !== "related" || run.structure.widenChecked)) return false;
    const basis = run.inputIds.map((id) => this.library.get(id));
    const entries = this.library.candidates(run.id);
    const pool = entries.map((e) => e.work);
    const s = analyze(basis, pool, Date.now(), widenedIds(entries));
    run.structure = { ...run.structure, area: s.area };
    if (run.mode === "related" && !run.structure.widenChecked) {
      run.structure.widenChecked = true;
      const recent = recentCiters(basis, pool);
      const sources = s.passing < MIN_FOLLOWUPS || recent < MIN_RECENT_CITERS
        ? widenSources(basis, entries.map((e) => ({ work: e.work, score: e.evidence.score })))
        : [];
      if (sources.length) {
        const since = new Date(Date.now() - 24 * 30.44 * 86400000).toISOString().slice(0, 10);
        run.tasks.push(...sources.map((w): Task => ({
          kind: "cites",
          query: w.openalex!,
          since,
          sort: "cited_by_count:desc",
          cursor: "*",
          origin: `${WIDEN_ORIGIN}참고문헌 「${shortTitle(w.title)}」의 최근 인용`,
          widen: true,
        })));
        run.structure.widened = `후속 인용 중 기준을 넘은 논문 ${s.passing}편${recent < MIN_RECENT_CITERS ? `, 최근 2년 반의 인용 ${recent}편` : ""}이라 참고문헌 ${sources.length}편의 최근 인용으로 넓힘`;
      }
      this.library.saveRun(run);
      return true;
    }
    if (s.pending.length)
      run.tasks.push({ kind: "batch", ids: s.pending, origin: "기반·최신 후보 확인" });
    run.structure.planned = true;
    this.library.saveRun(run);
    return true;
  }
  /**
   * A widened row must be recent work on the seeds' field: cited enough for its age (20 within a
   * year, 40 within two), citing the field's common references when its reference list is known,
   * and close to the seeds' interest in text, or, with no abstract, citing two of those references.
   */
  private admitWidened(run: Run, works: Work[]): Work[] {
    const profile = this.library.seedById(run.seedProfileId);
    const anchors = profile?.ids.map((id) => this.library.get(id)) || run.inputIds.map((id) => this.library.get(id));
    const related = relatedness(works, anchors, profile?.queries?.join(" ") || profile?.question || run.query);
    const area = new Set(run.structure?.area || []);
    return works.filter((w) => {
      if (!expandInfluential(w)) return false;
      const coupling = (w.references || []).filter((r) => area.has(r)).length;
      if (w.references?.length && area.size && !coupling) return false;
      const content = related.get(w.id);
      return (content?.score ?? 0) >= 0.075 || (!!content?.deferred && coupling >= 2);
    });
  }
  /** Seeds saved before queries existed, or while the model was unavailable, get them on their first related search. */
  private async fillSeedQueries(run: Run, signal: AbortSignal) {
    const profile = this.library.seedById(run.seedProfileId);
    if (run.mode !== "related" || !this.ai || !profile?.question.trim() || profile.queries?.length) return;
    run.message = "연구 질문을 영어 검색어로 바꾸고 있습니다.";
    this.library.saveRun(run);
    this.emit({ type: "progress", runId: run.id });
    try {
      const queries = await this.ai.seedQueries(profile.question, run, AbortSignal.any([signal, AbortSignal.timeout(120000)]));
      this.library.setSeedQueries(profile.id, queries);
    } catch (error) {
      if (signal.aborted) throw error;
      // The seed titles stand in for the question; a model left off in settings is not a failure.
      if (!(error instanceof AppError && error.code === "AI_DISABLED"))
        run.ai = { ...run.ai, seedQueryError: error instanceof Error ? error.message : "검색어를 만들지 못했습니다." };
    }
  }
  private async collectShelf(run: Run, task: Task, signal: AbortSignal) {
    let hits: ShelfHit[] = [];
    try {
      if (this.shelf?.enabled())
        hits = task.ids ? await this.shelf.similar(task.ids, 30, signal) : await this.shelf.search(task.query!, 30, signal);
    } catch (error) {
      signal.throwIfAborted();
      // The shelf is a shortcut, never a reason for a search to fail.
      run.message = error instanceof AppError ? error.message : "서고 검색을 완료하지 못했습니다.";
    }
    signal.throwIfAborted();
    const files = this.library.shelfMemberships(hits.map((h) => h.workId));
    this.library.transaction(() => {
      for (const hit of hits) {
        const work = this.library.get(hit.workId);
        this.library.candidate(run, work, {
          origins: [task.origin],
          seedIds: [],
          sharedIds: [],
          denominator: run.inputIds.length,
          relation: "shelf",
          score: null,
          reasons: [],
          hidden: [],
          deferred: false,
          shelf: { score: hit.score, folder: hit.folder, fileId: files.get(hit.workId)?.fileId || "" },
          scope: "내 서고 · 이 Mac에서 검색 · API 호출 없음",
        });
      }
      run.count = (this.library.db.prepare("SELECT count(*) AS n FROM candidates WHERE run_id=?").get(run.id) as { n: number }).n;
      task.done = true;
      task.total = hits.length;
      this.library.saveRun(run);
    });
    this.rank(run);
    this.emit({ type: "changed", runId: run.id });
  }
  rank(run: Run) {
    const entries = this.library.candidates(run.id);
    const profile = this.library.seedById(run.seedProfileId);
    const anchors = profile?.ids.map((id) => this.library.get(id)) || [];
    const basis = run.inputIds.map((id) => this.library.get(id));
    const related = relatedness(
      entries.map((e) => e.work),
      anchors,
      profile?.queries?.join(" ") || profile?.question || run.query,
    );
    const structure = STRUCTURAL.includes(run.mode) && basis.length
      ? analyze(basis, entries.map((e) => e.work), Date.now(), widenedIds(entries))
      : null;
    const counts: Partial<Record<StructureRole, number>> = {};
    const citing = new Map<string, Work[]>();
    for (const entry of entries)
      for (const ref of entry.work.references || []) {
        const arr = citing.get(ref) || [];
        arr.push(entry.work);
        citing.set(ref, arr);
      }
    this.library.transaction(() => {
      for (const { work, evidence } of entries) {
        const content = related.get(work.id)!;
        evidence.score = content.score;
        evidence.deferred = content.deferred;
        if (["references", "commonReferences"].includes(run.mode))
          evidence.seedIds = basis
            .filter(
              (s) => work.openalex && s.references?.includes(work.openalex),
            )
            .map((s) => s.id);
        else if (["citedBy", "commonCiting"].includes(run.mode))
          evidence.seedIds = basis
            .filter((s) => s.openalex && work.references?.includes(s.openalex))
            .map((s) => s.id);
        const references = new Set(work.references || []);
        evidence.sharedIds = [
          ...new Set(
            basis.flatMap((s) =>
              (s.references || []).filter((ref) => references.has(ref)),
            ),
          ),
        ];
        const pmid = pmidOf(work);
        const linked = Object.entries(run.linked || {}).flatMap(([seedId, neighbors]) =>
          pmid && neighbors[pmid] ? [{ seedId, neighbor: neighbors[pmid] }] : [],
        );
        if (linked.length) evidence.linked = {
          score: Math.max(...linked.map((l) => l.neighbor.score)),
          seedIds: [...new Set(linked.map((l) => l.seedId))],
          isReview: linked.some((l) => l.neighbor.isReview),
        };
        // The relevance filter must see the same semantic signal as the ranking.
        // Keep the separate deferred flag for candidates lacking an abstract.
        evidence.score = evidence.linked
          ? (content.score || 0) + linkedBoost(evidence.linked.score, evidence.linked.seedIds.length)
          : content.score;
        evidence.reasons = [];
        const area = structure?.checks.get(work.id);
        const foundation = structure?.foundations.get(work.id);
        const newest = structure?.latest.get(work.id);
        const followup = structure?.followups.get(work.id);
        const role: StructureRole | undefined = foundation ? "foundation" : followup ? "followup" : newest ? "latest" : undefined;
        if (area) evidence.structure = { coupling: area.coupling, checked: area.checked, ...(role ? { role } : {}) };
        else delete evidence.structure;
        // The part a paper plays around the seeds explains it best, so it leads the reasons.
        if (foundation)
          evidence.reasons.push(foundation.path === "cocited"
            ? `기반 문헌 · 출발 문헌 쪽 참고문헌 목록 ${foundation.cited}/${foundation.lists}개가 인용${structure!.recent >= 10 ? ` · 최근 연구 ${Math.round(foundation.usage.share * 100)}%가 인용` : ""}`
            : `기반 문헌 · 최근 ${structure!.recent}편 중 ${Math.round(foundation.usage.share * 100)}%가 인용하는 분야의 공통 기반`);
        if (followup)
          evidence.reasons.push(followup.route === "seed"
            ? `영향력 있는 후속 연구 · 출판 후 월 ${followup.rate.toFixed(1)}회 인용`
            : `영향력 있는 후속 연구 · 출발 문헌의 참고문헌을 잇는 최근 연구 · 월 ${followup.rate.toFixed(1)}회 인용`);
        if (newest)
          evidence.reasons.push(`최신 주목 · 이후 나온 최근 연구 ${newest.usage.support}/${newest.usage.eligible}편(${Math.round((newest.usage.support / newest.usage.eligible) * 100)}%)이 인용`);
        if (evidence.shelf) evidence.reasons.push(`내 서고 · ${evidence.shelf.folder || "수신함"}`);
        if (evidence.linked) evidence.reasons.push(evidence.linked.seedIds.length > 1
          ? `PubMed 의미 이웃 · 출발 문헌 ${evidence.linked.seedIds.length}편 공통`
          : `PubMed 의미 이웃 · 유사도 ${evidence.linked.score.toFixed(2)}`);
        if (evidence.seedIds.length)
          evidence.reasons.push(
            `${evidence.denominator}편 중 ${evidence.seedIds.length}편과 ${run.mode.includes("References") || run.mode === "references" ? "참고문헌" : "발견"} 연결`,
          );
        if (evidence.sharedIds.length)
          evidence.reasons.push(
            `출발 문헌과 공유하는 참고문헌 ${evidence.sharedIds.length}편`,
          );
        if (work.openalex) {
          const cociting = basis.flatMap((s) =>
            s.openalex
              ? (citing.get(work.openalex!) || [])
                  .filter((c) => c.references?.includes(s.openalex!))
                  .map((c) => c.openalex!)
              : [],
          );
          evidence.coCitingIds = [...new Set(cociting)];
          if (cociting.length)
            evidence.reasons.push(
              `확보한 이웃 내 공동인용 문헌 ${new Set(cociting).size}편`,
            );
        }
        if (content.seedIds.length)
          evidence.reasons.push(
            `초기 관심 ${content.seedIds.length}편과 텍스트·주제 겹침`,
          );
        if (area?.checked)
          evidence.reasons.push(area.coupling
            ? `출발 문헌 분야의 기반 문헌 ${area.coupling}편 인용`
            : "출발 문헌 분야의 기반 문헌을 인용하지 않음 · 다른 분야일 수 있음");
        if (content.deferred)
          evidence.reasons.push("초록 부족 · 관련성 판단 보류");
        if (work.references === null)
          evidence.reasons.push("참고문헌 정보 미제공");
        const score =
          (evidence.score || 0) +
          Math.min(0.15, evidence.seedIds.length * 0.025) +
          uptake(work) +
          (area?.checked ? (area.coupling ? Math.min(0.06, area.coupling * 0.015) : -0.1) : 0) +
          (role ? ROLE_BONUS[role] : 0);
        this.library.updateEvidence(run.id, work.id, evidence, score);
        if (role) counts[role] = (counts[role] || 0) + 1;
      }
    });
    if (structure) run.structure = { ...run.structure, counts };
  }
}
