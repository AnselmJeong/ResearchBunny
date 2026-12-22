import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { ArrowLeft, BookOpen, BookOpenText, Check, CircleDashed, Download, ExternalLink, FileText, FolderOpen, LoaderCircle, Pause, PenLine, Play, Plus, RefreshCw, RotateCcw, Save, Square, Trash2, TriangleAlert, X } from "lucide-react";
import {
  CONFIDENCE,
  DEPTHS,
  FLAGS,
  OPEN_FLAGS,
  RESEARCH_BASIS,
  RESEARCH_ORIGINS,
  RESEARCH_STEPS,
  RESEARCH_STEP_NAMES,
  STANCES,
  citationNumbers,
  mapMarks,
  reportOrder,
  type ResearchEvidence,
  type ResearchPaperView,
  type ResearchSettings,
  type ResearchView,
} from "../../shared/research";
import type { Snapshot } from "../../shared/types";
import { ResearchSettingsFields } from "./ResearchPanel";

type Tab = "report" | "plan" | "evidence" | "papers" | "checks" | "settings";
const STATUS = { running: "진행 중", paused: "일시정지", failed: "실패", completed: "완료", cancelled: "멈춤", interrupted: "중단됨" } as const;
type Read = (workId: string, attachmentId: string | undefined, page: number) => void;

const byline = (p: ResearchPaperView | undefined) => (p ? `${p.authors[0]?.split(",")[0] ?? "저자 미상"}${p.authors.length > 1 ? " 외" : ""} ${p.year ?? ""}` : "");
const pageOf = (e: ResearchEvidence) => (e.page ? `p. ${e.page}${e.pageEnd && e.pageEnd !== e.page ? `–${e.pageEnd}` : ""}` : RESEARCH_BASIS[e.basis]);

function Quote({ item, paper, onRead }: { item: ResearchEvidence; paper: ResearchPaperView | undefined; onRead: Read }) {
  return (
    <div className="research-quote">
      <p>{item.claim}</p>
      <blockquote>{item.quote}</blockquote>
      <div className="research-quote-meta">
        <span>{STANCES[item.stance]}{item.kind ? ` · ${item.kind}` : ""}</span>
        {item.page && paper?.workId
          ? <button className="passage-page" onClick={() => onRead(paper.workId!, item.attachmentId ?? undefined, item.page!)}><BookOpenText size={11} /> {pageOf(item)}</button>
          : <span className="badge warning">{pageOf(item)}</span>}
      </div>
    </div>
  );
}

