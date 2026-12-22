import { useState } from "react";
import { Check, ChevronRight, FileQuestion, GitBranch, LoaderCircle, Pause, Play, ScrollText, Settings as SettingsIcon, Table2, TriangleAlert } from "lucide-react";
import { DEPTHS, RESEARCH_STEP_NAMES, defaultResearchSettings, type ResearchDepth, type ResearchScope, type ResearchSettings } from "../../shared/research";
import { STEP_NAMES, type Genealogy } from "../../shared/genealogy";
import type { Snapshot } from "../../shared/types";
import { EvidenceTable } from "./EvidenceTable";
import { GenealogyDialog } from "./GenealogyDialog";
import { RouteFields } from "./GenealogySettingsForm";

export type ResearchTab = "reports" | "evidence";
/** What the research panel shows; `scope` is the list it was opened from. */
export type ResearchPage =
  | { kind: "home"; tab: ResearchTab; scope: ResearchScope }
  | { kind: "report"; id: string }
  | { kind: "genealogy"; id: string };

const scopeKey = (s: ResearchScope) => (s.kind === "collection" ? `collection:${s.collectionId}` : s.kind === "folder" ? `folder:${s.folderId}` : s.kind);
const parseScope = (key: string): ResearchScope => {
  const [kind, id] = key.split(/:(.*)/s);
  return kind === "collection" ? { kind, collectionId: id } : kind === "folder" ? { kind, folderId: id } : { kind: kind === "archive" ? "archive" : "shelf" };
};

function ScopeSelect({ value, onChange, snapshot }: { value: ResearchScope; onChange: (scope: ResearchScope) => void; snapshot: Snapshot }) {
  const { shelf, collections, counts } = snapshot;
  return (
    <select aria-label="조사 범위" value={scopeKey(value)} onChange={(e) => onChange(parseScope(e.target.value))}>
      {shelf.configured && <option value="shelf">서고 전체</option>}
      <option value="archive">내 아카이브 · {(counts.archive || 0).toLocaleString()}편</option>
      {collections.length > 0 && (
        <optgroup label="컬렉션">
          {collections.map((c) => <option key={c.id} value={`collection:${c.id}`}>{c.name} · {c.count.toLocaleString()}편</option>)}
        </optgroup>
      )}
      {shelf.configured && shelf.folders.length > 0 && (
        <optgroup label="서고 폴더 (하위 폴더 포함)">
          {shelf.folders.map((f) => <option key={f.id} value={`folder:${f.id}`}>{f.relPath || f.name}</option>)}
        </optgroup>
      )}
    </select>
  );
}

