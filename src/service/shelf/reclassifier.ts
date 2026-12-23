import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readdir, readFile, rmdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { z } from "zod";
import type { Library } from "../db/database";
import { DEFAULT_AI, type AIConfig, type AIProvider } from "../providers/openai";
import { embedInput, type FileRow, type Shelf } from "./indexer";
import { ftsQuery, rrf } from "./search";
import { folderId, rootOnline } from "./scanner";
import { findDir, job, loadTaxonomy, localStamp, parseInfo, writeTaxonomy, type Leaf, type MovedFile, type ShelfSorter, type Taxonomy, type TaxonomyChange } from "./sorter";
import { AppError, DEFAULT_FILTERS, now, type AppEvent, type Run, type Work } from "../../shared/types";
import {
  folderKey,
  isInboxFolder,
  isUncategorizedFolder,
  leafNameProblem,
  leafPath,
  sameRules,
  shelfNameKey,
  type ShelfLeafEdit,
  type ShelfNewFolder,
  type ShelfReclassDraft,
  type ShelfReclassItem,
  type ShelfReclassLeaf,
  type ShelfReclassResult,
  type ShelfReclassState,
  type ShelfReclassView,
  type ShelfRules,
} from "../../shared/shelf";

// 재분류: a leaf the user added or changed gets its rules written, and the papers
// already filed elsewhere that belong there are found, judged by the AI, reviewed
// and moved. It never acts by itself: a folder the taxonomy does not know is only
// pointed out, and rules and files change on approval alone.

const STATE_KEY = "shelf:reclass";
const UNDO_KEY = "shelf:reclass:undo";
const IGNORED_KEY = "shelf:reclass:ignored";
/** Papers read closely for a rules draft, and how much of each. */
const DRAFT_PAPERS = 12;
const DRAFT_CHARS = 450;
/** Leaves whose full rules the draft sees and may change. */
const DRAFT_LEAVES = 6;
/** Papers each search (the definition, each include line, each paper already there) puts forward. */
const PER_SEARCH = 200;
/** Papers already in the folder used as examples of what belongs. */
const EXAMPLES = 20;
/** The most papers one run judges; the search order decides which. */
const MAX_JUDGED = 600;
/** Judging walks down the ranking and stops after this many papers in a row that do not belong. */
const QUIET = 60;
const MAX_BATCH = 40;
const TEXT_CHARS = 700;
/** Borderline papers are asked about by group; fewer than this are one group. */
const MIN_GROUPED = 6;
const MAX_UNDO = 5;

const ruleText = z.string().trim().min(1).max(300);
const ruleLines = z.array(ruleText).max(12);
const draftSchema = z.object({
  def: z.string().trim().min(1).max(400),
  incl: ruleLines,
  excl: ruleLines,
  changes: z.array(z.object({ leaf: z.number().int().positive(), def: z.string().trim().max(400), incl: z.array(ruleText).max(30), excl: z.array(ruleText).max(30) })).max(DRAFT_LEAVES),
});
const draftOutput = z.toJSONSchema(draftSchema, { target: "draft-7" });
const DRAFT_INSTRUCTION = "Write the rules of one leaf folder in a personal research library's taxonomy. target is the folder; note, when given, is the owner's own description and decides its scope. inside are papers already in it; nearby are papers closest to its topic with the leaf they are filed in. leaves are the most related existing leaves with their current rules; allLeaves names every folder. Write in the language and style of the existing rules (English when there are none). def: one sentence or phrase of at most 160 characters saying what belongs, readable apart from its siblings. incl: 3 to 8 short topics that belong. excl: up to 6 lines of the form `what does not belong -> Leaf name`, naming leaves from allLeaves, for the papers most likely to be confused; respect policy, so say plainly when papers that merely apply a method belong with their subject. changes: only the leaves whose rules now contradict the target, for example a leaf that still claims the target's topic; give that leaf's complete new def, incl and excl, keep every line that still holds word for word, remove or narrow what moved, and add an excl line pointing to the target. Return no change for a leaf that needs none.";

