import { test, expect } from "bun:test";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Library } from "../../src/service/db/database";
import { mergeWorks, undoMerge } from "../../src/service/db/merge";
import { deleteTrashedWorks } from "../../src/service/db/trash";
import { GenealogyAI } from "../../src/service/genealogy/llm";
import { GenealogyStore } from "../../src/service/genealogy/store";
import { genealogyTools } from "../../src/service/genealogy/tools";
import { hashFile } from "../../src/service/interchange/pdf";
import { Shelf } from "../../src/service/shelf/indexer";
import { folderId } from "../../src/service/shelf/scanner";
import { OpenAlex } from "../../src/service/providers/openalex";
import { ResearchEngine, type ResearchDeps } from "../../src/service/research/engine";
import { ResearchStore } from "../../src/service/research/store";
import { applyPatches, cutText, dropNumericCitations, rankPassages, segments, sentencesOf, strayNumbers } from "../../src/service/research/text";
import { escapeMarkdown } from "../../src/service/research/report";
import { DEFAULT_AI } from "../../src/service/providers/openai";
import { blankWork } from "../../src/shared/domain";
import { citationNumbers, defaultResearchSettings, evidenceIds, expandRanges, type ResearchSettings } from "../../src/shared/research";
import { AppError, DEFAULT_FILTERS, now, type AppEvent, type Run, type Work } from "../../src/shared/types";
import { WORKER, makePdf } from "./genealogy-helpers";

const QUESTION = "수면 방추파는 기억 공고화에 기여하는가?";
const SHELF_TEXT = "In forty adults, spindle density during stage two sleep correlated with overnight recall (r = 0.42), and the effect held after adjusting for age.";
const NULL_TEXT = "Pharmacological enhancement of spindles with zolpidem did not improve overnight recall in the 25 participants who completed both nights.";
const NEW_TEXT = "Closed loop stimulation raised spindle activity by 18 percent and improved recall of word pairs relative to sham stimulation.";
const PAYWALLED = "A meta-analysis of 53 studies found a small association between spindle power and declarative memory performance.";

type Input = Record<string, any>;
/** Answers each stage from its input, so the engine's own bookkeeping is what is tested. */
function fakeAI(overrides: Partial<Record<"plan" | "evidence" | "judge" | "synthesis" | "section" | "critic" | "summary" | "check", (input: Input, call: number) => unknown>> = {}) {
  const calls: { stage: string; input: Input; instruction: string }[] = [];
  const stages = {
    plan: () => ({
      title: "수면 방추파와 기억 공고화",
      questions: [
        { question: "방추파와 기억 수행은 관련되는가?", why: "연관의 크기를 정한다", queries: ["sleep spindle density overnight recall"], counter: "spindle enhancement no memory improvement" },
        { question: "방추파를 늘리면 기억이 좋아지는가?", why: "인과를 가른다", queries: ["closed loop stimulation spindle activity recall"], counter: "" },
      ],
    }),
    evidence: (input: Input) => ({
      findings: input.passages.flatMap((p: { n: number; text: string }) => {
        const sentence = [SHELF_TEXT, NULL_TEXT, NEW_TEXT, PAYWALLED].find((t) => p.text.replace(/\s+/g, " ").includes(t.slice(0, 60)));
        return sentence ? [{ n: p.n, claim: `방추파와 회상에 관한 결과를 보고했다`, quote: sentence.slice(0, 80), kind: "관찰 연구", stance: sentence === NULL_TEXT ? "opposes" : "supports" }] : [];
      }),
      finding: "방추파와 회상이 관련된다.",
      sufficient: false,
      gaps: [{ need: "직접 조작한 연구", query: "closed-loop spindle stimulation memory" }],
    }),
    judge: (input: Input) => ({ papers: input.candidates.map((c: { id: string; title: string }) => ({ id: c.id, relevance: /unrelated/i.test(c.title) ? 0.1 : 0.9, questions: ["Q2"], essential: /meta-analysis/i.test(c.title), reason: "직접 근거를 더한다" })) }),
    synthesis: (input: Input) => ({
      title: "수면 방추파와 기억 공고화",
      answer: "방추파는 기억 공고화와 관련되지만 약물로 늘린 효과는 확인되지 않았다.",
      confidence: "moderate",
      tensions: [{ issue: "연관과 인과", sides: [{ position: "관련된다", evidence: [input.evidence[0].id] }], assessment: "연관은 일관되다." }],
      sections: [
        { title: "연관은 일관되게 보고된다", thesis: "방추파 밀도와 회상은 관련된다", evidence: input.evidence.slice(0, 2).map((e: { id: string }) => e.id) },
        { title: "조작 연구가 가르는 것", thesis: "자극 방식에 따라 다르다", evidence: input.evidence.slice(1).map((e: { id: string }) => e.id) },
      ],
      limitations: ["대부분 젊은 성인을 연구했다."],
    }),
    section: (input: Input) => ({
      markdown: `이 절은 근거를 차례로 살핀다. ${input.evidence.map((e: { id: string }) => `방추파와 회상의 관계가 보고되었다 [${e.id}].`).join(" ")} 이 결과는 다음 물음으로 이어진다. ${"근거의 범위를 함께 읽어야 한다. ".repeat(3)}`,
      summary: "근거를 정리했다.",
    }),
    critic: () => ({ edits: [], limitations: [] }),
    summary: (input: Input) => ({ markdown: `방추파는 기억 공고화와 관련된다 [${evidenceIds(input.report[0].text)[0]}]. ${"이 답은 연관에 관한 것이며 조작 연구가 더 필요하다. ".repeat(3)}` }),
    check: (input: Input) => ({ sentences: input.sentences.map((s: { n: number; cites: string[] }) => ({ n: s.n, verdict: s.cites.length ? "supported" : "neutral", note: "", fix: "" })) }),
    ...overrides,
  };
  const stageOf = (i: string): keyof typeof stages =>
    i.startsWith("Plan a literature") ? "plan" : i.startsWith("Extract evidence") ? "evidence" : i.startsWith("Choose papers") ? "judge" : i.startsWith("Turn a ledger") ? "synthesis"
      : i.startsWith("Write one section") ? "section" : i.startsWith("You are a critical") ? "critic" : i.startsWith("Write the opening") ? "summary" : "check";
  return {
    calls,
    client: {
      complete: async (request: { instruction: string; input: string }) => {
        const stage = stageOf(request.instruction);
        const input = JSON.parse(request.input) as Input;
        calls.push({ stage, input, instruction: request.instruction });
        return JSON.stringify(await stages[stage](input, calls.filter((c) => c.stage === stage).length));
      },
    },
  };
}

