import { test } from "bun:test";
import assert from "node:assert/strict";
import { analyze, areaTargets, backwardCounts, backwardLists, isHub, specificity } from "../../src/service/discovery/structure";
import { blankWork, conditionReasons } from "../../src/shared/domain";
import { DEFAULT_FILTERS, type Evidence, type Work, type WorkView } from "../../src/shared/types";

let n = 0;
const work = (openalex: string, references: string[] | null, extra: Partial<Work> = {}) =>
  blankWork({ id: `id-${openalex}-${n++}`, openalex, title: openalex, references, ...extra });

/** A seed citing five papers that themselves cite F1 and F2 in common; F3 only once. */
function field() {
  const seed = work("S", ["R1", "R2", "R3", "R4", "R5"]);
  const refs = ["R1", "R2", "R3", "R4", "R5"].map((id, i) => work(id, i < 4 ? ["F1", "F2", `X${i}`] : ["F1", "F3"]));
  return { seed, refs };
}

test("the same-area check reads what the seed's references cite in common", () => {
  const { seed, refs } = field();
  const lists = backwardLists([seed], refs);
  assert.equal(lists.length, 6);
  const counts = backwardCounts(lists, [seed]);
  assert.equal(counts.get("F1"), 5);
  assert.equal(counts.get("R1"), 1);
  // F3 and each X are cited once: below the 2-list bar.
  assert.deepEqual(areaTargets([seed], lists, counts), ["F1", "F2"]);

  const inField = work("C1", ["S", "F2"]);
  const offField = work("C2", ["S", "Q9"]);
  const noList = work("C3", null);
  const s = analyze([seed], [...refs, inField, offField, noList]);
  assert.deepEqual(s.checks.get(inField.id), { coupling: 1, checked: true });
  assert.deepEqual(s.checks.get(offField.id), { coupling: 0, checked: true });
  // No reference list, or one of the seed's own references: the check does not apply.
  assert.equal(s.checks.get(noList.id)!.checked, false);
  assert.equal(s.checks.get(refs[4].id)!.checked, false);
});

test("with too few reference lists the seed's own references stand in", () => {
  const seed = work("S", ["R1", "R2"]);
  const s = analyze([seed], [work("C", ["R2"])]);
  assert.deepEqual(s.area, ["R1", "R2"]);
  assert.equal([...s.checks.values()][0].coupling, 1);
});

test("narrowing to the seeds' interest drops off-field papers unless their text is close", () => {
  const view = { ...blankWork({ title: "x" }), state: { screening: "pending" }, attachmentCount: 0, collectionIds: [] } as unknown as WorkView;
  const evidence = (score: number, coupling: number): Evidence => ({
    origins: [], seedIds: [], sharedIds: [], denominator: 1, relation: "related", score, reasons: [], hidden: [], deferred: false, scope: "",
    structure: { coupling, checked: true },
  });
  const on = { ...DEFAULT_FILTERS, relevance: true };
  assert(conditionReasons(view, on, evidence(0.1, 0)).includes("출발 문헌 분야 밖"));
  assert(!conditionReasons(view, on, evidence(0.1, 1)).includes("출발 문헌 분야 밖"));
  assert(!conditionReasons(view, on, evidence(0.3, 0)).includes("출발 문헌 분야 밖"));
  assert(!conditionReasons(view, { ...on, strictness: "broad" }, evidence(0.1, 0)).includes("출발 문헌 분야 밖"));
  assert(!conditionReasons(view, DEFAULT_FILTERS, evidence(0.1, 0)).includes("출발 문헌 분야 밖"));
});

test("a co-citation counts for less when the paper is cited everywhere", () => {
  assert(specificity(50000) < 9 && specificity(200) > 13.5);
  // Twelve references, every one citing the hub H and the narrow N; the hub ranks below.
  const seed = work("S", Array.from({ length: 12 }, (_, i) => `R${i}`));
  const refs = Array.from({ length: 12 }, (_, i) => work(`R${i}`, ["H", "N"]));
  const hub = work("H", [], { citations: 60000 });
  const narrow = work("N", [], { citations: 150 });
  assert.deepEqual(analyze([seed], [...refs, hub, narrow]).area, ["N", "H"]);
  assert.equal(isHub(hub, [seed]), true);
  assert.equal(isHub(narrow, [seed]), false);
  // A seed cited 8,000 times makes 60,000 a peer, not a hub.
  assert.equal(isHub(hub, [work("S2", [], { citations: 8000 })]), false);
});
