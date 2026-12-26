/** Works OpenAlex indexes, near enough: the denominator of a paper's specificity. */
export const CORPUS_WORKS = 250_000_000;
/** A paper of unknown citations counts as one cited a thousand times. */
const UNKNOWN_CITATIONS = 1000;

/**
 * How little a citation of this paper says by itself: ln(corpus / citations). Being co-cited counts
 * for more when a paper is not cited everywhere: DSM-5 or SPM (tens of thousands) score about 8-9,
 * a paper with 200 citations about 14.
 */
export const specificity = (citations: number | null | undefined) =>
  Math.log(CORPUS_WORKS / Math.max(1, citations ?? UNKNOWN_CITATIONS));
