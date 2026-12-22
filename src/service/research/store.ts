import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Library } from "../db/database";
import { slug } from "../genealogy/store";
import { AppError, now, type Work } from "../../shared/types";
import type {
  Research,
  ResearchCoverage,
  ResearchEvidence,
  ResearchOutputs,
  ResearchPaper,
  ResearchQuestion,
  ResearchReview,
  ResearchSettings,
  ResearchSummary,
  ResearchSynthesis,
} from "../../shared/research";

export const EMPTY_RESEARCH_OUTPUTS: ResearchOutputs = { markdown: null, bib: null, epub: null, pdf: null, renderedAt: null, errors: [] };

interface States {
  questions: ResearchQuestion[];
  evidence: ResearchEvidence[];
  synthesis: ResearchSynthesis;
  review: ResearchReview;
  outputs: ResearchOutputs;
  coverage: ResearchCoverage;
  /** Rounds of looking for new papers already done. */
  rounds: number;
  /** Candidates judged in earlier rounds, so they are not judged again. */
  judged: string[];
  /** Section uids (and critics as "critic:n") the review has finished with, so a resumed review goes on from there. */
  reviewed: string[];
}

/** Rows of the deep report side tables. */
export class ResearchStore {
  constructor(public db: Library) {}

  create(projectId: string, settings: ResearchSettings): Research {
    this.db.project(projectId);
    const id = randomUUID();
    const title = settings.question.replace(/\s+/g, " ").trim().slice(0, 120);
    const research: Research = {
      id,
      projectId,
      title,
      workspace: join(this.db.root, "research", `${slug(title)}-${id.slice(0, 8)}`),
      settings,
      completed: {},
      job: null,
      createdAt: now(),
      updatedAt: now(),
    };
    this.db.db.prepare("INSERT INTO researches VALUES(?,?,?)").run(id, projectId, JSON.stringify(research));
    return research;
  }

  get(id: string): Research {
    const row = this.db.db.prepare("SELECT data FROM researches WHERE id=?").get(id) as { data: string } | undefined;
    if (!row) throw new AppError("NOT_FOUND", "리서치 리포트를 찾을 수 없습니다.");
    return JSON.parse(row.data) as Research;
  }

  save(research: Research) {
    research.updatedAt = now();
    this.db.db.prepare("UPDATE researches SET data=? WHERE id=?").run(JSON.stringify(research), research.id);
  }

  remove(id: string) {
    this.db.db.prepare("DELETE FROM researches WHERE id=?").run(id);
  }

  all(): Research[] {
    return (this.db.db.prepare("SELECT data FROM researches").all() as { data: string }[]).map((r) => JSON.parse(r.data) as Research);
  }

  list(projectId: string): ResearchSummary[] {
    return (
      this.db.db
        .prepare(
          `SELECT r.data,(SELECT count(*) FROM research_papers p WHERE p.research_id=r.id) AS papers,
             (SELECT count(*) FROM research_papers p WHERE p.research_id=r.id AND json_extract(p.data,'$.request.status')='needed') AS requests
           FROM researches r WHERE r.project_id=?`,
        )
        .all(projectId) as { data: string; papers: number; requests: number }[]
    )
      .map(({ data, papers, requests }) => {
        const r = JSON.parse(data) as Research;
        return { id: r.id, title: r.title, question: r.settings.question, depth: r.settings.depth, papers, requests, done: !!r.completed.render, job: r.job, updatedAt: r.updatedAt };
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  papers(id: string): ResearchPaper[] {
    return (this.db.db.prepare("SELECT key,work_id,data FROM research_papers WHERE research_id=? ORDER BY rowid").all(id) as { key: string; work_id: string | null; data: string }[]).map((r) => ({
      ...(JSON.parse(r.data) as ResearchPaper),
      key: r.key,
      workId: r.work_id,
    }));
  }

  savePaper(id: string, paper: ResearchPaper) {
    this.db.db
      .prepare("INSERT INTO research_papers VALUES(?,?,?,?) ON CONFLICT(research_id,key) DO UPDATE SET data=excluded.data,work_id=excluded.work_id")
      .run(id, paper.key, paper.workId, JSON.stringify(paper));
  }

  paperFrom(work: Work, fields: Pick<ResearchPaper, "origin" | "basis"> & Partial<ResearchPaper>): ResearchPaper {
    return {
      key: work.citekey,
      workId: work.id,
      title: work.title,
      authors: work.authors,
      year: work.year,
      venue: work.venue,
      doi: work.doi,
      reason: "",
      questions: [],
      essential: false,
      request: null,
      addedAt: now(),
      ...fields,
    };
  }

  clearPapers(id: string) {
    this.db.db.prepare("DELETE FROM research_papers WHERE research_id=?").run(id);
  }

  state<K extends keyof States>(id: string, key: K): States[K] | null {
    const row = this.db.db.prepare("SELECT data FROM research_state WHERE research_id=? AND key=?").get(id, key) as { data: string } | undefined;
    return row ? (JSON.parse(row.data) as States[K]) : null;
  }

  setState<K extends keyof States>(id: string, key: K, value: States[K] | null) {
    this.put(id, key, value);
  }

  /** Report texts by section uid; "summary" is the opening answer. */
  texts(id: string): Record<string, string> {
    const rows = this.db.db.prepare("SELECT key,data FROM research_state WHERE research_id=? AND key LIKE 'text:%'").all(id) as { key: string; data: string }[];
    return Object.fromEntries(rows.map((r) => [r.key.slice(5), JSON.parse(r.data) as string]));
  }

  setText(id: string, uid: string, text: string | null) {
    this.put(id, `text:${uid}`, text);
  }

  clearTexts(id: string) {
    this.db.db.prepare("DELETE FROM research_state WHERE research_id=? AND key LIKE 'text:%'").run(id);
  }

  private put(id: string, key: string, value: unknown) {
    if (value === null) this.db.db.prepare("DELETE FROM research_state WHERE research_id=? AND key=?").run(id, key);
    else this.db.db.prepare("INSERT INTO research_state VALUES(?,?,?) ON CONFLICT(research_id,key) DO UPDATE SET data=excluded.data").run(id, key, JSON.stringify(value));
  }
}