async function fixture(ai = fakeAI(), deps: Partial<ResearchDeps> = {}) {
  const root = await mkdtemp(join(tmpdir(), "researchbunny-research-"));
  const db = new Library(join(root, "library"));
  const projectId = db.projects()[0].id;
  const events: AppEvent[] = [];
  const add = (w: Partial<Work>) => db.upsert(blankWork({ source: "openalex", ...w })).work;
  const attach = async (work: Work, pages: string[]) => {
    const path = join(root, `${work.id}.pdf`);
    await makePdf(path, pages);
    db.saveAttachment({ id: randomUUID(), workId: work.id, hash: await hashFile(path), path, name: "p.pdf", mode: "linked", exists: true, size: 1, status: "ok" });
  };
  const first = add({ title: "Spindle density and recall", authors: ["Ada Moon"], year: 2015, doi: "10.1/a", openalex: "W1" });
  const second = add({ title: "Zolpidem and spindles", authors: ["Ben Sun", "Cal Star"], year: 2018, doi: "10.1/b", openalex: "W2" });
  const found: Work[] = [
    blankWork({ source: "openalex", openalex: "W10", title: "Closed-loop spindle stimulation", authors: ["Dee Sky"], year: 2021, doi: "10.1/c", abstract: "We stimulated spindles." }),
    blankWork({ source: "openalex", openalex: "W11", title: "Spindles and memory: a meta-analysis", authors: ["Eve Dawn"], year: 2022, doi: "10.1/d", abstract: PAYWALLED }),
    blankWork({ source: "openalex", openalex: "W12", title: "Unrelated soil chemistry", authors: ["Fay Hill"], year: 2020, doi: "10.1/e", abstract: "Soil." }),
  ];
  const searches: string[] = [];
  const downloaded: string[][] = [];
  const downloads = {
    active: new Map(),
    sciHub: () => ({ enabled: false, mirrors: [] }),
    control: () => {},
    /** The first new paper downloads; the meta-analysis is behind a paywall. */
    start: ({ ids }: { ids: string[] }) => {
      downloaded.push(ids);
      const run: Run = { id: randomUUID(), projectId, mode: "search", query: "", seedProfileId: null, inputIds: ids, filters: DEFAULT_FILTERS, status: "running", createdAt: now(), updatedAt: now(), calls: 0, maxCalls: 0, maxCandidates: 0, total: ids.length, count: 0, message: "", tasks: [], rankingVersion: "t", download: { includeBooks: false, useBrowser: false, items: [] } };
      db.saveRun(run);
      void (async () => {
        for (const id of ids) {
          const work = db.get(id);
          const ok = work.openalex === "W10";
          if (ok) await attach(work, [`Results\n${NEW_TEXT.match(/.{1,80}(\s|$)/g)!.join("\n")}`]);
          run.download!.items.push({ workId: id, title: work.title, status: ok ? "completed" : "failed", message: ok ? "확보" : "구독이 필요한 논문입니다." });
        }
        run.status = "completed";
        db.saveRun(run);
      })();
      return run;
    },
  };
  const store = new ResearchStore(db);
  const engine = () => new ResearchEngine({
    db,
    store,
    ai: new GenealogyAI(db, { codex: ai.client }, undefined, [1, 1]),
    oa: { page: async (params: Record<string, string>) => ({ works: params["search.semantic"] ? found : [], cursor: null, total: 0, cached: false, fetchedAt: now() }) },
    downloads: downloads as never,
    texts: new GenealogyStore(db),
    workerPath: WORKER,
    emit: (event) => events.push(event),
    search: async (query, options) => {
      searches.push(query);
      const hit = (id: number, work: Work, text: string) => ({ passageId: id, workId: work.id, fileId: "f", attachmentId: null, title: work.title, authors: work.authors, year: work.year, folder: "", page: id, pageEnd: id, section: "Results", text, score: 1, lexicalRank: 1, semanticRank: null });
      const hits = options.works ? [] : [hit(3, first, SHELF_TEXT), hit(7, second, NULL_TEXT)];
      return { hits, terms: [], semantic: true, coverage: { docs: 2, total: 2, embedded: 2, passages: 2 } };
    },
    folderWorks: () => [],
    indexed: () => new Set(),
    shelfWritable: async () => true,
    busy: () => false,
    fetcher: async () => new Response("{}", { status: 200 }),
    pollMs: 5,
    ...deps,
  });
  const settings = (patch: Partial<ResearchSettings> = {}): ResearchSettings => ({ ...defaultResearchSettings({ ...DEFAULT_AI, aiProvider: "codex" }, QUESTION), depth: "quick", ...patch });
  return { root, db, projectId, store, engine, settings, events, searches, downloaded, first, second, add, attach, ai, close: async () => { db.close(); await rm(root, { recursive: true, force: true }); } };
}
async function settle(engine: ResearchEngine, id: string) {
  const until = Date.now() + 30000;
  while (engine.active.has(id)) {
    if (Date.now() > until) throw new Error("research did not finish");
    await Bun.sleep(10);
  }
  return engine.view(id);
}

