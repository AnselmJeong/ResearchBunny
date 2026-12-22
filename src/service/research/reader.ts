import { existsSync } from "node:fs";
import type { Library } from "../db/database";
import type { GenealogyStore } from "../genealogy/store";
import { jatsText, type PaperText } from "../genealogy/sections";
import { europePmcIds, europePmcXml, pmcidOf } from "../genealogy/sources";
import { extractPdfLines, verifyPdf } from "../interchange/pdf";
import { split } from "../passages/chunker";
import type { FetchLike } from "../search/web-search";
import type { Attachment, Work } from "../../shared/types";
import type { ResearchBasis } from "../../shared/research";
import { cutText, type Passage } from "./text";

/** The genealogy cache's format for PMC full text; both reports share the entries. */
const TEXT_VERSION = 1;

/**
 * Reads papers the shelf index does not hold: PDFs that were just downloaded or
 * lie outside the shelf, PMC full text, and abstracts. Waiting for the index
 * instead could mean waiting for the whole shelf.
 */
export class PaperReader {
  constructor(private deps: { db: Library; texts: GenealogyStore; workerPath: string; fetcher?: FetchLike }) {}

  /** The paper's first usable PDF. */
  async pdf(workId: string): Promise<Attachment | null> {
    for await (const a of this.pdfs(workId)) return a;
    return null;
  }

  private async *pdfs(workId: string): AsyncGenerator<Attachment> {
    for (const a of this.deps.db.attachments(workId))
      if (a.exists && existsSync(a.path)) {
        try {
          await verifyPdf(a.path);
        } catch {
          continue;
        }
        yield a;
      }
  }

  /** PMC ids of open-access full texts, for papers without a PDF. */
  async pmcids(works: Work[], signal: AbortSignal): Promise<Map<string, string>> {
    const found = new Map(works.flatMap((w) => { const id = pmcidOf(w); return id ? [[w.id, id] as const] : []; }));
    const rest = works.filter((w) => !found.has(w.id));
    if (rest.length)
      try {
        for (const [id, pmcid] of await europePmcIds(rest, signal, this.deps.fetcher)) found.set(id, pmcid);
      } catch {
        // Without the lookup these papers are read from their abstracts.
        signal.throwIfAborted();
      }
    return found;
  }

  async read(work: Work, pmcid: string | null, signal: AbortSignal): Promise<{ basis: ResearchBasis; passages: Passage[] }> {
    // A scan gives no text; another PDF of the same paper may.
    for await (const attachment of this.pdfs(work.id)) {
      const lines = await extractPdfLines(attachment.path, this.deps.workerPath, signal, { timeoutMs: 180_000 });
      signal.throwIfAborted();
      const chunks = lines ? split(lines).chunks : [];
      if (chunks.length)
        return {
          basis: "pdf",
          passages: chunks.map((c) => ({ id: `${work.id}:p${c.seq}`, workId: work.id, basis: "pdf", attachmentId: attachment.id, page: c.pageStart, pageEnd: c.pageEnd, section: c.section, text: c.text })),
        };
    }
    if (pmcid) {
      const text = await this.pmc(pmcid, signal);
      if (text)
        return {
          basis: "pmc",
          passages: cutText(text.body).map((t, i) => ({ id: `${work.id}:m${i}`, workId: work.id, basis: "pmc", page: null, pageEnd: null, section: "", text: t })),
        };
    }
    return { basis: work.abstract?.trim() ? "abstract" : "none", passages: this.abstract(work) };
  }

  abstract(work: Work): Passage[] {
    return work.abstract?.trim() ? [{ id: `${work.id}:a`, workId: work.id, basis: "abstract", page: null, pageEnd: null, section: "Abstract", text: work.abstract.trim().slice(0, 6000) }] : [];
  }

  private async pmc(pmcid: string, signal: AbortSignal): Promise<PaperText | null> {
    const cached = this.deps.texts.text<PaperText & { version: number }>(`pmc:${pmcid}`);
    if (cached?.version === TEXT_VERSION) return cached;
    try {
      const xml = await europePmcXml(pmcid, signal, this.deps.fetcher);
      const text = xml ? jatsText(xml) : null;
      if (!text || text.body.length <= 2000) return null;
      this.deps.texts.text(`pmc:${pmcid}`, { ...text, version: TEXT_VERSION });
      return text;
    } catch {
      signal.throwIfAborted();
      return null;
    }
  }
}
