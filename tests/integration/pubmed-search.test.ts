import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Library } from "../../src/service/db/database";
import { OpenAlex } from "../../src/service/providers/openalex";
import { Discovery } from "../../src/service/discovery/engine";
import { parsePubMedRecords } from "../../src/service/search/pubmed-search";
import { schemas } from "../../src/shared/contracts";
import { blankWork } from "../../src/shared/domain";
import { DEFAULT_FILTERS, type Run } from "../../src/shared/types";

async function withDb(fn: (db: Library) => Promise<void> | void) {
  const root = await mkdtemp(join(tmpdir(), "researchbunny-pubmed-"));
  const db = new Library(join(root, "library"));
  try { await fn(db); }
  finally { db.close(); await rm(root, { recursive: true, force: true }); }
}
async function finished(db: Library, engine: Discovery, id: string): Promise<Run> {
  for (let i = 0; i < 2000; i++) {
    if (!engine.active.has(id)) return db.run(id);
    await Bun.sleep(5);
  }
  throw new Error("Discovery did not finish");
}
const record = (pmid: string, title: string) => `<PubmedArticle><MedlineCitation><PMID>${pmid}</PMID><Article>
  <Journal><JournalIssue><PubDate><Year>2026</Year></PubDate></JournalIssue><Title>Brain Journal</Title></Journal>
  <ArticleTitle>${title}</ArticleTitle><Abstract><AbstractText>Abstract of ${pmid}.</AbstractText></Abstract>
  <AuthorList><Author><LastName>Kim</LastName><ForeName>Jiwoo</ForeName></Author></AuthorList>
  <ELocationID EIdType="doi">10.1000/pm${pmid}</ELocationID></Article></MedlineCitation></PubmedArticle>`;

/** PubMed answers `pages` of PMIDs for the query; OpenAlex knows every PMID but those in `unindexed`. */
function harness(db: Library, pages: string[][], unindexed: string[] = []) {
  const total = pages.flat().length;
  const esearch: URLSearchParams[] = [], efetch: string[][] = [], openalex: string[] = [];
  let status = 200;
  const pubmed = {
    apiKey: () => "test-key",
    fetchFn: async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (status !== 200) return new Response("", { status });
      if (url.pathname.endsWith("/esearch.fcgi")) {
        esearch.push(url.searchParams);
        const start = Number(url.searchParams.get("retstart"));
        const page = pages.find((_, i) => pages.slice(0, i).flat().length === start) || [];
        return Response.json({ esearchresult: { count: String(total), idlist: page } });
      }
      const ids = url.searchParams.get("id")!.split(",");
      efetch.push(ids);
      return new Response(`<PubmedArticleSet>${ids.map((id) => record(id, `PubMed-only paper ${id}`)).join("")}</PubmedArticleSet>`);
    },
  };
  const oa = new OpenAlex(db, () => undefined, async (input) => {
    const filter = new URL(String(input)).searchParams.get("filter") || "";
    openalex.push(filter);
    // OpenAlex returns its own order, not PubMed's.
    const results = filter.slice(5).split("|").filter((p) => !unindexed.includes(p)).reverse()
      .map((p) => ({ id: `https://openalex.org/W${p}`, title: `OpenAlex paper ${p}`, cited_by_count: 3, ids: { pmid: `https://pubmed.ncbi.nlm.nih.gov/${p}` } }));
    return Response.json({ results, meta: { count: results.length } });
  });
  const engine = new Discovery(db, oa, () => {}, undefined, undefined, undefined, pubmed);
  return { engine, esearch, efetch, openalex, fail: (code: number) => { status = code; } };
}
const start = (engine: Discovery, db: Library, query = "dopamine prediction error", sort: "relevance" | "year" = "relevance") =>
  engine.start({ projectId: db.projects()[0].id, mode: "search", query, ids: [], filters: DEFAULT_FILTERS, source: "pubmed", sort });