test("sentences split without losing a byte and patches touch only their sentence", () => {
  const md = "## 제목\n\n첫 문장이다 [E1]. Smith et al. 은 r = 0.42를 보고했다 [E2; E3]. 마지막 문장.[E4]\n\n- 항목 하나 [E5].\n- 항목 둘.\n\n| 연구 | 결과 |\n|---|---|\n| A | 증가 [E6] |\n";
  expect(segments(md).map((s) => s.text).join("")).toBe(md);
  expect(sentencesOf(md)).toEqual(["첫 문장이다 [E1].", "Smith et al. 은 r = 0.42를 보고했다 [E2; E3].", "마지막 문장.[E4]", "항목 하나 [E5].", "항목 둘.", "| 연구 | 결과 |", "| A | 증가 [E6] |"]);
  const patched = applyPatches(md, [{ n: 1, action: "delete", text: "" }, { n: 3, action: "delete", text: "" }, { n: 4, action: "replace", text: "항목 셋 [E9]." }]);
  expect(patched).toContain("첫 문장이다 [E1]. 마지막 문장.[E4]\n\n- 항목 셋 [E9].\n");
  expect(patched).not.toContain("항목 하나");
  expect(evidenceIds(md)).toEqual(["E1", "E2", "E3", "E4", "E5", "E6"]);
  expect(applyPatches(md, [])).toBe(md);
  expect(applyPatches("하나.", [{ n: 0, action: "insert_after", text: "둘 [E1]." }])).toBe("하나. 둘 [E1].");
});

test("stray numbers, passage ranking, text cutting and Markdown escaping", () => {
  expect(strayNumbers("상관은 0.42였고 53편을 묶었다", ["r = .42 in all"])).toEqual(["53"]);
  expect(strayNumbers("1,234명 중 12.5%", ["1234 people, 12,5 percent"])).toEqual([]);
  const p = (id: string, text: string) => ({ id, workId: id, basis: "pdf" as const, page: 1, pageEnd: 1, section: "", text });
  expect(rankPassages([p("a", "soil chemistry"), p("b", "sleep spindle density"), p("c", "sleep only")], ["spindle density during sleep"], 5).map((x) => x.id)).toEqual(["b", "c"]);
  expect(cutText(`${"A sentence here. ".repeat(200)}\nshort`, 500).every((t) => t.length <= 520)).toBe(true);
  expect(escapeMarkdown("p<0.05 @x [1] $a$")).toBe("p\\<0.05 \\@x \\[1\\] \\$a\\$");
  expect([...citationNumbers(["x [E2; E1].", "y [E3]."], new Map([["E1", "a"], ["E2", "b"], ["E3", "a"]]))]).toEqual([["b", 1], ["a", 2]]);
});

