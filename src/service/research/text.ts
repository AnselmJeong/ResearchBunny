import type { ResearchBasis } from "../../shared/research";
import { NUMERIC_CITATION } from "../../shared/citations";
import { checkedNumbers, foldText, numbersOf } from "../passages/answer";

/** A piece of a paper the AI may take evidence from. */
export interface Passage {
  /** The same text from any search has the same id. */
  id: string;
  workId: string;
  basis: ResearchBasis;
  attachmentId?: string | null;
  page: number | null;
  pageEnd: number | null;
  section: string;
  text: string;
}

const STOP = new Set("about after also among and are between both but can does for from had has have how into its more most not our than that the their these they this those through was were what when which while who with within without".split(" "));
export const termsOf = (text: string) => [...new Set((foldText(text).match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter((t) => !STOP.has(t)))];

/**
 * Ranks passages by the words they share with the searches, rare words first.
 * Used for papers the shelf index does not hold (yet): just downloaded, read
 * from PMC, or known only by their abstract.
 */
export function rankPassages(passages: Passage[], queries: string[], limit: number, perWork = 4): Passage[] {
  const wanted = termsOf(queries.join(" "));
  if (!wanted.length || !passages.length) return [];
  const bodies = passages.map((p) => foldText(`${p.section} ${p.text}`));
  const weight = new Map(wanted.map((t) => [t, Math.log(1 + passages.length / (1 + bodies.filter((b) => b.includes(t)).length)) + 0.1]));
  const scored = passages
    .map((p, i) => ({ p, score: wanted.reduce((sum, t) => sum + (bodies[i].includes(t) ? weight.get(t)! : 0), 0) }))
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score);
  const count = new Map<string, number>();
  const out: Passage[] = [];
  for (const { p } of scored) {
    if (out.length >= limit) break;
    const n = count.get(p.workId) ?? 0;
    if (n >= perWork) continue;
    count.set(p.workId, n + 1);
    out.push(p);
  }
  return out;
}

/** Paragraphs joined into passages of about `size` characters; a longer paragraph is cut at sentence ends. */
export function cutText(text: string, size = 1600): string[] {
  const parts = text.split(/\n+/).flatMap((para) => {
    const p = para.trim();
    if (p.length <= size) return p ? [p] : [];
    const out: string[] = [];
    let current = "";
    for (const sentence of p.split(/(?<=[.!?。])\s+/)) {
      if (current && current.length + sentence.length > size) {
        out.push(current);
        current = "";
      }
      current = current ? `${current} ${sentence}` : sentence;
    }
    return current ? [...out, current] : out;
  });
  const out: string[] = [];
  for (const part of parts) {
    const last = out.at(-1);
    if (last !== undefined && last.length + part.length < size) out[out.length - 1] = `${last}\n${part}`;
    else out.push(part);
  }
  return out;
}

// --- sentences ---

export interface Segment {
  text: string;
  /** A sentence (or table row) that can be checked and replaced; the rest is spacing and headings. */
  sentence: boolean;
}
const ABBREVIATION = /(?:\b(?:et al|vs|e\.g|i\.e|cf|ca|approx|fig|figs|eq|no|dr|prof|st|ref|refs|resp|incl)|(?:^|[\s(])[A-Z])\.$/i;

/** Splits report Markdown so that joining the segments gives it back unchanged. */
export function segments(markdown: string): Segment[] {
  const out: Segment[] = [];
  const lines = markdown.split(/(?<=\n)/);
  for (const line of lines) {
    const body = line.trimEnd();
    if (!body || /^\s*#{1,6}\s/.test(body) || /^\s*(?:[-*_]\s*){3,}$/.test(body) || /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(body)) {
      out.push({ text: line, sentence: false });
      continue;
    }
    if (/^\s*\|/.test(body)) {
      out.push({ text: body, sentence: true });
      if (line.length > body.length) out.push({ text: line.slice(body.length), sentence: false });
      continue;
    }
    const lead = line.match(/^\s*(?:(?:[-*+]|\d+[.)])\s+|>\s*)*/)![0];
    if (lead) out.push({ text: lead, sentence: false });
    const rest = line.slice(lead.length);
    let from = 0;
    // A marker written after the full stop belongs to the sentence before it.
    for (const m of rest.matchAll(/[.!?。][*_"'”’)\]]*(?:\s*\[\s*E\d+[^\]]*\])*(\s+|$)/g)) {
      const end = m.index + m[0].length - m[1].length;
      const upto = rest.slice(from, m.index + 1);
      if (ABBREVIATION.test(upto) && m[1] && m.index + m[0].length < rest.length) continue;
      if (rest.slice(from, end).trim()) out.push({ text: rest.slice(from, end), sentence: true });
      if (m[1]) out.push({ text: m[1], sentence: false });
      from = end + m[1].length;
    }
    const tail = rest.slice(from);
    if (tail.trim()) {
      const kept = tail.trimEnd();
      out.push({ text: kept, sentence: true });
      if (tail.length > kept.length) out.push({ text: tail.slice(kept.length), sentence: false });
    } else if (tail) out.push({ text: tail, sentence: false });
  }
  return out;
}

export interface Patch {
  /** Index among the sentences, from 0. */
  n: number;
  action: "replace" | "insert_after" | "delete";
  text: string;
}
/** Applies sentence patches; everything not named stays byte for byte as it was. */
export function applyPatches(markdown: string, patches: Patch[]): string {
  const byIndex = new Map(patches.map((p) => [p.n, p]));
  let n = -1;
  let cut = false;
  const out: string[] = [];
  for (const s of segments(markdown)) {
    if (!s.sentence) {
      // The space after a removed sentence goes with it; a line break stays.
      out.push(cut ? s.text.replace(/^[^\S\n]+/, "") : s.text);
      cut = false;
      continue;
    }
    const patch = byIndex.get(++n);
    cut = patch?.action === "delete";
    if (!patch) out.push(s.text);
    else if (patch.action === "replace") out.push(patch.text.trim());
    else if (patch.action === "insert_after") out.push(`${s.text} ${patch.text.trim()}`);
  }
  // A list item whose only sentence was removed leaves an empty bullet.
  return out.join("").replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]*(?:\n|$)/gm, "").replace(/\n{3,}/g, "\n\n");
}
export const sentencesOf = (markdown: string) => segments(markdown).filter((s) => s.sentence).map((s) => s.text);

/** Numeric citations like "[3]"; a bracketed interval ("95% CI [12, 34]") is a result, not a citation. */
export const numericCitations = (text: string) =>
  [...text.matchAll(NUMERIC_CITATION)].filter((m) => !/(?:\bCI|\bCrI|\bIQR|interval|range|구간|범위)[\s:,=은는이가]*$/i.test(text.slice(Math.max(0, m.index - 24), m.index)));
export function dropNumericCitations(text: string): string {
  let out = "";
  let from = 0;
  for (const m of numericCitations(text)) {
    out += text.slice(from, m.index);
    from = m.index + m[0].length;
  }
  return out + text.slice(from);
}

/** Numbers in `text` that none of the sources contain. */
export function strayNumbers(text: string, sources: string[]): string[] {
  const known = numbersOf(sources.join(" "));
  return checkedNumbers(text).filter((n) => {
    const plain = n.replace(",", "");
    return ![n, n.replace(",", "."), String(Number(n.replace(",", "."))), plain].some((form) => known.has(form));
  });
}