function Composer({ snapshot, projectId, initial, question: projectQuestion, onCreated, onSettings, onError }: {
  snapshot: Snapshot;
  projectId: string;
  initial: ResearchScope;
  question: string;
  onCreated: (id: string) => void;
  onSettings: () => void;
  onError: (error: unknown) => void;
}) {
  const [value, setValue] = useState<ResearchSettings>(() => ({
    ...defaultResearchSettings(snapshot.settings),
    scope: initial.kind === "shelf" && !snapshot.shelf.configured ? { kind: "archive" } : initial,
  }));
  const [busy, setBusy] = useState(false);
  const set = (patch: Partial<ResearchSettings>) => setValue((v) => ({ ...v, ...patch }));
  const running = snapshot.researches.some((r) => r.job?.status === "running");
  const enabled = snapshot.settings.aiEnabled;
  const start = () => {
    if (busy || value.question.trim().length < 5) return;
    setBusy(true);
    void window.bunny.researchCreate({ projectId, settings: value }).then((r) => onCreated(r.id)).catch(onError).finally(() => setBusy(false));
  };
  return (
    <form className="research-composer" onSubmit={(e) => { e.preventDefault(); start(); }}>
      <textarea
        aria-label="연구 질문"
        rows={3}
        value={value.question}
        onChange={(e) => set({ question: e.target.value })}
        onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) { e.preventDefault(); start(); } }}
        placeholder="무엇을 알고 싶으세요? 예: 수면 방추파를 인위적으로 늘리면 기억 공고화가 좋아지는가?"
      />
      {!value.question && projectQuestion && (
        <button type="button" className="text-button research-suggest" onClick={() => set({ question: projectQuestion })}>프로젝트의 연구 질문 넣기 · {projectQuestion}</button>
      )}
      <div className="research-options">
        <label>범위 <ScopeSelect snapshot={snapshot} value={value.scope} onChange={(scope) => set({ scope })} /></label>
        <div className="research-depth" role="group" aria-label="깊이">
          {(Object.keys(DEPTHS) as ResearchDepth[]).map((d) => (
            <button key={d} type="button" aria-pressed={value.depth === d} data-help={DEPTHS[d].help} onClick={() => set({ depth: d, maxNew: DEPTHS[d].maxNew })}>{DEPTHS[d].label}</button>
          ))}
        </div>
        <label className="check" data-help="서고에 부족한 근거를 OpenAlex에서 찾아 PDF를 내려받습니다. 받지 못한 논문은 아카이브에 항목만 넣고 직접 받아 달라고 요청합니다.">
          <input type="checkbox" checked={value.expand} onChange={(e) => set({ expand: e.target.checked })} /> 부족하면 새 논문 찾기
        </label>
        <button className="primary" disabled={busy || running || !enabled || value.question.trim().length < 5}>
          {busy ? <LoaderCircle size={15} className="spin" /> : <Play size={15} />} 리서치 시작
        </button>
      </div>
      {!enabled && <p className="notice">AI 연결이 꺼져 있습니다. <button type="button" className="text-button" onClick={onSettings}><SettingsIcon size={13} /> 설정 열기</button></p>}
      {enabled && running && <p className="subtle">리서치는 한 번에 하나씩 진행합니다. 지금 진행 중인 리포트가 끝나면 시작할 수 있습니다.</p>}
      <details className="research-details">
        <summary>세부 설정</summary>
        <ResearchSettingsFields value={value} onChange={set} snapshot={snapshot} />
      </details>
    </form>
  );
}

/** The settings beyond question, scope and depth, for the composer and a report's settings tab. */
export function ResearchSettingsFields({ value, onChange, snapshot }: { value: ResearchSettings; onChange: (patch: Partial<ResearchSettings>) => void; snapshot: Pick<Snapshot, "settings"> }) {
  return (
    <div className="genealogy-settings">
      <label className="field">
        리포트에 바라는 점
        <textarea rows={2} value={value.brief} onChange={(e) => onChange({ brief: e.target.value })} placeholder="예: 사람 대상 연구를 중심으로, 최근 10년 결과를 우선해 주세요" />
      </label>
      <label className="field">
        독자
        <input value={value.reader} onChange={(e) => onChange({ reader: e.target.value })} />
      </label>
      <label className="check"><input type="checkbox" checked={value.pauseAtPlan} onChange={(e) => onChange({ pauseAtPlan: e.target.checked })} /> 하위 질문을 만든 뒤 멈추고 내가 고치기</label>
      <label className="check"><input type="checkbox" disabled={!value.expand} checked={value.waitForPdfs} onChange={(e) => onChange({ waitForPdfs: e.target.checked })} /> 꼭 필요한 논문을 받지 못하면 멈추고 기다리기</label>
      <label className="check"><input type="checkbox" disabled={!value.expand} checked={value.useBrowser} onChange={(e) => onChange({ useBrowser: e.target.checked })} /> 내려받을 때 앱 전용 Chrome도 사용 (기관 로그인)</label>
      <div className="form-grid">
        <label className="field">
          새 논문 최대 편수
          <input type="number" min={0} max={100} disabled={!value.expand} value={value.maxNew} onChange={(e) => onChange({ maxNew: Math.max(0, Math.min(100, Math.round(Number(e.target.value)) || 0)) })} />
        </label>
        <label className="field">
          AI 호출 상한
          <input type="number" min={10} max={5000} value={value.maxCalls} onChange={(e) => onChange({ maxCalls: Math.max(10, Math.min(5000, Math.round(Number(e.target.value)) || 10)) })} />
        </label>
      </div>
      <h3>AI 연결</h3>
      <p className="subtle">질문과 논문 본문 구절을 고른 연결로 보냅니다. 개인 노트는 보내지 않습니다.</p>
      <RouteFields routes={value.routes} onChange={(routes) => onChange({ routes })} app={snapshot.settings}
        stages={{ light: ["후보 논문 판정", "짧은 호출"], cards: ["근거 추출", "하위 질문마다"], write: ["계획·집필·검증", "품질이 결과를 정함"] }} />
    </div>
  );
}