const judgeSchema = z.object({
  decisions: z.array(z.object({
    paper: z.number().int().nonnegative(),
    verdict: z.enum(["in", "maybe", "out"]),
    reason: z.string().trim().min(1).max(400),
  })),
});
const judgeOutput = z.toJSONSchema(judgeSchema, { target: "draft-7" });
const JUDGE_INSTRUCTION = "A leaf folder of a personal research library was added or its rules changed. Decide for each paper, already filed elsewhere, whether it should move into target. Judge the paper's PRIMARY subject by target's definition, include and exclude rules, following policy and its tie-breakers. leaves describes the folders the papers are in now. in: the paper clearly belongs in target more than in its current folder. maybe: the rules do not settle it, or it fits both about equally. out: it belongs where it is, including papers that only mention or apply target's topic when the rules or policy keep those with their subject. Being filed in its current folder is not itself a reason to say out, since target may be newer than that decision. reason: one short Korean sentence (at most 80 characters) naming the deciding subject. Return exactly one decision per paper index.";

const groupSchema = z.object({ groups: z.array(z.object({ label: z.string().trim().min(1).max(120), papers: z.array(z.number().int().nonnegative()) })).max(12) });
const groupOutput = z.toJSONSchema(groupSchema, { target: "draft-7" });
const GROUP_INSTRUCTION = "These papers are borderline for one folder of a personal research library, target. Sort them into 2 to 8 groups so the owner can decide each group at once: papers in a group are borderline for the same reason and would sensibly get the same answer. label: a short Korean noun phrase (at most 40 characters) naming the shared subject. Put every paper index in exactly one group.";

type Row = FileRow & { folder: string };
type Candidate = { row: Row; work: Work };
interface Undo {
  at: string;
  leaf: { path: string; domain: string; name: string };
  files: MovedFile[];
  taxonomy: TaxonomyChange | null;
  /** The app made the folder, so an empty one goes when the move is taken back. */
  made: boolean;
}

const emptyState = (): ShelfReclassState =>
  ({ job: job("idle", ""), createdAt: null, leaf: null, edits: [], items: [], groups: [], ranked: 0, judged: 0 });
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
const nfc = (text: string) => text.normalize("NFC");
const cleanRules = (rules: ShelfRules): ShelfRules => {
  const lines = (list: string[]) => [...new Set(list.map(oneLine).filter(Boolean))];
  return { def: oneLine(rules.def), incl: lines(rules.incl), excl: lines(rules.excl) };
};
const rulesOf = (leaf: ShelfRules): ShelfRules => ({ def: leaf.def, incl: leaf.incl, excl: leaf.excl });
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

export class ShelfReclassifier {
  active: AbortController | null = null;
  private found: Omit<ShelfNewFolder, "ignored">[] = [];

  constructor(
    private db: Library,
    private shelf: Shelf,
    private sorter: ShelfSorter,
    private ai: Pick<AIProvider, "structured">,
    private emit: (event: AppEvent) => void,
  ) {
    sorter.reclassifying = () => !!this.active;
    const saved = this.state();
    if (saved.job.status === "running") this.save({ ...saved, job: job("failed", "앱 종료로 재분류 후보 찾기가 중단되었습니다. 다시 찾으세요.") });
  }

  state(): ShelfReclassState {
    return { ...emptyState(), ...this.db.pref<ShelfReclassState>(STATE_KEY) };
  }
  view(): ShelfReclassView {
    const last = this.undos().at(-1);
    return {
      ...this.state(),
      folders: this.folders(),
      undo: last ? { at: last.at, path: last.leaf.path, moved: last.files.length, rules: !!last.taxonomy } : null,
    };
  }
  private save(state: ShelfReclassState) {
    this.db.pref(STATE_KEY, state);
    this.emit({ type: "shelf" });
  }
  private undos(): Undo[] {
    return this.db.pref<Undo[]>(UNDO_KEY) ?? [];
  }
  private config(): AIConfig {
    return { ...DEFAULT_AI, ...this.db.pref<AIConfig>("ai") };
  }
  private requireAi() {
    if (!this.config().aiEnabled) throw new AppError("AI_DISABLED", "설정에서 AI 연결을 선택하고 AI 추천·분류를 활성화하세요.");
  }
  private run(count: number, query: string): Run {
    return {
      id: randomUUID(), projectId: "shelf", mode: "ai", query, seedProfileId: null,
      inputIds: [], filters: DEFAULT_FILTERS, status: "running", createdAt: now(), updatedAt: now(),
      calls: 0, maxCalls: 1, maxCandidates: count, total: count, count, message: "", tasks: [], rankingVersion: "shelf-reclass-1",
    };
  }
  private async root() {
    const root = this.shelf.root();
    if (!root || !this.shelf.config()) throw new AppError("SHELF_CONFIG", "서고를 먼저 연결하세요.");
    if (!(await rootOnline(root.path))) throw new AppError("SHELF_OFFLINE", "서고 오프라인 · NAS를 연결한 뒤 다시 시도하세요.");
    return root;
  }
  private rows(rootId: string): Row[] {
    return this.db.db.prepare(
      "SELECT f.*,fo.rel_path AS folder FROM shelf_files f JOIN shelf_folders fo ON fo.id=f.folder_id WHERE f.root_id=? AND f.status NOT IN ('missing','hidden') ORDER BY f.rel_path",
    ).all(rootId) as Row[];
  }

