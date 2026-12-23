import { test, expect } from "bun:test";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { Service } from "../../src/service/service";
import { DEFAULT_AI } from "../../src/service/providers/openai";
import { AppError, type Run } from "../../src/shared/types";
import type { ShelfReclassView } from "../../src/shared/shelf";
import type { Page } from "../../src/service/providers/openalex";
import { fakeOllama, pdf } from "./shelf-helpers";

// 재분류 on a synthetic shelf: a "Causal" folder made by hand beside "Statistics".

const worker = resolve("dist/runtime/pdf-worker.cjs");
const STATS = "01 Methods/Statistics", CAUSAL = "01 Methods/Causal", PAIN = "02 Clinic/Pain";
const FILES = {
  match: `${STATS}/2020 - Ahn - Propensity score matching for causal inference.pdf`,
  iv: `${STATS}/2021 - Baek - Instrumental variables and causal inference.pdf`,
  bayes: `${STATS}/2019 - Choi - Bayesian networks and causal structure.pdf`,
  power: `${STATS}/2018 - Dong - Sample size and power analysis.pdf`,
  trial: `${PAIN}/2022 - Eun - Causal inference of opioid effects in chronic pain.pdf`,
  back: `${PAIN}/2017 - Han - Chronic back pain nociception.pdf`,
};
const STAT_LINE = '      {"name": "Statistics", "def": "Statistical methods and causal inference.", "incl": ["power analysis", "causal inference"], "excl": [], "ex": ["kept"]}';
const TAXONOMY = `{
  "version": 2,
  "policy": {"primary_rule": "Assign the leaf that matches the PRIMARY subject."},
  "domains": [
    {"id": "01", "name": "01 Methods", "leaves": [
${STAT_LINE}
    ]},
    {"id": "02", "name": "02 Clinic", "leaves": [
      {"name": "Pain", "def": "Pain and nociception.", "incl": ["chronic pain"], "excl": [], "ex": []}
    ]}
  ]
}
`;
const RULES = { def: "Causal inference methods.", incl: ["propensity score matching", "instrumental variables"], excl: ["applied studies -> Pain"] };
const LEAF = { domain: "01 Methods", name: "Causal", ...RULES };

async function buildShelf(dir: string) {
  await pdf(join(dir, FILES.match), ["Propensity score matching for causal inference", "Propensity score matching estimates causal effects from observational data."]);
  await pdf(join(dir, FILES.iv), ["Instrumental variables and causal inference", "Instrumental variables identify causal effects under confounding."]);
  await pdf(join(dir, FILES.bayes), ["Bayesian networks and causal structure", "Bayesian networks represent causal structure among variables."]);
  await pdf(join(dir, FILES.power), ["Sample size and power analysis", "Power analysis determines the sample size of an experiment."]);
  await pdf(join(dir, FILES.trial), ["Causal inference of opioid effects in chronic pain", "Opioid effects on chronic pain estimated with causal inference."]);
  await pdf(join(dir, FILES.back), ["Chronic back pain nociception", "Spinal nociception in chronic back pain."]);
  await mkdir(join(dir, "_system"), { recursive: true });
  await writeFile(join(dir, "_system", "taxonomy.json"), TAXONOMY);
  await mkdir(join(dir, CAUSAL));
}

type Judged = { papers: { paper: number; title: string; folder: string }[]; leaves: { folder: string; def: string }[]; target: { path: string } };
type Drafted = { target: { path: string }; note?: string; leaves: { leaf: number; path: string; def: string; incl: string[]; excl: string[] }[] };
type Call = { name: string; data: unknown };
/** The AI by keyword: applied pain studies stay, Bayesian networks are borderline. */
function answer(name: string, data: unknown) {
  if (name === "shelf_leaf_rules") {
    const { leaves } = data as Drafted;
    const stats = leaves.find((l) => l.path === STATS)!;
    return { ...RULES, changes: [
      { leaf: stats.leaf, def: "Statistical methods.", incl: ["power analysis"], excl: ["causal inference -> Causal"] },
      // Same rules as before: not a change. No such leaf: dropped.
      ...leaves.filter((l) => l.path === PAIN).map((l) => ({ leaf: l.leaf, def: l.def, incl: l.incl, excl: l.excl })),
      { leaf: 99, def: "x", incl: [], excl: [] },
    ].slice(0, 6) };
  }
  if (name === "shelf_reclass_groups") return { groups: [{ label: "묶음", papers: (data as Judged).papers.map((p) => p.paper) }] };
  return { decisions: (data as Judged).papers.map((p) => ({
    paper: p.paper,
    verdict: /bayesian/i.test(p.title) ? "maybe" : /pain|power/i.test(p.title) ? "out" : "in",
    reason: "주제가 분명합니다.",
  })) };
}

