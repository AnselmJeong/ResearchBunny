import { useCallback, useEffect, useState } from "react";
import { BookCheck, ExternalLink, LoaderCircle, RefreshCw, Square, TriangleAlert, Undo2 } from "lucide-react";
import { Modal } from "./Modal";
import type { PublishedItem, PublishedRecord, PublishedSwap, PublishedView } from "../../shared/published";

// 출판본 확인: preprints that have appeared in a journal or proceedings. Nothing
// changes until the button in the footer is pressed, and each replacement can be undone.

type Tab = "ready" | "doubtful" | "pdf" | "done";
const tabOf = (item: PublishedItem): Tab => (item.kind === "pdf" ? "pdf" : item.how === "title" ? "doubtful" : "ready");
/** Only what a database confirms starts selected. */
const preselected = (item: PublishedItem) => tabOf(item) === "ready";
const day = (at: string) => new Date(at).toLocaleDateString("ko-KR");
const place = (r: PublishedRecord, unknown = "학술지 미상") => [r.venue || unknown, r.year].filter(Boolean).join(", ");
/** The record was the published one before; only its PDF changed. */
const pdfOnly = (swap: PublishedSwap) => swap.from.doi === swap.to.doi && swap.from.title === swap.to.title && place(swap.from) === place(swap.to);
const PDF_TEXT: Record<PublishedItem["pdf"], string> = { fetch: "출판본 PDF를 받아 바꿈", have: "출판본 PDF가 이미 있음", none: "PDF 없음 · 서지만 바꿈" };
const EMPTY: Record<Tab, string> = {
  ready: "바꿀 프리프린트가 없습니다.",
  doubtful: "직접 확인할 논문이 없습니다.",
  pdf: "PDF만 프리프린트인 논문이 없습니다.",
  done: "아직 바꾼 논문이 없습니다.",
};
const TAB_HELP: Partial<Record<Tab, string>> = {
  doubtful: "제목과 저자로 찾았거나, 연결된 출판본의 제목이 많이 다른 논문입니다. 같은 논문인지 원문을 열어 확인한 뒤 고르세요.",
  pdf: "서지는 이미 출판본인데 PDF는 프리프린트인 논문입니다. 고르면 출판본 PDF만 받아 바꿉니다.",
};

function Change({ item }: { item: PublishedItem }) {
  return <div className="shelf-sort-paper">
    <strong>{item.next.title}</strong>
    {item.titleChanged && <span className="subtle">프리프린트 제목: {item.now.title}</span>}
    <span className="published-change">
      <span className="subtle">{item.now.authors[0] ?? "저자 미상"}{item.now.authors.length > 1 ? " 외" : ""}</span>
      {item.kind === "record" ? <><span>{place(item.now, "프리프린트")}</span><span aria-label="에서">→</span><strong>{place(item.next)}</strong></> : <strong>{place(item.next)}</strong>}
    </span>
    <span className="shelf-sort-evidence">
      <span className={`badge ${item.pdf === "have" ? "agree" : ""}`}>{PDF_TEXT[item.pdf]}</span>
      {item.pdf === "fetch" && item.open && <span className="badge agree">공개 PDF 있음</span>}
      {item.titleChanged && <span className="badge">제목 바뀜</span>}
      {item.how === "title" && <span className="badge warning"><TriangleAlert size={11} />제목 {Math.round(item.similarity * 100)}% 일치</span>}
      {item.tried && <span className="badge warning"><TriangleAlert size={11} />{day(item.tried)}에 PDF를 받지 못함</span>}
      {item.folder && <span className="subtle">{item.folder}</span>}
    </span>
    {item.other && <span className="subtle">출판본이 따로 들어 있습니다{item.other.folder ? ` (${item.other.folder})` : ""}. 바꾸면 두 기록을 하나로 합칩니다.</span>}
  </div>;
}