  // ---- folders the taxonomy does not know ----
  folders(): ShelfNewFolder[] {
    const ignored = new Set(this.db.pref<string[]>(IGNORED_KEY) ?? []);
    return this.found.map((f) => ({ ...f, ignored: ignored.has(f.path) }));
  }
  ignore(path: string, ignored: boolean) {
    const list = (this.db.pref<string[]>(IGNORED_KEY) ?? []).filter((p) => p !== path);
    this.db.pref(IGNORED_KEY, ignored ? [...list, path] : list);
  }
  /**
   * Look for folders directly under a taxonomy domain that no leaf names. Only a shelf
   * with `_system/taxonomy.json` has any: without it every leaf folder is a destination.
   * An unreadable file or an offline shelf keeps the last answer.
   */
  async refresh() {
    const root = this.shelf.root();
    if (!root) { this.found = []; return; }
    const before = JSON.stringify(this.found);
    try {
      if (!(await rootOnline(root.path))) return;
      const taxonomy = await loadTaxonomy(root.path, this.sorter.folders(root.id));
      this.found = taxonomy.source === "file" ? await this.unknown(root, taxonomy) : [];
    } catch {
      return;
    }
    if (JSON.stringify(this.found) !== before) this.emit({ type: "shelf" });
  }
  /** Read from the disk, not the index: a folder made in Finder a moment ago is already there. */
  private async unknown(root: { id: string; path: string }, taxonomy: Taxonomy) {
    const count = this.db.db.prepare("SELECT count(*) AS n FROM shelf_files WHERE folder_id=? AND status NOT IN ('missing','hidden')");
    const excluded = new Set((this.shelf.config()?.exclude ?? []).map(nfc));
    const found: Omit<ShelfNewFolder, "ignored">[] = [];
    for (const domain of taxonomy.domains) {
      const dir = await findDir(root.path, domain);
      if (!dir) continue;
      const names = (await readdir(join(root.path, dir), { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name).sort();
      const leaves = taxonomy.leaves.filter((l) => l.domain === domain);
      const present = new Set(names.map(folderKey));
      const known = new Set(leaves.map((l) => folderKey(l.name)));
      const gone = leaves.filter((l) => !present.has(folderKey(l.name))).map((l) => l.name);
      for (const name of names) {
        if (known.has(folderKey(name)) || excluded.has(nfc(name)) || leafNameProblem(nfc(name), [])) continue;
        const id = folderId(root.id, `${dir}/${name}`);
        found.push({ id, path: `${domain}/${nfc(name)}`, domain, name: nfc(name), count: (count.get(id) as { n: number }).n, gone });
      }
    }
    return found;
  }

  // ---- rules draft ----
  /** Rules for a leaf from its name, the user's note, the papers in it and the papers closest to it. */
  async draft(input: { domain: string; name: string; note: string }): Promise<ShelfReclassDraft> {
    this.requireAi();
    const root = await this.root();
    const taxonomy = await loadTaxonomy(root.path, this.sorter.folders(root.id));
    const path = leafPath(input);
    const signal = AbortSignal.timeout(180000);
    const rows = this.rows(root.id);
    const inFolder = (row: Row) => nfc(row.folder) === nfc(path);
    const inside = this.candidates(rows.filter(inFolder)).slice(0, DRAFT_PAPERS);
    const outside = new Map(this.candidates(rows.filter((r) => !inFolder(r) && !isInboxFolder(r.folder) && r.status !== "auxiliary")).map((c) => [c.work.id, c]));
    const near = await this.rank([`${input.name}. ${input.note}`], inside, new Set(outside.keys()), signal);
    const nearby = near.slice(0, 30).map((id) => outside.get(id)!);
    // The leaves the nearest papers sit in are the ones most likely to overlap; siblings fill the rest.
    const byPath = new Map(taxonomy.leaves.map((l) => [nfc(l.path), l]));
    const votes = new Map<Leaf, number>();
    for (const { row } of nearby) {
      const leaf = byPath.get(nfc(row.folder));
      if (leaf) votes.set(leaf, (votes.get(leaf) || 0) + 1);
    }
    const related = [...votes].sort((a, b) => b[1] - a[1]).map(([leaf]) => leaf);
    const leaves = [...new Set([...related, ...taxonomy.leaves.filter((l) => l.domain === input.domain)])].filter((l) => nfc(l.path) !== nfc(path)).slice(0, DRAFT_LEAVES);
    const brief = (c: Candidate) => ({ title: c.work.title.slice(0, 300), folder: c.row.folder, text: this.text(c).slice(0, DRAFT_CHARS) });
    const data = {
      target: { path }, ...(input.note ? { note: input.note } : {}), policy: taxonomy.policy,
      leaves: leaves.map((l, i) => ({ leaf: i + 1, path: l.path, def: l.def, incl: l.incl, excl: l.excl })),
      allLeaves: taxonomy.leaves.map((l) => l.path),
      inside: inside.map(brief), nearby: nearby.slice(0, DRAFT_PAPERS).map(brief),
    };
    // The papers are the part that can shrink; the rules themselves always go whole.
    const limit = this.config().aiMaxInputTokens - Buffer.byteLength(DRAFT_INSTRUCTION) - bytes(draftOutput) - 2000;
    while (bytes(data) > limit && data.nearby.length + data.inside.length) (data.nearby.length >= data.inside.length ? data.nearby : data.inside).pop();
    const parsed = draftSchema.safeParse(await this.ai.structured(this.run(1, "서고 분류 규칙 초안"), "shelf_leaf_rules", draftOutput, DRAFT_INSTRUCTION, data, signal, false));
    if (!parsed.success) throw new AppError("AI_FORMAT", "AI 응답 형식이 올바르지 않습니다. 다시 시도하세요.");
    const edits: ShelfLeafEdit[] = [];
    // Without taxonomy.json there is nowhere to keep another leaf's rules.
    if (taxonomy.source === "file") for (const change of parsed.data.changes) {
      const leaf = leaves[change.leaf - 1];
      const next = cleanRules(change);
      if (leaf && !edits.some((e) => e.path === leaf.path) && !sameRules(next, rulesOf(leaf))) edits.push({ path: leaf.path, ...next, base: rulesOf(leaf) });
    }
    return { ...cleanRules(parsed.data), edits };
  }

  // ---- finding and judging ----
  start(input: { leaf: ShelfReclassLeaf; edits: ShelfLeafEdit[] }): ShelfReclassView {
    if (this.active) throw new AppError("BUSY", "재분류 후보를 찾는 중입니다.");
    if (this.sorter.busy()) throw new AppError("BUSY", "수신함 정리나 파일 이동이 진행 중입니다. 끝난 뒤 다시 찾으세요.");
    if (!this.shelf.root() || !this.shelf.config()) throw new AppError("SHELF_CONFIG", "서고를 먼저 연결하세요.");
    this.requireAi();
    const leaf = { domain: input.leaf.domain, name: input.leaf.name, ...cleanRules(input.leaf) };
    if (!leaf.def && !leaf.incl.length) throw new AppError("INVALID", "정의나 포함 규칙을 먼저 적으세요. AI가 이 규칙으로 논문을 판정합니다.");
    const control = new AbortController();
    this.active = control;
    const edits = input.edits.map((e) => ({ path: e.path, ...cleanRules(e), base: e.base }));
    this.save({ ...emptyState(), leaf, edits, job: job("running", "서고에서 관련 논문을 찾고 있습니다.") });
    void this.execute(leaf, edits, control.signal)
      .catch((error) => this.save({
        ...this.state(),
        job: control.signal.aborted
          ? job("cancelled", "후보 찾기를 취소했습니다. 파일과 규칙은 그대로입니다.")
          : job("failed", error instanceof AppError ? error.message : "재분류 후보를 찾지 못했습니다. 파일과 규칙은 그대로입니다."),
      }))
      .finally(() => {
        this.active = null;
        this.emit({ type: "changed" });
      });
    return this.view();
  }
  cancel() {
    this.active?.abort();
  }

  private async execute(leaf: ShelfReclassLeaf, edits: ShelfLeafEdit[], signal: AbortSignal) {
    const root = await this.root();
    const taxonomy = await loadTaxonomy(root.path, this.sorter.folders(root.id));
    const path = leafPath(leaf);
    const rows = this.rows(root.id);
    const inFolder = (row: Row) => nfc(row.folder) === nfc(path);
    const inside = rows.filter(inFolder);
    const held = new Set(inside.map((r) => r.work_id));
    const names = new Map(inside.map((r) => [shelfNameKey(basename(r.rel_path)), r.rel_path]));
    // The inbox has its own window, with its duplicate rules: once the leaf is registered, 수신함 정리 files into it.
    const filed = new Set(taxonomy.leaves.map((l) => nfc(l.path)));
    const pool = new Map(this.candidates(rows.filter((r) =>
      !inFolder(r) && !held.has(r.work_id) && r.status !== "auxiliary" && (filed.has(nfc(r.folder)) || isUncategorizedFolder(r.folder)),
    )).map((c) => [c.work.id, c]));
    const ranked = await this.rank([`${leaf.name}. ${leaf.def}`, ...leaf.incl], this.candidates(inside).slice(0, EXAMPLES), new Set(pool.keys()), signal);
    const queue = ranked.slice(0, MAX_JUDGED).map((id) => pool.get(id)!);
    // A current folder whose rules change with this leaf is described as it will be.
    const current = new Map<string, ShelfRules>(taxonomy.leaves.map((l) => [nfc(l.path), edits.find((e) => e.path === l.path) ?? l]));
    const { items, stop } = await this.judge(leaf, queue, current, taxonomy.policy, names, signal);
    if (!items.length && stop) throw new AppError("AI", stop);
    const groups = await this.group(leaf, items.filter((i) => i.verdict === "maybe"), signal);
    const count = (verdict: ShelfReclassItem["verdict"]) => items.filter((i) => i.verdict === verdict).length;
    const notes = [
      stop ? `AI 판정이 도중에 멈춰 ${items.length}편까지만 봤습니다 (${stop})` : "",
      !stop && items.length === MAX_JUDGED && ranked.length > MAX_JUDGED ? `관련도 상위 ${MAX_JUDGED}편까지만 봤습니다` : "",
    ].filter(Boolean);
    this.save({
      job: job("ready", `${items.length}편 판정 · 옮길 논문 ${count("in")} · 경계 ${count("maybe")} · 그대로 ${count("out")}${notes.length ? ` · ${notes.join(" · ")}` : ""}`),
      createdAt: now(), leaf, edits, items, groups, ranked: ranked.length, judged: items.length,
    });
  }
  /** One readable file per paper; further copies of it are not proposed. */
  private candidates(rows: Row[]): Candidate[] {
    const seen = new Set<string>();
    return rows.flatMap((row) => {
      if (!row.work_id || seen.has(row.work_id) || parseInfo(row).duplicateOf) return [];
      seen.add(row.work_id);
      return [{ row, work: this.db.get(row.work_id) }];
    });
  }
  private text({ row, work }: Candidate) {
    const info = parseInfo(row);
    return oneLine(work.abstract || info.abstract || info.page1 || "");
  }
  /**
   * Papers of `pool` by closeness to the rules and to the papers already there: meaning
   * (local embeddings; skipped while Ollama is off) and words, fused by rank.
   */
  private async rank(queries: string[], examples: Candidate[], pool: Set<string>, signal: AbortSignal): Promise<string[]> {
    const lists: string[][] = [];
    const semantic = (vector: Float32Array | null | undefined) => {
      const key = this.shelf.currentModelKey();
      if (!vector || !key) return;
      this.shelf.vectors.ensure(key);
      lists.push(this.shelf.vectors.search(vector, PER_SEARCH, (id) => pool.has(id)).map((h) => h.id));
    };
    const words = this.db.db.prepare("SELECT work_id FROM shelf_fts WHERE shelf_fts MATCH ? ORDER BY bm25(shelf_fts,0.0,3.0,2.0,1.0,0.5) LIMIT ?");
    for (const query of queries.map(oneLine).filter(Boolean)) {
      signal.throwIfAborted();
      semantic(await this.shelf.embedText("query", "", query, AbortSignal.any([signal, AbortSignal.timeout(30000)])).catch(() => null));
      const fts = ftsQuery(query);
      if (fts) lists.push((words.all(fts, PER_SEARCH * 2) as { work_id: string }[]).map((r) => r.work_id).filter((id) => pool.has(id)).slice(0, PER_SEARCH));
    }
    for (const example of examples) {
      signal.throwIfAborted();
      const key = this.shelf.currentModelKey();
      if (key) this.shelf.vectors.ensure(key);
      const source = embedInput(example.work, parseInfo(example.row));
      semantic((key && this.shelf.vectors.vector(example.work.id)) || await this.shelf.embedText("document", source.title, source.text, AbortSignal.any([signal, AbortSignal.timeout(30000)])).catch(() => null));
    }
    signal.throwIfAborted();
    return [...rrf(lists)].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([id]) => id);
  }

  /** Down the ranking in budget-sized batches until papers stop belonging. */
  private async judge(leaf: ShelfReclassLeaf, queue: Candidate[], current: Map<string, ShelfRules>, policy: unknown, names: Map<string, string>, signal: AbortSignal) {
    const config = this.config();
    const target = { path: leafPath(leaf), def: leaf.def, include: leaf.incl, exclude: leaf.excl };
    const paper = (c: Candidate, index: number) => ({
      paper: index, title: c.work.title.slice(0, 400), year: c.work.year ?? parseInfo(c.row).parsed?.year ?? null,
      ...(c.work.venue ? { venue: c.work.venue.slice(0, 160) } : {}), folder: c.row.folder, text: this.text(c).slice(0, TEXT_CHARS),
    });
    const payload = (batch: Candidate[]) => ({
      policy, target,
      leaves: [...new Set(batch.map((c) => c.row.folder))].map((folder) => ({ folder, def: current.get(nfc(folder))?.def || "" })),
      papers: batch.map(paper),
    });
    const base = Buffer.byteLength(JUDGE_INSTRUCTION) + bytes(judgeOutput) + 2000;
    const maxBatch = Math.max(1, Math.min(MAX_BATCH, Math.floor((config.aiMaxOutputTokens - 300) / 110)));
    const items: ShelfReclassItem[] = [];
    let quiet = 0, stop = "", at = 0;
    while (at < queue.length && quiet < QUIET && !stop) {
      signal.throwIfAborted();
      const batch: Candidate[] = [];
      while (at + batch.length < queue.length && batch.length < maxBatch && base + bytes(payload([...batch, queue[at + batch.length]])) <= config.aiMaxInputTokens)
        batch.push(queue[at + batch.length]);
      if (!batch.length) {
        stop = `AI 입력 예산이 부족합니다 (규칙과 논문 한 편에 약 ${Math.ceil((base + bytes(payload([queue[at]]))) / 1000)}KB). 설정의 AI 입력 상한을 늘리세요.`;
        break;
      }
      this.save({ ...this.state(), job: job("running", `AI 판정 중 · ${items.length}편 확인 · 후보 ${items.filter((i) => i.verdict !== "out").length}편`) });
      const decisions = new Map<number, z.infer<typeof judgeSchema>["decisions"][number]>();
      // A malformed or partial answer gets one more attempt; provider errors stop the run with what is judged so far.
      for (let attempt = 0; attempt < 2 && decisions.size < batch.length; attempt++) {
        try {
          const raw = await this.ai.structured(this.run(batch.length, "서고 재분류"), "shelf_reclassify", judgeOutput, JUDGE_INSTRUCTION, payload(batch), AbortSignal.any([signal, AbortSignal.timeout(240000)]), false);
          const parsed = judgeSchema.safeParse(raw);
          if (parsed.success) for (const d of parsed.data.decisions) if (d.paper < batch.length && !decisions.has(d.paper)) decisions.set(d.paper, d);
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof AppError && error.code === "AI_FORMAT") continue;
          stop = error instanceof Error ? error.message : "AI 요청이 실패했습니다.";
          break;
        }
      }
      if (stop && !decisions.size) break;
      for (const [index, { row, work }] of batch.entries()) {
        const decision = decisions.get(index);
        // Unanswered papers are left for the person, never moved or dropped silently.
        const verdict = decision?.verdict ?? "maybe";
        const existing = names.get(shelfNameKey(basename(row.rel_path)));
        items.push({
          fileId: row.id, relPath: row.rel_path, folder: row.folder, title: work.title || basename(row.rel_path),
          year: work.year ?? parseInfo(row).parsed?.year ?? null, authors: work.authors.slice(0, 3),
          verdict, reason: (decision?.reason ?? "AI가 이 논문을 판정하지 않았습니다.").slice(0, 200), ...(existing ? { existing } : {}),
        });
        quiet = verdict === "out" ? quiet + 1 : 0;
      }
      at += batch.length;
    }
    return { items, stop };
  }

