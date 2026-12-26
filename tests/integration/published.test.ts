import { test, expect } from "bun:test";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { Service } from "../../src/service/service";
import { fromOpenAlex, type Page } from "../../src/service/providers/openalex";
import type { RetrievedPdf } from "../../src/service/fulltext/engine";
import { isPreprintDoi, isPreprintRecord, preprintStamp } from "../../src/shared/published";
import { AppError, type Work } from "../../src/shared/types";
import { exportBib } from "../../src/service/interchange/bibtex";
import { fakeOllama, pdf } from "./shelf-helpers";

// 출판본 확인 on a synthetic shelf of invented papers; every service is a stub.

const worker = resolve("dist/runtime/pdf-worker.cjs");
const NEURO = "01 Brain/Sleep";
type Loc = { doi: string; venue: string; type: string; version: string; pdf?: string };
const source = (l: Loc) => ({ id: `https://openalex.org/S${l.venue.length}${l.type.length}`, display_name: l.venue, type: l.type, host_organization_name: `${l.venue} Press` });
const place = (l: Loc) => ({ source: source(l), doi: `https://doi.org/${l.doi}`, landing_page_url: `https://doi.org/${l.doi}`, pdf_url: l.pdf ?? null, version: l.version, is_oa: true });
/** An OpenAlex work: the first location is the primary one. */
const oa = (id: string, title: string, year: number, author: string, locations: Loc[], type = "article") => ({
  id: `https://openalex.org/${id}`, doi: `https://doi.org/${locations[0].doi}`, display_name: title, title, publication_year: year, type,
  authorships: [{ author: { display_name: author } }, { author: { display_name: "Mina Second" } }],
  primary_location: place(locations[0]), locations: locations.map(place), best_oa_location: place(locations[0]),
  cited_by_count: 3, referenced_works: [], related_works: [], topics: [], ids: {}, biblio: { volume: null, issue: null, first_page: null, last_page: null },
});
const arxiv = (doi: string): Loc => ({ doi, venue: "arXiv (Cornell University)", type: "repository", version: "submittedVersion", pdf: `https://arxiv.org/pdf/${doi.split("arxiv.")[1]}` });
const biorxiv = (doi: string): Loc => ({ doi, venue: "bioRxiv (Cold Spring Harbor Laboratory)", type: "repository", version: "submittedVersion" });
const journal = (doi: string, venue: string): Loc => ({ doi, venue, type: "journal", version: "publishedVersion", pdf: `https://${venue.toLowerCase().replace(/\W/g, "")}.example/a.pdf` });

const A = { title: "Slow oscillations gate memory reactivation during human sleep", pre: "10.48550/arxiv.2301.00001", doi: "10.5555/jsleep.2024.1" };
const B = { title: "Thalamic spindles coordinate cortical plasticity in mice", pre: "10.1101/2022.03.04.483000", doi: "10.5555/cortex.2023.7" };
const C = { title: "Ripple coupling predicts overnight consolidation of motor skills", pre: "10.48550/arxiv.2302.00002", doi: "10.5555/motor.2024.3" };
const D = { title: "An unpublished account of dreaming and the default network", pre: "10.48550/arxiv.2303.00003" };
const FILES = {
  a: `${NEURO}/2023 - Alpha, Second - ${A.title}.pdf`,
  b: `${NEURO}/2022 - Bravo, Second - ${B.title}.pdf`,
  c: `${NEURO}/2023 - Charlie, Second - ${C.title}.pdf`,
  d: `${NEURO}/2023 - Delta, Second - ${D.title}.pdf`,
};
const stamp = (doi: string) => `arXiv:${doi.split("arxiv.")[1]}v1 [q-bio.NC] 1 Jan 2023`;
const body = (title: string) => [title, "Mina Second and colleagues", `We report results on this question: ${title}.`, "Introduction. Sleep matters for memory in many ways that this text describes."];

