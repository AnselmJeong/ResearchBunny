import { defaultRoutes, type JobStatus, type ModelRoutes } from "./genealogy";
import type { Settings } from "./types";

// Deep reports ("딥 리포트"): a question answered at length from the shelf's PDFs.
// The unit of proof is an evidence item: one finding with a verbatim quote that
// was found in the paper's text. Every sentence of the report that states a
// finding names evidence items as [E12], so a reader (and the checker) can go
// from the sentence to the quote to the PDF page. The process follows
// hyperresearch (MIT, © 2026 Jordan Gibbs): decompose, sweep, find gaps, name
// tensions, draft, criticise, patch without regenerating, check citations.

export type ResearchDepth = "quick" | "standard" | "deep";
export interface DepthPlan {
  label: string;
  help: string;
  /** Questions the main one is split into. */
  questions: number;
  /** Passages read for one question. */
  passages: number;
  sections: [min: number, max: number];
  /** Most papers added from outside the shelf, and rounds of looking for them. */
  maxNew: number;
  rounds: number;
  /** Readers who look for what the draft left out or got wrong. */
  critics: number;
}
export const DEPTHS: Record<ResearchDepth, DepthPlan> = {
  quick: { label: "간단히", help: "질문 3갈래 · 새 논문 5편까지", questions: 3, passages: 18, sections: [2, 4], maxNew: 5, rounds: 1, critics: 0 },
  standard: { label: "표준", help: "질문 5갈래 · 새 논문 12편까지 · 비평 1회", questions: 5, passages: 28, sections: [4, 6], maxNew: 12, rounds: 1, critics: 1 },
  deep: { label: "깊게", help: "질문 8갈래 · 새 논문 30편까지 · 두 차례 보강 · 비평 3회", questions: 8, passages: 40, sections: [6, 10], maxNew: 30, rounds: 2, critics: 3 },
};

export type ResearchScope =
  | { kind: "shelf" }
  | { kind: "folder"; folderId: string }
  | { kind: "archive" }
  | { kind: "collection"; collectionId: string };

export interface ResearchSettings {
  question: string;
  /** What the reader wants from the report: focus, limits, format. */
  brief: string;
  reader: string;
  depth: ResearchDepth;
  scope: ResearchScope;
  /** Look for papers the shelf lacks, download what can be downloaded and ask for the rest. */
  expand: boolean;
  maxNew: number;
  /** Let downloads use the app's own Chrome (institution logins). */
  useBrowser: boolean;
  /** Stop when a paper the answer depends on has to be downloaded by hand. */
  waitForPdfs: boolean;
  /** Stop after the questions are planned so they can be edited. */
  pauseAtPlan: boolean;
  routes: ModelRoutes;
  maxCalls: number;
}
export const RESEARCH_READER = "이 분야의 배경 지식이 있는 연구자";
export function defaultResearchSettings(settings: Pick<Settings, "aiProvider">, question = ""): ResearchSettings {
  return {
    question,
    brief: "",
    reader: RESEARCH_READER,
    depth: "standard",
    scope: { kind: "shelf" },
    expand: true,
    maxNew: DEPTHS.standard.maxNew,
    useBrowser: false,
    waitForPdfs: false,
    pauseAtPlan: false,
    routes: defaultRoutes(settings),
    maxCalls: 300,
  };
}

/** Steps run in this order; "continue" runs from the first unfinished one. */
export const RESEARCH_STEPS = ["plan", "collect", "expand", "synthesize", "write", "review", "render"] as const;
export type ResearchStep = (typeof RESEARCH_STEPS)[number];
export const RESEARCH_STEP_NAMES: Record<ResearchStep, string> = {
  plan: "질문 분해",
  collect: "서고 근거",
  expand: "새 논문 보강",
  synthesize: "쟁점·목차",
  write: "집필",
  review: "비평·검증",
  render: "파일 만들기",
};
export interface ResearchJob {
  step: ResearchStep;
  status: JobStatus;
  message: string;
  done: number;
  total: number;
  calls: number;
  startedAt: string;
  updatedAt: string;
}
export interface Research {
  id: string;
  projectId: string;
  title: string;
  workspace: string;
  settings: ResearchSettings;
  completed: Partial<Record<ResearchStep, string>>;
  job: ResearchJob | null;
  createdAt: string;
  updatedAt: string;
}