  /** Name the borderline groups and stamp each paper with its own; grouping is a convenience, so a failure leaves folders as groups. */
  private async group(leaf: ShelfReclassLeaf, items: ShelfReclassItem[], signal: AbortSignal): Promise<string[]> {
    if (!items.length) return [];
    if (items.length < MIN_GROUPED) {
      for (const item of items) item.group = 0;
      return ["경계에 있는 논문"];
    }
    this.save({ ...this.state(), job: job("running", `경계에 있는 ${items.length}편을 묶고 있습니다.`) });
    try {
      const data = { target: { path: leafPath(leaf), def: leaf.def }, papers: items.map((i, paper) => ({ paper, title: i.title.slice(0, 160), reason: i.reason.slice(0, 100) })) };
      const parsed = groupSchema.parse(await this.ai.structured(this.run(items.length, "서고 재분류 묶음"), "shelf_reclass_groups", groupOutput, GROUP_INSTRUCTION, data, AbortSignal.any([signal, AbortSignal.timeout(180000)]), false));
      const labels: string[] = [];
      for (const group of parsed.groups) {
        const members = group.papers.filter((p) => p < items.length && items[p].group === undefined);
        if (!members.length) continue;
        for (const p of members) items[p].group = labels.length;
        labels.push(oneLine(group.label));
      }
      const rest = items.filter((i) => i.group === undefined);
      for (const item of rest) item.group = labels.length;
      return rest.length ? [...labels, "그 밖의 경계 논문"] : labels;
    } catch {
      signal.throwIfAborted();
      const folders = [...new Set(items.map((i) => i.folder))];
      for (const item of items) item.group = folders.indexOf(item.folder);
      return folders.map((f) => f.split("/").pop() || f);
    }
  }