type Ctx = { service: Service; dir: string; root: string; world: { published: boolean; pdf: (work: Work) => Promise<string | null> }; asked: string[]; id: (doi: string) => string };
async function fixture(fn: (ctx: Ctx) => Promise<void>, options: { shelf?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), "rb-published-"));
  const dir = join(root, "Articles");
  if (options.shelf !== false) {
    await pdf(join(dir, FILES.a), [stamp(A.pre), ...body(A.title)]);
    await pdf(join(dir, FILES.b), [`bioRxiv preprint doi: https://doi.org/${B.pre}`, "not certified by peer review", ...body(B.title)]);
    await pdf(join(dir, FILES.c), [stamp(C.pre), ...body(C.title)]);
    await pdf(join(dir, FILES.d), [stamp(D.pre), ...body(D.title)]);
    await mkdir(join(dir, "_system"), { recursive: true });
  }
  const service = new Service(join(root, "library"), worker, () => {});
  const ollama = fakeOllama();
  const world: Ctx["world"] = { published: false, pdf: async () => null };
  const asked: string[] = [];
  const records = () => [
    world.published ? oa("W1", A.title.replace("gate", "govern"), 2024, "Ann Alpha", [journal(A.doi, "Journal of Sleep"), arxiv(A.pre)]) : oa("W1", A.title, 2023, "Ann Alpha", [arxiv(A.pre)], "preprint"),
    oa("W2", B.title, 2022, "Bob Bravo", [biorxiv(B.pre)], "preprint"),
    oa("W3", C.title, 2023, "Cara Charlie", [arxiv(C.pre)], "preprint"),
    oa("W4", D.title, 2023, "Dan Delta", [arxiv(D.pre)], "preprint"),
    ...(world.published ? [oa("W12", B.title, 2023, "Bob Bravo", [journal(B.doi, "Cortex Letters")]), oa("W13", `${C.title} in adults`, 2024, "Cara Charlie", [journal(C.doi, "Motor Science")])] : []),
  ];
  service.oa.page = async (params: Record<string, string>, _signal: AbortSignal, onCall: () => void): Promise<Page> => {
    onCall();
    const [kind, list = ""] = (params.filter ?? "").split(/:(.*)/s);
    const wanted = list.toLowerCase().split("|");
    const works = records().filter((r) => kind === "openalex" ? wanted.includes(r.id.split("/").pop()!.toLowerCase()) : kind === "doi" && r.locations.some((l) => wanted.includes(l.doi.replace("https://doi.org/", ""))));
    return { works: works.map((w) => fromOpenAlex(w as never)), cursor: null, total: works.length, cached: false, fetchedAt: new Date().toISOString() };
  };
  service.oa.lookup = async () => { throw new Error("not found"); };
  const crossref = (doi: string, title: string, venue: string, year: number, family: string, type = "journal-article") => ({ DOI: doi, title: [title], type, "container-title": [venue], issued: { "date-parts": [[year]] }, author: [{ given: "X", family }, { given: "Mina", family: "Second" }] });
  const web = async (input: string | URL | Request) => {
    const url = String(input);
    asked.push(url);
    if (url.includes("api.biorxiv.org/details/biorxiv/")) return Response.json({ collection: [{ published: "NA" }, { published: world.published ? B.doi : "NA" }] });
    if (url.includes("api.crossref.org/works?")) return Response.json({ message: { items: !world.published || !decodeURIComponent(url).includes("Ripple") ? [] : [
      crossref("10.2139/ssrn.123", C.title, "SSRN Electronic Journal", 2023, "Charlie"),
      crossref("10.5555/motor.2024.9", `Correction: ${C.title}`, "Motor Science", 2024, "Charlie"),
      crossref("10.5555/other.1", C.title, "Other Journal", 2024, "Stranger"),
      crossref(C.doi, `${C.title} in adults`, "Motor Science", 2024, "Charlie"),
    ] } });
    return new Response("not found", { status: 404 });
  };
  (service.published["finder"] as unknown as { fetcher: unknown }).fetcher = web;
  (service.shelf.resolver as unknown as { fetcher: unknown }).fetcher = web;
  service.downloads["engine"].retrieve = async (work: Work, path: string, _signal: AbortSignal, _progress: (m: string) => void, validate: (c: RetrievedPdf) => Promise<void>) => {
    const file = await world.pdf(work);
    if (!file) throw new AppError("NO_PDF", "공개 PDF가 없습니다.");
    await copyFile(file, path);
    const candidate: RetrievedPdf = { sourceUrl: "https://publisher.example/a.pdf", doi: null, method: "http" };
    await validate(candidate);
    return candidate;
  };
  try {
    if (options.shelf !== false) {
      await service.call("shelfConfigure", { path: dir, ollamaUrl: ollama.url });
      await service.shelf.wait();
    }
    await fn({ service, dir, root, world, asked, id: (doi) => service.db.findIdentifier("doi", doi)! });
  } finally {
    service.published.stop();
    service.shelf.stop();
    await service.shelf.wait();
    service.downloads.stopRecoveryMonitor();
    ollama.stop();
    service.db.close();
    await rm(root, { recursive: true, force: true });
  }
}
async function settled(service: Service) {
  for (let i = 0; i < 4000 && service.published.active; i++) await Bun.sleep(5);
  expect(service.published.active).toBeNull();
  await service.shelf.wait();
  return service.published.view();
}
const check = async (service: Service) => { await service.call("publishedCheck", {}); return settled(service); };
const apply = async (service: Service, ...workIds: string[]) => { await service.call("publishedApply", { workIds, useBrowser: false }); return settled(service); };
const there = (path: string) => stat(path).then(() => true, () => false);
const pdfs = async (dir: string) => (await readdir(dir)).filter((f) => f.endsWith(".pdf")).sort();
/** The published PDF as the publisher prints it. */
const printed = (root: string) => async (work: Work) => pdf(join(root, "source", `${work.id}.pdf`), [`https://doi.org/${work.doi}`, ...body(work.title)]).then(() => join(root, "source", `${work.id}.pdf`));

