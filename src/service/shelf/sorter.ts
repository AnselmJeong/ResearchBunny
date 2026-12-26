import { randomUUID } from "node:crypto";
import { appendFile, lstat, mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { z } from "zod";
import type { Library } from "../db/database";
import { DEFAULT_AI, type AIConfig, type AIProvider } from "../providers/openai";
import type { FileRow, Shelf } from "./indexer";
import type { ShelfQueries } from "./search";
import { parentRel, rootOnline } from "./scanner";
import { AppError, DEFAULT_FILTERS, now, type AppEvent, type Run, type Work } from "../../shared/types";
import {
  SHELF_DUPLICATED,
  SHELF_UNCATEGORIZED,
  folderKey,
  isInboxFolder,
  isUncategorizedFolder,
  leafNameProblem,
  leafPath,
  sameRules,
  shelfNameKey,
  titleKey,
  withoutCopyNumber,
  type ShelfFileInfo,
  type ShelfLeafEdit,
  type ShelfLeafList,
  type ShelfNewLeaf,
  type ShelfSortItem,
  type ShelfSortJob,
  type ShelfSortLeaf,
  type ShelfSortResult,
  type ShelfSortState,
  type ShelfSortView,
  type ShelfSortVote,
} from "../../shared/shelf";

// 수신함 정리: the in-app version of `_system/intake.py` + ROUTING.md. Nearest
// filed neighbours propose folders, the configured AI decides with the
// taxonomy's rules, the user approves, and only then are PDFs moved.

const STATE_KEY = "shelf:sort";
/** Neighbours per paper and the softmax temperature over their cosine (a 0.1 gap weighs ~7x). */
const NEIGHBOURS = 20;
const TEMPERATURE = 0.05;
const MAX_VOTES = 5;
/** Folders below this vote share are noise, for the reviewer and the AI alike. */
const MIN_SHARE = 0.05;
const MAX_BATCH = 40;
const TEXT_CHARS = 900;
/** intake.py: the same title with a size within 2% is a duplicate; a larger gap is another version. */
const SIZE_TOLERANCE = 0.02;
/** Short generic titles ("Editorial") never match by title alone. */
const TITLE_KEY_MIN = 20;
/** `intake.py reindex` leaves these folders out of index.json. */
const INDEX_SKIP = new Set(["_news", "_system", "_to_delete"]);
const DEFAULT_POLICY = {
  primary_rule: "Assign the single leaf that best matches the paper's PRIMARY subject, not every topic it touches.",
  tie_breakers: ["When two leaves fit equally, prefer the more specific one."],
  confidence: {
    HIGH: "Title alone makes the leaf obvious.",
    MEDIUM: "Leaf is clear after reading the abstract; a sibling leaf was plausible.",
    LOW: "No leaf fits well, or 3+ leaves fit equally -> leave the paper uncategorized.",
  },
};
const INSTRUCTION = "Sort new PDFs of a personal research library into its folder taxonomy. Give each paper the single leaf (folder) that matches its PRIMARY subject, following policy and its tie-breakers. leaves lists every folder with its definition; rules adds include/exclude notes for the leaves named in candidates. candidates are the folders holding the library's most similar already-filed papers, with similarity-weighted vote shares: strong evidence, but check the rules and choose another leaf when the paper's primary subject fits it better. Return leaf null with confidence low when no leaf fits well or three or more fit equally; never force a paper into a leaf. confidence: high = the title alone makes the leaf obvious; medium = clear after the text though a sibling leaf was plausible; low = leave uncategorized. reason: one short Korean sentence (at most 80 characters) naming the deciding subject. Return exactly one decision per paper index, using leaf numbers from leaves.";
const decisionSchema = z.object({
  decisions: z.array(z.object({
    paper: z.number().int().nonnegative(),
    leaf: z.number().int().positive().nullable(),
    confidence: z.enum(["high", "medium", "low"]),
    reason: z.string().trim().min(1).max(400),
  })),
});
const outputSchema = z.toJSONSchema(decisionSchema, { target: "draft-7" });
/** A new leaf's definition draft: a few papers' titles and abstracts, styled after its siblings. */
const DRAFT_PAPERS = 12;
const DRAFT_CHARS = 600;
const DRAFT_INSTRUCTION = "Write the one-line definition of a new leaf folder in a personal research library's taxonomy. name is the folder and domain its parent; papers are the papers about to be filed there (title and abstract, or the first page). siblings are the domain's other leaves with their definitions: write in their language and style (English when there are none), one sentence or phrase of at most 160 characters saying what belongs in this leaf, so it reads apart from its siblings. Do not repeat the folder name or name individual papers.";
const draftSchema = z.object({ def: z.string().trim().min(1).max(400) });
const draftOutput = z.toJSONSchema(draftSchema, { target: "draft-7" });
type Decision = z.infer<typeof decisionSchema>["decisions"][number];

const taxonomySchema = z.object({
  policy: z.unknown().optional(),
  domains: z.array(z.object({
    name: z.string(),
    leaves: z.array(z.object({
      name: z.string(),
      def: z.string().optional(),
      incl: z.array(z.string()).optional(),
      excl: z.array(z.string()).optional(),
    })),
  })),
});
export interface Leaf extends ShelfSortLeaf {
  incl: string[];
  excl: string[];
}
export interface Taxonomy {
  source: "file" | "folders";
  leaves: Leaf[];
  /** Where a new leaf may go: the file's domains (empty ones too), or the parents of leaf folders. */
  domains: string[];
  policy: unknown;
}
type Row = FileRow & { folder: string };
/** A checked new leaf: its taxonomy path, its folder on disk, and whether that folder is already there. */
type PlannedLeaf = ShelfNewLeaf & { path: string; dir: string; exists: boolean };
/** One file a call moved, enough to put it back. */
export interface MovedFile {
  fileId: string;
  from: string;
  to: string;
  size: number;
}
/** What a call did to `_system/taxonomy.json`. */
export interface TaxonomyChange {
  before: string;
  after: string;
}
interface MoveOptions {
  /** Whether this file may leave the folder it is in. */
  from: (folder: string, fileId: string) => boolean;
  outside: string;
  changed: string;
  /** `_uncategorized` and `_duplicated` are destinations too. */
  special: boolean;
  create: ShelfNewLeaf[];
  /** New rules for existing leaves, written with the created ones. */
  edits?: ShelfLeafEdit[];
  /** Refuse a file whose name (copy number aside) the folder already has, instead of adding " (2)". */
  refuseCopies?: boolean;
  /** Destinations are the folders files came from, not leaves: undoing. They must still be on disk. */
  back?: boolean;
  /** Heading of the day's log block; "run" by default, as intake.py writes. */
  heading?: string;
}

/** One path segment that stays inside the root: no separators, dot-names or `_` system folders. */
const safeSegment = (name: string) => !!name && name === name.trim() && !/[/\\\0]/.test(name) && !name.startsWith(".") && !name.startsWith("_");
export const parseInfo = (row: Pick<FileRow, "info">): ShelfFileInfo => JSON.parse(row.info || "{}");
const round = (n: number) => Math.round(n * 1000) / 1000;
const sameSize = (a: number, b: number) => Math.abs(a - b) <= SIZE_TOLERANCE * Math.max(a, b);
const isDir = (path: string) => stat(path).then((s) => s.isDirectory(), () => false);
const exists = (path: string) => lstat(path).then(() => true, () => false);
const patch = (item: ShelfSortItem, value: Partial<ShelfSortItem>) => Object.assign(item, value);
export const job = (status: ShelfSortJob["status"], message: string, done?: number, total?: number): ShelfSortJob =>
  ({ status, message, ...(total ? { done, total } : {}), updatedAt: now() });
const emptyState = (): ShelfSortState =>
  ({ job: job("idle", ""), createdAt: null, taxonomy: null, leaves: [], items: [], waiting: [], ledger: false });

/** Local time as Python's `datetime.now().isoformat()`, matching intake.py's logs. */
export function localStamp(date = new Date(), seconds = false) {
  const pad = (n: number, width = 2) => String(n).padStart(width, "0");
  const base = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  return seconds ? base : `${base}.${pad(date.getMilliseconds(), 3)}`;
}
/** `json.dumps` spacing, so move_log.jsonl keeps one style. */
const pyJson = (value: Record<string, unknown>) =>
  `{${Object.entries(value).map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(", ")}}`;

/**
 * Destinations: `_system/taxonomy.json` (intake.py's single source of truth),
 * or every leaf folder outside the inbox and `_` folders when there is none.
 */
export async function loadTaxonomy(rootPath: string, folders: string[]): Promise<Taxonomy> {
  const text = await readFile(join(rootPath, "_system", "taxonomy.json"), "utf8").catch(() => null);
  if (text !== null) {
    let parsed: z.infer<typeof taxonomySchema>;
    try {
      parsed = taxonomySchema.parse(JSON.parse(text));
    } catch {
      throw new AppError("SHELF_TAXONOMY", "_system/taxonomy.json을 읽지 못했습니다. 파일 형식을 확인하세요.");
    }
    const leaves = parsed.domains.flatMap((d) => safeSegment(d.name)
      ? d.leaves.filter((l) => safeSegment(l.name)).map((l) => ({ path: `${d.name}/${l.name}`, domain: d.name, name: l.name, def: l.def?.trim() || "", incl: l.incl || [], excl: l.excl || [] }))
      : []);
    if (!leaves.length) throw new AppError("SHELF_TAXONOMY", "_system/taxonomy.json에 분류 폴더가 없습니다.");
    return { source: "file", leaves, domains: parsed.domains.map((d) => d.name).filter(safeSegment), policy: parsed.policy ?? DEFAULT_POLICY };
  }
  const visible = folders.filter((f) => f && f.split("/").every(safeSegment));
  const leaves = visible
    .filter((f) => !visible.some((other) => other.startsWith(f + "/")))
    .sort()
    .map((path) => ({ path, domain: parentRel(path) || "", name: basename(path), def: "", incl: [], excl: [] }));
  return { source: "folders", leaves, domains: [...new Set(leaves.map((l) => l.domain))].sort(), policy: DEFAULT_POLICY };
}

/**
 * A folder's spelling on disk, each segment matched as macOS matches names (NFC), or
 * null when it is not there. A leaf renamed by hand is missing, never recreated.
 */
export async function findDir(rootPath: string, rel: string): Promise<string | null> {
  let found = "";
  for (const part of rel.split("/")) {
    const entries = await readdir(found ? join(rootPath, found) : rootPath, { withFileTypes: true }).catch(() => null);
    const entry = entries?.find((e) => e.isDirectory() && e.name.normalize("NFC") === part.normalize("NFC"));
    if (!entry) return null;
    found = found ? `${found}/${entry.name}` : entry.name;
  }
  return found;
}

/** Python's string order (code points); JS's UTF-16 order differs past U+FFFF. */
function byCodePoint(a: string, b: string) {
  const x = [...a], y = [...b];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = x[i].codePointAt(0)! - y[i].codePointAt(0)!;
    if (d) return d;
  }
  return x.length - y.length;
}

