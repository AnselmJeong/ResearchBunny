import { ABSTRACT_CONTEXT } from "../shared/chat";
import type { ArchiveTopic, Attachment } from "../shared/types";
import { resultWindow } from "../shared/graph";
import { refreshQueue } from "../shared/refresh-queue";
import { lazy, Suspense, useState, useEffect, useCallback, useRef, useMemo } from "react";
import { createPortal } from "react-dom";
import {
  Search,
  Plus,
  ArrowUpRight,
  ArrowRight,
  ArrowLeft,
  ArrowRightLeft,
  ArrowDown,
  Bookmark,
  BookmarkMinus,
  BookCheck,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Compass,
  Download,
  FileText,
  Folder,
  FolderInput,
  FolderSync,
  FolderMinus,
  FolderOutput,
  Inbox,
  List,
  LoaderCircle,
  MoreHorizontal,
  Network,
  PanelRightClose,
  PanelRightOpen,
  Play,
  RefreshCw,
  RotateCcw,
  Settings as SettingsIcon,
  SlidersHorizontal,
  Sparkles,
  Square,
  Star,
  Trash2,
  Upload,
  X,
  Route,
  Leaf,
  Tags,
  Archive,
  AlertCircle,
  LibraryBig,
  WifiOff,
  ScrollText,
  Globe,
} from "lucide-react";
import type {
  Snapshot,
  ListResult,
  OutsideWorks,
  WorkView,
  Filters as FilterValues,
  DiscoveryMode,
  Run,
  LibraryState,
  SearchSource,
} from "../shared/types";
import { DEFAULT_FILTERS } from "../shared/types";
import { filterConditions } from "../shared/domain";
import {
  defaultView,
  restoreNavigation,
  withoutSearches,
  rememberView,
  compactNavigation,
  visitView,
  moveHistory,
  viewKey,
  runPath,
  forgetWorks,
  deselectWorks,
  deselectWhere,
  listKey,
  listMembers,
  anchorInspector,
  type InspectorAnchor,
  type WorkspaceView,
} from "../shared/navigation";
import { HelpTooltip } from "./components/HelpTooltip";
import { ArchiveTree } from "./components/ArchiveTree";
import { ShelfTree, shelfJobLabel } from "./components/ShelfTree";
import { RecentRuns } from "./components/RecentRuns";
import { SHELF_ALL, SHELF_INBOX, SHELF_REVIEW } from "../shared/shelf";
import { ResizableSidebar } from "./components/ResizableSidebar";
import { ProjectSwitcher } from "./components/ProjectSwitcher";
import type { Input } from "../shared/contracts";
import { Graph } from "./components/Graph";
import { Filters } from "./components/Filters";
import { RightPane } from "./components/RightPane";
import { ResizableInspector } from "./components/ResizableInspector";
import { Modal } from "./components/Modal";
import { DiscoveryMenu } from "./components/DiscoveryMenu";
import { GroupSelection } from "./components/GroupSelection";
import { ImportResults } from "./components/ImportResults";
import { DownloadDialog } from "./components/DownloadDialog";
import { ShelfSortDialog } from "./components/ShelfSortDialog";
import { ShelfFileDialog } from "./components/ShelfFileDialog";
import { ShelfReclassDialog } from "./components/ShelfReclassDialog";
import { PublishedDialog } from "./components/PublishedDialog";
import { Settings } from "./components/Settings";
import { GenealogyWorkspace } from "./components/GenealogyWorkspace";
import { ResearchHome, type ResearchPage } from "./components/ResearchPanel";
import { ResearchWorkspace } from "./components/ResearchWorkspace";
import { PassageResults } from "./components/PassageResults";
import { PassageAnswerView } from "./components/PassageAnswer";
import { ScreeningBar } from "./components/ScreeningBar";
import { ScreeningDialog } from "./components/ScreeningDialog";
import { CHARACTER_TYPES, RECOMMENDATION_NAMES, screenExplanation, type ScreeningTarget } from "../shared/screening";
import {
  ImportDialog,
  WorkEditor,
  SeedDialog,
  ExportDialog,
} from "./components/Dialogs";

/** What a shelf search lists: papers, passages of their PDFs, or an answer written from those passages. */
type ShelfMode = "papers" | "passages" | "answer";
const ArticleReader = lazy(() => import("./components/ArticleReader").then(module => ({ default: module.ArticleReader })));
const MODES: Record<DiscoveryMode, string> = {
  search: "검색 결과",
  related: "관련 논문",
  references: "참고문헌",
  citedBy: "후속 인용",
  commonReferences: "공통 참고문헌",
  commonCiting: "공통 후속 연구",
  ai: "핵심 논문 추천",
};
/** A run's name in its title, its trail and the recent runs; a PubMed search says where it looked. */
const runLabel = (run: Run) =>
  run.import ? "PDF 가져오기" : run.source === "pubmed" ? "PubMed 검색 결과" : MODES[run.mode];
const READ = {
  unread: "미열람",
  planned: "읽을 예정",
  reading: "읽는 중",
  read: "읽음",
};
// Collection ids are UUIDs, so this select value never collides with a real collection.
const NEW_COLLECTION = "new";
const EMPTY: ListResult = {
  works: [],
  total: 0,
  hidden: 0,
  deferred: 0,
  ids: [],
  scoped: 0,
  edges: [],
};
type Scope = Input<"list">["scope"];
/** Views that list only papers saved to the archive. */
const ARCHIVE_SCOPES: string[] = ["archive", "topic", "unclassified"];
type Dialog =
  | "download"
  | "settings"
  | "import"
  | "manual"
  | "edit"
  | "seeds"
  | "export"
  | "collection"
  | "bulk"
  | "deleteTrash"
  | "shelfSort"
  | "shelfFile"
  | "shelfReclass"
  | "published"
  | "screening"
  | null;