export interface ResearchGap {
  need: string;
  query: string;
}
export interface ResearchQuestion {
  id: string;
  question: string;
  /** Why the main question needs it. */
  why: string;
  /** English searches of the shelf; `counter` looks for results against the expected answer. */
  queries: string[];
  counter: string;
  /** What the evidence says so far, and what it lacks. */
  finding: string;
  sufficient: boolean | null;
  gaps: ResearchGap[];
  /** Collected from the shelf. */
  collected: boolean;
  error: string;
}

/** Where a paper's text was read: the PDF, PMC's full text, or only its abstract. */
export type ResearchBasis = "pdf" | "pmc" | "abstract" | "none";
export const RESEARCH_BASIS: Record<ResearchBasis, string> = {
  pdf: "PDF 본문",
  pmc: "PMC 전문",
  abstract: "초록만",
  none: "본문 없음",
};
export type EvidenceStance = "supports" | "opposes" | "mixed" | "context";
export const STANCES: Record<EvidenceStance, string> = { supports: "지지", opposes: "반대", mixed: "엇갈림", context: "배경" };
export interface ResearchEvidence {
  /** "E12". */
  id: string;
  /** The paper's citation key in this report. */
  key: string;
  questions: string[];
  claim: string;
  /** An excerpt found in the text, in its original language. */
  quote: string;
  /** "무작위 대조 시험", "동물 실험" … as the passage shows it. */
  kind: string;
  stance: EvidenceStance;
  basis: ResearchBasis;
  /** The PDF the page belongs to: a paper may hold a preprint and the published version. */
  attachmentId?: string | null;
  /** 1-based PDF page; null for PMC full text and abstracts. */
  page: number | null;
  pageEnd: number | null;
  section: string;
  /** The passage around the quote, for writing and checking; left out of views. */
  text?: string;
}

export interface ResearchRequest {
  /** needed: no full text could be had. waived: the person does without it. */
  status: "needed" | "waived";
  /** Why the download failed. */
  message: string;
  /** PDFs already tried that gave no text (scans, damaged files); only another file counts as received. */
  tried?: string[];
}
export type ResearchPaperOrigin = "shelf" | "archive" | "new";
export const RESEARCH_ORIGINS: Record<ResearchPaperOrigin, string> = { shelf: "서고", archive: "아카이브", new: "새로 추가" };
export interface ResearchPaper {
  key: string;
  /** Null once the paper was deleted from the library; the citation stays. */
  workId: string | null;
  title: string;
  authors: string[];
  year: number | null;
  venue: string;
  doi: string | null;
  origin: ResearchPaperOrigin;
  basis: ResearchBasis;
  /** For added papers: why, for which questions, and whether the answer depends on it. */
  reason: string;
  questions: string[];
  essential: boolean;
  request: ResearchRequest | null;
  addedAt: string;
}
/** A paper as the workspace shows it. */
export interface ResearchPaperView extends ResearchPaper {
  evidence: number;
  cited: boolean;
  /** A PDF has arrived since the paper was read. */
  received: boolean;
}

export interface ResearchTension {
  issue: string;
  sides: { position: string; evidence: string[] }[];
  /** Which side the evidence favours and why, or why it cannot be settled. */
  assessment: string;
}
export type Confidence = "high" | "moderate" | "low";
export const CONFIDENCE: Record<Confidence, string> = { high: "높음", moderate: "보통", low: "낮음" };
export interface ResearchSection {
  uid: string;
  title: string;
  thesis: string;
  evidence: string[];
  summary: string;
  written: boolean;
  problem: string;
}
export interface ResearchSynthesis {
  title: string;
  /** The position the evidence supports, stated before writing. */
  answer: string;
  confidence: Confidence;
  tensions: ResearchTension[];
  limitations: string[];
  sections: ResearchSection[];
  /** Evidence the report was planned from, when the ledger was too long to use whole. */
  considered?: number;
}