// Just enough of a JSON reader to find where a value sits in the text; strings are skipped whole.
const skipSpace = (text: string, i: number) => { while (/\s/.test(text[i] ?? "")) i++; return i; };
function skipValue(text: string, i: number): number {
  i = skipSpace(text, i);
  if (text[i] === '"') {
    for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
    return i + 1;
  }
  if (text[i] === "{" || text[i] === "[") return items(text, i).end;
  while (i < text.length && !/[\s,:}\]]/.test(text[i])) i++;
  return i;
}
/** An array's items or an object's values (with their keys), and where the container ends. */
function items(text: string, at: number) {
  const list: { key: string | null; start: number; end: number }[] = [];
  const close = text[at] === "{" ? "}" : "]";
  let i = skipSpace(text, at + 1);
  while (i < text.length && text[i] !== close) {
    const from = i;
    let key: string | null = null;
    if (close === "}") {
      const end = skipValue(text, i);
      key = text[i] === '"' ? JSON.parse(text.slice(i, end)) : null;
      i = skipSpace(text, end);
      if (text[i] === ":") i++;
    }
    const start = skipSpace(text, i), end = skipValue(text, start);
    list.push({ key, start, end });
    i = skipSpace(text, end);
    if (text[i] === ",") i = skipSpace(text, i + 1);
    if (i === from) break;
  }
  return { list, end: i + 1 };
}

/**
 * Add a leaf to a hand-kept taxonomy.json without touching its other lines: one line
 * after the domain's last leaf, in that leaf's indent and spacing. Null when the file
 * is not kept one leaf per line (or the domain has none), so it is rewritten instead.
 */
function insertLeaf(text: string, domain: number, leaf: Record<string, unknown>): string | null {
  const root = skipSpace(text, 0);
  if (text[root] !== "{") return null;
  const domains = items(text, root).list.find((e) => e.key === "domains");
  const entry = domains && text[domains.start] === "[" ? items(text, domains.start).list[domain] : undefined;
  const leaves = entry && text[entry.start] === "{" ? items(text, entry.start).list.find((e) => e.key === "leaves") : undefined;
  const last = leaves && text[leaves.start] === "[" ? items(text, leaves.start).list.at(-1) : undefined;
  if (!last) return null;
  const indent = text.slice(text.lastIndexOf("\n", last.start) + 1, last.start);
  const line = text.slice(last.start, last.end);
  if (!/^[ \t]+$/.test(indent) || line.includes("\n")) return null;
  const json = /^\{\s*"(?:[^"\\]|\\.)*"\s*: /.test(line) ? pyJson(leaf) : JSON.stringify(leaf);
  return `${text.slice(0, last.end)},\n${indent}${json}${text.slice(last.end)}`;
}

/** Rewrite one leaf of a file kept one leaf per line, on its own line; null for any other layout. */
function replaceLeaf(text: string, domain: number, index: number, leaf: Record<string, unknown>): string | null {
  const root = skipSpace(text, 0);
  if (text[root] !== "{") return null;
  const domains = items(text, root).list.find((e) => e.key === "domains");
  const entry = domains && text[domains.start] === "[" ? items(text, domains.start).list[domain] : undefined;
  const leaves = entry && text[entry.start] === "{" ? items(text, entry.start).list.find((e) => e.key === "leaves") : undefined;
  const found = leaves && text[leaves.start] === "[" ? items(text, leaves.start).list[index] : undefined;
  if (!found) return null;
  const line = text.slice(found.start, found.end);
  if (line.includes("\n") || !/^[ \t]+$/.test(text.slice(text.lastIndexOf("\n", found.start) + 1, found.start))) return null;
  const json = /^\{\s*"(?:[^"\\]|\\.)*"\s*: /.test(line) ? pyJson(leaf) : JSON.stringify(leaf);
  return text.slice(0, found.start) + json + text.slice(found.end);
}

/**
 * `_system/taxonomy.json` with these leaves added. Each becomes
 * `{name, def, incl: [], excl: [], ex: []}`, the entry `intake.py addleaf` writes. A file
 * kept one leaf per line (the real shelf's) keeps every line: the leaf goes after the
 * domain's last one, in the domain's own order. Any other layout is written as addleaf
 * writes it: the domain's leaves sorted by name, `json.dump(indent=1, ensure_ascii=False)`.
 * `edits` replace the rules of existing leaves, keeping their other keys (`ex`), and are
 * refused when the rules are no longer the ones they were written against.
 */
