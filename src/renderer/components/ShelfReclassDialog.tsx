import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FolderInput, LoaderCircle, Save, Search, Sparkles, Square, Undo2 } from "lucide-react";
import { Modal } from "./Modal";
import { leafNameProblem, leafPath, sameRules, type ShelfLeafEdit, type ShelfLeafList, type ShelfReclassItem, type ShelfReclassLeaf, type ShelfReclassResult, type ShelfReclassVerdict, type ShelfReclassView, type ShelfRules } from "../../shared/shelf";

// 재분류: pick a leaf, settle its rules, then review the papers that would move into it.
// Nothing is written until a button in the footer is pressed.

/** The select's "새 폴더 만들기…" entry; never a folder path, whose segments are never empty. */
const NEW_FOLDER = "//new-folder";
type RuleText = { def: string; incl: string; excl: string };
type Edit = { path: string; base: ShelfRules; use: boolean; text: RuleText };
const toText = (rules: ShelfRules): RuleText => ({ def: rules.def, incl: rules.incl.join("\n"), excl: rules.excl.join("\n") });
const toLines = (text: string) => [...new Set(text.split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean))];
const toRules = (text: RuleText): ShelfRules => ({ def: text.def.replace(/\s+/g, " ").trim(), incl: toLines(text.incl), excl: toLines(text.excl) });
const BLANK: RuleText = { def: "", incl: "", excl: "" };
const toEdit = (edit: ShelfLeafEdit): Edit => ({ path: edit.path, base: edit.base, use: true, text: toText(edit) });
const leafName = (path: string) => path.split("/").pop() || path;
const VERDICTS: [ShelfReclassVerdict, string][] = [["in", "옮김"], ["maybe", "경계"], ["out", "그대로"]];

function RuleFields({ value, onChange, disabled }: { value: RuleText; onChange: (next: RuleText) => void; disabled?: boolean }) {
  return <>
    <label className="field">정의
      <input value={value.def} maxLength={400} disabled={disabled} placeholder="이 폴더에 들어갈 논문을 한 줄로 설명합니다." onChange={(e) => onChange({ ...value, def: e.target.value })} />
    </label>
    <div className="form-grid">
      <label className="field">포함 (한 줄에 하나)
        <textarea rows={5} value={value.incl} disabled={disabled} onChange={(e) => onChange({ ...value, incl: e.target.value })} />
      </label>
      <label className="field">배제 (한 줄에 하나, ‘내용 -&gt; 보낼 폴더’)
        <textarea rows={5} value={value.excl} disabled={disabled} onChange={(e) => onChange({ ...value, excl: e.target.value })} />
      </label>
    </div>
  </>;
}
/** What a change to another leaf removes and adds, line by line. */
function RuleDiff({ base, next }: { base: ShelfRules; next: ShelfRules }) {
  const rows = [
    ...(base.def === next.def ? [] : [["정의", base.def, true], ["정의", next.def, false]] as const),
    ...(["incl", "excl"] as const).flatMap((key) => [
      ...base[key].filter((l) => !next[key].includes(l)).map((l) => [key === "incl" ? "포함" : "배제", l, true] as const),
      ...next[key].filter((l) => !base[key].includes(l)).map((l) => [key === "incl" ? "포함" : "배제", l, false] as const),
    ]),
  ].filter(([, text]) => text);
  if (!rows.length) return <p className="subtle">바뀌는 내용이 없습니다.</p>;
  return <ul className="shelf-reclass-diff">
    {rows.map(([kind, text, gone], i) => <li key={i} className={gone ? "gone" : "added"}>
      <span className="subtle">{kind} {gone ? "삭제" : "추가"}</span>{gone ? <del>{text}</del> : <ins>{text}</ins>}
    </li>)}
  </ul>;
}