test("preprints are told from journals, also where they share a DOI prefix", () => {
  for (const doi of ["10.48550/arxiv.2301.00001", "10.1101/190595", "10.1101/2022.03.04.483000", "10.64898/2026.01.02.123456", "10.31234/osf.io/abcde", "10.21203/rs.3.rs-1/v1", "10.2139/ssrn.123"]) expect([doi, isPreprintDoi(doi)]).toEqual([doi, true]);
  for (const doi of ["10.1101/gad.1234.5", "10.1101/gr.275", "10.1101/cshperspect.a0123", "10.1038/s41586-020-1", null]) expect([doi, isPreprintDoi(doi)]).toEqual([doi, false]);
  expect(isPreprintRecord({ type: "article", doi: "10.48550/arxiv.1706.03762", venue: "Neural Information Processing Systems" })).toBe(false);
  expect(isPreprintRecord({ type: "article", doi: "10.48550/arxiv.1706.03762", venue: "arXiv" })).toBe(true);
  expect(isPreprintRecord({ type: "article", doi: null, venue: "" })).toBe(false);
  expect(preprintStamp("arXiv:2301.00001v2 [cs.LG] 3 Jan 2023")).toBe(true);
  expect(preprintStamp("Smith J. A paper. arXiv:2301.00001 (2023).")).toBe(false);
});

test("a check finds published versions by link, by the preprint server and by title, and leaves the rest", async () => {
  await fixture(async ({ service, world, id, asked }) => {
    expect((await check(service)).items).toEqual([]);
    world.published = true;
    const view = await check(service);
    expect(view).toMatchObject({ checked: 4, failed: 0, job: { status: "ready" } });
    const of = (doi: string) => view.items.find((i) => i.workId === id(doi));
    expect(of(A.pre)).toMatchObject({ how: "linked", kind: "record", titleChanged: true, pdf: "fetch", open: true, folder: NEURO, next: { venue: "Journal of Sleep", year: 2024, doi: A.doi } });
    expect(of(B.pre)).toMatchObject({ how: "linked", next: { venue: "Cortex Letters", doi: B.doi } });
    // Found by its title only: the person decides. The SSRN copy, the correction and the namesake are no candidates.
    expect(of(C.pre)).toMatchObject({ how: "title", next: { venue: "Motor Science", doi: C.doi } });
    expect(of(D.pre)).toBeUndefined();
    // Nothing changed yet, and the sidebar counts only confirmed ones.
    expect(service.db.get(id(A.pre)).venue).toContain("arXiv");
    expect(service.published.summary()).toEqual({ count: 2, replacing: false });
    expect(asked.some((u) => /mailto|@/.test(u))).toBe(false);
    await service.call("publishedIgnore", { workId: id(A.pre), ignored: true });
    expect(service.published.view()).toMatchObject({ hidden: 1 });
    expect(service.published.view().items.some((i) => i.workId === id(A.pre))).toBe(false);
    await service.call("publishedIgnore", { ignored: false });
    expect(service.published.view().items).toHaveLength(3);
  });
}, 60000);