export async function taxonomyWith(rootPath: string, leaves: ShelfNewLeaf[], edits: ShelfLeafEdit[] = []) {
  let text: string, tax: { domains: { name: string; leaves: ({ name: string } & Record<string, unknown>)[] }[] };
  try {
    text = await readFile(join(rootPath, "_system", "taxonomy.json"), "utf8");
    tax = JSON.parse(text);
  } catch {
    throw new AppError("SHELF_TAXONOMY", "_system/taxonomy.json을 읽지 못했습니다. 파일 형식을 확인하세요.");
  }
  let kept: string | null = text;
  for (const leaf of leaves) {
    const index = tax.domains.findIndex((d) => d.name === leaf.domain);
    const domain = tax.domains[index];
    if (!domain) throw new AppError("SHELF_LEAF", `_system/taxonomy.json에 없는 도메인입니다: ${leaf.domain}`);
    if (domain.leaves.some((l) => folderKey(String(l.name)) === folderKey(leaf.name)))
      throw new AppError("SHELF_LEAF", `${leafPath(leaf)}: 이 도메인에 같은 이름의 폴더가 이미 있습니다.`);
    const entry = { name: leaf.name, def: leaf.def, incl: leaf.incl ?? [], excl: leaf.excl ?? [], ex: [] };
    domain.leaves.push(entry);
    kept = kept === null ? null : insertLeaf(kept, index, entry);
  }
  for (const edit of edits) {
    const index = tax.domains.findIndex((d) => d.leaves.some((l) => `${d.name}/${l.name}` === edit.path));
    const at = index < 0 ? -1 : tax.domains[index].leaves.findIndex((l) => `${tax.domains[index].name}/${l.name}` === edit.path);
    if (at < 0) throw new AppError("SHELF_LEAF", `_system/taxonomy.json에 없는 폴더입니다: ${edit.path}`);
    const leaf = tax.domains[index].leaves[at];
    const lines = (value: unknown) => (Array.isArray(value) ? value.map(String) : []);
    if (!sameRules(edit.base, { def: typeof leaf.def === "string" ? leaf.def.trim() : "", incl: lines(leaf.incl), excl: lines(leaf.excl) }))
      throw new AppError("SHELF_RULES", `그사이 _system/taxonomy.json에서 ${edit.path}의 규칙이 바뀌었습니다. 규칙 초안을 다시 받으세요.`);
    Object.assign(leaf, { def: edit.def, incl: edit.incl, excl: edit.excl });
    kept = kept === null ? null : replaceLeaf(kept, index, at, leaf);
  }
  // The kept text must read back as exactly the taxonomy with the leaves appended.
  const readsBack = (candidate: string) => {
    try {
      return JSON.stringify(JSON.parse(candidate)) === JSON.stringify(tax);
    } catch {
      return false;
    }
  };
  if (kept !== null && readsBack(kept)) return kept;
  for (const domain of tax.domains) if (leaves.some((l) => l.domain === domain.name)) domain.leaves.sort((a, b) => byCodePoint(a.name, b.name));
  return JSON.stringify(tax, null, 1);
}

/** Similarity-weighted folder vote over a paper's nearest filed neighbours. */
export function tally(neighbours: { path: string; score: number }[]): ShelfSortVote[] {
  if (!neighbours.length) return [];
  const top = Math.max(...neighbours.map((n) => n.score));
  const folders = new Map<string, { weight: number; similarity: number }>();
  let total = 0;
  for (const n of neighbours) {
    const weight = Math.exp((n.score - top) / TEMPERATURE);
    total += weight;
    const folder = folders.get(n.path) || { weight: 0, similarity: -1 };
    folders.set(n.path, { weight: folder.weight + weight, similarity: Math.max(folder.similarity, n.score) });
  }
  return [...folders]
    .map(([path, v]) => ({ path, share: round(v.weight / total), similarity: round(v.similarity) }))
    .sort((a, b) => b.share - a.share || a.path.localeCompare(b.path))
    .filter((vote, index) => index === 0 || vote.share >= MIN_SHARE)
    .slice(0, MAX_VOTES);
}

/** Keep each paper's first valid decision; papers without one fall back to the vote. */
export function readDecisions(raw: unknown, papers: number, leaves: number): Map<number, Decision> {
  const parsed = decisionSchema.safeParse(raw);
  if (!parsed.success) throw new AppError("AI_FORMAT", "AI 판정 형식이 올바르지 않습니다.");
  const decisions = new Map<number, Decision>();
  for (const d of parsed.data.decisions)
    if (d.paper < papers && !decisions.has(d.paper) && (d.leaf === null || d.leaf <= leaves)) decisions.set(d.paper, d);
  return decisions;
}

/** Replace `_system/taxonomy.json` atomically: it is the user's own file, never left half written. */
export async function writeTaxonomy(rootPath: string, text: string) {
  const temp = join(rootPath, "_system", ".taxonomy.json.researchbunny");
  await writeFile(temp, text);
  await rename(temp, join(rootPath, "_system", "taxonomy.json"));
}

/** Rebuild `index.json` the way `intake.py reindex` does (version 2; root PDFs are not listed). */
export async function writeIndex(rootPath: string) {
  const index = { version: 2, generated: localStamp(new Date(), true), categories: {} as Record<string, string[]>, files: {} as Record<string, { category: string }> };
  const visit = async (rel: string) => {
    const entries = await readdir(rel ? join(rootPath, rel) : rootPath, { withFileTypes: true });
    const pdfs = entries.filter((e) => !e.isDirectory() && !e.name.startsWith(".") && e.name.toLowerCase().endsWith(".pdf")).map((e) => e.name).sort();
    if (rel && pdfs.length) {
      index.categories[rel] = pdfs;
      for (const name of pdfs) index.files[name] = { category: rel };
    }
    for (const e of entries)
      if (e.isDirectory() && !INDEX_SKIP.has(e.name) && !e.name.startsWith(".") && !e.name.startsWith("_summaries"))
        await visit(rel ? `${rel}/${e.name}` : e.name);
  };
  await visit("");
  const temp = join(rootPath, ".index.json.researchbunny");
  await writeFile(temp, JSON.stringify(index, null, 1));
  await rename(temp, join(rootPath, "index.json"));
}

async function freeName(dir: string, name: string) {
  const ext = extname(name), stem = name.slice(0, name.length - ext.length);
  let candidate = name;
  for (let k = 2; await exists(join(dir, candidate)); k++) candidate = `${stem} (${k})${ext}`;
  return candidate;
}

/** The part of a move the window shows. */
const summary = ({ files: _files, taxonomy: _taxonomy, ...result }: Awaited<ReturnType<ShelfSorter["move"]>>): ShelfSortResult => result;

export class ShelfSorter {
  active: AbortController | null = null;
  private applying = false;
  /** Set by 재분류: its proposal is being made, so nothing here may move files or propose. */
  reclassifying = () => false;
  /** A proposal is being made here or files are being moved. */
  busy() {
    return !!this.active || this.applying;
  }

  constructor(
    private db: Library,
    private shelf: Shelf,
    private queries: ShelfQueries,
    private ai: Pick<AIProvider, "structured">,
    private emit: (event: AppEvent) => void,
  ) {
    const saved = this.state();
    if (saved.job.status === "running") this.save({ ...saved, job: job("failed", "앱 종료로 수신함 정리 제안이 중단되었습니다. 다시 만드세요.") });
  }

