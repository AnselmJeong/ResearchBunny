import { exportBib } from "../interchange/bibtex";
import { familyFirst, yaml } from "../genealogy/render";
import { slug } from "../genealogy/store";
import { blankWork } from "../../shared/domain";
import type { Work } from "../../shared/types";
import { CONFIDENCE, DEPTHS, RESEARCH_BASIS, citationNumbers, evidenceIds, mapMarks, reportOrder, type ResearchPaper, type ResearchPaperView, type ResearchView } from "../../shared/research";

export const reportFileName = (title: string) => slug(title);

/** Text from papers may hold characters Pandoc reads as citations, math or markup. */
export const escapeMarkdown = (text: string) => text.replace(/\s+/g, " ").replace(/([\\`*_{}[\]<>#$@|~^])/g, "\\$1");

/** The cited papers as BibTeX under the keys the report uses; a paper deleted since keeps what the report knew of it. */
export function bibliography(papers: ResearchPaper[], get: (id: string) => Work): string {
  const works = papers.map((p) => {
    let work: Work | null = null;
    if (p.workId)
      try {
        work = get(p.workId);
      } catch {
        // Deleted since; the snapshot below stands in.
      }
    work ??= blankWork({ title: p.title, authors: p.authors, year: p.year, venue: p.venue, doi: p.doi });
    // Two keys may name one record after a merge; each needs its own entry.
    return { ...work, id: p.key, citekey: p.key, authors: work.authors.map(familyFirst) };
  });
  return exportBib(works).text;
}

const source = (p: ResearchPaperView) => `${escapeMarkdown(p.authors.slice(0, 3).join(", "))}${p.authors.length > 3 ? " 외" : ""} (${p.year ?? "연도 미상"}). ${escapeMarkdown(p.title)}.${p.venue ? ` *${escapeMarkdown(p.venue)}*.` : ""}${p.doi ? ` <https://doi.org/${p.doi}>` : ""}`;

/** The finished report as one Pandoc document: answer, sections, limits, references, the quotes behind the citations, and how it was made. */
export function reportMarkdown(view: ResearchView, files: { bib: string; csl: string }): string {
  const { research, synthesis, texts, evidence, papers, review, coverage } = view;
  if (!synthesis) throw new Error("no synthesis");
  const byId = new Map(evidence.map((e) => [e.id, e]));
  const cite = (text: string) => mapMarks(text, (ids) => {
    const keys = [...new Set(ids.flatMap((id) => byId.get(id)?.key ?? []))];
    return keys.length ? `[${keys.map((k) => `@${k}`).join("; ")}]` : "";
  });
  const settings = research.settings;
  const out = [
    "---",
    `title: ${yaml(research.title)}`,
    `date: ${yaml(new Date().toISOString().slice(0, 10))}`,
    "lang: ko",
    `bibliography: ${yaml(files.bib)}`,
    `csl: ${yaml(files.csl)}`,
    "link-citations: true",
    "---",
    "",
    `> **질문.** ${escapeMarkdown(settings.question)}`,
    "",
    "# 요약 답변",
    "",
    cite(texts.summary ?? synthesis.answer),
    "",
    `*근거의 확실성: ${CONFIDENCE[synthesis.confidence]}*`,
    "",
  ];
  synthesis.sections.forEach((s, i) => out.push(`# ${i + 1}. ${s.title}`, "", cite(texts[s.uid] ?? ""), ""));

  const abstractOnly = papers.filter((p) => p.cited && (p.basis === "abstract" || p.basis === "none"));
  const missing = papers.filter((p) => p.request);
  if (synthesis.limitations.length || abstractOnly.length || missing.length) {
    out.push("# 한계", "");
    for (const l of synthesis.limitations) out.push(`- ${l}`);
    if (abstractOnly.length) out.push(`- 인용한 문헌 가운데 ${abstractOnly.length}편은 원문을 확보하지 못해 초록만 근거로 썼습니다: ${abstractOnly.map((p) => `[@${p.key}]`).join(", ")}`);
    out.push("");
    if (missing.length) out.push("## 원문을 확보하지 못한 논문", "", ...missing.map((p) => `- ${source(p)}${p.reason ? ` — ${escapeMarkdown(p.reason)}` : ""}`), "");
  }
  out.push("# 참고문헌", "", "::: {#refs}", ":::", "");

  const used = new Set(reportOrder(synthesis).flatMap((uid) => evidenceIds(texts[uid] ?? "")));
  out.push("# 부록 A. 인용 근거", "", "본문의 인용마다 대조한 원문입니다. 쪽은 PDF 파일의 쪽수입니다.", "");
  // In the order the rendered report numbers them.
  const numbers = citationNumbers(reportOrder(synthesis).map((uid) => texts[uid] ?? ""), new Map(evidence.map((e) => [e.id, e.key])));
  for (const p of papers.filter((x) => numbers.has(x.key)).sort((a, b) => numbers.get(a.key)! - numbers.get(b.key)!)) {
    out.push(`**[@${p.key}]** ${escapeMarkdown(p.title)} (${RESEARCH_BASIS[p.basis]})`, "");
    for (const e of evidence.filter((x) => x.key === p.key && used.has(x.id)))
      out.push(`- “${escapeMarkdown(e.quote)}” (${e.page ? `PDF ${e.page}${e.pageEnd && e.pageEnd !== e.page ? `–${e.pageEnd}` : ""}쪽` : RESEARCH_BASIS[e.basis]})`);
    out.push("");
  }

  const added = papers.filter((p) => p.reason).length;
  out.push(
    "# 부록 B. 조사 방법",
    "",
    `- 범위: ${escapeMarkdown(view.scopeName)}${coverage ? ` · 서고 PDF ${coverage.total.toLocaleString()}편 중 ${coverage.docs.toLocaleString()}편의 본문이 색인된 상태에서 검색${coverage.semantic ? "(검색어·의미)" : "(검색어만)"}` : ""}`,
    `- 깊이: ${DEPTHS[settings.depth].label} · 하위 질문 ${view.questions.length}개`,
    `- 근거: 문헌 ${new Set(evidence.map((e) => e.key)).size}편에서 원문 인용이 확인된 ${evidence.length}건, 그중 ${used.size}건 인용`,
    ...(synthesis.considered && synthesis.considered < evidence.length ? [`- 근거가 많아 논문마다 고르게 고른 ${synthesis.considered}건으로 목차를 정함`] : []),
    `- 새 논문: ${settings.expand ? `OpenAlex 검색으로 ${added}편 추가` : "찾지 않음"}`,
    ...(review ? [`- 인용 대조: 인용이 있는 문장 ${review.cited}개 중 ${review.supported}개가 근거와 맞음을 AI가 확인`] : []),
    "- 이 리포트는 AI가 작성했습니다. 중요한 판단에는 부록 A의 원문을 직접 확인하세요.",
    "",
    "하위 질문:",
    "",
    ...view.questions.map((q, i) => `${i + 1}. ${escapeMarkdown(q.question)}`),
    "",
  );
  return out.join("\n");
}