test("a question becomes a report: shelf evidence, a downloaded paper, a request for the paywalled one, and checked citations", async () => {
  const f = await fixture(undefined, { tools: genealogyTools });
  try {
    const engine = f.engine();
    const r = engine.create(f.projectId, f.settings());
    engine.start(r.id, "continue");
    const view = await settle(engine, r.id);
    expect(view.research.job).toMatchObject({ status: "completed" });
    expect(view.research.title).toBe("수면 방추파와 기억 공고화");
    // The counter-search runs with the ordinary ones.
    expect(f.searches).toContain("spindle enhancement no memory improvement");
    // The same finding for two questions is one ledger item.
    expect(view.evidence.filter((e) => e.quote.startsWith("In forty adults"))).toHaveLength(1);
    expect(view.evidence.find((e) => e.quote.startsWith("In forty adults"))).toMatchObject({ page: 3, basis: "pdf", questions: expect.arrayContaining(["Q1", "Q2"]) });
    const paper = (title: RegExp) => view.papers.find((p) => title.test(p.title));
    expect(paper(/Closed-loop/)).toMatchObject({ basis: "pdf", origin: "new", request: null, cited: true });
    expect(paper(/meta-analysis/)).toMatchObject({ basis: "abstract", essential: true, request: { status: "needed", message: "구독이 필요한 논문입니다." } });
    expect(paper(/soil/)).toBeUndefined();
    // Added papers are archive entries; shelf papers are only cited.
    expect(f.db.state(f.projectId, paper(/meta-analysis/)!.workId!).screening).toBe("included");
    expect(f.db.db.prepare("SELECT 1 FROM project_works WHERE work_id=?").get(f.first.id)).toBeNull();
    expect(f.store.list(f.projectId)[0]).toMatchObject({ papers: 4, requests: 1, done: true });
    expect(view.review).toMatchObject({ flags: [] });
    expect(view.review!.cited).toBe(view.review!.supported);
    const md = await readFile(view.outputs.markdown!, "utf8");
    expect(md).toContain(`[@${f.first.citekey}]`);
    expect(md).not.toMatch(/\[E\d+/);
    expect(md).toContain("## 원문을 확보하지 못한 논문");
    expect(md).toContain("# 부록 A. 인용 근거");
    expect(await readFile(view.outputs.bib!, "utf8")).toContain(`{${f.first.citekey},`);
    if (genealogyTools().pandoc) {
      expect(view.outputs.errors).toEqual([]);
      expect(existsSync(view.outputs.epub!)).toBe(true);
    }
    expect(f.events.some((e) => e.type === "research" && e.finished?.body.includes("직접 받을 논문 1편"))).toBe(true);
    // Passage text stays in the service.
    expect(view.evidence.every((e) => e.text === undefined)).toBe(true);
  } finally {
    await f.close();
  }
});

test("invented quotes and numbers never reach the ledger", async () => {
  const f = await fixture(fakeAI({
    evidence: () => ({
      findings: [
        { n: 1, claim: "상관이 0.42였다", quote: "spindle density during stage two sleep correlated with overnight recall", kind: "관찰 연구", stance: "supports" },
        { n: 1, claim: "상관이 0.97이었다", quote: "spindle density during stage two sleep correlated with overnight recall", kind: "관찰 연구", stance: "supports" },
        { n: 2, claim: "방추파가 회상을 두 배로 높였다", quote: "spindles doubled overnight recall in every participant", kind: "관찰 연구", stance: "supports" },
        { n: 9, claim: "없는 구절의 주장", quote: "spindle density during stage two sleep", kind: "관찰 연구", stance: "supports" },
      ],
      finding: "", sufficient: true, gaps: [],
    }),
  }));
  try {
    const engine = f.engine();
    const r = engine.create(f.projectId, f.settings({ expand: false }));
    engine.start(r.id, "continue");
    const view = await settle(engine, r.id);
    // Most were bad, so each question was asked once more with the reason.
    expect(f.ai.calls.filter((c) => c.stage === "evidence")).toHaveLength(4);
    expect(f.ai.calls.filter((c) => c.stage === "evidence").some((c) => c.instruction.includes("not an exact excerpt"))).toBe(true);
    expect(view.evidence.map((e) => e.claim)).toEqual(["상관이 0.42였다"]);
    expect(f.downloaded).toEqual([]);
  } finally {
    await f.close();
  }
});

test("the citation check corrects, removes and flags sentences, and leaves the others alone", async () => {
  const f = await fixture(fakeAI({
    section: (input) => {
      const id = input.evidence[0].id;
      return { markdown: `도입 문장이다. 방추파가 모든 사람의 기억을 높인다 [${id}]. 방추파는 치매를 치료한다 [${id}]. 회상과 관련되었다 [${id}]. 수면은 뇌의 노폐물을 치운다. ${"해석을 덧붙인다. ".repeat(5)}`, summary: "" };
    },
    check: (input) => ({
      sentences: input.sentences.map((s: { n: number; text: string; cites: string[] }) => {
        if (s.text.includes("모든 사람")) return { n: s.n, verdict: "partial", note: "범위를 넓혔다", fix: `성인에서 방추파와 회상이 관련되었다 [${s.cites[0]}].` };
        if (s.text.includes("치매")) return { n: s.n, verdict: "unsupported", note: "근거에 없다", fix: "" };
        if (s.text.includes("노폐물")) return { n: s.n, verdict: "uncited", note: "출처가 없다", fix: "" };
        return { n: s.n, verdict: s.cites.length ? "supported" : "neutral", note: "", fix: "" };
      }),
    }),
  }));
  try {
    const engine = f.engine();
    const r = engine.create(f.projectId, f.settings({ expand: false }));
    engine.start(r.id, "continue");
    const view = await settle(engine, r.id);
    const uid = view.synthesis!.sections[0].uid;
    expect(view.texts[uid]).not.toContain("치매");
    expect(view.texts[uid]).toMatch(/^도입 문장이다\. 성인에서 방추파와 회상이 관련되었다 \[E\d+\]\. 회상과 관련되었다 \[E\d+\]\. 수면은 뇌의 노폐물을 치운다\./);
    const kinds = view.review!.flags.filter((x) => x.section === uid).map((x) => x.kind).sort();
    expect(kinds).toEqual(["fixed", "removed", "uncited"]);
    // A corrected sentence is read again before it counts.
    expect(f.ai.calls.some((c) => c.stage === "check" && c.input.sentences.length === 1)).toBe(true);
    expect(view.research.job?.status).toBe("completed");
  } finally {
    await f.close();
  }
});

test("a critic's edits are applied only when they meet the writer's rules", async () => {
  const f = await fixture(fakeAI({
    critic: (input) => {
      const s = input.report[0];
      const id = input.evidence[0].id;
      return {
        edits: [
          { section: s.section, n: 0, action: "insert_after", text: `반대 결과도 있다 [${id}].`, reason: "반대 근거가 빠졌다" },
          { section: s.section, n: 1, action: "replace", text: "지어낸 근거다 [E999].", reason: "나쁜 편집" },
          { section: s.section, n: 2, action: "replace", text: `효과는 97.3%였다 [${id}].`, reason: "나쁜 수치" },
          { section: "nowhere", n: 0, action: "delete", text: "", reason: "없는 절" },
        ],
        limitations: ["노인 연구가 없다."],
      };
    },
  }));
  try {
    const engine = f.engine();
    const r = engine.create(f.projectId, f.settings({ expand: false, depth: "standard" }));
    engine.start(r.id, "continue");
    const view = await settle(engine, r.id);
    const text = view.texts[view.synthesis!.sections[0].uid];
    expect(text).toContain("이 절은 근거를 차례로 살핀다. 반대 결과도 있다 [E1].");
    expect(text).not.toContain("지어낸");
    expect(text).not.toContain("97.3");
    expect(view.review!.edits).toEqual([{ section: view.synthesis!.sections[0].uid, reason: "반대 근거가 빠졌다" }]);
    expect(view.synthesis!.limitations).toContain("노인 연구가 없다.");
  } finally {
    await f.close();
  }
});

test("a PDF the person supplies later is taken in and the report written anew, keeping the old file", async () => {
  const f = await fixture();
  try {
    const engine = f.engine();
    const r = engine.create(f.projectId, f.settings());
    engine.start(r.id, "continue");
    let view = await settle(engine, r.id);
    expect(() => engine.start(r.id, "update")).toThrow("새로 받은 원문이 없습니다");
    const asked = view.papers.find((p) => p.request)!;
    await f.attach(f.db.get(asked.workId!), [`Results\n${PAYWALLED.match(/.{1,80}(\s|$)/g)!.join("\n")}\nThe pooled correlation was 0.17 across samples.`]);
    expect(engine.view(r.id).papers.find((p) => p.key === asked.key)!.received).toBe(true);
    const before = f.ai.calls.length;
    engine.start(r.id, "update");
    view = await settle(engine, r.id);
    expect(view.research.job).toMatchObject({ status: "completed" });
    expect(view.papers.find((p) => p.key === asked.key)).toMatchObject({ basis: "pdf", request: null, received: false });
    // A finding first read in the abstract now points at its PDF page.
    expect(view.evidence.filter((e) => e.key === asked.key)).toMatchObject([{ basis: "pdf", page: 1 }]);
    // Only the new full text is read; planning and the shelf search are not repeated.
    expect(f.ai.calls.slice(before).filter((c) => c.stage === "plan")).toEqual([]);
    expect(f.ai.calls.slice(before).filter((c) => c.stage === "evidence").every((c) => c.input.passages.every((p: { paper: string }) => p.paper.includes("meta-analysis")))).toBe(true);
    expect(await readdir(join(view.research.workspace, "versions"))).toHaveLength(1);
  } finally {
    await f.close();
  }
});

test("a spent subscription pauses the job, and it goes on from the unfinished section", async () => {
  let limited = true;
  const f = await fixture(fakeAI({
    section: (input) => {
      if (input.section.number === 2 && limited) throw new AppError("BUDGET", "사용 한도에 도달했습니다.");
      return { markdown: `근거가 있다 [${input.evidence[0].id}]. ${"이어지는 해석 문장이다. ".repeat(6)}`, summary: "요약" };
    },
  }));
  try {
    let engine = f.engine();
    const r = engine.create(f.projectId, f.settings({ expand: false }));
    engine.start(r.id, "continue");
    let view = await settle(engine, r.id);
    expect(view.research.job).toMatchObject({ status: "paused", step: "write" });
    expect(view.synthesis!.sections.map((s) => s.written)).toEqual([true, false]);
    limited = false;
    // The app was quit in between.
    engine = f.engine();
    const before = f.ai.calls.length;
    engine.start(r.id, "continue");
    view = await settle(engine, r.id);
    expect(view.research.job).toMatchObject({ status: "completed" });
    expect(f.ai.calls.slice(before).filter((c) => c.stage === "section")).toHaveLength(1);
    expect(f.ai.calls.slice(before).some((c) => ["plan", "evidence", "synthesis"].includes(c.stage))).toBe(false);
  } finally {
    await f.close();
  }
});

test("a job left running by a quit is marked interrupted; pauses for the plan and for essential papers", async () => {
  const f = await fixture();
  try {
    let engine = f.engine();
    const r = engine.create(f.projectId, f.settings({ pauseAtPlan: true, waitForPdfs: true }));
    engine.start(r.id, "continue");
    let view = await settle(engine, r.id);
    expect(view.research.job).toMatchObject({ status: "paused", step: "plan" });
    engine.savePlan(r.id, [{ id: "Q1", question: "고친 질문인가?", queries: ["edited query"] }, { question: "새 질문인가?", queries: [""] }]);
    expect(engine.view(r.id).questions.map((q) => [q.id, q.question, q.queries])).toEqual([["Q1", "고친 질문인가?", ["edited query"]], ["Q3", "새 질문인가?", ["새 질문인가?"]]]);
    engine.start(r.id, "continue");
    view = await settle(engine, r.id);
    expect(f.searches).toContain("edited query");
    expect(view.research.job).toMatchObject({ status: "paused", step: "expand" });
    expect(view.research.job!.message).toContain("답을 좌우하는 논문 1편");
    engine.waive(r.id, view.papers.find((p) => p.request)!.key, true);
    expect(f.store.list(f.projectId)[0].requests).toBe(0);
    const stuck = f.store.get(r.id);
    f.store.save({ ...stuck, job: { ...stuck.job!, status: "running" } });
    engine = f.engine();
    expect(engine.view(r.id).research.job!.status).toBe("interrupted");
    engine.start(r.id, "continue");
    expect((await settle(engine, r.id)).research.job!.status).toBe("completed");
  } finally {
    await f.close();
  }
});

test("a collection's papers outside the shelf index are read directly, and their missing PDFs asked for", async () => {
  const f = await fixture();
  try {
    const collection = f.db.createCollection(f.projectId, "방추파").id;
    const withPdf = f.add({ title: "Spindle density in adults", authors: ["Gia Fox"], year: 2019, doi: "10.1/x", openalex: "W30" });
    const noPdf = f.add({ title: "Spindle meta study", authors: ["Hal Ox"], year: 2017, doi: "10.1/y", openalex: "W31", abstract: PAYWALLED });
    await f.attach(withPdf, [`Results\n${SHELF_TEXT.match(/.{1,80}(\s|$)/g)!.join("\n")}`]);
    for (const w of [withPdf, noPdf]) {
      f.db.mutate(f.projectId, [w.id], { screening: "included" });
      f.db.db.prepare("INSERT INTO collection_works VALUES(?,?)").run(collection, w.id);
    }
    const engine = f.engine();
    const r = engine.create(f.projectId, f.settings({ scope: { kind: "collection", collectionId: collection }, expand: false }));
    engine.start(r.id, "continue");
    const view = await settle(engine, r.id);
    expect(view.research.job!.status).toBe("completed");
    expect(view.papers.find((p) => p.workId === withPdf.id)).toMatchObject({ basis: "pdf", origin: "archive", request: null });
    expect(view.evidence.find((e) => e.basis === "pdf")!.page).toBe(1);
    expect(view.papers.find((p) => p.workId === noPdf.id)).toMatchObject({ basis: "abstract", request: { status: "needed" } });
    expect(view.scopeName).toBe("컬렉션 · 방추파");
    expect(() => engine.create(f.projectId, f.settings({ scope: { kind: "collection", collectionId: "gone" } }))).toThrow("컬렉션");
    expect(f.store.list(f.projectId)).toHaveLength(1);
  } finally {
    await f.close();
  }
});

test("no evidence pauses with advice; papers the person excluded are not brought back", async () => {
  const f = await fixture(fakeAI({ evidence: () => ({ findings: [], finding: "없음", sufficient: false, gaps: [] }) }));
  try {
    const excluded = f.add({ title: "Closed-loop spindle stimulation", authors: ["Dee Sky"], year: 2021, doi: "10.1/c", openalex: "W10", abstract: "We stimulated spindles." });
    f.db.mutate(f.projectId, [excluded.id], { screening: "excluded" });
    const engine = f.engine();
    const r = engine.create(f.projectId, f.settings());
    engine.start(r.id, "continue");
    const view = await settle(engine, r.id);
    expect(view.research.job).toMatchObject({ status: "paused", step: "synthesize" });
    expect(view.papers.map((p) => p.title)).toEqual(["Spindles and memory: a meta-analysis"]);
    expect(f.db.state(f.projectId, excluded.id).screening).toBe("excluded");
  } finally {
    await f.close();
  }
});

test("merging, undoing and deleting papers keeps the report's citations", async () => {
  const f = await fixture();
  try {
    const engine = f.engine();
    const r = engine.create(f.projectId, f.settings({ expand: false }));
    engine.start(r.id, "continue");
    await settle(engine, r.id);
    const twin = f.add({ title: "Spindle density and recall (copy)", authors: ["Ada Moon"], year: 2015 });
    mergeWorks(f.db, twin.id, f.first.id);
    const row = () => engine.view(r.id).papers.find((p) => p.key === f.first.citekey)!;
    expect(row().workId).toBe(twin.id);
    expect(undoMerge(f.db)).toBe(true);
    expect(row().workId).toBe(f.first.id);
    f.db.mutate(f.projectId, [f.first.id], { screening: "trash" });
    deleteTrashedWorks(f.db, f.projectId, [f.first.id]);
    expect(row()).toMatchObject({ workId: null, title: "Spindle density and recall" });
    engine.start(r.id, "render");
    const view = await settle(engine, r.id);
    expect(view.research.job!.status).toBe("completed");
    expect(await readFile(view.outputs.bib!, "utf8")).toContain(`{${f.first.citekey},`);
    engine.remove(r.id);
    expect(f.db.db.prepare("SELECT count(*) AS n FROM research_papers").get()).toEqual({ n: 0 });
  } finally {
    await f.close();
  }
});

test("one section is changed on request, checked and rendered; the others stay", async () => {
  const f = await fixture();
  try {
    const engine = f.engine();
    const r = engine.create(f.projectId, f.settings({ expand: false }));
    engine.start(r.id, "continue");
    const before = await settle(engine, r.id);
    const [a, b] = before.synthesis!.sections;
    const asked = f.ai.calls.length;
    engine.rewrite(r.id, b.uid, "반대 결과를 먼저 쓰세요");
    const after = await settle(engine, r.id);
    expect(after.research.job!.status).toBe("completed");
    expect(after.texts[a.uid]).toBe(before.texts[a.uid]);
    const call = f.ai.calls.slice(asked).find((c) => c.stage === "section")!;
    expect(call.input).toMatchObject({ request: "반대 결과를 먼저 쓰세요", current: before.texts[b.uid] });
    expect(f.ai.calls.slice(asked).filter((c) => c.stage === "check")).toHaveLength(1);
  } finally {
    await f.close();
  }
});

test("stopping ends the job at once and keeps what was made", async () => {
  const f = await fixture(fakeAI({ synthesis: () => new Promise(() => {}) }));
  try {
    const engine = f.engine();
    const r = engine.create(f.projectId, f.settings({ expand: false }));
    engine.start(r.id, "continue");
    while (f.store.get(r.id).job!.step !== "synthesize") await Bun.sleep(5);
    engine.cancel(r.id);
    // The fake never answers; the real clients reject on abort.
    expect(f.store.state(r.id, "evidence")!.length).toBeGreaterThan(0);
  } finally {
    await f.close();
  }
});

test("a changed plan drops the old report, so no old citation can point at new evidence", async () => {
  const g = await fixture(fakeAI({ judge: () => { throw new AppError("BUDGET", "limit"); } }));
  try {
    const engine = g.engine();
    const r = engine.create(g.projectId, g.settings({ expand: false }));
    engine.start(r.id, "continue");
    let view = await settle(engine, r.id);
    const file = view.outputs.markdown!;
    const uid = view.synthesis!.sections[1].uid;
    engine.update(r.id, { settings: { expand: true } });
    engine.savePlan(r.id, [{ id: "Q1", question: "고친 질문인가?", queries: ["other"], counter: "" }]);
    view = engine.view(r.id);
    expect(view).toMatchObject({ evidence: [], synthesis: null, texts: {} });
    // The counter-search the person cleared stays cleared.
    expect(view.questions[0].counter).toBe("");
    expect(existsSync(file)).toBe(true);
    // Stopped after new evidence was collected, there is no section to change yet.
    engine.start(r.id, "continue");
    view = await settle(engine, r.id);
    expect(view.evidence.length).toBeGreaterThan(0);
    expect(() => engine.rewrite(r.id, uid, "고쳐 주세요")).toThrow();
  } finally {
    await g.close();
  }
}, 30000);

test("a section changed on request but stopped before its check is checked on continue", async () => {
  let spent = false;
  const g = await fixture(fakeAI({
    check: (input) => {
      if (spent) throw new AppError("BUDGET", "limit");
      return { sentences: input.sentences.map((s: { n: number; cites: string[] }) => ({ n: s.n, verdict: s.cites.length ? "supported" : "neutral", note: "", fix: "" })) };
    },
  }));
  try {
    const engine = g.engine();
    const r = engine.create(g.projectId, g.settings({ expand: false }));
    engine.start(r.id, "continue");
    let view = await settle(engine, r.id);
    spent = true;
    engine.rewrite(r.id, view.synthesis!.sections[0].uid, "고쳐 주세요");
    view = await settle(engine, r.id);
    expect(view.research.completed.review).toBeUndefined();
    expect(view.research.completed.render).toBeUndefined();
    spent = false;
    const before = g.ai.calls.length;
    engine.start(r.id, "continue");
    view = await settle(engine, r.id);
    expect(g.ai.calls.slice(before).map((c) => c.stage)).toContain("check");
    expect(view.research.job!.status).toBe("completed");
    expect(view.research.completed.render).toBeTruthy();
  } finally {
    await g.close();
  }
}, 30000);

test("a scanned PDF is tried once and asked for again; a readable one is then taken in", async () => {
  const g = await fixture();
  try {
    const engine = g.engine();
    const r = engine.create(g.projectId, g.settings());
    engine.start(r.id, "continue");
    let view = await settle(engine, r.id);
    const asked = view.papers.find((p) => p.request)!;
    const paper = () => view.papers.find((p) => p.key === asked.key)!;
    await g.attach(g.db.get(asked.workId!), [""]);
    view = engine.view(r.id);
    expect(paper().received).toBe(true);
    engine.start(r.id, "update");
    view = await settle(engine, r.id);
    expect(paper()).toMatchObject({ basis: "abstract", received: false });
    expect(paper().request!.message).toContain("텍스트를 읽지 못했습니다");
    // A second file with text counts, though the scan is still attached first.
    await g.attach(g.db.get(asked.workId!), [`Results\n${PAYWALLED.match(/.{1,80}(\s|$)/g)!.join("\n")}`]);
    view = engine.view(r.id);
    expect(paper().received).toBe(true);
    engine.start(r.id, "update");
    view = await settle(engine, r.id);
    expect(paper()).toMatchObject({ basis: "pdf", request: null });
    const attachment = g.db.attachments(asked.workId!).at(-1)!;
    expect(view.evidence.find((e) => e.key === asked.key)).toMatchObject({ basis: "pdf", page: 1, attachmentId: expect.any(String) });
    expect(g.db.attachments(asked.workId!).map((a) => a.id)).toContain(attachment.id);
  } finally {
    await g.close();
  }
}, 30000);

test("an abstract serving two questions is read for the second after a pause between them", async () => {
  let spent = true;
  const g = await fixture(fakeAI({
    judge: (input) => ({ papers: input.candidates.filter((c: { id: string }) => c.id === "W11").map((c: { id: string }) => ({ id: c.id, relevance: 0.9, questions: ["Q1", "Q2"], essential: true, reason: "x" })) }),
    evidence: async (input) => {
      if (input.passages[0].text.startsWith("A meta") && input.subQuestion.includes("늘리면") && spent) {
        await Bun.sleep(100);
        throw new AppError("BUDGET", "limit");
      }
      return { findings: input.passages.map((p: { n: number; text: string }) => ({ n: p.n, claim: "결과를 보고했다", quote: p.text.slice(0, 70), kind: "", stance: "supports" })), finding: "x", sufficient: false, gaps: [{ need: "need", query: "query one" }] };
    },
  }));
  try {
    const engine = g.engine();
    const r = engine.create(g.projectId, g.settings());
    engine.start(r.id, "continue");
    let view = await settle(engine, r.id);
    expect(view.research.completed.expand).toBeUndefined();
    spent = false;
    engine.start(r.id, "continue");
    view = await settle(engine, r.id);
    const asked = view.papers.find((p) => p.request)!;
    expect(view.evidence.filter((e) => e.key === asked.key).flatMap((e) => e.questions).sort()).toEqual(["Q1", "Q2"]);
  } finally {
    await g.close();
  }
}, 30000);

test("a correction of two sentences is counted as two open sentences", async () => {
  const g = await fixture(fakeAI({
    section: (i) => ({ markdown: `과장이다 [${i.evidence[0].id}]. ${"해석을 덧붙인다. ".repeat(8)}`, summary: "" }),
    check: (i) => ({ sentences: i.sentences.map((s: { n: number; text: string; cites: string[] }) => /과장|첫/.test(s.text)
      ? { n: s.n, verdict: "partial", note: "n", fix: `첫 문장이다 [${s.cites[0]}]. 첫 둘째이다 [${s.cites[0]}].` }
      : { n: s.n, verdict: s.cites.length ? "supported" : "neutral", note: "", fix: "" }) }),
  }));
  try {
    const engine = g.engine();
    const r = engine.create(g.projectId, g.settings({ expand: false }));
    engine.start(r.id, "continue");
    const { review } = await settle(engine, r.id);
    expect(review!.flags.length).toBeGreaterThan(0);
    const open = review!.flags.filter((f) => f.kind === "partial");
    expect(open.length).toBeGreaterThan(1);
    expect(review!.supported + open.length).toBe(review!.cited);
  } finally {
    await g.close();
  }
}, 30000);

test("a ledger too long for one prompt keeps every paper, late ones included", async () => {
  const g = await fixture();
  try {
    const item = (n: number, key: string) => ({ id: `E${n}`, key, questions: ["Q1"] });
    const all = [...Array.from({ length: 450 }, (_, i) => item(i + 1, `old${i % 5}`)), item(451, "late")];
    const kept = (g.engine() as unknown as { shortlist(e: unknown[]): { id: string; key: string }[] }).shortlist(all);
    expect(kept.length).toBe(400);
    expect(kept.at(-1)!.id).toBe("E451");
    expect(new Set(kept.map((e) => e.key)).size).toBe(6);
  } finally {
    await g.close();
  }
});

test("ranges of markers are read, intervals are not citations, and a removed last bullet leaves nothing", () => {
  expect(evidenceIds(expandRanges("관련된다 [E3–E5]."))).toEqual(["E3", "E4", "E5"]);
  expect(dropNumericCitations("효과는 컸다 (95% CI [12, 34]) [3].")).toBe("효과는 컸다 (95% CI [12, 34]) .");
  expect(applyPatches("도입.\n\n- 하나 [E1].\n- 둘 [E2].", [{ n: 2, action: "delete", text: "" }]).trimEnd()).toBe("도입.\n\n- 하나 [E1].");
});

test("a shelf file moved to another record takes its report citation along", async () => {
  const g = await fixture();
  try {
    const shelf = new Shelf(g.db, new OpenAlex(g.db, () => undefined), "", () => {}, () => ({}));
    const old = g.add({ title: "Provisional title", doi: "10.1/old", openalex: "W50" });
    const kept = g.add({ title: "Published title", doi: "10.1/new", openalex: "W51" });
    const at = new Date().toISOString();
    g.db.db.prepare("INSERT INTO shelf_roots VALUES(?,?,?,?,?,NULL)").run("root", g.root, "Articles", "[]", at);
    g.db.db.prepare("INSERT INTO shelf_folders VALUES(?,?,?,?,?,1)").run(folderId("root", ""), "root", "", null, "Articles");
    g.db.db.prepare("INSERT INTO shelf_files VALUES(?,?,?,?,?,?,?,?,?,?,NULL,'resolved','ok','{}',?,NULL)").run("file", "root", folderId("root", ""), "a.pdf", 1, 1, "h", 1, 1, old.id, at);
    const r = g.engine().create(g.projectId, g.settings());
    g.store.savePaper(r.id, g.store.paperFrom(old, { origin: "shelf", basis: "pdf" }));
    shelf.moveFile("file", kept.id);
    expect(g.db.db.prepare("SELECT 1 FROM works WHERE id=?").get(old.id)).toBeFalsy();
    expect(g.store.papers(r.id)[0].workId).toBe(kept.id);
  } finally {
    await g.close();
  }
});