function Report({ view, running, jump, onRead, onRewrite }: { view: ResearchView; running: boolean; jump: string | null; onRead: Read; onRewrite: (uid: string, request: string) => Promise<boolean> }) {
  const { synthesis, texts, evidence, papers } = view;
  const [cite, setCite] = useState<string[] | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [request, setRequest] = useState("");
  const root = useRef<HTMLDivElement>(null);
  const byId = useMemo(() => new Map(evidence.map((e) => [e.id, e])), [evidence]);
  const byKey = useMemo(() => new Map(papers.map((p) => [p.key, p])), [papers]);
  const numbers = useMemo(() => citationNumbers(reportOrder(synthesis).map((uid) => texts[uid] ?? ""), new Map(evidence.map((e) => [e.id, e.key]))), [synthesis, texts, evidence]);
  const show = (uid: string) => root.current?.querySelector(`[data-section="${CSS.escape(uid)}"]`)?.scrollIntoView({ block: "start" });
  useEffect(() => { if (jump) show(jump); }, [jump]);
  if (!synthesis) return <p className="subtle">근거를 모은 뒤 쟁점과 목차를 정하면 여기에 리포트가 나타납니다.</p>;
  // Each marker becomes one link per paper; the link carries the evidence behind it.
  const linked = (text: string) => mapMarks(text, (ids) => {
    const groups = new Map<string, string[]>();
    for (const id of ids) {
      const key = byId.get(id)?.key;
      if (key) groups.set(key, [...(groups.get(key) ?? []), id]);
    }
    return [...groups].map(([key, own]) => `[${numbers.get(key)}](#cite-${own.join("-")})`).join("");
  });
  const body = (text: string) => (
    <Markdown remarkPlugins={[remarkGfm]} components={{
      a: ({ href, children }) => {
        if (!href?.startsWith("#cite-")) return <span>{children}</span>;
        const ids = href.slice(6).split("-");
        const paper = byKey.get(byId.get(ids[0])?.key ?? "");
        return <button className={`answer-cite${cite?.join() === ids.join() ? " active" : ""}`} aria-label={`인용 ${String(children)} 근거 보기`} title={paper ? `${byline(paper)} · ${paper.title}` : ""} onClick={() => setCite(ids)}>{children}</button>;
      },
      h1: ({ children }) => <h3>{children}</h3>,
      h2: ({ children }) => <h3>{children}</h3>,
      img: () => null,
    }}>{linked(text)}</Markdown>
  );
  const shown = cite?.flatMap((id) => byId.get(id) ?? []) ?? [];
  const paper = shown[0] && byKey.get(shown[0].key);
  return (
    <div className={`research-report${shown.length ? " with-cite" : ""}`} ref={root}>
      <nav aria-label="리포트 목차">
        <button onClick={() => show("summary")}>요약 답변</button>
        {synthesis.sections.map((s, i) => <button key={s.uid} className={s.written ? "" : "pending"} onClick={() => show(s.uid)}>{i + 1}. {s.title}</button>)}
        <button onClick={() => show("refs")}>참고문헌</button>
      </nav>
      <article className="genealogy-article">
        <section data-section="summary">
          <h2>요약 답변</h2>
          {texts.summary ? body(texts.summary) : <><p>{synthesis.answer}</p><p className="subtle">잠정 답입니다. 집필이 끝나면 인용을 붙인 요약으로 바뀝니다.</p></>}
          <p className="research-confidence">근거의 확실성 <span className={`badge ${synthesis.confidence === "low" ? "warning" : ""}`}>{CONFIDENCE[synthesis.confidence]}</span></p>
        </section>
        {synthesis.sections.map((s, i) => (
          <section key={s.uid} data-section={s.uid}>
            <h2>
              {i + 1}. {s.title}
              {s.written && <button className="text-button" disabled={running || !view.research.completed.write} title="바라는 점을 적어 이 절만 고칩니다" onClick={() => { setEditing(editing === s.uid ? null : s.uid); setRequest(""); }}><PenLine size={12} /> 고치기</button>}
            </h2>
            {editing === s.uid && (
              <form className="research-rewrite" onSubmit={(e) => {
                e.preventDefault();
                void onRewrite(s.uid, request.trim()).then((ok) => { if (ok) setEditing(null); });
              }}>
                <textarea autoFocus rows={2} value={request} onChange={(e) => setRequest(e.target.value)} placeholder="예: 반대 결과를 먼저 제시하고, 표본 크기를 비교하는 표를 넣어 주세요" />
                <div className="inline-actions">
                  <button className="primary" disabled={running || request.trim().length < 2}>이 절 고치기</button>
                  <button type="button" onClick={() => setEditing(null)}>취소</button>
                </div>
              </form>
            )}
            {texts[s.uid] ? body(texts[s.uid]) : <><p className="subtle">{s.thesis}</p>{s.problem && <p className="warning-text">{s.problem}</p>}</>}
          </section>
        ))}
        {synthesis.limitations.length > 0 && <section><h2>한계</h2><ul>{synthesis.limitations.map((l, i) => <li key={i}>{l}</li>)}</ul></section>}
        <section data-section="refs" className="genealogy-refs">
          <strong>참고문헌</strong>
          <ol>
            {[...numbers].map(([key, n]) => {
              const p = byKey.get(key);
              return <li key={key} value={n}>{p ? `${p.authors.slice(0, 3).join(", ")}${p.authors.length > 3 ? " 외" : ""}. ${p.title}. ${p.venue} ${p.year ?? ""}` : key}{p?.basis === "abstract" && <span className="badge warning">초록만</span>}</li>;
            })}
          </ol>
        </section>
      </article>
      {shown.length > 0 && (
        <aside className="research-cite" aria-label="인용 근거">
          <header>
            <div><strong>[{numbers.get(shown[0].key)}] {byline(paper)}</strong><p>{paper?.title}</p></div>
            <button className="icon-button" aria-label="근거 닫기" onClick={() => setCite(null)}><X size={15} /></button>
          </header>
          {shown.map((e) => <Quote key={e.id} item={e} paper={paper} onRead={onRead} />)}
        </aside>
      )}
    </div>
  );
}