export type FlagKind = "partial" | "uncited" | "removed" | "fixed" | "numbers" | "unchecked";
export const FLAGS: Record<FlagKind, string> = {
  removed: "뺀 문장",
  fixed: "고친 문장",
  partial: "일부만 뒷받침",
  uncited: "근거 없음",
  numbers: "수치 확인 필요",
  unchecked: "확인하지 못함",
};
/** Kinds the person should look at; the rest record what was already done. */
export const OPEN_FLAGS: FlagKind[] = ["partial", "uncited", "numbers", "unchecked"];
export interface ResearchFlag {
  kind: FlagKind;
  /** Section uid, or "summary". */
  section: string;
  text: string;
  note: string;
}
export interface ResearchReview {
  /** Sentences that cite evidence, and how many were judged supported as they stand at the end. */
  cited: number;
  supported: number;
  edits: { section: string; reason: string }[];
  flags: ResearchFlag[];
}
export interface ResearchOutputs {
  markdown: string | null;
  bib: string | null;
  epub: string | null;
  pdf: string | null;
  renderedAt: string | null;
  errors: string[];
}
export interface ResearchCoverage {
  /** Indexed PDFs in the whole shelf, of all PDFs there. */
  docs: number;
  total: number;
  semantic: boolean;
  /** Papers in the chosen scope; null for the whole shelf. */
  scope: number | null;
}
export interface ResearchSummary {
  id: string;
  title: string;
  question: string;
  depth: ResearchDepth;
  papers: number;
  /** Papers waiting for a manual download. */
  requests: number;
  done: boolean;
  job: ResearchJob | null;
  updatedAt: string;
}
export interface ResearchView {
  research: Research;
  questions: ResearchQuestion[];
  papers: ResearchPaperView[];
  evidence: ResearchEvidence[];
  synthesis: ResearchSynthesis | null;
  /** Report texts by section uid, "summary" included. */
  texts: Record<string, string>;
  review: ResearchReview | null;
  outputs: ResearchOutputs;
  coverage: ResearchCoverage | null;
  scopeName: string;
}

// --- evidence markers in report text ---

/** "[E3]" or "[E3; E10]" with the space before it. */
const MARK = /\s*\[\s*(E\d+(?:\s*[;,]\s*E\d+)*)\s*\]/g;
export const evidenceIds = (text: string): string[] => [
  ...new Set([...text.matchAll(MARK)].flatMap((m) => m[1].split(/\s*[;,]\s*/))),
];
/** "[E3–E5]" as "[E3; E4; E5]", which is how markers are read everywhere else. */
export const expandRanges = (text: string) =>
  text.replace(/\[[^\]\n]*\bE\d+[^\]\n]*\]/g, (mark) =>
    mark.replace(/E(\d+)\s*[–—-]\s*E?(\d+)/g, (range, a: string, b: string) => {
      const from = Number(a), to = Number(b);
      return to > from && to - from <= 20 ? Array.from({ length: to - from + 1 }, (_, i) => `E${from + i}`).join("; ") : range;
    }),
  );
export const withoutMarks = (text: string) => text.replace(MARK, "");
/** Rewrites each marker from the ids in it; a marker left with nothing disappears. */
export const mapMarks = (text: string, render: (ids: string[]) => string) =>
  text.replace(MARK, (whole, ids: string) => {
    const out = render(ids.split(/\s*[;,]\s*/));
    return out ? `${/^\s/.test(whole) ? " " : ""}${out}` : "";
  });

/** Section uids in reading order, the summary first. */
export const reportOrder = (synthesis: ResearchSynthesis | null) => ["summary", ...(synthesis?.sections.map((s) => s.uid) ?? [])];
/** Papers numbered by first citation, as the rendered report numbers them. */
export function citationNumbers(texts: string[], keyOf: Map<string, string>): Map<string, number> {
  const numbers = new Map<string, number>();
  for (const id of texts.flatMap((t) => [...t.matchAll(MARK)].flatMap((m) => m[1].split(/\s*[;,]\s*/)))) {
    const key = keyOf.get(id);
    if (key && !numbers.has(key)) numbers.set(key, numbers.size + 1);
  }
  return numbers;
}