type Ctx = { service: Service; dir: string; calls: Call[]; ollama: ReturnType<typeof fakeOllama> };
async function fixture(fn: (ctx: Ctx) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "rb-reclass-"));
  const dir = join(root, "Articles");
  await buildShelf(dir);
  const service = new Service(join(root, "library"), worker, () => {});
  const ollama = fakeOllama();
  const empty = (): Page => ({ works: [], cursor: null, total: 0, cached: false, fetchedAt: new Date().toISOString() });
  service.oa.page = async (_params: Record<string, string>, _signal: AbortSignal, onCall: () => void) => { onCall(); return empty(); };
  service.oa.lookup = async () => { throw new Error("not found"); };
  const calls: Call[] = [];
  service.ai.structured = async (_run: Run, name: string, _schema: Record<string, unknown>, _instruction: string, data: unknown) => {
    calls.push({ name, data });
    return answer(name, data);
  };
  service.db.pref("ai", { ...DEFAULT_AI, aiProvider: "codex", aiEnabled: true, aiMaxInputTokens: 100000 });
  try {
    await service.call("shelfConfigure", { path: dir, ollamaUrl: ollama.url });
    await service.shelf.wait();
    await fn({ service, dir, calls, ollama });
  } finally {
    service.shelf.stop();
    await service.shelf.wait();
    service.downloads.stopRecoveryMonitor();
    ollama.stop();
    service.db.close();
    await rm(root, { recursive: true, force: true });
  }
}
async function find(service: Service, input: { leaf: typeof LEAF; edits: ShelfReclassView["edits"] } = { leaf: LEAF, edits: [] }) {
  service.reclassifier.start(input);
  for (let i = 0; i < 4000 && service.reclassifier.active; i++) await Bun.sleep(5);
  expect(service.reclassifier.active).toBeNull();
  return service.reclassifier.view();
}
const there = (dir: string, rel: string) => stat(join(dir, rel)).then(() => true, () => false);
const taxonomy = (dir: string) => readFile(join(dir, "_system", "taxonomy.json"), "utf8");
const item = (view: ShelfReclassView, rel: string) => view.items.find((i) => i.relPath === rel)!;
const moved = (rel: string) => `${CAUSAL}/${rel.split("/").pop()}`;

test("a folder the taxonomy does not know is pointed out, and can be silenced", async () => {
  await fixture(async ({ service, dir }) => {
    await service.call("shelfReclassState", {});
    expect(service.reclassifier.folders()).toEqual([
      { id: expect.any(String), path: CAUSAL, domain: "01 Methods", name: "Causal", count: 0, ignored: false, gone: [] },
    ]);
    const project = service.db.projects()[0]?.id ?? service.db.createProject("p", "").id;
    const snapshot = await service.call("snapshot", { projectId: project }) as { shelf: { newFolders: unknown[] } };
    expect(snapshot.shelf.newFolders).toHaveLength(1);
    await service.call("shelfReclassIgnore", { path: CAUSAL, ignored: true });
    expect(service.reclassifier.folders()[0].ignored).toBe(true);
    await service.call("shelfReclassIgnore", { path: CAUSAL, ignored: false });
    expect(service.reclassifier.folders()[0].ignored).toBe(false);

    // A leaf renamed by hand looks like one new folder and one missing leaf. Hidden and system folders never count.
    await rename(join(dir, STATS), join(dir, "01 Methods/Stats"));
    await mkdir(join(dir, "01 Methods/_old"));
    await mkdir(join(dir, "01 Methods/.cache"));
    const view = await service.call("shelfReclassState", {}) as ShelfReclassView;
    expect(view.folders.map((f) => [f.name, f.gone])).toEqual([["Causal", ["Statistics"]], ["Stats", ["Statistics"]]]);
    // Without taxonomy.json every folder is a destination already.
    await rm(join(dir, "_system", "taxonomy.json"));
    expect((await service.call("shelfReclassState", {}) as ShelfReclassView).folders).toEqual([]);
  });
});

