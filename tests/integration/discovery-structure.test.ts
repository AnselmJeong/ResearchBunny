import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyze, areaTargets, backwardCounts, backwardLists, influence, influential, isHub, monthsSince, specificity } from "../../src/service/discovery/structure";
import { Discovery } from "../../src/service/discovery/engine";
import { Library } from "../../src/service/db/database";
import { OpenAlex } from "../../src/service/providers/openalex";
import { blankWork, conditionReasons } from "../../src/shared/domain";
import { DEFAULT_FILTERS, type Evidence, type Work, type WorkView } from "../../src/shared/types";

let n = 0;
const work = (openalex: string, references: string[] | null, extra: Partial<Work> = {}) =>
  blankWork({ id: `id-${openalex}-${n++}`, openalex, title: openalex, references, ...extra });

/** A seed citing five papers that themselves cite F1 and F2 in common; F3 only once. */
function field() {
  const seed = work("S", ["R1", "R2", "R3", "R4", "R5"]);
  const refs = ["R1", "R2", "R3", "R4", "R5"].map((id, i) => work(id, i < 4 ? ["F1", "F2", `X${i}`] : ["F1", "F3"]));
  return { seed, refs };
}

test("the same-area check reads what the seed's references cite in common", () => {
  const { seed, refs } = field();
  const lists = backwardLists([seed], refs);
  assert.equal(lists.length, 6);
  const counts = backwardCounts(lists, [seed]);
  assert.equal(counts.get("F1"), 5);
  assert.equal(counts.get("R1"), 1);
  // F3 and each X are cited once: below the 2-list bar.
  assert.deepEqual(areaTargets([seed], lists, counts), ["F1", "F2"]);

  const inField = work("C1", ["S", "F2"]);
  const offField = work("C2", ["S", "Q9"]);
  const noList = work("C3", null);
  const s = analyze([seed], [...refs, inField, offField, noList]);
  assert.deepEqual(s.checks.get(inField.id), { coupling: 1, checked: true });
  assert.deepEqual(s.checks.get(offField.id), { coupling: 0, checked: true });
  // No reference list, or one of the seed's own references: the check does not apply.
  assert.equal(s.checks.get(noList.id)!.checked, false);
  assert.equal(s.checks.get(refs[4].id)!.checked, false);
});

test("with too few reference lists the seed's own references stand in", () => {
  const seed = work("S", ["R1", "R2"]);
  const s = analyze([seed], [work("C", ["R2"])]);
  assert.deepEqual(s.area, ["R1", "R2"]);
  assert.equal([...s.checks.values()][0].coupling, 1);
});

test("narrowing to the seeds' interest drops off-field papers unless their text is close", () => {
  const view = { ...blankWork({ title: "x" }), state: { screening: "pending" }, attachmentCount: 0, collectionIds: [] } as unknown as WorkView;
  const evidence = (score: number, coupling: number): Evidence => ({
    origins: [], seedIds: [], sharedIds: [], denominator: 1, relation: "related", score, reasons: [], hidden: [], deferred: false, scope: "",
    structure: { coupling, checked: true },
  });
  const on = { ...DEFAULT_FILTERS, relevance: true };
  assert(conditionReasons(view, on, evidence(0.1, 0)).includes("출발 문헌 분야 밖"));
  assert(!conditionReasons(view, on, evidence(0.1, 1)).includes("출발 문헌 분야 밖"));
  assert(!conditionReasons(view, on, evidence(0.3, 0)).includes("출발 문헌 분야 밖"));
  assert(!conditionReasons(view, { ...on, strictness: "broad" }, evidence(0.1, 0)).includes("출발 문헌 분야 밖"));
  assert(!conditionReasons(view, DEFAULT_FILTERS, evidence(0.1, 0)).includes("출발 문헌 분야 밖"));
});

test("a co-citation counts for less when the paper is cited everywhere", () => {
  assert(specificity(50000) < 9 && specificity(200) > 13.5);
  // Twelve references, every one citing the hub H and the narrow N; the hub ranks below.
  const seed = work("S", Array.from({ length: 12 }, (_, i) => `R${i}`));
  const refs = Array.from({ length: 12 }, (_, i) => work(`R${i}`, ["H", "N"]));
  const hub = work("H", [], { citations: 60000 });
  const narrow = work("N", [], { citations: 150 });
  assert.deepEqual(analyze([seed], [...refs, hub, narrow]).area, ["N", "H"]);
  assert.equal(isHub(hub, [seed]), true);
  assert.equal(isHub(narrow, [seed]), false);
  // A seed cited 8,000 times makes 60,000 a peer, not a hub.
  assert.equal(isHub(hub, [work("S2", [], { citations: 8000 })]), false);
});