test("replacing keeps the paper's own data, puts the published PDF beside the preprint, and can be undone", async () => {
  await fixture(async ({ service, dir, root, world, id }) => {
    const project = service.db.createProject("p", "").id, workId = id(A.pre);
    service.db.ensureMembership(project, workId);
    service.db.mutate(project, [workId], { screening: "included", tags: ["핵심"], note: "내 메모" } as never, false);
    const before = service.db.get(workId), files = await pdfs(join(dir, NEURO));
    const identifiers = service.db.db.prepare("SELECT provider,value FROM identifiers WHERE work_id=? ORDER BY 1,2").all(workId);
    world.published = true;
    await check(service);
    world.pdf = printed(root);
    const view = await apply(service, workId);
    expect(view.job).toMatchObject({ status: "ready", phase: "replace" });
    const work = service.db.get(workId);
    expect(work).toMatchObject({ id: workId, citekey: before.citekey, venue: "Journal of Sleep", year: 2024, doi: A.doi, title: A.title.replace("gate", "govern") });
    expect(work.raw.preprint).toMatchObject({ doi: A.pre, title: A.title });
    expect(service.db.state(project, workId)).toMatchObject({ screening: "included", tags: ["핵심"], note: "내 메모" });
    // Published PDF in the same folder, preprint in _duplicated.
    const name = `2024 - Alpha, Second - ${work.title}.pdf`;
    expect(await pdfs(join(dir, NEURO))).toEqual([...files.filter((f) => !f.includes("Alpha")), name].sort());
    expect(await pdfs(join(dir, "_duplicated"))).toEqual([FILES.a.split("/").pop()!]);
    expect(service.db.attachments(workId).map((a) => [a.path, a.exists])).toEqual([[join(dir, NEURO, name), true]]);
    expect(await readFile(join(dir, "_system", "move_log.jsonl"), "utf8")).toContain('"by": "ResearchBunny"');
    expect(view.swaps).toMatchObject([{ workId, pdf: "replaced", merged: false, waiting: false }]);
    expect(view.items.some((i) => i.workId === workId)).toBe(false);
    expect(exportBib([work]).text).toContain("Journal of Sleep");

    // The preprint met again by a search neither returns nor adds a paper; its DOI still finds this one.
    const again = service.db.upsert({ ...before, id: "x", citekey: "" });
    expect(again.work).toMatchObject({ id: workId, venue: "Journal of Sleep" });
    // Another check has nothing more to say about it, and a rescan does not bring the preprint back.
    expect((await check(service)).items.some((i) => i.workId === workId)).toBe(false);
    await service.call("shelfRescan", {}).catch(() => {});
    await service.shelf.wait();
    expect(service.db.attachments(workId)).toHaveLength(1);

    // A note written since stays.
    service.db.mutate(project, [workId], { note: "나중 메모" } as never, false);
    expect(await service.call("publishedUndo", { id: view.swaps[0].id })).toEqual({ notes: [] });
    await service.shelf.wait();
    expect(service.db.get(workId)).toEqual(before);
    expect(service.db.db.prepare("SELECT provider,value FROM identifiers WHERE work_id=? ORDER BY 1,2").all(workId)).toEqual(identifiers);
    expect(service.db.state(project, workId).note).toBe("나중 메모");
    expect(await pdfs(join(dir, NEURO))).toEqual(files);
    expect(await pdfs(join(dir, "_duplicated"))).toEqual([name]);
    expect(service.db.attachments(workId).map((a) => a.path)).toEqual([join(dir, FILES.a)]);
    expect(service.published.view()).toMatchObject({ swaps: [], hidden: 1 });
  });
}, 60000);

test("without a published PDF only the record changes, and a preprint offered as one is refused", async () => {
  await fixture(async ({ service, dir, root, world, id }) => {
    const a = id(A.pre), b = id(B.pre);
    world.published = true;
    await check(service);
    // A gets nothing; for B a site serves the preprint again under the published title.
    world.pdf = async (work) => work.id !== b ? null : pdf(join(root, "source", "b.pdf"), ["bioRxiv preprint", "not certified by peer review", ...body(B.title), "again"]).then(() => join(root, "source", "b.pdf"));
    const view = await apply(service, a, b);
    expect(view.swaps.map((s) => s.pdf)).toEqual(["kept", "kept"]);
    expect(service.db.get(a).venue).toBe("Journal of Sleep");
    expect(await there(join(dir, FILES.a))).toBe(true);
    expect(await there(join(dir, FILES.b))).toBe(true);
    expect(await there(join(dir, "_duplicated"))).toBe(false);
    expect(service.db.attachments(a)[0]).toMatchObject({ version: "submittedVersion" });
    // The next check offers the PDF alone; once it exists the preprint moves.
    const later = await check(service);
    expect(later.items.find((i) => i.workId === a)).toMatchObject({ kind: "pdf", pdf: "fetch", tried: expect.any(String) });
    world.pdf = printed(root);
    await apply(service, a);
    expect(await there(join(dir, FILES.a))).toBe(false);
    expect(await pdfs(join(dir, "_duplicated"))).toHaveLength(1);
    // Two steps, undone from the last: PDF first, then the record.
    const swaps = service.published.view().swaps.filter((s) => s.workId === a);
    expect(swaps).toHaveLength(2);
    await expect(service.published.undo(swaps[1].id)).rejects.toThrow("나중 것부터");
    await service.published.undo(swaps[0].id);
    await service.shelf.wait();
    expect(await there(join(dir, FILES.a))).toBe(true);
    expect(service.db.get(a).venue).toBe("Journal of Sleep");
    await service.published.undo(swaps[1].id);
    expect(service.db.get(a).venue).toContain("arXiv");
    expect(service.db.attachments(a)).toHaveLength(1);
  });
}, 60000);