test("the rules draft reads the overlapping leaves and proposes only real changes to them", async () => {
  await fixture(async ({ service, dir, calls }) => {
    const draft = await service.reclassifier.draft({ domain: "01 Methods", name: "Causal", note: "방법론만" });
    expect(draft).toMatchObject(RULES);
    expect(draft.edits).toEqual([{
      path: STATS, def: "Statistical methods.", incl: ["power analysis"], excl: ["causal inference -> Causal"],
      base: { def: "Statistical methods and causal inference.", incl: ["power analysis", "causal inference"], excl: [] },
    }]);
    const data = calls[0].data as Drafted;
    expect(data.note).toBe("방법론만");
    expect(data.leaves[0].path).toBe(STATS);
    expect(await taxonomy(dir)).toBe(TAXONOMY);
  });
});

test("papers are judged, approved ones move with the rules, and one undo takes both back", async () => {
  await fixture(async ({ service, dir, calls }) => {
    const { edits } = await service.reclassifier.draft({ domain: "01 Methods", name: "Causal", note: "" });
    const view = await find(service, { leaf: LEAF, edits });
    expect(view.job.status).toBe("ready");
    expect(item(view, FILES.match).verdict).toBe("in");
    expect(item(view, FILES.iv).verdict).toBe("in");
    expect(item(view, FILES.bayes)).toMatchObject({ verdict: "maybe", group: 0 });
    expect(item(view, FILES.trial).verdict).toBe("out");
    expect(view.groups).toHaveLength(1);
    // The current folder is described by its rules as they will be.
    const judged = calls.find((c) => c.name === "shelf_reclassify")!.data as Judged;
    expect(judged.leaves.find((l) => l.folder === STATS)!.def).toBe("Statistical methods.");
    // Nothing changed yet.
    expect(await taxonomy(dir)).toBe(TAXONOMY);
    expect(await there(dir, FILES.match)).toBe(true);

    const approved = [FILES.match, FILES.iv].map((rel) => item(view, rel).fileId);
    const result = await service.reclassifier.apply({ leaf: LEAF, edits, fileIds: approved });
    expect(result).toEqual({ moved: 2, skipped: [], ledger: true, rules: true });
    for (const rel of [FILES.match, FILES.iv]) {
      expect(await there(dir, moved(rel))).toBe(true);
      expect(await there(dir, rel)).toBe(false);
    }
    expect(await there(dir, FILES.bayes)).toBe(true);
    // Only the changed leaf's line and the new one differ; the leaf's own examples stay.
    const after = await taxonomy(dir);
    const lines = after.split("\n"), before = TAXONOMY.split("\n");
    expect(before.filter((l) => !lines.includes(l))).toEqual([STAT_LINE]);
    const parsed = JSON.parse(after);
    expect(parsed.domains[0].leaves).toEqual([
      { name: "Statistics", def: "Statistical methods.", incl: ["power analysis"], excl: ["causal inference -> Causal"], ex: ["kept"] },
      { name: "Causal", ...RULES, ex: [] },
    ]);
    expect(service.reclassifier.folders()).toEqual([]);
    const log = (await readFile(join(dir, "_system", "move_log.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    expect(log.map((l) => [l.src, l.dst, l.by])).toEqual([FILES.match, FILES.iv].map((rel) => [rel, moved(rel), "ResearchBunny"]));
    // The borderline paper is still there to decide.
    expect(service.reclassifier.state().items.map((i) => i.verdict).filter((v) => v !== "out")).toEqual(["maybe"]);

    expect(service.reclassifier.view().undo).toMatchObject({ path: CAUSAL, moved: 2, rules: true });
    const undone = await service.reclassifier.undo();
    expect(undone).toEqual({ moved: 2, skipped: [], ledger: true, rules: true });
    expect(await there(dir, FILES.match)).toBe(true);
    expect(await there(dir, FILES.iv)).toBe(true);
    expect(await taxonomy(dir)).toBe(TAXONOMY);
    // The user made this folder, so it stays, and is a new folder again.
    expect(await there(dir, CAUSAL)).toBe(true);
    expect(service.reclassifier.folders().map((f) => f.path)).toEqual([CAUSAL]);
    expect(service.reclassifier.view().undo).toBeNull();
    await expect(service.reclassifier.undo()).rejects.toThrow(AppError);
    // The app's index followed both moves: a scan finds nothing missing or new.
    await service.shelf.scan("test");
    await service.shelf.wait();
    const rows = service.db.db.prepare("SELECT rel_path,status FROM shelf_files ORDER BY rel_path").all() as { rel_path: string; status: string }[];
    expect(rows.map((r) => r.rel_path)).toEqual(Object.values(FILES).sort());
    expect(rows.some((r) => r.status === "missing")).toBe(false);
  });
});

test("undo keeps the rules when the file or a paper changed since", async () => {
  await fixture(async ({ service, dir }) => {
    const view = await find(service);
    const ids = [FILES.match, FILES.iv].map((rel) => item(view, rel).fileId);
    await service.reclassifier.apply({ leaf: LEAF, edits: [], fileIds: ids });
    const edited = (await taxonomy(dir)).replace("Pain and nociception.", "Pain, nociception and relief.");
    await writeFile(join(dir, "_system", "taxonomy.json"), edited);
    const undone = await service.reclassifier.undo();
    expect(undone.moved).toBe(2);
    expect(undone.rules).toBe(false);
    expect(undone.kept).toContain("taxonomy.json");
    expect(await taxonomy(dir)).toBe(edited);

    // Registered now, so the same leaf is not added twice; a paper deleted since stays reported.
    const again = await find(service);
    const next = await service.reclassifier.apply({ leaf: LEAF, edits: [], fileIds: ids.filter((id) => again.items.some((i) => i.fileId === id)) });
    expect(next).toMatchObject({ moved: 2, rules: false });
    await rm(join(dir, moved(FILES.iv)));
    const partial = await service.reclassifier.undo();
    expect(partial.moved).toBe(1);
    expect(partial.skipped.map((s) => s.relPath)).toEqual([moved(FILES.iv)]);
  });
});

test("a folder made by the app goes with its undo; rules alone can be saved", async () => {
  await fixture(async ({ service, dir }) => {
    const leaf = { domain: "02 Clinic", name: "Opioids", def: "Opioid pharmacology.", incl: [], excl: [] };
    expect(await service.reclassifier.apply({ leaf, edits: [], fileIds: [] })).toEqual({ moved: 0, skipped: [], ledger: true, rules: true });
    expect(await there(dir, "02 Clinic/Opioids")).toBe(true);
    // Changing the rules of a registered leaf rewrites its line only.
    await service.reclassifier.apply({ leaf: { ...leaf, incl: ["tolerance"] }, edits: [], fileIds: [] });
    expect(JSON.parse(await taxonomy(dir)).domains[1].leaves[1]).toEqual({ name: "Opioids", def: "Opioid pharmacology.", incl: ["tolerance"], excl: [], ex: [] });
    await service.reclassifier.undo();
    expect(JSON.parse(await taxonomy(dir)).domains[1].leaves[1].incl).toEqual([]);
    expect(await there(dir, "02 Clinic/Opioids")).toBe(true);
    await service.reclassifier.undo();
    expect(await taxonomy(dir)).toBe(TAXONOMY);
    expect(await there(dir, "02 Clinic/Opioids")).toBe(false);
  });
});

test("rules edited by hand since the draft, copies and moved papers are refused", async () => {
  await fixture(async ({ service, dir }) => {
    // A second copy of a paper already in the folder is shown but never moved.
    await copyFile(join(dir, FILES.match), join(dir, moved(FILES.match)));
    await pdf(join(dir, moved(FILES.match)), ["Another text under the same file name", "Different work entirely about kites."]);
    await service.shelf.scan("test");
    await service.shelf.wait();
    const { edits } = await service.reclassifier.draft({ domain: "01 Methods", name: "Causal", note: "" });
    const view = await find(service, { leaf: LEAF, edits });
    expect(item(view, FILES.match).existing).toBe(moved(FILES.match));

    await writeFile(join(dir, "_system", "taxonomy.json"), TAXONOMY.replace('"power analysis", ', '"power", '));
    await expect(service.reclassifier.apply({ leaf: LEAF, edits, fileIds: [item(view, FILES.iv).fileId] })).rejects.toThrow("규칙이 바뀌었습니다");
    expect(await there(dir, FILES.iv)).toBe(true);
    await writeFile(join(dir, "_system", "taxonomy.json"), TAXONOMY);

    await expect(service.reclassifier.apply({ leaf: LEAF, edits: [], fileIds: ["nope"] })).rejects.toThrow(AppError);
    const result = await service.reclassifier.apply({ leaf: LEAF, edits: [], fileIds: [FILES.match, FILES.iv].map((rel) => item(view, rel).fileId) });
    expect(result.moved).toBe(1);
    expect(result.skipped).toEqual([{ relPath: FILES.match, reason: "같은 이름의 논문이 이미 그 폴더에 있습니다." }]);
    expect((await readdir(join(dir, CAUSAL))).filter((n) => /\(2\)/.test(n))).toEqual([]);
  });
});

test("words find papers with Ollama off; cancelling and failures leave the shelf alone", async () => {
  await fixture(async ({ service, dir, ollama }) => {
    ollama.setUp(false);
    const words = await find(service);
    expect(item(words, FILES.match).verdict).toBe("in");
    ollama.setUp(true);

    // While papers are being judged nothing else moves files.
    let release = () => {};
    const gate = new Promise<void>((done) => { release = done; });
    service.ai.structured = async (_run: Run, _name: string, _schema: Record<string, unknown>, _instruction: string, _data: unknown, signal: AbortSignal) => {
      await Promise.race([gate, new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)))]);
      throw new AppError("AI_QUOTA", "한도를 넘었습니다.");
    };
    service.reclassifier.start({ leaf: LEAF, edits: [] });
    expect(() => service.sorter.start()).toThrow("재분류");
    await expect(service.sorter.apply([{ fileId: "x", target: PAIN }])).rejects.toThrow("재분류");
    expect(() => service.reclassifier.start({ leaf: LEAF, edits: [] })).toThrow(AppError);
    service.reclassifier.cancel();
    for (let i = 0; i < 2000 && service.reclassifier.active; i++) await Bun.sleep(5);
    expect(service.reclassifier.state().job.status).toBe("cancelled");

    release();
    const failed = await find(service);
    expect(failed.job).toMatchObject({ status: "failed", message: "한도를 넘었습니다." });
    expect(() => service.reclassifier.start({ leaf: { ...LEAF, def: "", incl: [] }, edits: [] })).toThrow(AppError);
    expect(await taxonomy(dir)).toBe(TAXONOMY);
    expect(await there(dir, FILES.match)).toBe(true);
  });
});