export function PublishedDialog({ onClose, onError }: { onClose: () => void; onError: (error: unknown) => void }) {
  const [state, setState] = useState<PublishedView | null>(null);
  const [tab, setTab] = useState<Tab>("ready");
  // Only what the person changed: a new check keeps their choices for papers still listed.
  const [choices, setChoices] = useState<Record<string, boolean>>({});
  const [useBrowser, setUseBrowser] = useState<boolean | null>(null);
  const [pending, setPending] = useState(false);
  const [notes, setNotes] = useState<string[]>([]);
  const load = useCallback(() => window.bunny.publishedState({}).then((next) => {
    setState(next);
    setUseBrowser((current) => current ?? next.chromeReady);
  }), []);
  useEffect(() => {
    void load().catch(onError);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = window.bunny.onEvent((event) => {
      if (event.type !== "shelf" && event.type !== "changed") return;
      clearTimeout(timer);
      timer = setTimeout(() => void load().catch(() => {}), 300);
    });
    return () => { unsubscribe(); clearTimeout(timer); };
  }, [load, onError]);
  const act = async (fn: () => Promise<PublishedView | void>) => {
    setPending(true);
    try {
      const next = await fn();
      if (next) setState(next);
      else await load();
    } catch (error) { onError(error); } finally { setPending(false); }
  };

  const running = state?.job.status === "running";
  const replacing = running && state.job.phase === "replace";
  const items = state?.items ?? [];
  const chosen = (item: PublishedItem) => choices[item.workId] ?? preselected(item);
  const selected = items.filter(chosen);
  const shown = items.filter((item) => tabOf(item) === tab);
  const count = (key: Tab) => (key === "done" ? state?.swaps.length ?? 0 : items.filter((item) => tabOf(item) === key).length);
  const all = shown.length > 0 && shown.every(chosen);
  const fetching = selected.filter((item) => item.pdf === "fetch").length;

  const undo = (swap: PublishedSwap) => act(async () => {
    const result = await window.bunny.publishedUndo({ id: swap.id });
    setNotes([`‘${swap.from.title}’을(를) 프리프린트로 되돌렸습니다. 다음 확인에서는 다시 묻지 않습니다.`, ...result.notes]);
  });

  return <Modal title="출판본 확인" wide onClose={onClose}>
    <div className="shelf-sort published">
      <p className="subtle">
        arXiv·bioRxiv 같은 프리프린트로 보관한 논문이 학술지나 학회에 정식으로 나왔는지 확인합니다. 고른 논문만 출판본의 서지로 바꾸고, 출판본 PDF를 받아 같은 폴더에 넣습니다.
        노트·태그·컬렉션·읽기 상태·AI 대화와 citekey는 그대로입니다. {state?.shelf && "프리프린트 PDF는 출판본 PDF를 받은 뒤에만 _duplicated로 옮기고, 받지 못하면 그대로 둡니다. "}한 달에 한 번 자동으로 확인합니다.
      </p>
      <div className="shelf-sort-status" role="status">
        <span className={state?.job.status === "failed" ? "danger" : ""}>
          {running && <LoaderCircle size={13} className="spin" />}
          {!state ? "" : state.job.message || "아직 확인하지 않았습니다."}
          {running && state.job.total && !replacing ? ` ${(state.job.done ?? 0).toLocaleString()}/${state.job.total.toLocaleString()}` : ""}
          {!running && state?.checkedAt && <span className="subtle">마지막 확인 {day(state.checkedAt)}</span>}
        </span>
        {running
          ? <button className="icon-button" title={replacing ? "나머지 취소" : "확인 취소"} aria-label={replacing ? "나머지 취소" : "확인 취소"} onClick={() => void window.bunny.publishedCancel({}).catch(onError)}><Square size={14} /></button>
          : <button className={items.length ? "" : "primary"} disabled={!state || pending} onClick={() => { setNotes([]); void act(() => window.bunny.publishedCheck({})); }}><RefreshCw size={14} />지금 확인</button>}
      </div>
      {replacing && <progress aria-label="바꾸기 진행" max={state.job.total || 1} value={state.job.done || 0} />}
      {!!notes.length && <div className="shelf-sort-result" role="status">{notes.map((note) => <p key={note}>{note}</p>)}</div>}
      <div className="shelf-sort-toolbar">
        <div className="view-switch" role="tablist" aria-label="출판본 보기">
          {([["ready", "출판됨"], ["doubtful", "직접 확인"], ["pdf", "PDF만 프리프린트"], ["done", "바꾼 논문"]] as const).map(([key, text]) =>
            <button key={key} role="tab" aria-selected={tab === key} className={tab === key ? "active" : ""} onClick={() => setTab(key)}>{text} {count(key).toLocaleString()}</button>)}
        </div>
        <span className="published-tools">
          {!!state?.hidden && tab !== "done" && <button className="text-button" disabled={pending || running} onClick={() => void act(() => window.bunny.publishedIgnore({ ignored: false }))}>그대로 두기로 한 {state.hidden.toLocaleString()}편 다시 보기</button>}
          {tab !== "done" && !!shown.length && <label className="check"><input type="checkbox" checked={all} disabled={running} onChange={(e) => setChoices((current) => ({ ...current, ...Object.fromEntries(shown.map((item) => [item.workId, e.target.checked])) }))} />이 보기 모두 선택</label>}
        </span>
      </div>
      {TAB_HELP[tab] && !!count(tab) && <p className="subtle published-help">{TAB_HELP[tab]}</p>}
      {tab === "done"
        ? <ul className="shelf-sort-items">
          {state?.swaps.map((swap) => <li key={swap.id}>
            <div className="shelf-sort-paper">
              <strong>{swap.to.title}</strong>
              <span className="published-change">{pdfOnly(swap)
                ? <><strong>{place(swap.to)}</strong><span className="subtle">PDF만 바꿈</span></>
                : <><span>{place(swap.from, "프리프린트")}</span><span aria-label="에서">→</span><strong>{place(swap.to)}</strong></>}</span>
              <span className="shelf-sort-evidence">
                <span className={`badge ${swap.pdf === "replaced" ? "agree" : swap.pdf === "kept" ? "warning" : ""}`}>{swap.pdf === "replaced" ? "PDF도 출판본" : swap.pdf === "kept" ? "PDF는 프리프린트" : "PDF 없음"}</span>
                {swap.merged && <span className="badge">두 기록을 합침</span>}
                <span className="subtle">{day(swap.at)}</span>
              </span>
              {swap.waiting && <span className="subtle">프리프린트 PDF를 곧 _duplicated로 옮깁니다.</span>}
              {swap.note && <span className="subtle">{swap.note}</span>}
            </div>
            <button disabled={pending || running} onClick={() => void undo(swap)}><Undo2 size={14} />되돌리기</button>
          </li>)}
          {!count(tab) && <li className="published-empty subtle">{EMPTY[tab]}</li>}
        </ul>
        : <ul className="shelf-sort-items">
          {shown.map((item) => <li key={item.workId}>
            <input type="checkbox" aria-label={`${item.next.title} 바꾸기`} checked={chosen(item)} disabled={running} onChange={(e) => setChoices((current) => ({ ...current, [item.workId]: e.target.checked }))} />
            <Change item={item} />
            <span className="published-actions">
              <button className="text-button" onClick={() => void window.bunny.publishedOpen({ workId: item.workId }).catch(onError)}><ExternalLink size={12} />출판본 열기</button>
              <button className="text-button" disabled={pending || running} data-help="이 논문은 프리프린트로 둡니다. 다음 확인에서도 묻지 않습니다." onClick={() => void act(() => window.bunny.publishedIgnore({ workId: item.workId, ignored: true }))}>그대로 두기</button>
            </span>
          </li>)}
          {!shown.length && !!state && <li className="published-empty subtle">{!state.checkedAt ? "‘지금 확인’을 누르면 프리프린트가 출판되었는지 찾습니다." : EMPTY[tab]}</li>}
        </ul>}
    </div>
    <div className="modal-footer published-footer">
      {!!fetching && <label className="check" data-help="공개 PDF가 없는 논문은 앱 전용 Chrome의 기관·출판사 로그인으로 받습니다. 로그인은 ‘PDF 원문 찾기’의 설정에서 해 둡니다. 평소 쓰는 Chrome은 건드리지 않습니다.">
        <input type="checkbox" checked={!!useBrowser} disabled={running} onChange={(e) => setUseBrowser(e.target.checked)} />공개 PDF가 없으면 앱 전용 Chrome 사용
      </label>}
      {!!fetching && state?.sciHub && <span className="subtle">설정에 따라 마지막에 Sci-Hub도 시도합니다.</span>}
      <button onClick={onClose}>닫기</button>
      <button className="primary" disabled={!selected.length || running || pending} onClick={() => { setNotes([]); void act(() => window.bunny.publishedApply({ workIds: selected.map((item) => item.workId), useBrowser: !!useBrowser })); }}>
        {replacing ? <LoaderCircle size={14} className="spin" /> : <BookCheck size={14} />}
        {replacing ? "바꾸는 중" : selected.length ? `선택한 ${selected.length.toLocaleString()}편 바꾸기` : "바꿀 논문 선택"}
      </button>
    </div>
  </Modal>;
}
