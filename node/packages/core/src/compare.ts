/**
 * One-step comparison: the difference between two DOCX packages written as a
 * tracked-changes redline of the original. Mirrors python/src/adeu/compare.py.
 *
 * Transactional: a computed change that cannot be applied throws and no bytes
 * are returned. A partial redline silently shows the skipped passages as
 * unchanged, the false-success shape `process_document_batch` and sanitize
 * already refuse.
 *
 * Faithful: accepting every change must give the modified document. The diff
 * works on a text projection of the documents, so a change can apply cleanly
 * and still land in the wrong place or as the wrong text; the saved XML is
 * checked before anyone is handed it.
 *
 * Refusing an output path that aliases an input is the caller's job (the MCP
 * server owns the filesystem).
 */
import { DocumentObject } from "./docx/bridge.js";
import { findChild } from "./docx/dom.js";
import { BatchValidationError, RedlineEngine } from "./engine.js";
import { _extractTextFromDoc } from "./ingest.js";
import { _IMAGE_MARKER_RE, generate_structured_edits, collect_media_difference_warnings } from "./diff.js";
import { repair_schema_order } from "./schema-order.js";
import { partElement } from "./utils/content-controls.js";
import { iter_document_parts_with_kind } from "./utils/docx.js";
import { clamp_text } from "./utils/text.js";

export class ComparisonError extends Error {
  details: string[];

  constructor(message: string, details: string[] = []) {
    super(message);
    this.name = "ComparisonError";
    this.details = details;
  }
}

export interface RedlineComparison {
  data: Buffer;
  applied: number;
  warnings: string[];
}

/** Elements whose content is gone, or lives in a part of its own, once every revision is accepted. */
const DROPPED_ON_ACCEPT = new Set(["w:del", "w:moveFrom", "mc:Fallback", "w:txbxContent"]);

function child_elements(el: Element): Element[] {
  return Array.from(el.childNodes).filter((n) => n.nodeType === 1) as Element[];
}

function has_path(el: Element, ...tags: string[]): boolean {
  let at: Element | null = el;
  for (const tag of tags) at = at && findChild(at, tag);
  return at !== null && at !== undefined;
}

/** The paragraph a deleted paragraph mark merges `p` into, or null (a table or the end of the story follows). */
function next_paragraph(p: Element): Element | null {
  for (let n: Node | null = p.nextSibling; n; n = n.nextSibling) {
    if (n.nodeName === "w:p") return n as Element;
    if (n.nodeName === "w:tbl") return null;
  }
  return null;
}

/**
 * The text of one part with every revision accepted, the way Word accepts
 * them: one entry per non-empty paragraph or line break. Read from the XML, so
 * Markdown written into the document as literal text shows up here even though
 * it projects like the real thing. Field results are left out: page numbers
 * and the like differ between versions of their own accord.
 */
function accepted_lines(root: Element): string[] {
  const text = new Map<Element, string>();
  let field_depth = 0;

  const visit = (el: Element, owner: Element | null, in_simple_field: boolean) => {
    for (const child of child_elements(el)) {
      const tag = child.tagName;
      if (DROPPED_ON_ACCEPT.has(tag)) continue;
      if (tag === "w:tr" && has_path(child, "w:trPr", "w:del")) continue;
      if (tag === "w:p") {
        text.set(child, "");
        visit(child, child, in_simple_field);
      } else if (tag === "w:fldChar") {
        const type = child.getAttribute("w:fldCharType");
        if (type === "begin") field_depth++;
        else if (type === "end") field_depth = Math.max(0, field_depth - 1);
      } else if (tag === "w:t" || tag === "w:br" || tag === "w:cr" || tag === "w:noBreakHyphen") {
        if (!owner || field_depth > 0 || in_simple_field) continue;
        const piece = tag === "w:t" ? child.textContent || "" : tag === "w:noBreakHyphen" ? "-" : "\n";
        text.set(owner, text.get(owner)! + piece);
      } else {
        visit(child, owner, in_simple_field || tag === "w:fldSimple");
      }
    }
  };
  visit(root, null, false);

  // Document order, so a run of deleted marks carries its text all the way down.
  for (const p of text.keys()) {
    const following = has_path(p, "w:pPr", "w:rPr", "w:del") ? next_paragraph(p) : null;
    if (following && text.has(following)) {
      text.set(following, text.get(p)! + text.get(following)!);
      text.set(p, "");
    }
  }

  return [...text.values()].flatMap((value) => value.split("\n")).map((l) => l.trim()).filter(Boolean);
}

function push_to(map: Map<string, string[]>, key: string, values: string[]): void {
  map.set(key, [...(map.get(key) ?? []), ...values]);
}

function accepted_lines_by_kind(doc: any): Map<string, string[]> {
  const by_kind = new Map<string, string[]>();
  for (const [part, kind] of iter_document_parts_with_kind(doc)) {
    if (!part.in_deleted_anchor) push_to(by_kind, kind, accepted_lines(partElement(part)));
  }
  return by_kind;
}

/** Each part's accepted projection, grouped by kind. */
function projected_by_kind(doc: any): Map<string, string[]> {
  const { text, structure } = _extractTextFromDoc(doc, true, false, false, true, false) as any;
  const by_kind = new Map<string, string[]>();
  for (const [start, end, kind] of structure.part_ranges as [number, number, string][]) {
    if (end > start) push_to(by_kind, kind, [text.substring(start, end)]);
  }
  return by_kind;
}

/**
 * `projection` without what a text diff cannot express: images, control and
 * cell anchors, list, heading and emphasis markers, cell walls, whitespace.
 */