function GenealogyStart({ snapshot, projectId, initial, question, onOpen, onCreated, onError }: {
  snapshot: Snapshot;
  projectId: string;
  initial: ResearchScope;
  question: string;
  onOpen: (id: string) => void;
  onCreated: (genealogy: Genealogy) => void;
  onError: (error: unknown) => void;
}) {
  const { collections } = snapshot;
  const [chosen, setChosen] = useState(initial.kind === "collection" ? initial.collectionId : "");
  const [creating, setCreating] = useState(false);
  const collection = collections.find((c) => c.id === chosen) ?? collections[0];
  const existing = snapshot.genealogies.find((g) => g.collectionId === collection?.id);
  return (
    <div className="research-composer">
      <p>컬렉션의 문헌으로 연구 질문이 어떻게 출발해 발전하고 갈라졌는지, 어떤 가지가 막히고 살아남았는지를 장별 원고로 씁니다.</p>
      {!collection ? (
        <p className="subtle">계보 리포트는 컬렉션에서 시작합니다. 사이드바의 수동 컬렉션에서 하나를 만들고 문헌을 넣어 주세요.</p>
      ) : (
        <div className="research-options">
          <label>컬렉션
            <select value={collection.id} onChange={(e) => setChosen(e.target.value)}>
              {collections.map((c) => <option key={c.id} value={c.id}>{c.name} · {c.count.toLocaleString()}편</option>)}
            </select>
          </label>
          {existing
            ? <button className="primary" onClick={() => onOpen(existing.id)}><GitBranch size={15} /> 계보 리포트 열기</button>
            : <button className="primary" disabled={!collection.count} onClick={() => setCreating(true)}><GitBranch size={15} /> 계보 리포트 만들기</button>}
        </div>
      )}
      {creating && collection && (
        <GenealogyDialog projectId={projectId} collection={collection} settings={snapshot.settings} question={question} onClose={() => setCreating(false)} onError={onError} onCreated={onCreated} />
      )}
    </div>
  );
}

const JOB = { running: "진행 중", paused: "일시정지", failed: "실패", cancelled: "멈춤", interrupted: "중단됨", completed: "완료" } as const;