function Bunny({ size = 27 }: { size?: number }) {
  return (
    <svg viewBox="0 0 40 40" width={size} height={size} aria-hidden="true">
      <path
        d="M12 21C5 3 13-3 18 17C20-4 29 0 25 20C37 26 30 37 20 37C9 37 3 27 12 21Z"
        fill="currentColor"
      />
      <circle cx="15.5" cy="27" r="1.6" fill="var(--sidebar)" />
      <circle cx="25.2" cy="27" r="1.6" fill="var(--sidebar)" />
      <path d="M19 30h3l-1.5 2Z" fill="var(--sidebar)" />
    </svg>
  );
}
export function App() {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null),
    [projectId, setProjectId] = useState(""),
    [scope, setScope] = useState<Scope>("archive"),
    /** The research panel over the lists: its home, a deep report or a genealogy report. */
    [research, setResearch] = useState<ResearchPage | null>(null),
    [scopeId, setScopeId] = useState("");
  const [query, setQuery] = useState(""),
    [localQuery, setLocalQuery] = useState(""),
    // The shelf search embeds the query, so it runs on Enter instead of on every keystroke.
    [searchDraft, setSearchDraft] = useState(""),
    [sort, setSort] = useState<WorkspaceView["sort"]>("rank"),
    [searchSort, setSearchSort] = useState<"relevance" | "citations" | "year">(
      "relevance",
    ),
    [semantic, setSemantic] = useState(false),
    // The search box's chip, switched to PubMed: off 내 서고 in the shelf, off OpenAlex in 문헌 탐색.
    [pubmed, setPubmed] = useState(false),
    // The shelf search lists papers or the passages of their PDFs; the choice is remembered.
    [shelfMode, setShelfMode] = useState<ShelfMode>(() => {
      try { const saved = localStorage.getItem("researchbunny.shelfMode"); return saved === "passages" || saved === "answer" ? saved : "papers"; } catch { return "papers"; }
    });
  const [filters, setFilters] = useState<FilterValues>({ ...DEFAULT_FILTERS }),
    [filtersOpen, setFiltersOpen] = useState(false),
    [limit, setLimit] = useState(50);
  const [offset, setOffset] = useState(0);
  useEffect(() => setSearchDraft(localQuery), [localQuery]);
  const [list, setList] = useState<ListResult>(EMPTY),
    [selected, setSelected] = useState<string[]>([]),
    /** The 미분류 papers 폴더로 보내기 is filing. */
    [filing, setFiling] = useState<string[]>([]),
    [reclassing, setReclassing] = useState<string | null>(null),
    [inspectorId, setInspectorId] = useState<string | null>(null),
    [inspected, setInspected] = useState<WorkView | null>(null),
    [inspectorOpen, setInspectorOpen] = useState(true);
  const [view, setView] = useState<"list" | "graph" | "timeline">("list"),
    [positions, setPositions] = useState<
      Record<string, { x: number; y: number }>
    >({});
  const [reader, setReader] = useState<{ projectId: string; work: WorkView; attachmentId: string; attachments: Attachment[]; jump?: { page: number; at: number } } | null>(null);
  const [readerVisible, setReaderVisible] = useState(false);
  const readerRequest = useRef(0);
  const readerActive = readerVisible && reader?.projectId === projectId && reader.work.id === inspectorId;
  const chatContext = readerActive ? { kind: "pdf-fulltext" as const, attachmentId: reader.attachmentId } : ABSTRACT_CONTEXT;
  const graphView = view !== "list";
  const displayWindow = resultWindow(graphView, limit, offset);
  const [dialog, setDialog] = useState<Dialog>(null),
    [revision, setRevision] = useState(0),
    [busy, setBusy] = useState(false),
    [loading, setLoading] = useState(false),
    [startingDiscovery, setStartingDiscovery] = useState<DiscoveryMode | null>(null),
    [toast, setToast] = useState<{ text: string; error: boolean } | null>(null);
  const [trashDeletion, setTrashDeletion] = useState<{
    request: Input<"deleteTrashedWorks">;
    count: number;
    /** Shelf PDFs of the papers; deletion leaves them on the shelf. */
    shelfFiles: string[];
  } | null>(null);
  const [name, setName] = useState(""),
    [bulkReason, setBulkReason] = useState(""),
    [bulkTags, setBulkTags] = useState(""),
    [bulkCollection, setBulkCollection] = useState(""),
    [bulkCollectionName, setBulkCollectionName] = useState(""),
    [basis, setBasis] = useState<"selected" | "archive">("selected");
  const [drafts, setDrafts] = useState<
    Record<string, { text: string; projectId: string; failed?: boolean }>
  >({});
  const initialized = useRef(""),
    // Projects opened since launch; the first visit drops searches left from the last session.
    openedProjects = useRef(new Set<string>()),
    noteTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({}),
    lastIndex = useRef<number | null>(null),
    searchInput = useRef<HTMLInputElement>(null),
    discoveryStarting = useRef(false),
    toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined),
    // The report on screen, which shows its own completion.
    shownReport = useRef<string | null>(null);
  // The inspector follows its list; see anchorInspector.
  const inspectorAnchor = useRef<InspectorAnchor>({ id: null, listed: false, key: "" });
  const shownFilters = useRef({ view: "", filters: "" });
  const [navigation, setNavigation] = useState(() => restoreNavigation({}));
  const [hydratedProject, setHydratedProject] = useState("");
  const navigationRef = useRef(navigation);
  const currentView: WorkspaceView = {
    scope,
    scopeId,
    selected,
    inspectorId,
    inspectorOpen,
    view,
    filters,
    networkPositions: positions,
    query,
    localQuery,
    sort,
    searchSort,
    semantic,
    pubmed,
    filtersOpen,
    limit,
    offset,
    basis,
  };
  const viewRef = useRef(currentView);
  viewRef.current = currentView;
  const projectRef = useRef(projectId);
  projectRef.current = projectId;
  const applyView = useCallback((v: WorkspaceView) => {
    readerRequest.current++;
    setReaderVisible(false);
    setReader(null);
    setList(EMPTY);
    setLoading(true);
    setInspected(null);
    setScope(v.scope);
    setScopeId(v.scopeId);
    setSelected(v.selected);
    setInspectorId(v.inspectorId);
    // A remembered paper may have left the view while it was away; the first list checks it.
    inspectorAnchor.current = { id: v.inspectorId, listed: true, key: listKey({ ...v, graph: v.view !== "list" }) };
    setInspectorOpen(v.inspectorOpen);
    setView(v.view);
    setFilters(v.filters);
    setPositions(v.networkPositions);
    setQuery(v.query);
    setLocalQuery(v.localQuery);
    setSort(v.sort);
    setSearchSort(v.searchSort);
    setSemantic(v.semantic);
    setPubmed(v.pubmed);
    setFiltersOpen(v.filtersOpen);
    setLimit(v.limit);
    setOffset(v.offset);
    setBasis(v.basis);
    lastIndex.current = null;
    viewRef.current = v;
  }, []);
  const applyNavigation = (next: typeof navigation) => {
    navigationRef.current = next;
    setNavigation(next);
    applyView(next.views[next.keys[next.index]]);
  };
  const persistNavigation = () => {
    if (!projectId || hydratedProject !== projectId) return Promise.resolve();
    return window.bunny.saveUi({
      projectId,
      value: {
        navigation: compactNavigation(
          rememberView(navigationRef.current, viewRef.current),
        ),
      },
    });
  };
  const flash = useCallback((text: string, error = false) => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
    setToast({ text, error });
    if (!error) toastTimer.current = setTimeout(() => setToast(null), 6000);
  }, []);
  const onError = useCallback(
    (error: unknown) => {
      if (error)
        flash(error instanceof Error ? error.message : String(error), true);
    },
    [flash],
  );
  const refresh = useCallback(() => setRevision((r) => r + 1), []);
  // A report belongs to its project, however the project was changed (created, deleted, restored).
  useEffect(() => setResearch(null), [projectId]);
  const snapshotRefresh = useRef<ReturnType<typeof refreshQueue> | null>(null);
  shownReport.current = dialog === "settings" || !research || research.kind === "home" ? null : research.id;
  useEffect(
    () =>
      window.bunny.onEvent((event) => {
        // Passage indexing and answers report progress often; only their own panels listen.
        if (event.type === "chat" || event.type === "passages" || event.type === "answer") return;
        if (event.type === "attention") { flash(event.message); return; }
        if ((event.type === "genealogy" || event.type === "research") && event.finished && shownReport.current !== event.id) flash(`${event.finished.title} · ${event.finished.body}`);
        if (event.type === "service-error")
          flash(event.message || "자료 서비스 오류", true);
        // Source probes and shelf indexing progress change status, not the list or graph.
        if (event.type === "progress" || event.type === "shelf" || event.type === "genealogy" || event.type === "research") snapshotRefresh.current?.request();
        else refresh();
      }),
    [refresh, flash],
  );
  useEffect(() => {
    let valid = true;
    let activeJob = true;
    const queue = refreshQueue(async () => {
      const data = await window.bunny.snapshot(projectId ? { projectId } : {});
      if (!valid) return;
      activeJob = data.runs.some(r => ["running", "queued"].includes(r.status)) || data.classification.job?.status === "running" || data.screening.job?.status === "running" || ["scanning", "indexing"].includes(data.shelf.job.state);
      setSnapshot(data);
      const current = projectId || data.projects[0].id;
      if (!projectId) {
        setProjectId(current);
        return;
      }
      document.documentElement.dataset.theme = data.settings.theme;
      if (initialized.current !== current) {
        initialized.current = current;
        const saved = restoreNavigation(data.ui);
        const restored = openedProjects.current.has(current) ? saved : withoutSearches(saved);
        openedProjects.current.add(current);
        navigationRef.current = restored;
        setNavigation(restored);
        applyView(restored.views[restored.keys[restored.index]]);
        setHydratedProject(current);
        setList(EMPTY);
        setRevision((r) => r + 1);
      }
    }, onError);
    snapshotRefresh.current = queue;
    queue.request();
    // Recover a missed progress/completion event from the persisted job state.
    const poll = setInterval(() => { if (activeJob) queue.request(); }, 2000);
    return () => {
      valid = false;
      queue.dispose();
      clearInterval(poll);
    };
  }, [projectId, onError]);
  useEffect(() => { snapshotRefresh.current?.request(); }, [revision]);
  useEffect(() => {
    if (!projectId || initialized.current !== projectId) return;
    let valid = true;
    setLoading(true);
    const key = listKey({ scope, scopeId, localQuery, filters, graph: graphView });
    const show = (result: ListResult) => {
      setList(result);
      const stale = inspectorAnchor.current.id;
      const { anchor, drop } = anchorInspector(inspectorAnchor.current, listMembers(result), key);
      inspectorAnchor.current = anchor;
      if (drop) setInspectorId((id) => (id === stale ? null : id));
      // A changed filter (or 조건 반전) is a new set to pick from: picks it no longer lists are let go,
      // so no action reaches papers out of sight.
      const view = `${projectId}:${viewKey({ scope, scopeId })}`,
        filterKey = JSON.stringify(filters),
        last = shownFilters.current;
      shownFilters.current = { view, filters: filterKey };
      if (last.view === view && last.filters !== filterKey) {
        const members = listMembers(result);
        setSelected((current) => current.filter((id) => members.has(id)));
      }
    };
    const timer = setTimeout(() => {
      if ((scope === "run" || scope === "collection" || scope === "topic") && !scopeId) {
        show(EMPTY);
        setLoading(false);
        return;
      }
      void window.bunny
        .list({
          projectId,
          scope,
          scopeId: scopeId || undefined,
          query: localQuery,
          filters,
          showHidden: false,
          ...resultWindow(graphView, limit, offset),
          sort,
        })
        .then((result) => {
          if (valid) show(result);
        })
        .catch((error) => {
          // A list for a project or view left since is not this view's error.
          if (valid) onError(error);
        })
        .finally(() => {
          if (valid) setLoading(false);
        });
    }, 100);
    return () => {
      valid = false;
      clearTimeout(timer);
    };
  }, [
    projectId,
    scope,
    scopeId,
    localQuery,
    filters,
    graphView,
    limit,
    offset,
    sort,
    revision,
    onError,
  ]);
  useEffect(() => {
    if (!projectId || !inspectorId) {
      setInspected(null);
      return;
    }
    let valid = true;
    void window.bunny
      .inspect({
        projectId,
        workId: inspectorId,
        runId: scope === "run" ? scopeId || undefined : undefined,
      })
      .then((w) => {
        if (valid) setInspected(w);
      })
      .catch((e) => {
        if (valid) {
          setInspected(null);
          onError(e);
        }
      });
    return () => {
      valid = false;
    };
  }, [projectId, inspectorId, scope, scopeId, revision, onError]);
  useEffect(() => {
    if (!projectId || hydratedProject !== projectId) return;
    const timer = setTimeout(
      () => void persistNavigation().catch(onError),
      350,
    );
    return () => clearTimeout(timer);
  }, [
    projectId,
    hydratedProject,
    navigation,
    scope,
    scopeId,
    selected,
    inspectorId,
    inspectorOpen,
    view,
    filters,
    positions,
    query,
    localQuery,
    sort,
    searchSort,
    semantic,
    pubmed,
    filtersOpen,
    limit,
    offset,
    basis,
    onError,
  ]);
  useEffect(() => {
    for (const [id, draft] of Object.entries(drafts)) {
      if (noteTimers.current[id]) clearTimeout(noteTimers.current[id]);
      if (draft.failed) continue;
      noteTimers.current[id] = setTimeout(() => {
        void window.bunny
          .mutateWorks({
            projectId: draft.projectId,
            ids: [id],
            patch: { note: draft.text },
          })
          .then(() =>
            setDrafts((current) => {
              if (current[id]?.text !== draft.text) return current;
              const next = { ...current };
              delete next[id];
              return next;
            }),
          )
          .catch((error) => {
            setDrafts((current) =>
              current[id]?.text === draft.text
                ? { ...current, [id]: { ...draft, failed: true } }
                : current,
            );
            onError(error);
          });
        delete noteTimers.current[id];
      }, 650);
    }
    return () => {
      for (const timer of Object.values(noteTimers.current))
        clearTimeout(timer);
    };
  }, [drafts, onError]);
  const currentRun = snapshot?.runs.find((r) => r.id === scopeId);
  // 문헌 탐색 without a run: a new search, with recent runs to reopen.
  const startScreen = scope === "run" && !currentRun;
  const classification = snapshot?.classification;
  const classifying = classification?.job?.status === "running";
  const archiveScope = ARCHIVE_SCOPES.includes(scope);
  // What the screening bar's "this list" is: a run's candidates, the archive, a collection, or the papers listed.
  const screeningTarget: ScreeningTarget | null =
    scope === "run" ? (currentRun && !currentRun.import && !currentRun.download ? { kind: "run", runId: currentRun.id } : null)
    : scope === "archive" ? { kind: "archive" }
    : scope === "collection" && scopeId ? { kind: "collection", collectionId: scopeId }
    : ["topic", "unclassified", "pending", "starred", "reading"].includes(scope) && list.ids.length ? { kind: "ids", ids: list.ids.slice(0, 1500) }
    : null;
  const screeningLabel = scope === "run" ? "후보" : scope === "archive" ? "아카이브" : scope === "collection" ? "컬렉션" : "이 목록";
  const uncategorizedScope = scope === "shelf" && !!snapshot?.shelf.uncategorized && scopeId === snapshot.shelf.uncategorized.id;
  /** The folder on screen when it holds papers rather than other folders: a leaf 재분류 can fill. */
  const shelfLeaf = scope === "shelf" ? snapshot?.shelf.folders.find((f) => f.id === scopeId && !snapshot.shelf.folders.some((kid) => kid.parentId === f.id)) : undefined;
  const newLeaf = scope === "shelf" ? snapshot?.shelf.newFolders?.find((f) => f.id === scopeId) : undefined;
  const openReclass = (path: string | null) => {
    setReclassing(path);
    setDialog("shelfReclass");
  };
  const fileInto = (ids: string[]) => {
    setFiling(ids);
    setDialog("shelfFile");
  };
  const active = snapshot?.runs.find(
    (r) => r.status === "running" || r.status === "queued",
  );
  const searchPending = startingDiscovery === "search" || (active?.mode === "search" && !active.import && !active.download) ||
    (scope === "run" && currentRun?.mode === "search" && loading);
  const seeds = useMemo(
    () => snapshot?.seeds?.ids || [],
    [snapshot?.seeds?.id],
  );
  // Every snapshot brings the same topics as a new array; the graph rebuilds only when they differ.
  const topicsKey = JSON.stringify(snapshot?.classification.topics ?? []);
  const graphTopics = useMemo<ArchiveTopic[]>(() => JSON.parse(topicsKey), [topicsKey]);
  const graphWorks = useMemo(
    () => [...(list.context || []), ...list.works],
    [list.context, list.works],
  );
  const graphContextIds = useMemo(
    () => (list.context || []).map((work) => work.id),
    [list.context],
  );
  // The flow view also asks for the works its papers rest on and the scope lacks. The last answer
  // stays while a refresh of the same scope loads, so saving one paper does not blink the rest away.
  const outsideScope = JSON.stringify([projectId, scope, scopeId]);
  const [outsideAnswer, setOutsideAnswer] = useState<{ scope: string; result: OutsideWorks } | null>(null);
  const [outsideLoading, setOutsideLoading] = useState(false);
  const outside = outsideAnswer?.scope === outsideScope ? outsideAnswer.result : null;
  // Selected in the flow view, papers from outside the archive are there to be added, not taken out.
  const savesOutside = !!outside?.works.some((work) => work.state.screening !== "included" && selected.includes(work.id));
  useEffect(() => {
    if (view !== "timeline" || !list.graph || !list.ids.length) return;
    let valid = true;
    setOutsideLoading(true);
    void window.bunny.flowOutside({ projectId, ids: [...listMembers(list)].slice(0, 20000) })
      .then((result) => { if (valid) setOutsideAnswer({ scope: outsideScope, result }); })
      .catch((error) => { if (valid) onError(error); })
      .finally(() => { if (valid) setOutsideLoading(false); });
    return () => { valid = false; };
  }, [view, list, projectId, outsideScope, onError]);
  // A graph scope whose papers are all unlinked still shows the graph and why it is empty.
  const graphScope = graphView && list.total > 0;
  const selectedIds = useMemo(() => new Set(selected), [selected]);
  const listedIds = useMemo(() => new Set(list.ids), [list.ids]);
  const conditions = useMemo(() => filterConditions(filters), [filters]);
  const negating = !!filters.negate && conditions.length > 0;
  // 조건 반전 belongs to the conditions: clearing the last one turns it off, so a later condition starts unflipped.
  useEffect(() => {
    if (filters.negate && !conditions.length) setFilters((current) => ({ ...current, negate: undefined }));
  }, [filters.negate, conditions.length]);
  const listedPapers = useMemo(() => listMembers(list), [list]);
  const allPageSelected = list.works.length > 0 &&
    list.works.every((work) => selectedIds.has(work.id));
  const somePageSelected = list.works.some((work) => selectedIds.has(work.id));
  const pageSelectionLabel = allPageSelected ? "이 페이지 선택 해제" : "이 페이지 전체 선택";
  // A list shows one page; 모두 선택 reaches every paper the current filters keep, on every page.
  const morePages = list.total > list.works.length;
  const allSelected = list.ids.length > 0 && list.ids.every((id) => selectedIds.has(id));
  const someSelected = list.ids.some((id) => selectedIds.has(id));
  // 선택 반전 flips the papers 모두 선택 reaches; picks outside the list (other views, pinned groups) stay.
  const invertSelection = () =>
    setSelected((current) => {
      const picked = new Set(current);
      return [
        ...current.filter((id) => !listedIds.has(id)),
        ...list.ids.filter((id) => !picked.has(id)),
      ];
    });
  const invertHelp = (morePages
    ? "현재 검색·필터에 해당하는 모든 페이지의 문헌에서 선택한 문헌은 해제하고 선택하지 않은 문헌을 선택합니다."
    : "이 목록에서 선택한 문헌은 해제하고 선택하지 않은 문헌을 선택합니다.") +
    " 필터 조건에 맞지 않는 문헌을 보려면 필터의 조건 반전(NOT)을 쓰세요.";
  const navigate = (
    next: Scope,
    id = "",
    fallback?: Partial<WorkspaceView>,
  ) => {
    readerRequest.current++;
    setReaderVisible(false);
    setResearch(null);
    setDialog((current) => (current === "settings" ? null : current));
    const key = viewKey({ scope: next, scopeId: id });
    if (key === viewKey(viewRef.current)) return;
    const target =
      navigationRef.current.views[key] ||
      defaultView({
        scope: next,
        scopeId: id,
        query: viewRef.current.query,
        filters: {
          ...DEFAULT_FILTERS,
          relevance:
            next === "run" &&
            snapshot?.runs.find((r) => r.id === id)?.mode === "related",
          hideExcluded: next !== "excluded",
        },
        ...fallback,
      });
    applyNavigation(visitView(navigationRef.current, viewRef.current, target));
  };
  /** The panel's home: about the shelf, or about the list on screen when opened from it. */
  const researchHome = (fromList = false): ResearchPage => ({
    kind: "home",
    tab: "reports",
    scope:
      !snapshot?.shelf.configured && !fromList ? { kind: "archive" }
      : !fromList ? { kind: "shelf" }
      : scope === "collection" ? { kind: "collection", collectionId: scopeId }
      : scope === "shelf" && snapshot?.shelf.folders.some((f) => f.id === scopeId) ? { kind: "folder", folderId: scopeId }
      : scope === "archive" || !snapshot?.shelf.configured ? { kind: "archive" }
      : { kind: "shelf" },
  });
  const openResearch = (fromList: boolean) => {
    readerRequest.current++;
    setReaderVisible(false);
    setDialog((current) => (current === "settings" ? null : current));
    setResearch(researchHome(fromList));
  };
  const travel = (delta: number) => {
    if (readerActive) { setReaderVisible(false); return; }
    if (dialog === "settings") {
      setDialog(null);
      return;
    }
    if (research) {
      // Back from a report to the panel's home, and from there to the list it was opened over.
      if (delta < 0) setResearch(research.kind === "home" ? null : researchHome());
      return;
    }
    applyNavigation(moveHistory(navigationRef.current, viewRef.current, delta));
  };
  useEffect(() => {
    if (hydratedProject === projectId && classification && scope === "topic" &&
      !classification.topics.some(topic => topic.id === scopeId)) navigate("archive");
  }, [classification, hydratedProject, projectId, scope, scopeId]);
  const trail = scope === "run" ? runPath(snapshot?.runs || [], scopeId) : [];
  // In the shelf the list query is a ranked search, not a word filter.
  const shelfSearch = scope === "shelf" && !!localQuery.trim();
  // A run and a shelf search list by relevance; other lists keep their own order.
  const listOrder = shelfSearch || scope === "run" ? "관련도순" : "기본 순서";
  // A run's relevance score, a shelf search's closeness to the query, elsewhere closeness to the 초기 관심.
  const similarityBasis = scope === "run" ? "이 탐색의 관련성 점수입니다."
    : shelfSearch ? "검색어와 뜻이 가까운 정도입니다."
    : "초기 관심(seed·연구 질문)과 가까운 정도입니다.";
  // Lists outside a run and a search have no 유사도 until the project has a 초기 관심.
  const scored = list.works.some((w) => typeof w.evidence?.score === "number");
  const passageMode = shelfSearch && shelfMode === "passages";
  const answerMode = shelfSearch && shelfMode === "answer";
  const chooseShelfMode = (mode: ShelfMode) => {
    setShelfMode(mode);
    try { localStorage.setItem("researchbunny.shelfMode", mode); } catch { /* Optional preference. */ }
  };
  // Elsewhere, outside a run's results, it keeps the papers holding every word.
  const wordSearch = scope !== "shelf" && scope !== "run" && !!localQuery.trim();
  const shelfScopeAll = (scopeId || SHELF_ALL) === SHELF_ALL;
  const inspect = (id: string) => {
    readerRequest.current++;
    setReaderVisible(false);
    inspectorAnchor.current = { ...inspectorAnchor.current, id, listed: listedPapers.has(id) };
    setInspectorId(id);
    setInspectorOpen(true);
  };
  const openArticle = async (id: string, attachmentId?: string, page?: number) => {
    inspect(id);
    const request = readerRequest.current;
    const [work, attachments] = await Promise.all([
      window.bunny.inspect({ projectId, workId: id, runId: scope === "run" ? scopeId || undefined : undefined }),
      window.bunny.attachments({ workId: id }),
    ]);
    if (request !== readerRequest.current || projectRef.current !== projectId) return;
    setInspected(work);
    const attachment = attachments.find(a => a.id === attachmentId) || attachments.find(a => a.exists) || attachments[0];
    if (attachment) { setReader({ projectId, work, attachmentId: attachment.id, attachments, ...(page ? { jump: { page, at: Date.now() } } : {}) }); setReaderVisible(true); }
  };
  const task = async (fn: () => Promise<unknown>, message?: string) => {
    setBusy(true);
    try {
      await fn();
      if (message) flash(message);
      refresh();
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
    }
  };
  const patch = (
    ids: string[],
    update: Partial<LibraryState>,
    message?: string,
  ) =>
    void task(
      () => window.bunny.mutateWorks({ projectId, ids, patch: update }),
      message,
    );
  // Other views remember their own selections; papers that leave a list must leave them too.
  const deselectElsewhere = (ids: string[], inTrashViews: boolean) => {
    navigationRef.current = deselectWorks(navigationRef.current, ids, inTrashViews);
    setNavigation(navigationRef.current);
  };
  const trashSelected = () => {
    if (busy || !selected.length) return;
    const ids = [...selected],
      targetProject = projectId;
    setDialog(null);
    void task(async () => {
      // Emptying the archive keeps the papers its collections were curated from.
      const { ids: trashed, kept } = await window.bunny.trashWorks({ projectId: targetProject, ids, keepCollected: archiveScope });
      if (projectRef.current !== targetProject) return;
      deselectElsewhere(trashed, false);
      setSelected([]);
      const keptNote = kept ? ` 컬렉션에 든 ${kept}편은 아카이브에 남겼습니다.` : "";
      flash(trashed.length
        ? `${trashed.length}편을 휴지통으로 옮겼습니다.${keptNote} 상단 되돌리기로 복원할 수 있습니다.`
        : `선택한 문헌이 모두 컬렉션에 있어 아카이브에 남겼습니다. 컬렉션에서 휴지통으로 보내세요.`);
    });
  };
  const restoreSelected = () => {
    if (busy || !selected.length) return;
    const ids = [...selected];
    void task(
      () => window.bunny.restoreWorks({ projectId, ids }),
      `${ids.length}편을 휴지통에서 복원했습니다.`,
    );
    deselectElsewhere(ids, true);
    setDialog(null);
    setSelected([]);
  };
  const unarchiveSelected = () => {
    if (busy || !selected.length) return;
    const ids = [...selected],
      targetProject = projectId;
    void task(async () => {
      const moved = (await window.bunny.unarchiveWorks({ projectId: targetProject, ids })).ids;
      if (projectRef.current !== targetProject) return;
      // The papers leave every archive list, so archive views stop remembering them.
      navigationRef.current = deselectWhere(navigationRef.current, moved, (view) => ARCHIVE_SCOPES.includes(view.scope));
      setNavigation(navigationRef.current);
      const left = new Set(moved);
      setSelected((current) => current.filter((id) => !left.has(id)));
      flash(moved.length
        ? `${moved.length}편을 아카이브에서 빼 검토 대기함으로 돌려보냈습니다. 상단 되돌리기로 복원할 수 있습니다.`
        : "선택한 문헌 중 아카이브에 저장된 문헌이 없습니다.");
    });
  };
  const currentCollection = scope === "collection"
    ? snapshot?.collections.find((c) => c.id === scopeId)
    : undefined;
  // Only the collection loses them: the archive, other collections and the shelf keep them.
  const uncollect = (ids: string[]) => {
    if (busy || !ids.length || !currentCollection) return;
    const collection = currentCollection,
      targetProject = projectId;
    setDialog(null);
    void task(async () => {
      const removed = (await window.bunny.collectionMembers({ projectId: targetProject, collectionId: collection.id, ids, remove: true })).ids;
      if (projectRef.current !== targetProject) return;
      // The papers leave this collection's list, so its views stop remembering them.
      navigationRef.current = deselectWhere(navigationRef.current, removed, (view) => view.scope === "collection" && view.scopeId === collection.id);
      setNavigation(navigationRef.current);
      const left = new Set(removed);
      setSelected((current) => current.filter((id) => !left.has(id)));
      flash(removed.length
        ? `‘${collection.name}’에서 ${removed.length}편을 뺐습니다. 아카이브와 서고에는 그대로 있고, 상단 되돌리기로 복원할 수 있습니다.`
        : "선택한 문헌 중 이 컬렉션에 든 문헌이 없습니다.");
    });
  };
  const saveToCollection = (target: string) => {
    const ids = [...selected],
      creating = target === NEW_COLLECTION,
      newName = bulkCollectionName.trim(),
      existing = snapshot?.collections.find((c) => c.id === target);
    if (busy || !ids.length || (creating ? !newName : !existing)) return;
    void task(
      async () => {
        let collectionId = target;
        if (creating) {
          collectionId = (
            await window.bunny.createCollection({ projectId, name: newName })
          ).id;
          // Point the picker at the new collection now, so a failed save retries it instead of creating a duplicate.
          setBulkCollection(collectionId);
          setBulkCollectionName("");
        }
        await window.bunny.collectionMembers({ projectId, collectionId, ids });
      },
      `'${creating ? newName : existing!.name}'에 ${ids.length}편을 저장했습니다.`,
    );
  };
  const confirmTrashDeletion = (all = false) => {
    const request: Input<"deleteTrashedWorks"> = {
      projectId,
      target: all ? { kind: "all" } : { kind: "selected", ids: [...selected] },
    };
    // The dialog names the shelf PDFs first, so it can say they stay where they are.
    void task(async () => {
      const { count, shelfFiles } = await window.bunny.previewTrashDeletion(request);
      setTrashDeletion({ request, count, shelfFiles });
      setDialog("deleteTrash");
    });
  };
  const clearPending = () => {
    if (busy || active || classifying) return;
    const targetProject = projectId;
    void task(async () => {
      const { ids } = await window.bunny.clearPending({ projectId: targetProject });
      if (projectRef.current !== targetProject) return;
      applyNavigation(
        forgetWorks(rememberView(navigationRef.current, viewRef.current), ids),
      );
      flash(`검토 대기함 ${ids.length}편을 비웠습니다. 상단 되돌리기로 복원할 수 있습니다.`);
    });
  };
  const deleteTrash = () => {
    if (!trashDeletion || busy) return;
    void task(async () => {
      const { ids, shelfFiles } = await window.bunny.deleteTrashedWorks(trashDeletion.request);
      for (const id of ids) {
        clearTimeout(noteTimers.current[id]);
        delete noteTimers.current[id];
      }
      setDrafts((current) =>
        Object.fromEntries(
          Object.entries(current).filter(([id]) => !ids.includes(id)),
        ),
      );
      applyNavigation(
        forgetWorks(rememberView(navigationRef.current, viewRef.current), ids),
      );
      setDialog(null);
      setTrashDeletion(null);
      flash(
        `${ids.length}편을 이 프로젝트에서 영구 삭제했습니다.${
          shelfFiles.length ? ` 서고 PDF ${shelfFiles.length}개는 서고에 그대로 있습니다.` : ""
        }`,
      );
    });
  };
  const openRun = (run: Run, fallbackSelection: string[] = []) => {
    if (run.projectId !== projectRef.current) return;
    if (run.download || run.import?.matchExistingOnly) { setDialog("download"); return; }
    navigate("run", run.id, {
      filters: { ...run.filters },
      // An import's query is a label ("PDF 가져오기 (n개)"), not a search term.
      ...(run.import ? {} : { query: run.query }),
      selected: fallbackSelection,
      // A PubMed search's chip stays on PubMed, so searching again asks PubMed.
      pubmed: run.source === "pubmed",
    });
  };
  /** `search` names a search's terms and source; without it a search asks OpenAlex for the 문헌 탐색 box's query. */
  const discover = async (mode: DiscoveryMode, ids?: string[], shelfOnly = false, search?: { query: string; source: SearchSource }) => {
    if (discoveryStarting.current || busy || active || (mode === "search" && searchPending)) return;
    if (mode === "search" && !(search?.query ?? query).trim()) return;
    discoveryStarting.current = true;
    setStartingDiscovery(mode);
    try {
      let startIds = ids || (selected.length ? selected : seeds);
      if (
        ["commonReferences", "commonCiting"].includes(mode) &&
        basis === "archive"
      )
        startIds = (
          await window.bunny.list({
            projectId,
            scope: "archive",
            filters: {
              ...DEFAULT_FILTERS,
              hideExcluded: false,
              hideRetracted: false,
            },
            limit: 1,
          })
        ).ids;
      const nextFilters = {
        ...filters,
        reading: undefined,
        negate: undefined,
        relevance: mode === "related" || mode === "ai",
      };
      await task(async () => {
        const r = await window.bunny.startRun({
          projectId,
          mode,
          query: search?.query || query || snapshot?.seeds?.question || "",
          ids: mode === "search" || mode === "ai" ? [] : startIds,
          filters: nextFilters,
          sort: searchSort,
          semantic,
          shelfOnly,
          source: search?.source ?? "openalex",
          parentId:
            scope === "run" && !["search", "ai"].includes(mode)
              ? scopeId || undefined
              : undefined,
        });
        // Bridge the start RPC to progress snapshots so the button never goes idle
        // between accepting the request and receiving the first progress event.
        if (projectRef.current === r.projectId) {
          setSnapshot(current => current && !current.runs.some(run => run.id === r.id)
            ? { ...current, runs: [r, ...current.runs] }
            : current);
        }
        openRun(r);
      });
    } finally {
      discoveryStarting.current = false;
      setStartingDiscovery(null);
    }
  };
  const toggle = (id: string, index: number, shift = false) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (shift && lastIndex.current !== null) {
        const min = Math.min(lastIndex.current, index),
          max = Math.max(lastIndex.current, index);
        for (const w of list.works.slice(min, max + 1)) next.add(w.id);
      } else if (next.has(id)) next.delete(id);
      else next.add(id);
      return [...next];
    });
    lastIndex.current = index;
  };
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const editable = (e.target as HTMLElement)?.closest(
        "input,textarea,select,[contenteditable=true]",
      );
      if ((e.metaKey || e.ctrlKey) && e.key === "k") {
        e.preventDefault();
        setDialog(null);
        setReaderVisible(false);
        // Every list has its search box under its title; an unlinked shelf has none, so search OpenAlex.
        if (scope === "shelf" && !snapshot?.shelf.configured) navigate("run");
        requestAnimationFrame(() => searchInput.current?.focus());
      }
      if (editable || dialog) return;
      if (readerActive) return;
      // A report covers the list; its remembered selection must not be archived or exported from there.
      if (research) return;
      if ((e.metaKey || e.ctrlKey) && e.key === "a") {
        e.preventDefault();
        setSelected(list.works.map((w) => w.id));
      }
      if ((e.metaKey || e.ctrlKey) && e.key === "s") {
        e.preventDefault();
        if (selected.length)
          patch(
            selected,
            { screening: "included" },
            `${selected.length}편 저장됨`,
          );
      }
      if ((e.metaKey || e.ctrlKey) && e.key === "e") {
        e.preventDefault();
        setDialog("export");
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [selected, list, dialog, projectId, scope, snapshot, readerActive, research]);
  const researchTitle = !research ? "" : research.kind === "home" ? "리서치"
    : (research.kind === "report" ? snapshot?.researches : snapshot?.genealogies)?.find((r) => r.id === research.id)?.title ?? "리서치";
  const researchJobs = snapshot ? [...snapshot.researches, ...snapshot.genealogies].filter((r) => r.job?.status === "running").length : 0;
  const researchRequests = snapshot?.researches.reduce((n, r) => n + r.requests, 0) ?? 0;
  const title =
    scope === "run"
      ? currentRun
        ? runLabel(currentRun)
        : "문헌 탐색"
      : scope === "collection"
        ? snapshot?.collections.find((c) => c.id === scopeId)?.name || "컬렉션"
        : scope === "topic"
          ? classification?.topics.find(t => t.id === scopeId)?.name || "소주제"
        : scope === "shelf"
          ? scopeId === SHELF_INBOX ? "서고 수신함" : scopeId === SHELF_REVIEW ? "서고 · 확인 필요"
            : scopeId === snapshot?.shelf.uncategorized?.id ? "서고 · 미분류"
            : snapshot?.shelf.folders.find(f => f.id === scopeId)?.name || "서고"
        : {
            archive: "내 아카이브",
            unclassified: "미분류",
            pending: "검토 대기함",
            starred: "핵심 문헌",
            reading: "읽기 목록",
            trash: "휴지통",
            excluded: "제외 문헌",
          }[scope as string] || "문헌";
  const fullPage = dialog === "settings";
  /** Settings or the research panel is on screen instead of the list. */
  const covered = fullPage || !!research;
  const pinnedIds = new Set([...(list.context || []), ...(list.shelf || [])].map((w) => w.id));
  const hiddenSelected = selected.filter(
    (id) => !listedIds.has(id) && !pinnedIds.has(id),
  ).length;
  const currentProject = snapshot?.projects.find((p) => p.id === projectId);
  const failedNotes = Object.entries(drafts).filter(([, d]) => d.failed);
  if (!snapshot)
    return (
      <div className="app-loading">
        <Bunny size={44} />
        <h1>ResearchBunny</h1>
        <p>{toast?.error ? toast.text : "라이브러리를 여는 중…"}</p>
        {toast?.error && <button onClick={refresh}>다시 시도</button>}
      </div>
    );
  const explorationRuns = snapshot.runs.filter(run => !run.download && !run.import?.matchExistingOnly);
  // A collection picked in another project is not offered here, so fall back to the placeholder.
  const bulkTarget =
    bulkCollection === NEW_COLLECTION ||
    snapshot.collections.some((c) => c.id === bulkCollection)
      ? bulkCollection
      : "";
  const bulkCreating = bulkTarget === NEW_COLLECTION;
  return (
    <div
      className="app-shell"
      style={{ gridTemplateColumns: "auto minmax(0, 1fr)" }}
      onDragOver={(event) => event.preventDefault()}
      onDrop={(event) => event.preventDefault()}
    >
      <ResizableSidebar>
        <div className="drag-region electrobun-webkit-app-region-drag" />
        <div className="brand">
          <Bunny />
          <strong>ResearchBunny</strong>
        </div>
        <ProjectSwitcher projects={snapshot.projects} projectId={projectId}
          onSelect={async id => {
            await persistNavigation();
            setResearch(null);
            setProjectId(id);
          }}
          onCreate={async (name, question) => {
            await persistNavigation();
            const project = await window.bunny.createProject({ name, question });
            setSnapshot(current => current && ({ ...current, projects: [project, ...current.projects.filter(p => p.id !== project.id)] }));
            setProjectId(project.id);
            flash("새 프로젝트를 만들었습니다.");
          }}
          onManage={() => {
            setDialog("settings");
            requestAnimationFrame(() => document.getElementById("settings-projects")?.scrollIntoView());
          }} />
        <nav>
          <button
            className={!covered && scope === "run" ? "active" : ""}
            onClick={() => navigate("run")}
          >
            <Compass size={17} />
            문헌 탐색
          </button>
          <button
            className={!fullPage && research ? "active" : ""}
            data-help={`질문에 답하는 딥 리포트, 계보 리포트, 근거 표를 만들고 엽니다.${researchRequests ? ` 직접 받아야 할 논문이 ${researchRequests}편 있습니다.` : ""}`}
            onClick={() => openResearch(false)}
          >
            {researchJobs ? <LoaderCircle size={17} className="spin" /> : <ScrollText size={17} />}
            리서치
            <span className="nav-count">{snapshot.researches.length + snapshot.genealogies.length || ""}</span>
          </button>
          <ShelfTree
            shelf={snapshot.shelf}
            scope={covered ? "" : scope}
            scopeId={scopeId}
            navigate={navigate}
            onRegister={openReclass}
            onSetup={() => {
              setDialog("settings");
              requestAnimationFrame(() => document.getElementById("settings-shelf")?.scrollIntoView());
            }}
          />
          {/* Preprints of the shelf and of every project: a question, not a place to browse. */}
          {(snapshot.published.count > 0 || snapshot.published.replacing) && <button className="published-notice"
            data-help="프리프린트로 보관한 논문 가운데 학술지나 학회에 정식으로 나온 것입니다. 확인하고 고른 논문만 출판본으로 바꿉니다."
            onClick={() => setDialog("published")}>
            {snapshot.published.replacing ? <LoaderCircle size={15} className="spin" /> : <BookCheck size={15} />}
            <span className="topic-name">{snapshot.published.replacing ? "출판본으로 바꾸는 중" : `출판된 프리프린트 ${snapshot.published.count.toLocaleString()}편`}</span>
          </button>}
          <div className="nav-label">라이브러리</div>
          <ArchiveTree
            key={projectId}
            classification={snapshot.classification}
            count={snapshot.counts.archive || 0}
            scope={covered ? "" : scope}
            scopeId={scopeId}
            navigate={navigate}
          />
          {(
            [
              { key: "pending", label: "검토 대기함", icon: Inbox },
              { key: "starred", label: "핵심 문헌", icon: Star },
              { key: "reading", label: "읽기 목록", icon: Bookmark },
            ] as const
          ).map(({ key, label, icon: Icon }) => (
            <button
              key={key}
              className={!covered && scope === key ? "active" : ""}
              data-help={
                {
                  pending: "이번 탐색에서 검토할 임시 문헌입니다. 새 검색을 시작하면 비워집니다.",
                  starred: "중요하다고 별표 표시한 문헌입니다.",
                  reading: "읽기 상태를 지정한 문헌을 모아 봅니다.",
                }[key]
              }
              onClick={() => navigate(key)}
            >
              <Icon size={17} />
              {label}
              <span className="nav-count">{snapshot.counts[key] || 0}</span>
            </button>
          ))}
          <details className="manual-collections">
          <summary>수동 컬렉션 <span className="nav-count">{snapshot.collections.length}</span></summary>
          <div className="manual-collection-items">
            <button
              className="new-collection"
              title="새 컬렉션"
              onClick={() => {
                setName("");
                setDialog("collection");
              }}
            >
              <Plus size={14} />
              새 컬렉션
            </button>
          {snapshot.collections.length ? (
            snapshot.collections.map((c) => (
              <button
                key={c.id}
                className={
                  !covered && scope === "collection" && scopeId === c.id
                    ? "active"
                    : ""
                }
                data-help={`${c.name}에 모아 둔 문헌을 봅니다.`}
                onClick={() => navigate("collection", c.id)}
              >
                <Folder size={16} />
                <span className="ellipsis">{c.name}</span>
                <span className="nav-count">{c.count}</span>
              </button>
            ))
          ) : null}
          </div>
          </details>
        </nav>
        <div className="sidebar-bottom">
          <button onClick={() => setDialog("import")}>
            <Upload size={16} />
            문헌 가져오기
          </button>
          <button
            data-help="제외한 문헌과 이유를 확인하고 다시 포함할 수 있습니다."
            onClick={() => navigate("excluded")}
          >
            <Archive size={15} />
            제외 문헌
            <span className="nav-count">{snapshot.counts.excluded}</span>
          </button>
          <button
            data-help="삭제한 문헌을 확인하고 복원합니다."
            onClick={() => navigate("trash")}
          >
            <Trash2 size={15} />
            휴지통<span className="nav-count">{snapshot.counts.trash}</span>
          </button>
          <button
            className={dialog === "settings" ? "active" : ""}
            onClick={() => setDialog("settings")}
          >
            <SettingsIcon size={16} />
            설정
            <span className="local-dot" />
            로컬
          </button>
        </div>
      </ResizableSidebar>
      <div className="main-shell">
        <header className="topbar">
          <div className="navigation-buttons" aria-label="화면 이동">
            <button
              aria-label="이전 단계"
              data-help="이전 화면의 선택 문헌과 필터를 복원합니다. 저장한 자료는 바뀌지 않습니다."
              disabled={(!readerActive && !covered && navigation.index === 0) || busy}
              onClick={() => travel(-1)}
            >
              <ArrowLeft size={17} />
            </button>
            <button
              aria-label="다음 단계"
              data-help="뒤로 이동하기 전의 화면으로 다시 갑니다."
              disabled={
                covered ||
                navigation.index >= navigation.keys.length - 1 ||
                busy
              }
              onClick={() => travel(1)}
            >
              <ArrowRight size={17} />
            </button>
          </div>
          <div className="breadcrumb">
            <span className="breadcrumb-project" title={currentProject?.name}>{currentProject?.name}</span>
            <ChevronRight size={13} />
            <strong>{dialog === "settings" ? "설정" : research ? researchTitle : title}</strong>
          </div>
          <div className="topbar-actions" hidden={fullPage || (!!research && !readerActive)}>
            {scope !== "run" && (
              <button onClick={() => setDialog("import")}>
                <Upload size={15} />
                문헌 가져오기
              </button>
            )}
            <button
              title="직전 라이브러리 변경 되돌리기"
              className="icon-button"
              onClick={() =>
                void task(async () => {
                  flash(
                    (await window.bunny.undo({ projectId }))
                      ? "직전 변경을 되돌렸습니다."
                      : "되돌릴 변경이 없습니다.",
                  );
                })
              }
            >
              <RotateCcw size={16} />
            </button>
            <button onClick={() => setDialog("export")}>
              <Download size={15} />
              내보내기
            </button>
            <button
              className="icon-button"
              title="상세 패널 전환"
              onClick={() => setInspectorOpen(!inspectorOpen)}
            >
              {inspectorOpen ? (
                <PanelRightClose size={17} />
              ) : (
                <PanelRightOpen size={17} />
              )}
            </button>
          </div>
        </header>
        {dialog === "settings" && (
          <Settings
            settings={snapshot.settings}
            onClose={() => setDialog(null)}
            onSaved={refresh}
            onError={onError}
            onRestored={() => {
              initialized.current = "";
              setHydratedProject("");
              setProjectId("");
              setScope("archive");
              setScopeId("");
              setSelected([]);
              setInspectorId(null);
              refresh();
            }}
            projects={snapshot.projects}
            projectId={projectId}
            onRenameProject={async (id, name) => {
              const project = await window.bunny.updateProject({ projectId: id, name });
              setSnapshot(current => current && ({ ...current, projects: current.projects.map(p => p.id === id ? project : p) }));
            }}
            onProjectCreated={async (project, summary, withoutPdf) => {
              await persistNavigation();
              setSnapshot((current) => current && ({ ...current, projects: [project, ...current.projects.filter((p) => p.id !== project.id)] }));
              setDialog(null);
              setResearch(null);
              setProjectId(project.id);
              flash(withoutPdf ? `${summary} · PDF 없는 ${withoutPdf}편은 아카이브의 ‘PDF 원문 찾기’로 확보할 수 있습니다.` : summary);
            }}
            onDeleteProject={async (id) => {
              const deleted = snapshot.projects.find(p => p.id === id);
              const next = snapshot.projects.find(p => p.id !== id);
              const leaving = id === projectId && !!next;
              if (leaving) {
                // Leave the project first, so nothing reads or saves it once it is gone.
                await persistNavigation();
                setProjectId(next.id);
              }
              try {
                await window.bunny.deleteProject({ projectId: id });
              } catch (error) {
                // Nothing was deleted: go back to the project.
                if (leaving) setProjectId(id);
                throw error;
              }
              setSnapshot(current => current && ({ ...current, projects: current.projects.filter(p => p.id !== id) }));
              flash(`‘${deleted?.name}’ 프로젝트를 삭제했습니다.`);
            }}
          />
        )}
        {!fullPage && research?.kind === "home" && (
          <div className="research-page" hidden={!!readerActive}>
            <ResearchHome
              key={projectId}
              page={research}
              snapshot={snapshot}
              projectId={projectId}
              question={currentProject?.question || snapshot.seeds?.question || ""}
              onPage={setResearch}
              onSettings={() => setDialog("settings")}
              onChanged={refresh}
              onRead={(workId, attachmentId, page) => void openArticle(workId, attachmentId, page).catch(onError)}
              onError={onError}
            />
          </div>
        )}
        {!fullPage && research?.kind === "report" && (
          <ResearchWorkspace
            key={research.id}
            id={research.id}
            hidden={!!readerActive}
            snapshot={snapshot}
            onBack={() => setResearch(researchHome())}
            onRead={(workId, attachmentId, page) => void openArticle(workId, attachmentId, page).catch(onError)}
            onDeleted={() => {
              setResearch(researchHome());
              refresh();
            }}
            onError={onError}
          />
        )}
        {!fullPage && research?.kind === "genealogy" && (
          <GenealogyWorkspace
            key={research.id}
            id={research.id}
            app={snapshot.settings}
            onError={onError}
            onBack={() => setResearch(researchHome())}
            onDeleted={() => {
              setResearch(researchHome());
              refresh();
            }}
          />
        )}
        {!fullPage && (!research || readerActive) && (
          <>
            <div className="seed-strip" hidden={!seeds.length}>
              <div>
                <Leaf size={15} />
                <strong>초기 관심</strong>
                {seeds.length ? (
                  <>
                    <span>{seeds.length}편 고정</span>
                    <span className="seed-question">
                      {snapshot.seeds?.question || "seed의 제목·초록·주제 기준"}
                    </span>
                  </>
                ) : (
                  <span>논문을 선택해 관심 기준을 정하세요.</span>
                )}
              </div>
              <button
                className="text-button"
                onClick={() => setDialog("seeds")}
              >
                {seeds.length ? "기준 변경" : "seed 지정"}
                <ChevronRight size={13} />
              </button>
            </div>
            <div className="article-modebar" aria-label="탐색과 원문 전환">
              <div className="article-mode-switch">
                <button aria-pressed={!readerActive} onClick={() => setReaderVisible(false)}>{research ? <><ScrollText size={15} />리서치로</> : <><List size={15} />탐색</>}</button>
                <button aria-pressed={!!readerActive} disabled={!inspected?.attachmentCount} onClick={() => {
                  if (reader?.projectId === projectId && reader.work.id === inspectorId) setReaderVisible(true);
                  else if (inspectorId) void openArticle(inspectorId).catch(onError);
                }}><FileText size={15} />원문 보기</button>
              </div>
              {readerActive && reader.attachments.length > 1 ? <select aria-label="원문 PDF 선택" value={reader.attachmentId} onChange={e => setReader({ ...reader, attachmentId: e.target.value })}>{reader.attachments.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</select> : <span>{readerActive ? "PDF 본문 대화 · 탐색 대화와 별도 보관" : "논문을 선택해 초록을 확인하고 첨부 원문을 읽어보세요"}</span>}
            </div>
            <div
              className={
                "workspace " +
                (scope === "run" ? "discovery-workspace" : "library-workspace")
              }
            >
              <main className="workspace-main" hidden={!!readerActive}>
                <div className="workspace-heading">
                  <div>
                    {scope === "topic" || scope === "unclassified" ? (
                      <button className="text-button archive-breadcrumb" onClick={() => navigate("archive")}>내 아카이브 <ChevronRight size={13} /></button>
                    ) : scope === "shelf" && scopeId !== SHELF_ALL ? (
                      <button className="text-button archive-breadcrumb" onClick={() => navigate("shelf", SHELF_ALL)}>서고 <ChevronRight size={13} /></button>
                    ) : <div className="eyebrow">{scope === "run" ? "DISCOVER" : scope === "shelf" ? "SHELF" : "LIBRARY"}</div>}
                    <h1>
                      {title}
                      {!startScreen && <span>{(list.total + (list.shelf?.length || 0)).toLocaleString()}</span>}
                      {/* The sidebar counts the inbox's files, like 수신함 정리; say so when they outnumber its papers. */}
                      {!startScreen && scope === "shelf" && scopeId === SHELF_INBOX && !localQuery.trim() && !list.hidden && snapshot.shelf.inbox > list.total && (
                        <small title="같은 논문의 PDF가 둘 이상 있거나 아직 색인 중인 PDF가 있으면 논문 수보다 많습니다.">PDF {snapshot.shelf.inbox.toLocaleString()}개</small>
                      )}
                    </h1>
                  </div>
                  <div className="workspace-actions">
                  {(scope === "archive" || scope === "collection" || (scope === "shelf" && snapshot.shelf.folders.some((f) => f.id === scopeId))) && <button className="secondary" onClick={() => openResearch(true)}
                    data-help="이 목록의 문헌으로 질문에 답하는 딥 리포트, 계보 리포트, 근거 표를 만듭니다.">
                    <ScrollText size={15} /> 리서치
                  </button>}
                  {(archiveScope || scope === "collection") && <button className="secondary" onClick={() => setDialog("download")} disabled={!snapshot.counts.archive}>
                    <Download size={15} /> PDF 원문 찾기
                  </button>}
                  {archiveScope && <button className="secondary" disabled={busy || !!active || classifying || !snapshot.counts.archive}
                    onClick={() => {
                      if (!snapshot.settings.aiEnabled) { setDialog("settings"); return; }
                      void task(async () => {
                        const job = await window.bunny.classifyArchive({ projectId });
                        if (projectRef.current === projectId)
                          setSnapshot(current => current && ({ ...current, classification: { ...current.classification, job } }));
                      });
                    }}>
                    {classifying ? <LoaderCircle size={15} className="spin" /> : <Sparkles size={15} />}
                    {classifying ? "분류 중" : classification?.topics.length ? `분류 갱신${classification.unclassified ? ` · 미분류 ${classification.unclassified}편` : ""}` : "분류"}
                  </button>}
                  {scope === "shelf" && (scopeId === SHELF_INBOX || scopeId === snapshot.shelf.uncategorized?.id) && <button className="secondary" disabled={!snapshot.shelf.online}
                    data-help="비슷한 서고 논문의 폴더(로컬 임베딩)와 AI 판정으로 수신함 PDF가 갈 폴더를 제안합니다. 미분류 목록에서 열면 미분류 PDF도 다시 판정합니다. 확인하고 승인한 PDF만 옮깁니다."
                    onClick={() => setDialog("shelfSort")}>
                    <FolderInput size={15} /> 수신함 정리
                  </button>}
                  {scope === "shelf" && (shelfLeaf || shelfScopeAll) && <button className="secondary" disabled={!snapshot.shelf.online}
                    data-help="폴더의 분류 규칙을 정하고, 다른 폴더에 있는 논문 가운데 그 규칙에 맞는 것을 찾아 옮깁니다. 규칙과 파일은 승인한 뒤에만 바뀌고 한 번에 되돌릴 수 있습니다."
                    onClick={() => openReclass(newLeaf?.path ?? shelfLeaf?.relPath.normalize("NFC") ?? null)}>
                    <FolderSync size={15} /> {newLeaf ? "새 분류로 등록" : "재분류"}
                  </button>}
                  {(scope === "archive" || (scope === "shelf" && shelfScopeAll)) && <button className="secondary"
                    data-help="arXiv·bioRxiv 같은 프리프린트로 보관한 논문이 정식으로 출판되었는지 확인하고, 고른 논문을 출판본으로 바꿉니다. 서고와 모든 프로젝트의 아카이브를 함께 봅니다."
                    onClick={() => setDialog("published")}>
                    <BookCheck size={15} /> 출판본 확인
                  </button>}
                  {scope === "shelf" && <button className="secondary" disabled={!snapshot.shelf.online || ["paused", "scanning"].includes(snapshot.shelf.job.state)}
                    data-help="서고 폴더를 지금 다시 읽어, Finder에서 지우거나 옮긴 PDF를 바로 반영합니다. 지운 PDF는 서지·임베딩 기록과 함께 색인에서 빼고, 프로젝트 논문의 PDF 연결은 같은 논문의 다른 서고 PDF로 옮깁니다. 서고 파일은 건드리지 않습니다."
                    onClick={() => void task(() => window.bunny.shelfControl({ action: "reindex" }))}>
                    <RefreshCw size={15} /> 다시 색인
                  </button>}
                  <div className="view-switch">
                    {(
                      [
                        { key: "list", icon: List, label: "목록" },
                        { key: "graph", icon: Network, label: "그래프" },
                        { key: "timeline", icon: Route, label: "흐름" },
                      ] as const
                    ).map(({ key, icon: Icon, label }) => (
                      <button
                        aria-label={`${label} 보기`}
                        key={key}
                        className={view === key ? "active" : ""}
                        onClick={() => setView(key)}
                      >
                        <Icon size={16} />
                        <span>{label}</span>
                      </button>
                    ))}
                  </div>
                  </div>
                </div>
                {/* The view's main search, under its title: OpenAlex or PubMed in 문헌 탐색, the shelf's ranked search (or PubMed), or a word filter elsewhere. */}
                {scope === "run" ? (
                  <div className="search-section">
                    <form
                      className="search-form"
                      role="search"
                      onSubmit={(e) => {
                        e.preventDefault();
                        void discover("search", undefined, false, { query, source: pubmed ? "pubmed" : "openalex" }).catch(onError);
                      }}
                    >
                      <Search size={20} aria-hidden="true" />
                      {/* The chip names where the search goes; pressing it switches OpenAlex and PubMed. */}
                      <button type="button" className="search-scope"
                        aria-label={pubmed ? "검색 범위 PubMed · 눌러서 OpenAlex로 바꾸기" : "검색 범위 OpenAlex · 눌러서 PubMed로 바꾸기"}
                        data-help={pubmed
                          ? "PubMed 전체에서 찾습니다. 영어 검색어와 PMID·DOI, PubMed 검색식을 읽습니다. 서고에 이미 있는 논문에는 결과에 서고 배지가 붙습니다. 누르면 OpenAlex에서 찾습니다."
                          : "OpenAlex에서 찾습니다. 서고에 이미 있는 논문에는 결과에 서고 배지가 붙습니다. 서고 안에서 찾으려면 사이드바에서 서고를 고르세요. 누르면 PubMed에서 찾습니다."}
                        onClick={() => setPubmed((on) => !on)}>
                        {pubmed ? "PubMed" : "OpenAlex"}
                      </button>
                      <input
                        ref={searchInput}
                        aria-label={pubmed ? "PubMed에서 논문 검색" : "OpenAlex에서 논문 검색"}
                        placeholder={pubmed ? "연구 주제, 키워드, PMID, DOI로 PubMed 검색" : "연구 주제, 제목, DOI, arXiv, PMID로 논문 찾기"}
                        value={query}
                        onChange={(e) => setQuery(e.target.value)}
                      />
                      <kbd>⌘ K</kbd>
                      <button
                        className="primary"
                        disabled={busy || startingDiscovery !== null || !!active || searchPending || !query.trim()}
                        aria-busy={searchPending}
                        type="submit"
                      >
                        {searchPending ? "검색 중…" : "검색"}
                        {searchPending ? <LoaderCircle size={15} className="spin" aria-hidden="true" /> : <ArrowRight size={15} aria-hidden="true" />}
                      </button>
                    </form>
                    <details className="search-options-menu">
                      <summary aria-label="검색 옵션">
                        <SlidersHorizontal size={16} />
                      </summary>
                      <div className="search-options">
                        <label>
                          <select
                            aria-label="검색 정렬"
                            value={searchSort}
                            onChange={(e) =>
                              setSearchSort(e.target.value as typeof searchSort)
                            }
                          >
                            <option value="relevance">검색 관련순</option>
                            <option value="citations" disabled={pubmed}>피인용수순</option>
                            <option value="year">최신순</option>
                          </select>
                        </label>
                        <label className="check">
                          <input
                            type="checkbox"
                            checked={semantic && !pubmed}
                            disabled={pubmed}
                            onChange={(e) => setSemantic(e.target.checked)}
                          />
                          의미 검색
                        </label>
                        <span className="search-provider">
                          {pubmed ? "PubMed" : "OpenAlex"}
                          {!pubmed && !snapshot.settings.openalexConfigured && (
                            <button
                              className="text-button"
                              onClick={() => setDialog("settings")}
                            >
                              API 키 설정
                            </button>
                          )}
                        </span>
                        <button
                          className="ai-button"
                          disabled={busy || !!active || !query.trim()}
                          onClick={() => {
                            if (
                              !snapshot.settings.aiEnabled ||
                              (snapshot.settings.aiProvider === "openai" && !snapshot.settings.openaiConfigured)
                            ) {
                              setDialog("settings");
                              flash(
                                "설정에서 AI 연결을 선택하고 AI 추천을 켜 주세요.",
                              );
                            } else void discover("ai").catch(onError);
                          }}
                        >
                          <Sparkles size={15} />
                          핵심 논문 찾기<span className="badge">실험</span>
                        </button>
                      </div>
                    </details>
                  </div>
                ) : scope === "shelf" ? (
                  snapshot.shelf.configured && <div className="search-section">
                    <form
                      className="search-form"
                      role="search"
                      onSubmit={(e) => {
                        e.preventDefault();
                        // Read the field itself: Enter can commit a Hangul syllable in the same keystroke.
                        const field = e.currentTarget.elements.namedItem("q") as HTMLInputElement;
                        // With 내 서고 switched off the box asks PubMed; the results open in 문헌 탐색.
                        if (pubmed) {
                          const text = field.value.trim();
                          if (text) void discover("search", undefined, false, { query: text, source: "pubmed" }).catch(onError);
                          return;
                        }
                        setLocalQuery(field.value.trim());
                        setOffset(0);
                      }}
                    >
                      {(pubmed ? searchPending : loading && shelfSearch) ? <LoaderCircle size={20} className="spin" aria-hidden="true" /> : <Search size={20} aria-hidden="true" />}
                      {/* The chip names where the search goes; pressing it switches the shelf and PubMed. */}
                      {/* No title: the tooltip would put a folder's name back on the PubMed chip; the help names the folder. */}
                      <button type="button" className={`search-scope${pubmed ? "" : " local"}`}
                        aria-label={pubmed ? "검색 범위 PubMed · 눌러서 내 서고로 바꾸기" : `검색 범위 ${shelfScopeAll ? "내 서고" : title} · 눌러서 PubMed로 바꾸기`}
                        data-help={pubmed
                          ? "PubMed 전체에서 찾습니다. 결과는 문헌 탐색에 열리고, 서고에 이미 있는 논문에는 서고 배지가 붙습니다. PubMed는 영어 검색어와 PMID·DOI, PubMed 검색식을 읽습니다. 누르면 서고 안에서 찾습니다."
                          : `${shelfScopeAll ? "서고" : `'${title}' 폴더`} 안에서만 찾습니다. 제목·초록의 의미가 가까운 논문을 관련도순으로 보여 주며 한국어 질의도 됩니다. 단어가 들어 있는지로 거르려면 필터의 포함어를 쓰세요. 누르면 PubMed 전체에서 찾습니다.`}
                        onClick={() => setPubmed((on) => !on)}>
                        {pubmed ? <Globe size={13} aria-hidden="true" /> : <LibraryBig size={13} aria-hidden="true" />}
                        <span>{pubmed ? "PubMed" : shelfScopeAll ? "내 서고" : title}</span>
                      </button>
                      <input
                        ref={searchInput}
                        name="q"
                        aria-label={pubmed ? "PubMed에서 논문 검색" : shelfScopeAll ? "서고에서 의미로 검색" : `${title}에서 의미로 검색`}
                        placeholder={pubmed ? "PubMed 전체에서 주제·키워드·PMID로 검색" : shelfScopeAll ? "서고 전체에서 주제·질문으로 검색" : "이 폴더에서 주제·질문으로 검색"}
                        value={searchDraft}
                        onChange={(e) => setSearchDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Escape" && (searchDraft || localQuery)) {
                            e.preventDefault();
                            setLocalQuery("");
                            setSearchDraft("");
                          }
                        }}
                      />
                      {(searchDraft || localQuery) && (
                        <button type="button" className="icon-button search-clear" title="검색 지우기" aria-label="검색 지우기"
                          onClick={() => { setLocalQuery(""); setSearchDraft(""); }}>
                          <X size={14} />
                        </button>
                      )}
                      <kbd>⌘ K</kbd>
                      <button className="primary" type="submit"
                        disabled={pubmed && (busy || startingDiscovery !== null || !!active || searchPending)}
                        aria-busy={pubmed && searchPending}
                        data-help={pubmed ? "PubMed에서 찾아 문헌 탐색에 결과를 엽니다." : "입력한 주제·질문과 뜻이 가까운 서고 논문을 관련도순으로 찾습니다."}>
                        {pubmed && searchPending ? "검색 중…" : "검색"}
                        {pubmed && searchPending ? <LoaderCircle size={15} className="spin" aria-hidden="true" /> : <ArrowRight size={15} aria-hidden="true" />}
                      </button>
                    </form>
                  </div>
                ) : (
                  <div className="search-section">
                    <form
                      className="search-form"
                      role="search"
                      onSubmit={(e) => {
                        e.preventDefault();
                        // Read the field itself: Enter can commit a Hangul syllable in the same keystroke.
                        const field = e.currentTarget.elements.namedItem("q") as HTMLInputElement;
                        setLocalQuery(field.value.trim());
                        setOffset(0);
                      }}
                    >
                      <Search size={20} aria-hidden="true" />
                      <span className="search-scope local" title={title}
                        data-help="이 목록 안에서 찾습니다. 제목·저자·초록·인용키·메모·태그에 입력한 단어가 모두 들어 있는 문헌만 남기며, 단어의 순서와 위치는 상관없습니다.">
                        <BookOpen size={13} aria-hidden="true" />
                        <span>{title}</span>
                      </span>
                      <input
                        ref={searchInput}
                        name="q"
                        aria-label={`${title}에서 찾기`}
                        placeholder="제목·저자·초록·메모의 단어로 찾기"
                        value={localQuery}
                        onChange={(e) => {
                          setLocalQuery(e.target.value);
                          setOffset(0);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Escape" && localQuery) {
                            e.preventDefault();
                            setLocalQuery("");
                          }
                        }}
                      />
                      {localQuery && (
                        <button type="button" className="icon-button search-clear" title="검색 지우기" aria-label="검색 지우기"
                          onClick={() => setLocalQuery("")}>
                          <X size={14} />
                        </button>
                      )}
                      <kbd>⌘ K</kbd>
                      <button className="primary" type="submit" data-help="입력한 단어가 모두 들어 있는 문헌만 목록에 남깁니다. 입력하는 동안에도 바로 걸러집니다.">
                        검색
                        <ArrowRight size={15} aria-hidden="true" />
                      </button>
                    </form>
                  </div>
                )}
                {scope === "shelf" && (!snapshot.shelf.online || snapshot.shelf.job.state !== "idle" || snapshot.shelf.job.message) && <div className={`classification-status shelf-job ${!snapshot.shelf.online ? "failed" : ""}`} role="status">
                  <span>{!snapshot.shelf.online && <WifiOff size={13} />} {snapshot.shelf.job.message || shelfJobLabel(snapshot.shelf)}{!snapshot.shelf.online ? " · PDF 열기만 NAS 연결이 필요합니다." : ""}</span>
                  {snapshot.shelf.job.state === "confirm" && <button className="text-button" onClick={() => void task(() => window.bunny.shelfControl({ action: "confirmMissing" }))}>사라진 파일 반영</button>}
                  {["indexing", "scanning"].includes(snapshot.shelf.job.state) && <button className="icon-button" title="서고 색인 일시정지" aria-label="서고 색인 일시정지" onClick={() => void task(() => window.bunny.shelfControl({ action: "pause" }))}><Square size={14} /></button>}
                  {snapshot.shelf.job.state === "paused" && <button className="text-button" onClick={() => void task(() => window.bunny.shelfControl({ action: "resume" }))}><Play size={12} />재개</button>}
                </div>}
                {screeningTarget && !startScreen && (
                  <ScreeningBar
                    projectId={projectId}
                    state={snapshot.screening}
                    target={screeningTarget}
                    targetLabel={screeningLabel}
                    selected={selected}
                    canAccept={scope === "run" || scope === "pending"}
                    busy={busy}
                    onOpen={() => setDialog("screening")}
                    onChanged={(state) => setSnapshot((current) => current && ({ ...current, screening: state }))}
                    onNotice={(text) => flash(text)}
                    onError={onError}
                  />
                )}
                {archiveScope && classification?.job && <div className={`classification-status ${classification.job.status}`} role="status">
                  <span>{classification.job.message}</span>
                  {classifying && <button className="icon-button" title="자동 분류 취소" aria-label="자동 분류 취소" onClick={() => void task(() => window.bunny.cancelClassification({ projectId }))}><Square size={14} /></button>}
                </div>}
                {scope === "run" && currentRun && (
                  <div className="run-context">
                    <div className="run-wayfinding">
                      <nav className="run-trail" aria-label="탐색 경로">
                        {trail.map((r, index) => (
                          <span key={r.id}>
                            {index > 0 && (
                              <ChevronRight size={12} aria-hidden="true" />
                            )}
                            <button
                              aria-current={
                                r.id === scopeId ? "step" : undefined
                              }
                              disabled={busy}
                              data-help={
                                r.id === scopeId
                                  ? `현재 단계입니다. ${r.query || "선택 문헌에서 탐색"}`
                                  : `이 단계의 선택과 필터로 돌아갑니다. ${r.query || ""}`
                              }
                              onClick={() =>
                                openRun(r, trail[index + 1]?.inputIds)
                              }
                            >
                              {index + 1}.{" "}
                              {runLabel(r)}
                            </button>
                          </span>
                        ))}
                      </nav>
                      <span className="run-origin">
                        현재 {trail.length}단계 ·{" "}
                        {currentRun.inputIds.length
                          ? `출발 문헌 ${currentRun.inputIds.length}편`
                          : currentRun.query || "문헌 탐색"}
                      </span>
                    </div>
                  </div>
                )}
                {scope === "run" && currentRun?.import && (
                  <div className="run-import-results">
                    <ImportResults
                      runId={currentRun.id}
                      refreshKey={currentRun.updatedAt}
                      busy={busy || !!active}
                      onError={onError}
                      onResume={() =>
                        task(() =>
                          window.bunny.controlRun({
                            runId: currentRun.id,
                            action: "resume",
                          }),
                        )
                      }
                    />
                  </div>
                )}
                <div className="selection-bar">
                  <label>
                    <input
                      type="checkbox"
                      checked={
                        list.works.length > 0 &&
                        list.works.every((w) => selectedIds.has(w.id))
                      }
                      onChange={(e) =>
                        setSelected(
                          e.target.checked
                            ? [
                                ...new Set([
                                  ...selected,
                                  ...list.works.map((w) => w.id),
                                ]),
                              ]
                            : [],
                        )
                      }
                    />
                    <strong className={selected.length ? "selection-count active" : "selection-count"}>
                      {selected.length
                        ? `${selected.length}편 선택됨`
                        : seeds.length
                          ? `초기 관심 ${seeds.length}편`
                          : "문헌 선택"}
                    </strong>
                    {hiddenSelected > 0 && (
                      <span>({hiddenSelected}편 숨김)</span>
                    )}
                  </label>
                  <DiscoveryMenu
                    disabled={busy || !!active}
                    canDiscover={!!(selected.length || seeds.length)}
                    onDiscover={(mode, shelfOnly) => void discover(mode, undefined, shelfOnly).catch(onError)}
                    basis={basis}
                    onBasis={setBasis}
                    shelf={snapshot.shelf.configured}
                  />
                  {uncategorizedScope && (
                    <button
                      disabled={busy || !selected.length || !snapshot.shelf.online}
                      data-help="선택한 미분류 논문을 고른 폴더로 옮깁니다. AI 판정 없이 바로 옮기며, 그 자리에서 새 폴더를 만들 수도 있습니다."
                      onClick={() => fileInto(selected)}
                    >
                      <FolderOutput size={14} />
                      폴더로 보내기…
                    </button>
                  )}
                  {archiveScope && !savesOutside ? (
                    <button
                      disabled={busy || !selected.length}
                      data-help="선택한 문헌을 아카이브에서 빼 검토 대기함으로 돌려보냅니다. 논문·PDF·메모는 그대로이고 상단 되돌리기로 복원할 수 있습니다."
                      onClick={unarchiveSelected}
                    >
                      <BookmarkMinus size={14} />
                      아카이브에서 빼기
                    </button>
                  ) : (
                    <button
                      disabled={!selected.length}
                      onClick={() =>
                        patch(
                          selected,
                          { screening: "included" },
                          `${selected.length}편을 저장했습니다.`,
                        )
                      }
                    >
                      <Bookmark size={14} />
                      저장
                    </button>
                  )}
                  {currentCollection && (
                    <button
                      disabled={busy || !selected.length}
                      data-help="선택한 문헌을 이 컬렉션에서만 뺍니다. 아카이브·다른 컬렉션·서고에는 그대로 남고 상단 되돌리기로 복원할 수 있습니다."
                      onClick={() => uncollect(selected)}
                    >
                      <FolderMinus size={14} />
                      컬렉션에서 빼기
                    </button>
                  )}
                  <button onClick={() => setDialog("seeds")}>
                    <Leaf size={14} />
                    seed
                  </button>
                  <button onClick={() => setDialog("export")}>
                    <Download size={14} />
                    내보내기
                  </button>
                  {/* In a collection the removal at hand is 컬렉션에서 빼기; the trash stays in 일괄 편집. */}
                  {scope !== "trash" && !currentCollection && (
                    <button
                      className="danger"
                      disabled={busy || !selected.length}
                      data-help={`선택한 문헌을 이 프로젝트의 휴지통으로 옮겨 프로젝트의 모든 목록에서 뺍니다.${archiveScope ? " 컬렉션에 든 문헌은 아카이브에 남깁니다." : ""} 휴지통에서 복원할 수 있고 서고 PDF는 그대로입니다.`}
                      onClick={trashSelected}
                    >
                      <Trash2 size={14} />
                      휴지통
                    </button>
                  )}
                  <button title="일괄 편집" onClick={() => setDialog("bulk")}>
                    <MoreHorizontal size={17} />
                  </button>
                  {scope === "pending" && (
                    <button
                      disabled={busy || !!active || !!classifying || !snapshot.counts.pending}
                      data-help="검색·필터와 관계없이 검토 대기함 전체를 비웁니다. 논문·PDF·메모·탐색 이력은 보존되며 상단 되돌리기로 복원할 수 있습니다."
                      onClick={clearPending}
                    >
                      <Inbox size={14} />
                      검토 대기함 비우기
                    </button>
                  )}
                  {scope === "trash" && (
                    <>
                      <button
                        className="danger"
                        disabled={busy || !!active || !selected.length}
                        onClick={() => confirmTrashDeletion()}
                      >
                        <Trash2 size={14} />
                        선택 영구 삭제
                      </button>
                      <button
                        className="danger"
                        disabled={busy || !!active || !snapshot.counts.trash}
                        onClick={() => confirmTrashDeletion(true)}
                      >
                        휴지통 비우기
                      </button>
                    </>
                  )}
                </div>
                <div className="list-toolbar" hidden={startScreen}>
                  {/* Elsewhere the search box under the title does this; here it searches OpenAlex. */}
                  {scope === "run" && (
                    <div className="local-search">
                      <Search size={14} />
                      <input
                        aria-label="현재 결과에서 찾기"
                        placeholder="결과 내 검색"
                        value={localQuery}
                        onChange={(e) => {
                          setLocalQuery(e.target.value);
                          setOffset(0);
                        }}
                      />
                    </div>
                  )}
                  {scope !== "run" && (
                    <div
                      className="reading-filter"
                      role="group"
                      aria-label="읽기 상태 필터"
                    >
                      {(
                        [
                          [undefined, "전체"],
                          ["planned", "읽을 예정"],
                          ["reading", "읽는 중"],
                          ["read", "읽음"],
                        ] as const
                      ).map(([reading, label]) => (
                        <button
                          key={label}
                          aria-pressed={filters.reading === reading}
                          onClick={() => setFilters({ ...filters, reading })}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  )}
                  {/* A disclosure: it opens and closes the filter box right below the toolbar. */}
                  <button
                    className={`filter-toggle${filtersOpen ? " open" : ""}`}
                    aria-expanded={filtersOpen}
                    aria-controls="filter-panel"
                    // One note for both states: a shown note keeps its text while the pointer stays on the button.
                    data-help="아래 필터 상자를 펼치거나 접습니다. AI 추천·논문 성격·연도·피인용수 등으로 목록을 좁히고, 접어도 걸어 둔 조건은 그대로 적용됩니다."
                    onClick={() => setFiltersOpen(!filtersOpen)}
                  >
                    <SlidersHorizontal size={15} />
                    필터
                    {conditions.length > 0 && <span className="filter-count">{negating ? "NOT" : conditions.length}</span>}
                    <ChevronDown size={15} className="filter-chevron" aria-hidden />
                  </button>
                  <button
                    className="icon-button"
                    title="문헌 직접 등록"
                    onClick={() => setDialog("manual")}
                  >
                    <Plus size={16} />
                  </button>
                </div>
                {wordSearch && (
                  <div className="search-status" role="status">
                    <span>{loading ? "찾는 중…" : `‘${localQuery.trim()}’의 단어가 모두 들어 있는 문헌 ${list.total.toLocaleString()}편`}</span>
                    <span className="search-status-actions">
                      <button className="text-button" onClick={() => setLocalQuery("")}>
                        검색 지우기
                      </button>
                    </span>
                  </div>
                )}
                {shelfSearch && (
                  <div className="search-status" role="status">
                    <span>
                      {answerMode
                        ? `‘${localQuery.trim()}’에 대한 답변 · 서고 본문 구절 근거`
                        : passageMode
                        ? `‘${localQuery.trim()}’ 관련 본문 구절 · 관련도순`
                        : loading
                        ? "서고에서 찾는 중…"
                        : `‘${localQuery.trim()}’ 관련 ${list.total.toLocaleString()}편${sort === "rank" ? " · 관련도순" : ""}`}
                      {!passageMode && !answerMode && !loading && list.search && !list.search.semantic && !list.search.identifier &&
                        " · Ollama를 쓸 수 없어 검색어가 들어 있는 논문만 찾았습니다."}
                    </span>
                    <span className="search-status-actions">
                      <span className="segmented" role="group" aria-label="검색 결과 단위">
                        <button aria-pressed={!passageMode && !answerMode} onClick={() => chooseShelfMode("papers")}>논문</button>
                        <button aria-pressed={passageMode} onClick={() => chooseShelfMode("passages")}>본문 구절</button>
                        <button aria-pressed={answerMode} title="찾은 본문 구절만 근거로 AI가 답하고 인용을 확인합니다" onClick={() => chooseShelfMode("answer")}>답변</button>
                      </span>
                      {!shelfScopeAll && (
                        <button className="text-button" onClick={() => {
                          const q = localQuery;
                          navigate("shelf", SHELF_ALL);
                          setLocalQuery(q);
                          setOffset(0);
                        }}>
                          서고 전체에서 찾기
                        </button>
                      )}
                      <button className="text-button" onClick={() => { setLocalQuery(""); setSearchDraft(""); }}>
                        검색 지우기
                      </button>
                    </span>
                  </div>
                )}
                {/* Always mounted so the box can slide open and shut; while shut it is inert. */}
                <div className={`filter-drawer${filtersOpen ? " open" : ""}`} inert={!filtersOpen}>
                  <div className="filter-drawer-inner">
                    <Filters value={filters} onChange={setFilters} />
                  </div>
                </div>
                {conditions.length > 0 && (
                  <div className="filter-status">
                    <span>
                      <strong>{negating ? "NOT" : "필터"}</strong>{" "}
                      {negating ? `(${conditions.join(" · ")})` : conditions.join(" · ")}
                      {` → ${negating ? "조건에 맞지 않는" : "조건에 맞는"} 문헌 ${list.total.toLocaleString()}편 / ${list.scoped.toLocaleString()}편`}
                      {list.deferred ? ` · 관련성 판단 보류 ${list.deferred}편` : ""}
                    </span>
                  </div>
                )}
                {scope === "run" && !!list.context?.length && (
                  <details className="graph-context">
                    <summary>
                      출발·초기 기준 문헌 {list.context.length}편 · 후보 집계와
                      별도 표시
                    </summary>
                    <GroupSelection ids={list.context.map((w) => w.id)} selected={selectedIds} setSelected={setSelected} />
                    <div>
                      {list.context.map((w) => (
                        <label key={w.id}>
                          <input
                            type="checkbox"
                            checked={selectedIds.has(w.id)}
                            onChange={(e) =>
                              setSelected((ids) =>
                                e.target.checked
                                  ? [...new Set([...ids, w.id])]
                                  : ids.filter((id) => id !== w.id),
                              )
                            }
                          />
                          <button onClick={() => inspect(w.id)}>
                            {w.title}
                          </button>
                        </label>
                      ))}
                    </div>
                  </details>
                )}
                {scope === "run" && !!list.shelf?.length && (
                  <details className="shelf-pinned" open>
                    <summary><LibraryBig size={15} />내 서고에서 찾음 {list.shelf.length}편 <span className="subtle">· 이미 가진 PDF · 다운로드 불필요</span></summary>
                    <GroupSelection ids={list.shelf.map((w) => w.id)} selected={selectedIds} setSelected={setSelected} />
                    <div>
                      {list.shelf.map((w) => (
                        <div key={w.id} className={`shelf-pinned-row ${inspectorId === w.id ? "inspected" : ""} ${selectedIds.has(w.id) ? "selected" : ""}`}
                          onContextMenu={(e) => {
                            e.preventDefault();
                            setSelected((ids) => ids.includes(w.id) ? ids.filter((id) => id !== w.id) : [...ids, w.id]);
                          }}>
                          <input type="checkbox" aria-label={`${w.title} 선택`} checked={selectedIds.has(w.id)}
                            onChange={(e) => setSelected((ids) => e.target.checked ? [...new Set([...ids, w.id])] : ids.filter((id) => id !== w.id))} />
                          <button onClick={() => inspect(w.id)}>
                            <strong>{w.title}</strong>
                            <span>{w.authors.slice(0, 2).join(" · ") || "저자 미상"}{w.authors.length > 2 ? " 외" : ""} · {w.year || "연도 미상"}</span>
                          </button>
                          <span className="folder-chip" title={w.shelf?.path}>{w.evidence?.shelf?.folder?.split("/").pop() || w.shelf?.folder.split("/").pop() || "수신함"}</span>
                          <span className="pinned-origins">{w.evidence?.origins.filter((o) => !o.startsWith("내 서고")).length ? "외부 검색에도 있음" : ""}</span>
                          {w.attachmentCount > 0 && (
                            <button className="icon-button read-row" aria-label={`${w.title} 원문 보기`} title="원문 보기" onClick={() => void openArticle(w.id).catch(onError)}>
                              <FileText size={14} />
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  </details>
                )}
                <div className="results-area">
                  {answerMode ? (
                    <PassageAnswerView
                      projectId={projectId}
                      question={localQuery.trim()}
                      folderId={shelfScopeAll ? undefined : scopeId}
                      onOpen={(workId, attachmentId, page) => void openArticle(workId, attachmentId, page).catch(onError)}
                      onInspect={inspect}
                      onSettings={() => setDialog("settings")}
                    />
                  ) : passageMode ? (
                    <PassageResults
                      projectId={projectId}
                      query={localQuery.trim()}
                      folderId={shelfScopeAll ? undefined : scopeId}
                      onOpen={(workId, attachmentId, page) => void openArticle(workId, attachmentId, page).catch(onError)}
                      onInspect={inspect}
                      onError={onError}
                    />
                  ) : loading && !list.works.length ? (
                    <div className="results-loading">
                      <LoaderCircle size={24} className="spin" />
                      <span>문헌을 불러오는 중…</span>
                    </div>
                  ) : !list.works.length && !graphScope && list.shelf?.length ? (
                    <p className="subtle shelf-only-note">
                      {currentRun?.rankingVersion === "shelf-v1" ? "서고에서만 찾았습니다. 외부 검색은 검색 버튼으로 실행하세요." : "서고 밖 검색 결과가 없거나 필터로 숨겨졌습니다."}
                    </p>
                  ) : !list.works.length && !graphScope ? (
                    <div className="empty-state">
                      <div className="empty-graphic">
                        <div className="orbit-node n1" />
                        <div className="orbit-node n2" />
                        <div className="orbit-node n3" />
                        <div className="orbit-line l1" />
                        <div className="orbit-line l2" />
                        <div className="orbit-line l3" />
                        <div className="center-bunny">
                          <Bunny size={48} />
                        </div>
                      </div>
                      <h2>
                        {negating && list.scoped
                          ? "필터 조건에 맞지 않는 문헌이 없습니다."
                          : list.hidden
                          ? "조건에 맞는 문헌이 없습니다."
                          : shelfSearch
                            ? `‘${localQuery.trim()}’ 관련 논문을 찾지 못했습니다.`
                          : wordSearch
                            ? `‘${localQuery.trim()}’의 단어가 모두 들어 있는 문헌이 없습니다.`
                          : scope === "archive"
                            ? "첫 문헌부터 시작하세요."
                            : scope === "shelf"
                            ? snapshot.shelf.configured ? "이 폴더에 색인된 논문이 없습니다." : "서고를 연결하세요."
                          : scope === "pending"
                              ? "검토를 기다리는 문헌이 없습니다."
                              : scope === "run"
                                ? "연구의 출발점을 찾아보세요."
                                : `아직 ${title}이 없습니다.`}
                      </h2>
                      <p>
                        {negating && list.scoped
                          ? "모든 문헌이 필터 조건에 맞습니다. 조건 반전을 끄면 다시 보입니다."
                          : list.hidden
                          ? "필터 조건을 완화하거나 초기화해 주세요."
                          : shelfSearch
                            ? "다른 표현으로 찾거나 서고 전체에서 검색해 보세요."
                          : wordSearch
                            ? "철자를 확인하거나 단어를 줄여 보세요. 저자는 성만 적어도 됩니다."
                          : "주제나 DOI로 검색하고 관심 논문을 골라보세요. 기존 BibTeX와 PDF로도 시작할 수 있습니다."}
                      </p>
                      <div className="inline-actions">
                        <button
                          className="primary"
                          onClick={() => {
                            navigate("run");
                            requestAnimationFrame(() =>
                              searchInput.current?.focus(),
                            );
                          }}
                        >
                          <Search size={16} />
                          논문 검색
                        </button>
                        <button onClick={() => setDialog("import")}>
                          <Upload size={16} />
                          문헌 가져오기
                        </button>
                      </div>
                      <button
                        className="text-button manual-start"
                        onClick={() => setDialog("manual")}
                      >
                        문헌 직접 등록
                        <ArrowUpRight size={12} />
                      </button>
                      {startScreen && <RecentRuns runs={explorationRuns}
                        label={runLabel}
                        onOpen={(run) => openRun(run)} />}
                    </div>
                  ) : view === "list" ? (
                    <>
                      <div className="table-heading">
                        <input
                          id="page-selection"
                          aria-label={pageSelectionLabel}
                          type="checkbox"
                          checked={allPageSelected}
                          ref={input => {
                            if (input) input.indeterminate = somePageSelected && !allPageSelected;
                          }}
                          onChange={(e) =>
                            setSelected(
                              e.target.checked
                                ? [
                                    ...new Set([
                                      ...selected,
                                      ...list.works.map((w) => w.id),
                                    ]),
                                  ]
                                : selected.filter(
                                    (id) =>
                                      !list.works.some((w) => w.id === id),
                                  ),
                            )
                          }
                        />
                        <div className="selection-scopes">
                          <label className="page-selection-label" htmlFor="page-selection"
                            data-help="행을 클릭하면 자세히 보고, 오른쪽 클릭하면 선택합니다. shift를 누르고 고르면 범위가 선택됩니다.">
                            {pageSelectionLabel}
                          </label>
                          {morePages && (
                            <label className="page-selection-label all-selection">
                              <input
                                type="checkbox"
                                checked={allSelected}
                                ref={input => {
                                  if (input) input.indeterminate = someSelected && !allSelected;
                                }}
                                onChange={(e) =>
                                  setSelected(
                                    e.target.checked
                                      ? [...new Set([...selected, ...list.ids])]
                                      : selected.filter((id) => !listedIds.has(id)),
                                  )
                                }
                              />
                              {allSelected ? "모두 선택 해제" : `모두 선택 · ${list.total.toLocaleString()}편`}
                            </label>
                          )}
                          <button
                            type="button"
                            className="invert-selection"
                            disabled={!list.ids.length}
                            data-help={invertHelp}
                            onClick={invertSelection}
                          >
                            <ArrowRightLeft size={12} />
                            선택 반전
                          </button>
                        </div>
                        {(
                          [
                            ["similarity", "유사도", `유사도가 높은 문헌부터 봅니다. ${similarityBasis}`],
                            ["year", "연도", "최근 문헌부터 봅니다."],
                            ["citations", "피인용수", "피인용수가 많은 문헌부터 봅니다."],
                          ] as const
                        ).map(([key, label, help]) => {
                          // A header sorts its column, largest first; pressed again it gives the list's own order back.
                          const off = key === "similarity" && !scored;
                          const active = sort === key && !off;
                          return (
                            <button
                              key={key}
                              type="button"
                              className="column-sort"
                              aria-pressed={active}
                              disabled={off}
                              data-help={off
                                ? scope === "run" || shelfSearch ? "이 목록에는 유사도가 없습니다." : "초기 관심(seed·연구 질문)을 정하면 유사도가 보입니다."
                                : active ? `원래 순서(${listOrder})로 되돌립니다.` : help}
                              onClick={() => {
                                setSort(active ? "rank" : key);
                                setOffset(0);
                              }}
                            >
                              {label}
                              {active && <ArrowDown size={11} aria-hidden />}
                            </button>
                          );
                        })}
                        <span />
                      </div>
                      <div className={`paper-list${scope === "run" ? " run-list" : ""}`}>
                        {list.works.map((w, index) => (
                          <article
                            key={w.id}
                            className={
                              "paper-row " +
                              (selectedIds.has(w.id) ? "selected " : "") +
                              (inspectorId === w.id ? "inspected " : "") +
                              (w.evidence?.hidden.length ? "filtered" : "")
                            }
                            // Right-click toggles the row's selection, like its checkbox (shift selects a range).
                            onContextMenu={(e) => {
                              e.preventDefault();
                              toggle(w.id, index, e.shiftKey);
                            }}
                          >
                            <input
                              type="checkbox"
                              aria-label={`${w.title} 선택`}
                              checked={selectedIds.has(w.id)}
                              onClick={(e) => {
                                e.stopPropagation();
                                toggle(w.id, index, e.shiftKey);
                              }}
                              onChange={() => {}}
                            />
                            <button
                              className="paper-main"
                              // Browsing shows the record only; the PDF loads on 원문 보기.
                              onClick={() => inspect(w.id)}
                            >
                              <h3>{w.title}</h3>
                              {/* The journal follows the authors on their line, out of the way of the verdict and role. */}
                              <p className="byline">
                                {w.authors.slice(0, 3).join(" · ") ||
                                  "저자 미상"}
                                {w.authors.length > 3 ? " 외" : ""}
                                {(w.venue || w.type) && <span className="venue">{w.venue || w.type}</span>}
                              </p>
                              <div className="paper-meta">
                                {/* The verdict leads the line so a list reads down one column; its reasons show on hover. */}
                                {w.screen && (
                                  <span className={`screen-badge ${w.screen.recommendation}${w.screen.stale ? " stale" : ""}`}
                                    data-help={screenExplanation(w.screen).full} data-help-wide="">
                                    AI {RECOMMENDATION_NAMES[w.screen.recommendation]}{w.screen.stale ? " · 기준 변경 전" : ""}
                                  </span>
                                )}
                                {w.screen?.role.fits === true && <span className="role-chip" data-help={w.screen.role.label}>역할 · {w.screen.role.roles[0]}{w.screen.role.roles.length > 1 ? ` 외 ${w.screen.role.roles.length - 1}` : ""}</span>}
                                {w.screen?.role.fits === false && <span className="role-chip none" data-help={w.screen.role.label}>역할 없음</span>}
                                {seeds.includes(w.id) && (
                                  <span className="seed-label">◆ seed</span>
                                )}
                                {w.evidence?.ai && (
                                  <span className="green">
                                    ✧ {w.evidence.ai.role}
                                  </span>
                                )}
                                {w.evidence?.deferred && (
                                  <span className="warning-text">
                                    관련성 판단 보류
                                  </span>
                                )}
                                {w.character?.type && <span>{CHARACTER_TYPES[w.character.type]}</span>}
                                {w.shelf && scope !== "shelf" && (
                                  <span className={`shelf-badge ${w.shelf.match === "title" ? "hint" : ""}`} title={w.shelf.path}>
                                    <LibraryBig size={11} />
                                    {w.shelf.match === "title" ? "서고에 같은 제목" : `서고 · ${w.shelf.folder.split("/").pop()}`}
                                  </span>
                                )}
                                {scope === "shelf" && w.shelf && ["review", "provisional"].includes(w.shelf.status) && (
                                  w.shelf.stage === "resolved"
                                    ? <span className="warning-text">확인 필요</span>
                                    : <span className="subtle">서지 확인 대기</span>
                                )}
                                {scope === "shelf" && !w.abstract && <span className="subtle">초록 없음</span>}
                                {scope === "shelf" && w.abstract && w.raw?.abstractSource === "pdf" && <span className="subtle">PDF에서 추출한 초록</span>}
                                {scope === "shelf" && w.state.screening === "included" && <span className="green">이 프로젝트에 저장됨</span>}
                                {scope === "shelf" && w.state.screening === "trash" && <span className="subtle">이 프로젝트 휴지통에 있음</span>}
                                {scope === "shelf" && scopeId !== w.shelf?.folderId && w.shelf && !(scopeId === SHELF_INBOX && w.shelf.folder === "수신함") && (
                                  <span className="folder-chip">{w.shelf.folder.split("/").pop()}</span>
                                )}
                                {w.state.reading !== "unread" && (
                                  <span>{READ[w.state.reading]}</span>
                                )}
                                {w.attachmentCount > 0 && (
                                  <span>
                                    <FileText size={11} />
                                    {w.attachmentCount}
                                  </span>
                                )}
                              </div>
                              {w.evidence?.hidden.length ? (
                                <div className="row-reason warning-text">
                                  {w.evidence.hidden.join(" · ")}
                                </div>
                              ) : (
                                w.evidence?.reasons[0] && (
                                  <div className="row-reason">
                                    {w.evidence.reasons[0]}
                                  </div>
                                )
                              )}
                            </button>
                            <span className="similarity-cell">
                              {typeof w.evidence?.score === "number" ? w.evidence.score.toFixed(2) : "—"}
                            </span>
                            <span className="year-cell">{w.year || "—"}</span>
                            <span className="citation-cell">
                              {w.citations?.toLocaleString() ?? "—"}
                            </span>
                            <div className="row-actions">
                              <button
                                className={
                                  "icon-button save-row " +
                                  (w.state.screening === "included"
                                    ? "active"
                                    : "")
                                }
                                title={
                                  w.state.screening === "included"
                                    ? "저장됨 · 클릭해 대기함으로 이동"
                                    : "아카이브에 저장"
                                }
                                onClick={() =>
                                  patch([w.id], {
                                    screening:
                                      w.state.screening === "included"
                                        ? "pending"
                                        : "included",
                                  })
                                }
                              >
                                {w.state.screening === "included" ? (
                                  <Check size={17} />
                                ) : (
                                  <Bookmark size={17} />
                                )}
                              </button>
                              {uncategorizedScope && (
                                <button
                                  className="icon-button file-row"
                                  aria-label={`${w.title} 폴더로 보내기`}
                                  title="폴더로 보내기"
                                  disabled={!snapshot.shelf.online}
                                  onClick={() => fileInto([w.id])}
                                >
                                  <FolderOutput size={15} />
                                </button>
                              )}
                              {w.attachmentCount > 0 && (
                                <button
                                  className="icon-button read-row"
                                  aria-label={`${w.title} 원문 보기`}
                                  title="원문 보기"
                                  onClick={() => void openArticle(w.id).catch(onError)}
                                >
                                  <FileText size={15} />
                                </button>
                              )}
                            </div>
                          </article>
                        ))}
                      </div>
                    </>
                  ) : (
                    <Graph
                      works={graphWorks}
                      topics={graphTopics}
                      subfolders={list.subfolders}
                      resultTotal={list.total}
                      connected={list.graph?.connected}
                      skippedLinks={list.graph?.skipped}
                      contextIds={graphContextIds}
                      edges={list.edges}
                      links={list.links}
                      selected={selected}
                      seeds={seeds}
                      inspectId={inspectorId}
                      onInspect={inspect}
                      onSelection={setSelected}
                      timeline={view === "timeline"}
                      outside={outside}
                      outsideLoading={outsideLoading}
                      positions={positions}
                      onPositions={setPositions}
                    />
                  )}
                </div>
                <div className="results-footer" hidden={startScreen || passageMode || answerMode}>
                  <span>
                    {graphView
                      ? `연결된 ${list.works.length.toLocaleString()}편 / ${list.total.toLocaleString()}편`
                      : `${displayWindow.offset + (list.works.length ? 1 : 0)}–${displayWindow.offset + list.works.length} / ${list.total}편`}
                    {scope === "run" &&
                    currentRun?.total !== null &&
                    currentRun?.total !== undefined
                      ? ` · API 전체 ${currentRun.total.toLocaleString()}편`
                      : ""}
                  </span>
                  <div>
                    {/* The list heading has its own 모두 선택 and 선택 반전; a graph has no heading. */}
                    {graphView && list.total > 0 && (
                      <button
                        className="text-button"
                        onClick={() =>
                          setSelected([...new Set([...selected, ...list.ids])])
                        }
                      >
                        현재 필터 결과 {list.total}편 선택
                      </button>
                    )}
                    {graphView && list.total > 0 && (
                      <button
                        className="text-button"
                        data-help={`현재 필터 결과 ${list.total}편에서 선택한 문헌은 해제하고 선택하지 않은 문헌을 선택합니다. 필터 조건에 맞지 않는 문헌을 보려면 필터의 조건 반전(NOT)을 쓰세요.`}
                        onClick={invertSelection}
                      >
                        선택 반전
                      </button>
                    )}
                    {!graphView && offset + list.works.length < list.total && limit < 500 && (
                      <button
                        disabled={loading || limit >= 500}
                        onClick={() => setLimit(Math.min(500, limit + 50))}
                      >
                        50편 더 표시
                      </button>
                    )}
                    {!graphView && offset > 0 && (
                      <button
                        disabled={loading}
                        onClick={() => {
                          setList(EMPTY);
                          setOffset(Math.max(0, offset - limit));
                        }}
                      >
                        이전 페이지
                      </button>
                    )}
                    {!graphView && limit >= 500 &&
                      offset + list.works.length < list.total && (
                        <button
                          disabled={loading}
                          onClick={() => {
                            setList(EMPTY);
                            setOffset(offset + limit);
                          }}
                        >
                          다음 500편
                        </button>
                      )}
                    {scope === "run" &&
                      currentRun?.tasks.some((t) => t.cursor ||
                        (snapshot.settings.linkedDiscoveries && t.kind === "linked" && (t.size || 20) < 200)) &&
                      !active && (
                        <button
                          onClick={() =>
                            void task(() =>
                              window.bunny.controlRun({
                                runId: scopeId,
                                action: "more",
                              }),
                            )
                          }
                        >
                          API 추가 조회
                        </button>
                      )}
                  </div>
                </div>
              </main>
              {reader?.projectId === projectId && <Suspense fallback={<div className="reader-loading">원문 뷰어 준비 중…</div>}><ArticleReader key={`${projectId}:${reader.attachmentId}`} projectId={projectId} work={reader.work} attachmentId={reader.attachmentId} jump={reader.jump} visible={!!readerActive} onBrowse={() => setReaderVisible(false)} /></Suspense>}
              {inspectorOpen && (
                <ResizableInspector>
                <RightPane
                  context={chatContext}
                  onReadPdf={attachmentId => { if (inspectorId) void openArticle(inspectorId, attachmentId).catch(onError); }}
                  settings={snapshot.settings}
                  onSettings={() => setDialog("settings")}
                  work={inspected?.id === inspectorId ? inspected : null}
                  projectId={projectId}
                  collections={snapshot.collections}
                  note={
                    inspected
                      ? (drafts[inspected.id]?.text ?? inspected.state.note)
                      : ""
                  }
                  noteStatus={
                    inspected && drafts[inspected.id]
                      ? drafts[inspected.id].failed
                        ? "저장 실패 · 입력 유지"
                        : "저장 중…"
                      : "자동 저장"
                  }
                  onNote={(text) => {
                    if (inspected)
                      setDrafts((d) => ({
                        ...d,
                        [inspected.id]: { text, projectId },
                      }));
                  }}
                  onPatch={(p) => {
                    if (inspected) patch([inspected.id], p);
                  }}
                  onClose={() => setInspectorOpen(false)}
                  onEdit={() => setDialog("edit")}
                  onDiscover={(m, ids) => void discover(m, ids).catch(onError)}
                  onError={onError}
                  onInspect={inspect}
                  onNotice={(text) => flash(text)}
                  seed={!!inspected && seeds.includes(inspected.id)}
                />
                </ResizableInspector>
              )}
            </div>
          </>
        )}
        <footer className="statusbar">
          <span className="status-left">
            {active ? (
              <>
                <LoaderCircle size={13} className="spin" />
                {active.message}
                <button
                  onClick={() =>
                    void task(() =>
                      window.bunny.controlRun({
                        runId: active.id,
                        action: "cancel",
                      }),
                    )
                  }
                >
                  <Square size={10} />
                  취소
                </button>
              </>
            ) : currentRun ? (
              <>
                <span
                  className={
                    "status-dot " +
                    (currentRun.status === "failed" ? "error" : "")
                  }
                />
                {currentRun.message}
                {[
                  "cancelled",
                  "interrupted",
                  "failed",
                  "paused_budget",
                ].includes(currentRun.status) && (
                  <button
                    onClick={() =>
                      void task(() =>
                        window.bunny.controlRun({
                          runId: currentRun.id,
                          action: "resume",
                        }),
                      )
                    }
                  >
                    <Play size={12} />
                    재개
                  </button>
                )}
              </>
            ) : ["scanning", "indexing"].includes(snapshot.shelf.job.state) ? (
              <>
                <LoaderCircle size={13} className="spin" />
                {snapshot.shelf.job.message}
                {snapshot.shelf.job.total ? ` · ${(snapshot.shelf.job.done || 0).toLocaleString()}/${snapshot.shelf.job.total.toLocaleString()}` : ""}
              </>
            ) : (
              <>
                <span className="status-dot" />
                로컬 라이브러리 · 저장된 문헌은 오프라인에서 이용 가능
              </>
            )}
          </span>
          {!fullPage && (
            <span className={`status-selection${selected.length ? " active" : ""}`} role="status" aria-live="polite" aria-atomic="true">
              선택한 논문 {selected.length}편
              {hiddenSelected > 0 && ` · 현재 목록 밖 ${hiddenSelected}편 포함`}
            </span>
          )}
          <span>
            {failedNotes.length > 0 && (
              <button
                onClick={() =>
                  setDrafts((d) =>
                    Object.fromEntries(
                      Object.entries(d).map(([id, v]) => [
                        id,
                        { ...v, failed: false },
                      ]),
                    ),
                  )
                }
              >
                실패한 노트 {failedNotes.length}개 다시 저장
              </button>
            )}
            ⌘S 저장 · ⌘E 내보내기
          </span>
        </footer>
      </div>
      <HelpTooltip />
      {toast &&
        createPortal(
          <div
            className={"toast " + (toast.error ? "error" : "")}
            role={toast.error ? "alert" : "status"}
          >
            {toast.error ? <AlertCircle size={17} /> : <Check size={17} />}
            <span>{toast.text}</span>
            <button
              className="icon-button"
              title="알림 닫기"
              onClick={() => setToast(null)}
            >
              <X size={15} />
            </button>
          </div>,
          document.querySelector("dialog[open]") || document.body,
        )}
      {dialog === "import" && (
        <ImportDialog
          projectId={projectId}
          collections={snapshot.collections}
          shelf={snapshot.shelf.configured}
          onClose={() => setDialog(null)}
          onError={onError}
          onImported={(r) => {
            navigate("pending");
            if (r.ids[0]) inspect(r.ids[0]);
            refresh();
          }}
          onRun={openRun}
        />
      )}
      {dialog === "shelfSort" && <ShelfSortDialog aiEnabled={snapshot.settings.aiEnabled}
        uncategorized={scope === "shelf" && scopeId === snapshot.shelf.uncategorized?.id}
        onClose={() => setDialog(null)} onError={onError} onSettings={() => setDialog("settings")} />}
      {dialog === "shelfReclass" && <ShelfReclassDialog aiEnabled={snapshot.settings.aiEnabled} folder={reclassing}
        onClose={() => setDialog(null)} onError={onError} onSettings={() => setDialog("settings")} />}
      {dialog === "published" && <PublishedDialog onClose={() => setDialog(null)} onError={onError} />}
      {dialog === "shelfFile" && <ShelfFileDialog aiEnabled={snapshot.settings.aiEnabled}
        papers={filing.map((id) => ({ id, title: list.works.find((w) => w.id === id)?.title }))}
        onClose={() => setDialog(null)} onError={onError}
        onFiled={(result, folder) => {
          setDialog(null);
          setSelected((ids) => ids.filter((id) => !filing.includes(id)));
          flash(`${result.moved.toLocaleString()}편을 ‘${folder.split("/").pop()}’ 폴더로 옮겼습니다.${result.created?.length ? " 새 폴더를 만들었습니다." : ""}`);
        }} />}
      {dialog === "download" && <DownloadDialog key={projectId} projectId={projectId} selected={selected} scope={scope} scopeId={scopeId}
        runs={snapshot.runs} busy={busy || !!active || !!classifying}
        onClose={() => setDialog(null)} onError={onError} />}
      {(dialog === "manual" || dialog === "edit") && (
        <WorkEditor
          work={dialog === "edit" ? inspected || undefined : undefined}
          projectId={projectId}
          onClose={() => setDialog(null)}
          onError={onError}
          onSaved={(w) => {
            if (dialog === "manual") navigate("archive");
            inspect(w.id);
            refresh();
          }}
        />
      )}
      {dialog === "seeds" && (
        <SeedDialog
          projectId={projectId}
          selected={selected}
          profile={snapshot.seeds}
          history={snapshot.seedHistory}
          question={query || currentProject?.question || ""}
          aiEnabled={snapshot.settings.aiEnabled}
          onClose={() => setDialog(null)}
          onError={onError}
          onSaved={(saved) => {
            refresh();
            flash(
              snapshot.settings.aiEnabled && saved.question.trim() && !saved.queries?.length
                ? "초기 관심 기준을 저장했습니다. 영어 검색어는 만들지 못해 다음 관련 논문 탐색에서 다시 만듭니다."
                : "초기 관심 기준을 저장했습니다.",
            );
          }}
        />
      )}
      {dialog === "export" && (
        <ExportDialog
          projectId={projectId}
          selected={selected}
          visibleIds={list.ids}
          collectionId={scope === "collection" ? scopeId : undefined}
          collections={snapshot.collections}
          archiveCount={snapshot.counts.archive}
          onClose={() => setDialog(null)}
          onError={onError}
          onDone={flash}
        />
      )}
      {dialog === "screening" && (
        <ScreeningDialog
          key={projectId}
          projectId={projectId}
          state={snapshot.screening}
          onClose={() => setDialog(null)}
          onSaved={(state) => setSnapshot((current) => current && ({ ...current, screening: state }))}
          onError={onError}
        />
      )}
      {dialog === "collection" && (
        <Modal
          title="새 컬렉션"
          onClose={() => setDialog(null)}
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void task(async () => {
                await window.bunny.createCollection({ projectId, name });
                setDialog(null);
              });
            }}
          >
            <label className="field">
              이름
              <input
                autoFocus
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
              />
            </label>
            <footer className="modal-footer">
              <button type="button" onClick={() => setDialog(null)}>
                취소
              </button>
              <button
                type="submit"
                disabled={busy || !name.trim()}
                className="primary"
              >
                만들기
              </button>
            </footer>
          </form>
        </Modal>
      )}
      {dialog === "deleteTrash" && trashDeletion && (
        <Modal
          title={
            trashDeletion.request.target.kind === "all"
              ? "휴지통 비우기"
              : "선택 문헌 영구 삭제"
          }
          onClose={() => {
            if (!busy) {
              setDialog(null);
              setTrashDeletion(null);
            }
          }}
        >
          <p>
            {trashDeletion.request.target.kind === "all"
              ? `검색·필터와 관계없이 이 프로젝트의 휴지통에 있는 문헌 ${trashDeletion.count}편을 모두 영구 삭제합니다.`
              : `선택한 문헌 ${trashDeletion.count}편을 이 프로젝트에서 영구 삭제합니다.`}
          </p>
          <p>
            이 프로젝트의 검토 기록·메모·컬렉션 연결·탐색 결과가 삭제되며,
            복원하거나 실행 취소할 수 없습니다. 다른 프로젝트의 문헌은
            유지됩니다.
          </p>
          {trashDeletion.shelfFiles.length > 0 && (
            <div className="trash-shelf-files">
              <p className="subtle">
                서고 PDF {trashDeletion.shelfFiles.length}개는 지우지 않습니다.
                파일도 서고 목록도 그대로이며, 다시 가져오면 처음 가져온
                것처럼 검토 대기함에 들어옵니다.
              </p>
              <ul>
                {trashDeletion.shelfFiles.slice(0, 5).map((path) => (
                  <li key={path} title={path}>{path}</li>
                ))}
                {trashDeletion.shelfFiles.length > 5 && (
                  <li className="subtle">외 {trashDeletion.shelfFiles.length - 5}개</li>
                )}
              </ul>
            </div>
          )}
          <footer className="modal-footer">
            <button
              disabled={busy}
              onClick={() => {
                setDialog(null);
                setTrashDeletion(null);
              }}
            >
              취소
            </button>
            <button
              className="danger"
              disabled={busy || !trashDeletion.count}
              onClick={deleteTrash}
            >
              {busy ? "삭제 중…" : `${trashDeletion.count}편 영구 삭제`}
            </button>
          </footer>
        </Modal>
      )}
      {dialog === "bulk" && (
        <Modal
          title={`${selected.length}편 일괄 편집`}
          onClose={() => setDialog(null)}
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              saveToCollection(bulkTarget);
            }}
          >
            <label className="field">
              컬렉션
              <select
                value={bulkTarget}
                onChange={(e) => setBulkCollection(e.target.value)}
              >
                <option value="" disabled>
                  컬렉션 선택
                </option>
                {snapshot.collections.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
                <option value={NEW_COLLECTION}>+ 새 컬렉션 만들기…</option>
              </select>
            </label>
            {bulkCreating && (
              <label className="field">
                새 컬렉션 이름
                <input
                  autoFocus
                  maxLength={160}
                  value={bulkCollectionName}
                  onChange={(e) => setBulkCollectionName(e.target.value)}
                  placeholder="예: 서론 핵심 문헌"
                />
              </label>
            )}
            <button
              type="submit"
              disabled={
                busy ||
                !selected.length ||
                !bulkTarget ||
                (bulkCreating && !bulkCollectionName.trim())
              }
            >
              {bulkCreating ? <Plus size={14} /> : <Folder size={14} />}
              {bulkCreating ? "만들고 저장" : "컬렉션에 저장"}
            </button>
          </form>
          <div className="field">
            읽기 상태
            <div className="reading-bulk" role="group" aria-label="선택한 문헌의 읽기 상태">
              {Object.entries(READ).map(([key, v]) => (
                <button
                  key={key}
                  disabled={busy || !selected.length}
                  onClick={() =>
                    patch(
                      selected,
                      { reading: key as LibraryState["reading"] },
                      `${selected.length}편을 ${v}으로 표시했습니다.`,
                    )
                  }
                >
                  {v}
                </button>
              ))}
            </div>
          </div>
          <label className="field">
            태그 (입력한 태그로 교체)
            <input
              value={bulkTags}
              onChange={(e) => setBulkTags(e.target.value)}
            />
          </label>
          <button
            onClick={() =>
              patch(
                selected,
                {
                  tags: bulkTags
                    .split(",")
                    .map((t) => t.trim())
                    .filter(Boolean),
                },
                "태그를 저장했습니다.",
              )
            }
          >
            <Tags size={14} />
            태그 적용
          </button>
          <label className="field">
            제외 이유
            <input
              value={bulkReason}
              onChange={(e) => setBulkReason(e.target.value)}
              placeholder="예: 연구 질문과 무관"
            />
          </label>
          <div className="inline-actions">
            <button
              onClick={() => {
                patch(selected, { screening: "excluded", reason: bulkReason });
                setDialog(null);
              }}
            >
              제외
            </button>
            <button onClick={() => patch(selected, { starred: true })}>
              <Star size={14} />
              핵심 표시
            </button>
            {currentCollection && (
              <button disabled={busy || !selected.length} onClick={() => uncollect(selected)}>
                <FolderMinus size={14} />
                컬렉션에서 빼기
              </button>
            )}
            {scope !== "trash" && (
              <button
                className="danger"
                disabled={busy || !selected.length}
                onClick={trashSelected}
              >
                <Trash2 size={14} />
                {currentCollection ? "프로젝트 휴지통으로" : "휴지통"}
              </button>
            )}
            {scope === "trash" && (
              <button
                className="danger"
                disabled={busy || !!active || !selected.length}
                onClick={() => confirmTrashDeletion()}
              >
                <Trash2 size={14} />
                선택 영구 삭제
              </button>
            )}
            {scope === "trash" && (
              <button disabled={busy || !selected.length} onClick={restoreSelected}>
                휴지통에서 복원
              </button>
            )}
            {scope === "excluded" && (
              <button
                onClick={() =>
                  patch(selected, { screening: "pending", reason: "" })
                }
              >
                제외 취소
              </button>
            )}
          </div>
          {currentCollection && (
            <p className="subtle">
              컬렉션에서 빼기는 이 컬렉션에서만 뺍니다. 제외는 검토 결정만 바꿀 뿐
              컬렉션에서 빼지 않습니다. 프로젝트 휴지통은 아카이브와 모든 컬렉션에서
              함께 빼며, 휴지통에서 복원할 수 있습니다. 서고 PDF는 어느 쪽이든
              그대로입니다.
            </p>
          )}
          <footer className="modal-footer">
            <button onClick={() => setDialog(null)}>완료</button>
          </footer>
        </Modal>
      )}
    </div>
  );
}