  // ---- applying and taking back ----
  /** Write the rules, then move the approved papers of the saved proposal. No papers just registers the leaf. */
  async apply(input: { leaf: ShelfReclassLeaf; edits: ShelfLeafEdit[]; fileIds: string[] }): Promise<ShelfReclassResult> {
    const root = await this.root();
    const taxonomy = await loadTaxonomy(root.path, this.sorter.folders(root.id));
    const leaf = { domain: input.leaf.domain, name: input.leaf.name, ...cleanRules(input.leaf) };
    const path = leafPath(leaf);
    const state = this.state();
    const own = !!state.leaf && leafPath(state.leaf) === path;
    const proposed = new Map(own ? state.items.map((i) => [i.fileId, i]) : []);
    const fileIds = [...new Set(input.fileIds)];
    if (fileIds.some((id) => !proposed.has(id))) throw new AppError("INVALID", "이 분류의 재분류 후보가 아닌 파일이 있습니다. 후보를 다시 찾으세요.");
    const registered = taxonomy.leaves.find((l) => nfc(l.path) === nfc(path));
    const target = registered?.path ?? path;
    const edits: ShelfLeafEdit[] = [];
    if (taxonomy.source === "file") {
      for (const edit of input.edits) if (edit.path !== target) edits.push({ path: edit.path, ...cleanRules(edit), base: edit.base });
      // A leaf already registered keeps its entry; only its rules change.
      if (registered && !sameRules(leaf, rulesOf(registered))) edits.push({ path: target, ...rulesOf(leaf), base: rulesOf(registered) });
    }
    const made = !registered && !(await findDir(root.path, path));
    const moved = await this.sorter.move(fileIds.map((fileId) => ({ fileId, target })), {
      // A paper someone moved since the proposal stays where they put it.
      from: (folder, fileId) => folder === proposed.get(fileId)?.folder,
      outside: "후보를 찾은 뒤 다른 폴더로 옮겨졌습니다.",
      changed: "파일이 바뀌었습니다. 서고를 다시 스캔한 뒤 후보를 다시 찾으세요.",
      special: false,
      create: registered ? [] : [{ domain: leaf.domain, name: leaf.name, ...rulesOf(leaf) }],
      edits,
      refuseCopies: true,
      heading: "reclassify",
    });
    if (moved.files.length || moved.taxonomy || made)
      this.db.pref(UNDO_KEY, [...this.undos(), { at: now(), leaf: { path: target, domain: leaf.domain, name: leaf.name }, files: moved.files, taxonomy: moved.taxonomy, made }].slice(-MAX_UNDO));
    if (own) {
      // What moved leaves the proposal. The rules are written now, so the rest needs no edits of its own.
      const done = new Set(moved.files.map((f) => f.fileId));
      const items = state.items.filter((i) => !done.has(i.fileId));
      const left = items.filter((i) => i.verdict !== "out").length;
      this.save(left
        ? { ...state, leaf, edits: [], items, job: job("ready", `남은 후보 ${left}편 · 그대로 둘 논문 ${items.length - left}편`) }
        : emptyState());
    }
    await this.refresh();
    return { moved: moved.files.length, skipped: moved.skipped, ledger: moved.ledger, rules: !!moved.taxonomy };
  }