  state(): ShelfSortState {
    return { ...emptyState(), ...this.db.pref<ShelfSortState>(STATE_KEY) };
  }
  /** The saved proposal checked against today's inbox, so PDFs that arrived since it are visible. */
  view(): ShelfSortView {
    const state = this.state();
    const root = this.shelf.root();
    if (!root) return { ...state, inbox: 0, uncategorized: 0, fresh: 0, current: false };
    const files = this.db.db.prepare(
      "SELECT f.id,fo.rel_path AS folder FROM shelf_files f JOIN shelf_folders fo ON fo.id=f.folder_id WHERE f.root_id=? AND f.status NOT IN ('missing','hidden')",
    ).all(root.id) as { id: string; folder: string }[];
    const inbox = files.filter((f) => isInboxFolder(f.folder));
    const parked = files.filter((f) => isUncategorizedFolder(f.folder));
    // A proposal saved before 0.3.3 kept no list of what it saw, so it never describes today's inbox.
    const covered = new Set(state.covered ?? []);
    const fresh = inbox.filter((f) => !covered.has(f.id)).length;
    // Papers intake.py has filed since are no longer moves this proposal can make.
    const sortable = new Set([...inbox, ...parked].map((f) => f.id));
    const movable = state.items.some((i) => i.target && i.target !== i.folder && sortable.has(i.fileId));
    return {
      ...state,
      inbox: inbox.length,
      uncategorized: parked.length,
      fresh,
      current: state.job.status === "ready" && !!state.covered && !fresh && movable,
    };
  }
  private save(state: ShelfSortState) {
    this.db.pref(STATE_KEY, state);
    this.emit({ type: "shelf" });
  }
  private progress(message: string, done?: number, total?: number) {
    this.save({ ...this.state(), job: job("running", message, done, total) });
  }
  private rows(rootId: string): Row[] {
    return this.db.db.prepare(
      // PDFs hidden by a permanent deletion stay where they are: never counted, proposed or used as existing copies.
      "SELECT f.*,fo.rel_path AS folder FROM shelf_files f JOIN shelf_folders fo ON fo.id=f.folder_id WHERE f.root_id=? AND f.status NOT IN ('missing','hidden') ORDER BY f.rel_path",
    ).all(rootId) as Row[];
  }
  folders(rootId: string) {
    return (this.db.db.prepare("SELECT rel_path FROM shelf_folders WHERE root_id=? AND present=1").all(rootId) as { rel_path: string }[]).map((r) => r.rel_path);
  }

