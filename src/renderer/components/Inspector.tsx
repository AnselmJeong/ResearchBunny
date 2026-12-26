import { isDoiLink, pmidOf } from "../../shared/domain";
import { isPreprintRecord, preprintOrigin } from "../../shared/published";
import { useEffect, useRef, useState } from "react";
import { LinkPanel, LINK_LABELS, type LinkStash } from "./LinkPanel";
import { ScreeningInspector } from "./ScreeningInspector";
import type { ShelfFileDetails } from "../../shared/contracts";
import {
  ArrowUpRight,
  BookOpen,
  Bookmark,
  Check,
  ChevronLeft,
  ChevronRight,
  Edit3,
  FileText,
  FolderOpen,
  Link,
  Plus,
  Star,
  X,
  LibraryBig,
} from "lucide-react";
import type {
  WorkView,
  Attachment,
  Collection,
  DiscoveryMode,
  LinkMode,
  ReadState,
} from "../../shared/types";
const READING_MARKS: [Exclude<ReadState, "unread">, string][] = [
  ["planned", "읽을 예정"],
  ["reading", "읽는 중"],
  ["read", "읽음"],
];
const LINK_HELP: Record<LinkMode, string> = {
  related: "이 논문과 비슷한 논문을 여기에 나열합니다: 내 서고, PubMed 의미 이웃, OpenAlex 관련 논문. 다시 누르면 상세로 돌아갑니다.",
  references: "이 논문이 인용한 연구를 여기에 나열합니다. 다시 누르면 상세로 돌아갑니다.",
  citedBy: "이 논문을 인용한 연구를 여기에 나열합니다. 내 아카이브·서고의 논문이 먼저 나옵니다. 다시 누르면 상세로 돌아갑니다.",
};
/** A paper opened from another paper's list, so 뒤로 can show that list again. */
interface TrailStep {
  id: string;
  title: string;
  mode: LinkMode;
  stash: LinkStash;
  child: string;
}
export function Inspector({
  work,
  projectId,
  collections,
  note,
  noteStatus,
  onNote,
  onPatch,
  onEdit,
  onDiscover,
  onError,
  onInspect,
  seed,
  onReadPdf,
  onNotice,
}: {
  work: WorkView | null;
  projectId: string;
  collections: Collection[];
  note: string;
  noteStatus: string;
  onNote: (text: string) => void;
  onPatch: (patch: Partial<WorkView["state"]>) => void;
  onEdit: () => void;
  onDiscover: (mode: DiscoveryMode, ids: string[]) => void;
  onError: (error: unknown) => void;
  onInspect: (id: string) => void;
  seed: boolean;
  onReadPdf: (attachmentId?: string) => void;
  onNotice: (text: string) => void;
}) {
  const [tab, setTab] = useState<"abstract" | "evidence" | "notes">("abstract");
  // The footer's lists replace the details; papers opened from a list leave a trail back to it.
  const [links, setLinks] = useState<LinkMode | null>(null);
  /** The preprint this record was before 출판본 확인 replaced it. */
  const preprint = work && preprintOrigin(work);
  const [trail, setTrail] = useState<TrailStep[]>([]);
  const [restoring, setRestoring] = useState<{ stash: LinkStash; visited: string } | null>(null);
  const expected = useRef<string | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!work) return;
    if (expected.current === work.id) {
      expected.current = null;
      return;
    }
    // Any other way of choosing a paper starts over at its details.
    expected.current = null;
    setTrail([]);
    setLinks(null);
    setRestoring(null);
  }, [work?.id]);
  const showLinks = (mode: LinkMode | null) => {
    setRestoring(null);
    setLinks(mode);
    if (scroller.current) scroller.current.scrollTop = 0;
  };
  const openLinked = (id: string, stash: LinkStash) => {
    if (!work || !links) return;
    setTrail((t) => [...t, { id: work.id, title: work.title, mode: links, stash, child: id }]);
    setRestoring(null);
    setLinks(null);
    expected.current = id;
    onInspect(id);
  };
  const back = () => {
    const last = trail.at(-1);
    if (!last) return;
    setTrail((t) => t.slice(0, -1));
    setRestoring({ stash: last.stash, visited: last.child });
    setLinks(last.mode);
    expected.current = last.id;
    onInspect(last.id);
  };
  const [shelfFile, setShelfFile] = useState<ShelfFileDetails | null>(null);
  const [doiInput, setDoiInput] = useState("");
  const [resolving, setResolving] = useState(false);
  const shelfFileId = work?.shelf?.match === "identity" ? work.shelf.fileId : null;
  const shownShelfFile = useRef(shelfFileId);
  shownShelfFile.current = shelfFileId;
  useEffect(() => {
    setShelfFile(null);
    setDoiInput("");
    if (!shelfFileId || tab !== "evidence") return;
    let valid = true;
    void window.bunny.shelfFile({ fileId: shelfFileId })
      .then((details) => { if (valid) setShelfFile(details); })
      .catch((error) => { if (valid) onError(error); });
    return () => { valid = false; };
  }, [shelfFileId, tab, work?.fetchedAt]);
  const resolveShelf = (action: "candidate" | "doi" | "keep", value?: string) => {
    if (!shelfFileId) return;
    setResolving(true);
    // A lookup that returns after another paper was opened must not put its candidates under that paper.
    const fileId = shelfFileId;
    void window.bunny.shelfResolve({ fileId, action, value })
      .then((details) => { if (shownShelfFile.current === fileId) setShelfFile(details); })
      .catch(onError)
      .finally(() => setResolving(false));
  };
  const [attachments, setAttachments] = useState<Attachment[]>([]),
    [duplicates, setDuplicates] = useState<WorkView[] | null>(null),
    [tags, setTags] = useState(""),
    [evidenceTitles, setEvidenceTitles] = useState<Record<string, string>>({});
  useEffect(() => {
    let valid = true;
    setDuplicates(null);
    setAttachments([]);
    if (work)
      void window.bunny
        .attachments({ workId: work.id })
        .then(items => { if (valid) setAttachments(items); })
        .catch(error => { if (valid) onError(error); });
    return () => { valid = false; };
  }, [work?.id, work?.attachmentCount]);
  // Tags changed elsewhere (bulk edit, undo) replace the field; a stale copy would be written back on blur.
  const savedTags = work?.state.tags.join(", ") || "";
  useEffect(() => setTags(savedTags), [work?.id, savedTags]);
  useEffect(() => {
    if (!work?.evidence) return;
    void Promise.all(
      work.evidence.seedIds.map((workId) =>
        window.bunny.inspect({ projectId, workId }),
      ),
    )
      .then((works) =>
        setEvidenceTitles(
          Object.fromEntries(works.map((w) => [w.id, w.title])),
        ),
      )
      .catch(() => {});
  }, [work?.id, work?.evidence?.seedIds.join(",")]);
  if (!work)
    return (
      <aside className="inspector empty-inspector">
        <BookOpen size={28} strokeWidth={1} />
        <p>
          논문을 선택하면
          <br />
          서지정보와 초록을 확인할 수 있습니다.
        </p>
        <span>
          선택한 문헌만 저장하고
          <br />
          관심 기준은 따로 관리하세요.
        </span>
      </aside>
    );
  const state = work.state;
  const last = trail.at(-1);
  return (
    <aside className="inspector">
      <div className="inspector-scroll" ref={scroller}>
        {last && (
          <button className="link-trail" onClick={back} title="이 논문을 연 목록으로 돌아갑니다">
            <ChevronLeft size={14} />
            <span>{LINK_LABELS[last.mode]}</span>
            <span className="link-trail-title">{last.title}</span>
          </button>
        )}
        {links ? (
          <LinkPanel
            key={`${work.id}:${links}`}
            projectId={projectId}
            work={work}
            mode={links}
            collections={collections}
            restore={restoring?.stash}
            visited={restoring?.visited}
            onClose={() => showLinks(null)}
            onOpen={openLinked}
            onDiscover={() => onDiscover(links, [work.id])}
            onNotice={onNotice}
            onError={onError}
          />
        ) : (<>
        <div className="paper-kicker">
          <span>{work.type}</span>
          <span>{work.year || "연도 미상"}</span>
          {seed && <span className="badge">◆ 초기 seed</span>}
        </div>
        <h2>{work.title}</h2>
        <p className="authors">{work.authors.join(" · ") || "저자 미상"}</p>
        <p className="venue">
          {work.venue || "발행처 미상"}
          {work.volume && ` · ${work.volume}`}
          {work.pages && ` · ${work.pages}`}
        </p>
        <div className="paper-actions">
          <button
            className={
              state.screening === "included" ? "saved-button" : "save-inspector"
            }
            title={state.screening === "included" ? "클릭하면 아카이브에서 빼 검토 대기함으로 돌려보냅니다" : undefined}
            onClick={() =>
              onPatch({
                screening:
                  state.screening === "included" ? "pending" : "included",
              })
            }
          >
            {state.screening === "included" ? (
              <Check size={15} />
            ) : (
              <Bookmark size={15} />
            )}{" "}
            {state.screening === "included"
              ? "아카이브 저장됨"
              : work.shelf?.match === "identity" ? "프로젝트에 저장" : "아카이브에 저장"}
          </button>
          <button
            title="핵심 표시"
            className={"icon-button " + (state.starred ? "active" : "")}
            onClick={() => onPatch({ starred: !state.starred })}
          >
            <Star size={17} fill={state.starred ? "currentColor" : "none"} />
          </button>
          <button
            title="서지정보 수정"
            className="icon-button"
            onClick={onEdit}
          >
            <Edit3 size={16} />
          </button>
        </div>
        {/* One click marks a state; clicking the marked one returns to 미열람. */}
        <div className="reading-marks" role="group" aria-label="읽기 상태">
          {READING_MARKS.map(([key, label]) => (
            <button
              key={key}
              aria-pressed={state.reading === key}
              title={state.reading === key ? "다시 누르면 미열람으로 돌립니다" : `${label}으로 표시`}
              onClick={() =>
                onPatch({ reading: state.reading === key ? "unread" : key })
              }
            >
              <span className="mark-box" aria-hidden="true">
                {state.reading === key && <Check size={11} strokeWidth={3} />}
              </span>
              {label}
            </button>
          ))}
        </div>
        {work.shelf && (
          <div className={`shelf-strip ${work.shelf.match === "title" ? "hint" : ""}`}>
            <LibraryBig size={15} />
            <span className="folder-chip" title={work.shelf.path}>
              {work.shelf.match === "title" ? "서고에 같은 제목 · " : "서고 · "}{work.shelf.folder}
            </span>
            {work.shelf.match === "identity" && work.shelf.status === "missing" && <span className="warning-text">파일 없음</span>}
            {work.shelf.match === "identity" && ["review", "provisional"].includes(work.shelf.status) && (work.shelf.stage === "resolved"
              ? <span className="badge warning">확인 필요</span>
              : <span className="subtle">서지 확인 대기</span>)}
            {work.shelf.copies > 1 && <span className="subtle">사본 {work.shelf.copies}개</span>}
            <button className="text-button" onClick={() => void window.bunny.shelfReveal({ fileId: work.shelf!.fileId }).catch(onError)}>
              <FolderOpen size={12} />Finder
            </button>
          </div>
        )}
        {work.retracted && (
          <p className="warning-text">공급자가 철회 논문으로 표시했습니다.</p>
        )}
        <div className="paper-stats">
          <div>
            <strong>{work.citations?.toLocaleString() ?? "미상"}</strong>
            <span>전역 피인용수</span>
          </div>
          <div>
            <strong>{work.references?.length ?? "미조회"}</strong>
            <span>확인된 참고문헌</span>
          </div>
          <div>
            <strong>{attachments.length}</strong>
            <span>보관 PDF</span>
          </div>
        </div>
        <div className="paper-links">
          {pmidOf(work) && (
            <button onClick={() => void window.bunny
              .openExternal({ workId: work.id, kind: "linked-discoveries" }).catch(onError)}>
              Linked Discoveries에서 보기 <ArrowUpRight size={13} />
            </button>
          )}
          {work.attachmentCount > 0 && <button onClick={() => onReadPdf()}><FileText size={13} />원문 보기</button>}
          {work.doi && (
            <button
              onClick={() =>
                void window.bunny
                  .openExternal({ workId: work.id, kind: "doi" })
                  .catch(onError)
              }
            >
              <Link size={13} />
              DOI <ArrowUpRight size={13} />
            </button>
          )}
          {work.url && !isDoiLink(work.url, work.doi) && (
            <button
              onClick={() =>
                void window.bunny
                  .openExternal({ workId: work.id, kind: "source" })
                  .catch(onError)
              }
            >
              {/^https:\/\/openalex\.org\//i.test(work.url) ? "OpenAlex" : "원문 페이지"} <ArrowUpRight size={13} />
            </button>
          )}
          {work.oaUrl && (
            <button
              onClick={() =>
                void window.bunny
                  .openExternal({ workId: work.id, kind: "oa" })
                  .catch(onError)
              }
            >
              Open access <ArrowUpRight size={13} />
            </button>
          )}
        </div>
        <div
          className="inspector-tabs"
          role="tablist"
          aria-label="문헌 상세 보기"
        >
          {(
            [
              ["abstract", "초록"],
              ["evidence", "발견 근거"],
              ["notes", "노트"],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              id={`inspector-tab-${key}`}
              role="tab"
              aria-selected={tab === key}
              tabIndex={tab === key ? 0 : -1}
              onKeyDown={(event) => {
                const keys = ["abstract", "evidence", "notes"] as const;
                const direction =
                  event.key === "ArrowRight"
                    ? 1
                    : event.key === "ArrowLeft"
                      ? -1
                      : 0;
                if (!direction && event.key !== "Home" && event.key !== "End")
                  return;
                event.preventDefault();
                const next =
                  event.key === "Home"
                    ? keys[0]
                    : event.key === "End"
                      ? keys[keys.length - 1]
                      : keys[
                          (keys.indexOf(tab) + direction + keys.length) %
                            keys.length
                        ];
                setTab(next);
                document.getElementById(`inspector-tab-${next}`)?.focus();
              }}
              aria-controls={`inspector-panel-${key}`}
              onClick={() => setTab(key)}
            >
              {label}
            </button>
          ))}
        </div>
        <div
          role="tabpanel"
          id="inspector-panel-abstract"
          aria-labelledby="inspector-tab-abstract"
          hidden={tab !== "abstract"}
        >
          <section>
            <h3>초록</h3>
            {work.abstract ? (
              <>
                <p className="abstract">{work.abstract}</p>
                {work.raw?.abstractSource === "pdf" && <p className="subtle">PDF 첫 페이지에서 추출한 초록입니다. 서지정보 수정에서 고칠 수 있습니다.</p>}
              </>
            ) : (
              <p className="missing">
                제공된 초록이 없습니다. 제목과 주제·인용 관계만 확인할 수
                있습니다.
              </p>
            )}
          </section>
        </div>
        <div
          role="tabpanel"
          id="inspector-panel-evidence"
          aria-labelledby="inspector-tab-evidence"
          hidden={tab !== "evidence"}
        >
          {shelfFile && (
            <section className="shelf-review">
              <h3>서고 서지 확인</h3>
              <p className="subtle">
                {shelfFile.relPath}
                <br />
                {shelfFile.resolution
                  ? {
                      doi: `DOI 일치${shelfFile.resolution.doi ? ` (${shelfFile.resolution.doi})` : ""} · 파일명 제목 유사도 ${shelfFile.resolution.similarity ?? "–"}`,
                      title: `제목 검색 일치 · 유사도 ${shelfFile.resolution.similarity ?? "–"}`,
                      hash: "앱이 관리하던 PDF와 내용이 같음",
                      app: "앱이 받아 서고 수신함에 저장함",
                      manual: shelfFile.resolution.note || "직접 확인함",
                      provisional: `파일명 서지 사용 · ${shelfFile.resolution.note || "자동 확인 실패"}`,
                    }[shelfFile.resolution.method]
                  : shelfFile.stage === "resolved" ? "파일명 서지 사용" : "서지 확인 대기 중"}
                {shelfFile.error && <><br /><span className="warning-text">{shelfFile.error}</span></>}
                {shelfFile.duplicateOf && <><br />같은 내용의 다른 파일이 있어 한 문헌으로 묶었습니다.</>}
              </p>
              {!!shelfFile.candidates.length && <div className="shelf-candidates">
                {shelfFile.candidates.map((c) => (
                  <div className="duplicate" key={c.openalex}>
                    <p>{c.title} ({c.year || "미상"})</p>
                    <small>{c.authors.slice(0, 3).join(" · ")} · {c.venue || c.doi || c.openalex} · 유사도 {c.similarity}</small>
                    <button disabled={resolving} onClick={() => resolveShelf("candidate", c.openalex)}>이 서지 사용</button>
                  </div>
                ))}
              </div>}
              {["review", "provisional"].includes(shelfFile.status) && <>
                <label className="field">
                  DOI·arXiv·PMID로 직접 확인
                  <input value={doiInput} placeholder="10.xxxx/… 또는 arXiv:2610.27099" onChange={(e) => setDoiInput(e.target.value)} />
                </label>
                <div className="inline-actions">
                  <button disabled={resolving || !doiInput.trim()} onClick={() => resolveShelf("doi", doiInput.trim())}>조회</button>
                  <button disabled={resolving} onClick={() => resolveShelf("keep")}>파일명 서지 유지</button>
                </div>
              </>}
            </section>
          )}
          <ScreeningInspector work={work} projectId={projectId} onNotice={onNotice} onError={onError} />
          {!shelfFile && (!work.evidence || work.evidence.relation === "local") && (
            <p className="subtle">이 문헌에 저장된 발견 근거가 없습니다.</p>
          )}
          {work.evidence && work.evidence.relation !== "local" && (
            <section>
              <h3>발견 근거</h3>
              {work.evidence.ai && (
                <div className="ai-reason">
                  <span className="badge">
                    {work.evidence.ai.role} · AI 추정
                  </span>
                  <p>{work.evidence.ai.reason}</p>
                  <blockquote>{work.evidence.ai.quote}</blockquote>
                  <small>{work.evidence.ai.limitation}</small>
                </div>
              )}
              <ul className="evidence-list">
                {[...work.evidence.origins, ...work.evidence.reasons].map(
                  (reason, i) => (
                    <li key={i}>{reason}</li>
                  ),
                )}
              </ul>
              {work.evidence.hidden.length > 0 && (
                <p className="warning-text">
                  숨긴 이유: {work.evidence.hidden.join(" · ")}
                </p>
              )}
              {work.evidence.seedIds.length > 0 && (
                <details>
                  <summary>
                    연결 근거 문헌 {work.evidence.seedIds.length}/
                    {work.evidence.denominator}편
                  </summary>
                  {work.evidence.seedIds.map((id) => (
                    <button
                      className="evidence-paper"
                      key={id}
                      onClick={() => onInspect(id)}
                    >
                      {evidenceTitles[id] || id}
                      <ChevronRight size={13} />
                    </button>
                  ))}
                </details>
              )}
              {work.evidence.sharedIds.length > 0 && (
                <details>
                  <summary>공유 참고문헌 ID</summary>
                  <p className="subtle">{work.evidence.sharedIds.join(", ")}</p>
                </details>
              )}
              {!!work.evidence.coCitingIds?.length && (
                <details>
                  <summary>공동인용 근거 문헌 ID</summary>
                  <p className="subtle">
                    {work.evidence.coCitingIds.join(", ")}
                  </p>
                </details>
              )}
              <p className="subtle">{work.evidence.scope}</p>
            </section>
          )}
        </div>
        <div
          role="tabpanel"
          id="inspector-panel-notes"
          aria-labelledby="inspector-tab-notes"
          hidden={tab !== "notes"}
        >
          <section>
            <h3>라이브러리</h3>
            <label className="field">
              컬렉션
              <select
                aria-label="문헌을 컬렉션에 추가"
                value=""
                onChange={(e) => {
                  if (e.target.value)
                    void window.bunny
                      .collectionMembers({
                        projectId,
                        collectionId: e.target.value,
                        ids: [work.id],
                      })
                      .catch(onError);
                }}
              >
                <option value="">컬렉션에 추가…</option>
                {collections.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
            <div className="collection-chips">
              {collections
                .filter((c) => work.collectionIds.includes(c.id))
                .map((c) => (
                  <button
                    key={c.id}
                    title="컬렉션에서 제거"
                    onClick={() =>
                      void window.bunny
                        .collectionMembers({
                          projectId,
                          collectionId: c.id,
                          ids: [work.id],
                          remove: true,
                        })
                        .catch(onError)
                    }
                  >
                    {c.name}
                    <X size={11} />
                  </button>
                ))}
            </div>
            <label className="field">
              태그
              <input
                placeholder="쉼표로 구분"
                value={tags}
                onChange={(e) => setTags(e.target.value)}
                onBlur={() => {
                  const values = tags
                    .split(",")
                    .map((s) => s.trim())
                    .filter(Boolean);
                  if (values.join(",") !== state.tags.join(","))
                    onPatch({ tags: values });
                }}
              />
            </label>
            <div className="note-heading">
              <h3>노트</h3>
              <span className="subtle" role="status">
                {noteStatus}
              </span>
            </div>
            <textarea
              className="note-input"
              aria-label="문헌 노트"
              placeholder="왜 이 논문을 저장했나요?"
              value={note}
              onChange={(e) => onNote(e.target.value)}
              rows={5}
            />
          </section>
          <section>
            <div className="note-heading">
              <h3>첨부 파일</h3>
              <button
                className="text-button"
                onClick={() =>
                  void window.bunny
                    .choosePdf({ projectId, workId: work.id })
                    .catch(onError)
                }
              >
                <Plus size={14} />
                PDF
              </button>
            </div>
            {attachments.length ? (
              attachments.map((a) => (
                <div className="attachment" key={a.id}>
                  <FileText size={19} />
                  <div>
                    <button
                      onClick={() => onReadPdf(a.id)}
                    >
                      {a.name}
                    </button>
                    <small>
                      {a.exists
                        ? `${(a.size / 1024 / 1024).toFixed(1)} MB · ${a.mode === "managed" ? "관리 복사" : a.shelfFileId ? "서고" : "외부 연결"}`
                        : "파일 연결 끊김"}{" "}
                      · {a.status}
                      {a.version === "submittedVersion" && !isPreprintRecord(work) && " · PDF는 프리프린트"}
                    </small>
                    <div className="inline-actions">
                      <button
                        className="text-button"
                        onClick={() =>
                          void window.bunny
                            .attachmentAction({
                              attachmentId: a.id,
                              action: "reveal",
                            })
                            .catch(onError)
                        }
                      >
                        <FolderOpen size={12} />
                        Finder
                      </button>
                      <button
                        className="text-button"
                        onClick={() =>
                          void window.bunny
                            .attachmentAction({
                              attachmentId: a.id,
                              action: "relink",
                            })
                            .then(() =>
                              window.bunny
                                .attachments({ workId: work.id })
                                .then(setAttachments),
                            )
                            .catch(onError)
                        }
                      >
                        재연결
                      </button>
                    </div>
                  </div>
                </div>
              ))
            ) : (
              <p className="subtle">연결된 PDF가 없습니다.</p>
            )}
          </section>
        </div>
        <details className="metadata-details">
          <summary>메타데이터 출처 · 중복 관리</summary>
          <section>
            <h3>메타데이터 출처</h3>
            <p className="subtle">
              {work.source} · {new Date(work.fetchedAt).toLocaleString()}
              <br />
              {work.doi || work.openalex || "외부 식별자 미확인"}
              <br />
              Citekey: {work.citekey}
            </p>
            {preprint && <p className="subtle">
              프리프린트에서 바꿈: {[preprint.venue, preprint.year].filter(Boolean).join(", ")}{preprint.doi ? ` · ${preprint.doi}` : ""} · {new Date(preprint.at).toLocaleDateString()}
            </p>}
            {Object.keys(work.edits).length > 0 && (
              <details>
                <summary>
                  수정한 필드 {Object.keys(work.edits).length}개
                </summary>
                <p className="subtle">
                  {Object.keys(work.edits).join(", ")} · 공급자 원본은 별도
                  보존됩니다.
                </p>
              </details>
            )}
            <button
              className="text-button"
              onClick={() =>
                void window.bunny
                  .duplicates({ workId: work.id })
                  .then(setDuplicates)
                  .catch(onError)
              }
            >
              중복 후보 확인
            </button>
            {duplicates && (
              <div>
                {!duplicates.length ? (
                  <p className="subtle">비슷한 제목의 문헌이 없습니다.</p>
                ) : (
                  duplicates.map((d) => (
                    <div className="duplicate" key={d.id}>
                      <p>
                        {d.title} ({d.year || "미상"})
                      </p>
                      <small>
                        {d.doi || "DOI 없음"} · {d.type}
                      </small>
                      <button
                        onClick={() => {
                          void window.bunny
                            .merge({ keepId: work.id, removeId: d.id })
                            .then(() => setDuplicates(null))
                            .catch(onError);
                        }}
                      >
                        현재 문헌으로 병합
                      </button>
                    </div>
                  ))
                )}
                <button
                  className="text-button"
                  onClick={() => void window.bunny.undoMerge({}).catch(onError)}
                >
                  직전 병합 되돌리기
                </button>
                <p className="subtle">
                  프리프린트와 출판본은 여기서 병합하지 말고 서고나 아카이브의
                  ‘출판본 확인’에서 바꾸세요. 병합은 직후 다른 편집 전까지
                  되돌릴 수 있습니다.
                </p>
              </div>
            )}
          </section>
        </details>
        </>)}
      </div>
      <div className="inspector-footer" role="group" aria-label="이 논문과 이어진 문헌">
        {(["related", "references", "citedBy"] as const).map((mode) => (
          <button
            key={mode}
            aria-pressed={links === mode}
            data-help={LINK_HELP[mode]}
            onClick={() => showLinks(links === mode ? null : mode)}
          >
            {LINK_LABELS[mode]}
          </button>
        ))}
      </div>
    </aside>
  );
}