function expressible_text(projection: string): string {
  return projection
    .replace(_IMAGE_MARKER_RE, "")
    .replace(/\{#[^}]*\}/g, "")
    .replace(/^[-| ]+$/gm, "")
    .replace(/^\s*(?:#+|[*-]|\d+\.)\s+/gm, "")
    .replace(/[\s*_\\|]+/g, "");
}

const unspaced = (line: string): string => line.replace(/\s+/g, "");

/** The first of `lines` with no equal, spacing aside, left among `others`. */
function first_unmatched(lines: string[], others: string[]): string | null {
  const available = new Map<string, number>();
  for (const other of others) {
    const key = unspaced(other);
    available.set(key, (available.get(key) ?? 0) + 1);
  }
  for (const line of lines) {
    const key = unspaced(line);
    const left = available.get(key) ?? 0;
    if (key && left === 0) return line;
    available.set(key, left - 1);
  }
  return null;
}

/** Both texts around the first character where they part ways. */
function contrast(got: string, want: string): string {
  let at = 0;
  while (at < got.length && at < want.length && got[at] === want[at]) at++;
  const start = Math.max(0, at - 30);
  const excerpt = (side: string) => (start > 0 ? "..." : "") + clamp_text(side.slice(start), 70);
  return `it would read '${excerpt(got)}' instead of '${excerpt(want)}'`;
}

/**
 * Why accepting every change in `redline` would not give `modified`, or null
 * when it would. Differences a text diff cannot express and warns about
 * (images, formatting, a header or note part in only one document) are not
 * mismatches. Python twin: find_redline_mismatch in compare.py.
 */
export async function find_redline_mismatch(
  redline: Buffer,
  original: Buffer,
  modified: Buffer,
): Promise<string | null> {
  const docs = [];
  for (const data of [redline, original, modified]) docs.push(await DocumentObject.load(data));
  const [got, before, want] = docs.map(projected_by_kind);
  const [written, base, revised] = docs.map(accepted_lines_by_kind);
  const of = (map: Map<string, string[]>, kind: string) => map.get(kind) ?? [];

  // Otherwise parts of this kind come and go, and the diff has warned that it leaves them out.
  const comparable = (kind: string) => kind === "body" || of(before, kind).length === of(want, kind).length;

  // What the file says. Read first because it names the passage.
  for (const kind of [...new Set([...written.keys(), ...revised.keys()])].sort()) {
    const has = of(written, kind);
    const needs = of(revised, kind);
    let extra: string | null;
    let missing: string | null = null;
    if (comparable(kind)) {
      extra = first_unmatched(has, needs);
      missing = first_unmatched(needs, has);
    } else {
      const known = new Set([...of(base, kind), ...needs].map(unspaced));
      extra = has.find((line) => !known.has(unspaced(line))) ?? null;
    }
    if (extra && missing) return `in the ${kind}, ${contrast(extra, missing)}`;
    if (extra) return `in the ${kind}, it would add '${clamp_text(extra, 80)}'`;
    if (missing) return `in the ${kind}, it would leave out '${clamp_text(missing, 80)}'`;
  }

  // What Adeu reads back, which adds the order of the passages and the fields.
  for (const kind of [...new Set(["body", ...before.keys(), ...want.keys()])].sort()) {
    if (!comparable(kind)) continue;
    const [a, b] = [got, want].map((side) => of(side, kind).map(expressible_text).join(""));
    if (a !== b) return `in the ${kind}, ${contrast(a, b)}`;
  }
  return null;
}

export async function build_redline_comparison(
  original: Buffer,
  modified: Buffer,
  author: string,
  compare_clean = true,
): Promise<RedlineComparison> {
  // Appendix excluded: its generated text is not writable content (QA 2026-07-18 H1).
  const extract = async (buf: Buffer) =>
    _extractTextFromDoc(
      await DocumentObject.load(buf),
      compare_clean,
      false,
      false,
      true,
      false,
    ) as any;
  const { text: t1, structure: s1 } = await extract(original);
  const { text: t2, structure: s2 } = await extract(modified);
  const { edits, warnings } = generate_structured_edits(t1, s1, t2, s2);

  const doc = await DocumentObject.load(original);
  const engine = new RedlineEngine(doc, author, { resolve_numbering: false });
  let applied: number;
  let skipped: number;
  try {
    [applied, skipped] = engine.apply_edits(edits as any);
  } catch (e) {
    if (!(e instanceof BatchValidationError)) throw e;
    throw new ComparisonError(
      "The differences could not be written as tracked changes, so no redline was saved.",
      e.errors,
    );
  }
  if (skipped > 0) {
    throw new ComparisonError(
      `${skipped} of ${edits.length} computed change(s) could not be written as tracked changes, so no ` +
        "redline was saved: a partial redline would show those passages as unchanged.",
      [...engine.skipped_details],
    );
  }
  // The redline is a new document: normalise property-container order the
  // original got wrong, so it does not validate as a new error against the
  // revised version. Ordinary saves stay surgical.
  for (const root of (engine as any)._revision_roots() as Element[]) {
    repair_schema_order(root);
  }
  const data = await doc.save();
  const mismatch = await find_redline_mismatch(data, original, modified);
  if (mismatch) {
    throw new ComparisonError(
      "Accepting every change would not give the modified document, so no redline was saved: " +
        `${mismatch}. Make this change in Word, or compare versions without it.`,
    );
  }
  return {
    data,
    applied,
    warnings: [
      ...warnings,
      ...collect_media_difference_warnings(new Uint8Array(original), new Uint8Array(modified)),
    ],
  };
}