export function ShelfReclassDialog({ aiEnabled, folder, onClose, onError, onSettings }: {
  aiEnabled: boolean;
  /** The leaf to start from, as `domain/name`; null when opened from the whole shelf. */
  folder: string | null;
  onClose: () => void;
  onError: (error: unknown) => void;
  onSettings: () => void;
}) {
  const [state, setState] = useState<ShelfReclassView | null>(null);
  const [list, setList] = useState<ShelfLeafList | null>(null);
  const [stage, setStage] = useState<"rules" | "review">("rules");
  const [picked, setPicked] = useState("");
  const [made, setMade] = useState({ domain: "", name: "" });
  const [rules, setRules] = useState<RuleText>(BLANK);
  const [edits, setEdits] = useState<Edit[]>([]);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<"draft" | "save" | "undo" | null>(null);
  const [view, setView] = useState<ShelfReclassVerdict>("in");
  const [choices, setChoices] = useState<{ createdAt: string | null; map: Record<string, boolean>; decided: number[] }>({ createdAt: null, map: {}, decided: [] });
  const [result, setResult] = useState<{ undone: boolean; path: string; value: ShelfReclassResult } | null>(null);
  const [confirmUndo, setConfirmUndo] = useState(false);
  // A draft that comes back after the user chose another folder is not for that folder.
  const draftFor = useRef(0);

  const load = useCallback(async () => {
    const next = await window.bunny.shelfReclassState({});
    setState(next);
    return next;
  }, []);
  const loadList = useCallback(async () => {
    const next = await window.bunny.shelfLeaves({});
    setList(next);
    return next;
  }, []);
  const choose = useCallback((path: string, from: ShelfLeafList | null) => {
    draftFor.current++;
    const leaf = from?.domains.flatMap((d) => d.leaves).find((l) => l.path === path);
    setPicked(path);
    setRules(leaf ? toText(leaf) : BLANK);
    setEdits([]);
    setNote("");
  }, []);
  const resume = useCallback((from: ShelfReclassView) => {
    if (!from.leaf) return;
    draftFor.current++;
    setPicked(leafPath(from.leaf));
    setRules(toText(from.leaf));
    setEdits(from.edits.map(toEdit));
    setStage("review");
  }, []);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    void Promise.all([load(), loadList()]).then(([next, leaves]) => {
      setMade({ domain: folder?.split("/")[0] ?? leaves.domains[0]?.name ?? "", name: "" });
      // A search still running, or one left unreviewed, comes back unless another folder was asked for.
      const saved = next.leaf && (next.job.status === "running" || !!next.items.length);
      if (saved && (next.job.status === "running" || !folder || leafPath(next.leaf!) === folder)) resume(next);
      else choose(folder ?? next.folders.find((f) => !f.ignored)?.path ?? "", leaves);
    }).catch(onError);
    const unsubscribe = window.bunny.onEvent((event) => {
      if (event.type !== "shelf" && event.type !== "changed") return;
      clearTimeout(timer);
      timer = setTimeout(() => void load().catch(() => {}), 400);
    });
    return () => { unsubscribe(); clearTimeout(timer); };
    // Opening the window decides where it starts; later prop changes must not reset what was typed.
  }, []);
  // A new search resets the choices; reloads of the same one keep the user's.
  useEffect(() => {
    if (!state?.createdAt || state.createdAt === choices.createdAt) return;
    setChoices({ createdAt: state.createdAt, map: Object.fromEntries(state.items.map((i) => [i.fileId, i.verdict === "in" && !i.existing])), decided: [] });
    setView(state.items.some((i) => i.verdict === "in") || !state.items.some((i) => i.verdict === "maybe") ? "in" : "maybe");
  }, [state, choices.createdAt]);

  const running = state?.job.status === "running";
  const fresh = state?.folders.find((f) => f.path === picked);
  const creating = picked === NEW_FOLDER;
  const leaf: ShelfReclassLeaf | null = useMemo(() => {
    const next = toRules(rules);
    if (creating) return { ...made, name: made.name.trim(), ...next };
    if (fresh) return { domain: fresh.domain, name: fresh.name, ...next };
    const known = list?.domains.flatMap((d) => d.leaves).find((l) => l.path === picked);
    if (known) return { domain: known.domain, name: known.name, ...next };
    // A leaf only planned in a saved search: not on the shelf yet.
    return state?.leaf && leafPath(state.leaf) === picked ? { domain: state.leaf.domain, name: state.leaf.name, ...next } : null;
  }, [rules, creating, made, fresh, list, picked, state?.leaf]);
  const problem = creating ? leafNameProblem(made.name.trim(), list?.domains.find((d) => d.name === made.domain)?.leaves.map((l) => l.name) ?? []) : null;
  const saved = list?.domains.flatMap((d) => d.leaves).find((l) => l.path === picked);
  const used: ShelfLeafEdit[] = edits.filter((e) => e.use).map((e) => ({ path: e.path, ...toRules(e.text), base: e.base })).filter((e) => !sameRules(e, e.base));
  const changed = !!leaf && !problem && (!saved || !sameRules(leaf, saved) || !!used.length);
  const canJudge = !!leaf && !problem && (!!leaf.def || !!leaf.incl.length);
  const keeps = list?.taxonomy === "file";

  const items = useMemo(() => state?.items ?? [], [state]);
  const chosen = items.filter((i) => choices.map[i.fileId] && !i.existing);
  const count = (verdict: ShelfReclassVerdict) => items.filter((i) => i.verdict === verdict).length;
  const groups = (state?.groups ?? []).map((label, index) => ({ label, index, items: items.filter((i) => i.verdict === "maybe" && i.group === index) })).filter((g) => g.items.length);
  const undecided = groups.filter((g) => !choices.decided.includes(g.index) && !g.items.some((i) => choices.map[i.fileId]));
  const pick = (files: ShelfReclassItem[], on: boolean, group?: number) => setChoices((c) => ({
    ...c, map: { ...c.map, ...Object.fromEntries(files.filter((f) => !f.existing).map((f) => [f.fileId, on])) },
    decided: group === undefined || c.decided.includes(group) ? c.decided : [...c.decided, group],
  }));

  const draft = async () => {
    if (!leaf) return;
    const mine = ++draftFor.current;
    setBusy("draft");
    try {
      const next = await window.bunny.shelfReclassDraft({ domain: leaf.domain, name: leaf.name, note });
      if (mine !== draftFor.current) return;
      setRules(toText(next));
      setEdits(next.edits.map(toEdit));
    } catch (error) { if (mine === draftFor.current) onError(error); } finally { setBusy(null); }
  };
  const find = async () => {
    if (!leaf) return;
    setResult(null);
    try {
      const next = await window.bunny.shelfReclassStart({ leaf, edits: used });
      if (creating) setPicked(leafPath(leaf));
      setState(next);
      setStage("review");
    } catch (error) { onError(error); }
  };
  const apply = async (fileIds: string[]) => {
    if (!leaf) return;
    setBusy("save");
    setConfirmUndo(false);
    try {
      const value = await window.bunny.shelfReclassApply({ leaf, edits: used, fileIds });
      setResult({ undone: false, path: leafPath(leaf), value });
      setEdits([]);
      if (creating) setPicked(leafPath(leaf));
      const [next] = await Promise.all([load(), loadList()]);
      if (!next.items.length) setStage("rules");
    } catch (error) { onError(error); } finally { setBusy(null); }
  };
  const undo = async () => {
    const path = state?.undo?.path ?? "";
    setBusy("undo");
    setConfirmUndo(false);
    try {
      const value = await window.bunny.shelfReclassUndo({});
      setResult({ undone: true, path, value });
      const [, leaves] = await Promise.all([load(), loadList()]);
      choose(picked === NEW_FOLDER ? "" : picked, leaves);
      setStage("rules");
    } catch (error) { onError(error); } finally { setBusy(null); }
  };
  const ignore = async (path: string, ignored: boolean) => {
    try {
      await window.bunny.shelfReclassIgnore({ path, ignored });
      await load();
    } catch (error) { onError(error); }
  };

  const paper = (item: ShelfReclassItem) => <li key={item.fileId}>
    <input type="checkbox" aria-label={`${item.title} 옮기기`} checked={!!choices.map[item.fileId] && !item.existing} disabled={!!item.existing || !!busy}
      onChange={(e) => pick([item], e.target.checked, item.group)} />
    <div className="shelf-sort-paper">
      <strong title={item.relPath}>{item.title}</strong>
      <span className="subtle">{[item.year, item.authors.slice(0, 2).join(", ")].filter(Boolean).join(" · ")} · 지금 {item.folder}</span>
      <span className="subtle">{item.reason}</span>
      {item.existing && <span className="danger" title={item.existing}>같은 이름의 PDF가 이미 그 폴더에 있어 옮기지 않습니다.</span>}
    </div>
  </li>;

  const review = stage === "review" && !!state;
  return <Modal title="재분류" wide onClose={onClose}>
    <div className="shelf-sort shelf-reclass">
      {result && <div className="shelf-sort-result" role="status">
        <strong>{result.undone ? `‘${leafName(result.path)}’ 재분류를 되돌렸습니다. ${result.value.moved.toLocaleString()}편을 원래 폴더로 옮겼습니다.`
          : result.value.moved ? `${result.value.moved.toLocaleString()}편을 ‘${leafName(result.path)}’ 폴더로 옮겼습니다.` : result.value.rules ? `‘${leafName(result.path)}’의 분류 규칙을 저장했습니다.` : "옮긴 논문이 없습니다."}</strong>
        <span className="subtle">{result.value.rules ? (result.undone ? " 분류 규칙도 전으로 돌렸습니다." : " _system/taxonomy.json 갱신") : ""}{result.value.kept ? ` ${result.value.kept}` : ""}</span>
        {!!result.value.skipped.length && <ul>{result.value.skipped.map((s) => <li key={s.relPath + s.reason} className="danger">{s.relPath} · {s.reason}</li>)}</ul>}
      </div>}
      {!running && state?.undo && <div className="shelf-reclass-undo">
        <span className="subtle">마지막 재분류: {state.undo.path} · {new Date(state.undo.at).toLocaleString("ko-KR", { dateStyle: "medium", timeStyle: "short" })} · 논문 {state.undo.moved.toLocaleString()}편{state.undo.rules ? " · 규칙 변경" : ""}</span>
        {confirmUndo ? <span className="shelf-sort-actions">
          <button className="text-button" onClick={() => setConfirmUndo(false)}>취소</button>
          <button className="danger" onClick={() => void undo()}><Undo2 size={14} />논문과 규칙 되돌리기</button>
        </span> : <button disabled={!!busy} onClick={() => setConfirmUndo(true)}>
          {busy === "undo" ? <LoaderCircle size={14} className="spin" /> : <Undo2 size={14} />}되돌리기
        </button>}
      </div>}

      {review ? <>
        <div className="shelf-sort-status" role="status">
          <span className={state.job.status === "failed" ? "danger" : ""}>
            {running && <LoaderCircle size={13} className="spin" />}
            {picked && <strong>{leafName(picked)}</strong>} {state.job.message}
          </span>
          {running
            ? <button className="icon-button" title="후보 찾기 취소" aria-label="후보 찾기 취소" onClick={() => void window.bunny.shelfReclassCancel({}).catch(onError)}><Square size={14} /></button>
            : <button disabled={!!busy} onClick={() => setStage("rules")}>규칙 고치기</button>}
        </div>
        {!running && !!items.length && <>
          <div className="shelf-sort-toolbar">
            <div className="view-switch" role="tablist" aria-label="판정 보기">
              {VERDICTS.map(([key, text]) => <button key={key} role="tab" aria-selected={view === key} className={view === key ? "active" : ""} onClick={() => setView(key)}>{text} {count(key)}</button>)}
            </div>
            <span className="subtle">
              선택 {chosen.length.toLocaleString()}편{undecided.length ? ` · 정하지 않은 경계 묶음 ${undecided.length}개는 그대로 둡니다` : ""}
              {keeps && (changed ? ` · 옮길 때 규칙 저장: ${[leafName(picked), ...used.map((e) => leafName(e.path))].join(", ")}` : "")}
            </span>
          </div>
          <div className="shelf-reclass-list">
            {!count(view) && <p className="subtle">{view === "in" ? "옮길 논문이 없습니다." : view === "maybe" ? "경계에 있는 논문이 없습니다." : "그대로 둘 논문이 없습니다."}</p>}
            {view === "maybe" ? groups.map((group) => {
              const free = group.items.filter((i) => !i.existing);
              const on = free.filter((i) => choices.map[i.fileId]).length;
              const decided = choices.decided.includes(group.index);
              return <details key={group.index} className="shelf-reclass-group">
                <summary>
                  <span><strong>{group.label}</strong> <span className="subtle">{group.items.length}편{on && on < free.length ? ` · ${on}편 선택` : ""}</span></span>
                  <span className="view-switch" role="group" aria-label={`${group.label} 결정`}>
                    <button type="button" aria-pressed={!!on && on === free.length} className={on && on === free.length ? "active" : ""} disabled={!free.length || !!busy}
                      onClick={(e) => { e.preventDefault(); pick(group.items, true, group.index); }}>모두 옮기기</button>
                    <button type="button" aria-pressed={decided && !on} className={decided && !on ? "active" : ""} disabled={!!busy}
                      onClick={(e) => { e.preventDefault(); pick(group.items, false, group.index); }}>모두 그대로</button>
                  </span>
                </summary>
                <ul className="shelf-sort-items">{group.items.map(paper)}</ul>
              </details>;
            }) : <ul className="shelf-sort-items">{items.filter((i) => i.verdict === view).map(paper)}</ul>}
          </div>
        </>}
      </> : <div className="shelf-reclass-rules">
        <p className="subtle">
          폴더 하나의 분류 규칙을 정하고, 이미 다른 폴더에 분류된 논문 가운데 그 규칙에 맞는 것을 찾아 옮깁니다.
          후보는 로컬 임베딩과 본문 낱말로 찾고, 설정한 AI가 제목과 초록을 보고 판정합니다. 승인하기 전에는 파일도 규칙도 바꾸지 않습니다.
        </p>
        {!aiEnabled && <p className="warning-text">AI 연결이 꺼져 있습니다. <button className="text-button" onClick={onSettings}>설정 열기</button></p>}
        {!!state?.items.length && state.leaf && <p className="warning-text">
          ‘{state.leaf.name}’의 후보 검토가 남아 있습니다. <button className="text-button" onClick={() => resume(state)}>이어서 보기</button>
        </p>}
        {!list || !state ? <p className="subtle"><LoaderCircle size={13} className="spin" /> 분류 기준을 읽고 있습니다.</p> : <>
          <label className="field">폴더
            <select value={picked} disabled={!!busy} onChange={(e) => choose(e.target.value, list)}>
              <option value="">폴더 고르기</option>
              {!!state.folders.length && <optgroup label="아직 등록하지 않은 폴더">
                {state.folders.map((f) => <option key={f.path} value={f.path}>{f.path} ({f.count}편)</option>)}
              </optgroup>}
              {picked && !creating && !saved && !fresh && <option value={picked}>{picked}</option>}
              {list.domains.map((d) => <optgroup key={d.name} label={d.name || "서고 최상위"}>
                {d.leaves.map((l) => <option key={l.path} value={l.path} disabled={l.missing}>{l.name}</option>)}
              </optgroup>)}
              <option value={NEW_FOLDER}>새 폴더 만들기…</option>
            </select>
          </label>
          {creating && <div className="form-grid">
            <label className="field">{keeps ? "도메인" : "상위 폴더"}
              <select value={made.domain} onChange={(e) => setMade({ ...made, domain: e.target.value })}>
                {list.domains.map((d) => <option key={d.name} value={d.name}>{d.name || "서고 최상위"}</option>)}
              </select>
            </label>
            <label className="field">새 폴더 이름
              <input value={made.name} maxLength={160} aria-invalid={!!made.name && !!problem} onChange={(e) => setMade({ ...made, name: e.target.value })} />
              {!!made.name && problem && <span className="danger" role="alert">{problem}</span>}
            </label>
          </div>}
          {fresh && <p className="subtle">
            _system/taxonomy.json에 없는 폴더입니다. 등록하기 전에는 수신함 정리가 이 폴더로 보내지 않습니다.{" "}
            <button className="text-button" onClick={() => void ignore(fresh.path, !fresh.ignored)}>{fresh.ignored ? "다시 알리기" : "등록하지 않고 알림 끄기"}</button>
          </p>}
          {!!fresh?.gone.length && <p className="warning-text">
            같은 도메인에서 {fresh.gone.map((n) => `‘${n}’`).join(", ")} 폴더가 보이지 않습니다. 이름을 바꾼 것이라면 새로 등록하지 말고 _system/taxonomy.json에서 이름을 고치세요.
          </p>}
          {leaf && !problem && <>
            <label className="field">어떤 논문을 모을지 (AI 초안에 참고, 비워 두어도 됩니다)
              <span className="input-pair">
                <input value={note} maxLength={2000} placeholder="예: 인과추론 방법론 논문만. 방법을 적용하기만 한 임상 연구는 원래 폴더에 둠" onChange={(e) => setNote(e.target.value)} />
                <button type="button" disabled={!aiEnabled || !!busy || running}
                  data-help="폴더 이름과 적은 내용, 폴더 안 논문과 가까운 논문의 제목·초록, 관련 폴더의 규칙을 AI에 보내 규칙 초안을 받습니다. 아래에 적힌 규칙은 초안으로 바뀌며, 받은 뒤 고칠 수 있습니다."
                  onClick={() => void draft()}>
                  {busy === "draft" ? <LoaderCircle size={14} className="spin" /> : <Sparkles size={14} />}규칙 초안
                </button>
              </span>
            </label>
            <RuleFields value={rules} onChange={setRules} disabled={busy === "draft"} />
            {!keeps && <p className="subtle">이 서고에는 _system/taxonomy.json이 없어 규칙을 저장하지 않고, 이번에 논문을 찾을 때만 씁니다.</p>}
            {!!edits.length && <section className="shelf-reclass-edits" aria-label="겹치는 폴더의 규칙 변경">
              <strong>겹치는 폴더의 규칙도 고칩니다</strong>
              {edits.map((edit, index) => {
                const set = (next: Partial<Edit>) => setEdits((all) => all.map((e, i) => i === index ? { ...e, ...next } : e));
                return <div key={edit.path} className="shelf-reclass-edit">
                  <label className="check"><input type="checkbox" checked={edit.use} onChange={(e) => set({ use: e.target.checked })} />{edit.path}</label>
                  <RuleDiff base={edit.base} next={toRules(edit.text)} />
                  <details><summary>직접 고치기</summary><RuleFields value={edit.text} onChange={(text) => set({ text })} /></details>
                </div>;
              })}
            </section>}
          </>}
        </>}
      </div>}
    </div>
    <div className="modal-footer">
      <button onClick={onClose}>닫기</button>
      {review
        ? !running && !!items.length && <button className="primary" disabled={!chosen.length || !!busy} onClick={() => void apply(chosen.map((i) => i.fileId))}>
          {busy === "save" ? <LoaderCircle size={14} className="spin" /> : <FolderInput size={14} />}
          {chosen.length ? `선택한 ${chosen.length.toLocaleString()}편 옮기기` : "옮길 논문 선택"}
        </button>
        : <>
          {(keeps || creating) && <button disabled={!changed || !!busy || running} data-help="논문은 옮기지 않고 폴더와 규칙만 _system/taxonomy.json에 적습니다." onClick={() => void apply([])}>
            {busy === "save" ? <LoaderCircle size={14} className="spin" /> : <Save size={14} />}{saved || !leaf ? "규칙만 저장" : "등록만 하기"}
          </button>}
          <button className="primary" disabled={!aiEnabled || !canJudge || !!busy || running} onClick={() => void find()}>
            <Search size={14} />이 규칙으로 논문 찾기
          </button>
        </>}
    </div>
  </Modal>;
}
