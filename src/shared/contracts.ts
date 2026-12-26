import { z } from "zod";
import type { CodexStatus, CodexModel } from "./codex";
import type { ClaudeStatus } from "./claude";
import type { Research, ResearchView } from "./research";
import type { Genealogy, GenealogySummary, GenealogyView, Outline } from "./genealogy";
import type { ChatSession, ChatThreadSummary } from "./chat";
import type { PassageAnswer, PassageSearchResult, PassageStatus } from "./passages";
import type { ScreeningJob, ScreeningSnapshot } from "./screening";
import type { EvidenceJob, EvidenceTableConfig, EvidenceTableView } from "./evidence";
import type { ScholarPenState } from "./scholarpen";
import type { ShelfAdoptResult, ShelfMovePreview, ShelfStatusResult, ShelfRelated, ShelfSearchResult, ShelfCandidate, ParsedFilename, ShelfFileInfo, ShelfSortResult, ShelfSortView, ShelfLeafList, ShelfReclassDraft, ShelfReclassResult, ShelfReclassView } from "./shelf";
import type { PublishedUndoResult, PublishedView } from "./published";
import type {
  Snapshot,
  ListResult,
  WorkView,
  Run,
  ImportPreview,
  ImportResult,
  Attachment,
  Settings,
  Project,
  ProjectStats,
  PdfDownloadPreview,
  MissingPdfs,
  PdfExportPreview,
  PdfExportResult,
  Collection,
  ClassificationJob,
  SeedProfile,
  AppEvent,
  Result,
  Work,
  LibraryState,
  OutsideWorks,
  WorkLinks,
} from "./types";
const id = z.string().min(1).max(160);
/** A leaf to add while filing; the service checks the name and the domain against the shelf. */
const newLeaf = z.object({ domain: z.string().max(500), name: z.string().max(500), def: z.string().max(2000).default("") });
/** Generous: `base` echoes rules a person keeps by hand in taxonomy.json. */
const ruleLines = z.array(z.string().max(1000)).max(200);
const leafRules = z.object({ def: z.string().max(2000), incl: ruleLines, excl: ruleLines });
/** A reclassification's leaf with its rules, and the changed rules of leaves it overlaps. */
const reclassTarget = {
  leaf: leafRules.extend({ domain: z.string().max(500), name: z.string().trim().min(1).max(500) }),
  edits: z.array(leafRules.extend({ path: z.string().min(1).max(1000), base: leafRules })).max(10).default([]),
};
const chatContext = z.discriminatedUnion("kind", [z.object({ kind: z.literal("abstract") }).strict(), z.object({ kind: z.literal("pdf-fulltext"), attachmentId: id }).strict()]);
const chatTarget = { projectId: id, workId: id, context: chatContext.optional(), threadId: id.optional() };
const pdfTarget = { projectId: id, workId: id, attachmentId: id };
const ids = z.array(id).max(10000);
const text = z.string().max(20000);
const trashTarget = z.object({
  projectId: id,
  target: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("selected"), ids: ids.min(1) }),
    z.object({ kind: z.literal("all") }),
  ]),
});
const downloadTarget = z.object({
  projectId: id,
  scope: z.enum(["archive", "selected", "topic", "unclassified", "collection"]),
  ids: ids.default([]),
  scopeId: id.optional(),
  includeBooks: z.boolean().default(false),
  useBrowser: z.boolean().default(false),
  downloadDirectory: z.string().min(1).max(4096).optional(),
  useSciHub: z.boolean().optional(),
  sciHubMirrors: z.array(z.string().max(500)).max(10).optional(),
});
const exportSelection = z.object({
  projectId: id,
  scope: z.enum(["selected", "project", "all", "collection"]),
  ids: ids.default([]),
  collectionId: id.optional(),
});
export const filtersSchema = z.object({
  reading: z.enum(["unread", "planned", "reading", "read"]).optional(),
  strictness: z.enum(["strict", "balanced", "broad"]),
  relevance: z.boolean(),
  minCitations: z.number().min(0).max(1e9),
  yearFrom: z.number().int().min(1000).max(2200).nullable(),
  yearTo: z.number().int().min(1000).max(2200).nullable(),
  unknownYear: z.boolean(),
  types: z.array(z.string().max(80)).max(30),
  include: z.string().max(1000),
  exclude: z.string().max(1000),
  minShared: z.number().int().min(1).max(10000),
  hasAbstract: z.boolean(),
  hasPdf: z.boolean(),
  openAccess: z.boolean(),
  hideSaved: z.boolean(),
  hideExcluded: z.boolean(),
  hideRetracted: z.boolean(),
  shelf: z.enum(["all", "hide", "only"]).optional(),
  /** 조건 반전 (NOT): lists the papers that fail the conditions instead of the ones that meet them. */
  negate: z.boolean().optional(),
  /** AI 추천: papers with one of these recommendations ("none": not screened). */
  screen: z.array(z.enum(["include", "maybe", "exclude", "none"])).max(4).optional(),
  /** 논문 성격: papers of one of these types or with one of these contributions. */
  character: z.array(z.enum(["R", "M", "O", "concept", "origin", "debate", "method", "primary", "rebuttal"])).max(9).optional(),
  /** 목적 역할: papers that can play a role for the project's purpose, or that cannot. */
  role: z.array(z.enum(["fits", "none"])).max(2).optional(),
  /** 탐색 역할: a discovery run's foundations, influential follow-ups or latest papers. */
  structure: z.array(z.enum(["foundation", "followup", "latest"])).max(3).optional(),
});
const metadata = z
  .object({
    title: z.string().trim().min(1).max(5000).optional(),
    authors: z.array(z.string().max(500)).max(1000).optional(),
    year: z.number().int().min(1000).max(2200).nullable().optional(),
    doi: z.string().max(1000).nullable().optional(),
    venue: z.string().max(2000).optional(),
    type: z.string().max(80).optional(),
    abstract: text.nullable().optional(),
    volume: z.string().max(80).optional(),
    issue: z.string().max(80).optional(),
    pages: z.string().max(80).optional(),
    publisher: z.string().max(500).optional(),
  })
  .strict();