function Plan({ view, running, onSave }: { view: ResearchView; running: boolean; onSave: (questions: { id?: string; question: string; queries: string[]; counter: string }[]) => Promise<boolean> }) {
  const [draft, setDraft] = useState<{ key: string; id?: string; question: string; queries: string; counter: string }[] | null>(null);
  const [saving, setSaving] = useState(false);
  if (draft)
    return (
      <div className="research-plan-edit">
        <p className="subtle">검색어는 영어로 한 줄에 하나씩 적습니다. 저장하면 모은 근거와 이 화면의 글을 비우고, 이어서 진행할 때 새 계획으로 다시 찾습니다. 이미 만든 파일은 작업 폴더에 남습니다.</p>
        {draft.map((q, i) => (
          <fieldset key={q.key}>
            <div className="inline-actions">
              <input aria-label={`하위 질문 ${i + 1}`} value={q.question} onChange={(e) => setDraft(draft.map((x) => (x === q ? { ...x, question: e.target.value } : x)))} />
              <button className="icon-button" aria-label={`하위 질문 ${i + 1} 빼기`} disabled={draft.length < 2} onClick={() => setDraft(draft.filter((x) => x !== q))}><Trash2 size={14} /></button>
            </div>
            <textarea aria-label={`하위 질문 ${i + 1} 검색어`} rows={3} value={q.queries} onChange={(e) => setDraft(draft.map((x) => (x === q ? { ...x, queries: e.target.value } : x)))} placeholder="sleep spindle density memory consolidation" />
            <input className="research-counter" aria-label={`하위 질문 ${i + 1} 반대 결과 검색어`} value={q.counter} onChange={(e) => setDraft(draft.map((x) => (x === q ? { ...x, counter: e.target.value } : x)))} placeholder="반대 결과를 찾는 검색어 (비우면 찾지 않음)" />
          </fieldset>
        ))}
        <div className="inline-actions">
          <button className="text-button" disabled={draft.length >= 15} onClick={() => setDraft([...draft, { key: crypto.randomUUID(), question: "", queries: "", counter: "" }])}><Plus size={13} /> 질문 추가</button>
          <button className="primary" disabled={saving || running || draft.some((q) => q.question.trim().length < 3)} onClick={() => {
            setSaving(true);
            void onSave(draft.map((q) => ({ id: q.id, question: q.question, queries: q.queries.split("\n").map((x) => x.trim()).filter(Boolean).slice(0, 6), counter: q.counter }))).then((ok) => { if (ok) setDraft(null); }).finally(() => setSaving(false));
          }}><Save size={14} /> 계획 저장</button>
          <button onClick={() => setDraft(null)}>취소</button>
        </div>
      </div>
    );
  if (!view.questions.length) return <p className="subtle">질문을 나누면 하위 질문과 검색어가 여기에 나옵니다.</p>;
  return (
    <>
      <div className="inline-actions">
        <button disabled={running} onClick={() => setDraft(view.questions.map((q) => ({ key: q.id, id: q.id, question: q.question, queries: q.queries.join("\n"), counter: q.counter })))}><PenLine size={14} /> 계획 고치기</button>
      </div>
      <ol className="research-questions">
        {view.questions.map((q) => (
          <li key={q.id}>
            <h3>{q.question} {q.sufficient !== null && <span className={`badge ${q.sufficient ? "" : "warning"}`}>{q.sufficient ? "근거 충분" : "근거 부족"}</span>}</h3>
            {q.why && <p className="subtle">{q.why}</p>}
            {q.finding && <p>{q.finding}</p>}
            {q.error && <p className="warning-text">{q.error}</p>}
            {q.gaps.length > 0 && <ul>{q.gaps.map((g, i) => <li key={i}>부족한 근거: {g.need}</li>)}</ul>}
            <p className="research-queries">{q.queries.map((x) => <code key={x}>{x}</code>)}{q.counter && <code title="예상과 반대되는 결과를 찾는 검색">반대 · {q.counter}</code>}</p>
          </li>
        ))}
      </ol>
    </>
  );
}

