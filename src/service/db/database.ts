import Database from "./sqlite";
import { mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type {
  Work,
  WorkView,
  Project,
  ProjectStats,
  Collection,
  SeedProfile,
  Run,
  Evidence,
  LibraryState,
  Filters,
  InferredLink,
  ListResult,
  Attachment,
  ShelfMembership,
} from "../../shared/types";
import { AppError, defaultState, now } from "../../shared/types";
import {
  normalizeDoi,
  pmidOf,
  normalizeOpenAlex,
  titleSimilarity,
  conditionReasons,
  viewReasons,
  filterConditions,
  similarityEdges,
  wordMatcher,
  citekeyFor,
  relatedness,
} from "../../shared/domain";
import type { ShelfSearchResult } from "../../shared/shelf";
import { isPreprintRecord, preprintOrigin } from "../../shared/published";
import { citationWarnings, couplingLinks, graphNodeIds, semanticLinks } from "../../shared/graph";
import { fromBlob } from "../shelf/vectors";
import { ScreeningStore } from "../screening/store";

const SCHEMA = 3;
const ROOT_FOLDER_LABEL: Record<string, string> = { "": "수신함" };
export class Library {
  db: Database;
  /** Screening judgments and paper characters shown on list rows. */
  private screening?: ScreeningStore;
  /** Title/year hints for search results that match an unresolved shelf file. */
  shelfHints?: (works: Work[]) => Map<string, ShelfMembership>;
  /** 초기 관심 scores of the last few lists, kept while their papers and the 초기 관심 stay the same. */
  private interestScores = new Map<string, { key: string; scores: ReturnType<typeof relatedness> }>();
  /** Inferred graph links of the last few graphs: a graph refetches the same scope on every filter or view change. */
  private linkCache = new Map<string, { links: InferredLink[]; skipped: InferredLink["kind"][] }>();
  constructor(public root: string) {
    mkdirSync(root, { recursive: true });
    mkdirSync(join(root, "attachments"), { recursive: true });
    this.db = new Database(join(root, "library.sqlite"));
    const version = this.db.pragma("user_version", { simple: true }) as number;
    if (version > SCHEMA) {
      this.db.close();
      throw new AppError(
        "NEWER_SCHEMA",
        "이 라이브러리는 더 새로운 앱에서 만들어졌습니다.",
      );
    }
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.db.pragma("synchronous = FULL");
    this.db.pragma("busy_timeout = 5000");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS works(id TEXT PRIMARY KEY,data TEXT NOT NULL,citekey TEXT UNIQUE NOT NULL);
      CREATE TABLE IF NOT EXISTS identifiers(provider TEXT NOT NULL,value TEXT NOT NULL,work_id TEXT NOT NULL REFERENCES works(id),PRIMARY KEY(provider,value));
      CREATE TABLE IF NOT EXISTS metadata_snapshots(id TEXT PRIMARY KEY,work_id TEXT REFERENCES works(id),source TEXT,data TEXT,created_at TEXT);
      CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY,name TEXT NOT NULL,question TEXT NOT NULL,created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS project_works(project_id TEXT REFERENCES projects(id),work_id TEXT REFERENCES works(id),state TEXT NOT NULL,PRIMARY KEY(project_id,work_id));
      CREATE TABLE IF NOT EXISTS collections(id TEXT PRIMARY KEY,project_id TEXT REFERENCES projects(id),name TEXT NOT NULL,parent_id TEXT REFERENCES collections(id));
      CREATE TABLE IF NOT EXISTS collection_works(collection_id TEXT REFERENCES collections(id),work_id TEXT REFERENCES works(id),PRIMARY KEY(collection_id,work_id));
      CREATE TABLE IF NOT EXISTS archive_topics(id TEXT PRIMARY KEY,project_id TEXT NOT NULL REFERENCES projects(id),name TEXT NOT NULL,description TEXT NOT NULL,position INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS archive_topic_works(project_id TEXT NOT NULL,work_id TEXT NOT NULL,topic_id TEXT NOT NULL REFERENCES archive_topics(id) ON DELETE CASCADE,PRIMARY KEY(project_id,work_id),FOREIGN KEY(project_id,work_id) REFERENCES project_works(project_id,work_id) ON DELETE CASCADE);
      CREATE TABLE IF NOT EXISTS seed_profiles(id TEXT PRIMARY KEY,project_id TEXT REFERENCES projects(id),version INTEGER,data TEXT NOT NULL,UNIQUE(project_id,version));
      CREATE TABLE IF NOT EXISTS citations(citing_id TEXT REFERENCES works(id),cited_external TEXT NOT NULL,PRIMARY KEY(citing_id,cited_external));
      CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY,project_id TEXT REFERENCES projects(id),data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS candidates(run_id TEXT REFERENCES runs(id),work_id TEXT REFERENCES works(id),evidence TEXT NOT NULL,rank REAL NOT NULL DEFAULT 0,PRIMARY KEY(run_id,work_id));
      CREATE TABLE IF NOT EXISTS attachments(id TEXT PRIMARY KEY,work_id TEXT REFERENCES works(id),data TEXT NOT NULL,UNIQUE(work_id,data));
      CREATE TABLE IF NOT EXISTS cache(key TEXT PRIMARY KEY,data TEXT NOT NULL,expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS preferences(key TEXT PRIMARY KEY,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS changes(id INTEGER PRIMARY KEY AUTOINCREMENT,project_id TEXT,kind TEXT,data TEXT,created_at TEXT);
      CREATE TABLE IF NOT EXISTS import_items(id TEXT PRIMARY KEY,run_id TEXT,name TEXT,status TEXT,message TEXT,work_id TEXT);
      CREATE TABLE IF NOT EXISTS export_records(id TEXT PRIMARY KEY,data TEXT,created_at TEXT);
      CREATE TABLE IF NOT EXISTS provider_usage(id INTEGER PRIMARY KEY AUTOINCREMENT,provider TEXT,run_id TEXT,input_tokens INTEGER,output_tokens INTEGER,created_at TEXT);
      CREATE TABLE IF NOT EXISTS merge_history(id INTEGER PRIMARY KEY,data TEXT,revision INTEGER);
      CREATE INDEX IF NOT EXISTS idx_project_work ON project_works(project_id);
      CREATE INDEX IF NOT EXISTS idx_candidates_rank ON candidates(run_id,rank DESC);
      CREATE INDEX IF NOT EXISTS idx_citations_target ON citations(cited_external);
      CREATE INDEX IF NOT EXISTS idx_attachments_work ON attachments(work_id);
      CREATE TABLE IF NOT EXISTS chat_threads(id TEXT PRIMARY KEY,project_id TEXT NOT NULL,work_id TEXT NOT NULL,context_key TEXT NOT NULL,updated_at TEXT NOT NULL,data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_chat_scope ON chat_threads(project_id,work_id,context_key,updated_at);
      CREATE TABLE IF NOT EXISTS chat_contexts(thread_id TEXT NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,message_id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(thread_id,message_id));
      CREATE TABLE IF NOT EXISTS chat_heads(scope TEXT PRIMARY KEY,thread_id TEXT NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE);
      CREATE TABLE IF NOT EXISTS shelf_roots(id TEXT PRIMARY KEY,path TEXT NOT NULL UNIQUE,name TEXT NOT NULL,exclude TEXT NOT NULL,created_at TEXT NOT NULL,last_scan_at TEXT);
      CREATE TABLE IF NOT EXISTS shelf_folders(id TEXT PRIMARY KEY,root_id TEXT NOT NULL REFERENCES shelf_roots(id) ON DELETE CASCADE,rel_path TEXT NOT NULL,parent_id TEXT,name TEXT NOT NULL,present INTEGER NOT NULL DEFAULT 1,UNIQUE(root_id,rel_path));
      CREATE TABLE IF NOT EXISTS shelf_files(id TEXT PRIMARY KEY,root_id TEXT NOT NULL REFERENCES shelf_roots(id) ON DELETE CASCADE,folder_id TEXT NOT NULL REFERENCES shelf_folders(id),rel_path TEXT NOT NULL,size INTEGER NOT NULL,mtime INTEGER NOT NULL,hash TEXT,hashed_size INTEGER,hashed_mtime INTEGER,work_id TEXT REFERENCES works(id),attachment_id TEXT,stage TEXT NOT NULL,status TEXT NOT NULL,info TEXT NOT NULL,seen_at TEXT NOT NULL,missing_since TEXT,UNIQUE(root_id,rel_path));
      CREATE INDEX IF NOT EXISTS idx_shelf_files_folder ON shelf_files(folder_id);
      CREATE INDEX IF NOT EXISTS idx_shelf_files_hash ON shelf_files(hash);
      CREATE INDEX IF NOT EXISTS idx_shelf_files_work ON shelf_files(work_id);
      CREATE INDEX IF NOT EXISTS idx_shelf_files_stage ON shelf_files(stage,status);
      -- Attachments made from a shelf file (its own and project links) follow moves and folder changes.
      CREATE INDEX IF NOT EXISTS idx_attachments_shelf ON attachments(json_extract(data,'$.shelfFileId'));
      CREATE INDEX IF NOT EXISTS idx_attachments_hash ON attachments(json_extract(data,'$.hash'));
      -- Removing shelf works checks every table that references works(id); without these, each delete scans them.
      CREATE INDEX IF NOT EXISTS idx_identifiers_work ON identifiers(work_id);
      CREATE INDEX IF NOT EXISTS idx_snapshots_work ON metadata_snapshots(work_id);
      CREATE INDEX IF NOT EXISTS idx_candidates_work ON candidates(work_id);
      CREATE INDEX IF NOT EXISTS idx_project_works_work ON project_works(work_id);
      CREATE INDEX IF NOT EXISTS idx_collection_works_work ON collection_works(work_id);
      CREATE TABLE IF NOT EXISTS work_embeddings(work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,model TEXT NOT NULL,prompt TEXT NOT NULL,basis TEXT NOT NULL,text_hash TEXT NOT NULL,dim INTEGER NOT NULL,vector BLOB NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(work_id,model));
      CREATE TABLE IF NOT EXISTS embedding_cache(key TEXT PRIMARY KEY,model TEXT NOT NULL,vector BLOB NOT NULL,used_at TEXT NOT NULL);
      CREATE VIRTUAL TABLE IF NOT EXISTS shelf_fts USING fts5(work_id UNINDEXED,title,authors,abstract,venue,tokenize='unicode61 remove_diacritics 2');
      -- A side table instead of a projects column, so older apps still read and create projects.
      CREATE TABLE IF NOT EXISTS project_opens(project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,opened_at TEXT NOT NULL);
      -- Genealogy reports are side tables too: older apps still open the library and ignore them.
      CREATE TABLE IF NOT EXISTS genealogies(id TEXT PRIMARY KEY,project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS genealogy_papers(genealogy_id TEXT NOT NULL REFERENCES genealogies(id) ON DELETE CASCADE,work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,data TEXT NOT NULL,card TEXT,PRIMARY KEY(genealogy_id,work_id));
      CREATE INDEX IF NOT EXISTS idx_genealogy_papers_work ON genealogy_papers(work_id);
      CREATE TABLE IF NOT EXISTS genealogy_candidates(genealogy_id TEXT NOT NULL REFERENCES genealogies(id) ON DELETE CASCADE,id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(genealogy_id,id));
      CREATE TABLE IF NOT EXISTS genealogy_state(genealogy_id TEXT NOT NULL REFERENCES genealogies(id) ON DELETE CASCADE,key TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(genealogy_id,key));
      -- Extracted reading text, keyed by attachment hash or PMCID, shared by every report.
      CREATE TABLE IF NOT EXISTS genealogy_texts(key TEXT PRIMARY KEY,data TEXT NOT NULL,extracted_at TEXT NOT NULL);
      -- AI screening: a project's criteria, each paper's judgment in it, and each paper's character (one per paper).
      CREATE TABLE IF NOT EXISTS screening_profiles(project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS screenings(project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,data TEXT NOT NULL,PRIMARY KEY(project_id,work_id));
      CREATE INDEX IF NOT EXISTS idx_screenings_work ON screenings(work_id);
      CREATE TABLE IF NOT EXISTS work_characters(work_id TEXT PRIMARY KEY REFERENCES works(id) ON DELETE CASCADE,data TEXT NOT NULL);
      -- Evidence tables: a project's columns and one row of checked cells per paper.
      CREATE TABLE IF NOT EXISTS evidence_tables(project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS evidence_rows(project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,data TEXT NOT NULL,PRIMARY KEY(project_id,work_id));
      CREATE INDEX IF NOT EXISTS idx_evidence_rows_work ON evidence_rows(work_id);
      -- Deep reports. A paper keeps its citation key when its record is merged or deleted, so written text still resolves.
      CREATE TABLE IF NOT EXISTS researches(id TEXT PRIMARY KEY,project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS research_papers(research_id TEXT NOT NULL REFERENCES researches(id) ON DELETE CASCADE,key TEXT NOT NULL,work_id TEXT REFERENCES works(id) ON DELETE SET NULL,data TEXT NOT NULL,PRIMARY KEY(research_id,key));
      CREATE INDEX IF NOT EXISTS idx_research_papers_work ON research_papers(work_id);
      CREATE TABLE IF NOT EXISTS research_state(research_id TEXT NOT NULL REFERENCES researches(id) ON DELETE CASCADE,key TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(research_id,key));
      -- A project's ScholarPen folder, by its name under the shared root; one project per folder.
      CREATE TABLE IF NOT EXISTS project_links(project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,folder TEXT NOT NULL UNIQUE);
      -- Preprints replaced by their published version, each with what undoing it needs.
      CREATE TABLE IF NOT EXISTS published_swaps(id TEXT PRIMARY KEY,work_id TEXT NOT NULL,created_at TEXT NOT NULL,data TEXT NOT NULL);
      PRAGMA user_version=3;
    `);
    if (!this.projects().length) this.createProject("내 연구", "");
    for (const run of this.runs())
      if (["running", "queued"].includes(run.status)) {
        run.status = "interrupted";
        run.message =
          "앱 종료로 중단되었습니다. 저장된 지점에서 재개할 수 있습니다.";
        this.saveRun(run);
      }
  }
  close() {
    this.db.close();
  }
  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }
  touch() {
    this.pref("revision", (this.pref<number>("revision") || 0) + 1);
  }
  pref<T = unknown>(key: string, value?: T): T | undefined {
    if (value !== undefined) {
      this.db
        .prepare("INSERT OR REPLACE INTO preferences VALUES(?,?)")
        .run(key, JSON.stringify(value));
      return value;
    }
    const row = this.db
      .prepare("SELECT data FROM preferences WHERE key=?")
      .get(key) as { data: string } | undefined;
    return row ? JSON.parse(row.data) : undefined;
  }
  /** Most recently opened first; the first project is the one the app opens. */
  projects(): Project[] {
    return this.db
      .prepare(
        // A project not opened since it was made counts as opened then.
        "SELECT p.id,p.name,p.question,p.created_at AS createdAt FROM projects p LEFT JOIN project_opens o ON o.project_id=p.id ORDER BY coalesce(o.opened_at,p.created_at) DESC,p.created_at DESC,p.rowid DESC",
      )
      .all() as Project[];
  }
  project(id: string): Project {
    const p = this.projects().find((x) => x.id === id);
    if (!p) throw new AppError("NOT_FOUND", "프로젝트를 찾을 수 없습니다.");
    return p;
  }
  createProject(name: string, question: string): Project {
    const p = { id: randomUUID(), name, question, createdAt: now() };
    this.db
      .prepare("INSERT INTO projects VALUES(@id,@name,@question,@createdAt)")
      .run(p);
    this.touch();
    return p;
  }
  /** Moves the project to the top of the list; a no-op when it is already there. */
  openProject(id: string) {
    if (this.projects()[0]?.id === id) return;
    this.project(id);
    this.db
      .prepare("INSERT INTO project_opens VALUES(?,?) ON CONFLICT(project_id) DO UPDATE SET opened_at=excluded.opened_at")
      .run(id, now());
  }
  updateProject(id: string, name: string, question?: string): Project {
    this.project(id);
    this.db
      .prepare("UPDATE projects SET name=?,question=coalesce(?,question) WHERE id=?")
      .run(name, question ?? null, id);
    // A later merge undo restores the projects table; it must see this edit.
    this.touch();
    return this.project(id);
  }
  projectStats(): Record<string, ProjectStats> {
    const stats: Record<string, ProjectStats> = Object.fromEntries(
      this.projects().map((p) => [p.id, { archive: 0, entries: 0, collections: 0, runs: 0, chats: 0 }]),
    );
    const add = (sql: string, key: keyof ProjectStats) => {
      for (const row of this.db.prepare(sql).all() as { id: string; n: number }[])
        if (stats[row.id]) stats[row.id][key] = row.n;
    };
    add("SELECT project_id AS id,count(*) AS n FROM project_works GROUP BY project_id", "entries");
    add("SELECT project_id AS id,count(*) AS n FROM project_works WHERE json_extract(state,'$.screening')='included' GROUP BY project_id", "archive");
    add("SELECT project_id AS id,count(*) AS n FROM collections GROUP BY project_id", "collections");
    add("SELECT project_id AS id,count(*) AS n FROM runs GROUP BY project_id", "runs");
    add("SELECT project_id AS id,count(*) AS n FROM chat_threads GROUP BY project_id", "chats");
    return stats;
  }
  collections(projectId: string): Collection[] {
    return this.db
      .prepare(
        `SELECT c.id,c.project_id AS projectId,c.name,c.parent_id AS parentId,(SELECT count(*) FROM collection_works cw JOIN project_works pw ON pw.work_id=cw.work_id AND pw.project_id=c.project_id WHERE cw.collection_id=c.id AND json_extract(pw.state,'$.screening')!='trash') AS count FROM collections c WHERE project_id=? ORDER BY name`,
      )
      .all(projectId) as Collection[];
  }
  createCollection(
    projectId: string,
    name: string,
    parentId: string | null = null,
  ): Collection {
    this.project(projectId);
    if (parentId && !this.collections(projectId).some((c) => c.id === parentId))
      throw new AppError("INVALID", "상위 컬렉션이 다른 프로젝트에 있습니다.");
    const c = { id: randomUUID(), projectId, name, parentId, count: 0 };
    this.db
      .prepare("INSERT INTO collections VALUES(@id,@projectId,@name,@parentId)")
      .run(c);
    this.touch();
    return c;
  }
  get(id: string): Work {
    const row = this.db.prepare("SELECT data FROM works WHERE id=?").get(id) as
      { data: string } | undefined;
    if (!row) throw new AppError("NOT_FOUND", "문헌을 찾을 수 없습니다.");
    const work: Work = JSON.parse(row.data);
    return { ...work, pmid: pmidOf(work) };
  }
  findIdentifier(provider: string, value: string): string | undefined {
    return (
      this.db
        .prepare("SELECT work_id FROM identifiers WHERE provider=? AND value=?")
        .get(provider, value) as { work_id: string } | undefined
    )?.work_id;
  }
  identities(w: Work): [string, string][] {
    const keys: [string, string][] = [];
    const pmid = pmidOf(w);
    if (pmid) keys.push(["pmid", pmid]);
    if (w.doi) keys.push(["doi", w.doi]);
    if (w.openalex) keys.push(["openalex", w.openalex]);
    if (w.source === "bibtex")
      keys.push([
        "bibtex",
        createHash("sha256")
          .update(JSON.stringify([w.title, w.authors, w.year, w.doi]))
          .digest("hex"),
      ]);
    return keys;
  }
  match(w: Work): { id?: string; conflict?: string } {
    const found = [
      ...new Set(
        this.identities(w)
          .map(([p, v]) => this.findIdentifier(p, v))
          .filter(Boolean),
      ),
    ] as string[];
    if (found.length > 1)
      return {
        conflict:
          "식별자가 서로 다른 두 문헌을 가리킵니다. 중복 검토에서 병합하세요.",
      };
    if (found.length) {
      const old = this.get(found[0]);
      const snapshot = this.db
        .prepare(
          "SELECT data FROM metadata_snapshots WHERE work_id=? ORDER BY created_at DESC LIMIT 1",
        )
        .get(old.id) as { data: string } | undefined;
      const originalTitle = snapshot
        ? (JSON.parse(snapshot.data) as Work).title
        : old.title;
      if (
        originalTitle !== "제목 미확인" &&
        w.title !== "제목 미확인" &&
        titleSimilarity(originalTitle, w.title) < 0.12
      )
        return {
          conflict: "식별자는 같지만 제목이 다릅니다. 원문을 확인하세요.",
        };
      return { id: found[0] };
    }
    return {};
  }
  upsert(incoming: Work): { work: Work; existing: boolean } {
    return this.transaction(() => {
      incoming = {
        ...incoming,
        doi: normalizeDoi(incoming.doi),
        pmid: pmidOf(incoming),
        openalex: normalizeOpenAlex(incoming.openalex),
      };
      const match = this.match(incoming);
      if (match.conflict)
        throw new AppError("IDENTITY_CONFLICT", match.conflict);
      const old = match.id ? this.get(match.id) : null;
      // Replaced by its published version (출판본 확인): a search that meets the preprint again must not bring it back.
      const origin = old && preprintOrigin(old);
      if (old && origin) {
        if (isPreprintRecord(incoming)) return { work: old, existing: true };
        incoming = { ...incoming, raw: { ...incoming.raw, preprint: origin } };
      }
      let work: Work = old
        ? {
            ...old,
            ...Object.fromEntries(
              Object.entries(incoming).filter(
                ([, v]) =>
                  v !== null && v !== "" && (!Array.isArray(v) || v.length),
              ),
            ),
            id: old.id,
            citekey: old.citekey,
            edits: old.edits,
            bibFields: { ...old.bibFields, ...incoming.bibFields },
            originalBib: old.originalBib || incoming.originalBib,
          }
        : incoming;
      if (old && incoming.source === "bibtex") {
        work = {
          ...work,
          openalex: old.openalex || work.openalex,
          references: old.references,
          related: old.related,
          citations: old.citations,
          topics: old.topics,
          abstract: old.abstract || work.abstract,
          // A .bib entry knows none of these; its placeholders must not replace what a provider reported.
          ...(old.source !== "bibtex" && (old.openalex || Object.keys(old.raw || {}).length)
            ? { retracted: old.retracted, type: old.type, raw: old.raw, source: old.source, fetchedAt: old.fetchedAt }
            : {}),
        };
      }
      work = { ...work, ...work.edits } as Work;
      if (!work.citekey)
        work.citekey = citekeyFor(work);
      const base = work.citekey.replace(/[^\p{L}\p{N}_:.-]/gu, "") || "Work";
      let key = base,
        n = 1;
      while (
        this.db
          .prepare("SELECT 1 FROM works WHERE citekey=? AND id!=?")
          .get(key, work.id)
      )
        key = `${base}_${n++}`;
      work.citekey = key;
      this.db
        .prepare(
          "INSERT INTO works VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data,citekey=excluded.citekey",
        )
        .run(work.id, JSON.stringify(work), work.citekey);
      for (const [p, v] of this.identities(work))
        this.db
          .prepare("INSERT OR IGNORE INTO identifiers VALUES(?,?,?)")
          .run(p, v, work.id);
      // The same record seen again (every rediscovery of a paper) adds nothing to keep.
      // Every fetch gives the record a new id and time; neither says the record changed.
      const recorded = JSON.stringify({ ...incoming, id: "", fetchedAt: "" });
      const last = this.db
        .prepare("SELECT data FROM metadata_snapshots WHERE work_id=? AND source=? ORDER BY created_at DESC LIMIT 1")
        .get(work.id, incoming.source) as { data: string } | undefined;
      if (!last || JSON.stringify({ ...JSON.parse(last.data), id: "", fetchedAt: "" }) !== recorded)
        this.db
          .prepare("INSERT INTO metadata_snapshots VALUES(?,?,?,?,?)")
          .run(
            randomUUID(),
            work.id,
            incoming.source,
            JSON.stringify(incoming),
            now(),
          );
      if (work.references)
        for (const external of work.references)
          this.db
            .prepare("INSERT OR IGNORE INTO citations VALUES(?,?)")
            .run(work.id, external);
      this.touch();
      return { work, existing: !!old };
    });
  }
  ensureMembership(projectId: string, workId: string) {
    this.db
      .prepare("INSERT OR IGNORE INTO project_works VALUES(?,?,?)")
      .run(projectId, workId, JSON.stringify(defaultState()));
  }
  /**
   * Membership for an import the user started: importing a paper again asks
   * for it again, so one this project trashed, excluded or cleared from the
   * review queue returns to it. Archived papers stay. Returns the screening
   * it left, if any.
   */
  reimport(projectId: string, workId: string): LibraryState["screening"] | null {
    this.ensureMembership(projectId, workId);
    const { screening, pendingDismissed } = this.state(projectId, workId);
    if (screening === "included" || (screening === "pending" && !pendingDismissed)) return null;
    this.mutate(projectId, [workId], { screening: "pending" }, false);
    return screening;
  }
  state(projectId: string, workId: string): LibraryState {
    const row = this.db
      .prepare(
        "SELECT state FROM project_works WHERE project_id=? AND work_id=?",
      )
      .get(projectId, workId) as { state: string } | undefined;
    return row ? { pendingDismissed: false, ...JSON.parse(row.state) } : defaultState();
  }
  view(projectId: string, id: string, runId?: string): WorkView {
    this.get(id);
    return this.views(projectId, [id], runId)[0];
  }
  /** Build list rows with one query per related table instead of four per work. */
  views(projectId: string, ids: string[], runId?: string): WorkView[] {
    if (!ids.length) return [];
    const list = JSON.stringify(ids);
    const inIds = "SELECT value FROM json_each(?)";
    const works = new Map(
      (this.db.prepare(`SELECT id,data FROM works WHERE id IN (${inIds})`).all(list) as { id: string; data: string }[])
        .map((r) => {
          const work: Work = JSON.parse(r.data);
          return [r.id, { ...work, pmid: pmidOf(work) }] as const;
        }),
    );
    const states = new Map(
      (this.db.prepare(`SELECT work_id AS id,state FROM project_works WHERE project_id=? AND work_id IN (${inIds})`).all(projectId, list) as { id: string; state: string }[])
        .map((r) => [r.id, r.state]),
    );
    const topics = new Map(
      (this.db.prepare(`SELECT work_id AS id,topic_id FROM archive_topic_works WHERE project_id=? AND work_id IN (${inIds})`).all(projectId, list) as { id: string; topic_id: string }[])
        .map((r) => [r.id, r.topic_id]),
    );
    const evidence = new Map(
      runId
        ? (this.db.prepare(`SELECT work_id AS id,evidence FROM candidates WHERE run_id=? AND work_id IN (${inIds})`).all(runId, list) as { id: string; evidence: string }[])
            .map((r) => [r.id, r.evidence])
        : [],
    );
    const attachments = new Map(
      (this.db.prepare(`SELECT work_id AS id,count(*) AS n FROM attachments WHERE work_id IN (${inIds}) GROUP BY work_id`).all(list) as { id: string; n: number }[])
        .map((r) => [r.id, r.n]),
    );
    const collections = new Map<string, string[]>();
    for (const r of this.db.prepare(`SELECT work_id AS id,collection_id FROM collection_works WHERE work_id IN (${inIds})`).all(list) as { id: string; collection_id: string }[])
      collections.set(r.id, [...(collections.get(r.id) || []), r.collection_id]);
    const shelf = this.shelfMemberships(ids);
    this.screening ??= new ScreeningStore(this.db, (id) => this.project(id).question);
    const screens = this.screening.views(projectId, ids);
    const characters = this.screening.characters(ids);
    const result: WorkView[] = [];
    for (const id of ids) {
      const w = works.get(id);
      if (!w) continue;
      const state = states.get(id);
      result.push({
        ...w,
        state: state ? { pendingDismissed: false, ...JSON.parse(state) } : defaultState(),
        archiveTopicId: topics.get(id),
        evidence: evidence.has(id) ? JSON.parse(evidence.get(id)!) : undefined,
        attachmentCount: attachments.get(id) || 0,
        collectionIds: collections.get(id) || [],
        ...(shelf.has(id) ? { shelf: shelf.get(id) } : {}),
        ...(screens.has(id) ? { screen: screens.get(id) } : {}),
        ...(characters.has(id) ? { character: characters.get(id) } : {}),
      });
    }
    return result;
  }
  shelfMemberships(ids: string[]): Map<string, ShelfMembership> {
    const map = new Map<string, ShelfMembership>();
    if (!ids.length) return map;
    const rows = this.db.prepare(
      `SELECT f.work_id,f.id,f.folder_id,fo.rel_path AS folder,f.rel_path,r.path AS root,f.status,f.stage,
        (SELECT count(*) FROM shelf_files c WHERE c.work_id=f.work_id AND c.status!='missing') AS copies
       FROM shelf_files f JOIN shelf_folders fo ON fo.id=f.folder_id JOIN shelf_roots r ON r.id=f.root_id
       WHERE f.work_id IN (SELECT value FROM json_each(?))
       ORDER BY f.status='missing',json_extract(f.info,'$.duplicateOf') IS NOT NULL,f.rel_path`,
    ).all(JSON.stringify(ids)) as { work_id: string; id: string; folder_id: string; folder: string; rel_path: string; root: string; status: string; stage: string; copies: number }[];
    for (const r of rows)
      if (!map.has(r.work_id))
        map.set(r.work_id, {
          fileId: r.id,
          folderId: r.folder_id,
          folder: ROOT_FOLDER_LABEL[r.folder] ?? r.folder,
          path: join(r.root, r.rel_path),
          status: r.status,
          stage: r.stage,
          copies: r.copies,
          match: "identity",
        });
    return map;
  }
  mutate(
    projectId: string,
    ids: string[],
    patch: Partial<LibraryState>,
    record = true,
  ) {
    this.transaction(() => {
      this.project(projectId);
      const before = ids.map((id) => ({
        id,
        state: this.state(projectId, id),
      }));
      for (const { id, state } of before) {
        this.get(id);
        this.ensureMembership(projectId, id);
        const next = { ...state, ...patch, updatedAt: now() };
        if (patch.screening === "pending" && patch.pendingDismissed === undefined)
          next.pendingDismissed = false;
        if (patch.screening === "trash")
          next.previousScreening = state.screening;
        this.db
          .prepare(
            "UPDATE project_works SET state=? WHERE project_id=? AND work_id=?",
          )
          .run(JSON.stringify(next), projectId, id);
      }
      if (record)
        this.db
          .prepare(
            "INSERT INTO changes(project_id,kind,data,created_at) VALUES(?,?,?,?)",
          )
          .run(projectId, "state", JSON.stringify(before), now());
      this.touch();
    });
  }
  /** Returns saved papers to the review queue; papers that are not saved stay where they are. */
  unarchive(projectId: string, ids: string[]): { ids: string[] } {
    return this.transaction(() => {
      this.project(projectId);
      const screening = this.db.prepare(
        "SELECT json_extract(state,'$.screening') AS screening FROM project_works WHERE project_id=? AND work_id=?",
      );
      const saved = [...new Set(ids)].filter(
        (id) => (screening.get(projectId, id) as { screening: string } | undefined)?.screening === "included",
      );
      if (saved.length) this.mutate(projectId, saved, { screening: "pending" });
      return { ids: saved };
    });
  }
  /**
   * Moves papers to the trash. With `keepCollected`, papers in one of the
   * project's collections stay put: emptying the archive must not empty the
   * collections curated from it.
   */
  trash(projectId: string, ids: string[], keepCollected = false): { ids: string[]; kept: number } {
    return this.transaction(() => {
      this.project(projectId);
      const unique = [...new Set(ids)];
      const collected = new Set(
        keepCollected
          ? (this.db.prepare(
              "SELECT DISTINCT cw.work_id AS id FROM collection_works cw JOIN collections c ON c.id=cw.collection_id WHERE c.project_id=? AND cw.work_id IN (SELECT value FROM json_each(?))",
            ).all(projectId, JSON.stringify(unique)) as { id: string }[]).map((row) => row.id)
          : [],
      );
      const trashed = unique.filter((id) => !collected.has(id));
      if (trashed.length) this.mutate(projectId, trashed, { screening: "trash" });
      return { ids: trashed, kept: collected.size };
    });
  }
  /**
   * Takes papers out of one collection and nothing else: they stay in the
   * archive, in other collections and on the shelf. Undo puts them back.
   */
  uncollect(projectId: string, collectionId: string, ids: string[]): { ids: string[] } {
    return this.transaction(() => {
      if (!this.collections(projectId).some((c) => c.id === collectionId))
        throw new AppError("INVALID", "대상 컬렉션을 확인하세요.");
      const remove = this.db.prepare("DELETE FROM collection_works WHERE collection_id=? AND work_id=?");
      const removed = [...new Set(ids)].filter((id) => remove.run(collectionId, id).changes > 0);
      if (removed.length) {
        this.db
          .prepare("INSERT INTO changes(project_id,kind,data,created_at) VALUES(?,?,?,?)")
          .run(projectId, "collection", JSON.stringify(removed.map((id) => ({ id, collectionId }))), now());
        this.touch();
      }
      return { ids: removed };
    });
  }
  clearPending(projectId: string): { ids: string[] } {
    return this.transaction(() => {
      this.project(projectId);
      const rows = this.db.prepare(
        "SELECT work_id AS id FROM project_works WHERE project_id=? AND json_extract(state,'$.screening')='pending' AND coalesce(json_extract(state,'$.pendingDismissed'),0)=0",
      ).all(projectId) as { id: string }[];
      const ids = rows.map(row => row.id);
      if (ids.length) this.mutate(projectId, ids, { pendingDismissed: true });
      return { ids };
    });
  }
  undo(projectId: string): boolean {
    const row = this.db
      .prepare(
        "SELECT * FROM changes WHERE project_id=? ORDER BY id DESC LIMIT 1",
      )
      .get(projectId) as { id: number; kind: string; data: string } | undefined;
    if (!row) return false;
    this.transaction(() => {
      if (row.kind === "collection") {
        // A paper whose record has gone since (a merge) cannot rejoin.
        const restore = this.db.prepare(
          "INSERT OR IGNORE INTO collection_works SELECT ?,? WHERE EXISTS(SELECT 1 FROM collections WHERE id=? AND project_id=?) AND EXISTS(SELECT 1 FROM works WHERE id=?)",
        );
        for (const item of JSON.parse(row.data) as { id: string; collectionId: string }[])
          restore.run(item.collectionId, item.id, item.collectionId, projectId, item.id);
        this.touch();
      } else
        // A paper deleted since has no state to put back; the step is dropped, not left blocking the ones before it.
        for (const item of JSON.parse(row.data))
          if (this.db.prepare("SELECT 1 FROM works WHERE id=?").get(item.id))
            this.mutate(projectId, [item.id], { pendingDismissed: false, ...item.state }, false);
      this.db.prepare("DELETE FROM changes WHERE id=?").run(row.id);
    });
    return true;
  }
  /** An abstract found later at a provider. A record that has one, or one the person typed, keeps it. */
  setAbstract(id: string, abstract: string, source: string): boolean {
    const work = this.get(id);
    if (work.abstract?.trim() || "abstract" in work.edits || !abstract.trim()) return false;
    this.db
      .prepare("UPDATE works SET data=? WHERE id=?")
      .run(JSON.stringify({ ...work, abstract: abstract.trim(), raw: { ...work.raw, abstractSource: source } }), id);
    this.touch();
    return true;
  }
  edit(id: string, patch: Partial<Work>): Work {
    return this.transaction(() => {
      const work = this.get(id);
      if ("doi" in patch) {
        const doi = normalizeDoi(patch.doi);
        if (patch.doi && !doi)
          throw new AppError("INVALID_DOI", "DOI 형식을 확인하세요.");
        const duplicate = doi && this.findIdentifier("doi", doi);
        if (duplicate && duplicate !== id)
          throw new AppError(
            "DUPLICATE",
            "이 DOI의 문헌이 이미 있습니다. 중복 검토에서 병합하세요.",
          );
        patch.doi = doi;
        // The DOI being replaced was wrong for this record; left bound, it would claim that paper's import.
        this.db
          .prepare("DELETE FROM identifiers WHERE provider='doi' AND work_id=? AND value!=?")
          .run(id, doi ?? "");
        if (doi)
          this.db
            .prepare("INSERT OR IGNORE INTO identifiers VALUES(?,?,?)")
            .run("doi", doi, id);
      }
      const updated = { ...work, ...patch, edits: { ...work.edits, ...patch } };
      this.db
        .prepare("UPDATE works SET data=? WHERE id=?")
        .run(JSON.stringify(updated), id);
      this.touch();
      return updated;
    });
  }
  setSeeds(
    projectId: string,
    ids: string[],
    question: string,
    groups: Record<string, string[]>,
    queries: string[] = [],
  ): SeedProfile {
    return this.transaction(() => {
      this.project(projectId);
      for (const id of ids) this.get(id);
      const latest = this.seedHistory(projectId)[0];
      const seed: SeedProfile = {
        id: randomUUID(),
        projectId,
        version: (latest?.version || 0) + 1,
        question,
        ...(queries.length ? { queries } : {}),
        ids: [...new Set(ids)],
        groups,
        createdAt: now(),
      };
      this.db
        .prepare("INSERT INTO seed_profiles VALUES(?,?,?,?)")
        .run(seed.id, projectId, seed.version, JSON.stringify(seed));
      this.db
        .prepare("UPDATE projects SET question=? WHERE id=?")
        .run(question, projectId);
      this.touch();
      return seed;
    });
  }
  seedHistory(projectId: string): SeedProfile[] {
    return (
      this.db
        .prepare(
          "SELECT data FROM seed_profiles WHERE project_id=? ORDER BY version DESC",
        )
        .all(projectId) as { data: string }[]
    ).map((r) => JSON.parse(r.data));
  }
  seedById(id: string | null): SeedProfile | null {
    if (!id) return null;
    const r = this.db
      .prepare("SELECT data FROM seed_profiles WHERE id=?")
      .get(id) as { data: string } | undefined;
    return r ? JSON.parse(r.data) : null;
  }
  /** Queries derive from the question, so filling them in later keeps the version. */
  setSeedQueries(id: string, queries: string[]) {
    const seed = this.seedById(id);
    if (!seed) return;
    this.db
      .prepare("UPDATE seed_profiles SET data=? WHERE id=?")
      .run(JSON.stringify({ ...seed, queries }), id);
    this.touch();
  }
  saveRun(run: Run) {
    run.updatedAt = now();
    this.db
      .prepare(
        "INSERT INTO runs VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
      )
      .run(run.id, run.projectId, JSON.stringify(run));
  }
  run(id: string): Run {
    const r = this.db.prepare("SELECT data FROM runs WHERE id=?").get(id) as
      { data: string } | undefined;
    if (!r) throw new AppError("NOT_FOUND", "탐색 기록을 찾을 수 없습니다.");
    return JSON.parse(r.data);
  }
  runs(projectId?: string): Run[] {
    return (
      this.db
        .prepare(
          `SELECT data FROM runs ${projectId ? "WHERE project_id=?" : ""} ORDER BY json_extract(data,'$.createdAt') DESC LIMIT 100`,
        )
        .all(...(projectId ? [projectId] : [])) as { data: string }[]
    ).map((x) => JSON.parse(x.data));
  }
  candidate(run: Run, work: Work, evidence: Evidence) {
    const old = this.db
      .prepare("SELECT evidence FROM candidates WHERE run_id=? AND work_id=?")
      .get(run.id, work.id) as { evidence: string } | undefined;
    if (old) {
      const prev = JSON.parse(old.evidence) as Evidence;
      evidence = {
        ...prev,
        origins: [...new Set([...prev.origins, ...evidence.origins])],
        seedIds: [...new Set([...prev.seedIds, ...evidence.seedIds])],
        sharedIds: [...new Set([...prev.sharedIds, ...evidence.sharedIds])],
      };
    }
    this.db
      .prepare(
        "INSERT INTO candidates VALUES(?,?,?,?) ON CONFLICT(run_id,work_id) DO UPDATE SET evidence=excluded.evidence,rank=excluded.rank",
      )
      .run(run.id, work.id, JSON.stringify(evidence), evidence.score || 0);
    this.ensureMembership(run.projectId, work.id);
    // Rediscovery queues a dismissed candidate again without changing screening decisions.
    this.db.prepare(
      "UPDATE project_works SET state=json_set(state,'$.pendingDismissed',json('false')) WHERE project_id=? AND work_id=? AND json_extract(state,'$.screening')='pending' AND json_extract(state,'$.pendingDismissed')=1",
    ).run(run.projectId, work.id);
  }
  candidates(runId: string): { work: Work; evidence: Evidence }[] {
    return (
      this.db
        .prepare(
          "SELECT w.data,c.evidence FROM candidates c JOIN works w ON w.id=c.work_id WHERE run_id=? ORDER BY rank DESC",
        )
        .all(runId) as { data: string; evidence: string }[]
    ).map((r) => ({
      work: JSON.parse(r.data),
      evidence: JSON.parse(r.evidence),
    }));
  }
  updateEvidence(runId: string, id: string, evidence: Evidence, rank: number) {
    this.db
      .prepare(
        "UPDATE candidates SET evidence=?,rank=? WHERE run_id=? AND work_id=?",
      )
      .run(JSON.stringify(evidence), rank, runId, id);
  }
  edges(ids: string[]): { source: string; target: string }[] {
    if (!ids.length) return [];
    // Walk out from the listed papers' own references. Left to itself, SQLite drives this
    // from every OpenAlex identifier and probes each listed id: seconds for a whole shelf.
    return this.db
      .prepare(
        "WITH listed(id) AS MATERIALIZED (SELECT DISTINCT value FROM json_each(?)) SELECT DISTINCT c.citing_id AS source,i.work_id AS target FROM listed s CROSS JOIN citations c ON c.citing_id=s.id CROSS JOIN identifiers i ON i.provider='openalex' AND i.value=c.cited_external WHERE i.work_id IN listed AND i.work_id!=c.citing_id",
      )
      .all(JSON.stringify(ids)) as { source: string; target: string }[];
  }
  /**
   * Works at least `atLeast(papers with a reference list)` of `ids` cite and that are not among them,
   * most cited first. `workId` is null for one this library has never stored.
   */
  sharedReferences(ids: string[], atLeast: (papers: number) => number, limit: number): { ref: string; workId: string | null; citers: number }[] {
    const listed = JSON.stringify(ids);
    const { n } = this.db
      .prepare("SELECT count(*) AS n FROM (SELECT DISTINCT value AS id FROM json_each(?)) s WHERE EXISTS(SELECT 1 FROM citations c WHERE c.citing_id=s.id)")
      .get(listed) as { n: number };
    if (!n) return [];
    return this.db
      .prepare(
        "WITH listed(id) AS MATERIALIZED (SELECT DISTINCT value FROM json_each(?)),shared(ref,citers) AS MATERIALIZED (SELECT c.cited_external,count(DISTINCT c.citing_id) FROM listed s CROSS JOIN citations c ON c.citing_id=s.id GROUP BY c.cited_external HAVING count(DISTINCT c.citing_id)>=?) SELECT s.ref AS ref,i.work_id AS workId,s.citers AS citers FROM shared s LEFT JOIN identifiers i ON i.provider='openalex' AND i.value=s.ref WHERE i.work_id IS NULL OR i.work_id NOT IN listed ORDER BY s.citers DESC,s.ref LIMIT ?",
      )
      .all(listed, atLeast(n), limit) as { ref: string; workId: string | null; citers: number }[];
  }
  /**
   * Links no citation records between `ids`: shared references over each
   * paper's full reference list, and nearest neighbours by the shelf's
   * embeddings under `model` (papers without one get no semantic links).
   * Memoised per scope, library revision and embedding state. Scopes past
   * `limits` skip that kind rather than stall the graph: on an M2 Max coupling
   * takes about 0.3 s at 5,000 papers and similarity 0.5 s at 1,500 embedded
   * papers (it compares every pair).
   */
  inferredLinks(
    ids: string[],
    model: string | null,
    limits = { coupling: 5000, semantic: 1500 },
  ): { links: InferredLink[]; skipped: InferredLink["kind"][] } {
    if (ids.length < 2) return { links: [], skipped: [] };
    const listed = JSON.stringify([...new Set(ids)].sort());
    const embedded = model
      ? (this.db.prepare("SELECT count(*) AS n,max(created_at) AS at FROM work_embeddings WHERE model=?").get(model) as { n: number; at: string | null })
      : null;
    const key = [this.pref<number>("revision") ?? 0, model, embedded?.n, embedded?.at, limits.coupling, limits.semantic, createHash("sha1").update(listed).digest("base64url")].join("|");
    const cached = this.linkCache.get(key);
    if (cached) return cached;
    const skipped: InferredLink["kind"][] = [];
    const references = new Map<string, string[]>();
    if (ids.length > limits.coupling) skipped.push("coupling");
    else for (const row of this.db
      .prepare("WITH listed(id) AS MATERIALIZED (SELECT value FROM json_each(?)) SELECT c.citing_id AS id,c.cited_external AS ref FROM listed s CROSS JOIN citations c ON c.citing_id=s.id")
      .all(listed) as { id: string; ref: string }[]) {
      const list = references.get(row.id);
      if (list) list.push(row.ref);
      else references.set(row.id, [row.ref]);
    }
    const vectors = new Map<string, Float32Array>();
    if (model)
      for (const row of this.db
        .prepare("SELECT work_id,vector FROM work_embeddings WHERE model=? AND work_id IN (SELECT value FROM json_each(?))")
        .all(model, listed) as { work_id: string; vector: Uint8Array }[])
        vectors.set(row.work_id, fromBlob(row.vector));
    if (vectors.size > limits.semantic) {
      skipped.push("semantic");
      vectors.clear();
    }
    const result = { links: [...couplingLinks(references), ...semanticLinks(vectors)], skipped };
    if (this.linkCache.size >= 4) this.linkCache.delete(this.linkCache.keys().next().value!);
    this.linkCache.set(key, result);
    return result;
  }
  /** Shelf work ids for a folder (with descendants) or a virtual shelf folder. */
  shelfScope(scopeId: string): string[] {
    const visible = "f.work_id IS NOT NULL AND f.status!='missing'";
    let rows: { id: string }[];
    if (scopeId === "all")
      rows = this.db.prepare(`SELECT DISTINCT f.work_id AS id FROM shelf_files f WHERE ${visible}`).all() as { id: string }[];
    else if (scopeId === "review")
      rows = this.db.prepare(`SELECT DISTINCT f.work_id AS id FROM shelf_files f WHERE ${visible} AND f.stage='resolved' AND f.status IN ('review','provisional')`).all() as { id: string }[];
    else if (scopeId === "inbox")
      rows = this.db.prepare(
        `SELECT DISTINCT f.work_id AS id FROM shelf_files f JOIN shelf_folders fo ON fo.id=f.folder_id WHERE ${visible} AND fo.rel_path=''`,
      ).all() as { id: string }[];
    else {
      const folder = this.db.prepare("SELECT root_id,rel_path FROM shelf_folders WHERE id=?").get(scopeId) as { root_id: string; rel_path: string } | undefined;
      if (!folder) throw new AppError("INVALID", "서고 폴더를 찾을 수 없습니다. 폴더가 사라졌거나 서고 위치가 바뀌었습니다.");
      rows = this.db.prepare(
        `SELECT DISTINCT f.work_id AS id FROM shelf_files f JOIN shelf_folders fo ON fo.id=f.folder_id WHERE ${visible} AND fo.root_id=? AND (fo.rel_path=? OR substr(fo.rel_path,1,length(?)+1)=?||'/')`,
      ).all(folder.root_id, folder.rel_path, folder.rel_path, folder.rel_path) as { id: string }[];
    }
    return rows.map((r) => r.id);
  }
  /** Each work's subfolder directly below a shelf scope; works filed only at its top level have none. */
  shelfSubfolders(scopeId: string, workIds: string[]): Record<string, string> {
    if (!workIds.length) return {};
    const folder = ["all", "inbox", "review"].includes(scopeId)
      ? null
      : (this.db.prepare("SELECT root_id,rel_path FROM shelf_folders WHERE id=?").get(scopeId) as { root_id: string; rel_path: string } | undefined);
    const base = folder?.rel_path ?? "";
    const inside = folder
      ? "fo.root_id=? AND substr(fo.rel_path,1,length(?)+1)=?||'/'"
      : "fo.rel_path!=''";
    const rows = this.db.prepare(
      `SELECT f.work_id AS id,fo.rel_path AS folder FROM shelf_files f JOIN shelf_folders fo ON fo.id=f.folder_id
       WHERE f.status!='missing' AND f.work_id IN (SELECT value FROM json_each(?)) AND ${inside}
       ORDER BY json_extract(f.info,'$.duplicateOf') IS NOT NULL,f.rel_path`,
    ).all(JSON.stringify(workIds), ...(folder ? [folder.root_id, base, base] : [])) as { id: string; folder: string }[];
    const result: Record<string, string> = {};
    for (const { id, folder: path } of rows) {
      if (id in result) continue;
      const rest = base ? path.slice(base.length + 1) : path;
      result[id] = (base ? base + "/" : "") + rest.split("/")[0];
    }
    return result;
  }
  /** Each paper's 초기 관심 relatedness within `works`, or null when the project has no 초기 관심 yet. */
  private interest(projectId: string, scopeKey: string, works: Work[]) {
    const profile = this.seedHistory(projectId)[0];
    const question = profile?.queries?.join(" ") || profile?.question || this.project(projectId).question;
    const anchors = (profile?.ids || []).flatMap((id) => {
      try {
        return [this.get(id)];
      } catch {
        return []; // a seed merged or deleted since
      }
    });
    if (!anchors.length && !question.trim()) return null;
    // Scoring a whole shelf takes a few hundred milliseconds, so lists reuse it until a paper's text changes.
    const hash = createHash("sha1").update(question);
    for (const w of [...anchors, ...works])
      hash.update(`\u0002${w.id}\u0001${w.title}\u0001${w.abstract || ""}\u0001${w.topics.map((t) => t.id).join()}`);
    const key = hash.digest("hex"), cacheKey = `${projectId}:${scopeKey}`;
    const cached = this.interestScores.get(cacheKey);
    if (cached?.key === key) return cached.scores;
    const scores = relatedness(works, anchors, question);
    this.interestScores.delete(cacheKey);
    this.interestScores.set(cacheKey, { key, scores });
    if (this.interestScores.size > 8) this.interestScores.delete(this.interestScores.keys().next().value!);
    return scores;
  }
  list(args: {
    projectId: string;
    scope: string;
    scopeId?: string;
    query: string;
    filters: Filters;
    showHidden: boolean;
    offset: number;
    limit: number;
    sort: string;
    /** Graphs draw linked papers from the whole scope instead of a list page. */
    graph?: boolean;
  }, search?: ShelfSearchResult, embeddingModel: string | null = null): ListResult {
    const { projectId, scope, scopeId } = args;
    let sql =
      "SELECT pw.work_id AS id FROM project_works pw WHERE pw.project_id=?";
    const params: string[] = [projectId];
    if (scope === "run") {
      const run = this.run(scopeId || "");
      if (run.projectId !== projectId)
        throw new AppError("INVALID", "다른 프로젝트의 탐색입니다.");
      sql =
        "SELECT work_id AS id FROM candidates WHERE run_id=? ORDER BY rank DESC";
      params[0] = scopeId || "";
    } else if (scope === "collection") {
      if (!this.collections(projectId).some((c) => c.id === scopeId))
        throw new AppError("INVALID", "컬렉션을 찾을 수 없습니다.");
      sql +=
        " AND work_id IN(SELECT work_id FROM collection_works WHERE collection_id=?) AND json_extract(state,'$.screening')!='trash'";
      params.push(scopeId || "");
    } else if (scope === "topic" || scope === "unclassified") {
      sql += " AND json_extract(state,'$.screening')='included'";
      if (scope === "topic") {
        sql += " AND EXISTS(SELECT 1 FROM archive_topic_works tw JOIN archive_topics t ON t.id=tw.topic_id WHERE tw.project_id=pw.project_id AND tw.work_id=pw.work_id AND t.project_id=pw.project_id AND t.id=?)";
        params.push(scopeId || "");
      } else {
        sql += " AND NOT EXISTS(SELECT 1 FROM archive_topic_works tw WHERE tw.project_id=pw.project_id AND tw.work_id=pw.work_id)";
      }
    } else if (scope === "starred")
      sql +=
        " AND json_extract(state,'$.starred')=1 AND json_extract(state,'$.screening')!='trash'";
    else if (scope === "reading")
      sql +=
        " AND json_extract(state,'$.reading') IN ('planned','reading') AND json_extract(state,'$.screening')!='trash'";
    else {
      sql += " AND json_extract(state,'$.screening')=?";
      params.push(scope === "archive" ? "included" : scope);
      if (scope === "pending")
        sql += " AND coalesce(json_extract(state,'$.pendingDismissed'),0)=0";
    }
    // A shelf search replaces the folder listing with its ranked hits.
    const rows = search
      ? search.hits.map((hit) => ({ id: hit.workId }))
      : scope === "shelf"
        ? this.shelfScope(scopeId || "all").map((id) => ({ id }))
        : (this.db.prepare(sql).all(...params) as { id: string }[]);
    const hits = new Map(search?.hits.map((hit) => [hit.workId, hit]));
    // Shelf folders and runs list works regardless of project state; trash shows only in its own view.
    // The inbox is the exception: it lists every PDF waiting to be sorted, as its count does.
    let works = this.views(projectId, rows.map((r) => r.id), scope === "run" ? scopeId : undefined)
      .filter((w) => scope === "trash" || w.state.screening !== "trash" || (scope === "shelf" && scopeId === "inbox"));
    // Outside a run or a search, 유사도 is each paper's closeness to the 초기 관심, scored as a run scores its candidates.
    // The list search box only narrows the list, so the scores come from the whole scope.
    const interest = scope === "run" || search ? null : this.interest(projectId, `${scope}:${scopeId || ""}`, works);
    if (scope === "run" && this.shelfHints) {
      const hints = this.shelfHints(works.filter((w) => !w.shelf));
      for (const w of works) if (!w.shelf && hints.has(w.id)) w.shelf = hints.get(w.id);
    }
    // Each word may sit anywhere: "lodge vinter" finds a paper by Lodge and Vinter.
    const matches = search ? null : wordMatcher(args.query);
    if (matches)
      works = works.filter((w) =>
        matches(`${w.title} ${w.authors.join(" ")} ${w.abstract || ""} ${w.citekey} ${w.state.note} ${w.state.tags.join(" ")}`),
      );
    let deferred = 0,
      scoped = 0,
      hidden = 0;
    const kept: WorkView[] = [];
    // 조건 반전 needs a condition to flip; with none set the list is the plain one.
    const negate = !!args.filters.negate && filterConditions(args.filters).length > 0;
    for (const w of works) {
      const hit = hits.get(w.id), near = interest?.get(w.id);
      w.evidence ??= {
        origins: [],
        seedIds: [],
        sharedIds: [],
        denominator: 0,
        relation: "local",
        // 유사도 is the query's cosine; the fused rank score means nothing on its own.
        score: hit ? hit.similarity ?? null : near?.score ?? null,
        reasons: hit
          ? [search?.identifier ? "식별자 일치"
            : hit.semanticRank && hit.lexicalRank ? "의미와 검색어 모두 일치"
            : hit.semanticRank ? "의미가 가까움" : "검색어 일치"]
          : [],
        hidden: [],
        // Outside a run only 초기 관심으로 좁히기 asks for the judgment, so only then is a paper 판단 보류.
        deferred: !!near?.deferred && args.filters.relevance,
        scope: scope === "shelf" ? "서고" : "로컬 아카이브",
      };
      // A search hit's score is its closeness to the query, not to the 초기 관심, so 초기 관심으로 좁히기 leaves it be.
      const failed = conditionReasons(w, args.filters, hit ? undefined : w.evidence),
        left = viewReasons(w, args.filters);
      // A collection lists every paper put in it: marking one 제외 in review does not hide it there.
      if (scope === "trash" || scope === "excluded" || scope === "collection") {
        const i = left.indexOf("사용자 제외");
        if (i >= 0) left.splice(i, 1);
      }
      if (!left.length) scoped++;
      const shown = !left.length && (negate ? failed.length > 0 : !failed.length);
      const reasons = shown ? [] : [...(negate ? (failed.length ? [] : ["필터 조건에 맞음 (조건 반전)"]) : failed), ...left];
      w.evidence.hidden = reasons;
      if (w.evidence.deferred) deferred++;
      if (!shown) hidden++;
      if (shown || args.showHidden) kept.push(w);
    }
    // A folder lists newest first; the header sorts are stable, so this also breaks their ties.
    if (scope === "shelf" && !search)
      kept.sort((a, b) => (b.year || 0) - (a.year || 0) || a.title.localeCompare(b.title));
    // Shelf matches stay in their own pinned group instead of competing on score.
    const pinned = scope === "run"
      ? kept.filter((w) => w.evidence?.relation === "shelf").sort((a, b) => (b.evidence?.shelf?.score ?? 0) - (a.evidence?.shelf?.score ?? 0))
      : [];
    if (pinned.length) kept.splice(0, kept.length, ...kept.filter((w) => w.evidence?.relation !== "shelf"));
    // Papers without a score keep their order below the scored ones.
    if (args.sort === "similarity")
      kept.sort((a, b) => (b.evidence?.score ?? -2) - (a.evidence?.score ?? -2));
    if (args.sort === "year")
      kept.sort((a, b) => (b.year || 0) - (a.year || 0));
    if (args.sort === "citations")
      kept.sort((a, b) => (b.citations ?? -1) - (a.citations ?? -1));
    if (args.sort === "title")
      kept.sort((a, b) => a.title.localeCompare(b.title));
    if (args.sort === "updated")
      kept.sort((a, b) => b.state.updatedAt.localeCompare(a.state.updatedAt));
    const run = scope === "run" && scopeId ? this.run(scopeId) : null;
    const contextIds = run
      ? [
          ...new Set([
            ...run.inputIds,
            ...(this.seedById(run.seedProfileId)?.ids || []),
          ]),
        ]
      : [];
    if (args.graph) {
      const keptIds = new Set(kept.map((w) => w.id));
      const pool = [...kept, ...this.views(projectId, contextIds.filter((id) => !keptIds.has(id)))];
      const citations = this.edges(pool.map((w) => w.id));
      const warnings = citationWarnings(pool, citations);
      // Questionable citations are hidden by default, so they cannot keep a paper on the graph.
      const { links: inferred, skipped } = this.inferredLinks(pool.map((w) => w.id), embeddingModel);
      const links = [
        ...citations.filter((e) => !warnings.has(`${e.source}:${e.target}`)),
        ...similarityEdges(pool),
        ...inferred,
      ];
      const chosen = graphNodeIds([...keptIds], contextIds, links);
      const shown = new Set(chosen.ids), drawn = new Set([...chosen.ids, ...contextIds]);
      const page = kept.filter((w) => shown.has(w.id));
      return {
        works: page,
        context: pool.filter((w) => drawn.has(w.id) && !shown.has(w.id)),
        ...(scope === "run" ? { shelf: pinned } : {}),
        ...(search ? { search: { semantic: search.semantic, identifier: !!search.identifier } } : {}),
        total: kept.length,
        hidden,
        deferred,
        ids: kept.map((w) => w.id),
        scoped,
        edges: citations.filter((e) => drawn.has(e.source) && drawn.has(e.target)),
        links: inferred.filter((e) => drawn.has(e.source) && drawn.has(e.target)),
        graph: { connected: chosen.connected, ...(skipped.length ? { skipped } : {}) },
        ...(scope === "shelf" ? { subfolders: this.shelfSubfolders(scopeId || "all", page.map((w) => w.id)) } : {}),
      };
    }
    const page = kept.slice(args.offset, args.offset + args.limit);
    const context = this.views(
      projectId,
      contextIds.filter((id) => !page.some((w) => w.id === id)),
    );
    return {
      works: page,
      context,
      ...(scope === "run" ? { shelf: pinned } : {}),
      ...(search ? { search: { semantic: search.semantic, identifier: !!search.identifier } } : {}),
      total: kept.length,
      hidden,
      deferred,
      ids: kept.map((w) => w.id),
      scoped,
      edges: this.edges([...page.map((w) => w.id), ...contextIds]),
    };
  }
  attachments(workId: string): Attachment[] {
    return (
      this.db
        .prepare("SELECT data FROM attachments WHERE work_id=?")
        .all(workId) as { data: string }[]
    ).map((r) => {
      const a = JSON.parse(r.data);
      return { ...a, exists: existsSync(a.path) };
    });
  }
  attachment(id: string): Attachment {
    const r = this.db
      .prepare("SELECT data FROM attachments WHERE id=?")
      .get(id) as { data: string } | undefined;
    if (!r) throw new AppError("NOT_FOUND", "첨부를 찾을 수 없습니다.");
    return JSON.parse(r.data);
  }
  saveAttachment(a: Attachment) {
    this.db
      .prepare(
        "INSERT INTO attachments VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data,work_id=excluded.work_id",
      )
      .run(a.id, a.workId, JSON.stringify(a));
    this.touch();
  }
  counts(projectId: string): Record<string, number> {
    // Counted in SQL: the snapshot asks on every refresh, and parsing each paper's state for it grew with the project.
    const row = this.db.prepare(
      `SELECT coalesce(sum(sc='included'),0) AS archive,
              coalesce(sum(sc='pending' AND NOT dismissed),0) AS pending,
              coalesce(sum(sc!='trash' AND starred),0) AS starred,
              coalesce(sum(sc!='trash' AND reading IN ('planned','reading')),0) AS reading,
              coalesce(sum(sc='trash'),0) AS trash,
              coalesce(sum(sc='excluded'),0) AS excluded
       FROM (SELECT json_extract(state,'$.screening') AS sc,
                    coalesce(json_extract(state,'$.pendingDismissed'),0) AS dismissed,
                    coalesce(json_extract(state,'$.starred'),0) AS starred,
                    json_extract(state,'$.reading') AS reading
             FROM project_works WHERE project_id=?)`,
    ).get(projectId) as Record<string, number>;
    return { ...row };
  }
  cacheGet(key: string): unknown | undefined {
    const r = this.db
      .prepare("SELECT data FROM cache WHERE key=? AND expires>?")
      .get(key, Date.now()) as { data: string } | undefined;
    return r ? JSON.parse(r.data) : undefined;
  }
  cacheSet(key: string, value: unknown, ttl: number) {
    this.db
      .prepare("INSERT OR REPLACE INTO cache VALUES(?,?,?)")
      .run(key, JSON.stringify(value), Date.now() + ttl);
  }
  usage(provider: string, runId: string, inputTokens = 0, outputTokens = 0) {
    this.db
      .prepare(
        "INSERT INTO provider_usage(provider,run_id,input_tokens,output_tokens,created_at) VALUES(?,?,?,?,?)",
      )
      .run(provider, runId, inputTokens, outputTokens, now());
    this.usageCache = undefined;
  }
  private usageCache?: { provider: string; calls: number; inputTokens: number; outputTokens: number }[];
  /** Calls and tokens per provider; settings read it on every snapshot, so it is kept until the next call is recorded. */
  usageSummary() {
    return (this.usageCache ??= this.usageRows());
  }
  private usageRows() {
    return this.db
      .prepare(
        "SELECT provider,count(*) AS calls,sum(input_tokens) AS inputTokens,sum(output_tokens) AS outputTokens FROM provider_usage GROUP BY provider",
      )
      .all() as {
      provider: string;
      calls: number;
      inputTokens: number;
      outputTokens: number;
    }[];
  }
}