const state = z
  .object({
    screening: z.enum(["pending", "included", "excluded", "trash"]).optional(),
    reading: z.enum(["unread", "planned", "reading", "read"]).optional(),
    starred: z.boolean().optional(),
    tags: z.array(z.string().max(100)).max(100).optional(),
    note: text.optional(),
    reason: z.string().max(2000).optional(),
  })
  .strict();
const route = z.object({ provider: z.enum(["codex", "claude", "ollama"]), model: z.string().trim().max(120) });
export const genealogySettingsSchema = z.object({
  question: z.string().max(4000),
  reader: z.string().trim().max(300),
  expansion: z.enum(["off", "suggest", "auto"]),
  perRound: z.number().int().min(1).max(50),
  rounds: z.number().int().min(0).max(10),
  growth: z.number().min(0).max(5),
  routes: z.object({ light: route, cards: route, write: route }),
  pauseAtOutline: z.boolean(),
  fetchPdfs: z.boolean(),
  useBrowser: z.boolean(),
  maxCalls: z.number().int().min(10).max(5000),
  concurrency: z.number().int().min(1).max(8),
  csl: z.string().max(4096),
});
export const researchSettingsSchema = z.object({
  question: z.string().trim().min(5).max(4000),
  brief: z.string().max(4000),
  reader: z.string().trim().max(300),
  depth: z.enum(["quick", "standard", "deep"]),
  scope: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("shelf") }),
    z.object({ kind: z.literal("folder"), folderId: id }),
    z.object({ kind: z.literal("archive") }),
    z.object({ kind: z.literal("collection"), collectionId: id }),
  ]),
  expand: z.boolean(),
  maxNew: z.number().int().min(0).max(100),
  useBrowser: z.boolean(),
  waitForPdfs: z.boolean(),
  pauseAtPlan: z.boolean(),
  routes: z.object({ light: route, cards: route, write: route }),
  maxCalls: z.number().int().min(10).max(5000),
});
const criterion = z.object({ id: z.string().max(40).default(""), text: z.string().max(500) });
const roleQuestion = z.object({ id: z.string().max(40).default(""), label: z.string().max(80).default(""), question: z.string().max(500) });
const screeningMode = z.enum(["two-stage", "decision", "generative"]);
export const screeningProfileSchema = z.object({
  purpose: z.enum(["genealogy", "original", "custom"]),
  custom: z.object({ label: z.string().max(80), questions: z.array(roleQuestion).max(12) }),
  intent: z.string().max(2000),
  include: z.array(criterion).max(20),
  includeMode: z.enum(["any", "all"]),
  exclude: z.array(criterion).max(20),
  suggestions: z.array(z.object({ id: z.string().max(40), text: z.string().max(300), workId: id, createdAt: z.string().max(40) })).max(30),
  mode: screeningMode,
  decisionModel: z.string().trim().min(1).max(80),
});
const screeningTarget = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("run"), runId: id }),
  z.object({ kind: z.literal("archive") }),
  z.object({ kind: z.literal("collection"), collectionId: id }),
  z.object({ kind: z.literal("ids"), ids: ids.min(1) }),
]);
const evidenceTarget = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("archive") }),
  z.object({ kind: z.literal("collection"), collectionId: id }),
  z.object({ kind: z.literal("ids"), ids: ids.min(1) }),
]);
const genealogyStep = z.enum(["prepare", "cards", "gaps", "outline", "write", "check", "render"]);
export const schemas = {
  snapshot: z.object({ projectId: id.optional() }),
  classifyArchive: z.object({ projectId: id }),
  /** A project's screening criteria, purpose and the state of its screening job. */
  screeningState: z.object({ projectId: id }),
  /** Changing the intent or a criterion marks earlier judgments stale. */
  screeningSave: z.object({ projectId: id, profile: screeningProfileSchema.partial() }),
  /** Screens papers against the criteria; the AI only recommends. */
  screeningStart: z.object({ projectId: id, target: screeningTarget, fresh: z.boolean().default(false) }),
  screeningCancel: z.object({ projectId: id }),
  /** Compares the screening configurations on the person's own archive and trash. */
  screeningEvaluate: z.object({ projectId: id, size: z.number().int().min(5).max(200).default(40), modes: z.array(screeningMode).min(1).max(3).default(["decision", "two-stage", "generative"]) }),
  /** An AI draft of the intent and criteria; nothing is saved until the person saves it. */
  screeningDraft: z.object({ projectId: id }),
  /** Archives the papers recommended for inclusion, only when the person asks; `preview` only counts them. */
  screeningAccept: z.object({ projectId: id, target: screeningTarget, preview: z.boolean().default(true) }),
  /** A one-line reason for turning a recommendation down, kept as a proposed exclusion criterion. */
  screeningSuggest: z.object({ projectId: id, workId: id, reason: z.string().trim().min(1).max(300) }),
  /** A project's evidence table for its archive, a collection or chosen papers. */
  evidenceTable: z.object({ projectId: id, target: evidenceTarget }),
  /** The table's columns: name and what to find. Redefining a column marks filled rows stale. */
  evidenceColumns: z.object({ projectId: id, columns: z.array(z.object({ id: z.string().max(40).default(""), name: z.string().trim().max(40), seek: z.string().max(300), query: z.string().max(300).default("") })).max(16) }),
  /** Fills missing, stale and abstract-only rows; `fresh` fills every row again. */
  evidenceFill: z.object({ projectId: id, target: evidenceTarget, fresh: z.boolean().default(false) }),
  evidenceCancel: z.object({ projectId: id }),
  /** Saves the table as CSV (one line per cell) or Markdown; the window asks where. */
  exportEvidence: z.object({ projectId: id, target: evidenceTarget, format: z.enum(["csv", "md"]) }),
  /** The ScholarPen shared folder, its project folders and which project each is linked to. */
  scholarpenState: z.object({}),
  chooseScholarPenRoot: z.object({}),
  /** Sets the shared folder; null forgets it. Links stay and work again once it is set back. */
  scholarpenConfigure: z.object({ root: z.string().trim().min(1).max(4096).nullable() }),
  /** Links a project to a folder under the shared root (made first with `create`); null unlinks. */
  projectLink: z.object({ projectId: id, folder: z.string().trim().min(1).max(255).nullable(), create: z.boolean().default(false) }),
  /** A project for an unlinked ScholarPen folder, with its references.bib in the archive. */
  projectFromFolder: z.object({ folder: z.string().trim().min(1).max(255) }),
  /** Writes the linked folder's .researchbunny files now. */
  projectSync: z.object({ projectId: id }),
  /** The person's own reading of a paper's type and contributions. */
  characterSet: z.object({ workId: id, type: z.enum(["R", "M", "O"]).nullable(), contributions: z.array(z.enum(["concept", "origin", "debate", "method", "primary", "rebuttal"])).max(6) }),
  cancelClassification: z.object({ projectId: id }),
  createProject: z.object({
    name: z.string().trim().min(1).max(160),
    question: text.default(""),
  }),
  updateProject: z.object({
    projectId: id,
    name: z.string().trim().min(1).max(160),
    /** Left out, the research question stays as it is. */
    question: text.optional(),
  }),
  projectStats: z.object({}),
  deleteProject: z.object({ projectId: id }),
  createCollection: z.object({
    projectId: id,
    name: z.string().trim().min(1).max(160),
    parentId: id.nullable().default(null),
  }),
  collectionMembers: z.object({
    projectId: id,
    collectionId: id,
    ids,
    remove: z.boolean().default(false),
  }),
  list: z.object({
    projectId: id,
    scope: z.enum([
      "archive",
      "pending",
      "starred",
      "reading",
      "trash",
      "excluded",
      "run",
      "collection",
      "topic",
      "unclassified",
      "shelf",
    ]),
    scopeId: id.optional(),
    query: z.string().max(1000).default(""),
    filters: filtersSchema,
    showHidden: z.boolean().default(false),
    offset: z.number().int().min(0).default(0),
    limit: z.number().int().min(1).max(500).default(100),
    sort: z
      .enum(["rank", "similarity", "year", "citations"])
      .default("rank"),
    graph: z.boolean().default(false),
  }),
  inspect: z.object({ projectId: id, workId: id, runId: id.optional() }),
  mutateWorks: z.object({ projectId: id, ids, patch: state }),
  restoreWorks: z.object({ projectId: id, ids }),
  unarchiveWorks: z.object({ projectId: id, ids }),
  trashWorks: z.object({ projectId: id, ids, keepCollected: z.boolean().default(false) }),
  clearPending: z.object({ projectId: id }),
  /** Drops the papers from the project only; shelf PDFs are never touched. */
  deleteTrashedWorks: trashTarget,
  previewTrashDeletion: trashTarget,
  editWork: z.object({ workId: id, patch: metadata }),
  manualWork: z.object({ projectId: id, metadata }),
  setSeeds: z.object({
    projectId: id,
    ids: ids.max(100),
    question: text,
    /** Left out, the queries carry over while the question is unchanged and are written again when it changes. */
    queries: z.array(z.string().trim().max(300)).max(50).optional(),
    groups: z.record(z.string().max(100), ids).default({}),
  }),
  seedQueries: z.object({ projectId: id, question: text }),
  startRun: z.object({
    projectId: id,
    mode: z.enum([
      "search",
      "related",
      "references",
      "citedBy",
      "commonReferences",
      "commonCiting",
      "ai",
    ]),
    query: z.string().trim().max(2000),
    ids: ids,
    filters: filtersSchema,
    sort: z.enum(["relevance", "citations", "year"]).default("relevance"),
    parentId: id.optional(),
    semantic: z.boolean().default(false),
    shelfOnly: z.boolean().default(false),
    /** A search's source; other modes follow citations and ignore it. */
    source: z.enum(["openalex", "pubmed"]).default("openalex"),
  }),
  controlRun: z.object({
    runId: id,
    action: z.enum(["cancel", "resume", "more", "skip"]),
    useBrowser: z.boolean().optional(),
    downloadDirectory: z.string().min(1).max(4096).optional(),
    useSciHub: z.boolean().optional(),
  }),
  previewBib: z.object({ text: z.string().max(20_000_000) }),
  importBib: z.object({
    projectId: id,
    token: id,
    collectionId: id.optional(),
  }),
  chooseBib: z.object({}),
  chooseDownloadDirectory: z.object({}),
  openChromeLogin: z.object({}),
  choosePdfMatch: z.object({ projectId: id }),
  choosePdf: z.object({
    projectId: id,
    folder: z.boolean().default(false),
    mode: z.enum(["managed", "linked", "metadata"]).default("managed"),
    collectionId: id.optional(),
    mapFolders: z.boolean().default(false),
    workId: id.optional(),
  }),
  attachments: z.object({ workId: id }),
  pdfInfo: z.object(pdfTarget).strict(),
  pdfReadChunk: z.object({ ...pdfTarget, offset: z.number().int().min(0), length: z.number().int().min(1).max(512 * 1024) }).strict(),
  pdfDownloadPreview: downloadTarget,
  missingPdfs: downloadTarget,
  downloadPdfs: downloadTarget,
  importItems: z.object({ runId: id }),
  attachmentAction: z.object({
    attachmentId: id,
    action: z.enum(["open", "reveal", "relink"]),
  }),
  exportBib: z.object({
    projectId: id,
    scope: z.enum(["selected", "project", "all", "collection"]),
    ids: ids.default([]),
    collectionId: id.optional(),
    includeNotes: z.boolean().default(false),
    includeFiles: z.boolean().default(false),
  }),
  exportPreview: exportSelection,
  pdfExportPreview: exportSelection,
  exportPdfs: z.object({
    targets: z.array(z.object({ projectId: id, ids: ids.min(1) })).min(1).max(1000),
  }),
  backup: z.object({
    includeAttachments: z.boolean(),
    includeLinked: z.boolean(),
  }),
  restoreBackup: z.object({}),
  codexStatus: z.object({}),
  codexModels: z.object({}),
  codexLogin: z.object({}),
  codexCancelLogin: z.object({}),
  codexLogout: z.object({}),
  claudeStatus: z.object({}),
  claudeModels: z.object({}),
  claudeLogin: z.object({}),
  claudeCancelLogin: z.object({}),
  claudeLogout: z.object({}),
  genealogies: z.object({ projectId: id }),
  genealogyCreate: z.object({
    projectId: id,
    collectionId: id,
    title: z.string().trim().min(1).max(200),
    settings: genealogySettingsSchema.partial().default({}),
    workspace: z.string().min(1).max(4096).optional(),
  }),
  genealogyView: z.object({ id }),
  genealogyUpdate: z.object({ id, title: z.string().trim().min(1).max(200).optional(), settings: genealogySettingsSchema.partial().optional() }),
  genealogyType: z.object({ id, workId: id, type: z.enum(["R", "M", "O", "P"]) }),
  genealogyStart: z.object({ id, step: z.union([genealogyStep, z.literal("continue")]), auto: z.boolean().default(true) }),
  genealogyCancel: z.object({ id }),
  genealogyCandidate: z.object({ id, candidateId: z.string().min(1).max(200), action: z.enum(["accept", "reject", "reset"]) }),
  genealogyRemovePaper: z.object({ id, workId: id }),
  genealogyOutlineSave: z.object({ id, markdown: z.string().max(2_000_000).optional() }),
  genealogyApprove: z.object({ id }),
  genealogyChapter: z.object({ id, file: z.string().min(1).max(300) }),
  genealogyRewrite: z.object({ id, uid: id }),
  genealogyOpenOutput: z.object({ id, kind: z.enum(["epub", "pdf", "markdown", "bib"]) }),
  genealogyDelete: z.object({ id }),
  genealogyReveal: z.object({ id }),
  chooseGenealogyFolder: z.object({}),
  /** A deep report on a question; it starts at once unless `start` is false. */
  researchCreate: z.object({ projectId: id, settings: researchSettingsSchema.partial().required({ question: true }), start: z.boolean().default(true) }),
  researchView: z.object({ id }),
  researchUpdate: z.object({ id, title: z.string().trim().min(1).max(200).optional(), settings: researchSettingsSchema.partial().optional() }),
  /** continue: from the first unfinished step. update: take in full texts that arrived and write anew. render: files only. */
  researchStart: z.object({ id, mode: z.enum(["continue", "update", "render"]).default("continue") }),
  researchCancel: z.object({ id }),
  /** The person's questions and searches; what was collected for the earlier ones is dropped. */
  researchPlanSave: z.object({ id, questions: z.array(z.object({ id: z.string().max(20).optional(), question: z.string().trim().min(3).max(500), queries: z.array(z.string().trim().max(200)).max(6), counter: z.string().trim().max(200).default("") })).min(1).max(15) }),
  /** Do without a paper that has to be downloaded by hand, or ask for it again. */
  researchRequest: z.object({ id, key: z.string().min(1).max(300), waived: z.boolean() }),
  /** Changes one section as asked, checks its citations and makes the files again. */
  researchRewrite: z.object({ id, uid: id, request: z.string().trim().min(2).max(2000) }),
  researchOpenOutput: z.object({ id, kind: z.enum(["epub", "pdf", "markdown", "bib"]) }),
  researchReveal: z.object({ id }),
  researchDelete: z.object({ id }),
  ollamaModels: z.object({}),
  chatSession: z.object(chatTarget),
  chatSend: z.object({ ...chatTarget, requestId: id, message: z.string().trim().min(1).max(8000), searchEnabled: z.boolean() }),
  chatCancel: z.object({ ...chatTarget, requestId: id }),
  chatClear: z.object(chatTarget),
  chatThreads: z.object(chatTarget),
  chatOpenSource: z.object({ ...chatTarget, messageId: id, index: z.number().int().min(0).max(20) }),
  saveSettings: z.object({
    linkedDiscoveries: z.boolean().optional(),
    aiProvider: z.enum(["ollama", "codex", "openai", "claude"]).optional(),
    ollamaModel: z.string().trim().min(1).max(120).optional(),
    codexModel: z.string().trim().max(120).default(""),
    claudeModel: z.string().trim().max(120).default(""),
    openalexKey: z.string().max(1000).optional(),
    openaiKey: z.string().max(1000).optional(),
    ollamaKey: z.string().max(1000).optional(),
    pubmedKey: z.string().max(1000).optional(),
    tinyfishKey: z.string().max(1000).optional(),
    model: z.string().trim().min(1).max(120),
    aiEnabled: z.boolean(),
    theme: z.enum(["system", "light", "dark"]),
    aiMaxInputTokens: z.number().int().min(1000).max(100000),
    aiMaxOutputTokens: z.number().int().min(500).max(16000),
    aiBudgetUsd: z.number().min(0.01).max(100),
    inputPricePerMillion: z.number().min(0).max(1000),
    outputPricePerMillion: z.number().min(0).max(1000),
  }),
  testConnection: z.object({ provider: z.enum(["openalex", "openai", "ollama", "pubmed", "tinyfish"]) }),
  openExternal: z.object({
    workId: id.optional(),
    kind: z.enum([
      "linked-discoveries",
      "doi",
      "source",
      "oa",
      "openalex-settings",
      "openai-settings",
      "ollama-settings",
      "pubmed-settings",
      "tinyfish-settings",
      "data-folder",
    ]),
  }),
  saveUi: z.object({
    projectId: id,
    value: z
      .record(z.string(), z.unknown())
      .refine((v) => JSON.stringify(v).length < 1_000_000),
  }),
  undo: z.object({ projectId: id }),
  shelfStatus: z.object({}),
  shelfConfigure: z.object({
    path: z.string().trim().min(1).max(4096),
    exclude: z.array(z.string().trim().min(1).max(200)).max(100).optional(),
    model: z.string().trim().min(1).max(200).optional(),
    ollamaUrl: z.string().trim().min(1).max(500).optional(),
  }),
  shelfMovePreview: z.object({ path: z.string().trim().min(1).max(4096) }),
  chooseShelfRoot: z.object({}),
  shelfControl: z.object({ action: z.enum(["pause", "resume", "cancel", "retryFailed", "reresolve", "reembed", "confirmMissing", "scan", "reindex"]) }),
  shelfPull: z.object({}),
  shelfAdopt: z.object({}),
  shelfRelated: z.object({ projectId: id, workId: id, limit: z.number().int().min(1).max(50).default(10), otherFoldersOnly: z.boolean().default(false) }),
  shelfSearch: z.object({ projectId: id, query: z.string().trim().min(1).max(2000), limit: z.number().int().min(1).max(200).default(30) }),
  /** Passages of shelf PDFs for a question or keywords, within a shelf folder (default: the whole shelf). */
  passageSearch: z.object({ projectId: id, query: z.string().trim().min(1).max(2000), folderId: id.optional(), limit: z.number().int().min(1).max(100).default(40) }),
  passageStatus: z.object({}),
  passageControl: z.object({ action: z.enum(["pause", "resume", "run"]) }),
  /** Answer a question from the shelf's passages. `askId` names the request for progress events and cancelling. */
  passageAsk: z.object({ projectId: id, question: z.string().trim().min(2).max(2000), folderId: id.optional(), askId: z.string().uuid(), fresh: z.boolean().default(false) }),
  passageAskCancel: z.object({ askId: z.string().uuid() }),
  /** One paper's references, citing papers or related papers, listed in the inspector. Nothing joins the project until it is saved. */
  workLinks: z.object({
    projectId: id,
    workId: id,
    mode: z.enum(["related", "references", "citedBy"]),
    sort: z.enum(["citations", "year"]).default("citations"),
    /** The next OpenAlex page of citing papers. */
    cursor: z.string().min(1).max(2000).optional(),
    /** Related shelf papers from folders other than this paper's own. */
    otherFolders: z.boolean().default(false),
  }),
  /** Works that many of these papers cite and the list lacks, fetched from OpenAlex when unknown. Nothing joins the project. */
  flowOutside: z.object({ projectId: id, ids: z.array(id).min(1).max(20000) }),
  shelfFile: z.object({ fileId: id }),
  shelfResolve: z.object({ fileId: id, action: z.enum(["candidate", "doi", "keep"]), value: z.string().trim().max(1000).optional() }),
  shelfReveal: z.object({ fileId: id }),
  shelfLink: z.object({ projectId: id, workId: id, fileId: id }),
  shelfSortState: z.object({}),
  shelfSortStart: z.object({ uncategorized: z.boolean().default(false) }),
  shelfSortCancel: z.object({}),
  shelfSortApply: z.object({
    items: z.array(z.object({ fileId: id, target: z.string().trim().min(1).max(1000) })).min(1).max(10000),
    /** New leaves some items go to, made before anything moves. */
    create: z.array(newLeaf).max(100).default([]),
  }),
  /** Folders to file papers into by hand: the taxonomy's domains and leaves. */
  shelfLeaves: z.object({}),
  /** File 미분류 papers into a leaf the user picked, or into a new leaf made first. No AI decides. */
  shelfFileInto: z.object({
    workIds: z.array(id).min(1).max(10000),
    target: z.string().trim().min(1).max(1000).optional(),
    create: newLeaf.optional(),
  }).refine((p) => !p.target !== !p.create, { message: "target 또는 create 중 하나만 지정하세요." }),
  /** An AI draft of a new leaf's one-line definition from the papers about to go there. */
  shelfLeafDraft: z.object({
    workIds: z.array(id).max(200).default([]),
    fileIds: z.array(id).max(200).default([]),
    domain: z.string().max(500),
    name: z.string().trim().min(1).max(500),
  }),
  /** 재분류: the saved proposal, folders the taxonomy does not know, and what can be undone. */
  shelfReclassState: z.object({}),
  /** An AI draft of a leaf's rules, and of the rules it changes in leaves it overlaps. `note`: the user's own words. */
  shelfReclassDraft: z.object({ domain: z.string().max(500), name: z.string().trim().min(1).max(500), note: z.string().trim().max(2000).default("") }),
  shelfReclassStart: z.object(reclassTarget),
  shelfReclassCancel: z.object({}),
  /** Write the rules and move the approved papers; no papers just registers the leaf. */
  shelfReclassApply: z.object({ ...reclassTarget, fileIds: z.array(id).max(10000) }),
  shelfReclassUndo: z.object({}),
  shelfReclassIgnore: z.object({ path: z.string().min(1).max(1000), ignored: z.boolean() }),
  /** 출판본 확인: preprints that have been published, and the replacements that can be undone. */
  publishedState: z.object({}),
  publishedCheck: z.object({}),
  publishedCancel: z.object({}),
  publishedApply: z.object({ workIds: z.array(id).min(1).max(5000), useBrowser: z.boolean().default(false) }),
  publishedUndo: z.object({ id }),
  /** Without a paper, `ignored: false` shows every hidden one again. */
  publishedIgnore: z.object({ workId: id.optional(), ignored: z.boolean() }),
  /** The published version's page, in the person's browser. */
  publishedOpen: z.object({ workId: id }),
  duplicates: z.object({ workId: id }),
  merge: z.object({ keepId: id, removeId: id }),
  undoMerge: z.object({}),
};
export type Command = keyof typeof schemas;
/**
 * Commands that only read. Everything else is followed by a "changed" event, on which the
 * window loads its snapshot, list and inspector again, so a command listed here must not
 * change anything those show.
 */