test("borderline papers come in groups the AI names; a paper it leaves out is never lost", async () => {
  await fixture(async ({ service, dir }) => {
    for (let i = 0; i < 6; i++) await pdf(join(dir, STATS, `201${i} - Kim${i} - Bayesian causal inference part ${i}.pdf`), [`Bayesian causal inference part ${"abcdef"[i].repeat(6)}`, `Causal inference with Bayesian priors, ${"abcdef"[i].repeat(5)}.`]);
    await service.shelf.scan("test");
    await service.shelf.wait();
    let judged = 0;
    service.ai.structured = async (_run: Run, name: string, _schema: Record<string, unknown>, _instruction: string, data: unknown) => {
      const { papers } = data as Judged;
      if (name === "shelf_reclass_groups") return { groups: [{ label: "베이즈 방법", papers: [0, 1, 1, 99] }, { label: "빈 묶음", papers: [0] }, { label: "나머지", papers: [2, 3] }] };
      judged++;
      return { decisions: papers.filter((p) => !p.title.includes("Propensity")).map((p) => ({ paper: p.paper, verdict: "maybe", reason: "경계" })) };
    };
    const view = await find(service);
    // Asked twice, then left for the person.
    expect(judged).toBe(2);
    expect(item(view, FILES.match)).toMatchObject({ verdict: "maybe", reason: "AI가 이 논문을 판정하지 않았습니다." });
    expect(view.groups).toEqual(["베이즈 방법", "나머지", "그 밖의 경계 논문"]);
    expect(view.items.every((i) => i.group !== undefined && i.group < 3)).toBe(true);
    // Without group names the current folders are the groups.
    service.ai.structured = async (_run: Run, name: string, _schema: Record<string, unknown>, _instruction: string, data: unknown) => {
      if (name === "shelf_reclass_groups") throw new AppError("AI_FORMAT", "x");
      return { decisions: (data as Judged).papers.map((p) => ({ paper: p.paper, verdict: "maybe", reason: "경계" })) };
    };
    expect((await find(service)).groups.sort()).toEqual(["Pain", "Statistics"]);
  });
});

test("a run left by a crash is reported as stopped", async () => {
  await fixture(async ({ service }) => {
    const view = await find(service);
    service.db.pref("shelf:reclass", { ...service.reclassifier.state(), job: { ...view.job, status: "running" } });
    const { ShelfReclassifier } = await import("../../src/service/shelf/reclassifier");
    const next = new ShelfReclassifier(service.db, service.shelf, service.sorter, service.ai, () => {});
    expect(next.state().job.status).toBe("failed");
  });
});