test("a PubMed search lists PubMed's matches, OpenAlex fills them, and unindexed papers come from PubMed", () => withDb(async (db) => {
  const h = harness(db, [["11", "12", "13"]], ["13"]);
  const run = await finished(db, h.engine, start(h.engine, db).id);
  assert.equal(run.status, "completed");
  assert.equal(run.source, "pubmed");
  assert.equal(run.total, 3);
  assert.equal(h.esearch[0].get("term"), "dopamine prediction error");
  assert.equal(h.esearch[0].get("sort"), "relevance");
  assert.equal(h.esearch[0].get("api_key"), "test-key");
  assert.deepEqual(h.openalex, ["pmid:11|12|13"]);
  assert.deepEqual(h.efetch, [["13"]]);
  const works = new Map(db.candidates(run.id).map((c) => [c.work.pmid, c]));
  assert.equal(works.size, 3);
  assert.equal(works.get("11")!.work.title, "OpenAlex paper 11");
  assert.equal(works.get("11")!.work.openalex, "W11");
  assert(works.get("11")!.evidence.origins.includes("PubMed 검색"));
  const own = works.get("13")!.work;
  assert.equal(own.title, "PubMed-only paper 13");
  assert.equal(own.source, "pubmed");
  assert.deepEqual(own.authors, ["Jiwoo Kim"]);
  assert.equal(own.year, 2026);
  assert.equal(own.venue, "Brain Journal");
  assert.equal(own.doi, "10.1000/pm13");
  assert.equal(own.abstract, "Abstract of 13.");
  assert.equal(db.usageSummary().find((u) => u.provider === "pubmed")?.calls, 2);
}));

test("더 보기 asks PubMed for the next page, and 최신순 asks for its newest first", () => withDb(async (db) => {
  const first = Array.from({ length: 100 }, (_, i) => String(1000 + i));
  const h = harness(db, [first, ["2001", "2002"]]);
  const run = await finished(db, h.engine, start(h.engine, db, "cortex", "year").id);
  assert.equal(run.count, 100);
  assert.equal(run.total, 102);
  assert.equal(h.esearch[0].get("sort"), "pub_date");
  assert(run.message.includes("추가 조회할 결과가 있습니다"));
  h.engine.control(run.id, "more");
  const more = await finished(db, h.engine, run.id);
  assert.equal(h.esearch[1].get("retstart"), "100");
  assert.equal(more.count, 102);
  assert(!more.message.includes("추가 조회할 결과가 있습니다"));
}));

test("a paper the library holds keeps its record when OpenAlex does not return it", () => withDb(async (db) => {
  const held = db.upsert(blankWork({ pmid: "21", title: "Held paper", authors: ["Someone Else"], citekey: "held2020", raw: { kept: true } })).work;
  const h = harness(db, [["21"]], ["21"]);
  const run = await finished(db, h.engine, start(h.engine, db).id);
  assert.deepEqual(h.efetch, []);
  const [candidate] = db.candidates(run.id);
  assert.equal(candidate.work.id, held.id);
  assert.equal(candidate.work.title, "Held paper");
  assert.deepEqual(candidate.work.raw, { kept: true });
}));

test("PubMed's rate limit pauses the run instead of failing it; an empty search completes", () => withDb(async (db) => {
  const h = harness(db, [["31"]]);
  h.fail(429);
  const paused = await finished(db, h.engine, start(h.engine, db).id);
  assert.equal(paused.status, "paused_budget");
  assert.match(paused.message, /PubMed 요청 한도/);
  const empty = harness(db, []);
  const done = await finished(db, empty.engine, start(empty.engine, db, "no such topic").id);
  assert.equal(done.status, "completed");
  assert.equal(done.count, 0);
  assert.deepEqual(empty.openalex, []);
}));

test("searches default to OpenAlex, and PubMed records name authors as OpenAlex does", () => {
  assert.equal(schemas.startRun.parse({ projectId: "p", mode: "search", query: "x", ids: [], filters: DEFAULT_FILTERS }).source, "openalex");
  const [r] = parsePubMedRecords(record("41", "T"));
  assert.deepEqual([r.pmid, r.authors, r.year], ["41", ["Jiwoo Kim"], 2026]);
});