  /** Take back the latest reclassification: its papers to the folders they came from, then its rules. */
  async undo(): Promise<ShelfReclassResult> {
    const undos = this.undos();
    const last = undos.at(-1);
    if (!last) throw new AppError("NOT_FOUND", "되돌릴 재분류가 없습니다.");
    const root = await this.root();
    const cameFrom = new Map(last.files.map((f) => [f.fileId, f]));
    const back = await this.sorter.move(last.files.map((f) => ({ fileId: f.fileId, target: f.from })), {
      from: (_folder, fileId) => this.shelf.file(fileId)?.rel_path === cameFrom.get(fileId)?.to,
      outside: "재분류한 뒤 다른 폴더로 옮겨졌습니다.",
      changed: "재분류한 뒤 파일이 바뀌었습니다.",
      special: false, create: [], back: true, heading: "undo reclassify",
    });
    // Rules go back only as a whole: with papers left behind, or the file edited since, they still describe the shelf.
    let kept = "", rules = false;
    if (last.taxonomy) {
      const text = await readFile(join(root.path, "_system", "taxonomy.json"), "utf8").catch(() => null);
      if (back.skipped.length) kept = "되돌리지 못한 논문이 있어 분류 규칙은 그대로 두었습니다.";
      else if (text !== last.taxonomy.after) kept = "그사이 _system/taxonomy.json이 바뀌어 분류 규칙은 그대로 두었습니다.";
      else {
        await writeTaxonomy(root.path, last.taxonomy.before);
        rules = true;
        // A taxonomy.json means the shelf keeps a ledger; the restored rules belong in the day's log like the ones applied.
        await mkdir(join(root.path, "_system", "logs"), { recursive: true });
        await appendFile(join(root.path, "_system", "logs", `intake-${localStamp().slice(0, 10)}.md`),
          `\n## undo taxonomy ${localStamp(new Date(), true)} · ResearchBunny\n- ${last.leaf.path}: rules as before ${last.at}\n`);
      }
    }
    if (last.made && !kept && !back.skipped.length) {
      const dir = await findDir(root.path, last.leaf.path);
      // rmdir removes an empty folder and nothing else. A scan may have walked past it already, so look again after.
      const removed = !!dir && (await rmdir(join(root.path, dir)).then(() => true, () => false));
      if (removed) void this.shelf.wait().then(() => this.shelf.scan("undo"));
    }
    // Papers still where the reclassification put them (a full disk, a share that dropped) can be tried again.
    const left: MovedFile[] = [];
    if (back.skipped.length) for (const file of last.files)
      if (!back.files.some((f) => f.fileId === file.fileId) && this.shelf.file(file.fileId)?.rel_path === file.to && (await stat(join(root.path, file.to)).then(() => true, () => false))) left.push(file);
    this.db.pref(UNDO_KEY, [...undos.slice(0, -1), ...(left.length ? [{ ...last, files: left }] : [])]);
    // The proposal listed what was left after the move; it no longer matches the shelf.
    if (!this.active) this.save(emptyState());
    await this.refresh();
    return { moved: back.files.length, skipped: back.skipped, ledger: back.ledger, rules, ...(kept ? { kept } : {}) };
  }
}