const AT = Date.parse("2026-12-01");
const dated = (months: number) => ({ raw: { publication_date: new Date(AT - months * 30.44 * 86400000).toISOString().slice(0, 10) } });

test("foundations are co-cited and still used, or older papers a quarter of the recent area cites", () => {
  const { seed, refs } = field();
  // F1 is co-cited by all six lists; F2 by four; C is an old classic only the recent area cites.
  const f1 = work("F1", [], { citations: 900, ...dated(120) });
  const f2 = work("F2", [], { citations: 50, ...dated(100) });
  const classic = work("C", [], { citations: 4000, ...dated(200) });
  const recent = Array.from({ length: 12 }, (_, i) => work(`N${i}`, ["S", "F2", ...(i < 4 ? ["F1"] : []), ...(i < 5 ? ["C"] : [])], dated(3 + i)));
  const s = analyze([seed], [...refs, f1, f2, classic, ...recent], AT);
  assert.equal(s.recent, 12);
  // F2 has too few citations to be a foundation, however co-cited.
  assert.deepEqual(new Map([...s.foundations.values()].map((f) => [f.id, f.path])), new Map([[f1.id, "cocited"], [classic.id, "consensus"]]));
  assert.equal(s.foundations.get(f1.id)!.cited, 5);
  assert.equal(s.foundations.get(f1.id)!.usage.support, 4);
  assert.equal(Math.round(monthsSince(recent[0], AT)!), 3);
});

test("papers the counts point at but the run has not fetched are queued", () => {
  const { seed, refs } = field();
  const s = analyze([seed], refs, AT);
  // F1 is cited by five of six lists; F2 by four: both above the 3-list bar.
  assert.deepEqual(s.pending, ["F1", "F2"]);
});

/** OpenAlex answering openalex: and cites: filters and lookups from a table of raw works. */
function openalex(records: Record<string, Record<string, unknown>>, requests: string[] = []) {
  const raw = (id: string) => ({ id: `https://openalex.org/${id}`, title: id, type: "article", publication_year: 2015, cited_by_count: 300, referenced_works: [], ...records[id], ...(records[id]?.referenced_works ? { referenced_works: (records[id].referenced_works as string[]).map((r) => `https://openalex.org/${r}`) } : {}) });
  return async (input: Parameters<typeof fetch>[0]) => {
    const u = new URL(String(input));
    const filter = u.searchParams.get("filter") || "";
    requests.push(filter || u.pathname);
    let ids: string[] = [];
    if (filter.startsWith("openalex:")) ids = filter.slice(9).split("|").filter((id) => records[id]);
    else if (filter.startsWith("cites:")) {
      const cited = filter.slice(6).split(",")[0];
      ids = Object.keys(records).filter((id) => (records[id].referenced_works as string[] | undefined)?.includes(cited));
    }
    const results = ids.map(raw);
    return Response.json({ results, meta: { count: results.length, next_cursor: null } });
  };
}
async function withEngine(records: Record<string, Record<string, unknown>>, fn: (db: Library, d: Discovery, requests: string[]) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "researchbunny-structure-"));
  const db = new Library(join(root, "library"));
  const requests: string[] = [];
  try {
    await fn(db, new Discovery(db, new OpenAlex(db, () => undefined, openalex(records, requests)), () => {}), requests);
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
}
async function finished(d: Discovery, db: Library, id: string) {
  for (let i = 0; i < 2000 && d.active.has(id); i++) await Bun.sleep(5);
  return db.run(id);
}

test("a references run fetches the foundations its references share and marks them", () =>
  withEngine({
    W11: { referenced_works: ["W100", "W21"] },
    W12: { referenced_works: ["W100", "W22"] },
    W13: { referenced_works: ["W100", "W23"] },
    W100: { title: "Shared foundation", cited_by_count: 2000, publication_year: 2005 },
  }, async (db, d, requests) => {
    const seed = db.upsert(blankWork({ openalex: "W0", title: "Seed", references: ["W11", "W12", "W13"], related: [] })).work;
    const run = d.start({ projectId: db.projects()[0].id, mode: "references", query: "", ids: [seed.id], filters: DEFAULT_FILTERS });
    const done = await finished(d, db, run.id);
    assert.equal(done.status, "completed", done.message);
    assert(requests.includes("openalex:W100"), requests.join("\n"));
    const f1 = db.candidates(run.id).find((e) => e.work.openalex === "W100")!;
    assert.equal(f1.evidence.structure?.role, "foundation");
    assert.match(f1.evidence.reasons[0], /^기반 문헌 · 출발 문헌 쪽 참고문헌 목록 3\/4개가 인용/);
    assert.match(done.message, /기반 문헌 1/);
    // Ranked first: the map's papers lead the list.
    assert.equal(db.candidates(run.id)[0].work.openalex, "W100");
  }));