function Evidence({ view, onRead }: { view: ResearchView; onRead: Read }) {
  const [question, setQuestion] = useState("");
  const byKey = new Map(view.papers.map((p) => [p.key, p]));
  const items = view.evidence.filter((e) => !question || e.questions.includes(question));
  if (!view.evidence.length) return <p className="subtle">아직 모은 근거가 없습니다.</p>;
  return (
    <>
      <div className="research-options">
        <label>하위 질문
          <select value={question} onChange={(e) => setQuestion(e.target.value)}>
            <option value="">모두 · {view.evidence.length}건</option>
            {view.questions.map((q) => <option key={q.id} value={q.id}>{q.question}</option>)}
          </select>
        </label>
        <span className="subtle">모두 원문에 그대로 있는지 확인한 인용입니다.</span>
      </div>
      <ul className="research-evidence">
        {items.map((e) => (
          <li key={e.id}>
            <strong>{byline(byKey.get(e.key))} · {byKey.get(e.key)?.title}</strong>
            <Quote item={e} paper={byKey.get(e.key)} onRead={onRead} />
          </li>
        ))}
      </ul>
    </>
  );
}

function Papers({ view, projectId, running, onWaive, onReload, onError }: { view: ResearchView; projectId: string; running: boolean; onWaive: (key: string, waived: boolean) => void; onReload: () => void; onError: (error: unknown) => void }) {
  const asked = view.papers.filter((p) => p.request);
  const waiting = asked.filter((p) => p.request!.status === "needed" && !p.received).length;
  const external = (p: ResearchPaperView, kind: "doi" | "source") => void window.bunny.openExternal({ workId: p.workId!, kind }).catch(onError);
  if (!view.papers.length) return <p className="subtle">근거를 모으면 쓰인 문헌이 여기에 나옵니다.</p>;
  return (
    <>
      {asked.length > 0 && (
        <section className="research-requests">
          <h3 className="genealogy-subhead">{waiting ? `직접 받아 주세요 · ${waiting}편` : "자동으로 받지 못한 논문"}</h3>
          <p className="subtle">
            구독이 필요하거나 자동으로 받지 못한 논문입니다. 원문 페이지에서 PDF를 받아 ‘PDF 넣기’로 연결하세요. 브라우저의 다운로드 폴더에 저장한 PDF는 제목과 DOI가 맞으면 앱이 스스로 연결하기도 합니다.
          </p>
          <div className="inline-actions">
            <button disabled={running} onClick={() => void window.bunny.choosePdfMatch({ projectId }).then(onReload).catch(onError)}><Download size={14} /> 받은 PDF 여러 개 한꺼번에 맞추기</button>
          </div>
          <ul className="genealogy-list">
            {asked.map((p) => (
              <li key={p.key} className={p.request!.status === "waived" ? "waived" : ""}>
                <div>
                  <div className="genealogy-paper-title">{p.title} {p.essential && <span className="badge warning">답에 중요</span>} {p.received && <span className="badge"><Check size={11} /> 원문 받음</span>}</div>
                  <small>{byline(p)}{p.venue ? ` · ${p.venue}` : ""} · {RESEARCH_BASIS[p.basis]}{p.received ? "" : ` · ${p.request!.message}`}</small>
                  {p.reason && <p className="genealogy-reason">{p.reason}</p>}
                </div>
                {p.workId && !p.received && (
                  <div className="inline-actions">
                    {p.request!.status === "needed" ? (
                      <>
                        <button onClick={() => external(p, p.doi ? "doi" : "source")}><ExternalLink size={13} /> 원문 페이지</button>
                        <button className="primary" onClick={() => void window.bunny.choosePdf({ projectId, workId: p.workId!, mode: "managed" }).then(onReload).catch(onError)}>PDF 넣기</button>
                        <button title="초록만으로 두고 더 요청하지 않습니다" onClick={() => onWaive(p.key, true)}>없이 진행</button>
                      </>
                    ) : <button onClick={() => onWaive(p.key, false)}><RotateCcw size={13} /> 다시 요청</button>}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      <h3 className="genealogy-subhead">이 리포트의 문헌 · {view.papers.length}편</h3>
      <table className="genealogy-table research-papers">
        <thead><tr><th>연도</th><th>문헌</th><th>출처</th><th>읽은 범위</th><th>근거</th><th>인용</th></tr></thead>
        <tbody>
          {view.papers.map((p) => (
            <tr key={p.key}>
              <td>{p.year ?? "—"}</td>
              <td><div className="genealogy-paper-title">{p.title}</div><small>{p.authors.slice(0, 3).join(", ")}{p.authors.length > 3 ? " 외" : ""}{p.reason ? ` · ${p.reason}` : ""}</small></td>
              <td>{p.workId ? RESEARCH_ORIGINS[p.origin] : "삭제됨"}</td>
              <td><span className={`badge${p.basis === "abstract" || p.basis === "none" ? " warning" : ""}`}>{RESEARCH_BASIS[p.basis]}</span></td>
              <td>{p.evidence}</td>
              <td>{p.cited ? <Check size={14} className="green" aria-label="인용함" /> : "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

function Checks({ view, onJump }: { view: ResearchView; onJump: (uid: string) => void }) {
  const { review, synthesis } = view;
  if (!review) return <p className="subtle">집필이 끝나면 문장마다 인용한 근거와 맞는지 대조한 결과가 여기에 나옵니다.</p>;
  const name = (uid: string) => (uid === "summary" ? "요약 답변" : synthesis?.sections.find((s) => s.uid === uid)?.title ?? "");
  const open = review.flags.filter((f) => OPEN_FLAGS.includes(f.kind));
  const done = review.flags.filter((f) => !OPEN_FLAGS.includes(f.kind));
  const list = (flags: typeof review.flags) => (
    <ul className="genealogy-list">
      {flags.map((f, i) => (
        <li key={i}>
          <div>
            <div><span className={`badge${OPEN_FLAGS.includes(f.kind) ? " warning" : ""}`}>{FLAGS[f.kind]}</span> {f.text}</div>
            {f.note && <p className="genealogy-reason subtle">{f.note}</p>}
          </div>
          <button className="text-button" onClick={() => onJump(f.section)}>{name(f.section)}</button>
        </li>
      ))}
    </ul>
  );
  return (
    <>
      <p>인용이 있는 문장 {review.cited}개 중 {review.supported}개가 인용한 구절과 맞음을 AI가 확인했습니다. 중요한 문장은 인용 번호를 눌러 원문을 직접 확인하세요.</p>
      <h3 className="genealogy-subhead">직접 확인할 문장 · {open.length}</h3>
      {open.length ? list(open) : <p className="subtle">없습니다.</p>}
      {done.length > 0 && <details><summary>검증이 고치거나 뺀 문장 · {done.length}</summary>{list(done)}</details>}
      {review.edits.length > 0 && <details><summary>비평이 고친 곳 · {review.edits.length}</summary><ul className="genealogy-list">{review.edits.map((e, i) => <li key={i}><div>{e.reason}</div><button className="text-button" onClick={() => onJump(e.section)}>{name(e.section)}</button></li>)}</ul></details>}
    </>
  );
}

/** One deep report: its progress, text with checkable citations, plan, evidence, papers and checks. */
export function ResearchWorkspace({ id, hidden, snapshot, onBack, onRead, onDeleted, onError }: {
  id: string;
  /** Kept mounted while a cited PDF is read, so the place in the report is not lost. */
  hidden: boolean;
  snapshot: Snapshot;
  onBack: () => void;
  onRead: Read;
  onDeleted: () => void;
  onError: (error: unknown) => void;
}) {
  const [view, setView] = useState<ResearchView | null>(null);
  const [chosen, setTab] = useState<Tab | null>(null);
  const [jump, setJump] = useState<string | null>(null);
  const [draft, setDraft] = useState<Partial<ResearchSettings> | null>(null);
  const load = useCallback(() => window.bunny.researchView({ id }).then(setView).catch(onError), [id, onError]);
  useEffect(() => {
    void load();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = window.bunny.onEvent((event) => {
      // "changed" also brings PDFs the person attached or merges of cited papers.
      if (!(event.type === "research" && event.id === id) && event.type !== "changed" && event.type !== "progress") return;
      timer ??= setTimeout(() => { timer = undefined; void load(); }, 300);
    });
    return () => { off(); clearTimeout(timer); };
  }, [id, load]);
  if (!view) return <div className="genealogy loading" hidden={hidden}><LoaderCircle size={18} className="spin" /></div>;
  const r = view.research;
  const running = r.job?.status === "running";
  const act = (work: Promise<unknown>) => work.then(() => { void load(); return true; }, (error) => { onError(error); return false; });
  const received = view.papers.filter((p) => p.received).length;
  const needed = view.papers.filter((p) => p.request?.status === "needed" && !p.received).length;
  const open = view.review?.flags.filter((f) => OPEN_FLAGS.includes(f.kind)).length ?? 0;
  const finished = RESEARCH_STEPS.every((s) => r.completed[s]);
  const tab: Tab = chosen ?? (view.synthesis ? "report" : "plan");
  const tabs: [Tab, string][] = [["report", "리포트"], ["plan", "조사 계획"], ["evidence", `근거 ${view.evidence.length || ""}`], ["papers", `문헌 ${view.papers.length || ""}`], ["checks", `검증${open ? ` ${open}` : ""}`], ["settings", "설정"]];
  const output = (kind: "epub" | "pdf" | "markdown" | "bib") => void window.bunny.researchOpenOutput({ id, kind }).catch(onError);
  return (
    <div className="genealogy research" hidden={hidden}>
      <div className="workspace-heading">
        <div>
          <button className="text-button archive-breadcrumb" onClick={onBack}><ArrowLeft size={13} /> 리서치</button>
          <h1>{r.title}</h1>
          <p className="subtle genealogy-question">{r.settings.question}</p>
          <p className="research-facts">{view.scopeName} · {DEPTHS[r.settings.depth].label}{view.coverage && view.coverage.docs < view.coverage.total ? ` · 본문 색인 ${view.coverage.docs.toLocaleString()}/${view.coverage.total.toLocaleString()}편` : ""}</p>
        </div>
        <div className="workspace-actions">
          {view.outputs.markdown && (
            <>
              {view.outputs.pdf && <button onClick={() => output("pdf")}><BookOpen size={14} /> PDF</button>}
              {view.outputs.epub && <button onClick={() => output("epub")}><BookOpen size={14} /> EPUB</button>}
              <button onClick={() => output("markdown")}><FileText size={14} /> Markdown</button>
              <button className="icon-button" aria-label="작업 폴더 열기" title="작업 폴더 (Markdown · bib · 이전 판)" onClick={() => void window.bunny.researchReveal({ id }).catch(onError)}><FolderOpen size={15} /></button>
            </>
          )}
          {running
            ? <button onClick={() => void act(window.bunny.researchCancel({ id }))}><Square size={14} /> 멈추기</button>
            : !finished && <button className="primary" onClick={() => void act(window.bunny.researchStart({ id }))}><Play size={15} /> {Object.keys(r.completed).length ? "이어서 진행" : "시작"}</button>}
        </div>
      </div>
      {(running || !finished) && (
        <ol className="genealogy-steps">
          {RESEARCH_STEPS.map((step) => {
            const current = running && r.job!.step === step;
            return (
              <li key={step} className={current ? "current" : r.completed[step] ? "done" : ""}>
                <span className="genealogy-step-icon">{current ? <LoaderCircle size={14} className="spin" /> : r.completed[step] ? <Check size={14} /> : <CircleDashed size={14} />}</span>
                {RESEARCH_STEP_NAMES[step]}
              </li>
            );
          })}
        </ol>
      )}
      {r.job && (
        <div className={`genealogy-job ${r.job.status}`} role="status">
          {running ? <LoaderCircle size={14} className="spin" /> : r.job.status === "failed" ? <TriangleAlert size={14} /> : r.job.status === "completed" ? <Check size={14} /> : <Pause size={14} />}
          <strong>{r.job.status === "completed" ? "완료" : `${RESEARCH_STEP_NAMES[r.job.step]} · ${STATUS[r.job.status]}`}</strong>
          <span>{r.job.message}</span>
          {running && r.job.total > 0 && <span className="genealogy-progress" aria-label="진행률"><span style={{ width: `${Math.min(100, (r.job.done / r.job.total) * 100)}%` }} /></span>}
          {r.job.calls > 0 && <small>AI {r.job.calls}회</small>}
        </div>
      )}
      {!running && received > 0 && (
        <div className="research-banner received">
          <Check size={15} />
          <span>요청한 논문 {received}편의 원문을 받았습니다. 읽어서 리포트에 반영할 수 있습니다. 이전 판은 작업 폴더에 남습니다.</span>
          {r.completed.synthesize
            ? <button className="primary" onClick={() => void act(window.bunny.researchStart({ id, mode: "update" }))}><RefreshCw size={14} /> 반영해 다시 쓰기</button>
            : <button className="primary" onClick={() => void act(window.bunny.researchStart({ id }))}><Play size={14} /> 이어서 진행</button>}
        </div>
      )}
      {needed > 0 && tab !== "papers" && (
        <div className="research-banner">
          <Download size={15} />
          <span>자동으로 받지 못한 논문이 {needed}편 있습니다. 직접 받아 주시면 근거가 더 단단해집니다.</span>
          <button onClick={() => setTab("papers")}>목록 보기</button>
        </div>
      )}
      {view.outputs.errors.map((e, i) => <p key={i} className="notice research-notice">{e}</p>)}
      <div className="genealogy-tabs" role="tablist">
        {tabs.map(([key, label]) => <button key={key} role="tab" aria-selected={tab === key} className={tab === key ? "active" : ""} onClick={() => { setJump(null); setTab(key); }}>{label}</button>)}
      </div>
      <div className="genealogy-body">
        {tab === "report" && <Report view={view} running={running} jump={jump} onRead={onRead} onRewrite={(uid, request) => act(window.bunny.researchRewrite({ id, uid, request }))} />}
        {tab === "plan" && <Plan view={view} running={running} onSave={(questions) => act(window.bunny.researchPlanSave({ id, questions }))} />}
        {tab === "evidence" && <Evidence view={view} onRead={onRead} />}
        {tab === "papers" && <Papers view={view} projectId={r.projectId} running={running} onReload={() => void load()} onError={onError} onWaive={(key, waived) => void act(window.bunny.researchRequest({ id, key, waived }))} />}
        {tab === "checks" && <Checks view={view} onJump={(uid) => { setJump(uid); setTab("report"); }} />}
        {tab === "settings" && (
          <div className="research-settings">
            <p className="subtle">바꾼 설정은 앞으로 실행하는 단계부터 적용됩니다.</p>
            <label className="check"><input type="checkbox" checked={draft?.expand ?? r.settings.expand} onChange={(e) => setDraft({ ...draft, expand: e.target.checked })} /> 부족하면 새 논문 찾기</label>
            <ResearchSettingsFields value={{ ...r.settings, ...draft }} onChange={(patch) => setDraft({ ...draft, ...patch })} snapshot={snapshot} />
            <div className="inline-actions">
              <button className="primary" disabled={!draft || running} onClick={() => void act(window.bunny.researchUpdate({ id, settings: draft! })).then((ok) => { if (ok) setDraft(null); })}><Save size={14} /> 설정 저장</button>
              {r.completed.write && <button disabled={running} onClick={() => void act(window.bunny.researchStart({ id, mode: "render" }))}><RotateCcw size={14} /> 파일 다시 만들기</button>}
              <button className="danger" disabled={running} onClick={() => {
                if (confirm(`‘${r.title}’ 리포트를 앱에서 지울까요? 작업 폴더의 파일과 추가한 논문은 그대로 둡니다.`)) void window.bunny.researchDelete({ id }).then(onDeleted).catch(onError);
              }}><Trash2 size={14} /> 리포트 지우기</button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
