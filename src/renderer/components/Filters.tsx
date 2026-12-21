import { useEffect, useId, useState } from "react";
import { filtersSchema } from "../../shared/contracts";
import type { Filters as FilterValues } from "../../shared/types";
import { DEFAULT_FILTERS, STRUCTURE_ROLES, type StructureRole } from "../../shared/types";
import { filterConditions } from "../../shared/domain";
import { CHARACTER_TYPES, CONTRIBUTIONS, RECOMMENDATION_NAMES, type CharacterType, type Contribution, type Recommendation } from "../../shared/screening";
// Keep incomplete numeric edits out of list requests and saved navigation.
function NumericFilter({ field, value, onChange, label, min, max, placeholder, step = 1 }: {
  field: "yearFrom" | "yearTo" | "minCitations" | "minShared";
  value: number | null;
  onChange: (value: number | null) => void;
  label: string;
  min: number;
  max: number;
  placeholder?: string;
  step?: number | "any";
}) {
  const [draft, setDraft] = useState(String(value ?? ""));
  const [invalid, setInvalid] = useState(false);
  const hintId = useId();
  useEffect(() => {
    setDraft(String(value ?? ""));
    setInvalid(false);
  }, [value]);
  const parse = (input: HTMLInputElement) => {
    const parsed = filtersSchema.shape[field].safeParse(input.value === "" ? null : Number(input.value));
    return input.validity.valid && parsed.success ? parsed : null;
  };
  return <span className="numeric-filter">
    <input type="number" aria-label={label} min={min} max={max} step={step}
      placeholder={placeholder} value={draft} aria-invalid={invalid}
      aria-describedby={invalid ? hintId : undefined}
      onChange={e => {
        setDraft(e.currentTarget.value);
        setInvalid(false);
        const parsed = parse(e.currentTarget);
        if (parsed) onChange(parsed.data);
      }}
      onBlur={e => setInvalid(!parse(e.currentTarget))}
      onKeyDown={e => {
        if (e.key === "Enter") { e.preventDefault(); e.currentTarget.blur(); }
        if (e.key === "Escape") {
          e.preventDefault();
          setDraft(String(value ?? ""));
          setInvalid(false);
        }
      }}
    />
    {invalid && <span id={hintId} className="filter-input-error" role="status">
      {min}–{max} 범위로 입력하세요. 이 값은 아직 적용되지 않았습니다.
    </span>}
  </span>;
}
export function Filters({
  value,
  onChange,
}: {
  value: FilterValues;
  onChange: (value: FilterValues) => void;
}) {
  const [resetVersion, setResetVersion] = useState(0);
  const conditions = filterConditions(value);
  const set = (key: keyof FilterValues, v: unknown) =>
    onChange({ ...value, [key]: v });
  return (
    <div className="filter-panel" id="filter-panel" role="region" aria-label="필터">
      {/* AI 추천 first: screening a list starts from the verdict. */}
      <div className="filter-row screen-filters">
        <select
          aria-label="AI 추천"
          value={value.screen?.[0] || ""}
          onChange={(e) => set("screen", e.target.value ? [e.target.value] : undefined)}
        >
          <option value="">AI 추천: 전체</option>
          {(Object.keys(RECOMMENDATION_NAMES) as Recommendation[]).map((r) => (
            <option key={r} value={r}>{RECOMMENDATION_NAMES[r]}</option>
          ))}
          <option value="none">아직 심사 안 함</option>
        </select>
        <select
          aria-label="논문 성격"
          value={value.character?.[0] || ""}
          onChange={(e) => set("character", e.target.value ? [e.target.value] : undefined)}
        >
          <option value="">논문 성격: 전체</option>
          <optgroup label="유형">
            {(Object.keys(CHARACTER_TYPES) as CharacterType[]).map((t) => (
              <option key={t} value={t}>{CHARACTER_TYPES[t]}</option>
            ))}
          </optgroup>
          <optgroup label="기여">
            {(Object.keys(CONTRIBUTIONS) as Contribution[]).map((c) => (
              <option key={c} value={c}>{CONTRIBUTIONS[c].label}</option>
            ))}
          </optgroup>
        </select>
        <select
          aria-label="목적 역할"
          value={value.role?.[0] || ""}
          onChange={(e) => set("role", e.target.value ? [e.target.value] : undefined)}
        >
          <option value="">목적 역할: 전체</option>
          <option value="fits">지금 목적에서 역할 있음</option>
          <option value="none">지금 목적에서 역할 없음</option>
        </select>
        <select
          aria-label="탐색 역할"
          data-help="관련 논문·참고문헌·후속 인용 탐색에서 출발 문헌 주변의 인용 구조로 고른 문헌만 봅니다. 기반 문헌은 출발 문헌과 그 참고문헌들이 함께 인용하는 논문입니다."
          value={value.structure?.[0] || ""}
          onChange={(e) => set("structure", e.target.value ? [e.target.value] : undefined)}
        >
          <option value="">탐색 역할: 전체</option>
          {(Object.keys(STRUCTURE_ROLES) as StructureRole[]).map((r) => (
            <option key={r} value={r}>{STRUCTURE_ROLES[r]}</option>
          ))}
        </select>
      </div>
      <div className="filter-row">
        <label className="check"
          data-help="초기 관심(seed·연구 질문)과 텍스트·주제가 가까운 문헌만 봅니다. 초록이 부족한 논문은 판단 보류로 남습니다. 엄격·균형에서는 출발 문헌 분야의 기반 문헌을 하나도 인용하지 않고 텍스트도 멀면 다른 분야로 보고 뺍니다.">
          <input
            type="checkbox"
            checked={value.relevance}
            onChange={(e) => set("relevance", e.target.checked)}
          />
          초기 관심으로 좁히기
        </label>
        <select
          aria-label="주제 관련성"
          value={value.strictness}
          onChange={(e) => set("strictness", e.target.value)}
        >
          <option value="strict">엄격</option>
          <option value="balanced">균형</option>
          <option value="broad">넓게</option>
        </select>
        <label>
          최소 피인용수{" "}
          <NumericFilter key={`citations-${resetVersion}`} field="minCitations"
            label="최소 피인용수" min={0} max={1e9} step="any"
            value={value.minCitations} onChange={v => set("minCitations", v)} />
        </label>
        <label>
          출판 기간{" "}
          <NumericFilter key={`from-${resetVersion}`} field="yearFrom"
            label="출판 시작 연도" min={1000} max={2200} placeholder="시작"
            value={value.yearFrom} onChange={v => set("yearFrom", v)} />
          <span>–</span>
          <NumericFilter key={`to-${resetVersion}`} field="yearTo"
            label="출판 끝 연도" min={1000} max={2200} placeholder="끝"
            value={value.yearTo} onChange={v => set("yearTo", v)} />
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={value.unknownYear}
            onChange={(e) => set("unknownYear", e.target.checked)}
          />
          연도 미상 포함
        </label>
      </div>
      <div className="filter-row">
        <input
          className="word-filter"
          placeholder="포함어 (쉼표로 구분)"
          value={value.include}
          onChange={(e) => set("include", e.target.value)}
        />
        <input
          className="word-filter"
          placeholder="제외어 (쉼표로 구분)"
          value={value.exclude}
          onChange={(e) => set("exclude", e.target.value)}
        />
        <label>
          공통 연결{" "}
          <NumericFilter key={`shared-${resetVersion}`} field="minShared"
            label="공통 연결" min={1} max={10000}
            value={value.minShared} onChange={v => set("minShared", v)} />
        </label>
        <select
          aria-label="문헌 유형"
          value={value.types[0] || ""}
          onChange={(e) => set("types", e.target.value ? [e.target.value] : [])}
        >
          <option value="">모든 유형</option>
          {[
            "article",
            "review",
            "preprint",
            "book",
            "book-chapter",
            "proceedings-article",
            "dissertation",
          ].map((t) => (
            <option key={t}>{t}</option>
          ))}
        </select>
        <select
          aria-label="서고 보유"
          value={value.shelf || "all"}
          onChange={(e) => set("shelf", e.target.value)}
        >
          <option value="all">서고 보유: 전체</option>
          <option value="hide">서고에 있는 논문 숨기기</option>
          <option value="only">서고에 있는 논문만</option>
        </select>
        <span className="filter-end">
          {/* NOT over every condition; the 숨김 options and the reading tab stay as they are. */}
          <label className="check negate-toggle"
            data-help={conditions.length ? "조건에 맞지 않는 문헌을 봅니다." : "조건을 하나 이상 정하면 뒤집을 수 있습니다."}>
            <input
              type="checkbox"
              checked={!!value.negate && conditions.length > 0}
              disabled={!conditions.length}
              onChange={(e) => set("negate", e.target.checked)}
            />
            조건 반전 (NOT)
          </label>
          <button
            className="text-button"
            onClick={() => {
              setResetVersion(v => v + 1);
              onChange({ ...DEFAULT_FILTERS });
            }}
          >
            필터 초기화
          </button>
        </span>
      </div>
    </div>
  );
}