const READ_ONLY = new Set<Command>([
  "pdfInfo", "pdfReadChunk", "chatThreads", "chatSession", "chatSend", "chatCancel", "chatClear", "chatOpenSource", "ollamaModels",
  "claudeStatus", "claudeModels", "codexModels", "genealogies", "genealogyView", "genealogyReveal", "chooseGenealogyFolder", "genealogyChapter", "genealogyOpenOutput",
  "researchView", "researchOpenOutput", "researchReveal",
  "screeningState", "screeningDraft", "evidenceTable", "exportEvidence", "scholarpenState",
  "snapshot", "projectStats", "list", "inspect", "attachments", "saveUi", "duplicates", "exportPreview", "pdfExportPreview", "pdfDownloadPreview",
  "missingPdfs", "openChromeLogin", "shelfStatus", "shelfMovePreview", "shelfRelated", "shelfSearch", "workLinks", "flowOutside", "shelfFile", "shelfReveal",
  "chooseShelfRoot", "shelfSortState", "shelfLeaves", "shelfLeafDraft", "shelfReclassState", "shelfReclassDraft",
  "publishedState", "publishedCheck", "publishedCancel", "publishedOpen",
  "passageSearch", "passageAsk", "passageAskCancel", "passageStatus", "importItems", "previewTrashDeletion", "previewBib", "seedQueries",
  "testConnection", "openExternal",
]);
/** Polled while signing in: worth a refresh only when what they report changes. */
const STATUS = new Set<Command>(["codexStatus"]);
const lastStatus = new Map<Command, string>();
/** Whether the window should reload after this command returned `data`. */
export function changesLibrary(name: Command, input: unknown, data: unknown): boolean {
  if (READ_ONLY.has(name)) return false;
  // A dialog the person cancelled chose nothing.
  if (name.startsWith("choose") && (data === null || data === undefined)) return false;
  if (name === "attachmentAction" && ["open", "reveal"].includes((input as { action?: string } | null)?.action ?? "")) return false;
  // Counting the recommendations to archive changes nothing.
  if (name === "screeningAccept" && (input as { preview?: boolean } | null)?.preview !== false) return false;
  if (STATUS.has(name)) {
    const now = JSON.stringify(data);
    const same = lastStatus.get(name) === now;
    lastStatus.set(name, now);
    return !same;
  }
  return true;
}
export type Input<C extends Command> = z.input<(typeof schemas)[C]>;
export interface Outputs {
  importItems: {
    name: string;
    status: string;
    message: string;
    workId: string | null;
  }[];
  exportPreview: { ids: string[]; count: number };
  pdfExportPreview: PdfExportPreview;
  exportPdfs: PdfExportResult | null;
  snapshot: Snapshot;
  classifyArchive: ClassificationJob;
  screeningState: ScreeningSnapshot;
  screeningSave: ScreeningSnapshot;
  screeningStart: ScreeningJob;
  screeningCancel: void;
  screeningEvaluate: ScreeningJob;
  screeningDraft: { intent: string; include: string[]; exclude: string[]; basis: string };
  screeningAccept: { ids: string[] };
  screeningSuggest: ScreeningSnapshot;
  characterSet: void;
  evidenceTable: EvidenceTableView;
  evidenceColumns: EvidenceTableConfig;
  evidenceFill: EvidenceJob;
  evidenceCancel: void;
  exportEvidence: { path: string } | null;
  scholarpenState: ScholarPenState;
  chooseScholarPenRoot: string | null;
  scholarpenConfigure: ScholarPenState;
  projectLink: ScholarPenState;
  projectFromFolder: { project: Project; imported: number; failed: number; withoutPdf: string[] };
  projectSync: { written: string[] };
  cancelClassification: void;
  createProject: Project;
  updateProject: Project;
  projectStats: Record<string, ProjectStats>;
  deleteProject: { purged: number };
  createCollection: Collection;
  /** The papers that joined or left the collection. */
  collectionMembers: { ids: string[] };
  list: ListResult;
  inspect: WorkView;
  mutateWorks: void;
  restoreWorks: void;
  unarchiveWorks: { ids: string[] };
  trashWorks: { ids: string[]; kept: number };
  clearPending: { ids: string[] };
  deleteTrashedWorks: TrashDeletion;
  previewTrashDeletion: { count: number; shelfFiles: string[] };
  editWork: Work;
  manualWork: Work;
  setSeeds: SeedProfile;
  seedQueries: { queries: string[] };
  startRun: Run;
  controlRun: void;
  previewBib: ImportPreview;
  importBib: ImportResult;
  chooseBib: ImportPreview | null;
  chooseDownloadDirectory: string | null;
  openChromeLogin: void;
  choosePdfMatch: Run | null;
  choosePdf: Run | null;
  attachments: Attachment[];
  pdfInfo: { attachmentId: string; name: string; size: number; hash: string };
  pdfReadChunk: { base64: string; bytesRead: number };
  pdfDownloadPreview: PdfDownloadPreview;
  missingPdfs: MissingPdfs;
  downloadPdfs: Run;
  attachmentAction: void;
  exportBib: {
    path: string;
    count: number;
    mappings: { from: string; to: string }[];
  } | null;
  backup: { path: string; missing: string[] } | null;
  restoreBackup: { path: string; missing: string[] } | null;
  codexStatus: CodexStatus;
  codexModels: CodexModel[];
  codexLogin: void;
  codexCancelLogin: void;
  codexLogout: void;
  claudeStatus: ClaudeStatus;
  claudeModels: string[];
  claudeLogin: void;
  claudeCancelLogin: void;
  claudeLogout: void;
  genealogies: GenealogySummary[];
  genealogyCreate: Genealogy;
  genealogyView: GenealogyView;
  genealogyUpdate: Genealogy;
  genealogyType: void;
  genealogyStart: Genealogy;
  genealogyCancel: void;
  genealogyCandidate: void;
  genealogyRemovePaper: void;
  genealogyOutlineSave: Outline | null;
  genealogyApprove: void;
  genealogyChapter: string | null;
  genealogyRewrite: Genealogy;
  genealogyOpenOutput: void;
  genealogyDelete: void;
  genealogyReveal: void;
  researchCreate: Research;
  researchView: ResearchView;
  researchUpdate: Research;
  researchStart: Research;
  researchCancel: void;
  researchPlanSave: void;
  researchRequest: void;
  researchRewrite: Research;
  researchOpenOutput: void;
  researchReveal: void;
  researchDelete: void;
  chooseGenealogyFolder: string | null;
  ollamaModels: string[];
  chatSession: ChatSession;
  chatThreads: ChatThreadSummary[];
  chatSend: ChatSession;
  chatCancel: void;
  chatClear: ChatSession;
  chatOpenSource: void;
  saveSettings: Settings;
  testConnection: { message: string };
  openExternal: void;
  saveUi: void;
  undo: boolean;
  shelfStatus: ShelfStatusResult;
  shelfConfigure: ShelfStatusResult;
  shelfMovePreview: ShelfMovePreview;
  chooseShelfRoot: string | null;
  shelfControl: void;
  shelfPull: void;
  shelfAdopt: ShelfAdoptResult;
  shelfRelated: ShelfRelated;
  shelfSearch: ShelfSearchResult;
  passageSearch: PassageSearchResult;
  passageStatus: PassageStatus;
  passageControl: void;
  passageAsk: PassageAnswer;
  passageAskCancel: void;
  workLinks: WorkLinks;
  flowOutside: OutsideWorks;
  shelfFile: ShelfFileDetails;
  shelfResolve: ShelfFileDetails;
  shelfReveal: void;
  shelfLink: void;
  shelfSortState: ShelfSortView;
  shelfSortStart: ShelfSortView;
  shelfSortCancel: void;
  shelfSortApply: ShelfSortResult;
  shelfLeaves: ShelfLeafList;
  shelfFileInto: ShelfSortResult;
  shelfLeafDraft: { def: string };
  shelfReclassState: ShelfReclassView;
  shelfReclassDraft: ShelfReclassDraft;
  shelfReclassStart: ShelfReclassView;
  shelfReclassCancel: void;
  shelfReclassApply: ShelfReclassResult;
  shelfReclassUndo: ShelfReclassResult;
  shelfReclassIgnore: void;
  publishedState: PublishedView;
  publishedCheck: PublishedView;
  publishedCancel: void;
  publishedApply: PublishedView;
  publishedUndo: PublishedUndoResult;
  publishedIgnore: void;
  publishedOpen: void;
  duplicates: WorkView[];
  merge: void;
  undoMerge: boolean;
}
export type API = {
  [C in Command]: (input: Input<C>) => Promise<Outputs[C]>;
} & {
  onEvent: (callback: (event: AppEvent) => void) => () => void;
};
export type PayloadPatch = Partial<LibraryState>;
/** Permanently deleted works, and their shelf PDFs, which stay on the shelf (paths relative to it). */
export interface TrashDeletion {
  ids: string[];
  shelfFiles: string[];
}
export interface ShelfFileDetails {
  fileId: string;
  workId: string | null;
  relPath: string;
  folder: string;
  size: number;
  stage: string;
  status: string;
  missingSince: string | null;
  parsed: ParsedFilename | null;
  dois: string[];
  extraction: string;
  resolution: ShelfFileInfo["resolution"] | null;
  candidates: ShelfCandidate[];
  duplicateOf: string | null;
  error: string | null;
  abstractFromPdf: boolean;
}
export type WireResult<C extends Command> = Result<Outputs[C]>;
declare global {
  interface Window {
    bunny: API;
  }
}