function Reports({ snapshot, onOpen }: { snapshot: Snapshot; onOpen: (page: ResearchPage) => void }) {
  const items = [
    ...snapshot.researches.map((r) => ({
      page: { kind: "report" as const, id: r.id }, title: r.title, detail: r.title === r.question ? "" : r.question, label: "딥 리포트", icon: ScrollText,
      facts: [`문헌 ${r.papers}편`, ...(r.requests ? [`직접 받을 논문 ${r.requests}편`] : [])], attention: r.requests > 0,
      job: r.job, step: r.job ? RESEARCH_STEP_NAMES[r.job.step] : "", done: r.done, updatedAt: r.updatedAt,
    })),
    ...snapshot.genealogies.map((g) => ({
      page: { kind: "genealogy" as const, id: g.id }, title: g.title, detail: `컬렉션 · ${snapshot.collections.find((c) => c.id === g.collectionId)?.name ?? ""}`, label: "계보 리포트", icon: GitBranch,
      facts: [`문헌 ${g.papers}편`], attention: false,
      job: g.job, step: g.job ? STEP_NAMES[g.job.step] : "", done: false, updatedAt: g.updatedAt,
    })),
  ].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  if (!items.length) return <p className="subtle research-empty">아직 만든 리포트가 없습니다.</p>;
  return (
    <ul className="research-reports">
      {items.map(({ icon: Icon, ...item }) => {
        const status = item.job?.status;
        return (
          <li key={`${item.page.kind}:${item.page.id}`}>
            <button onClick={() => onOpen(item.page)}>
              <Icon size={17} />
              <span className="research-report-main">
                <strong>{item.title}</strong>
                {item.detail && <span className="subtle">{item.detail}</span>}
                <small>{item.label} · {item.facts.join(" · ")} · {new Date(item.updatedAt).toLocaleDateString()}</small>
              </span>
              {status && (
                <span className={`research-status ${status}`}>
                  {status === "running" ? <LoaderCircle size={13} className="spin" /> : status === "completed" ? <Check size={13} /> : status === "failed" ? <TriangleAlert size={13} /> : <Pause size={13} />}
                  {status === "completed" || item.done ? JOB[status] : `${item.step} · ${JOB[status]}`}
                </span>
              )}
              <ChevronRight size={15} />
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** The research panel's home: ask a question, trace a genealogy, tabulate evidence, and open earlier reports. */
export function ResearchHome({ page, snapshot, projectId, question, onPage, onSettings, onChanged, onRead, onError }: {
  page: Extract<ResearchPage, { kind: "home" }>;
  snapshot: Snapshot;
  projectId: string;
  question: string;
  onPage: (page: ResearchPage) => void;
  onSettings: () => void;
  onChanged: () => void;
  onRead: (workId: string, attachmentId: string | undefined, page: number) => void;
  onError: (error: unknown) => void;
}) {
  const [mode, setMode] = useState<"question" | "genealogy">("question");
  // Evidence tables cover the archive or a collection.
  const table = page.scope.kind === "collection" && snapshot.collections.some((c) => c.id === (page.scope as { collectionId: string }).collectionId) ? page.scope : ({ kind: "archive" } as const);
  return (
    <div className="genealogy research">
      <div className="workspace-heading">
        <div>
          <div className="eyebrow">RESEARCH</div>
          <h1>리서치</h1>
        </div>
      </div>
      <div className="genealogy-tabs" role="tablist">
        {([["reports", "리포트", ScrollText], ["evidence", "근거 표", Table2]] as const).map(([key, label, Icon]) => (
          <button key={key} role="tab" aria-selected={page.tab === key} className={page.tab === key ? "active" : ""} onClick={() => onPage({ ...page, tab: key })}><Icon size={14} /> {label}</button>
        ))}
      </div>
      <div className="genealogy-body">
        {page.tab === "reports" ? (
          <div className="research-home">
            <div className="research-modes" role="group" aria-label="리포트 종류">
              <button aria-pressed={mode === "question"} onClick={() => setMode("question")}>
                <FileQuestion size={17} />
                <span><strong>질문에 답하는 딥 리포트</strong><small>서고의 본문에서 근거를 모아 문장마다 인용을 붙입니다</small></span>
              </button>
              <button aria-pressed={mode === "genealogy"} onClick={() => setMode("genealogy")}>
                <GitBranch size={17} />
                <span><strong>계보 리포트</strong><small>컬렉션으로 연구 질문의 역사를 씁니다</small></span>
              </button>
            </div>
            {mode === "question"
              ? <Composer key={scopeKey(page.scope)} snapshot={snapshot} projectId={projectId} initial={page.scope} question={question} onSettings={onSettings} onError={onError}
                  onCreated={(id) => { onChanged(); onPage({ kind: "report", id }); }} />
              : <GenealogyStart key={scopeKey(page.scope)} snapshot={snapshot} projectId={projectId} initial={page.scope} question={question} onError={onError}
                  onOpen={(id) => onPage({ kind: "genealogy", id })} onCreated={(g) => { onChanged(); onPage({ kind: "genealogy", id: g.id }); }} />}
            <h2 className="research-heading">만든 리포트</h2>
            <Reports snapshot={snapshot} onOpen={onPage} />
          </div>
        ) : (
          <>
            <div className="research-options">
              <label>대상
                <select value={scopeKey(table)} onChange={(e) => onPage({ ...page, scope: parseScope(e.target.value) })}>
                  <option value="archive">내 아카이브 · {(snapshot.counts.archive || 0).toLocaleString()}편</option>
                  {snapshot.collections.map((c) => <option key={c.id} value={`collection:${c.id}`}>{c.name} · {c.count.toLocaleString()}편</option>)}
                </select>
              </label>
            </div>
            <EvidenceTable key={`${projectId}:${scopeKey(table)}`} projectId={projectId} target={table} purpose={snapshot.screening.profile.purpose} onOpen={onRead} onError={onError} />
          </>
        )}
      </div>
    </div>
  );
}