  /** Proposes folders for the inbox; `uncategorized` also re-sorts what earlier runs parked in `_uncategorized`. */
  start(options: { uncategorized?: boolean } = {}): ShelfSortView {
    if (this.reclassifying()) throw new AppError("BUSY", "재분류 후보를 찾는 중입니다. 끝난 뒤 다시 만드세요.");
    if (this.active || this.applying) throw new AppError("BUSY", this.active ? "수신함 정리 제안을 만드는 중입니다." : "파일을 옮기는 중입니다. 끝난 뒤 다시 만드세요.");
    if (!this.shelf.root() || !this.shelf.config()) throw new AppError("SHELF_CONFIG", "서고를 먼저 연결하세요.");
    if (!{ ...DEFAULT_AI, ...this.db.pref<AIConfig>("ai") }.aiEnabled)
      throw new AppError("AI_DISABLED", "설정에서 AI 연결을 선택하고 AI 추천·분류를 활성화하세요. 수신함 정리는 임베딩 후보와 AI 판정을 함께 씁니다.");
    const control = new AbortController();
    this.active = control;
    const state = { ...emptyState(), job: job("running", "새 PDF를 색인하고 있습니다.") };
    this.save(state);
    void this.execute(control.signal, !!options.uncategorized)
      .catch((error) => this.save({
        ...this.state(),
        job: control.signal.aborted
          ? job("cancelled", "수신함 정리 제안을 취소했습니다. 파일은 그대로입니다.")
          : job("failed", error instanceof AppError ? error.message : "수신함 정리 제안을 만들지 못했습니다. 파일은 그대로입니다."),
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

  private async execute(signal: AbortSignal, uncategorized: boolean) {
    // New PDFs are hashed, read and embedded first; a paused shelf sorts what is already indexed.
    await this.shelf.scan("sort");
    signal.throwIfAborted();
    const root = this.shelf.root();
    if (!root) throw new AppError("SHELF_CONFIG", "서고를 먼저 연결하세요.");
    if (!(await rootOnline(root.path))) throw new AppError("SHELF_OFFLINE", "서고 오프라인 · NAS를 연결한 뒤 다시 만드세요.");
    const taxonomy = await loadTaxonomy(root.path, this.folders(root.id));
    if (!taxonomy.leaves.length) throw new AppError("SHELF_TAXONOMY", "옮길 분류 폴더가 없습니다. 서고에 폴더를 만들거나 _system/taxonomy.json을 두세요.");
    const ledger = await isDir(join(root.path, "_system"));
    const leafOf = new Map(taxonomy.leaves.map((l) => [l.path.normalize("NFC"), l.path]));
    const rows = this.rows(root.id);
    const byId = new Map(rows.map((r) => [r.id, r]));
    // Papers in `_uncategorized` stay out unless asked for; until then they count as existing copies.
    const sorting = (row: Row) => isInboxFolder(row.folder) || (uncategorized && isUncategorizedFolder(row.folder));
    const library = rows.filter((r) => !sorting(r));
    const inbox = rows.filter(sorting);

    // Existing copies, first by path as in the shelf's own duplicate rule. A clash's copy number
    // ("Title (2).pdf") is set aside: rows indexed before parsing dropped it still carry it.
    const titleOf = (row: Row) => titleKey(withoutCopyNumber(parseInfo(row).parsed?.title || ""));
    const nameOf = (row: Row) => shelfNameKey(basename(row.rel_path));
    const known = { hash: new Map<string, Row>(), work: new Map<string, Row>(), title: new Map<string, Row>(), name: new Map<string, Row>() };
    const remember = (row: Row) => {
      if (row.hash && !known.hash.has(row.hash)) known.hash.set(row.hash, row);
      if (row.work_id && !known.work.has(row.work_id)) known.work.set(row.work_id, row);
      const key = titleOf(row);
      if (key.length >= TITLE_KEY_MIN && !known.title.has(key)) known.title.set(key, row);
      if (parseInfo(row).parsed && !known.name.has(nameOf(row))) known.name.set(nameOf(row), row);
    };
    library.forEach(remember);
    const copyOf = (row: Row): { row: Row; exact: boolean } | null => {
      const primary = parseInfo(row).duplicateOf;
      const twin = (row.hash && known.hash.get(row.hash)) || (primary ? byId.get(primary) : undefined);
      if (twin && twin.id !== row.id) return { row: twin, exact: true };
      // The shelf's names are "year - authors - title": the same name is the same paper, whatever copy number it carries.
      const same = (row.work_id && known.work.get(row.work_id)) || known.title.get(titleOf(row)) || (parseInfo(row).parsed ? known.name.get(nameOf(row)) : undefined);
      return same && same.id !== row.id ? { row: same, exact: false } : null;
    };
    const pagesOf = (row: Row) => {
      const pages = parseInfo(row).pages;
      const size = row.size >= 1024 * 1024 ? `${(row.size / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(row.size / 1024))} KB`;
      return `${pages ? `${pages}쪽 · ` : ""}${size}`;
    };

    const items: ShelfSortItem[] = [];
    const waiting: ShelfSortState["waiting"] = [];
    const judge: { row: Row; work: Work; item: ShelfSortItem }[] = [];
    for (const row of inbox) {
      if (!row.work_id || (row.status !== "failed" && (row.stage === "found" || row.stage === "hashed"))) {
        waiting.push({ fileId: row.id, relPath: row.rel_path, reason: "색인 대기 · 색인이 끝나면 다시 만드세요" });
        continue;
      }
      const work = this.db.get(row.work_id);
      const info = parseInfo(row);
      const item: ShelfSortItem = {
        fileId: row.id, relPath: row.rel_path, folder: row.folder, title: work.title || info.parsed?.title || basename(row.rel_path),
        year: work.year ?? info.parsed?.year ?? null, authors: work.authors.slice(0, 3),
        target: null, source: "ai", confidence: null, reason: "", votes: [], agree: null,
      };
      items.push(item);
      const copy = copyOf(row);
      if (copy && (copy.exact || sameSize(copy.row.size, row.size))) {
        patch(item, { target: SHELF_DUPLICATED, source: "duplicate", confidence: "high", existing: copy.row.rel_path,
          reason: copy.exact ? "같은 파일이 이미 서고에 있습니다." : "같은 논문의 크기가 같은 사본(2% 이내)이 이미 서고에 있습니다." });
        continue;
      }
      // Filed next to its namesake it would become "… (2).pdf": a second copy of one paper, not a version to keep.
      // Sizes differ, so it may be the preprint or the journal's typeset PDF of the copy there: left for review.
      const namesake = parseInfo(row).parsed ? known.name.get(nameOf(row)) : undefined;
      if (namesake && namesake.id !== row.id && leafOf.has(namesake.folder.normalize("NFC"))) {
        patch(item, { target: SHELF_DUPLICATED, source: "duplicate", confidence: "medium", existing: namesake.rel_path,
          reason: `같은 이름의 논문이 이미 폴더에 있습니다 (그 파일 ${pagesOf(namesake)}, 이 파일 ${pagesOf(row)}). 프리프린트와 출판본처럼 판본이 다를 수 있으니 확인하세요.` });
        continue;
      }
      remember(row);
      const filed = copy && leafOf.get(copy.row.folder.normalize("NFC"));
      if (filed) {
        patch(item, { target: filed, source: "version", confidence: "high", existing: copy.row.rel_path, reason: "다른 판본이 이미 이 폴더에 있습니다." });
        continue;
      }
      judge.push({ row, work, item });
    }

    // Folder votes from the nearest filed papers (local embeddings; skipped while Ollama is off).
    this.progress("임베딩으로 비슷한 논문의 폴더를 찾고 있습니다.");
    const filedWork = new Map<string, string>();
    for (const row of library) {
      const leaf = leafOf.get(row.folder.normalize("NFC"));
      if (leaf && row.work_id && row.status !== "auxiliary" && !filedWork.has(row.work_id)) filedWork.set(row.work_id, leaf);
    }
    let semantic = 0;
    for (const { work, item } of judge) {
      signal.throwIfAborted();
      const source = await this.queries.workVector(work, AbortSignal.any([signal, AbortSignal.timeout(30000)])).catch(() => null);
      const key = this.shelf.currentModelKey();
      if (!source || !key) continue;
      this.shelf.vectors.ensure(key);
      const hits = this.shelf.vectors.search(source.vector, NEIGHBOURS, (id) => id !== work.id && filedWork.has(id));
      item.votes = tally(hits.map((h) => ({ path: filedWork.get(h.id)!, score: h.score })));
      if (item.votes.length) semantic++;
    }

    const failed = await this.decide(taxonomy, judge, signal);
    const movable = items.filter((i) => i.target && i.target !== i.folder).length;
    const notes = [
      waiting.length ? `색인 대기 ${waiting.length}편` : "",
      judge.length && !semantic ? "Ollama 꺼짐 · 임베딩 후보 없이 AI만 판정" : "",
      failed ? `AI 판정 실패 ${failed}편 · 임베딩 1위만 표시` : "",
    ].filter(Boolean);
    this.save({
      job: job("ready", `${items.length}편 제안 · 옮길 논문 ${movable}편${notes.length ? ` · ${notes.join(" · ")}` : ""}`),
      createdAt: now(),
      taxonomy: taxonomy.source,
      leaves: taxonomy.leaves.map(({ path, domain, name, def }) => ({ path, domain, name, def })),
      items,
      waiting,
      ledger,
      covered: inbox.map((r) => r.id),
    });
  }

  /** AI decisions in budget-sized batches; returns how many papers fell back to the vote. */
  private async decide(taxonomy: Taxonomy, judge: { row: Row; work: Work; item: ShelfSortItem }[], signal: AbortSignal) {
    if (!judge.length) return 0;
    const config = { ...DEFAULT_AI, ...this.db.pref<AIConfig>("ai") };
    const number = new Map(taxonomy.leaves.map((l, i) => [l.path, i + 1]));
    const fixed = { policy: taxonomy.policy, leaves: taxonomy.leaves.map((l, i) => ({ leaf: i + 1, path: l.path, ...(l.def ? { def: l.def } : {}) })) };
    const ruleOf = (leaf: Leaf) => ({ leaf: number.get(leaf.path)!, include: leaf.incl, exclude: leaf.excl });
    const ruled = (leaf: Leaf) => leaf.incl.length + leaf.excl.length > 0;
    const leafByPath = new Map(taxonomy.leaves.map((l) => [l.path, l]));
    const paper = ({ row, work, item }: (typeof judge)[number]) => {
      const info = parseInfo(row);
      return {
        title: item.title.slice(0, 400),
        year: item.year,
        ...(work.venue ? { venue: work.venue.slice(0, 200) } : {}),
        text: (work.abstract || info.abstract || info.page1 || "").replace(/\s+/g, " ").trim().slice(0, TEXT_CHARS),
        candidates: item.votes.map((v) => ({ leaf: number.get(v.path)!, share: v.share })),
      };
    };
    const rulesFor = (entry: (typeof judge)[number]) =>
      entry.item.votes.map((v) => leafByPath.get(v.path)!).filter(ruled);
    const payload = (batch: typeof judge) => {
      const rules = [...new Set(batch.flatMap(rulesFor))].map(ruleOf);
      return { ...fixed, rules, papers: batch.map((entry, index) => ({ paper: index, ...paper(entry) })) };
    };
    // AIProvider budgets each call by UTF-8 bytes of data + instruction + schema + 2,000.
    const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
    const base = bytes(payload([])) + Buffer.byteLength(INSTRUCTION) + bytes(outputSchema) + 2000;
    // Output stays small enough for API max_output_tokens: about 110 tokens per Korean decision.
    const maxBatch = Math.max(1, Math.min(MAX_BATCH, Math.floor((config.aiMaxOutputTokens - 300) / 110)));
    const cost = (entry: (typeof judge)[number], index: number, seen: Set<Leaf>) =>
      bytes({ paper: index, ...paper(entry) }) + 1 + rulesFor(entry).filter((l) => !seen.has(l)).reduce((sum, l) => sum + bytes(ruleOf(l)) + 1, 0);
    const batches: (typeof judge)[] = [];
    let current: typeof judge = [], size = base, seen = new Set<Leaf>();
    for (const entry of judge) {
      let add = cost(entry, current.length, seen);
      if (current.length && (current.length >= maxBatch || size + add > config.aiMaxInputTokens)) {
        batches.push(current);
        current = [];
        size = base;
        seen = new Set();
        add = cost(entry, 0, seen);
      }
      if (size + add > config.aiMaxInputTokens)
        throw new AppError("BUDGET", `수신함 정리에 필요한 AI 입력 예산이 부족합니다 (분류 기준과 논문 한 편에 약 ${Math.ceil((size + add) / 1000)}KB). 설정의 AI 입력 상한을 늘리세요.`);
      current.push(entry);
      size += add;
      rulesFor(entry).forEach((l) => seen.add(l));
    }
    if (current.length) batches.push(current);

    let failed = 0;
    let stop = "";
    for (const [n, batch] of batches.entries()) {
      signal.throwIfAborted();
      this.progress(`AI 판정 중 · ${n + 1}/${batches.length} 묶음 (${judge.length}편)`, n, batches.length);
      const decisions = new Map<number, Decision>();
      if (!stop) {
        // A malformed answer gets one fresh attempt; provider errors (quota, login, budget) stop further calls.
        for (let attempt = 0; attempt < 2 && decisions.size < batch.length; attempt++) {
          try {
            const raw = await this.ai.structured(this.run(batch.length), "shelf_sort", outputSchema, INSTRUCTION, payload(batch), AbortSignal.any([signal, AbortSignal.timeout(240000)]), false);
            const next = readDecisions(raw, batch.length, taxonomy.leaves.length);
            for (const [index, decision] of next) if (!decisions.has(index)) decisions.set(index, decision);
          } catch (error) {
            signal.throwIfAborted();
            if (!(error instanceof AppError && error.code === "AI_FORMAT")) {
              stop = error instanceof Error ? error.message : "AI 요청이 실패했습니다.";
              break;
            }
          }
        }
      }
      batch.forEach(({ item }, index) => {
        const decision = decisions.get(index);
        if (!decision) {
          failed++;
          patch(item, { source: "embedding", target: item.votes[0]?.path ?? null, reason: stop ? `AI 판정 실패: ${stop}` : "AI가 이 논문을 판정하지 않았습니다." });
          return;
        }
        const leaf = decision.leaf ? taxonomy.leaves[decision.leaf - 1] : null;
        const target = leaf && decision.confidence !== "low" ? leaf.path : SHELF_UNCATEGORIZED;
        patch(item, {
          source: "ai", confidence: decision.confidence, reason: decision.reason.slice(0, 200), target,
          agree: target !== SHELF_UNCATEGORIZED && item.votes.length ? item.votes[0].path === target : null,
        });
      });
    }
    return failed;
  }

  /** Each batch is its own budget run, so one large inbox never exhausts a single run's allowance. */
  private run(count: number, query = "서고 수신함 정리"): Run {
    return {
      id: randomUUID(), projectId: "shelf", mode: "ai", query, seedProfileId: null,
      inputIds: [], filters: DEFAULT_FILTERS, status: "running", createdAt: now(), updatedAt: now(),
      calls: 0, maxCalls: 1, maxCandidates: count, total: count, count, message: "", tasks: [], rankingVersion: "shelf-sort-1",
    };
  }

  /**
   * Move approved inbox PDFs. Names never change; a taken name gets " (2)" as in
   * intake.py. With `_system` present every move is logged before it happens and
   * index.json is rebuilt, so intake.py and the app can keep taking turns.
   * `create` adds the new leaves some items go to before anything moves.
   */
  async apply(requested: { fileId: string; target: string }[], create: ShelfNewLeaf[] = []): Promise<ShelfSortResult> {
    return summary(await this.move(requested, {
      from: (folder) => isInboxFolder(folder) || isUncategorizedFolder(folder),
      outside: "이미 수신함 밖에 있습니다.",
      changed: "파일이 바뀌었습니다. 제안을 다시 만드세요.",
      special: true,
      create,
    }));
  }

  /**
   * File papers from 미분류 (`_uncategorized`) into a leaf the user picked, with no AI
   * decision: each paper's copies there move. `create` makes that leaf first.
   */
  async fileInto(input: { workIds: string[]; target?: string; create?: ShelfNewLeaf }): Promise<ShelfSortResult> {
    const root = this.shelf.root();
    if (!root || !this.shelf.config()) throw new AppError("SHELF_CONFIG", "서고를 먼저 연결하세요.");
    const target = input.create ? leafPath(input.create) : input.target;
    if (!target) throw new AppError("INVALID", "옮길 폴더를 고르세요.");
    const rows = this.db.db.prepare(
      "SELECT f.id,f.work_id,f.rel_path,fo.rel_path AS folder FROM shelf_files f JOIN shelf_folders fo ON fo.id=f.folder_id WHERE f.root_id=? AND f.work_id IN (SELECT value FROM json_each(?)) AND f.status NOT IN ('missing','hidden') ORDER BY f.rel_path",
    ).all(root.id, JSON.stringify(input.workIds)) as { id: string; work_id: string; rel_path: string; folder: string }[];
    const parked = rows.filter((r) => isUncategorizedFolder(r.folder));
    // Papers filed or still in the inbox are not this action's to move.
    const elsewhere = [...new Set(input.workIds)].filter((id) => !parked.some((r) => r.work_id === id)).map((id) => ({
      relPath: rows.find((r) => r.work_id === id)?.rel_path || this.titleOf(id),
      reason: "미분류에 없는 논문입니다.",
    }));
    if (!parked.length) return { moved: 0, uncategorized: 0, duplicated: 0, skipped: elsewhere, ledger: false };
    const result = summary(await this.move(parked.map((r) => ({ fileId: r.id, target })), {
      from: isUncategorizedFolder,
      outside: "미분류에 없는 파일입니다.",
      changed: "파일이 바뀌었습니다. 서고를 다시 스캔한 뒤 옮기세요.",
      special: false,
      create: input.create ? [input.create] : [],
    }));
    result.skipped.unshift(...elsewhere);
    return result;
  }
  private titleOf(workId: string) {
    try {
      return this.db.get(workId).title;
    } catch {
      return workId;
    }
  }

  /** Destinations for filing by hand, with leaves whose folder is gone from disk marked. */
  async leaves(): Promise<ShelfLeafList> {
    const root = this.shelf.root();
    if (!root || !this.shelf.config()) throw new AppError("SHELF_CONFIG", "서고를 먼저 연결하세요.");
    if (!(await rootOnline(root.path))) throw new AppError("SHELF_OFFLINE", "서고 오프라인 · NAS를 연결한 뒤 다시 여세요.");
    const taxonomy = await loadTaxonomy(root.path, this.folders(root.id));
    const domains: ShelfLeafList["domains"] = [];
    for (const name of taxonomy.domains) {
      const dir = name ? await findDir(root.path, name) : "";
      const entries = dir === null ? [] : await readdir(dir ? join(root.path, dir) : root.path, { withFileTypes: true }).catch(() => []);
      const present = new Set(entries.filter((e) => e.isDirectory()).map((e) => e.name.normalize("NFC")));
      domains.push({
        name,
        leaves: taxonomy.leaves.filter((l) => l.domain === name)
          .map(({ path, domain, name: leaf, def, incl, excl }) => ({ path, domain, name: leaf, def, incl, excl, missing: !present.has(leaf.normalize("NFC")) })),
      });
    }
    return { taxonomy: taxonomy.source, domains };
  }

  /** A one-line definition draft for a leaf the user is naming, from the papers about to go there. */
  async draftDefinition(input: { workIds: string[]; fileIds: string[]; domain: string; name: string }): Promise<{ def: string }> {
    if (!{ ...DEFAULT_AI, ...this.db.pref<AIConfig>("ai") }.aiEnabled)
      throw new AppError("AI_DISABLED", "설정에서 AI 연결을 선택하고 AI 추천·분류를 활성화하세요.");
    const workIds = [...new Set([...input.fileIds.map((id) => this.shelf.file(id)?.work_id), ...input.workIds].filter((id): id is string => !!id))];
    const papers = workIds.slice(0, DRAFT_PAPERS).flatMap((id) => {
      let work: Work;
      try {
        work = this.db.get(id);
      } catch {
        return [];
      }
      const file = this.db.db.prepare("SELECT info FROM shelf_files WHERE work_id=? AND status NOT IN ('missing','hidden') ORDER BY rel_path LIMIT 1").get(id) as Pick<FileRow, "info"> | null;
      const info = file ? parseInfo(file) : {};
      return [{ title: work.title.slice(0, 400), text: (work.abstract || info.abstract || info.page1 || "").replace(/\s+/g, " ").trim().slice(0, DRAFT_CHARS) }];
    });
    if (!papers.length) throw new AppError("INVALID", "정의 초안에 쓸 논문이 없습니다.");
    // Sibling definitions set the style; an offline shelf just goes without them.
    const root = this.shelf.root();
    const taxonomy = root && (await rootOnline(root.path)) ? await loadTaxonomy(root.path, this.folders(root.id)).catch(() => null) : null;
    const siblings = (taxonomy?.leaves || []).filter((l) => l.domain === input.domain).map((l) => ({ name: l.name, ...(l.def ? { def: l.def } : {}) }));
    const raw = await this.ai.structured(this.run(1, "서고 새 폴더 정의"), "shelf_leaf_definition", draftOutput, DRAFT_INSTRUCTION,
      { domain: input.domain, name: input.name, siblings, papers }, AbortSignal.timeout(120000), false);
    const parsed = draftSchema.safeParse(raw);
    if (!parsed.success) throw new AppError("AI_FORMAT", "AI 응답 형식이 올바르지 않습니다. 다시 시도하세요.");
    return { def: parsed.data.def.replace(/\s+/g, " ").trim().slice(0, 300) };
  }

  /**
   * Check the leaves the user named, all before any is made, so a refused name never
   * stops the indexer. A folder already on disk under exactly that name joins as it is.
   */
  private async planLeaves(rootPath: string, taxonomy: Taxonomy, create: ShelfNewLeaf[]) {
    const added: PlannedLeaf[] = [];
    for (const input of create) {
      const leaf = { ...input, def: input.def.replace(/\s+/g, " ").trim() };
      const where = leaf.domain || "서고 최상위";
      if (!taxonomy.domains.includes(leaf.domain))
        throw new AppError("SHELF_LEAF", taxonomy.source === "file" ? `_system/taxonomy.json에 없는 도메인입니다: ${where}` : `새 폴더를 둘 수 없는 위치입니다: ${where}`);
      const parent = leaf.domain ? await findDir(rootPath, leaf.domain) : "";
      if (parent === null) throw new AppError("SHELF_LEAF", `도메인 폴더가 서고에 없습니다: ${where}. 손으로 이름을 바꿨거나 지웠다면 _system/taxonomy.json도 고치세요.`);
      const entries = await readdir(parent ? join(rootPath, parent) : rootPath, { withFileTypes: true });
      // With taxonomy.json its leaves are the domain's folders; without it, the folders on disk are.
      const siblings = taxonomy.source === "file" ? taxonomy.leaves.filter((l) => l.domain === leaf.domain).map((l) => l.name) : entries.filter((e) => e.isDirectory()).map((e) => e.name);
      const problem = leafNameProblem(leaf.name, [...siblings, ...added.filter((a) => a.domain === leaf.domain).map((a) => a.name)]);
      if (problem) throw new AppError("SHELF_LEAF", `${leafPath(leaf)}: ${problem}`);
      const existing = entries.find((e) => folderKey(e.name) === folderKey(leaf.name));
      if (existing && !existing.isDirectory()) throw new AppError("SHELF_LEAF", `${leafPath(leaf)}: 같은 이름의 파일이 이미 있습니다.`);
      if (existing && existing.name.normalize("NFC") !== leaf.name.normalize("NFC"))
        throw new AppError("SHELF_LEAF", `${leafPath(leaf)}: 대소문자만 다른 폴더(${existing.name})가 서고에 이미 있습니다. 그 이름을 그대로 쓰거나 다른 이름을 쓰세요.`);
      const name = existing?.name ?? leaf.name;
      added.push({ ...leaf, path: leafPath(leaf), dir: parent ? `${parent}/${name}` : name, exists: !!existing });
    }
    return added;
  }
  /**
   * Make planned leaves: the folder first, then (with `_system/taxonomy.json`) the
   * entry `intake.py addleaf` writes, read fresh and replaced atomically.
   */
  private async makeLeaves(rootPath: string, taxonomy: Taxonomy, planned: PlannedLeaf[], edits: ShelfLeafEdit[] = []): Promise<TaxonomyChange | null> {
    if (!planned.length && !edits.length) return null;
    const text = taxonomy.source === "file" ? await taxonomyWith(rootPath, planned, edits) : null;
    for (const leaf of planned) if (!leaf.exists) await mkdir(join(rootPath, leaf.dir));
    if (text === null) return null;
    const before = await readFile(join(rootPath, "_system", "taxonomy.json"), "utf8");
    await writeTaxonomy(rootPath, text);
    return { before, after: text };
  }

  /**
   * The one path every move takes. Destinations are taxonomy leaves (and, for the
   * inbox sort, `_uncategorized` and `_duplicated`); a leaf whose folder is gone is
   * refused, never recreated, unless `create` made it in this call. `files` lists
   * what moved and `taxonomy` the rules written, so 재분류 can take both back.
   */
  async move(requested: { fileId: string; target: string }[], options: MoveOptions): Promise<ShelfSortResult & { files: MovedFile[]; taxonomy: TaxonomyChange | null }> {
    if (this.active) throw new AppError("BUSY", "제안을 만드는 중에는 파일을 옮길 수 없습니다.");
    if (this.reclassifying()) throw new AppError("BUSY", "재분류 후보를 찾는 중에는 파일을 옮길 수 없습니다.");
    // Only the move that set the flag clears it: a second request must not free a move still running.
    if (this.applying) throw new AppError("BUSY", "파일을 옮기는 중입니다. 끝난 뒤 다시 시도하세요.");
    this.applying = true;
    try {
    const root = this.shelf.root(), config = this.shelf.config();
    if (!root || !config) throw new AppError("SHELF_CONFIG", "서고를 먼저 연결하세요.");
    if (!(await rootOnline(root.path))) throw new AppError("SHELF_OFFLINE", "서고 오프라인 · NAS를 연결한 뒤 옮기세요.");
    const folders = this.folders(root.id);
    const taxonomy = await loadTaxonomy(root.path, folders);
    const leaves = new Set(taxonomy.leaves.map((l) => l.path));
    const special = new Set(options.special ? [SHELF_UNCATEGORIZED, SHELF_DUPLICATED] : []);
    // Reuse an existing folder's on-disk spelling (SMB names may be NFD).
    const onDisk = new Map(folders.map((f) => [f.normalize("NFC"), f]));
    const excluded = new Set(config.exclude.map((name) => name.normalize("NFC")));
    const ledger = await isDir(join(root.path, "_system"));
    const moveLog = join(root.path, "_system", "move_log.jsonl");
    const added = await this.planLeaves(root.path, taxonomy, options.create);
    return await this.shelf.hold(async () => {
      const result: ShelfSortResult = { moved: 0, uncategorized: 0, duplicated: 0, skipped: [], ledger };
      const files: MovedFile[] = [];
      const written = await this.makeLeaves(root.path, taxonomy, added, options.edits);
      if (added.length) result.created = added.map((l) => l.path);
      const dirs = new Map<string, string | null>(added.map((l) => [l.path, l.dir]));
      for (const leaf of added) leaves.add(leaf.path);
      const leafDir = async (target: string) => {
        if (!dirs.has(target)) dirs.set(target, await findDir(root.path, target));
        return dirs.get(target)!;
      };
      const names = new Map<string, Set<string>>();
      const namesIn = async (dir: string) => {
        if (!names.has(dir)) names.set(dir, new Set((await readdir(join(root.path, dir))).filter((n) => !n.startsWith(".") && n.toLowerCase().endsWith(".pdf")).map(shelfNameKey)));
        return names.get(dir)!;
      };
      const filed: string[] = [], parked: string[] = [], done = new Set<string>();
      for (const { fileId, target } of requested) {
        const row = this.shelf.file(fileId);
        const skip = (reason: string) => result.skipped.push({ relPath: row?.rel_path || fileId, reason });
        if (!row || row.root_id !== root.id || row.status === "missing") { skip("서고에서 찾을 수 없습니다."); continue; }
        const from = parentRel(row.rel_path) ?? "";
        if (!options.from(from, fileId)) { skip(options.outside); continue; }
        if (!options.back && !leaves.has(target) && !special.has(target)) { skip("분류 기준에 없는 폴더입니다."); continue; }
        const dir = special.has(target) ? onDisk.get(target.normalize("NFC")) ?? target : target ? await leafDir(target) : "";
        if (dir === null) {
          skip(options.back ? `원래 폴더가 서고에 없습니다: ${target}` : taxonomy.source === "file" ? "폴더가 서고에 없습니다. 손으로 이름을 바꿨거나 지웠다면 _system/taxonomy.json도 고치세요." : "폴더가 서고에 없습니다. 서고를 다시 스캔하세요.");
          continue;
        }
        if (dir === from) { done.add(fileId); continue; }
        const src = join(root.path, row.rel_path);
        const before = await lstat(src).catch(() => null);
        if (!before?.isFile()) { skip("파일이 없습니다. 서고를 다시 스캔하세요."); continue; }
        if (before.size !== row.size) { skip(options.changed); continue; }
        if (special.has(target)) await mkdir(join(root.path, dir), { recursive: true });
        if (options.refuseCopies && (await namesIn(dir)).has(shelfNameKey(basename(row.rel_path)))) {
          skip("같은 이름의 논문이 이미 그 폴더에 있습니다.");
          continue;
        }
        const name = await freeName(join(root.path, dir), basename(row.rel_path));
        const rel = dir ? `${dir}/${name}` : name;
        const entry = { id: -100, src: row.rel_path, dst: rel, st: "moving", ts: localStamp(), by: "ResearchBunny" };
        if (ledger) await appendFile(moveLog, pyJson(entry) + "\n");
        try {
          await rename(src, join(root.path, rel));
        } catch (error) {
          if (ledger) await appendFile(moveLog, pyJson({ ...entry, st: "failed", ts: localStamp() }) + "\n").catch(() => {});
          skip(`옮기지 못했습니다 (${(error as NodeJS.ErrnoException).code || "unknown"}).`);
          continue;
        }
        done.add(fileId);
        names.get(dir)?.add(shelfNameKey(name));
        files.push({ fileId, from, to: rel, size: row.size });
        try {
          if (dir.split("/").some((part) => excluded.has(part.normalize("NFC")))) this.shelf.release(row.id, join(root.path, rel));
          else this.shelf.relocate(row.id, rel, Math.trunc((await stat(join(root.path, rel)).catch(() => before)).mtimeMs));
        } catch {
          // The file is in its folder; the next scan finds it there. The rest of the batch still moves.
          skip("옮겼지만 색인에 기록하지 못했습니다. 서고를 다시 스캔하면 반영됩니다.");
        }
        if (target === SHELF_UNCATEGORIZED) result.uncategorized++;
        else if (target === SHELF_DUPLICATED) result.duplicated++;
        else result.moved++;
        (target === SHELF_UNCATEGORIZED || target === SHELF_DUPLICATED ? parked : filed).push(rel);
      }
      const edits = written ? options.edits ?? [] : [];
      if (ledger && filed.length + parked.length + added.length + edits.length) {
        const stamp = localStamp(new Date(), true);
        await mkdir(join(root.path, "_system", "logs"), { recursive: true });
        // A leaf the app added gets its own block, the way a person would note an addleaf.
        await appendFile(join(root.path, "_system", "logs", `intake-${localStamp().slice(0, 10)}.md`),
          (added.length ? `\n## addleaf ${stamp} · ResearchBunny\n${added.map((l) => `- ${l.path}${l.def ? ` — ${l.def}` : ""}\n`).join("")}` : "") +
          (edits.length ? `\n## taxonomy ${stamp} · ResearchBunny\n${edits.map((e) => `- ${e.path}: def, incl, excl\n`).join("")}` : "") +
          (filed.length + parked.length ? `\n## ${options.heading ?? "run"} ${stamp} · ResearchBunny\n${filed.map((r) => `- ${r}\n`).join("")}${parked.map((r) => `- (uncategorized) ${r}\n`).join("")}` : ""));
        if (filed.length + parked.length) await writeIndex(root.path);
      }
      // The saved job describes what is left to review, never a past move: that is the caller's result.
      // A proposal with nothing left to move is finished, so the next visit starts from today's inbox.
      const state = this.state();
      const items = state.items.filter((i) => !done.has(i.fileId));
      const left = items.filter((i) => i.target && i.target !== i.folder).length;
      if (!left) this.save(emptyState());
      else this.save({
        ...state,
        items,
        // Leaves made here become choices for the rest of the proposal.
        leaves: [...state.leaves, ...added.filter((a) => !state.leaves.some((l) => l.path === a.path)).map(({ path, domain, name, def }) => ({ path, domain, name, def }))],
        job: state.job.status === "ready" ? job("ready", `남은 제안 ${items.length}편 · 옮길 논문 ${left}편`) : state.job,
      });
      return { ...result, files, taxonomy: written };
    });
    } finally {
      this.applying = false;
    }
  }

  /**
   * Put back files an earlier move took out of the index, such as a preprint PDF in
   * `_duplicated`. `commit` records them with indexing still stopped, so a walk never
   * meets a file the library does not know yet. Files no longer there are left out.
   */
  async restore(files: { path: string; folder: string }[], heading: string, commit: (placed: Map<string, { relPath: string; mtime: number }>) => void) {
    if (this.busy() || this.reclassifying()) throw new AppError("BUSY", "서고 파일을 옮기거나 제안을 만드는 중입니다. 끝난 뒤 다시 시도하세요.");
    this.applying = true;
    try {
      const root = await this.shelf.writableRoot();
      const ledger = await isDir(join(root.path, "_system"));
      const moveLog = join(root.path, "_system", "move_log.jsonl");
      await this.shelf.hold(async () => {
        const placed = new Map<string, { relPath: string; mtime: number }>();
        for (const { path, folder } of files) {
          const dir = folder ? await findDir(root.path, folder) : "";
          if (dir === null || !(await exists(join(root.path, path)))) continue;
          const name = await freeName(join(root.path, dir), basename(path));
          const rel = dir ? `${dir}/${name}` : name;
          const entry = { id: -100, src: path, dst: rel, st: "moving", ts: localStamp(), by: "ResearchBunny" };
          if (ledger) await appendFile(moveLog, pyJson(entry) + "\n");
          try {
            await rename(join(root.path, path), join(root.path, rel));
          } catch {
            if (ledger) await appendFile(moveLog, pyJson({ ...entry, st: "failed", ts: localStamp() }) + "\n").catch(() => {});
            continue;
          }
          placed.set(path, { relPath: rel, mtime: Math.trunc((await stat(join(root.path, rel))).mtimeMs) });
        }
        commit(placed);
        if (ledger && placed.size) {
          await mkdir(join(root.path, "_system", "logs"), { recursive: true });
          await appendFile(join(root.path, "_system", "logs", `intake-${localStamp().slice(0, 10)}.md`),
            `\n## ${heading} ${localStamp(new Date(), true)} · ResearchBunny\n${[...placed.values()].map((p) => `- ${p.relPath}\n`).join("")}`);
          await writeIndex(root.path);
        }
      });
    } finally {
      this.applying = false;
    }
  }
}