test("a published version already in the shelf is merged, not downloaded", async () => {
  await fixture(async ({ service, dir, world, id }) => {
    const pre = id(B.pre);
    world.published = true;
    const inbox = `2023 - Bravo, Second - ${B.title}.pdf`;
    await pdf(join(dir, inbox), [`https://doi.org/${B.doi}`, ...body(B.title), "published"]);
    await service.shelf.scan("test");
    await service.shelf.wait();
    const own = id(B.doi);
    expect(own).not.toBe(pre);
    const theirs = service.db.get(own), mine = service.db.get(pre);
    const item = (await check(service)).items.find((i) => i.workId === pre)!;
    expect(item).toMatchObject({ pdf: "have", other: { title: B.title, folder: "수신함" } });
    world.pdf = async () => { throw new Error("must not download"); };
    const view = await apply(service, pre);
    expect(view.swaps).toMatchObject([{ workId: pre, merged: true, pdf: "replaced" }]);
    expect(service.db.get(pre)).toMatchObject({ citekey: mine.citekey, doi: B.doi, venue: "Cortex Letters" });
    expect(() => service.db.get(own)).toThrow();
    expect(await pdfs(join(dir, "_duplicated"))).toEqual([FILES.b.split("/").pop()!]);
    expect(service.db.attachments(pre).map((a) => a.path)).toEqual([join(dir, inbox)]);

    await service.published.undo(view.swaps[0].id);
    await service.shelf.wait();
    expect(service.db.get(own)).toEqual(theirs);
    expect(service.db.get(pre)).toEqual(mine);
    expect(await there(join(dir, FILES.b))).toBe(true);
    expect(await there(join(dir, inbox))).toBe(true);
    expect(service.db.attachments(pre).map((a) => a.path)).toEqual([join(dir, FILES.b)]);
    expect(service.db.attachments(own).map((a) => a.path)).toEqual([join(dir, inbox)]);
  });
}, 60000);

test("without a shelf an archived preprint is replaced in the app's own folder", async () => {
  await fixture(async ({ service, root, world }) => {
    const project = service.db.createProject("p", "").id;
    const { work } = service.db.upsert(fromOpenAlex(oa("W1", A.title, 2023, "Ann Alpha", [arxiv(A.pre)], "preprint") as never));
    service.db.ensureMembership(project, work.id);
    // Not archived yet: nobody asked to keep it.
    world.published = true;
    expect((await check(service)).checked).toBe(0);
    service.db.mutate(project, [work.id], { screening: "included" }, false);
    expect((await check(service)).items).toMatchObject([{ workId: work.id, pdf: "none", folder: null }]);
    world.pdf = printed(root);
    const view = await apply(service, work.id);
    expect(view.swaps).toMatchObject([{ pdf: "none" }]);
    expect(service.db.get(work.id).doi).toBe(A.doi);
    await service.published.undo(view.swaps[0].id);
    expect(service.db.get(work.id)).toEqual(work);
  }, { shelf: false });
}, 60000);

test("the monthly check runs once, and retries a failed one the next day", async () => {
  await fixture(async ({ service, world }) => {
    world.published = true;
    await service.published.tick();
    await settled(service);
    const first = service.published.view().checkedAt!;
    expect(first).not.toBeNull();
    await service.published.tick(Date.now() + 29 * 86400_000);
    expect(service.published.view().checkedAt).toBe(first);
    const page = service.oa.page;
    service.oa.page = async () => { throw new AppError("OFFLINE", "인터넷에 연결할 수 없습니다."); };
    await service.published.tick(Date.now() + 31 * 86400_000);
    expect(service.published.view()).toMatchObject({ checkedAt: first, job: { status: "failed" } });
    // What the last good check found is still there to act on.
    expect(service.published.view().items).toHaveLength(3);
    service.oa.page = page;
  });
}, 60000);