test("latest papers are the recent ones the later area papers cite, from the citing side", () => {
  const seed = work("S", ["R1"]);
  const fresh = work("L", [], { ...dated(20), citations: 80 });
  const tooFew = work("T", [], { ...dated(20) });
  const area = Array.from({ length: 12 }, (_, i) => work(`N${i}`, ["S", ...(i < 4 ? ["L"] : []), ...(i < 1 ? ["T"] : [])], dated(1 + i)));
  const s = analyze([seed], [fresh, tooFew, ...area], AT);
  assert.deepEqual([...s.latest.keys()], [fresh.id]);
  assert.deepEqual(s.latest.get(fresh.id)!.usage, { support: 4, eligible: 12, share: 4 / 12 });
  // A latest paper need not cite the field's base: it is what the field now cites.
  assert.equal(s.checks.get(fresh.id)!.checked, false);
});

const ago = (months: number) => new Date(Date.now() - months * 30.44 * 86400000).toISOString().slice(0, 10);

test("a citedBy run fetches what the seed's recent citers cite in common and marks the latest", () =>
  withEngine({
    W500: { title: "New trial", publication_date: ago(20), cited_by_count: 90 },
    ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`W${600 + i}`, { publication_date: ago(1 + i), referenced_works: ["W1", ...(i < 6 ? ["W500"] : [])] }])),
  }, async (db, d, requests) => {
    const seed = db.upsert(blankWork({ openalex: "W1", title: "Seed", references: [], related: [] })).work;
    const run = d.start({ projectId: db.projects()[0].id, mode: "citedBy", query: "", ids: [seed.id], filters: DEFAULT_FILTERS });
    const done = await finished(d, db, run.id);
    assert.equal(done.status, "completed", done.message);
    assert(requests.includes("openalex:W500"), requests.join("\n"));
    const fresh = db.candidates(run.id).find((e) => e.work.openalex === "W500")!;
    assert.equal(fresh.evidence.structure?.role, "latest");
    assert.match(fresh.evidence.reasons[0], /^최신 주목 · 이후 나온 최근 연구 6\/12편\(50%\)이 인용/);
    assert.match(done.message, /최신 주목 1/);
  }));

test("influence is judged for a paper's age: a strong new paper beats an older one with more citations", () => {
  const young = work("Y", [], { ...dated(6), citations: 30 });
  const old = work("O", [], { ...dated(60), citations: 120 });
  assert(influence(young, AT) > influence(old, AT));
  // Bars: 10 citations within 12 months, 25 within 24, else 50.
  assert.equal(influential(work("a", [], { ...dated(8), citations: 10 }), AT), true);
  assert.equal(influential(work("b", [], { ...dated(18), citations: 20 }), AT), false);
  assert.equal(influential(work("c", [], { ...dated(18), citations: 25 }), AT), true);
  assert.equal(influential(work("d", [], { ...dated(40), citations: 49 }), AT), false);
  assert.equal(influential(work("e", [], { ...dated(40), citations: 50 }), AT), true);
  // A review is ranked half a point down.
  assert(influence(work("r", [], { ...dated(6), citations: 30, type: "review" }), AT) < influence(young, AT));
});

test("follow-ups cite a seed, belong to its field and pass the bar; one review at most", () => {
  const { seed, refs } = field();
  const strong = work("A", ["S", "F1"], { ...dated(6), citations: 40 });
  const offField = work("B", ["S", "Q"], { ...dated(6), citations: 400 });
  const weak = work("C", ["S", "F1"], { ...dated(30), citations: 20 });
  const review1 = work("D", ["S", "F1"], { ...dated(6), citations: 300, type: "review" });
  const review2 = work("E", ["S", "F2"], { ...dated(6), citations: 200, type: "review" });
  const s = analyze([seed], [...refs, strong, offField, weak, review1, review2], AT);
  assert.deepEqual([...s.followups.keys()].sort(), [strong.id, review1.id].sort());
  assert.equal(s.passing, 2);
});
