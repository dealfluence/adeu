import { DocumentObject } from "./docx/bridge.js";
import { Paragraph, Table, Run, DocxEvent } from "./docx/primitives.js";
import { diff_match_patch } from "diff-match-patch";
import { ANCHOR_MARKER_RE, DocumentMapper, TextSpan } from "./mapper.js";
import {
  CommentsManager,
  CommentThreadingError,
  extract_comments_data,
} from "./comments.js";
import {
  ModifyText,
  InsertTableRow,
  DeleteTableRow,
  AcceptChange,
  RejectChange,
  ReplyComment,
  DocumentChange,
  EditComment,
  EditCommentValue,
  comment_entries,
  comment_text,
  describe_invalid_comment,
} from "./models.js";
import { trim_common_context, generate_edits_from_text } from "./diff.js";
import {
  activeAlternateContentBranch,
  findChild,
  findChildren,
  findAllDescendants,
  serializeXml,
  parseXml,
} from "./docx/dom.js";
import { isPartClean, markPartClean } from "./docx/cell-anchor.js";
import { split_structural_appendix, paginate } from "./pagination.js";
import {
  QN_W_TXBXCONTENT,
  is_heading_paragraph,
  is_in_inactive_mc_fallback,
  is_native_heading,
  _get_style_cache,
  get_run_style_markers,
  get_run_text,
  apply_formatting_to_segments,
  sync_alternate_content_fallbacks,
  PAGE_BREAK_TOKEN,
} from "./utils/docx.js";
import { format_ambiguity_error } from "./markup.js";
import {
  PREVIEW_TEXT_CAP,
  REPORT_ECHO_CAP,
  clamp_text,
  normalize_smart_quotes,
  restore_matched_typography,
  truncate_middle,
} from "./utils/text.js";
import {
  RegexTimeoutError,
  compileRegexWithInlineFlags,
  extractInlineRegexFlags,
} from "./utils/safe-regex.js";
import { CORE_VERSION } from "./version.js";
import type { SdtInfo } from "./utils/content-controls.js";
import type { DocumentProtection } from "./utils/protection.js";
import {
  UNPROTECTED,
  isProtectionActive,
  readDocumentProtection,
} from "./utils/protection.js";
import {
  type GateOverrides,
  CHECKBOX_STATES,
  NO_OVERRIDES,
  checkBlockMergeAcrossControl,
  checkBoundControl,
  checkCheckboxEdit,
  checkContentLock,
  checkDeleteLock,
  checkGroupRegion,
  checkPlaceholderTarget,
  checkProtectionBlocksEdit,
  checkProtectionBlocksReview,
  checkUntrackedWrite,
  crossedControlWalls,
  describeControl,
  overridesNote,
  segmentationNote,
} from "./gates.js";
import { collectFields, resolveField, type FieldEntry } from "./fields.js";
import {
  checkboxGlyph,
  clearPlaceholder,
  findBoundStore,
  glyphRun,
  optionIsListed,
  parseCheckboxValue,
  parseIsoDate,
  refuseClass,
  refuseValue,
  renderDate,
  resolveOption,
  sdtContent,
  setCheckboxChecked,
  setDropdownLastValue,
  setFullDate,
  unwrapSdt,
  writeBoundValue,
} from "./utils/field-write.js";

// Ceiling for refusal advisory message characters (~70 approx tokens).
const GUARD_MESSAGE_CAP = 70 * 4;

// Width of the surrounding-document window shown in redline previews.
const PREVIEW_CONTEXT_CHARS = 30;

// --- DOM Mutation Helpers for xmldom ---
function getNextElement(el: Element): Element | null {
  let next = el.nextSibling;
  while (next) {
    if (next.nodeType === 1) return next as Element;
    next = next.nextSibling;
  }
  return null;
}

function getPreviousElement(el: Element): Element | null {
  let prev = el.previousSibling;
  while (prev) {
    if (prev.nodeType === 1) return prev as Element;
    prev = prev.previousSibling;
  }
  return null;
}

function insertAfter(newNode: Node, refNode: Element) {
  if (refNode.parentNode) {
    refNode.parentNode.insertBefore(newNode, refNode.nextSibling);
  }
}

function insertBefore(newNode: Node, refNode: Element) {
  if (refNode.parentNode) {
    refNode.parentNode.insertBefore(newNode, refNode);
  }
}

function insertAtIndex(parent: Element, index: number, child: Node) {
  const children = Array.from(parent.childNodes).filter(
    (n) => n.nodeType === 1,
  );
  if (index >= children.length) {
    parent.appendChild(child);
  } else {
    parent.insertBefore(child, children[index]);
  }
}

function safeCloneEdit(val: any, seen: WeakMap<any, any> = new WeakMap()): any {
  if (val === null || typeof val !== "object") {
    return val;
  }
  if (seen.has(val)) {
    return seen.get(val);
  }
  if (val.nodeType !== undefined || typeof val.cloneNode === "function") {
    return val;
  }
  if (Array.isArray(val)) {
    const copy: any[] = [];
    seen.set(val, copy);
    for (let i = 0; i < val.length; i++) {
      copy.push(safeCloneEdit(val[i], seen));
    }
    return copy;
  }
  const copy: any = {};
  seen.set(val, copy);
  for (const key of Object.keys(val)) {
    copy[key] = safeCloneEdit(val[key], seen);
  }
  return copy;
}

/**
 * Transactional snapshot for batch rollback (docs/PERFORMANCE.md §5.2).
 *
 * The historical implementation deep-cloned EVERY part's DOM up front —
 * on a 45 MB document.xml that is a ~2.7M-element clone paid on every
 * batch, successful or not (the dominant cost of a single-edit batch,
 * measured at ~10 s). Parts that are still "clean" (DOM reconstructible
 * from their pristine load-time XML, modulo deterministic anchor stamps —
 * see cell-anchor.ts markPartClean/isPartClean) skip the clone entirely
 * and are restored by RE-PARSING part.blob, shifting that cost to the
 * rare failure path. Parts dirtied by a prior successful batch in the
 * same engine session (blob stale) still get the deep clone.
 */
function takeSnapshot(doc: any): any {
  const parts = [...doc.pkg.parts];
  const unzipped = { ...doc.pkg.unzipped };
  const rels = new Map<any, Map<string, any>>();
  const elements = new Map<any, Element>();
  const blobRestores = new Set<any>();
  for (const part of parts) {
    rels.set(part, new Map(part.rels));
    if (!part._element) continue;
    const od = part._element.ownerDocument as any;
    if (od && isPartClean(od) && typeof part.blob === "string") {
      blobRestores.add(part);
    } else {
      elements.set(part, part._element.cloneNode(true) as Element);
    }
  }
  return { parts, unzipped, rels, elements, blobRestores };
}

function restoreSnapshot(doc: any, snapshot: any): void {
  doc.pkg.parts = [...snapshot.parts];
  for (const key of Object.keys(doc.pkg.unzipped)) {
    delete doc.pkg.unzipped[key];
  }
  for (const [key, val] of Object.entries(snapshot.unzipped)) {
    doc.pkg.unzipped[key] = val;
  }
  for (const part of snapshot.parts) {
    part.rels = new Map(snapshot.rels.get(part)!);
    if (snapshot.blobRestores && snapshot.blobRestores.has(part)) {
      // Clean at snapshot time: the pristine load-time XML IS the
      // pre-batch state (anchor stamps are re-derived deterministically by
      // the next projection). Fresh parse -> fresh Document; stale element
      // references are invalidated by the mapper/comments-manager rebuilds
      // every restore caller already performs.
      const parsed = parseXml(part.blob);
      markPartClean(parsed);
      part._element = parsed.documentElement;
      continue;
    }
    const originalEl = snapshot.elements.get(part);
    if (originalEl && part._element) {
      const xmlDoc = part._element.ownerDocument;
      if (xmlDoc && xmlDoc.documentElement) {
        xmlDoc.replaceChild(originalEl, xmlDoc.documentElement);
      }
      part._element = originalEl;
    }
  }
}

function stripMatchingHeadingHashes(
  target: string,
  newText: string,
): [string, string] {
  if (!target || !newText) return [target, newText];
  // Only a rewrite of the heading ITSELF may cancel the markers. When the
  // replacement spans several paragraphs the leading "#" belongs to the FIRST
  // of them and the heading being targeted usually reappears at the end
  // ("# SCOPE" -> "# NEW\n\nbody\n\n# SCOPE", i.e. insert a section in front of
  // it). Cancelling the markers there desynchronises the two sides: the shared
  // suffix shrinks from the whole heading to its bare text, so the replacement
  // no longer ends on a paragraph break, the paragraph-preceding insertion path
  // is missed, and the leftover "# " is welded onto the heading's own text
  // ("# NEW SECTIONSCOPE" + an empty "# "). The Python twin has no such
  // pre-processing step at all; this keeps Node's behaviour equal to it here.
  if (newText.includes("\n")) return [target, newText];
  const targetMatch = target.match(/^(#+)\s+/);
  const newMatch = newText.match(/^(#+)\s+/);
  if (targetMatch && newMatch && targetMatch[1] === newMatch[1]) {
    const hashes = targetMatch[1];
    const targetClean = target.substring(hashes.length).trimStart();
    const newClean = newText.substring(hashes.length).trimStart();
    return [targetClean, newClean];
  }
  return [target, newText];
}

// --- Validation ---
/**
 * Parses "- Edit N Failed: reason" / "- Action N Failed: reason" /
 * "- Note: Action N …" prose back into (0-based index, reason) pairs so a
 * failure envelope can blame the caller's own `changes` positions. Prose that
 * names no number is blamed on index 0 rather than dropped — an unattributed
 * failure must still travel. Mirrors
 * python/src/adeu/redline/engine.py _extract_failed_indices (:70-83).
 */
export function extract_failed_indices(errors: string[]): [number, string][] {
  const pattern = /^-\s*(?:Action|Edit|Note: Action)\s+(\d+)\b/i;
  const failed: [number, string][] = [];
  for (const err of errors) {
    const first_line = err ? err.split("\n")[0] : "";
    const m = pattern.exec(first_line);
    if (m) {
      const idx = parseInt(m[1], 10) - 1;
      // Python's split("Failed: ", 1) keeps the remainder intact; JS's limit
      // argument DISCARDS it, so the tail is rejoined explicitly.
      const parts = err.split("Failed: ");
      const reason =
        parts.length > 1 ? parts.slice(1).join("Failed: ").trim() : err.trim();
      failed.push([idx, reason]);
    } else {
      failed.push([0, err.trim()]);
    }
  }
  return failed;
}

export class BatchValidationError extends Error {
  public errors: string[];
  /** (0-based index into the caller's `changes`, reason) for every failure. */
  public failed: [number, string][];
  constructor(errors: string[], failed?: [number, string][]) {
    super("Batch validation failed:\n" + errors.join("\n"));
    this.name = "BatchValidationError";
    this.errors = errors;
    this.failed = failed ?? extract_failed_indices(errors);
  }
}

// Appended to a validation error when earlier edits in the same batch have
// already applied: the failing target may simply be stale under the
// sequential batch contract. Wording mirrors the Python engine exactly.
function sequential_context_hint(applied_so_far: number): string {
  return (
    `\n  Note: ${applied_so_far} earlier edit(s) in this batch validated against ` +
    "the intermediate document state; because this batch failed, it was rolled " +
    "back and nothing was saved. Batches apply sequentially — each edit must " +
    "target the document text as it reads AFTER the preceding edits (e.g. " +
    "target the replacement text an earlier edit introduced, not the original " +
    "wording)."
  );
}

// Characters XML 1.0 cannot represent: C0 controls except tab/newline/CR.
// Word refuses to open a package carrying them, and @xmldom serializes them
// silently, so they must be rejected before they reach the DOM
// (QA 2026-07-17 F11; mirrors Python's clean per-edit error).
const XML_ILLEGAL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f]/g;

export const COMMENTED_CHANGE_GRANULARITIES = ["atomic", "word"] as const;
export type CommentedChangeGranularity = (typeof COMMENTED_CHANGE_GRANULARITIES)[number];

// Projection markers that stand for document STRUCTURE rather than text:
// cross-references `[~2.1~](#_Ref1)`, images `![alt](docx-image:N)` and
// hyperlinks `[label](url)`. Written into a run they become literal text, so an
// edit that keeps them must never send them through a text replacement (see
// RedlineEngine._split_around_kept_markers). Python twin: _STRUCTURAL_MARKER_RE.
const STRUCTURAL_MARKER_RE =
  /\[~[^~\]]+~\]\(#[^)]+\)|!\[[^\]]*\]\(docx-image:[^)]*\)|\[(?!~)[^\]]+\]\([^)]+\)/g;

// Document-level block structure in new_text: a Markdown heading line or a
// pipe table row. Refused in page headers/footers (_header_block_error).
// Non-global so .test() keeps no lastIndex state. Python twins:
// _HEADING_LINE_RE / _TABLE_ROW_RE.
const HEADING_LINE_RE = /^#{1,6} /m;
const TABLE_ROW_RE = /^[ \t]*\|.*\|[ \t]*$/m;

// CC-1e: content-control anchors, open or close, with or without flag words.
/**
 * Drop paragraph marks that BOTH sides of a replacement end with (CC-14).
 *
 * A "\n\n" the target and the replacement share is structural context, not
 * text to rewrite, and must never reach the apply layer: that layer
 * track-deletes a trailing mark inside a target -- a genuine paragraph merge,
 * "A.\n\n" -> "Z.", depends on it -- but does not re-create the one the
 * replacement asks for. The break silently disappears while the batch still
 * reports the edit applied.
 *
 * Trims from the END only, so a caller-pinned start index stays valid. The
 * real merge shape (target ends with a mark, replacement does not) is left
 * alone, as is a shared LEADING mark, which the apply layer handles correctly
 * today.
 */
function trimSharedTrailingParagraphMark(
  target: string,
  next: string,
): [string, string] {
  while (target.endsWith("\n\n") && next.endsWith("\n\n")) {
    target = target.slice(0, -2);
    next = next.slice(0, -2);
  }
  return [target, next];
}

const CC_ANCHOR_RE = /\{#\/?cc:\d+[^}]*\}/g;

// The sanctioned empty-pair fill target (spec-projection.md §3): an open and
// close anchor for the SAME ordinal with nothing between them but an optional
// placeholder bubble.
const CC_EMPTY_PAIR_RE =
  /^\{#cc:(\d+)[^}]*\}(?:\{>>placeholder:[^<]*<<\})?\{#\/cc:\1\}$/;

/**
 * Children of a properties container that the corresponding tracked-change
 * record cannot store, and which must therefore survive rejecting it.
 *
 * w:sectPrChange stores a CT_SectPrBase, and per ECMA-376 that type carries
 * no EG_HdrFtrReferences — header/footer references exist only on the live
 * CT_SectPr. Clearing the container wholesale (correct for w:rPrChange, whose
 * stored child is a complete w:rPr) would delete the section's headers and
 * footers with nothing to restore them from. CT_SectPr also sequences
 * EG_HdrFtrReferences ahead of EG_SectPrContents, so leaving these in place
 * keeps the element order valid once the stored properties are appended.
 */
const PROPS_REVERT_PRESERVED_CHILDREN: Record<string, Set<string>> = {
  "w:sectPr": new Set(["w:headerReference", "w:footerReference"]),
};

/**
 * Revision element tags, in the order the review-action paths consume them.
 * REVISION_NODE_TAGS is the ins/del pair (structural revisions); PPC_TAGS are
 * the format-only change records. Both orders are load-bearing: group_nodes
 * must present insertions before deletions (comment-preservation adjacency,
 * QA round 3 finding 1.1) and the ppc lists are consumed tag-major.
 */
const REVISION_NODE_TAGS = ["w:ins", "w:del"] as const;
const PPC_TAGS = ["w:pPrChange", "w:rPrChange", "w:sectPrChange"] as const;
const ALL_REVISION_TAGS: readonly string[] = [
  ...REVISION_NODE_TAGS,
  ...PPC_TAGS,
];

/** One revision element, with its id read once and its nested ins/del
 *  descendants precomputed for the group closure. */
interface IndexedRevision {
  el: Element;
  id: string | null;
  /** OPC part path holding the element ("word/document.xml",
   *  "word/header1.xml", ...). Revision ids are numbered PER PART, so an id
   *  is only meaningful together with this (issue #114). */
  part: string;
  /** Proper ins/del descendants, matching getElementsByTagName's
   *  self-exclusion. */
  nested: IndexedRevision[];
}

/**
 * Every revision element in every story part (body, headers, footers,
 * footnotes, endnotes), bucketed by tag in document order per part.
 *
 * apply_review_actions used to re-scan the whole document for each of these
 * buckets, ~12 full walks per action (18 getElementsByTagName calls), so a
 * batch cost O(actions x document). One walk now answers all of them.
 *
 * Validity is keyed on every root's owning-document mutation counter AND its
 * identity: the counter catches ordinary edits, and the identity catches a
 * transactional rollback swapping in a freshly parsed document whose counter
 * restarts low enough to collide. Roots are re-derived on every check so an
 * added or removed part invalidates too.
 */
interface RevisionIndex {
  roots: { el: Element; doc: any; inc: number | null }[];
  byTag: Map<string, IndexedRevision[]>;
}

/** Part paths compare and print without the leading "/" some in-memory
 *  parts carry ("/word/header1.xml" from addPart vs "word/header1.xml"
 *  from the zip loader). */
function normalize_part_name(name: string): string {
  return name.startsWith("/") ? name.substring(1) : name;
}

/** Content types of the parts revisions can be authored in and targeted
 *  from — the story parts the mapper projects. Deliberately narrower than
 *  the accept_all/reject_all traversal: a w:ins inside e.g. a comment's
 *  body is resolved by the bulk paths but is not an addressable document
 *  revision (issue #114). */
const STORY_PART_CONTENT_TYPES: readonly string[] = [
  "application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.endnotes+xml",
];

export function describe_illegal_control_chars(text: string): string | null {
  if (!text) return null;
  const found = text.match(XML_ILLEGAL_CHARS_RE);
  if (!found) return null;
  const codes = Array.from(new Set(found.map((c) => `0x${c.charCodeAt(0).toString(16).padStart(2, "0")}`))).sort();
  return codes.join(", ");
}

export function validate_edit_strings(
  edits: any[],
  index_offset: number = 0,
): string[] {
  const errors: string[] = [];

  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i];
    // `set_field` has no target_text - it addresses a control by id rather
    // than by content - but its `value` is written into the document and must
    // clear exactly the same bar as any other inserted string. A value
    // containing `{#cc:3}` or raw CriticMarkup would fabricate anchors and
    // reviewer names as prose (CC-1e), and routing it here is what stops
    // `set_field` becoming a hole in that check.
    const t_text = edit.target_text || "";
    const n_text = edit.new_text ?? edit.value ?? "";

    // VAL-CRIT-8: XML-illegal control characters (QA 2026-07-17 F11). A page
    // break is the exception: it reads as U+000C and is written as w:br.
    const checked_fields: Array<[string, string]> = [
      ["target_text", t_text.replaceAll(PAGE_BREAK_TOKEN, "")],
      ["new_text", n_text.replaceAll(PAGE_BREAK_TOKEN, "")],
    ];
    const comment_problem = describe_invalid_comment(edit.comment);
    if (comment_problem) {
      errors.push(`- Edit ${i + 1 + index_offset} Failed: ${comment_problem}`);
    } else if (Array.isArray(edit.comment)) {
      edit.comment.forEach((entry: EditComment, entry_idx: number) => {
        checked_fields.push([`comment[${entry_idx}].text`, entry.text || ""]);
        if (entry.author) checked_fields.push([`comment[${entry_idx}].author`, entry.author]);
      });
    } else if (edit.comment) {
      checked_fields.push(["comment", edit.comment]);
    }
    (edit.cells || []).forEach((cell: string, cell_idx: number) => {
      checked_fields.push([`cells[${cell_idx}]`, cell || ""]);
    });
    for (const [field_name, field_value] of checked_fields) {
      const described = describe_illegal_control_chars(field_value);
      if (described) {
        errors.push(
          `- Edit ${i + 1 + index_offset} Failed: \`${field_name}\` contains control character(s) ` +
            `(${described}) that cannot be stored in a DOCX. Remove them and re-submit.`,
        );
      }
    }

    if (
      n_text.includes("{++") ||
      n_text.includes("{--") ||
      n_text.includes("{>>") ||
      n_text.includes("{==")
    ) {
      errors.push(
        `- Edit ${i + 1 + index_offset} Failed: Do not manually write CriticMarkup tags ({++, {--, {>>, {==) in \`new_text\`. The engine handles redlining automatically. To add a comment, use the \`comment\` parameter.`,
      );
    }

    if (t_text.includes("[^") || n_text.includes("[^")) {
      const t_fns = (t_text.match(/\[\^(?:fn|en)-[^\]]+\]/g) || []).sort();
      const n_fns = (n_text.match(/\[\^(?:fn|en)-[^\]]+\]/g) || []).sort();
      if (JSON.stringify(t_fns) !== JSON.stringify(n_fns)) {
        if (
          n_fns.length > t_fns.length ||
          n_fns.some(
            (f: string) =>
              n_fns.filter((x: string) => x === f).length >
              t_fns.filter((x: string) => x === f).length,
          )
        ) {
          errors.push(
            `- Edit ${i + 1 + index_offset} Failed: Cannot insert footnote/endnote markers via text replace. Markers like \`[^fn-N]\` are read-only projections. Use Word's References menu.`,
          );
        } else {
          errors.push(
            `- Edit ${i + 1 + index_offset} Failed: Cannot delete footnote/endnote references via text replace. The marker corresponds to a structural XML element.`,
          );
        }
      }
    }

    if (t_text.includes("](") || n_text.includes("](")) {
      const t_links = (t_text.match(/\[(?!~)[^\]]+\]\([^)]+\)/g) || []).sort();
      const n_links = (n_text.match(/\[(?!~)[^\]]+\]\([^)]+\)/g) || []).sort();
      if (t_links.length !== n_links.length) {
        if (n_links.length > t_links.length) {
          errors.push(
            `- Edit ${i + 1 + index_offset} Failed: Cannot insert hyperlinks via text replace. Inserting new hyperlinks is not supported; insert the display text instead (editing the text or URL of an existing link IS supported).`,
          );
        } else {
          errors.push(
            `- Edit ${i + 1 + index_offset} Failed: Cannot delete hyperlinks via text replace. The marker corresponds to a structural XML element.`,
          );
        }
      } else if (
        t_links.length > 1 &&
        JSON.stringify(t_links) !== JSON.stringify(n_links)
      ) {
        errors.push(
          `- Edit ${i + 1 + index_offset} Failed: Can only edit or retarget one hyperlink per text replacement. Please split into multiple edits.`,
        );
      }
    }

    if (t_text.includes("[~") || n_text.includes("[~")) {
      const t_xrefs = t_text.match(/\[~[^~]+~\]\(#[^\)]+\)/g) || [];
      const n_xrefs = n_text.match(/\[~[^~]+~\]\(#[^\)]+\)/g) || [];
      if (t_xrefs.length !== n_xrefs.length) {
        if (n_xrefs.length > t_xrefs.length) {
          errors.push(
            `- Edit ${i + 1 + index_offset} Failed: Cannot insert cross-references via text replace. Markers are read-only projections.`,
          );
        } else {
          errors.push(
            `- Edit ${i + 1 + index_offset} Failed: Cannot delete cross-references via text replace. The marker corresponds to a structural XML element.`,
          );
        }
      } else {
        // Advanced XREF validation simplified for port scope
        if (JSON.stringify(t_xrefs) !== JSON.stringify(n_xrefs)) {
          errors.push(
            `- Edit ${i + 1 + index_offset} Failed: Modifying or retargeting cross-reference markers is disallowed to prevent dependency corruption.`,
          );
        }
      }
    }

    // QA 2026-07-18 M5: image markers are read-only projections of
    // w:drawing elements. They cannot be fabricated, duplicated or removed
    // through text replacement.
    if (t_text.includes("docx-image:") || n_text.includes("docx-image:")) {
      const t_imgs = (t_text.match(/!\[[^\]]*\]\(docx-image:[^)]*\)/g) || []).sort();
      const n_imgs = (n_text.match(/!\[[^\]]*\]\(docx-image:[^)]*\)/g) || []).sort();
      if (JSON.stringify(t_imgs) !== JSON.stringify(n_imgs)) {
        errors.push(
          `- Edit ${i + 1 + index_offset} Failed: image markers (![alt](docx-image:N)) are read-only ` +
            "projections of embedded images. They cannot be inserted, altered, or removed " +
            "via text replacement — edit the text around the image instead.",
        );
      }
    }

    if (t_text.includes("{#") || n_text.includes("{#")) {
      const t_anchors = t_text.match(/\{#[^\}]+\}/g) || [];
      const n_anchors = n_text.match(/\{#[^\}]+\}/g) || [];
      for (const a of n_anchors) {
        if (
          n_anchors.filter((x: string) => x === a).length >
          t_anchors.filter((x: string) => x === a).length
        ) {
          errors.push(
            `- Edit ${i + 1 + index_offset} Failed: Cannot modify or insert internal anchor markers (\`{#...}\`). These represent structural XML bookmarks.`,
          );
          break;
        }
      }
    }

    // CC-1e / A1.7: content-control anchors are structural in BOTH
    // directions. The VAL-OBS-9 loop above only counts anchors that GAINED
    // copies, so it catches fabrication and rewriting but not deletion: a
    // target covering `{#/cc:3}` whose new_text omits it passed cleanly and
    // silently unbalanced the pair in the projection.
    //
    // Scoped to `cc` anchors rather than made symmetric for every `{#...}`
    // token, because two anchor classes are deliberate TARGETING surfaces that
    // a symmetric rule would break: `{#cell:paraId}` empty-cell writes and the
    // empty pair below.
    if ((t_text.includes("{#") && t_text.includes("cc:")) || n_text.includes("cc:")) {
      // ORDERED, unlike the footnote/image checks above, which compare
      // multisets. A multiset lets `{#cc:3}A{#/cc:3}` become
      // `{#/cc:3}A{#cc:3}` — same tokens, inverted pair. Text replacement
      // cannot move an sdt wrapper anyway, so reordering controls is never a
      // legitimate edit and order is the honest invariant.
      const t_cc = t_text.match(CC_ANCHOR_RE) || [];
      const n_cc = n_text.match(CC_ANCHOR_RE) || [];
      // Sanctioned edit surface #1 (spec-projection.md §3): the empty pair is
      // deliberately matchable and is the text-first fill. The anchors are not
      // being deleted there — the wrapper survives and only the control's
      // CONTENT changes — so the fill must stay legal for CC-4/CC-5 to route
      // through set_field semantics.
      const fills_empty_pair = CC_EMPTY_PAIR_RE.test(t_text.trim());
      if (
        !fills_empty_pair &&
        (t_cc.length !== n_cc.length || t_cc.some((v: string, k: number) => v !== n_cc[k]))
      ) {
        errors.push(
          `- Edit ${i + 1 + index_offset} Failed: Cannot insert, alter, or remove content-control anchor markers (\`{#cc:N}\` / \`{#/cc:N}\`). They are read-only projections of the control's structure, not text. Edit the content BETWEEN the anchors, keeping both tokens in \`new_text\` exactly as they appear.`,
        );
      }
    }

    if (edit.type === "modify" && n_text) {
      const lines = n_text.split(/[\r\n]+/);
      for (const line of lines) {
        const stripped = line.trimStart();
        if (stripped.startsWith("#######")) {
          const level = stripped.length - stripped.replace(/^#+/, "").length;
          if (
            stripped.substring(level).startsWith(" ") ||
            stripped.substring(level) === ""
          ) {
            errors.push(
              `- Edit ${i + 1 + index_offset} Failed: Heading level ${level} is not supported (maximum is 6).`,
            );
            break;
          }
        }
      }
    }

    if (
      t_text.includes("READONLY_BOUNDARY_START") ||
      n_text.includes("READONLY_BOUNDARY_START") ||
      t_text.includes("# Document Structure (Read-Only)") ||
      n_text.includes("# Document Structure (Read-Only)") ||
      t_text.includes("Document Structure (Read-Only)") ||
      n_text.includes("Document Structure (Read-Only)")
    ) {
      errors.push(
        `- Edit ${i + 1 + index_offset} Failed: Modification targets the read-only boundary (Structural Appendix). This section cannot be edited.`,
      );
    }
  }

  return errors;
}

// --- Engine ---
export class RedlineEngine {
  public doc: DocumentObject;
  public author: string;
  public timestamp: string;
  public current_id: number;
  public mapper: DocumentMapper;
  /** Anchor pairs as offsets into mapper.full_text; invalidated with it. */
  private _cc_anchor_pairs: Array<[number, number, number]> | null = null;
  /** (projection text, ledger rows) - see _field_entries. */
  private _field_entries_cache: [string, FieldEntry[]] | null = null;
  public comments_manager: CommentsManager;
  public clean_mapper: DocumentMapper | null = null;
  public original_mapper: DocumentMapper | null = null;
  public skipped_details: string[] = [];
  /** CC-4 per-batch override opt-outs (spec-gates §1); all default false. */
  public gate_overrides: GateOverrides = NO_OVERRIDES;
  /** Protection state, read once at load (spec-gates §3). */
  public protection: DocumentProtection = UNPROTECTED;
  /** Controls whose locks an override actually bypassed, for the report
   *  disclosure (spec-gates §5). Reset per batch. */
  public _overridden_controls: SdtInfo[] = [];
  /** Comment removals accept_all_revisions actually performed, attributed to
   *  their authors ("Com:1 (by Sarah Chen)") — see B2 in
   *  BUG_comment_threading_anchoring_and_typography.md. */
  public removed_comment_notes: string[] = [];
  /**
   * Whether the LAST batch that was rejected provably left the document as it
   * was (see _verify_rollback). A caller that reuses this engine's DOM after a
   * rejection — the MCP hot-DOM slot pins it back for the retry that usually
   * follows — MUST check this: `false` means the in-memory document no longer
   * matches the file it was loaded from, and reusing it compounds the damage
   * (BUG 2026-08-12: one comment collected three identical replies that way).
   */
  public rollback_verified: boolean = true;
  public id_discovery_hint: string | null;
  public markup_mode: "track_changes" | "manual" = "track_changes";
  public resolve_numbering: boolean = true;
  // "atomic": a commented modify is ONE tracked change wrapped by its comment
  // (see _word_diff_sub_edits). "word": it fans out word by word like an
  // uncommented modify, and its comment spans the first fragment to the last.
  // Python twin: RedlineEngine.__init__.
  public commented_change_granularity: CommentedChangeGranularity = "atomic";
  private _in_process_batch: boolean = false;
  /** Revision-element index for the review-action paths; self-invalidating on
   *  the document's mutation counter (see _getRevisionIndex). */
  private _revisionIndex: RevisionIndex | null = null;

  constructor(
    doc: DocumentObject,
    author: string = "Adeu AI (TS)",
    opts?: {
      id_discovery_hint?: string;
      ignore_control_locks?: boolean;
      ignore_document_protection?: boolean;
      allow_untracked_writes?: boolean;
      timestamp?: string | Date;
      markup_mode?: "track_changes" | "manual";
      resolve_numbering?: boolean;
      commented_change_granularity?: CommentedChangeGranularity;
    },
  ) {
    const granularity = opts?.commented_change_granularity ?? "atomic";
    if (!COMMENTED_CHANGE_GRANULARITIES.includes(granularity)) {
      throw new Error(
        `commented_change_granularity must be one of ${COMMENTED_CHANGE_GRANULARITIES.join(", ")}, got ${JSON.stringify(granularity)}`,
      );
    }
    this.commented_change_granularity = granularity;
    this.doc = doc;
    this.author = author;
    this.id_discovery_hint = opts?.id_discovery_hint ?? null;
    this.markup_mode =
      opts?.markup_mode === "manual" ? "manual" : "track_changes";
    this.resolve_numbering = opts?.resolve_numbering ?? true;
    // CC-4 write-gate overrides. Constructor options rather than
    // process_batch arguments because the gates run in three places —
    // validate_edits, the resolver and the apply-path backstop — and only the
    // first takes batch arguments today. Python twin: RedlineEngine.__init__.
    this.gate_overrides = {
      ignore_control_locks: opts?.ignore_control_locks ?? false,
      ignore_document_protection: opts?.ignore_document_protection ?? false,
      allow_untracked_writes: opts?.allow_untracked_writes ?? false,
    };
    // Read once at load (spec-gates §3), not per gate: it lives in
    // word/settings.xml, which nothing else in a batch touches, and the
    // gates, the projection banner and the fields ledger must all report the
    // same state.
    this.protection = readDocumentProtection(doc);
    if (opts?.timestamp instanceof Date) {
      this.timestamp = opts.timestamp.toISOString().replace(/\.\d{3}Z$/, "Z");
    } else if (typeof opts?.timestamp === "string") {
      this.timestamp = opts.timestamp;
    } else {
      this.timestamp = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    }

    const w16du_ns =
      "http://schemas.microsoft.com/office/word/2023/wordml/word16du";
    for (const part of this.doc.pkg.parts) {
      if (part === this.doc.part) {
        if (!part._element.hasAttribute("xmlns:w16du")) {
          // Deterministic engine artifact, like the cell-anchor stamps:
          // every ctor re-adds it and save() lazily injects it wherever
          // "w16du:" appears — so it must not mark the 45MB main part
          // dirty for the lazy snapshot (it would force the full-body
          // deep clone back on every batch).
          const od = part._element.ownerDocument as any;
          const wasClean = isPartClean(od);
          part._element.setAttribute("xmlns:w16du", w16du_ns);
          if (wasClean) markPartClean(od);
        }
      }
    }

    this.current_id = this._scan_existing_ids();
    this.mapper = new DocumentMapper(this.doc, false, false, this.resolve_numbering);
    // Offsets into mapper.full_text; rebuilt whenever the mapper is.
    this._cc_anchor_pairs = null;
    this._field_entries_cache = null;
    this.comments_manager = new CommentsManager(this.doc);
  }

  /**
   * Return a hint when a short, single-token anchor contains punctuation that
   * can split awkwardly, else null.
   *
   * Surface this ONLY for edits that actually failed to match/apply. On a
   * successful edit the batch report already carries the redline preview, so
   * emitting this would be a false positive: the punctuation (dates,
   * `[_name_]` placeholders, `____` blanks) is frequently the literal target
   * and the edit succeeds despite it. Mirrors the Python engine.
   */
  private _check_punctuation_warning(target_text: string): string | null {
    if (!target_text) return null;
    if (target_text.length > 20 || target_text.includes(" ")) return null;
    if (target_text.includes("_") || target_text.includes("-")) {
      return `Warning: target_text '${target_text}' contains tokenization-splitting punctuation ('_' or '-'). This can trigger mid-word splits in the diff engine. Consider using a longer plain-prose anchor.`;
    }
    return null;
  }

  /**
   * Build a single (unfragmented) sub-edit for a commented change.
   *
   * Shared prefix/suffix are still trimmed (word-boundary aware) so the redline
   * stays minimal at the edges, but the changed middle is emitted as ONE tracked
   * change rather than fanned out per word. The comment then anchors around the
   * whole span. See _word_diff_sub_edits for why a commented change must not be
   * split.
   */
  private _single_commented_sub_edit(
    target_str: string,
    new_str: string,
    base_offset: number,
    comment: string,
    is_table: boolean,
    active_mapper: any,
  ): any[] {
    let final_target: string;
    let final_new: string;
    let start: number;
    let op: string;

    if (target_str === new_str) {
      // A pure comment anchor (no textual change) has nothing to trim to;
      // trimming identical strings would collapse the span to zero length and
      // the COMMENT_ONLY apply path would find no runs to attach to. Keep the
      // whole span as the anchor.
      final_target = target_str;
      final_new = new_str;
      start = base_offset;
      op = "COMMENT_ONLY";
    } else {
      const [prefix_len, suffix_len] = trim_common_context(target_str, new_str);
      final_target = target_str.slice(prefix_len, target_str.length - suffix_len);
      final_new = new_str.slice(prefix_len, new_str.length - suffix_len);
      start = base_offset + prefix_len;

      // CC-14: see trimSharedTrailingParagraphMark. trim_common_context is
      // word-boundary aware and will not trim across "\n\n", so a commented
      // change like "A.\n\n" -> "Z.\n\nY.\n\n" arrives here whole.
      [final_target, final_new] = trimSharedTrailingParagraphMark(
        final_target,
        final_new,
      );

      if (!final_target && final_new) {
        op = "INSERTION";
      } else if (final_target && !final_new) {
        op = "DELETION";
      } else {
        op = "MODIFICATION";
      }
    }

    const sub_edit: any = {
      type: "modify",
      target_text: final_target,
      new_text: final_new,
      comment,
    };
    sub_edit._resolved_start_idx = start;
    sub_edit._match_start_index = start;
    sub_edit._active_mapper_ref = active_mapper;
    sub_edit._internal_op = op;
    if (is_table) {
      sub_edit._is_table_edit = true;
    }
    return [sub_edit];
  }

  /**
   * Refuses an edit that ADDS a heading or a Markdown table to a page header
   * or footer. Agents anchor "add a summary at the top of the document" on the
   * first text they read, which is often the header: final-2's indenture runs
   * wrote a heading and a deviations table into word/header1.xml, so it
   * repeated on every page. Wording changes and plain extra lines in a header
   * stay allowed (letterheads legitimately have several). Python twin.
   */
  private _header_block_error(
    edit_number: number,
    mapper: DocumentMapper,
    part_index: number,
    final_target: string,
    final_new: string,
  ): string | null {
    const kind = mapper.part_kind_of(part_index);
    if (kind !== "header" && kind !== "footer") return null;
    const adds = (re: RegExp) => re.test(final_new) && !re.test(final_target);
    if (!adds(HEADING_LINE_RE) && !adds(TABLE_ROW_RE)) return null;
    const name = mapper.part_names[part_index] || "";
    const where = `page ${kind}` + (name ? ` (${name})` : "");
    const [edge, end_word] = kind === "header" ? ["first", "start"] : ["last", "end"];
    const anchor = mapper.body_edge_line(kind === "footer");
    let hint = anchor ? `: '${anchor}'` : "";
    const count = anchor ? mapper.full_text.split(anchor).length - 1 : 0;
    if (count > 1) {
      // Following the hint must not walk into the ambiguity guard.
      hint +=
        kind === "header"
          ? ` (it appears ${count} times: pass match_mode="first")`
          : ` (it appears ${count} times: include the paragraph before it so the target is unique)`;
    }
    return (
      `- Edit ${edit_number} Failed: target_text is in the ${where}, which repeats on every page; ` +
      `headings and tables cannot be added there. To add content at the ${end_word} of the document, ` +
      `target the ${edge} body paragraph instead${hint}. Wording changes inside the ${kind} are still allowed.`
    );
  }

  /**
   * The target a failure message names: the CALLER's edit, never an internal
   * sub-edit. A word-diff fragment such as `**` means nothing to the agent
   * that wrote "in accordance with Section 6(e) …" (Python twin).
   */
  private _report_target(edit: any): string {
    const parent = edit._parent_edit_ref;
    let display_text: string;
    if (parent && (parent.target_text || "").trim()) {
      display_text = parent.target_text;
    } else {
      display_text = edit.target_text || "insertion";
      if (!display_text.trim() && edit._original_target_text) {
        display_text = edit._original_target_text;
      }
    }
    return display_text.trim().substring(0, 40) || "insertion";
  }

  private _word_diff_sub_edits(
    target_str: string,
    new_str: string,
    base_offset: number,
    parent_comment: string | null = null,
    is_table: boolean = false,
    active_mapper: any = null,
  ): any[] {
    // A modify that carries a comment must stay ONE contiguous tracked change
    // so its comment anchor wraps the whole logical edit. Word-level fan-out
    // would split it into several Chg pairs and attach the comment to only one
    // fragment; rejecting THAT fragment then silently destroys the comment (and
    // any reply thread) while the other fragments — and the batch's "1 applied"
    // report — give no hint the annotation is gone (QA 2026-07-22 bug #1). Emit
    // a single sub-edit over the minimal word-boundary-trimmed changed span so a
    // commented change is atomic: rejecting it reverts the entire edit, with no
    // orphaned "other half".
    const word_mode =
      parent_comment !== null && parent_comment !== undefined && this.commented_change_granularity === "word";
    if (parent_comment !== null && parent_comment !== undefined && !word_mode) {
      return this._single_commented_sub_edit(
        target_str,
        new_str,
        base_offset,
        parent_comment,
        is_table,
        active_mapper,
      );
    }

    let raw_sub_edits: any[] = [];
    try {
      raw_sub_edits = generate_edits_from_text(target_str, new_str);
    } catch (e) {
      console.error("generate_edits_from_text failed, falling back to wholesale edit", e);
      raw_sub_edits = [];
    }

    // Hunks made purely of style markers are projection artifacts, never
    // user intent: they arise when a PLAIN target fuzzy-matched styled
    // document text ("Net 90 Days" against "**Net 90 Days**"), and the
    // resulting `**`-deletion sub-edits target virtual spans that can never
    // apply — phantom skips while the formatting silently stays (QA
    // 2026-07-19 F-02 sibling). Edits that DO declare markers never reach
    // this word-diff path (they resolve as whole-span markdown proxies).
    const _marker_only = (text: string): boolean => {
      const stripped = text.trim();
      return stripped.length > 0 && /^[*_]+$/.test(stripped);
    };
    raw_sub_edits = raw_sub_edits.filter(
      (e: any) =>
        !(
          (!e.target_text || _marker_only(e.target_text)) &&
          (!e.new_text || _marker_only(e.new_text)) &&
          (e.target_text || e.new_text)
        ),
    );
    // A hunk whose TARGET is only style markers but whose replacement is real
    // text is an insertion beside a styled run: dmp pairs the new words with
    // the adjacent marker (`**` -> ", as supplemented ..." when a clause is
    // appended after a bold run). Markers are zero-width virtual spans, so a
    // modification over one has no runs to replace: this engine failed the
    // batch and Python dropped the text while reporting success. Insert at
    // the hunk's start instead; the inserted run's formatting then follows
    // the ordinary insertion style-source rules. Python twin.
    for (const e of raw_sub_edits) {
      if (e.target_text && _marker_only(e.target_text) && e.new_text && !_marker_only(e.new_text)) {
        e.target_text = "";
      }
    }

    if (!raw_sub_edits || raw_sub_edits.length === 0) {
      // A pure comment anchor mints no revision for a group comment to find, so
      // it keeps its comment; any other fallback joins the group so a
      // multi-paragraph edit still ends up with exactly one comment. Python twin.
      const joins_group = word_mode && target_str !== new_str;
      const fallback_edit: any = {
        type: "modify",
        target_text: target_str,
        new_text: new_str,
        comment: joins_group ? null : parent_comment,
      };
      if (joins_group) fallback_edit._group_comment = parent_comment;
      fallback_edit._resolved_start_idx = base_offset;
      fallback_edit._match_start_index = base_offset;
      fallback_edit._active_mapper_ref = active_mapper;
      if (is_table) {
        fallback_edit._is_table_edit = true;
      }
      if (target_str === new_str) {
        fallback_edit._internal_op = "COMMENT_ONLY";
      } else if (!target_str && new_str) {
        fallback_edit._internal_op = "INSERTION";
      } else if (target_str && !new_str) {
        fallback_edit._internal_op = "DELETION";
      } else if (target_str && new_str) {
        fallback_edit._internal_op = "MODIFICATION";
      } else {
        fallback_edit._internal_op = "COMMENT_ONLY";
      }
      return [fallback_edit];
    }

    const sub_edits: any[] = [];
    let comment_assigned = false;
    for (const raw_edit of raw_sub_edits) {
      const sub_start = base_offset + (raw_edit._match_start_index || 0);
      const should_attach_comment = (parent_comment !== null) && !comment_assigned && !word_mode;
      if (should_attach_comment) {
        comment_assigned = true;
      }

      const sub_edit: any = {
        type: "modify",
        target_text: raw_edit.target_text,
        new_text: raw_edit.new_text,
        comment: should_attach_comment ? parent_comment : null,
      };
      if (word_mode) {
        // Attached once per group after the sweep, spanning every fragment
        // (_attach_group_comments), so rejecting one fragment cannot take the
        // comment's whole anchor with it.
        sub_edit._group_comment = parent_comment;
      }
      sub_edit._resolved_start_idx = sub_start;
      sub_edit._match_start_index = sub_start;
      sub_edit._active_mapper_ref = active_mapper;
      if (is_table) {
        sub_edit._is_table_edit = true;
      }

      const t_val = raw_edit.target_text;
      const n_val = raw_edit.new_text;
      if (!t_val && n_val) {
        sub_edit._internal_op = "INSERTION";
      } else if (t_val && !n_val) {
        sub_edit._internal_op = "DELETION";
      } else if (t_val && n_val) {
        sub_edit._internal_op = "MODIFICATION";
      } else {
        sub_edit._internal_op = "COMMENT_ONLY";
      }

      sub_edits.push(sub_edit);
    }

    return sub_edits;
  }
  /**
   * Best-effort "did you mean" hint for a failed target. The common loop trap
   * (observed in the field) is an anchored regex like `^\( x \)$` against a
   * mid-document string: ^/$ bind to the whole full_text, so it never matches
   * even though the literal `( x )` is present. We strip regex anchoring/escapes
   * and probe full_text for a literal occurrence; if found, we tell the model
   * the exact literal that WOULD match so it drops the anchors instead of
   * escalating the regex further.
   */
  private _nearest_match_hint(
    target_text: string | undefined,
    is_regex: boolean,
  ): string {
    if (!target_text) return "";
    let probe = target_text;
    if (is_regex) {
      // Strip leading/trailing anchors and surrounding \s* the model tends to add.
      probe = probe.replace(/^\^/, "").replace(/\$$/, "");
      probe = probe.replace(/^\\s\*/, "").replace(/\\s\*$/, "");
      // Unescape the common literal escapes so "\( x \)" -> "( x )".
      probe = probe.replace(/\\([.^$*+?()[\]{}|\\/])/g, "$1");
    }
    probe = probe.trim();
    if (!probe || probe === target_text) {
      // No anchors to strip, or nothing changed: nothing useful to suggest.
      if (!is_regex) return "";
    }
    const idx = this.mapper.full_text.indexOf(probe);
    if (idx !== -1) {
      const ctx_start = Math.max(0, idx - 15);
      const ctx_end = Math.min(
        this.mapper.full_text.length,
        idx + probe.length + 15,
      );
      const ctx = this.mapper.full_text
        .substring(ctx_start, ctx_end)
        .replace(/\n/g, " ");
      return (
        `\n  Did you mean the literal "${probe}"? It appears in the document` +
        ` (…${ctx}…). If you used a regex, drop the ^/$ anchors — they match` +
        ` the start/end of the entire document, not a line.`
      );
    }
    return "";
  }
  // CriticMarkup wrapper pairs used when tidying preview context windows.
  private static readonly _PREVIEW_WRAPPER_PAIRS: [string, string][] = [
    ["{--", "--}"],
    ["{++", "++}"],
    ["{==", "==}"],
    ["{>>", "<<}"],
  ];

  /**
   * Makes a fixed-width slice of the raw-view projection presentable: drops
   * complete {>>...<<} meta blocks (annotations of pre-existing changes, not
   * part of this edit) and any wrapper fragments the window boundary chopped
   * in half. Without this, previews leak internal scaffolding like
   * "[Chg:5 delete]" (QA H1). Mirrors the Python engine.
   */
  private static _tidy_preview_context(
    snippet: string,
    side: "before" | "after",
  ): string {
    snippet = snippet.replace(/\{>>[\s\S]*?<<\}/g, "");

    for (const [open_tok, close_tok] of RedlineEngine._PREVIEW_WRAPPER_PAIRS) {
      if (side === "before") {
        // Cut through the last closer whose opener lies left of the window.
        let depth = 0;
        let cut = 0;
        let i = 0;
        while (i < snippet.length) {
          if (snippet.startsWith(open_tok, i)) {
            depth += 1;
            i += open_tok.length;
          } else if (snippet.startsWith(close_tok, i)) {
            if (depth === 0) cut = i + close_tok.length;
            else depth -= 1;
            i += close_tok.length;
          } else {
            i += 1;
          }
        }
        snippet = snippet.substring(cut);
      } else {
        // Cut from the first opener whose closer lies right of the window.
        const opens: number[] = [];
        let i = 0;
        while (i < snippet.length) {
          if (snippet.startsWith(open_tok, i)) {
            opens.push(i);
            i += open_tok.length;
          } else if (snippet.startsWith(close_tok, i)) {
            if (opens.length > 0) opens.pop();
            i += close_tok.length;
          } else {
            i += 1;
          }
        }
        if (opens.length > 0) snippet = snippet.substring(0, opens[0]);
      }
    }

    // 1-2 char remnants of a 3-char wrapper token chopped by the window edge.
    if (side === "before") {
      snippet = snippet.replace(/^[-+=<>]{0,2}\}/, "");
    } else {
      snippet = snippet.replace(/\{[-+=<>]{0,2}$/, "");
    }
    return snippet;
  }

  /**
   * Snapshots the document text around a resolved edit BEFORE anything is
   * applied. Previews rendered after the batch mutates the DOM cannot slice
   * full_text at the stored offsets: applied edits shift offsets and inject
   * tracked-change markup, garbling previews with unrelated edits and
   * internal scaffolding (QA H1).
   */
  private _capture_preview_context(edit: any): void {
    if (edit.type !== "modify") return;
    const start_idx = edit._resolved_start_idx;
    if (start_idx === undefined || start_idx === null) return;
    const active_mapper = edit._active_mapper_ref || this.mapper;
    const full_text = active_mapper.full_text;
    if (!full_text) return;
    const length = (edit.target_text || "").length;
    const before = full_text.substring(
      Math.max(0, start_idx - PREVIEW_CONTEXT_CHARS),
      start_idx,
    );
    const after = full_text.substring(
      start_idx + length,
      start_idx + length + PREVIEW_CONTEXT_CHARS,
    );
    edit._preview_context = [
      RedlineEngine._tidy_preview_context(before, "before"),
      RedlineEngine._tidy_preview_context(after, "after"),
    ];
  }

  /**
   * Like _capture_preview_context, but snapshots the context around the
   * ORIGINAL edit's full matched span (stashed by _pre_resolve_heuristic_edit),
   * so the report preview can present the complete logical change of a
   * compound modification instead of its first sub-edit.
   */
  private _capture_parent_preview_context(parent: any): void {
    if (!parent || parent.type !== "modify") return;
    if (parent._preview_context || !parent._preview_span) return;
    const [start_idx, match_len] = parent._preview_span;
    const active_mapper = parent._preview_mapper_ref || this.mapper;
    const full_text = active_mapper.full_text;
    if (!full_text) return;
    const before = full_text.substring(
      Math.max(0, start_idx - PREVIEW_CONTEXT_CHARS),
      start_idx,
    );
    const after = full_text.substring(
      start_idx + match_len,
      start_idx + match_len + PREVIEW_CONTEXT_CHARS,
    );
    parent._preview_context = [
      RedlineEngine._tidy_preview_context(before, "before"),
      RedlineEngine._tidy_preview_context(after, "after"),
    ];
  }

  /**
   * Renders the preview from the edit's full matched span. The common
   * prefix/suffix between matched and replacement text is moved into the
   * surrounding context so the {--...--}{++...++} block shows the minimal
   * complete change.
   */
  private _build_full_match_preview(edit: any): [string | null, string | null] {
    let [context_before, context_after] = edit._preview_context as [
      string,
      string,
    ];
    let matched: string = edit._preview_matched_text || "";
    let new_text: string =
      edit._preview_new_text !== undefined && edit._preview_new_text !== null
        ? edit._preview_new_text
        : edit.new_text || "";

    // Heading markdown prefixes are projection artifacts, not literal
    // document text — keep them out of the {--...--}/{++...++} body.
    const [matched_clean, matched_style] = this._parse_markdown_style(matched);
    const [new_clean, new_style] = this._parse_markdown_style(new_text);
    if (matched_style && matched_style.startsWith("Heading")) {
      context_before = context_before + matched.substring(0, matched.length - matched_clean.length);
      matched = matched_clean;
    }
    if (new_style && new_style.startsWith("Heading")) {
      new_text = new_clean;
    }

    const [prefix_len, suffix_len] = trim_common_context(matched, new_text);
    let display_target = matched.substring(
      prefix_len,
      matched.length - suffix_len,
    );
    let display_new = new_text.substring(
      prefix_len,
      new_text.length - suffix_len,
    );
    context_before = context_before + matched.substring(0, prefix_len);
    if (suffix_len) {
      context_after = matched.substring(matched.length - suffix_len) + context_after;
    }

    display_target = truncate_middle(display_target, PREVIEW_TEXT_CAP);
    display_new = truncate_middle(display_new, PREVIEW_TEXT_CAP);
    let critic_markup: string;
    if (!display_target && !display_new) {
      // Comment-only edit (text unchanged): highlight the anchor instead of
      // rendering an empty change.
      const anchor = truncate_middle(matched, PREVIEW_TEXT_CAP);
      const body = anchor ? `{==${anchor}==}` : "";
      critic_markup = `${context_before.substring(0, context_before.length - matched.length)}${body}${context_after}`;
    } else {
      const deletion = display_target ? `{--${display_target}--}` : "";
      const insertion = display_new ? `{++${display_new}++}` : "";
      critic_markup = `${context_before}${deletion}${insertion}${context_after}`;
    }

    let clean_text = critic_markup;
    clean_text = clean_text.replace(/\{>>[\s\S]*?<<\}/g, "");
    clean_text = clean_text.replace(/\{--[\s\S]*?--\}/g, "");
    clean_text = clean_text.replace(/\{\+\+([\s\S]*?)\+\+\}/g, "$1");
    return [critic_markup, clean_text];
  }

  /**
   * The "new text" a batch report should show for an edit. InsertTableRow has
   * no new_text field — surface its cell contents rather than a misleading
   * empty string (QA M4).
   */
  private static _report_new_text(edit: any): string {
    if (edit && edit.type === "insert_row" && Array.isArray(edit.cells)) {
      return edit.cells.join(" | ");
    }
    return (edit && edit.new_text) || "";
  }

  /**
   * Primary preview path (QA 2026-07-23 F6/F21b): slices the document's
   * ACTUAL post-apply projection instead of synthesizing
   * {--target--}{++new++} from the edit's inputs. The edit's revisions are
   * located through the ids it minted (all occurrences of a match_mode="all"
   * fan-out), the covering windows (±PREVIEW_CONTEXT_CHARS, merged when they
   * touch) are cut from the RAW projection, and the clean preview is the
   * accepted-state rendering of those same windows. This is what makes
   * previews faithful: every occurrence is visible, OTHER pending changes
   * keep their CriticMarkup instead of reading as silently accepted, markup
   * never nests, and an empty resolved target can no longer fabricate a
   * "{----}" token. {>>…<<} meta bubbles are stripped to keep previews
   * compact. Returns null when the edit's spans cannot be located (e.g. a
   * pure restyle with no run-level revision) — callers fall back to the
   * synthetic preview.
   */
  private _build_postapply_previews(
    edit: any,
  ): [string, string] | null {
    const ids = new Set<string>(
      (edit._minted_change_ids || []).map((x: any) => String(x)),
    );
    const cids = new Set<string>(
      (edit._minted_comment_ids || []).map((x: any) => String(x)),
    );
    if (ids.size === 0 && cids.size === 0) return null;

    const mapper = this.mapper;
    if (!mapper.full_text) mapper["_build_map"]();
    const full_text = mapper.full_text;
    if (!full_text) return null;

    const hit_ranges: [number, number][] = [];
    for (const s of mapper.spans) {
      const hit =
        (s.ins_id && ids.has(String(s.ins_id))) ||
        (s.del_id && ids.has(String(s.del_id))) ||
        (cids.size > 0 &&
          s.comment_ids &&
          s.comment_ids.some((c) => cids.has(String(c))));
      if (hit) hit_ranges.push([s.start, s.end]);
    }
    if (hit_ranges.length === 0) return null;

    // Strip complete {>>…<<} meta bubbles BEFORE computing the windows:
    // bubbles are projection scaffolding, and their length must neither
    // fragment adjacent occurrences into separate windows (F6.1) nor eat
    // the context budget in front of a change (F6.2 — the pending markup
    // the window exists to show sat just beyond a bubble).
    const bubble_re = /\{>>[\s\S]*?<<\}/g;
    const cuts: [number, number][] = [];
    let bubble_match: RegExpExecArray | null;
    while ((bubble_match = bubble_re.exec(full_text)) !== null) {
      cuts.push([
        bubble_match.index,
        bubble_match.index + bubble_match[0].length,
      ]);
    }
    let visible_text = full_text;
    let to_visible = (pos: number) => pos;
    if (cuts.length > 0) {
      const pieces: string[] = [];
      let prev = 0;
      for (const [c_start, c_end] of cuts) {
        pieces.push(full_text.substring(prev, c_start));
        prev = c_end;
      }
      pieces.push(full_text.substring(prev));
      visible_text = pieces.join("");
      to_visible = (pos: number) => {
        let removed = 0;
        for (const [c_start, c_end] of cuts) {
          if (pos >= c_end) removed += c_end - c_start;
          else if (pos > c_start) {
            removed += pos - c_start;
            break;
          } else break;
        }
        return pos - removed;
      };
    }

    hit_ranges.sort((a, b) => a[0] - b[0]);
    const windows: [number, number][] = [];
    for (const [r_start, r_end] of hit_ranges) {
      const v_start = to_visible(r_start);
      const v_end = to_visible(r_end);
      const w_start = Math.max(0, v_start - PREVIEW_CONTEXT_CHARS);
      const w_end = Math.min(
        visible_text.length,
        v_end + PREVIEW_CONTEXT_CHARS,
      );
      const last = windows.length > 0 ? windows[windows.length - 1] : null;
      if (last && w_start <= last[1]) {
        last[1] = Math.max(last[1], w_end);
      } else {
        windows.push([w_start, w_end]);
      }
    }

    const parts: string[] = [];
    for (const [w_start, w_end] of windows) {
      let w = visible_text.substring(w_start, w_end);
      w = RedlineEngine._tidy_preview_context(w, "before");
      w = RedlineEngine._tidy_preview_context(w, "after");
      parts.push(w);
    }
    const critic_raw = parts.join("\n…\n");

    let clean = critic_raw;
    clean = clean.replace(/\{>>[\s\S]*?<<\}/g, "");
    clean = clean.replace(/\{--[\s\S]*?--\}/g, "");
    clean = clean.replace(/\{\+\+([\s\S]*?)\+\+\}/g, "$1");
    clean = clean.replace(/\{==([\s\S]*?)==\}/g, "$1");

    // Previews flow into LLM context windows: bound them even when a huge
    // insertion makes the covering window itself huge (QA C2). Truncation
    // happens after the clean derivation so the strip regexes never see a
    // truncation marker splitting a wrapper token.
    const cap = PREVIEW_TEXT_CAP * 2 + 4 * PREVIEW_CONTEXT_CHARS;
    return [
      truncate_middle(critic_raw, cap),
      truncate_middle(clean, cap),
    ];
  }

  private _build_edit_context_previews(
    edit: any,
  ): [string | null, string | null] {
    if (edit.type !== "modify") return [null, null];
    const sliced = this._build_postapply_previews(edit);
    if (sliced) return sliced;
    if (edit._preview_span && edit._preview_context) {
      return this._build_full_match_preview(edit);
    }
    if (edit._resolved_proxy_edit) {
      edit = edit._resolved_proxy_edit;
    }
    let start_idx = edit._resolved_start_idx;
    if (start_idx === undefined || start_idx === null) return [null, null];
    let target_text = edit.target_text || "";
    let new_text = edit.new_text || "";

    const [clean_target, target_style] =
      this._parse_markdown_style(target_text);
    if (target_style && target_style.startsWith("Heading")) {
      const prefix_len = target_text.length - clean_target.length;
      start_idx += prefix_len;
      target_text = clean_target;
    }

    const [clean_new, new_style] = this._parse_markdown_style(new_text);
    if (new_style && new_style.startsWith("Heading")) {
      new_text = clean_new;
    }

    const length = target_text.length;
    let context_before: string;
    let context_after: string;
    if (edit._preview_context) {
      [context_before, context_after] = edit._preview_context;
    } else {
      // Fallback for callers that never went through apply_edits. Only safe
      // while the mapper still reflects the pre-apply document.
      const active_mapper = edit._active_mapper_ref || this.mapper;
      const full_text = active_mapper.full_text;
      if (!full_text) return [null, null];
      context_before = RedlineEngine._tidy_preview_context(
        full_text.substring(
          Math.max(0, start_idx - PREVIEW_CONTEXT_CHARS),
          start_idx,
        ),
        "before",
      );
      context_after = RedlineEngine._tidy_preview_context(
        full_text.substring(
          start_idx + length,
          start_idx + length + PREVIEW_CONTEXT_CHARS,
        ),
        "after",
      );
    }

    // Bound the echoed edit values: previews flow into LLM context windows
    // and must not multiply an oversized new_text/target_text (QA C2).
    const display_target = truncate_middle(target_text, PREVIEW_TEXT_CAP);
    const display_new = truncate_middle(new_text, PREVIEW_TEXT_CAP);
    // An empty resolved target must never fabricate an empty "{----}"
    // deletion token (QA 2026-07-23 F21b) — pure insertions render only the
    // {++...++} side.
    const deletion = display_target ? `{--${display_target}--}` : "";
    const insertion = display_new ? `{++${display_new}++}` : "";
    const critic_markup = `${context_before}${deletion}${insertion}${context_after}`;

    let clean_text = critic_markup;
    clean_text = clean_text.replace(/\{>>.*?<<\}/gs, "");
    clean_text = clean_text.replace(/\{--.*?--\}/gs, "");
    clean_text = clean_text.replace(/\{\+\+(.*?)\+\+\}/gs, "$1");

    return [critic_markup, clean_text];
  }

  /**
   * Every root a bulk revision pass must traverse: the main body plus every
   * other wordprocessingml XML part (headers, footers, notes, comments, ...).
   * Shared by accept_all_revisions / reject_all_revisions / _scan_existing_ids
   * (issue #114 — the id scan used to read the body only, so a fresh engine
   * minted duplicates of ids already present in a header).
   */
  private _revision_roots(): Element[] {
    const roots: Element[] = [this.doc.element];
    for (const part of this.doc.pkg.parts) {
      if (part === this.doc.part) continue;
      if (
        part.contentType.includes("wordprocessingml") &&
        part.contentType.endsWith("+xml")
      ) {
        roots.push(part._element);
      }
    }
    return roots;
  }

  /**
   * [element, part path] for every part a targeted accept/reject can address:
   * the main body plus the story parts the mapper projects. This is where
   * revision ids live per part (issue #114) — the resolution index walks
   * exactly these roots.
   */
  private _story_roots(): [Element, string][] {
    const roots: [Element, string][] = [
      [this.doc.element, normalize_part_name(this.doc.part.partname)],
    ];
    for (const part of this.doc.pkg.parts) {
      if (part === this.doc.part) continue;
      if (STORY_PART_CONTENT_TYPES.includes(part.contentType)) {
        roots.push([part._element, normalize_part_name(part.partname)]);
      }
    }
    return roots;
  }

  private _sync_fallbacks(): void {
    sync_alternate_content_fallbacks(this._revision_roots(), () =>
      this._getNextId(),
    );
  }

  private _scan_existing_ids(): number {
    let maxId = 0;
    // w:pPrChange carries revision ids too (tracked paragraph restyles,
    // QA 2026-07-23 F1) — a fresh engine must never mint a duplicate. The
    // scan spans every wordprocessingml part: ids are numbered per part, but
    // this engine mints one ascending sequence for the whole package, so the
    // seed must clear the maximum ANYWHERE or a header edit reuses a header's
    // own id (issue #114 F4).
    for (const root of this._revision_roots()) {
      for (const tag of ["w:ins", "w:del", "w:pPrChange"]) {
        const elements = findAllDescendants(root, tag);
        for (const el of elements) {
          const val = parseInt(el.getAttribute("w:id") || "0", 10);
          if (!isNaN(val) && val > maxId) maxId = val;
        }
      }
    }
    return maxId;
  }

  // ------------------------------------------------------------------
  // set_field (CC-5, spec-set-field.md) - twin of the Python engine's block
  // ------------------------------------------------------------------

  /**
   * The ledger rows for the CURRENT document state.
   *
   * Deliberately re-collected whenever the projection has been rebuilt: a
   * `set_field` earlier in the batch may have filled, cleared or unwrapped a
   * control, and resolving a later one against a stale ledger would target an
   * offset that no longer means what it did.
   */
  private _field_entries(): FieldEntry[] {
    const text = this.mapper.full_text;
    if (this._field_entries_cache && this._field_entries_cache[0] === text) {
      return this._field_entries_cache[1];
    }
    const entries = collectFields(this.doc, text);
    this._field_entries_cache = [text, entries];
    return entries;
  }

  /** The controls this `set_field` names, or a FieldResolutionError. */
  private _resolve_set_field_targets(edit: any): FieldEntry[] {
    return resolveField(this._field_entries(), edit.field, edit.match_mode || "strict");
  }

  private _sdt_info_for_ordinal(ordinal: number): any | null {
    const infos = (this.mapper as any)._sdt_infos;
    if (!infos) return null;
    for (const info of infos.values()) {
      if (info.ordinal === ordinal) return info;
    }
    return null;
  }

  /**
   * The projection offsets BETWEEN this control's anchor pair, or null when
   * the control does not anchor (spec §1 leaves groups, repeating sections
   * and nested rich-text ledger-only).
   */
  private _cc_content_range(ordinal: number): [number, number] | null {
    this._field_label_at(0); // builds _cc_anchor_pairs if cold
    for (const [start, end, ord] of this._cc_anchor_pairs ?? []) {
      if (ord === ordinal) return [start, end];
    }
    return null;
  }

  /** Drop everything keyed on the projection after an untracked write. */
  private _invalidate_projection_caches(): void {
    this.mapper["_build_map"]();
    this._cc_anchor_pairs = null;
    this._field_entries_cache = null;
    this._field_entries_cache = null;
  }

  /**
   * `w:sdtContent` when `offset` is the content position of an EMPTY control.
   *
   * This is the "empty-pair insertion" surface (A4.10): the sanctioned way to
   * fill a field with a text-first edit is to type between its anchors, which
   * produces an insertion at the exact offset where the pair's open and close
   * tokens meet. Offsets alone cannot express "inside" there - the control
   * contains no run to anchor to - so without this the value lands NEXT TO
   * the field and the control stays empty.
   *
   * Shared with `set_field` deliberately: A4.10 requires the two routes to
   * produce identical XML, and the only way to guarantee that is for them to
   * run the same code rather than to agree by inspection.
   */
  private _empty_control_fill_host(mapper: any, offset: number): any | null {
    const text: string = mapper?.full_text ?? "";
    if (!text) return null;
    const opens = new Map<number, number>();
    const re = /\{#(\/?)cc:(\d+)(?: [^}]*)?\}/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const ordinal = Number(m[2]);
      if (m[1]) {
        const openEnd = opens.get(ordinal);
        opens.delete(ordinal);
        if (openEnd !== undefined && openEnd === m.index && m.index === offset) {
          const info = this._sdt_info_for_ordinal(ordinal);
          if (!info) return null;
          // Same untracked teardown Word performs, so a text-first fill of a
          // placeholder control does not leave the ghost styling behind
          // (CC-6(a)).
          if (info.showingPlaceholder && clearPlaceholder(info)) {
            this._cc_anchor_pairs = null;
    this._field_entries_cache = null;
            this._field_entries_cache = null;
          }
          return sdtContent(info.element);
        }
      } else {
        opens.set(ordinal, m.index + m[0].length);
      }
    }
    return null;
  }

  /**
   * The checkbox fill (A4.6), which cannot desugar into a ModifyText.
   *
   * A checkbox has no anchor pair and no editable span - it projects as a
   * virtual bracket token - so there is no offset for a pinned edit to
   * target. It is written directly instead: the state attribute flips
   * silently, and the glyph swap carries the redline.
   *
   * `w:ins` goes BEFORE `w:del`, which is Word's own order (CC-6(b)) and is
   * visible rather than cosmetic: the projection reads document order, so the
   * reverse would render the toggle backwards.
   */
  private _apply_checkbox_set_field(edit: any, entry: FieldEntry, info: any): boolean {
    const checked = parseCheckboxValue(edit.value);
    if (checked === null) {
      const msg =
        `CC:${entry.ordinal} is a checkbox; '${edit.value}' is neither checked nor unchecked. ` +
        "Use true/false (also accepted: x, [x], 1, 0, yes, no).";
      edit._applied_status = false;
      edit._error_msg = msg;
      this.skipped_details.push(`- ${msg}`);
      return false;
    }

    const oldRun = glyphRun(info);
    const [char, font] = checkboxGlyph(info, checked);
    const xmlDoc = this.doc.part._element.ownerDocument!;

    const newRun = oldRun ? (oldRun.cloneNode(true) as any) : xmlDoc.createElement("w:r");
    for (const t of Array.from(newRun.getElementsByTagName("w:t") as any) as any[]) {
      t.parentNode?.removeChild(t);
    }
    const tEl = xmlDoc.createElement("w:t");
    tEl.appendChild(xmlDoc.createTextNode(char));
    newRun.appendChild(tEl);
    if (font) {
      let rpr = findChild(newRun, "w:rPr");
      if (!rpr) {
        rpr = xmlDoc.createElement("w:rPr");
        newRun.insertBefore(rpr, newRun.firstChild);
      }
      for (const existing of Array.from(rpr.getElementsByTagName("w:rFonts") as any) as any[]) {
        existing.parentNode?.removeChild(existing);
      }
      const fonts = xmlDoc.createElement("w:rFonts");
      for (const attr of ["w:ascii", "w:hAnsi", "w:eastAsia", "w:cs"]) {
        fonts.setAttribute(attr, font);
      }
      rpr.insertBefore(fonts, rpr.firstChild);
    }

    const ins = this._create_track_change_tag("w:ins", "", this._getNextId());
    ins.appendChild(newRun);

    const parent = oldRun ? oldRun.parentNode : null;
    if (!parent) {
      const content = sdtContent(info.element);
      if (!content) return false;
      content.appendChild(ins);
    } else {
      parent.insertBefore(ins, oldRun);
      const delTag = this._create_track_change_tag("w:del", "", this._getNextId());
      const delRun = oldRun.cloneNode(true) as any;
      for (const t of Array.from(delRun.getElementsByTagName("w:t") as any) as any[]) {
        const dt = xmlDoc.createElement("w:delText");
        while (t.firstChild) dt.appendChild(t.firstChild);
        for (let i = 0; i < t.attributes.length; i++) {
          dt.setAttribute(t.attributes[i].name, t.attributes[i].value);
        }
        t.parentNode?.replaceChild(dt, t);
      }
      delTag.appendChild(delRun);
      parent.replaceChild(delTag, oldRun);
    }

    setCheckboxChecked(info, checked);
    edit._applied_status = true;
    edit._occurrences_modified = (edit._occurrences_modified || 0) + 1;
    return true;
  }

  /**
   * Desugar one `set_field` into pinned `ModifyText` sub-edits.
   *
   * This is the whole design of CC-5 in one method. `set_field` writes
   * nothing itself: it performs the untracked teardown Word performs
   * (placeholder state, §4.1-4.2), then hands the actual content change to
   * the ordinary edit pipeline as a position-pinned `ModifyText`. That is
   * what makes A4.12 true by construction - the gates, atomicity, author
   * resolution and reporting all see a normal edit, so `set_field` cannot
   * acquire a special pass through any of them by accident.
   */
  private _resolve_set_field(edit: any, resolved_edits: Array<[any, any]>): void {
    let hits: FieldEntry[];
    try {
      hits = this._resolve_set_field_targets(edit);
    } catch (e: any) {
      edit._applied_status = false;
      edit._error_msg = e?.message ?? String(e);
      this.skipped_details.push(`- ${edit._error_msg}`);
      return;
    }

    const clsOf = (e: FieldEntry): string => {
      const info = this._sdt_info_for_ordinal(e.ordinal);
      return info ? info.cls : e.cls_word;
    };

    // Phase 0: refuse before touching anything. Class first (A4.11), then the
    // structure rules (A4.7). Both are checked for EVERY target before any is
    // written, so a match_mode="all" fan-out cannot half-apply and leave the
    // document in a state no single call could have produced.
    for (const entry of hits) {
      const info = this._sdt_info_for_ordinal(entry.ordinal);
      let msg = refuseClass(clsOf(entry), entry.ordinal);
      if (!msg && info) msg = refuseValue(info, entry.ordinal, edit.value);
      if (msg) {
        edit._applied_status = false;
        edit._error_msg = msg;
        this.skipped_details.push(`- ${msg}`);
        return;
      }
    }

    // Phase 1: the untracked teardown, for every target, before any offsets
    // are read. Clearing a placeholder deletes the ghost text from the
    // projection, so ranges computed before it would be stale by exactly the
    // length of the prompt.
    let touched = false;
    for (const entry of hits) {
      const info = this._sdt_info_for_ordinal(entry.ordinal);
      if (info?.showingPlaceholder && clearPlaceholder(info)) touched = true;
    }
    if (touched) this._invalidate_projection_caches();

    // Phase 1b: per-class value translation. The caller's string is not
    // always what gets written: a dropdown's `w:value` resolves to its
    // display text, and a date renders through the control's own format.
    const effective = new Map<number, string>();
    const notes = new Map<number, string>();
    for (const entry of hits) {
      const info = this._sdt_info_for_ordinal(entry.ordinal);
      if (!info) continue;
      if (info.cls === "dropdown" || info.cls === "combobox") {
        const [display, err] = resolveOption(info, edit.value);
        if (err) {
          const msg = `CC:${entry.ordinal}: ${err}`;
          edit._applied_status = false;
          edit._error_msg = msg;
          this.skipped_details.push(`- ${msg}`);
          return;
        }
        effective.set(entry.ordinal, display!);
        if (info.cls === "combobox" && !optionIsListed(info, display!)) {
          notes.set(entry.ordinal, `'${display}' is not in the option list`);
        }
      } else if (info.cls === "date") {
        const parts = parseIsoDate(edit.value);
        if (!parts) {
          const msg =
            `CC:${entry.ordinal} is a date control; '${edit.value}' is not a date. ` +
            "Use the canonical YYYY-MM-DD form (e.g. 2026-03-01).";
          edit._applied_status = false;
          edit._error_msg = msg;
          this.skipped_details.push(`- ${msg}`);
          return;
        }
        const [text, unsupported] = renderDate(parts, info.dateFormat);
        effective.set(entry.ordinal, text);
        if (unsupported) {
          notes.set(
            entry.ordinal,
            `the control's date format '${info.dateFormat}' is not supported in v1; wrote the canonical ${text}`,
          );
        }
      }
    }

    // Phase 2: checkboxes are written directly; everything else desugars.
    const direct = hits.filter((e) => clsOf(e) === "checkbox");
    if (direct.length) {
      let ok = true;
      for (const entry of direct) {
        const info = this._sdt_info_for_ordinal(entry.ordinal);
        if (!info || !this._apply_checkbox_set_field(edit, entry, info)) ok = false;
      }
      if (ok) this._invalidate_projection_caches();
      return;
    }

    // Phase 2b: one pinned sub-edit per target.
    for (const entry of hits) {
      const span = this._cc_content_range(entry.ordinal);
      if (!span) {
        const msg =
          `CC:${entry.ordinal} has no editable content span, so set_field cannot write to it. ` +
          "Run read_docx with mode='fields' to see what this control is.";
        edit._applied_status = false;
        edit._error_msg = msg;
        this.skipped_details.push(`- ${msg}`);
        return;
      }

      const [start, end] = span;
      const current = this.mapper.full_text.slice(start, end);
      const value = effective.get(entry.ordinal) ?? edit.value;
      const info = this._sdt_info_for_ordinal(entry.ordinal);

      const sub: any = {
        type: "modify",
        target_text: current,
        new_text: value,
        comment: edit.comment ?? null,
      };
      // Always atomic, comment or not (spec §3): a fill is one logical act,
      // and word-splitting it would scatter a single field update across
      // several review entries.
      sub._internal_op = !current ? "INSERTION" : !value ? "DELETION" : "MODIFICATION";
      sub._resolved_start_idx = start;
      sub._active_mapper_ref = this.mapper;
      sub._parent_edit_ref = edit;
      if (!current && info) {
        // Nothing left inside the control to anchor to; name the host.
        sub._insert_host_el = sdtContent(info.element);
      }

      // The attribute syncs ride along with the content change and take no
      // revision of their own (spec §5, the URL_RETARGET class).
      if (info) {
        if (info.cls === "dropdown" || info.cls === "combobox") {
          setDropdownLastValue(info, value);
        } else if (info.cls === "date") {
          const parts = parseIsoDate(edit.value);
          if (parts) setFullDate(info, parts);
        }

        // A bound control dual-writes. The store WINS ON OPEN (CC-6(e)), so
        // content-only writing to a bound control is data loss with extra
        // steps - Word silently rewrites the content back from the store,
        // discarding the edit with no revision to show for it.
        if (info.bound) {
          const store = findBoundStore(this.doc, info.storeItemId);
          const wrote =
            !!store && writeBoundValue(store, info.bindingXpath, value, info.prefixMappings);
          const prior = notes.get(entry.ordinal);
          const suffix = prior ? `; ${prior}` : "";
          notes.set(
            entry.ordinal,
            wrote
              ? `bound store ${info.bindingXpath} updated to match${suffix}`
              : `WARNING: this field is bound to ${info.bindingXpath} but the data store ` +
                  "could not be resolved, so only the visible text was updated. If the store " +
                  `is restored later, Word will overwrite this edit from it.${suffix}`,
          );
        }

        // A `w:temporary` control does not survive being edited: Word unwraps
        // it on ANY content change, tracked or not (CC-6(c)). One-way, so the
        // report discloses it.
        if (info.temporary) {
          sub._unwrap_sdt_after = info.element;
          const prior = notes.get(entry.ordinal);
          const unwrapNote =
            "this control was temporary and has been unwrapped, as Word does on any edit";
          notes.set(entry.ordinal, prior ? `${prior}; ${unwrapNote}` : unwrapNote);
        }
      }

      const note = notes.get(entry.ordinal);
      if (note) {
        edit._warning = edit._warning ? `${edit._warning}; ${note}` : note;
      }

      if (edit._resolved_start_idx === undefined || edit._resolved_start_idx === null) {
        edit._resolved_start_idx = start;
        edit._resolved_proxy_edit = sub;
      }
      resolved_edits.push([sub, value]);
    }
  }

  /**
   * `CC:<N> "<alias>" (tag: <tag>)` for the control containing `offset`.
   *
   * Audit-trail symmetry with `heading_path` (spec-fields-ledger §6): a
   * reviewer reading the report needs to know an edit landed inside a content
   * control, because that is what decides whether Word will let a human keep
   * it.
   *
   * Resolves the INNERMOST containing control — an edit inside CC:9 reports
   * CC:9, not the group CC:8 that wraps it, which is the more specific and
   * more actionable answer.
   */
  private _field_label_at(offset: number): string {
    if (this._cc_anchor_pairs === null) {
      const pairs: Array<[number, number, number]> = [];
      const text = this.mapper.full_text;
      const opens = new Map<number, number>();
      const re = /\{#(\/?)cc:(\d+)(?: [^}]*)?\}/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) {
        const ordinal = Number(m[2]);
        if (m[1]) {
          const openEnd = opens.get(ordinal);
          if (openEnd !== undefined) {
            opens.delete(ordinal);
            pairs.push([openEnd, m.index, ordinal]);
          }
        } else {
          opens.set(ordinal, m.index + m[0].length);
        }
      }
      this._cc_anchor_pairs = pairs;
    }

    let best: [number, number, number] | null = null;
    for (const [start, end, ordinal] of this._cc_anchor_pairs) {
      if (start <= offset && offset <= end) {
        if (best === null || end - start < best[1] - best[0])
          best = [start, end, ordinal];
      }
    }
    if (best === null) return "";

    const ordinal = best[2];
    let info: any = null;
    const infos = (this.mapper as any)._sdt_infos;
    if (infos) {
      for (const candidate of infos.values()) {
        if (candidate.ordinal === ordinal) {
          info = candidate;
          break;
        }
      }
    }
    let label = `CC:${ordinal}`;
    if (info?.alias) label += ` "${info.alias}"`;
    if (info?.tag) label += ` (tag: ${info.tag})`;
    return label;
  }

  private _get_heading_path_and_page(
    start_idx: number,
    text: string,
    page_offsets: number[],
  ): [string, number] {
    let page = 1;
    for (let i = 0; i < page_offsets.length; i++) {
      if (start_idx >= page_offsets[i]) {
        page = i + 1;
      } else {
        break;
      }
    }

    const textBefore = text.substring(0, start_idx);
    const lines = textBefore.split("\n");
    const path: string[] = [];
    let current_level = 999;

    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      const m = line.match(/^(#{1,6})\s+(.*)/);
      if (m) {
        const level = m[1].length;
        if (level < current_level) {
          let cleanHeading = m[2]
            .replace(/\*\*|__|[*_]/g, "")
            .replace(/\{#[^}]+\}/g, "")
            .trim();
          if (cleanHeading.length > 80) {
            cleanHeading = cleanHeading.substring(0, 80) + "...";
          }
          path.unshift(cleanHeading);
          current_level = level;
          if (level === 1) break;
        }
      }
    }
    return [path.join(" > "), page];
  }

  /**
   * Accepts every tracked change.
   *
   * `remove_comments` defaults to FALSE, matching the Python engine's signature:
   * comments are annotations, not revisions, and this call used to eject every
   * one of them unconditionally with no way to opt out. A caller asking to
   * "accept all changes" then also got "delete the reviewer's comments"
   * (BUG_comment_threading_anchoring_and_typography.md B2). Comments whose
   * anchored text an accepted DELETION consumes are still removed either way —
   * Word does the same — and `removed_comments` counts exactly the bodies this
   * call deleted, with `removed_comment_notes` naming each one and its author.
   */
  public accept_all_revisions(remove_comments: boolean = false) {
    const parts_to_process: Element[] = this._revision_roots();

    // Pre-count revisions before mutating. Unit is REVISION ELEMENTS, matching
    // the Python engine and sanitize's count_tracked_changes so no two surfaces
    // report different totals for one document.
    let accepted_insertions = 0;
    let accepted_deletions = 0;
    let accepted_formatting = 0;
    for (const root_element of parts_to_process) {
      accepted_insertions += findAllDescendants(root_element, "w:ins").filter(
        (el) => !is_in_inactive_mc_fallback(el),
      ).length;
      accepted_deletions += findAllDescendants(root_element, "w:del").filter(
        (el) => !is_in_inactive_mc_fallback(el),
      ).length;
      for (const tag of ["w:rPrChange", "w:pPrChange", "w:sectPrChange"]) {
        accepted_formatting += findAllDescendants(root_element, tag).filter(
          (el) => !is_in_inactive_mc_fallback(el),
        ).length;
      }
    }

    // Snapshot the comment ids AND authors so the count below reflects what
    // this call actually deleted (QA round 3, finding 3.4 fixed the opposite
    // failure: counting only wrapping-cleanup deletions reported 0 while the
    // output had no comments left). Attribution is what makes a removal
    // impossible to mistake for engine bookkeeping (B2).
    const comment_authors_before = this._comment_authors();
    const comments_before = new Set(Object.keys(comment_authors_before));
    this.removed_comment_notes = [];

    for (const root_element of parts_to_process) {
      for (const tag of ["w:rPrChange", "w:sectPrChange"]) {
        for (const el of findAllDescendants(root_element, tag)) {
          if (is_in_inactive_mc_fallback(el)) continue;
          el.parentNode?.removeChild(el);
        }
      }

      const insNodes = findAllDescendants(root_element, "w:ins");
      for (const ins of insNodes) {
        if (is_in_inactive_mc_fallback(ins)) continue;
        this._clean_wrapping_comments(ins);
        const parent = ins.parentNode as Element | null;
        if (!parent) continue;

        if (parent.tagName === "w:trPr") {
          parent.removeChild(ins);
          continue;
        }

        while (ins.firstChild) {
          parent.insertBefore(ins.firstChild, ins);
        }
        parent.removeChild(ins);
      }

      const pNodes = findAllDescendants(root_element, "w:p");
      for (const p of pNodes) {
        if (is_in_inactive_mc_fallback(p)) continue;
        const pPr = findChild(p, "w:pPr");
        if (pPr) {
          const rPr = findChild(pPr, "w:rPr");
          const delMark = rPr ? findChild(rPr, "w:del") : null;
          if (rPr && delMark) {
            let has_content = false;
            for (const tag of ["w:t", "w:tab", "w:br"]) {
              for (const child of findAllDescendants(p, tag)) {
                if (tag === "w:t" && !child.textContent) continue;

                let is_deleted = false;
                let curr = child.parentNode as Element | null;
                while (curr && curr !== p) {
                  if (curr.tagName === "w:del") {
                    is_deleted = true;
                    break;
                  }
                  curr = curr.parentNode as Element | null;
                }
                if (!is_deleted) {
                  has_content = true;
                  break;
                }
              }
              if (has_content) {
                break;
              }
            }
            if (has_content || this._is_last_paragraph_in_cell(p)) {
              rPr.removeChild(delMark);
            } else {
              this._clean_wrapping_comments(p);
              this._delete_comments_in_element(p);
              if (p.parentNode) {
                p.parentNode.removeChild(p);
              }
            }
          }
        }
      }

      const delNodes = findAllDescendants(root_element, "w:del");
      for (const d of delNodes) {
        if (is_in_inactive_mc_fallback(d)) continue;
        this._clean_wrapping_comments(d);
        this._delete_comments_in_element(d);
        const parent = d.parentNode as Element | null;
        if (parent) {
          if (parent.tagName === "w:trPr") {
            const row = parent.parentNode as Element | null;
            if (row && row.parentNode) {
              row.parentNode.removeChild(row);
            }
          } else {
            parent.removeChild(d);
          }
        }
      }

      // Accepting a tracked paragraph restyle keeps the NEW style: strip the
      // w:pPrChange element recording the original properties
      // (QA 2026-07-23 F1a). Already pre-counted in accepted_formatting.
      for (const ppc of findAllDescendants(root_element, "w:pPrChange")) {
        if (is_in_inactive_mc_fallback(ppc)) continue;
        ppc.parentNode?.removeChild(ppc);
      }
    }

    // Final pass: completely eject all comments, anchors, and parts — only when
    // the caller actually asked for it (B2).
    if (remove_comments) {
      for (const root_element of parts_to_process) {
        for (const tag of ["w:commentRangeStart", "w:commentRangeEnd"]) {
          for (const el of findAllDescendants(root_element, tag)) {
            el.parentNode?.removeChild(el);
          }
        }

        const refs = findAllDescendants(root_element, "w:commentReference");
        for (const ref of refs) {
          const parent = ref.parentNode as Element | null;
          if (parent) {
            if (parent.tagName === "w:r" || parent.tagName.endsWith(":r")) {
              const nonRprChildren = Array.from(parent.childNodes).filter(
                (c) =>
                  c.nodeType === 1 &&
                  (c as Element).tagName !== "w:rPr" &&
                  (c as Element).tagName !== "rPr",
              );
              if (nonRprChildren.length <= 1) {
                parent.parentNode?.removeChild(parent);
              } else {
                parent.removeChild(ref);
              }
            } else {
              parent.removeChild(ref);
            }
          }
        }
      }
    }

    const pkg = this.doc.pkg;
    const comment_partnames = new Set<string>();
    for (const part of pkg.parts) {
      if (remove_comments && part.partname.toLowerCase().includes("comments")) {
        comment_partnames.add(part.partname);
        const withSlash = part.partname.startsWith("/")
          ? part.partname
          : "/" + part.partname;
        const withoutSlash = part.partname.startsWith("/")
          ? part.partname.substring(1)
          : part.partname;
        comment_partnames.add(withSlash);
        comment_partnames.add(withoutSlash);
      }
    }

    if (comment_partnames.size > 0) {
      // Sever relationships referencing comments
      for (const part of pkg.parts) {
        if (part.partname.endsWith(".rels")) {
          const rels = findAllDescendants(part._element, "Relationship");
          const toRemove: Element[] = [];
          for (const rel of rels) {
            const target = rel.getAttribute("Target") || "";
            if (target.toLowerCase().includes("comments")) {
              toRemove.push(rel);

              const sourcePath = part.partname
                .replace("/_rels/", "/")
                .replace(".rels", "");
              const sourcePart = pkg.getPartByPath(sourcePath);
              if (sourcePart) {
                const relId = rel.getAttribute("Id");
                if (relId) sourcePart.rels.delete(relId);
              }
            }
          }
          for (const relEl of toRemove) {
            relEl.parentNode?.removeChild(relEl);
          }
        }
      }

      // Remove overrides from [Content_Types].xml
      const ctPart = pkg.getPartByPath("[Content_Types].xml");
      if (ctPart) {
        const overrides = findAllDescendants(ctPart._element, "Override");
        const toRemove: Element[] = [];
        for (const override of overrides) {
          const partName = override.getAttribute("PartName") || "";
          if (
            comment_partnames.has(partName) ||
            partName.toLowerCase().includes("comments")
          ) {
            toRemove.push(override);
          }
        }
        for (const overrideEl of toRemove) {
          overrideEl.parentNode?.removeChild(overrideEl);
        }
      }

      // Remove comment parts from pkg.parts
      pkg.parts = pkg.parts.filter(
        (p) => !p.partname.toLowerCase().includes("comments"),
      );

      // Remove comment files from pkg.unzipped
      for (const key of Object.keys(pkg.unzipped)) {
        if (key.toLowerCase().includes("comments")) {
          delete pkg.unzipped[key];
        }
      }
    }

    // Books that match the document: when remove_comments ejected the parts the
    // "after" set is empty, so this still equals the total; when it did not, it
    // counts exactly the anchors this call consumed (B2).
    const after = new Set(this._existing_comment_ids());
    const removed_ids = Array.from(comments_before)
      .filter((cid) => !after.has(cid))
      .sort((a, b) => {
        const na = /^\d+$/.test(a) ? parseInt(a, 10) : 0;
        const nb = /^\d+$/.test(b) ? parseInt(b, 10) : 0;
        return na - nb || a.localeCompare(b);
      });
    this.removed_comment_notes = removed_ids.map(
      (cid) => `Com:${cid} (by ${comment_authors_before[cid] ?? "Unknown"})`,
    );
    this._prune_empty_paragraph_properties();
    this._sync_fallbacks();

    return {
      accepted_insertions,
      accepted_deletions,
      accepted_formatting,
      removed_comments: removed_ids.length,
    };
  }

  /**
   * Revert every tracked change, returning the document to the state it had
   * before any revision was proposed. The exact inverse of
   * accept_all_revisions:
   *
   *   - <w:ins>  -> removed together with all of its content (the proposed
   *                 insertion never existed); an inserted row (<w:ins> in
   *                 <w:trPr>) drops the whole row.
   *   - <w:del>  -> unwrapped, restoring the original text (<w:delText> becomes
   *                 <w:t> again); a row-deletion mark in <w:trPr> is removed so
   *                 the row survives.
   *   - paragraph-mark <w:del> in pPr/rPr -> removed, undoing a proposed merge.
   *
   * Comments are annotations, not revisions, so standalone comments are left in
   * place; only anchors stranded inside a rejected insertion are cleaned up.
   *
   * Insertions are reverted before deletions are restored so a deletion nested
   * inside a foreign author's insertion is removed wholesale with the insertion
   * — the contingent text disappears rather than being promoted to committed
   * body text.
   *
   * Known limitation: tracked paragraph STRUCTURE changes (a split recorded as a
   * pilcrow <w:ins>, or a merge recorded as a pilcrow <w:del>) are reverted only
   * to the extent of dropping/keeping the mark; the original paragraph boundary
   * is not reconstructed, because the merge protocol coalesces paragraphs
   * destructively at edit time. Reverting run-level insertions/deletions (the
   * common case) is exact. This limitation is shared with the Python engine.
   */
  public reject_all_revisions() {
    const parts_to_process: Element[] = this._revision_roots();

    for (const root_element of parts_to_process) {
      // 0. Reject tracked paragraph restyles: restore the ORIGINAL pPr the
      //    w:pPrChange snapshot carries (QA 2026-07-23 F1a).
      for (const ppc of findAllDescendants(root_element, "w:pPrChange")) {
        if (is_in_inactive_mc_fallback(ppc)) continue;
        this._revert_ppr_change(ppc);
      }

      // 1. Reject insertions: drop the <w:ins> and everything inside it.
      //    Document order means an outer <w:ins> is handled before a nested
      //    one; removing the outer detaches the inner (guarded below).
      const insNodes = findAllDescendants(root_element, "w:ins");
      const rejected_mark_hosts: Element[] = [];
      for (const ins of insNodes) {
        if (is_in_inactive_mc_fallback(ins)) continue;
        const parent = ins.parentNode as Element | null;
        if (!parent) continue;
        this._clean_wrapping_comments(ins);
        this._delete_comments_in_element(ins);
        if (parent.tagName === "w:trPr") {
          const row = parent.parentNode as Element | null;
          if (row && row.parentNode) {
            row.parentNode.removeChild(row);
          }
          continue;
        }
        const grandparent = parent.parentNode as Element | null;
        if (
          parent.tagName === "w:rPr" &&
          grandparent &&
          grandparent.tagName === "w:pPr"
        ) {
          parent.removeChild(ins);
          const hasElChildren = Array.from(parent.childNodes).some(
            (n) => n.nodeType === 1,
          );
          if (!hasElChildren && (!parent.attributes || parent.attributes.length === 0)) {
            grandparent.removeChild(parent);
          }
          const pEl = grandparent.parentNode as Element | null;
          if (pEl && pEl.tagName === "w:p") {
            rejected_mark_hosts.push(pEl);
          }
          continue;
        }
        parent.removeChild(ins);
      }

      this._resolve_rejected_mark_hosts(rejected_mark_hosts);

      // 2. Reject paragraph-mark deletions: keep the paragraph break.
      const pNodes = findAllDescendants(root_element, "w:p");
      for (const p of pNodes) {
        if (is_in_inactive_mc_fallback(p)) continue;
        const pPr = findChild(p, "w:pPr");
        if (pPr) {
          const rPr = findChild(pPr, "w:rPr");
          const delMark = rPr ? findChild(rPr, "w:del") : null;
          if (rPr && delMark) {
            rPr.removeChild(delMark);

            // If content was merged into this paragraph from a following
            // paragraph across the deleted paragraph break, restore the break
            // by splitting the merged content back into a new paragraph (Issue #158).
            const allChildren = Array.from(p.childNodes) as Element[];
            const delNodes = allChildren.filter(
              (c) => c.nodeType === 1 && c.tagName === "w:del",
            );
            if (delNodes.length > 0) {
              const lastDel = delNodes[delNodes.length - 1];
              const lastDelIdx = allChildren.indexOf(lastDel);
              const trailingChildren = allChildren.slice(lastDelIdx + 1);
              const hasContent = trailingChildren.some(
                (c) =>
                  c.nodeType === 1 &&
                  (c.tagName === "w:r" ||
                    c.tagName === "w:sdt" ||
                    c.getElementsByTagName("w:t").length > 0),
              );
              if (hasContent && p.parentNode) {
                const doc = p.ownerDocument!;
                const newP = doc.createElement("w:p");
                const newPPr = pPr.cloneNode(true) as Element;
                const newRPr = findChild(newPPr, "w:rPr");
                if (newRPr) {
                  const dm = findChild(newRPr, "w:del");
                  if (dm) newRPr.removeChild(dm);
                }
                newP.appendChild(newPPr);
                for (const c of trailingChildren) {
                  p.removeChild(c);
                  newP.appendChild(c);
                }
                p.parentNode.insertBefore(newP, p.nextSibling);
              }
            }
          }
        }
      }

      // 3. Reject deletions: restore the original text. No comment cleanup:
      //    the deleted text is being RESTORED, so a comment anchored on it
      //    stays valid (Python-engine parity, QA round 3 finding 1.1).
      const delNodes = findAllDescendants(root_element, "w:del");
      for (const d of delNodes) {
        if (is_in_inactive_mc_fallback(d)) continue;
        const parent = d.parentNode as Element | null;
        if (!parent) continue;
        if (parent.tagName === "w:trPr") {
          parent.removeChild(d);
          continue;
        }
        const delTexts = Array.from(d.getElementsByTagName("w:delText"));
        for (const dt of delTexts) {
          const t = d.ownerDocument!.createElement("w:t");
          t.textContent = dt.textContent;
          if (dt.hasAttribute("xml:space"))
            t.setAttribute("xml:space", "preserve");
          dt.parentNode?.replaceChild(t, dt);
        }
        while (d.firstChild) {
          parent.insertBefore(d.firstChild, d);
        }
        parent.removeChild(d);
      }
    }
    this._prune_empty_paragraph_properties();
    this._sync_fallbacks();
  }

  /**
   * Removes paragraph-mark property containers that resolving a tracked
   * paragraph mark left empty: `<w:pPr><w:rPr/></w:pPr>` becomes nothing.
   * Only an inner `w:rPr` (whose only job was to carry the mark) and then an
   * empty `w:pPr` go; a container with any child or attribute stays. Called
   * at the end of every accept/reject path (Python twin).
   */
  private _prune_empty_paragraph_properties(): void {
    const isEmpty = (el: Element) =>
      !Array.from(el.childNodes).some((n) => n.nodeType === 1) && el.attributes.length === 0;
    for (const root of this._revision_roots()) {
      for (const ppr of findAllDescendants(root, "w:pPr")) {
        const rpr = findChild(ppr, "w:rPr");
        if (rpr && isEmpty(rpr)) ppr.removeChild(rpr);
        const parent = ppr.parentNode as Element | null;
        if (parent && parent.tagName === "w:p" && isEmpty(ppr)) parent.removeChild(ppr);
      }
    }
  }

  private _resolve_rejected_mark_hosts(rejected_mark_hosts: Element[]): void {
    if (rejected_mark_hosts.length === 0) return;
    const unique_hosts: Element[] = [];
    const seen = new Set<Element>();
    for (const h of rejected_mark_hosts) {
      if (!seen.has(h)) {
        seen.add(h);
        unique_hosts.push(h);
      }
    }

    const contentTags = new Set([
      "w:r",
      "w:del",
      "w:ins",
      "w:sdt",
      "w:hyperlink",
      "w:fldSimple",
      "w:smartTag",
      "w:oMath",
      "w:oMathPara",
    ]);

    const hasContent = (pEl: Element): boolean => {
      for (const child of Array.from(pEl.childNodes)) {
        if (child.nodeType !== 1) continue;
        const el = child as Element;
        if (el.tagName === "w:pPr") continue;
        if (contentTags.has(el.tagName)) return true;
        for (const tag of contentTags) {
          if (el.getElementsByTagName(tag).length > 0) return true;
        }
      }
      return false;
    };

    const surviving_hosts: Element[] = [];
    for (const host of unique_hosts) {
      const parent = host.parentNode as Element | null;
      if (!parent) continue;
      if (!hasContent(host)) {
        if (!this._is_last_paragraph_in_cell(host)) {
          const nonPPr = Array.from(host.childNodes).filter(
            (c) => c.nodeType === 1 && (c as Element).tagName !== "w:pPr",
          ) as Element[];
          if (nonPPr.length > 0) {
            let nxt = getNextElement(host);
            while (nxt && nxt.tagName !== "w:p") nxt = getNextElement(nxt);
            let prev = getPreviousElement(host);
            while (prev && prev.tagName !== "w:p") prev = getPreviousElement(prev);
            if (nxt) {
              const nxtPPr = findChild(nxt, "w:pPr");
              const refChild = nxtPPr ? nxtPPr.nextSibling : nxt.firstChild;
              for (const c of nonPPr) {
                host.removeChild(c);
                nxt.insertBefore(c, refChild);
              }
            } else if (prev) {
              for (const c of nonPPr) {
                host.removeChild(c);
                prev.appendChild(c);
              }
            }
          }
          parent.removeChild(host);
        }
      } else {
        surviving_hosts.push(host);
      }
    }

    for (const host of surviving_hosts.reverse()) {
      const parent = host.parentNode as Element | null;
      if (!parent) continue;
      let nxt = getNextElement(host);
      while (nxt && nxt.tagName !== "w:p") nxt = getNextElement(nxt);
      if (nxt) {
        const nxtPPr = findChild(nxt, "w:pPr");
        const nxtRPr = nxtPPr ? findChild(nxtPPr, "w:rPr") : null;
        if (nxtRPr) {
          const marks = Array.from(nxtRPr.childNodes).filter(
            (c) =>
              c.nodeType === 1 &&
              ((c as Element).tagName === "w:ins" ||
                (c as Element).tagName === "w:del"),
          ) as Element[];
          if (marks.length > 0) {
            const doc = host.ownerDocument!;
            let hostPPr = findChild(host, "w:pPr");
            if (!hostPPr) {
              hostPPr = doc.createElement("w:pPr");
              host.insertBefore(hostPPr, host.firstChild);
            }
            let hostRPr = findChild(hostPPr, "w:rPr");
            if (!hostRPr) {
              hostRPr = doc.createElement("w:rPr");
              hostPPr.appendChild(hostRPr);
            }
            for (let m = marks.length - 1; m >= 0; m--) {
              nxtRPr.removeChild(marks[m]);
              hostRPr.insertBefore(marks[m], hostRPr.firstChild);
            }
          }
        }
        for (const child of Array.from(nxt.childNodes)) {
          if (
            child.nodeType === 1 &&
            (child as Element).tagName === "w:pPr"
          ) {
            continue;
          }
          nxt.removeChild(child);
          host.appendChild(child);
        }
        parent.removeChild(nxt);
      } else {
        let prev = getPreviousElement(host);
        while (prev && prev.tagName !== "w:p") prev = getPreviousElement(prev);
        if (prev && !this._is_last_paragraph_in_cell(host)) {
          for (const child of Array.from(host.childNodes)) {
            if (
              child.nodeType === 1 &&
              (child as Element).tagName === "w:pPr"
            ) {
              continue;
            }
            host.removeChild(child);
            prev.appendChild(child);
          }
          parent.removeChild(host);
        }
      }
    }
  }

  /**
   * Rejects one tracked paragraph restyle: replaces the paragraph's current
   * <w:pPr> with the ORIGINAL properties snapshot the <w:pPrChange> carries
   * (QA 2026-07-23 F1a). An empty snapshot means the paragraph originally
   * had no pPr at all, so the pPr is removed outright.
   */
  private _revert_ppr_change(ppc: Element): void {
    const pPr = ppc.parentNode as Element | null;
    if (!pPr || pPr.tagName !== "w:pPr") return;
    const host_p = pPr.parentNode as Element | null;
    if (!host_p) return;
    const original = findChild(ppc, "w:pPr");
    if (original) {
      const restored = original.cloneNode(true) as Element;
      const has_children = Array.from(restored.childNodes).some(
        (n) => n.nodeType === 1,
      );
      if (has_children) {
        host_p.replaceChild(restored, pPr);
      } else {
        host_p.removeChild(pPr);
      }
    } else {
      host_p.removeChild(pPr);
    }
  }

  /**
   * Rejects a run/section format-only tracked change (w:rPrChange /
   * w:sectPrChange): the change element's single child stores the ORIGINAL
   * properties — swap them into the live properties container
   * (QA round 3, finding 2.2).
   */
  private _revert_props_change(change: Element): void {
    const parent = change.parentNode as Element | null;
    if (!parent) return;
    const stored = Array.from(change.childNodes).find(
      (n) => n.nodeType === 1,
    ) as Element | undefined;
    parent.removeChild(change);
    const preserved = PROPS_REVERT_PRESERVED_CHILDREN[parent.tagName];
    for (const child of Array.from(parent.childNodes)) {
      if (child.nodeType !== 1) continue;
      // A pilcrow revision (w:ins/w:del inside pPr's rPr) is a separate
      // pending change — never wipe it while restoring formatting.
      const el = child as Element;
      if (
        el.tagName === "w:rPr" &&
        (findChild(el, "w:ins") || findChild(el, "w:del"))
      ) {
        continue;
      }
      // Properties the stored record cannot carry (section header/footer
      // references) would be destroyed rather than reverted.
      if (preserved?.has(el.tagName)) continue;
      parent.removeChild(child);
    }
    if (stored) {
      for (const child of Array.from(stored.childNodes)) {
        if (child.nodeType !== 1) continue;
        parent.appendChild(child.cloneNode(true));
      }
    }
  }

  private _getNextId(): string {
    this.current_id++;
    return this.current_id.toString();
  }

  private _create_track_change_tag(
    tagName: string,
    author: string = "",
    reuseId: string | null = null,
  ): Element {
    const xmlDoc = this.doc.part._element.ownerDocument!;
    const tag = xmlDoc.createElement(tagName);
    const wid = reuseId !== null ? reuseId : this._getNextId();
    tag.setAttribute("w:id", wid);
    tag.setAttribute("w:author", author || this.author);
    tag.setAttribute("w:date", this.timestamp);
    tag.setAttribute("w16du:dateUtc", this.timestamp);
    return tag;
  }

  private _set_text_content(element: Element, text: string) {
    element.textContent = text;
    if (text.trim() !== text) {
      element.setAttribute("xml:space", "preserve");
    }
  }

  /**
   * Appends `text` to a w:r. A page break projects as U+000C, which XML cannot
   * store, so it is written back as the w:br it came from.
   */
  private _append_run_text(run: Element, text: string) {
    const xmlDoc = run.ownerDocument!;
    const pieces = text.split(PAGE_BREAK_TOKEN);
    pieces.forEach((piece, i) => {
      if (i > 0) {
        const br = xmlDoc.createElement("w:br");
        br.setAttribute("w:type", "page");
        run.appendChild(br);
      }
      if (piece || pieces.length === 1) {
        const t = xmlDoc.createElement("w:t");
        this._set_text_content(t, piece);
        run.appendChild(t);
      }
    });
  }

  /**
   * Walks `element` to its XML root element. Word (and LibreOffice, which
   * refuses to LOAD such files) only supports comment ranges in the main
   * document story ("w:document") — never in headers, footers, footnotes or
   * endnotes (QA 2026-07-18 H4/C1).
   */
  private _comment_anchor_in_main_story(element: Element): boolean {
    let root: Element = element;
    while (root) {
      if (root.tagName === QN_W_TXBXCONTENT) return false;
      if (!root.parentNode || root.parentNode.nodeType !== 1) break;
      root = root.parentNode as Element;
    }
    return root.tagName === "w:document";
  }

  /**
   * When the anchor lives outside the main document story, records a
   * user-visible warning and returns true (caller must skip the comment).
   * The tracked change itself still applies — only the bubble is dropped.
   */
  private _skip_comment_outside_main_story(
    element: Element,
    text: string,
  ): boolean {
    if (this._comment_anchor_in_main_story(element)) return false;
    let story: string | undefined;
    let root: Element = element;
    while (root) {
      if (root.tagName === QN_W_TXBXCONTENT) {
        story = "textbox";
        break;
      }
      if (!root.parentNode || root.parentNode.nodeType !== 1) break;
      root = root.parentNode as Element;
    }
    if (!story) {
      story =
        (
          {
            "w:ftr": "footer",
            "w:hdr": "header",
            "w:footnotes": "footnote",
            "w:endnotes": "endnote",
          } as Record<string, string>
        )[root.tagName] || "non-body";
    }
    const msg =
      `- Warning: the comment "${text.substring(0, 60)}" was NOT attached: Word does not support ` +
      `comments inside a ${story} part, and writing one produces a document other ` +
      "applications cannot open. The tracked change itself was applied.";
    this.skipped_details.push(msg);
    console.error(
      `Comment anchor outside main story; comment dropped (story=${story})`,
    );
    return true;
  }

  /**
   * Attaches a comment that wraps a contiguous range within a single paragraph.
   * start_element and end_element must both be direct children of parent_element
   * and start_element must come before (or equal) end_element in document order.
   * Ported from Python `RedlineEngine._attach_comment`.
   *
   * Returns the id of the comment it created, or null when nothing was written
   * (empty text, a missing element, an anchor outside the main story). Callers
   * that only want the side effect can keep ignoring it.
   */
  private _attach_comment(
    parent_element: Element,
    start_element: Element,
    end_element: Element,
    comment: EditCommentValue | null | undefined,
  ): string | null {
    // A list of entries writes one comment per entry on the same range
    // (nested), each under its own author or the engine author. Returns the
    // first comment's id. Python twin: same name.
    let first_id: string | null = null;
    for (const entry of comment_entries(comment)) {
      const id = this._attach_one_comment(parent_element, start_element, end_element, entry.text, entry.author);
      first_id = first_id ?? id;
    }
    return first_id;
  }

  private _attach_one_comment(
    parent_element: Element,
    start_element: Element,
    end_element: Element,
    text: string,
    author?: string | null,
  ): string | null {
    if (!text) return null;
    if (!parent_element || !start_element || !end_element) return null;
    if (this._skip_comment_outside_main_story(parent_element, text)) return null;

    const comment_id = this.comments_manager.addComment(
      author || this.author,
      text,
      null,
      this.timestamp,
    );
    const xmlDoc = parent_element.ownerDocument!;

    const range_start = xmlDoc.createElement("w:commentRangeStart");
    range_start.setAttribute("w:id", comment_id);

    const range_end = xmlDoc.createElement("w:commentRangeEnd");
    range_end.setAttribute("w:id", comment_id);

    const ref_run = xmlDoc.createElement("w:r");
    const rPr = xmlDoc.createElement("w:rPr");
    const rStyle = xmlDoc.createElement("w:rStyle");
    rStyle.setAttribute("w:val", "CommentReference");
    rPr.appendChild(rStyle);
    ref_run.appendChild(rPr);

    const ref = xmlDoc.createElement("w:commentReference");
    ref.setAttribute("w:id", comment_id);
    ref_run.appendChild(ref);

    // Insert <w:commentRangeStart> immediately before start_element.
    // Insert <w:commentRangeEnd> immediately after end_element.
    // Insert <w:r><w:commentReference/></w:r> immediately after the range end.
    parent_element.insertBefore(range_start, start_element);

    // After insertBefore above, sibling positions shifted. Re-find end_element's next sibling.
    const after_end = end_element.nextSibling;
    if (after_end) {
      parent_element.insertBefore(range_end, after_end);
      parent_element.insertBefore(ref_run, range_end.nextSibling);
    } else {
      parent_element.appendChild(range_end);
      parent_element.appendChild(ref_run);
    }
    return comment_id;
  }

  /**
   * commented_change_granularity="word": anchors each commented edit's ONE
   * comment from its first fragment to its last, in document order. The range
   * markers go beside the outermost fragments, outside every w:ins/w:del, so
   * rejecting any single fragment leaves the rest of the anchor — and the
   * comment with its replies — in place. A group with any failed or skipped
   * fragment gets no comment: that edit already reports as skipped. Revision
   * ids are numbered per part (issue #114), so each group is looked up only in
   * the part its edit resolved into, through one id index per part rather
   * than one walk per group. Python twin.
   */
  private _attach_group_comments(resolved_edits: any[]): void {
    if (this.commented_change_granularity !== "word") return;
    const groups = new Map<string, any[]>();
    const comments = new Map<string, EditCommentValue>();
    const failed = new Set<string>();
    const owner_ids = new Map<any, number>();
    const owner_id = (o: any): number => {
      if (!owner_ids.has(o)) owner_ids.set(o, owner_ids.size);
      return owner_ids.get(o)!;
    };
    for (const [edit] of resolved_edits) {
      // Only fragments that carry the comment form its group: a table edit
      // shares one split id across cells, but its comment belongs to one cell.
      if (edit._group_comment == null) continue;
      const owner = edit._parent_edit_ref || edit;
      // Offsets from the clean and raw mappers share one number space, so the
      // owning edit disambiguates two edits starting at the same offset.
      const key = `${owner_id(owner)}:${edit._split_group_id ?? `e${owner_id(edit)}`}`;
      if (!edit._applied_status) {
        failed.add(key);
        continue;
      }
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(edit);
      if (!comments.has(key)) comments.set(key, edit._group_comment);
    }
    if (!comments.size) return;
    const paragraph_of = (el: Element): Element => {
      let cur: Node | null = el.parentNode;
      while (cur && (cur as Element).tagName !== "w:p") cur = cur.parentNode;
      return cur as Element;
    };
    // The range markers must sit beside a direct child of the paragraph, not
    // inside a w:hyperlink or another author's w:ins that wraps the fragment.
    const ascend = (el: Element, p: Element): Element => {
      let cur: Element = el;
      while (cur.parentNode && cur.parentNode !== p) cur = cur.parentNode as Element;
      return cur;
    };
    const roots = new Map<string, Element>();
    for (const [root, name] of this._story_roots()) roots.set(name, root);
    const indexes = new Map<string, Map<string, [number, Element][]>>();
    for (const [key, comment] of comments) {
      if (failed.has(key)) continue;
      const members = groups.get(key)!;
      const mapper = members[0]._active_mapper_ref || this.mapper;
      const part_path =
        mapper.part_name_at(members[0]._resolved_start_idx || 0) || normalize_part_name(this.doc.part.partname);
      if (!indexes.has(part_path)) indexes.set(part_path, RedlineEngine._revision_marks_by_id(roots.get(part_path)));
      const index = indexes.get(part_path)!;
      // Every id a fragment wrote, not only the reserved ones: a deletion
      // split around a non-adjacent run gets a fresh id of its own.
      const ids = new Set<string>();
      for (const edit of members) {
        for (const rid of [edit._reserved_del_id, edit._reserved_ins_id, ...(edit._written_revision_ids || [])]) {
          if (rid != null && rid !== "") ids.add(String(rid));
        }
      }
      const marks: [number, Element][] = [];
      for (const rid of ids) marks.push(...(index.get(rid) || []));
      marks.sort((a, b) => a[0] - b[0]);
      if (!marks.length) {
        const preview = (comment_text(comment) || "").substring(0, 60);
        this.skipped_details.push(
          `- Warning: the comment "${preview}" was NOT attached: none of its edit's tracked ` +
            "changes could be located to anchor it. The tracked change itself was applied.",
        );
        continue;
      }
      const first = marks[0][1];
      const last = marks[marks.length - 1][1];
      const first_p = paragraph_of(first);
      const last_p = paragraph_of(last);
      const comment_next_before = this.comments_manager.nextId;
      this._attach_comment_spanning(first_p, ascend(first, first_p), last_p, ascend(last, last_p), comment);
      const owner = members[0]._parent_edit_ref || members[0];
      if (!Array.isArray(owner._minted_comment_ids)) owner._minted_comment_ids = [];
      for (let n = comment_next_before; n < this.comments_manager.nextId; n++) {
        if (!owner._minted_comment_ids.includes(String(n))) owner._minted_comment_ids.push(String(n));
      }
    }
  }

  /** Run-level w:ins/w:del of one part by w:id, with each element's document position. Python twin. */
  private static _revision_marks_by_id(root: Element | undefined): Map<string, [number, Element][]> {
    const index = new Map<string, [number, Element][]>();
    if (!root) return index;
    let position = 0;
    const walk = (el: Element) => {
      for (let child = el.firstChild; child; child = child.nextSibling) {
        if (child.nodeType !== 1) continue;
        const c = child as Element;
        if (c.tagName === "w:ins" || c.tagName === "w:del") {
          position++;
          // Only run-level marks inside a paragraph can sit beside a range
          // marker: not a deleted paragraph mark (w:rPr/w:del) nor a tracked
          // table row (w:trPr/w:ins).
          const parent_tag = (c.parentNode as Element | null)?.tagName;
          const in_paragraph = (() => {
            for (let cur: Node | null = c.parentNode; cur; cur = cur.parentNode) {
              if ((cur as Element).tagName === "w:p") return true;
            }
            return false;
          })();
          if (parent_tag !== "w:rPr" && parent_tag !== "w:trPr" && in_paragraph && !is_in_inactive_mc_fallback(c)) {
            const id = c.getAttribute("w:id") || "";
            if (!index.has(id)) index.set(id, []);
            index.get(id)!.push([position, c]);
          }
        }
        walk(c);
      }
    };
    walk(root);
    return index;
  }

  /**
   * Attaches a comment that spans across two different paragraphs (or other block
   * containers). start_element lives inside start_p, end_element lives inside end_p,
   * and the comment is open from start_element through end_element.
   * Ported from Python `RedlineEngine._attach_comment_spanning`.
   */
  private _attach_comment_spanning(
    start_p: Element,
    start_el: Element,
    end_p: Element,
    end_el: Element,
    comment: EditCommentValue | null | undefined,
  ) {
    for (const entry of comment_entries(comment)) {
      this._attach_one_comment_spanning(start_p, start_el, end_p, end_el, entry.text, entry.author);
    }
  }

  private _attach_one_comment_spanning(
    start_p: Element,
    start_el: Element,
    end_p: Element,
    end_el: Element,
    text: string,
    author?: string | null,
  ) {
    if (!text) return;
    if (!start_p || !end_p) return;
    if (
      this._skip_comment_outside_main_story(start_p, text) ||
      this._skip_comment_outside_main_story(end_p, text)
    )
      return;

    const comment_id = this.comments_manager.addComment(
      author || this.author,
      text,
      null,
      this.timestamp,
    );
    const xmlDocStart = start_p.ownerDocument!;
    const xmlDocEnd = end_p.ownerDocument!;

    const range_start = xmlDocStart.createElement("w:commentRangeStart");
    range_start.setAttribute("w:id", comment_id);

    const range_end = xmlDocEnd.createElement("w:commentRangeEnd");
    range_end.setAttribute("w:id", comment_id);

    const ref_run = xmlDocEnd.createElement("w:r");
    const rPr = xmlDocEnd.createElement("w:rPr");
    const rStyle = xmlDocEnd.createElement("w:rStyle");
    rStyle.setAttribute("w:val", "CommentReference");
    rPr.appendChild(rStyle);
    ref_run.appendChild(rPr);

    const ref = xmlDocEnd.createElement("w:commentReference");
    ref.setAttribute("w:id", comment_id);
    ref_run.appendChild(ref);

    // Place range start before start_el.
    start_p.insertBefore(range_start, start_el);

    // Place range end + reference run after end_el.
    const after_end = end_el.nextSibling;
    if (after_end) {
      end_p.insertBefore(range_end, after_end);
      end_p.insertBefore(ref_run, range_end.nextSibling);
    } else {
      end_p.appendChild(range_end);
      end_p.appendChild(ref_run);
    }
  }

  /**
   * Inserts `text` as one or more tracked paragraphs anchored relative to
   * either an existing run or a paragraph. Returns:
   *   { first_node, last_p, last_ins, used_block_mode }
   * where:
   *   - first_node: the first <w:ins> (for inline mode) OR the first new <w:p>
   *     (for block mode). The caller uses this for splicing into the DOM and
   *     for anchoring comments.
   *   - last_p: the last new <w:p> created, if any. null when entirely inline.
   *   - last_ins: the last <w:ins> created (inside the last new <w:p>, or the
   *     sole inline ins). Used as the comment's end anchor.
   *   - used_block_mode: true when the first line carried a heading/list style
   *     marker and we created a new paragraph for it (rather than inlining it).
   *
   * Multi-paragraph rules (only when text contains '\n'):
   *   - Each additional line becomes a new <w:p>, inserted after the anchor
   *     paragraph in document order.
   *   - Each new <w:p> gets a copy of the anchor paragraph's <w:pPr> (so list
   *     numbering / indentation are preserved) unless the line itself starts
   *     with a markdown heading or list marker, which overrides the style.
   *   - Each new <w:p> carries a tracked paragraph-break marker
   *     (<w:pPr><w:rPr><w:ins/></w:rPr></w:pPr>) so Word natively tracks the
   *     paragraph break.
   *   - Each new <w:p>'s content is wrapped in a <w:ins>, with inline bold/
   *     italic markdown parsed via _parse_inline_markdown.
   *
   * The first line:
   *   - If it carries a heading / list marker AND we have a paragraph anchor,
   *     we drop into "block mode": no inline <w:ins>; the first line itself
   *     becomes the first new <w:p>.
   *   - Otherwise we emit a single inline <w:ins> for the first line (current
   *     behaviour) and treat the remaining lines as block extensions.
   *
   * Does NOT attach comments; callers handle that.
   */
  /**
   * Is `p_el` a heading in the sense the text projection uses — i.e. does it
   * render with "#" markers?
   *
   * Style NAMES are not enough: real templates declare their heading-ness as
   * <w:outlineLvl> inside styles.xml under a house name ("LegalNum2L1"), which
   * Word honours and a startsWith("Heading") test does not. is_native_heading
   * resolves the style chain, and is the very function the mapper projects
   * with, so the scrub below cannot drift away from what the agent reads.
   */
  private _is_native_heading_element(p_el: Element): boolean {
    try {
      const part = (this.doc as any).part || this.doc;
      const [style_cache, default_pstyle] = _get_style_cache(part);
      return is_native_heading(
        { _element: p_el } as any,
        style_cache,
        default_pstyle,
      );
    } catch {
      return false;
    }
  }

  private _clone_pPr_scrubbing_headings(
    existing_pPr: Element,
    source_paragraph: Element | null = null,
  ): Element {
    const pPr_clone = existing_pPr.cloneNode(true) as Element;
    const pStyle_el = findChild(pPr_clone, "w:pStyle");
    if (pStyle_el) {
      const style_val = pStyle_el.getAttribute("w:val");
      if (style_val) {
        const is_heading =
          style_val.startsWith("Heading") ||
          style_val === "Title" ||
          style_val.replace(/\s+/g, "").startsWith("Heading") ||
          (source_paragraph !== null &&
            this._is_native_heading_element(source_paragraph));
        if (is_heading) {
          pPr_clone.removeChild(pStyle_el);
        }
      }
    }
    const outlineLvl_el = findChild(pPr_clone, "w:outlineLvl");
    if (outlineLvl_el) {
      pPr_clone.removeChild(outlineLvl_el);
    }
    const rPr_el = findChild(pPr_clone, "w:rPr");
    if (rPr_el) {
      for (const child of Array.from(rPr_el.childNodes)) {
        if (
          child.nodeType === 1 &&
          ((child as Element).tagName === "w:ins" ||
            (child as Element).tagName === "w:del")
        ) {
          rPr_el.removeChild(child);
        }
      }
      const hasRprChildren = Array.from(rPr_el.childNodes).some(
        (n) => n.nodeType === 1,
      );
      if (!hasRprChildren && (!rPr_el.attributes || rPr_el.attributes.length === 0)) {
        pPr_clone.removeChild(rPr_el);
      }
    }
    return pPr_clone;
  }

  private static _is_pipe_table_row(line: string): boolean {
    const s = line.trim();
    return s.startsWith("|") && s.endsWith("|") && (s.match(/\|/g) || []).length >= 2;
  }

  private static _group_markdown_table_blocks(lines: string[]): string[] {
    const grouped: string[] = [];
    let idx = 0;
    while (idx < lines.length) {
      if (RedlineEngine._is_pipe_table_row(lines[idx])) {
        const runRows: string[] = [lines[idx].trim()];
        let j = idx + 1;
        while (
          j < lines.length &&
          (RedlineEngine._is_pipe_table_row(lines[j]) || lines[j] === "")
        ) {
          if (RedlineEngine._is_pipe_table_row(lines[j])) {
            runRows.push(lines[j].trim());
          }
          j++;
        }
        if (runRows.length >= 2) {
          grouped.push(runRows.join("\n"));
          idx = j;
          continue;
        }
      }
      grouped.push(lines[idx]);
      idx++;
    }
    return grouped;
  }

  private static _is_markdown_pipe_table_block(block: string): boolean {
    if (!block.includes("\n")) return false;
    const rows = block
      .split(/\r?\n/)
      .map((ln) => ln.trim())
      .filter(Boolean);
    return (
      rows.length >= 2 &&
      rows.every((r) => RedlineEngine._is_pipe_table_row(r))
    );
  }

  private _build_markdown_table_element(
    block: string,
    reuse_id: string,
    anchor_run: Run | null,
    xmlDoc: Document,
    suppress_emphasis: boolean,
  ): { tbl: Element; last_ins: Element | null } {
    const rawRows = block
      .split(/\r?\n/)
      .map((ln) => ln.trim())
      .filter(Boolean);
    let parsedRows: string[][] = rawRows.map((r) =>
      r
        .slice(1, -1)
        .split("|")
        .map((c) => c.trim()),
    );
    let hasHeader = false;
    if (
      parsedRows.length >= 2 &&
      parsedRows[1].every((c) => c === "" || /^:?-{2,}:?$/.test(c))
    ) {
      hasHeader = true;
      parsedRows = [parsedRows[0], ...parsedRows.slice(2)];
    }
    const numCols = Math.max(1, ...parsedRows.map((r) => r.length));

    const tbl = xmlDoc.createElement("w:tbl");
    const tblPr = xmlDoc.createElement("w:tblPr");
    const tblW = xmlDoc.createElement("w:tblW");
    tblW.setAttribute("w:w", "5000");
    tblW.setAttribute("w:type", "pct");
    tblPr.appendChild(tblW);

    const tblBorders = xmlDoc.createElement("w:tblBorders");
    for (const bName of [
      "top",
      "left",
      "bottom",
      "right",
      "insideH",
      "insideV",
    ]) {
      const bEl = xmlDoc.createElement(`w:${bName}`);
      bEl.setAttribute("w:val", "single");
      bEl.setAttribute("w:sz", "4");
      bEl.setAttribute("w:space", "0");
      bEl.setAttribute("w:color", "BFBFBF");
      tblBorders.appendChild(bEl);
    }
    tblPr.appendChild(tblBorders);
    tbl.appendChild(tblPr);

    const tblGrid = xmlDoc.createElement("w:tblGrid");
    for (let c = 0; c < numCols; c++) {
      tblGrid.appendChild(xmlDoc.createElement("w:gridCol"));
    }
    tbl.appendChild(tblGrid);

    const colPct = String(Math.max(1, Math.floor(5000 / Math.max(1, numCols))));
    let last_ins: Element | null = null;
    for (let rIdx = 0; rIdx < parsedRows.length; rIdx++) {
      const rowCells = parsedRows[rIdx];
      const tr = xmlDoc.createElement("w:tr");
      const trPr = xmlDoc.createElement("w:trPr");
      const isHeaderRow = hasHeader && rIdx === 0;
      if (isHeaderRow) {
        trPr.appendChild(xmlDoc.createElement("w:tblHeader"));
      }
      trPr.appendChild(this._create_track_change_tag("w:ins", "", reuse_id));
      tr.appendChild(trPr);

      for (let cIdx = 0; cIdx < numCols; cIdx++) {
        const cellText = rowCells[cIdx] ?? "";
        const tc = xmlDoc.createElement("w:tc");
        const tcPr = xmlDoc.createElement("w:tcPr");
        const tcW = xmlDoc.createElement("w:tcW");
        tcW.setAttribute("w:w", colPct);
        tcW.setAttribute("w:type", "pct");
        tcPr.appendChild(tcW);
        if (isHeaderRow) {
          const shd = xmlDoc.createElement("w:shd");
          shd.setAttribute("w:val", "clear");
          shd.setAttribute("w:color", "auto");
          shd.setAttribute("w:fill", "F2F2F2");
          tcPr.appendChild(shd);
        }
        tc.appendChild(tcPr);

        const p = xmlDoc.createElement("w:p");
        const cellLine =
          isHeaderRow && cellText && !cellText.startsWith("**")
            ? `**${cellText}**`
            : cellText;
        const cellIns = this._build_tracked_ins_for_line(
          cellLine,
          anchor_run,
          reuse_id,
          xmlDoc,
          suppress_emphasis,
        );
        if (cellIns) {
          p.appendChild(cellIns);
          last_ins = cellIns;
        }
        tc.appendChild(p);
        tr.appendChild(tc);
      }
      tbl.appendChild(tr);
    }

    return { tbl, last_ins };
  }

  private _track_insert_multiline(
    text: string,
    anchor_run: Run | null,
    anchor_paragraph: Paragraph | null,
    reuse_id: string,
    // The attached DOM element the insertion physically follows. anchor_run
    // supplies STYLING and may already be detached (the deletion step clones
    // runs into <w:del> and replaces the originals); suffix relocation for
    // paragraph-splitting insertions keys on this element instead.
    positional_anchor_el: Element | null = null,
    // When the edit declares explicit emphasis markers, the markers are
    // authoritative: strip inherited bold/italic from the anchor style
    // (QA 2026-07-19 F-02).
    suppress_emphasis: boolean = false,
    // True when the caller will attach the insertion BEFORE the anchor
    // (paragraph-start insertions): the anchor itself then belongs to the
    // relocating suffix (hunt-profile counterexample, 2026-07-19 —
    // "00." + insert "0.\n\n0 " must read "0.\n\n0 00.", never
    // "0.00.\n\n0 "). Mirrors the Python engine.
    insert_before: boolean = false,
  ): {
    first_node: Element | null;
    last_p: Element | null;
    last_ins: Element | null;
    used_block_mode: boolean;
  } {
    if (!text) {
      return {
        first_node: null,
        last_p: null,
        last_ins: null,
        used_block_mode: false,
      };
    }

    const xmlDoc = this.doc.part._element.ownerDocument!;
    const lines = RedlineEngine._group_markdown_table_blocks(
      text.split(/[\r\n]+/),
    );

    // Resolve the containing <w:p> (current_p) for the anchor.
    let current_p: Element | null = null;
    if (anchor_paragraph !== null) {
      current_p = anchor_paragraph._element;
    } else if (anchor_run !== null) {
      let walker: Element | null = anchor_run._element;
      while (walker && walker.tagName !== "w:p") {
        walker = walker.parentNode as Element | null;
      }
      current_p = walker;
    }

    // Suffix nodes: content that follows the anchor inside current_p. When
    // the inserted text carries paragraph breaks, this content belongs in
    // the LAST new paragraph. The positional anchor is attached to the
    // DOM, and the insertion lands immediately after it, so its following
    // child-of-paragraph siblings are exactly the suffix.
    const suffix_nodes: Element[] = [];
    const relocatable = new Set(["w:r", "w:ins", "w:del"]);
    // insert_before with a RUN anchor: the insertion precedes the anchor, so
    // the anchor run itself is part of the suffix. (The explicit
    // positional_anchor_el is only passed by flows that insert AFTER it.)
    const pos_from_positional =
      positional_anchor_el && positional_anchor_el.parentNode
        ? positional_anchor_el
        : null;
    const pos_from_anchor_run =
      anchor_run !== null && anchor_run._element.parentNode
        ? anchor_run._element
        : null;
    const pos_source = pos_from_positional ?? pos_from_anchor_run;
    const suffix_includes_anchor =
      insert_before && pos_from_positional === null && pos_from_anchor_run !== null;
    if (current_p !== null && pos_source !== null) {
      let pos_anchor: Element | null = pos_source;
      while (pos_anchor && pos_anchor.parentNode !== current_p) {
        pos_anchor = pos_anchor.parentNode as Element | null;
        if (pos_anchor === current_p) {
          pos_anchor = null;
          break;
        }
      }
      if (pos_anchor) {
        let nxt: Node | null = suffix_includes_anchor
          ? pos_anchor
          : pos_anchor.nextSibling;
        while (nxt) {
          if (nxt.nodeType === 1 && relocatable.has((nxt as Element).tagName)) {
            suffix_nodes.push(nxt as Element);
          }
          nxt = nxt.nextSibling;
        }
      }
    } else if (current_p !== null && insert_before) {
      // No attached anchor run at all (paragraph-anchored insertion at
      // paragraph START): everything in the host paragraph follows the
      // insertion point, so it all relocates (mirrors the Python engine).
      let child = current_p.firstChild;
      while (child) {
        if (
          child.nodeType === 1 &&
          relocatable.has((child as Element).tagName)
        ) {
          suffix_nodes.push(child as Element);
        }
        child = child.nextSibling;
      }
    }

    // Drop the trailing empty line ONLY when there is no suffix to relocate.
    // "foo\n\nbar\n\n" splits to ['foo', '', 'bar', '']; without a suffix
    // the trailing empty is just a terminator, but with one it is the fresh
    // destination paragraph the suffix moves into.
    while (
      lines.length > 1 &&
      lines[lines.length - 1] === "" &&
      suffix_nodes.length === 0
    ) {
      lines.pop();
    }
    if (lines.length === 0) {
      return {
        first_node: null,
        last_p: null,
        last_ins: null,
        used_block_mode: false,
      };
    }

    // Inspect the first line for heading/list markers.
    const [first_clean, first_style] = this._parse_markdown_style(lines[0]);
    const have_paragraph_context = current_p !== null;
    // Block conversion additionally requires a REAL line break in the source
    // text. Without one the text is by construction a fragment spliced into an
    // existing paragraph, and a leading "- "/"* "/"# " is literal content, not
    // a block marker. Word-diffing makes this routine: modify
    // "Product" -> "Product - Draft" trims the common prefix and hands us the
    // fragment " - Draft", which _parse_markdown_style reads as a bullet. Left
    // ungated, that silently split the paragraph, minted a numbered
    // ListParagraph, ate the "- " as a fabricated marker, and still reported
    // status "applied". Note the em-dash spelling was never affected, so the
    // corruption tracked the punctuation an author chose.
    const have_line_break = /[\r\n]/.test(text);
    const first_is_table = RedlineEngine._is_markdown_pipe_table_block(lines[0]);
    const block_mode =
      (first_style !== null || first_is_table) &&
      have_paragraph_context &&
      have_line_break;

    let first_node: Element | null = null;
    let inline_ins: Element | null = null;

    // ---- INLINE PATH for the first line (when NOT in block mode) ----
    if (!block_mode) {
      inline_ins = this._build_tracked_ins_for_line(
        first_clean === lines[0] ? lines[0] : lines[0],
        anchor_run,
        reuse_id,
        xmlDoc,
        suppress_emphasis,
      );
      first_node = inline_ins;
      // Caller will attach `inline_ins` to the DOM later — keep it for now.
    }

    // ---- BLOCK PATH for the first line (when in block mode) ----
    // Block-mode first line is just the first extension paragraph below.
    const remaining_lines = block_mode ? lines : lines.slice(1);

    // If there's nothing to do beyond inline, we're done.
    if (remaining_lines.length === 0) {
      return {
        first_node,
        last_p: null,
        last_ins: inline_ins,
        used_block_mode: false,
      };
    }

    if (!current_p) {
      // Multi-paragraph insertion needs a paragraph context. Without one, fall
      // back to the inline result we already built.
      return {
        first_node,
        last_p: null,
        last_ins: inline_ins,
        used_block_mode: false,
      };
    }

    const parent_body = current_p.parentNode as Element | null;
    if (!parent_body) {
      return {
        first_node,
        last_p: null,
        last_ins: inline_ins,
        used_block_mode: false,
      };
    }

    const insertAfterEl = (newNode: Element, ref: Element) => {
      parent_body.insertBefore(newNode, ref.nextSibling);
    };

    let last_p: Element | null = null;
    let last_ins: Element | null = null;
    let after: Element = current_p;

    const has_relocated_suffix = !block_mode && suffix_nodes.length > 0;
    const orig_pilcrow_marks: Element[] = [];
    if (has_relocated_suffix) {
      let cur_pPr = findChild(current_p, "w:pPr");
      if (!cur_pPr) {
        cur_pPr = xmlDoc.createElement("w:pPr");
        current_p.insertBefore(cur_pPr, current_p.firstChild);
      }
      let cur_rPr = findChild(cur_pPr, "w:rPr");
      if (cur_rPr) {
        for (const child of Array.from(cur_rPr.childNodes)) {
          if (
            child.nodeType === 1 &&
            ((child as Element).tagName === "w:ins" ||
              (child as Element).tagName === "w:del")
          ) {
            cur_rPr.removeChild(child);
            orig_pilcrow_marks.push(child as Element);
          }
        }
      } else {
        cur_rPr = xmlDoc.createElement("w:rPr");
        cur_pPr.appendChild(cur_rPr);
      }
      const cur_ins_mark = this._create_track_change_tag("w:ins", "", reuse_id);
      cur_rPr.insertBefore(cur_ins_mark, cur_rPr.firstChild);
    }

    for (let i = 0; i < remaining_lines.length; i++) {
      const raw_line = remaining_lines[i];
      if (RedlineEngine._is_markdown_pipe_table_block(raw_line)) {
        const { tbl, last_ins: tbl_ins } = this._build_markdown_table_element(
          raw_line,
          reuse_id,
          anchor_run,
          xmlDoc,
          suppress_emphasis,
        );
        insertAfterEl(tbl, after);
        after = tbl;
        if (tbl_ins) last_ins = tbl_ins;
        if (!first_node) first_node = tbl;
        continue;
      }
      const [clean_text, style_name] = this._parse_markdown_style(raw_line);

      const new_p = xmlDoc.createElement("w:p");

      if (style_name) {
        // Heading or list style was explicitly authored: replace pPr entirely.
        this._set_paragraph_style(new_p, style_name);
      } else {
        // Inherit pPr from the anchor paragraph (preserves list numbering).
        // A clone the scrub emptied (the source's only child was its
        // paragraph-mark rPr) is not written: `<w:pPr/>` is an empty
        // property container (stetdoc empty_properties).
        const existing_pPr = findChild(current_p, "w:pPr");
        if (existing_pPr) {
          const cloned = this._clone_pPr_scrubbing_headings(existing_pPr, current_p);
          if (cloned.attributes.length > 0 || Array.from(cloned.childNodes).some((n) => n.nodeType === 1)) {
            new_p.appendChild(cloned);
          }
        }
      }

      const is_last_line = i === remaining_lines.length - 1;
      if (!(has_relocated_suffix && is_last_line)) {
        // Track the paragraph break itself as an insertion.
        let pPr = findChild(new_p, "w:pPr");
        if (!pPr) {
          pPr = xmlDoc.createElement("w:pPr");
          new_p.insertBefore(pPr, new_p.firstChild);
        }
        let rPr = findChild(pPr, "w:rPr");
        if (!rPr) {
          rPr = xmlDoc.createElement("w:rPr");
          pPr.appendChild(rPr);
        }
        const ins_mark = this._create_track_change_tag("w:ins", "", reuse_id);
        rPr.insertBefore(ins_mark, rPr.firstChild);
      } else if (orig_pilcrow_marks.length > 0) {
        let pPr = findChild(new_p, "w:pPr");
        if (!pPr) {
          pPr = xmlDoc.createElement("w:pPr");
          new_p.insertBefore(pPr, new_p.firstChild);
        }
        let rPr = findChild(pPr, "w:rPr");
        if (!rPr) {
          rPr = xmlDoc.createElement("w:rPr");
          pPr.appendChild(rPr);
        }
        for (let m = orig_pilcrow_marks.length - 1; m >= 0; m--) {
          rPr.insertBefore(orig_pilcrow_marks[m], rPr.firstChild);
        }
      }

      // Build the content <w:ins>.
      const content_ins = this._build_tracked_ins_for_line(
        clean_text,
        anchor_run,
        reuse_id,
        xmlDoc,
        suppress_emphasis,
      );
      if (content_ins) {
        new_p.appendChild(content_ins);
      }

      insertAfterEl(new_p, after);
      after = new_p;
      last_p = new_p;
      last_ins = content_ins;

      // In block mode (or if the inline line was completely empty), the first new paragraph IS first_node.
      if (!first_node) {
        first_node = new_p;
      }
    }

    // Relocate the suffix into the last new paragraph: the paragraph break
    // the insertion introduced splits current_p at the anchor, so everything
    // after the anchor continues in the final inserted paragraph.
    if (!block_mode && last_p && suffix_nodes.length > 0) {
      for (const node of suffix_nodes) {
        node.parentNode?.removeChild(node);
        last_p.appendChild(node);
      }
    }

    return { first_node, last_p, last_ins, used_block_mode: block_mode };
  }

  /**
   * Builds a single tracked-insert wrapper (<w:ins>) containing one or more
   * <w:r> elements representing the inline markdown segments of `line_text`.
   * Returns null if line_text is empty.
   */
  private _build_tracked_ins_for_line(
    line_text: string,
    anchor_run: Run | null,
    reuse_id: string,
    xmlDoc: Document,
    suppress_emphasis: boolean = false,
  ): Element | null {
    if (!line_text && line_text !== "") return null;
    const ins = this._create_track_change_tag("w:ins", "", reuse_id);
    const segments = this._parse_inline_markdown(line_text);
    if (segments.length === 0) {
      return null;
    }
    for (const [segText, segProps] of segments) {
      const r = xmlDoc.createElement("w:r");
      // Inherit run formatting from the anchor so partial replacements inside
      // a styled span keep the style (matching Word's type-into-selection
      // behavior and the Python engine — the old blanket strip made
      // "Important" -> "Critical" inside a bold span come out unstyled).
      if (anchor_run && anchor_run._element) {
        const anchor_rPr = findChild(anchor_run._element, "w:rPr");
        if (anchor_rPr) {
          const clone = anchor_rPr.cloneNode(true) as Element;
          // Always strip vanish / strike (invisible inserts) and italic
          // (BUG-23-2: an inserted replacement must not silently inherit the
          // surrounding italic styling). Bold is preserved — it usually
          // carries structural meaning (headings, defined terms) — UNLESS
          // the edit's own markers are authoritative (QA 2026-07-19 F-02):
          // `**X**` -> `_X_` must yield italic-only, `**X**` -> `X` plain.
          // Mirrors the Python engine's _track_insert_inline exactly.
          const strip_tags = ["w:vanish", "w:strike", "w:dstrike", "w:i", "w:iCs"];
          if (suppress_emphasis) {
            strip_tags.push("w:b", "w:bCs");
          }
          for (const tag of strip_tags) {
            const found = findChild(clone, tag);
            if (found) clone.removeChild(found);
          }
          const hasCloneChildren = Array.from(clone.childNodes).some(
            (n) => n.nodeType === 1,
          );
          if (hasCloneChildren || (clone.attributes && clone.attributes.length > 0)) {
            r.appendChild(clone);
          }
        }
      }
      this._apply_run_props(r, segProps, false);
      this._append_run_text(r, segText);
      ins.appendChild(r);
    }
    return ins;
  }

  private _parse_markdown_style(text: string): [string, string | null] {
    const stripped_text = text.trimStart();

    if (stripped_text.startsWith("#")) {
      let level = 0;
      let temp = stripped_text;
      while (temp.startsWith("#")) {
        level++;
        temp = temp.substring(1);
      }
      if (temp.startsWith(" ")) return [temp.trim(), `Heading ${level}`];
    }

    if (stripped_text.startsWith("* ") || stripped_text.startsWith("- ")) {
      return [stripped_text.substring(2).trim(), "List Paragraph"];
    }

    // Numbered lists: the projection emits ordered items with a CONSTANT
    // "1. " marker (Markdown renumbers), so only that exact shape converts
    // back into a list style. Any other leading number ("2024. Year in
    // review", "3. Clause text") is literal document text. Continuation
    // items inside an existing list anchor keep full "\d+." handling via
    // the list-anchored insertion path.
    const match = stripped_text.match(/^1\.\s+/);
    if (match) {
      return [stripped_text.substring(match[0].length).trim(), "List Number"];
    }

    return [text, null];
  }

  /**
   * True when this edit's target or replacement text carries explicit
   * bold/italic markers, making the markers AUTHORITATIVE for the inserted
   * runs' formatting. Replacing `**X**` with `_X_` must yield italic-only
   * text, and replacing `**X**` with `X` must yield plain text — inheriting
   * the replaced span's run properties on top of (or instead of) the
   * requested markers silently produces the wrong document while the report
   * claims success (QA 2026-07-19 F-02). Plain-text edits (no markers on
   * either side) keep inheriting the context style so partial replacements
   * inside a styled span never lose formatting.
   */
  private _edit_declares_emphasis(edit: any): boolean {
    for (const text of [edit?.target_text, edit?.new_text]) {
      if (!text || (!text.includes("**") && !text.includes("_"))) continue;
      const segments = this._parse_inline_markdown(text);
      if (segments.some(([, props]: [string, any]) => props && Object.keys(props).length > 0)) {
        return true;
      }
    }
    return false;
  }

  private _is_escaped(text: string, pos: number): boolean {
    let count = 0;
    let p = pos - 1;
    while (p >= 0 && text[p] === "\\") {
      count++;
      p--;
    }
    return count % 2 === 1;
  }

  private _unescape_markdown(text: string): string {
    return text.replace(/\\([\\*_])/g, "$1");
  }

  private _is_word_char(c: string): boolean {
    return /[\p{L}\p{N}_]/u.test(c);
  }

  private _is_space(c: string): boolean {
    if (c === "\ufeff") return false;
    return (
      /^\s$/u.test(c) || c === "\u0085" || (c >= "\u001c" && c <= "\u001f")
    );
  }

  /**
   * Returns the character ending immediately before index `pos`, as a whole
   * code point ("" when `pos` is at the start of the string).
   *
   * Python indexes `str` by code point while JavaScript indexes by UTF-16 code
   * unit, so `text[pos - 1]` hands a lone surrogate to the character-class
   * predicates whenever the neighbour is non-BMP: `_is_word_char` then reports
   * false for astral letters and digits and emphasis fires where Python
   * suppresses it. Stepping back over a surrogate pair keeps both engines
   * inspecting the same character.
   */
  private _prev_char(text: string, pos: number): string {
    if (pos <= 0) return "";
    const low = text.charCodeAt(pos - 1);
    if (low >= 0xdc00 && low <= 0xdfff && pos - 2 >= 0) {
      const high = text.charCodeAt(pos - 2);
      if (high >= 0xd800 && high <= 0xdbff) {
        return text.slice(pos - 2, pos);
      }
    }
    return text[pos - 1];
  }

  /**
   * Returns the character starting at index `pos`, as a whole code point
   * ("" when `pos` is past the end of the string). Code-point counterpart to
   * `_prev_char`; see there for why raw indexing is not enough.
   */
  private _next_char(text: string, pos: number): string {
    if (pos >= text.length) return "";
    const high = text.charCodeAt(pos);
    if (high >= 0xd800 && high <= 0xdbff && pos + 1 < text.length) {
      const low = text.charCodeAt(pos + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        return text.slice(pos, pos + 2);
      }
    }
    return text[pos];
  }

  private _find_next_emphasis(
    text: string,
  ): [number, number, "bold" | "italic", string] | null {
    const n = text.length;
    let i = 0;
    while (i < n) {
      // Check for bold opening: **
      if (
        i + 1 < n &&
        text.substring(i, i + 2) === "**" &&
        !this._is_escaped(text, i)
      ) {
        if (
          i + 2 < n &&
          text[i + 2] !== "*" &&
          !this._is_space(this._next_char(text, i + 2))
        ) {
          let j = i + 2;
          while (j + 1 < n) {
            if (
              text.substring(j, j + 2) === "**" &&
              !this._is_escaped(text, j)
            ) {
              if (!this._is_space(this._prev_char(text, j))) {
                const inner = text.substring(i + 2, j);
                if (inner && !/^[*]+$/.test(inner)) {
                  return [i, j + 2, "bold", inner];
                }
              }
              j += 2;
            } else {
              j++;
            }
          }
        }
      }

      // Check for italic opening: _
      if (text[i] === "_" && !this._is_escaped(text, i)) {
        const isPrevUnderscore = i > 0 && text[i - 1] === "_";
        const isNextUnderscore = i + 1 < n && text[i + 1] === "_";
        const isPrevWord =
          i > 0 && this._is_word_char(this._prev_char(text, i));
        const isNextSpace =
          i + 1 === n || this._is_space(this._next_char(text, i + 1));

        if (
          !isPrevUnderscore &&
          !isNextUnderscore &&
          !isPrevWord &&
          !isNextSpace
        ) {
          let j = i + 1;
          while (j < n) {
            if (text[j] === "_" && !this._is_escaped(text, j)) {
              const isClosePrevSpace = this._is_space(this._prev_char(text, j));
              const isClosePrevUnderscore = text[j - 1] === "_";
              const isCloseNextUnderscore = j + 1 < n && text[j + 1] === "_";
              const isCloseNextWord =
                j + 1 < n && this._is_word_char(this._next_char(text, j + 1));

              if (
                !isClosePrevSpace &&
                !isClosePrevUnderscore &&
                !isCloseNextUnderscore &&
                !isCloseNextWord
              ) {
                const inner = text.substring(i + 1, j);
                if (inner && !/^[_]+$/.test(inner)) {
                  return [i, j + 1, "italic", inner];
                }
              }
            }
            j++;
          }
        }
      }

      i++;
    }

    return null;
  }

  private _parse_inline_markdown(
    text: string,
    baseStyle: any = {},
  ): [string, any][] {
    if (!text) return [];

    const match = this._find_next_emphasis(text);
    if (!match) {
      return [[this._unescape_markdown(text), baseStyle]];
    }

    const [start, end, tagType, innerContent] = match;
    const preText = text.substring(0, start);
    const postText = text.substring(end);

    const results: [string, any][] = [];
    if (preText) {
      results.push([this._unescape_markdown(preText), baseStyle]);
    }

    const newStyle = { ...baseStyle };
    if (tagType === "bold") {
      newStyle.bold = true;
    } else {
      newStyle.italic = true;
    }

    results.push(...this._parse_inline_markdown(innerContent, newStyle));
    results.push(...this._parse_inline_markdown(postText, baseStyle));

    return results;
  }

  private static readonly CT_RPR_ORDER: readonly string[] = [
    "w:ins",
    "w:del",
    "w:moveFrom",
    "w:moveTo",
    "w:rStyle",
    "w:rFonts",
    "w:b",
    "w:bCs",
    "w:i",
    "w:iCs",
    "w:caps",
    "w:smallCaps",
    "w:strike",
    "w:dstrike",
    "w:outline",
    "w:shadow",
    "w:emboss",
    "w:imprint",
    "w:noProof",
    "w:snapToGrid",
    "w:vanish",
    "w:webHidden",
    "w:color",
    "w:spacing",
    "w:w",
    "w:kern",
    "w:position",
    "w:sz",
    "w:szCs",
    "w:highlight",
    "w:u",
    "w:effect",
    "w:bdr",
    "w:shd",
    "w:fitText",
    "w:vertAlign",
    "w:rtl",
    "w:cs",
    "w:em",
    "w:lang",
    "w:eastAsianLayout",
    "w:specVanish",
    "w:oMath",
    "w:rPrChange",
  ];

  private _insert_rpr_child(rPr: Element, child: Element): void {
    const targetRank = RedlineEngine.CT_RPR_ORDER.indexOf(child.tagName);
    if (targetRank === -1) {
      rPr.appendChild(child);
      return;
    }
    for (const existing of Array.from(rPr.childNodes)) {
      if (existing.nodeType !== 1) continue;
      const existingRank = RedlineEngine.CT_RPR_ORDER.indexOf(
        (existing as Element).tagName,
      );
      if (existingRank > targetRank || existingRank === -1) {
        rPr.insertBefore(child, existing);
        return;
      }
    }
    rPr.appendChild(child);
  }

  private _apply_run_props(
    runElement: Element,
    props: any,
    suppressInherited: boolean = false,
  ) {
    if (!props) {
      if (!suppressInherited) return;
      props = {};
    }

    let rPr = findChild(runElement, "w:rPr");
    const hasAnyProp =
      props.bold ||
      props.italic ||
      props.underline ||
      props.strike ||
      props.color;
    if (!rPr && (hasAnyProp || suppressInherited)) {
      const doc = runElement.ownerDocument!;
      rPr = doc.createElement("w:rPr");
      runElement.insertBefore(rPr, runElement.firstChild);
    }

    if (rPr) {
      const doc = runElement.ownerDocument!;
      if (props.bold) {
        let b = findChild(rPr, "w:b");
        if (!b) {
          b = doc.createElement("w:b");
          this._insert_rpr_child(rPr, b);
        }
        b.setAttribute("w:val", "1");
      } else if (suppressInherited) {
        for (const tag of ["w:b", "w:bCs"]) {
          const el = findChild(rPr, tag);
          if (el) rPr.removeChild(el);
        }
      }

      if (props.italic) {
        let i = findChild(rPr, "w:i");
        if (!i) {
          i = doc.createElement("w:i");
          this._insert_rpr_child(rPr, i);
        }
        i.setAttribute("w:val", "1");
      } else if (suppressInherited) {
        for (const tag of ["w:i", "w:iCs"]) {
          const el = findChild(rPr, tag);
          if (el) rPr.removeChild(el);
        }
      }

      if (props.strike) {
        let strike = findChild(rPr, "w:strike");
        if (!strike) {
          strike = doc.createElement("w:strike");
          this._insert_rpr_child(rPr, strike);
        }
      }

      if (props.underline) {
        let u = findChild(rPr, "w:u");
        if (!u) {
          u = doc.createElement("w:u");
          this._insert_rpr_child(rPr, u);
        }
        u.setAttribute(
          "w:val",
          typeof props.underline === "string" ? props.underline : "single",
        );
      }

      if (props.color) {
        let color = findChild(rPr, "w:color");
        if (!color) {
          color = doc.createElement("w:color");
          this._insert_rpr_child(rPr, color);
        }
        color.setAttribute("w:val", String(props.color).replace(/^#/, ""));
      }

      const hasElChildren = Array.from(rPr.childNodes).some(
        (n) => n.nodeType === 1,
      );
      if (!hasElChildren && (!rPr.attributes || rPr.attributes.length === 0)) {
        runElement.removeChild(rPr);
      }
    }
  }

  /**
   * Replaces (or creates) a paragraph's <w:pPr> with a single <w:pStyle> entry
   * pointing at `style_name`. Strips any existing pPr to avoid layering a new
   * heading style on top of a previous list/heading configuration.
   *
   * In Python, the style id is resolved via doc.styles[style_name].style_id and
   * falls back to stripping spaces. Node has no equivalent style cache exposed
   * on `doc`, so we always use the simple "strip spaces" fallback: "Heading 1"
   * becomes the style id "Heading1", "List Number" becomes "ListNumber", etc.
   * This matches python-docx's default style-id convention for the built-in
   * paragraph styles and is what Word writes by default.
   */
  private _set_paragraph_style(
    p_element: Element,
    style_name: string,
    // When set, the restyle targets an EXISTING paragraph and must be a
    // tracked revision: a <w:pPrChange> carrying the ORIGINAL paragraph
    // properties is emitted under this revision id, so reject can restore
    // them and accept strips the record (QA 2026-07-23 F1a). New paragraphs
    // created by an insertion pass null — their style is part of the
    // insertion itself.
    track_change_id: string | null = null,
  ) {
    const xmlDoc = p_element.ownerDocument!;

    const existing_pPr = findChild(p_element, "w:pPr");
    if (existing_pPr) {
      p_element.removeChild(existing_pPr);
    }

    const pPr = xmlDoc.createElement("w:pPr");
    const pStyle = xmlDoc.createElement("w:pStyle");
    const style_id = style_name.replace(/\s+/g, "");
    pStyle.setAttribute("w:val", style_id);
    pPr.appendChild(pStyle);

    // A ListParagraph style alone renders as indented text with NO bullet —
    // Word needs a resolvable w:numPr pointing at a bullet numbering
    // definition (QA 2026-07-23 F5a/b). "List Number" ("1. " continuations)
    // deliberately keeps its historical style-only behavior (AI_CONTEXT §11).
    if (style_id === "ListParagraph") {
      const bullet_num_id = this._ensure_bullet_num_id();
      if (bullet_num_id) {
        const numPr = xmlDoc.createElement("w:numPr");
        const ilvl = xmlDoc.createElement("w:ilvl");
        ilvl.setAttribute("w:val", "0");
        const numId = xmlDoc.createElement("w:numId");
        numId.setAttribute("w:val", bullet_num_id);
        numPr.appendChild(ilvl);
        numPr.appendChild(numId);
        pPr.appendChild(numPr);
      }
    }

    if (track_change_id !== null) {
      const change = this._create_track_change_tag(
        "w:pPrChange",
        "",
        track_change_id,
      );
      const original = (
        existing_pPr
          ? existing_pPr.cloneNode(true)
          : xmlDoc.createElement("w:pPr")
      ) as Element;
      const old_change = findChild(original, "w:pPrChange");
      if (old_change) original.removeChild(old_change);
      change.appendChild(original);
      // pPrChange is the LAST child of pPr per the OOXML schema.
      pPr.appendChild(change);
    }

    // pPr is the first child of <w:p> per OOXML schema.
    p_element.insertBefore(pPr, p_element.firstChild);
  }

  // OPC plumbing for word/numbering.xml (created on demand for F5 bullets).
  private static readonly _NUMBERING_CT =
    "application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml";
  private static readonly _NUMBERING_RT =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering";

  /**
   * Returns the w:numId of a bullet numbering definition, creating whatever
   * is missing (QA 2026-07-23 F5a/b):
   *   - word/numbering.xml exists with a bullet abstractNum → reuse the
   *     first w:num referencing it (minting a w:num if none does);
   *   - word/numbering.xml exists without one → add a minimal single-level
   *     bullet abstractNum + num;
   *   - no word/numbering.xml → create the part (with [Content_Types].xml
   *     override + document relationship) holding a minimal bullet
   *     definition.
   * Invalidates the package-level numbering cache so projections resolve
   * the fresh numId immediately.
   */
  private _ensure_bullet_num_id(): string | null {
    const pkg = this.doc.pkg as any;
    const w_ns = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";

    const bullet_lvl_xml =
      `<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/>` +
      `<w:lvlText w:val=""/><w:lvlJc w:val="left"/>` +
      `<w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr>` +
      `<w:rPr><w:rFonts w:ascii="Symbol" w:hAnsi="Symbol" w:hint="default"/></w:rPr>` +
      `</w:lvl>`;

    let part = pkg.parts.find(
      (p: any) =>
        String(p.partname).replace(/^\//, "") === "word/numbering.xml",
    );
    if (!part) {
      const xml =
        `<w:numbering xmlns:w="${w_ns}">` +
        `<w:abstractNum w:abstractNumId="0">` +
        `<w:multiLevelType w:val="singleLevel"/>` +
        bullet_lvl_xml +
        `</w:abstractNum>` +
        `<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>` +
        `</w:numbering>`;
      try {
        part = pkg.addPart(
          "/word/numbering.xml",
          RedlineEngine._NUMBERING_CT,
          xml,
        );
        this.doc.relateTo(part, RedlineEngine._NUMBERING_RT);
      } catch (e) {
        console.error("Failed to create word/numbering.xml", e);
        return null;
      }
      delete pkg._adeu_numbering_cache;
      delete pkg._adeu_numbering_defs;
      return "1";
    }

    const root = part._element as Element;
    const abstracts = findAllDescendants(root, "w:abstractNum");
    const nums = findAllDescendants(root, "w:num");

    let bullet_abstract: string | null = null;
    for (const abs of abstracts) {
      const a_id = abs.getAttribute("w:abstractNumId");
      if (a_id === null) continue;
      for (const lvl of findAllDescendants(abs, "w:lvl")) {
        if ((lvl.getAttribute("w:ilvl") || "0") !== "0") continue;
        const fmt = findChild(lvl, "w:numFmt");
        if (fmt && fmt.getAttribute("w:val") === "bullet") {
          bullet_abstract = a_id;
        }
        break;
      }
      if (bullet_abstract !== null) break;
    }

    let max_num_id = 0;
    for (const num of nums) {
      const nid = parseInt(num.getAttribute("w:numId") || "0", 10);
      if (!isNaN(nid) && nid > max_num_id) max_num_id = nid;
    }

    const xmlDoc = root.ownerDocument!;
    if (bullet_abstract !== null) {
      for (const num of nums) {
        const ref = findChild(num, "w:abstractNumId");
        if (ref && ref.getAttribute("w:val") === bullet_abstract) {
          const nid = num.getAttribute("w:numId");
          if (nid && nid !== "0") return nid;
        }
      }
      // A bullet abstractNum exists but nothing references it: mint a num.
      const num = xmlDoc.createElement("w:num");
      num.setAttribute("w:numId", String(max_num_id + 1));
      const ref = xmlDoc.createElement("w:abstractNumId");
      ref.setAttribute("w:val", bullet_abstract);
      num.appendChild(ref);
      root.appendChild(num);
      delete pkg._adeu_numbering_cache;
      delete pkg._adeu_numbering_defs;
      return String(max_num_id + 1);
    }

    // No bullet definition at all: add abstractNum + num. abstractNum
    // elements must precede w:num elements in numbering.xml.
    let max_abs_id = -1;
    for (const abs of abstracts) {
      const aid = parseInt(abs.getAttribute("w:abstractNumId") || "-1", 10);
      if (!isNaN(aid) && aid > max_abs_id) max_abs_id = aid;
    }
    const abstract = xmlDoc.createElement("w:abstractNum");
    abstract.setAttribute("w:abstractNumId", String(max_abs_id + 1));
    const mlt = xmlDoc.createElement("w:multiLevelType");
    mlt.setAttribute("w:val", "singleLevel");
    abstract.appendChild(mlt);
    const lvl = xmlDoc.createElement("w:lvl");
    lvl.setAttribute("w:ilvl", "0");
    const start = xmlDoc.createElement("w:start");
    start.setAttribute("w:val", "1");
    lvl.appendChild(start);
    const numFmt = xmlDoc.createElement("w:numFmt");
    numFmt.setAttribute("w:val", "bullet");
    lvl.appendChild(numFmt);
    const lvlText = xmlDoc.createElement("w:lvlText");
    lvlText.setAttribute("w:val", "");
    lvl.appendChild(lvlText);
    const lvlJc = xmlDoc.createElement("w:lvlJc");
    lvlJc.setAttribute("w:val", "left");
    lvl.appendChild(lvlJc);
    const lvl_pPr = xmlDoc.createElement("w:pPr");
    const ind = xmlDoc.createElement("w:ind");
    ind.setAttribute("w:left", "720");
    ind.setAttribute("w:hanging", "360");
    lvl_pPr.appendChild(ind);
    lvl.appendChild(lvl_pPr);
    const lvl_rPr = xmlDoc.createElement("w:rPr");
    const rFonts = xmlDoc.createElement("w:rFonts");
    rFonts.setAttribute("w:ascii", "Symbol");
    rFonts.setAttribute("w:hAnsi", "Symbol");
    rFonts.setAttribute("w:hint", "default");
    lvl_rPr.appendChild(rFonts);
    lvl.appendChild(lvl_rPr);
    abstract.appendChild(lvl);

    const first_num = nums.find((n) => n.parentNode === root) || null;
    if (first_num) root.insertBefore(abstract, first_num);
    else root.appendChild(abstract);

    const num = xmlDoc.createElement("w:num");
    num.setAttribute("w:numId", String(max_num_id + 1));
    const ref = xmlDoc.createElement("w:abstractNumId");
    ref.setAttribute("w:val", String(max_abs_id + 1));
    num.appendChild(ref);
    root.appendChild(num);
    delete pkg._adeu_numbering_cache;
    delete pkg._adeu_numbering_defs;
    return String(max_num_id + 1);
  }

  private _anchor_reply_comment(parent_id: string, new_id: string) {
    const docEl = this.doc.part._element.ownerDocument!;

    const starts = findAllDescendants(
      this.doc.element,
      "w:commentRangeStart",
    ).filter((n) => n.getAttribute("w:id") === parent_id);
    if (starts.length === 0) return;
    const parent_start = starts[0];

    const new_start = docEl.createElement("w:commentRangeStart");
    new_start.setAttribute("w:id", new_id);
    insertAfter(new_start, parent_start);

    const ends = findAllDescendants(
      this.doc.element,
      "w:commentRangeEnd",
    ).filter((n) => n.getAttribute("w:id") === parent_id);
    if (ends.length === 0) return;
    const parent_end = ends[0];

    const parent_refs = findAllDescendants(
      this.doc.element,
      "w:commentReference",
    ).filter((n) => n.getAttribute("w:id") === parent_id);

    let insertion_point = parent_end;
    if (parent_refs.length > 0) {
      const ref_el = parent_refs[0];
      if (
        ref_el.parentNode &&
        (ref_el.parentNode as Element).tagName === "w:r"
      ) {
        insertion_point = ref_el.parentNode as Element;
      }
    }

    const new_end = docEl.createElement("w:commentRangeEnd");
    new_end.setAttribute("w:id", new_id);
    insertAfter(new_end, insertion_point);

    const ref_run = docEl.createElement("w:r");
    const rPr = docEl.createElement("w:rPr");
    const rStyle = docEl.createElement("w:rStyle");
    rStyle.setAttribute("w:val", "CommentReference");
    rPr.appendChild(rStyle);
    ref_run.appendChild(rPr);

    const ref = docEl.createElement("w:commentReference");
    ref.setAttribute("w:id", new_id);
    ref_run.appendChild(ref);

    insertAfter(ref_run, new_end);
  }
  /** Returns how many comment BODIES were deleted. A comment wrapping a
   *  change that is being removed loses its anchor AND its body, whoever
   *  authored it — keeping the body while stripping the anchors leaves an
   *  orphaned, invisible comment in word/comments.xml, which is silent data
   *  loss (QA round 3, finding 1.1/3.4; Python-engine parity). Callers that
   *  must PRESERVE comments (accept of an insertion, reject of a deletion —
   *  the wrapped text survives) simply do not call this. Deletions are
   *  counted so apply_review_actions' comments-before/after diff reports
   *  each removal by id. */
  private _clean_wrapping_comments(element: Element): number {
    let deleted = 0;
    let first_node: Element = element;
    while (true) {
      const prev = getPreviousElement(first_node);
      if (prev && (prev.tagName === "w:ins" || prev.tagName === "w:del")) {
        first_node = prev;
      } else {
        break;
      }
    }

    let last_node: Element = element;
    while (true) {
      const nxt = getNextElement(last_node);
      if (nxt && (nxt.tagName === "w:ins" || nxt.tagName === "w:del")) {
        last_node = nxt;
      } else {
        break;
      }
    }

    const starts_to_remove: Element[] = [];
    let prev = getPreviousElement(first_node);
    while (prev) {
      if (prev.tagName === "w:commentRangeStart") {
        starts_to_remove.push(prev);
        prev = getPreviousElement(prev);
      } else if (prev.tagName === "w:rPr" || prev.tagName === "w:pPr") {
        prev = getPreviousElement(prev);
      } else {
        break;
      }
    }

    const ends_to_remove: Element[] = [];
    let nxt = getNextElement(last_node);
    while (nxt) {
      if (nxt.tagName === "w:commentRangeEnd") {
        ends_to_remove.push(nxt);
        nxt = getNextElement(nxt);
      } else if (
        nxt.tagName === "w:r" &&
        findAllDescendants(nxt, "w:commentReference").length > 0
      ) {
        ends_to_remove.push(nxt);
        nxt = getNextElement(nxt);
      } else if (nxt.tagName === "w:commentReference") {
        ends_to_remove.push(nxt);
        nxt = getNextElement(nxt);
      } else {
        break;
      }
    }

    const end_ids = new Set<string>();
    for (const e of ends_to_remove) {
      if (e.tagName === "w:commentRangeEnd") {
        const eid = e.getAttribute("w:id");
        if (eid) end_ids.add(eid);
      } else {
        let ref = findAllDescendants(e, "w:commentReference")[0];
        if (!ref && e.tagName === "w:commentReference") ref = e;
        if (ref) {
          const eid = ref.getAttribute("w:id");
          if (eid) end_ids.add(eid);
        }
      }
    }

    for (const s of starts_to_remove) {
      const c_id = s.getAttribute("w:id");
      if (c_id && end_ids.has(c_id)) {
        this.comments_manager.deleteComment(c_id);
        deleted++;
        if (s.parentNode) s.parentNode.removeChild(s);
        for (const e of ends_to_remove) {
          let e_id: string | null = null;
          if (e.tagName === "w:commentRangeEnd") {
            e_id = e.getAttribute("w:id");
          } else {
            let ref = findAllDescendants(e, "w:commentReference")[0];
            if (!ref && e.tagName === "w:commentReference") ref = e;
            if (ref) e_id = ref.getAttribute("w:id");
          }
          if (e_id === c_id && e.parentNode) {
            e.parentNode.removeChild(e);
          }
        }
      }
    }
    return deleted;
  }

  /** Returns how many comment bodies were deleted. */
  private _delete_comments_in_element(element: Element): number {
    let deleted = 0;
    const refs = findAllDescendants(element, "w:commentReference");
    for (const ref of refs) {
      const c_id = ref.getAttribute("w:id");
      if (c_id) {
        this.comments_manager.deleteComment(c_id);
        deleted++;
        for (const tag of ["w:commentRangeStart", "w:commentRangeEnd"]) {
          const nodes = findAllDescendants(this.doc.element, tag);
          for (const node of nodes) {
            if (node.getAttribute("w:id") === c_id && node.parentNode) {
              node.parentNode.removeChild(node);
            }
          }
        }
      }
    }
    return deleted;
  }

  /** [intersecting, at_start, at_end] control stacks for a changed range. */
  private _control_gate_context(
    mapper: any,
    start: number,
    length: number,
  ): [SdtInfo[], SdtInfo[], SdtInfo[]] {
    const intersecting =
      typeof mapper?.controls_intersecting === "function"
        ? mapper.controls_intersecting(start, length)
        : [];
    const at_start =
      typeof mapper?.controls_at === "function" ? mapper.controls_at(start) : [];
    const at_end =
      typeof mapper?.controls_at === "function"
        ? mapper.controls_at(Math.max(start + length - 1, start))
        : [];
    return [intersecting, at_start, at_end];
  }

  /**
   * Would this edit dissolve `info`'s wrapper rather than empty it?
   *
   * G2 protects a control's EXISTENCE, not its text: emptying a delete-locked
   * control is allowed and leaves the wrapper with an empty pair (A3.3). Only
   * a deletion that also consumes text outside the control would have to hoist
   * the wrapper away, so the test is "covers all of the content AND reaches
   * past it".
   */
  private _deletes_entire_control(
    mapper: any,
    info: SdtInfo,
    start: number,
    length: number,
    final_new: string,
  ): boolean {
    if (final_new.trim() !== "") return false;
    const ranges: [number, number, SdtInfo][] = mapper?.control_ranges ?? [];
    const rng = ranges.find((r) => r[2] === info);
    if (!rng) return false;
    const [c_start, c_end] = rng;
    const covers_all = start <= c_start && start + length >= c_end;
    const reaches_outside = start < c_start || start + length > c_end;
    return covers_all && reaches_outside;
  }

  /**
   * Run the CC-4 gate matrix over one resolved edit; first failure wins.
   *
   * Order is deliberate, most-fundamental first: document protection binds
   * regardless of where the edit lands, so it is checked before anything about
   * the control; then the two category errors that no override can reasonably
   * bypass (bound content, placeholder ghosts), because telling the caller
   * "this text is not what you think it is" is more useful than telling them a
   * lock stopped them; then the lock gates; then structure.
   *
   * Python twin: RedlineEngine._check_control_gates.
   */
  private _check_control_gates(
    edit_number: number,
    edit: any,
    mapper: any,
    start: number,
    length: number,
    final_target: string = "",
    final_new: string = "",
    known_controls: SdtInfo[] | null = null,
    from_set_field: boolean = false,
  ): string | null {
    const overrides = this.gate_overrides;
    const infos: SdtInfo[] = Array.from(
      (mapper?._sdt_infos as Map<any, SdtInfo> | undefined)?.values() ?? [],
    );
    let [intersecting, at_start, at_end] = this._control_gate_context(
      mapper,
      start,
      length,
    );
    if (known_controls !== null) {
      // A `set_field` names its target; it does not infer it from a range.
      // That matters for an EMPTY control, whose content span is zero-length,
      // so nothing intersects it - and G5 would then refuse the fill as "body
      // text outside a content control", the single most common legitimate
      // operation under forms protection.
      intersecting = known_controls;
    }

    const is_comment_only =
      !!edit.comment && (edit.new_text || "") === (edit.target_text || "");

    let err = checkProtectionBlocksEdit(edit_number, this.protection, {
      controls: intersecting,
      isCommentOnly: is_comment_only,
      overrides,
    });
    if (err) return err;
    // Comment-only edits mutate no text, so the tracking guarantee that G5's
    // untracked-write gate defends is not at stake for them.
    if (!is_comment_only) {
      err = checkUntrackedWrite(edit_number, this.protection, overrides);
      if (err) return err;
    }

    // G8 works off the target string, not the range: an empty control has no
    // content spans to intersect (see gates.checkPlaceholderTarget).
    err = checkPlaceholderTarget(edit_number, edit.target_text || "", infos);
    if (err) return err;

    if (intersecting.length === 0) return null;

    // G13 refuses TEXT edits to bound content and recommends set_field.
    // Running it against a set_field would refuse the recommendation.
    if (!from_set_field) {
      err = checkBoundControl(edit_number, intersecting);
      if (err) return err;
    }
    err = checkCheckboxEdit(
      edit_number,
      intersecting,
      edit.target_text || "",
      edit.new_text || "",
    );
    if (err) return err;
    err = checkContentLock(edit_number, intersecting, overrides);
    if (err) return err;
    err = checkGroupRegion(edit_number, intersecting, overrides);
    if (err) return err;
    for (const info of intersecting) {
      if (this._deletes_entire_control(mapper, info, start, length, final_new)) {
        err = checkDeleteLock(edit_number, [info], true, overrides);
        if (err) return err;
      }
    }

    // G15: a merge is what makes a wall crossing structural rather than
    // segmentable. Without a paragraph break being consumed, a crossing is
    // G14's business (auto-segment), not a refusal.
    if (final_target.includes("\n\n") && !final_new.includes("\n\n")) {
      const crossed = crossedControlWalls(intersecting, at_start, at_end);
      err = checkBlockMergeAcrossControl(edit_number, crossed);
      if (err) return err;
    }

    // G14: the edit is valid on both sides of a wall it crosses, so it
    // applies — the word-level sub-edit splitter already lands each half on
    // its own side. What was missing is the disclosure: an agent that asked to
    // change text "in CC:3" and silently got a change half outside it has been
    // told something untrue by omission.
    const crossed = crossedControlWalls(intersecting, at_start, at_end);
    if (crossed.length > 0) {
      edit._warning = segmentationNote(crossed);
    }

    // Record what an override let through, for the report disclosure.
    if (overrides.ignore_control_locks) {
      for (const info of intersecting) {
        if (info.contentLocked || info.cls === "group") {
          if (!this._overridden_controls.includes(info)) {
            this._overridden_controls.push(info);
          }
        }
      }
    }
    return null;
  }

  /**
   * The apply-path subset of the gate matrix; a reason string, or null.
   *
   * Only the document-property gates run here — content locks, group regions,
   * data binding and protection. Deliberately not the whole matrix: G8 and G11
   * depend on the target STRING, and G14/G15 on the edit's shape, none of
   * which a positionally-pinned edit has resolved in a form this layer can
   * trust. Those stay validate-only, exactly as the paragraph-merge refusal
   * does.
   */
  private _apply_gate_refusal(
    mapper: any,
    start: number,
    length: number,
    fromSetField: boolean = false,
  ): string | null {
    const overrides = this.gate_overrides;
    if (
      isProtectionActive(this.protection) &&
      !overrides.ignore_document_protection &&
      this.protection.edit === "readOnly"
    ) {
      return "document is read-only protected";
    }
    const controls: SdtInfo[] =
      typeof mapper?.controls_intersecting === "function"
        ? mapper.controls_intersecting(start, length)
        : [];
    if (controls.length === 0) return null;
    // G13 refuses TEXT edits to bound content and points the caller at
    // set_field. A fill desugars into pinned ModifyText sub-edits, so without
    // this exemption the backstop would refuse the very operation the error
    // recommends - and the recommendation would be a dead end. set_field is
    // safe here precisely because it dual-writes the store, which is the
    // whole reason the text path is not. Mirrors the Python engine (674c8c0).
    const bound = controls.find((i) => i.bound);
    if (bound && !fromSetField) return `${describeControl(bound)} is data-bound`;
    if (overrides.ignore_control_locks) return null;
    const locked = controls.find((i) => i.contentLocked);
    if (locked) return `${describeControl(locked)} is content-locked`;
    return null;
  }

  private _resolve_structural_table_edit(edit: any): {
    sub_edits: Array<[any, string | null]>;
    err_msg: string | null;
  } {
    let matches = this.mapper.drop_virtual_only_matches(
      this.mapper.find_all_match_indices(edit.target_text),
    );
    let resolved_mapper = this.mapper;
    if (matches.length === 0) {
      if (!this.clean_mapper) {
        this.clean_mapper = new DocumentMapper(this.doc, true, false, this.resolve_numbering);
      }
      matches = this.clean_mapper.drop_virtual_only_matches(
        this.clean_mapper.find_all_match_indices(edit.target_text),
      );
      resolved_mapper = this.clean_mapper;
    }

    if (matches.length === 0) {
      const target_snippet = (edit.target_text || "").trim().substring(0, 40);
      return {
        sub_edits: [],
        err_msg: `- Failed to apply structural edit targeting: '${target_snippet}...'`,
      };
    }

    const match_mode = edit.match_mode || "strict";
    const unique_matches: [number, number][] = [];
    const seen_trs = new Set<any>();

    for (const match of matches) {
      const start_idx = match[0];
      const [anchor_run, anchor_para] = resolved_mapper.get_insertion_anchor(start_idx, false);
      let target_element: Element | null = null;
      if (anchor_run) target_element = anchor_run._element;
      else if (anchor_para) target_element = anchor_para._element;

      let tr: Element | null = target_element;
      while (tr && tr.tagName !== "w:tr") tr = tr.parentNode as Element;

      if (tr && !seen_trs.has(tr)) {
        seen_trs.add(tr);
        unique_matches.push(match);
      }
    }

    if (unique_matches.length === 0) {
      const target_snippet = (edit.target_text || "").trim().substring(0, 40);
      return {
        sub_edits: [],
        err_msg: `- Failed to locate row target: '${target_snippet}...'`,
      };
    }

    let matches_to_apply = unique_matches;
    if (match_mode === "strict" || match_mode === "first") {
      matches_to_apply = unique_matches.slice(0, 1);
    }

    const sub_edits: Array<[any, string | null]> = [];
    if (match_mode === "all" || matches_to_apply.length > 1) {
      for (const m of matches_to_apply) {
        const sub_edit = {
          ...edit,
          _resolved_start_idx: m[0],
          _active_mapper_ref: resolved_mapper,
          _parent_edit_ref: edit,
        };
        sub_edits.push([sub_edit, null]);
      }
    } else {
      edit._resolved_start_idx = matches_to_apply[0][0];
      edit._active_mapper_ref = resolved_mapper;
      sub_edits.push([edit, null]);
    }

    return { sub_edits, err_msg: null };
  }

  private _validate_set_field_edit(edit: any, edit_idx: number): string[] {
    const errors: string[] = [];
    let hits: FieldEntry[];
    try {
      hits = this._resolve_set_field_targets(edit);
    } catch (e: any) {
      return [`- Edit ${edit_idx} Failed: ${e?.message ?? e}`];
    }

    let refusal: string | null = null;
    for (const entry of hits) {
      const info = this._sdt_info_for_ordinal(entry.ordinal);
      refusal = refuseClass(info ? info.cls : entry.cls_word, entry.ordinal);
      if (!refusal && info) refusal = refuseValue(info, entry.ordinal, edit.value);
      if (refusal) {
        return [`- Edit ${edit_idx} Failed: ${refusal}`];
      }
    }

    for (const entry of hits) {
      const span = this._cc_content_range(entry.ordinal);
      const info = this._sdt_info_for_ordinal(entry.ordinal);
      if (!span) {
        if (!info || info.cls !== "checkbox") continue;
        const wanted = parseCheckboxValue(edit.value);
        const cbCurrent = info.checked ? CHECKBOX_STATES[1] : CHECKBOX_STATES[0];
        const cbNew = wanted ? CHECKBOX_STATES[1] : CHECKBOX_STATES[0];
        const cbErr = this._check_control_gates(
          edit_idx,
          { type: "modify", target_text: cbCurrent, new_text: cbNew, comment: null } as any,
          this.mapper,
          0,
          0,
          cbCurrent,
          cbNew,
          [info],
          true,
        );
        if (cbErr) {
          errors.push(cbErr);
          break;
        }
        continue;
      }
      const [start, end] = span;
      const current = this.mapper.full_text.slice(start, end);
      const probe: any = {
        type: "modify",
        target_text: current,
        new_text: edit.value,
        comment: edit.comment ?? null,
      };
      probe._parent_edit_ref = edit;
      const gate_err = this._check_control_gates(
        edit_idx,
        probe,
        this.mapper,
        start,
        end - start,
        current,
        edit.value,
        info ? [info] : null,
        true,
      );
      if (gate_err) {
        errors.push(gate_err);
        break;
      }
    }

    return errors;
  }

  public validate_edits(edits: any[], index_offset: number = 0): string[] {
    const errors: string[] = [];
    if (!this.mapper.full_text) this.mapper["_build_map"]();

    errors.push(...validate_edit_strings(edits, index_offset));

    for (let i = 0; i < edits.length; i++) {
      const edit = edits[i];
      if (typeof edit !== "object" || edit === null) {
        errors.push(
          `- Edit ${i + 1 + index_offset} Failed: Invalid change format. Expected a JSON object, but received a primitive ${typeof edit}. Do not pass raw strings.`,
        );
        continue;
      }
      // Caller-pinned indexes (e.g. generate_edits_from_text output) resolve
      // by position, not content: ambiguity / not-found checks are meaningless
      // for them and false-positive whenever the target coincidentally matches
      // unrelated text (a comment timestamp, an earlier redline). The
      // string-shape checks above still apply. Checked BEFORE the empty-target
      // rejection below: pinned pure insertions legitimately carry no target.
      if (edit.type === "set_field") {
        errors.push(...this._validate_set_field_edit(edit, i + 1 + index_offset));
        continue;
      }
      if (
        (edit._match_start_index !== undefined &&
          edit._match_start_index !== null) ||
        (edit._resolved_start_idx !== undefined &&
          edit._resolved_start_idx !== null)
      )
        continue;
      // QA 2026-07-23 F2: a text-anchored edit with an empty (or
      // whitespace-only) anchor can never resolve — reject it up front so the
      // transactional contract applies, instead of "skipping" it at apply
      // time while the rest of the batch saves.
      if (
        edit.target_text === undefined ||
        edit.target_text === null ||
        !String(edit.target_text).trim()
      ) {
        if (edit.type === "insert_row") {
          errors.push(
            `- Edit ${i + 1 + index_offset} Failed: insert_row requires target_text (text inside an ` +
              "existing row to anchor on) and cells (the new row's cell values).",
          );
        } else if (edit.type === "delete_row") {
          errors.push(
            `- Edit ${i + 1 + index_offset} Failed: delete_row requires target_text (text inside ` +
              "the row to delete).",
          );
        } else {
          // Wording mirrors the Python engine exactly.
          errors.push(
            `- Edit ${i + 1 + index_offset} Failed: target_text is empty. Pure insertions are expressed as a ` +
              "replacement: put the text immediately around the insertion point in target_text " +
              "and repeat it (plus the new text) in new_text.",
          );
        }
        continue;
      }

      // QA 2026-07-23 customer C3: a modify whose new_text is ABSENT
      // (undefined/null — NOT the explicit empty string, which means delete)
      // is either an annotation or a mistake. With a comment it is the
      // pure-comment form (new_text == target_text): coalescing the missing
      // field to "" would silently DELETE the sentence and hang the comment
      // on the deletion. Without a comment there is nothing to interpret —
      // reject instead of silently deleting. Mirrors the Python boundary
      // normalization (_normalize_comment_only_modify_in_place).
      if (
        edit.type === "modify" &&
        (edit.new_text === undefined || edit.new_text === null)
      ) {
        if (edit.comment && String(edit.comment).trim()) {
          edit.new_text = edit.target_text;
        } else {
          errors.push(
            `- Edit ${i + 1 + index_offset} Failed: modify requires new_text (an empty string deletes ` +
              "the target; to attach a comment without changing the text, supply the comment " +
              "and omit new_text).",
          );
          continue;
        }
      }

      const is_regex = (edit as any).regex || false;
      const match_mode = (edit as any).match_mode || "strict";

      if (is_regex) {
        // An unparsable pattern must be diagnosed as a regex problem. Without
        // this check it falls through the matcher's silent guard and surfaces
        // as "target text not found", sending the user hunting for a typo in
        // the document instead of in the pattern (QA 2026-07-19 F-13).
        try {
          compileRegexWithInlineFlags(edit.target_text);
        } catch (regex_err: any) {
          errors.push(
            `- Edit ${i + 1 + index_offset} Failed: target_text is not a valid regular expression ` +
              `(${regex_err?.message ?? regex_err}). Fix the pattern, or set "regex": false to ` +
              "match the text literally.",
          );
          continue;
        }
      }

      // Matches covering ONLY virtual projection text (meta bubbles,
      // timestamps, style markers) are phantoms: they can neither be edited
      // nor legitimately ambiguate a real match — a target of "4" was
      // rejected as "appears 8 times" because comment-bubble timestamps
      // matched (QA 2026-07-19 ADEU-QA-002 C).
      let matches = this.mapper.drop_virtual_only_matches(
        this.mapper.find_all_match_indices(edit.target_text, is_regex),
      );
      let activeText = this.mapper.full_text;
      let target_mapper = this.mapper;

      if (matches.length === 0) {
        if (!this.clean_mapper)
          this.clean_mapper = new DocumentMapper(this.doc, true, false, this.resolve_numbering);
        matches = this.clean_mapper.drop_virtual_only_matches(
          this.clean_mapper.find_all_match_indices(edit.target_text, is_regex),
        );
        if (matches.length > 0) {
          activeText = this.clean_mapper.full_text;
          target_mapper = this.clean_mapper;
        }
      }

      // BUG-23-5: a copy of the target that lives entirely inside a tracked
      // deletion (<w:del>) is not a live, editable occurrence and must not
      // count toward ambiguity. Drop matches whose overlapping real text is
      // exclusively deleted. Only applies to the raw mapper (the clean mapper
      // already omits deleted text).
      if (activeText === this.mapper.full_text && matches.length > 0) {
        const liveMatches = matches.filter(([start, length]) => {
          const realSpans = this.mapper.spans.filter(
            (s) => s.run !== null && s.end > start && s.start < start + length,
          );
          // Virtual-only matches were already dropped above; here we only
          // skip matches buried entirely inside tracked deletions.
          if (realSpans.length === 0) return true;
          return realSpans.some((s) => !s.del_id);
        });
        matches = liveMatches;
      }

      let is_deleted_text = false;
      const deleted_authors = new Set<string>();

      if (matches.length === 0) {
        if (!this.original_mapper) {
          this.original_mapper = new DocumentMapper(this.doc, false, true, this.resolve_numbering);
        }
        const orig_matches = this.original_mapper.drop_virtual_only_matches(
          this.original_mapper.find_all_match_indices(
            edit.target_text,
            is_regex,
          ),
        );
        if (orig_matches.length > 0) {
          is_deleted_text = true;
          for (const [start, length] of orig_matches) {
            const spans = this.original_mapper.spans.filter(
              (s) => s.end > start && s.start < start + length,
            );
            for (const s of spans) {
              if (s.run !== null) {
                let parent = s.run._element as Node | null;
                while (parent) {
                  if (
                    parent.nodeType === 1 &&
                    (parent as Element).tagName === "w:del"
                  ) {
                    const auth = (parent as Element).getAttribute("w:author");
                    if (auth) {
                      deleted_authors.add(auth);
                    }
                    break;
                  }
                  parent = parent.parentNode;
                }
              }
            }
          }
        }
      }

      if (matches.length === 0) {
        if (is_deleted_text) {
          const author_phrase =
            deleted_authors.size > 0
              ? `by ${Array.from(deleted_authors).sort().join(", ")}`
              : "by an existing revision";
          errors.push(
            `- Edit ${i + 1 + index_offset} Failed: Target text matches text inside a tracked deletion ${author_phrase}. Reject/accept that change first or target the active replacement text instead.`,
          );
        } else {
          const hint = this._nearest_match_hint(edit.target_text, is_regex);
          errors.push(
            `- Edit ${i + 1 + index_offset} Failed: Target text not found in document:\n  "${truncate_middle(edit.target_text, REPORT_ECHO_CAP)}"${hint}`,
          );
        }
      } else if (matches.length > 1 && match_mode === "strict") {
        if (edit.target_text.includes("|")) {
          matches = matches.slice(0, 1);
        } else {
          const positions: [number, number][] = matches.map(
            ([start, length]) => [start, start + length],
          );
          errors.push(
            format_ambiguity_error(
              i + 1 + index_offset,
              edit.target_text,
              activeText,
              positions,
            ),
          );
        }
      }

      // BUG-23-4: when the effective (context-trimmed) target spans a
      // paragraph boundary with real body text on BOTH sides, we must reject
      // the modification to prevent silent corruption of the paragraph structure.
      if (matches.length === 1) {
        const [m_start, m_len] = matches[0];
        const matched = activeText.substring(m_start, m_start + m_len);
        const aligned_new = RedlineEngine._restore_matched_list_prefix(
          target_mapper,
          m_start,
          matched,
          edit.target_text,
          edit.new_text || "",
        );
        const with_markers = RedlineEngine._reinject_anchor_markers(
          target_mapper,
          m_start,
          m_len,
          edit.target_text,
          aligned_new,
        );
        if (with_markers === null) {
          errors.push(
            `- Edit ${i + 1 + index_offset} Failed: target_text runs across a hyperlink or cross-reference whose visible text the replacement changes or removes. Keep that text unchanged and edit only around it, or copy the marker exactly as read_docx shows it ([text](url) for a hyperlink) into both target_text and new_text.`,
          );
          continue;
        }
        const effective_new = with_markers;
        const [pfx, sfx] = trim_common_context(matched, effective_new);
        const t_end = matched.length - sfx;
        const final_target = matched.substring(pfx, t_end);
        const final_new = effective_new.substring(pfx, effective_new.length - sfx);

        // QA 2026-07-18 C1: the projection flattens headers, body, footers
        // and notes into one string, but a text edit whose matched span
        // covers real text from two different OPC parts cannot be applied
        // without putting content in the wrong part — including the
        // insertion shape, whose anchor point at the part gap is inherently
        // ambiguous. Refuse the RAW match range outright and ask for a
        // single-part anchor. (Single-part documents skip the scan.)
        const multi_part_doc =
          target_mapper.part_ranges.filter((r) => r[1] > r[0]).length > 1;
        const raw_span_parts = multi_part_doc
          ? Array.from(
              new Set(
                target_mapper.spans
                  .filter(
                    (s) =>
                      s.run !== null &&
                      s.end > m_start &&
                      s.start < m_start + m_len,
                  )
                  .map((s) => s.part_index),
              ),
            ).sort((a, b) => a - b)
          : [];
        if (raw_span_parts.length > 1) {
          const kinds = raw_span_parts
            .map((pi) => target_mapper.part_kind_of(pi) || "?")
            .join(" → ");
          errors.push(
            `- Edit ${i + 1 + index_offset} Failed: target_text spans a structural document-part ` +
              `boundary (${kinds}). Headers, body, footers and footnotes are separate ` +
              "Word parts — an edit cannot cross between them. Anchor the edit on text " +
              "within a single part (split it into one edit per part if both sides " +
              "must change).",
          );
        } else if (raw_span_parts.length === 1) {
          const header_error = this._header_block_error(
            i + 1 + index_offset,
            target_mapper,
            raw_span_parts[0],
            final_target,
            final_new,
          );
          if (header_error) errors.push(header_error);
        }

        // QA 2026-07-18 M5: image markers are read-only projections. Only
        // the CHANGED span matters — markers sitting untouched in the
        // shared context are fine.
        const eff_start = m_start + pfx;
        const eff_end = m_start + m_len - sfx;

        // CC-4 content-control gates (spec-gates §2). Same shape as the
        // part-boundary refusal above, for the same reason: a control wall is
        // a place where an edit that looks fine in the flattened projection
        // cannot be applied to the XML.
        //
        // The CHANGED range (eff_*), not the raw match, so shared context
        // reaching into a locked control does not by itself refuse the edit —
        // the caller is not modifying it. This is the image-marker gate's
        // rule, not the part gate's: the part gate uses the raw range because
        // the insertion ANCHOR is ambiguous at a part gap, which has no
        // analogue here.
        const gate_error = this._check_control_gates(
          i + 1 + index_offset,
          edit,
          target_mapper,
          eff_start,
          Math.max(eff_end - eff_start, 0),
          final_target,
          final_new,
        );
        if (gate_error) errors.push(gate_error);
        if (eff_end > eff_start) {
          const overlapping = target_mapper.spans.filter(
            (s) =>
              s.end > eff_start &&
              s.start < eff_end &&
              (s.run !== null || s.text.trim() !== ""),
          );
          if (overlapping.some((s) => (s as any).is_image_marker)) {
            errors.push(
              `- Edit ${i + 1 + index_offset} Failed: the target overlaps a read-only image marker ` +
                "(![alt](docx-image:N)). Images cannot be edited or removed via text " +
                "replacement — target the text around the image instead.",
            );
          }
        }

        // QA 2026-07-18 H4: comments can only be anchored in the main
        // document story. A comment-only edit (target == new) whose match
        // lives in a header/footer/footnote has no effect Word or
        // LibreOffice could render — refuse it clearly.
        if (edit.comment && (edit.new_text || "") === (edit.target_text || "")) {
          const kind_here = target_mapper.part_kind_at(m_start);
          if (kind_here !== null && kind_here !== "body") {
            errors.push(
              `- Edit ${i + 1 + index_offset} Failed: comments cannot be anchored inside a ${kind_here} ` +
                "part — Word only supports comments in the main document body. Comment on " +
                "the related body text instead.",
            );
          }
        }

        // QA 2026-07-18 C2: a replacement may not smuggle new pipe-delimited
        // row lines into a table cell. Rows are structural; adding one
        // requires the insert_row operation.
        if (
          RedlineEngine._introduces_table_row_text(
            target_mapper,
            m_start,
            m_len,
            final_target,
            final_new,
          )
        ) {
          errors.push(
            `- Edit ${i + 1 + index_offset} Failed: new_text introduces a pipe-delimited row line inside ` +
              "a table. Text replacement cannot create table rows — use the structured " +
              `'insert_row' operation instead (e.g. {"type": "insert_row", ` +
              `"target_text": "<anchor row text>", "cells": ["...", "..."]}).`,
          );
        }

        if (final_target.includes("\n\n")) {
          // A *balanced* multi-paragraph modification (target and replacement
          // carry the same number of paragraph breaks) is safe: it is split
          // into one sub-edit per paragraph segment and applied, leaving the
          // structural \n\n breaks untouched. Only reject when the paragraph
          // structure would actually change (a merge or split), which cannot be
          // expressed as a per-paragraph text replacement. See
          // _pre_resolve_heuristic_edit.
          const balanced =
            matched.split("\n\n").length === effective_new.split("\n\n").length;
          if (!balanced) {
            if (final_new.includes("\n\n")) {
              const parts = matched.split("\n\n");
              if (
                parts.length >= 2 &&
                parts[0].trim() !== "" &&
                parts[parts.length - 1].trim() !== ""
              ) {
                errors.push(
                  `- Edit ${i + 1 + index_offset} Failed: target_text spans a paragraph boundary with body text on both sides. The paragraph break is a structural element, not literal text, so it cannot be replaced as a single span without corrupting the document. Split this into one edit per paragraph.`,
                );
              }
            } else {
              const parts = final_target.split("\n\n");
              if (
                parts.length >= 2 &&
                parts[0].trim() !== "" &&
                parts[parts.length - 1].trim() !== ""
              ) {
                errors.push(
                  `- Edit ${i + 1 + index_offset} Failed: target_text spans a paragraph boundary with body text on both sides. The paragraph break is a structural element, not literal text, so it cannot be replaced as a single span without corrupting the document. Split this into one edit per paragraph.`,
                );
              }
            }
          }
        }
      }

      for (const [start, length] of matches) {
        // Filter spans from the SAME mapper the match indices came from
        // (target_mapper may be the clean mapper); using this.mapper.spans here
        // would read a different coordinate space and miss the foreign <w:ins>
        // overlap for clean-mapper-resolved targets — silently letting a
        // partial straddle through. (Python filters target_mapper.spans too.)
        const spans = target_mapper.spans.filter(
          (s) => s.end > start && s.start < start + length,
        );
        const insAuthorsToIds = new Map<string, Set<string>>();
        const commentAuthorsToIds = new Map<string, Set<string>>();
        // Does any real (run-backed) text in the target lie OUTSIDE a foreign
        // insertion? If so the target only partially overlaps the insertion and
        // replacing it as one span would straddle the <w:ins> boundary — that
        // case must still be refused.
        let hasNonForeignRealText = false;
        for (const s of spans) {
          if (s.run === null) continue;
          let isForeignIns = false;
          if (s.ins_id) {
            const insNodes = findAllDescendants(
              this.doc.element,
              "w:ins",
            ).filter((n) => n.getAttribute("w:id") === s.ins_id);
            if (insNodes.length > 0) {
              const auth = insNodes[0].getAttribute("w:author");
              if (auth && auth !== this.author) {
                if (!insAuthorsToIds.has(auth)) {
                  insAuthorsToIds.set(auth, new Set());
                }
                insAuthorsToIds.get(auth)!.add(s.ins_id);
                isForeignIns = true;
              }
            }
          }
          if (!isForeignIns) hasNonForeignRealText = true;
        }
        for (const s of spans) {
          if (s.comment_ids) {
            for (const cid of s.comment_ids) {
              const c_data = this.mapper.comments_map[cid];
              if (c_data && c_data.author && c_data.author !== this.author) {
                if (!commentAuthorsToIds.has(c_data.author)) {
                  commentAuthorsToIds.set(c_data.author, new Set());
                }
                commentAuthorsToIds.get(c_data.author)!.add(`Com:${cid}`);
              }
            }
          }
        }
        if (insAuthorsToIds.size > 0) {
          // A single (strict/first) modification whose target lies ENTIRELY
          // inside foreign-authored insertion(s) is allowed: track_delete_run
          // splits the enclosing <w:ins> and nests the change, producing valid
          // tracked-change XML. Refuse the remaining cases — match_mode "all"
          // fan-outs and partial overlaps that straddle the insertion
          // boundary.
          const fullyWithinForeignIns = !hasNonForeignRealText;
          if (
            !(
              (match_mode === "strict" || match_mode === "first") &&
              fullyWithinForeignIns
            )
          ) {
            // Keep the hint bounded: naming every author and every id
            // makes the refusal grow without limit, blowing the message
            // token budget. One author with up to two ids is enough to
            // act on; the rest are summarised as a count.
            const sortedAuthors = Array.from(insAuthorsToIds.keys()).sort();
            const namedAuthor = sortedAuthors[0];
            const authorIds = Array.from(insAuthorsToIds.get(namedAuthor)!);
            const sortedIds = authorIds.sort((a, b) => {
              const numA = /^\d+$/.test(a) ? parseInt(a, 10) : 0;
              const numB = /^\d+$/.test(b) ? parseInt(b, 10) : 0;
              if (numA !== numB) return numA - numB;
              return a.localeCompare(b);
            });
            const firstTargetId =
              sortedIds.length > 0 ? `Chg:${sortedIds[0]}` : null;
            const idHints = sortedIds
              .slice(0, 2)
              .map((cid) => `Chg:${cid}`)
              .join(", ");
            let hintSuffix = idHints ? ` (e.g. ${idHints})` : "";
            if (sortedAuthors.length > 1) {
              hintSuffix += ` (+${sortedAuthors.length - 1} more)`;
            }
            const acceptJson = firstTargetId
              ? `{"type": "accept", "target_id": "${firstTargetId}"}`
              : "";
            const advice =
              match_mode === "all" && fullyWithinForeignIns
                ? 'or use match_mode="strict" or "first", or scope your edit outside of it.'
                : "or scope your edit outside of it.";
            const head = `- Edit ${i + 1 + index_offset} Failed: Modification targets an active insertion from another author (`;
            const tail = `${hintSuffix}). Accept first with ${acceptJson} ${advice}`;
            const authorBudget = GUARD_MESSAGE_CAP - head.length - tail.length;
            const msg = head + clamp_text(namedAuthor, authorBudget) + tail;
            errors.push(clamp_text(msg, GUARD_MESSAGE_CAP));
            continue;
          }
        }
        // Foreign comment ranges do NOT block deliberate single-occurrence
        // edits: amending body text under a colleague's comment is a normal
        // review workflow, and the comment anchor survives the tracked change.
        // Only blind match_mode="all" fan-outs are refused, so a bulk
        // replacement cannot silently sweep through another author's
        // annotations (transactional rollback).
        if (commentAuthorsToIds.size > 0 && match_mode === "all") {
          const authorHints: string[] = [];
          const sortedCommentAuthors = Array.from(
            commentAuthorsToIds.keys(),
          ).sort();
          for (const auth of sortedCommentAuthors) {
            const cids = Array.from(commentAuthorsToIds.get(auth)!);
            const sortedCids = cids.sort((a, b) => {
              const numAStr = a.split(":").pop() || "";
              const numBStr = b.split(":").pop() || "";
              const numA = /^\d+$/.test(numAStr) ? parseInt(numAStr, 10) : 0;
              const numB = /^\d+$/.test(numBStr) ? parseInt(numBStr, 10) : 0;
              if (numA !== numB) return numA - numB;
              return a.localeCompare(b);
            });
            const idHints = sortedCids.join(", ");
            authorHints.push(idHints ? `${auth} (e.g. ${idHints})` : auth);
          }
          errors.push(
            `- Edit ${i + 1 + index_offset} Failed: match_mode="all" would sweep through a comment range from another author (${authorHints.join(", ")}). Target the commented text deliberately with match_mode "strict" or "first", or scope your edit outside of it.`,
          );
        }
      }

      // Structural table edits: verify the anchor really is a table row, and
      // that insert_row does not provide more cells than the row has columns —
      // extra cells must never produce a structurally inconsistent row (QA M3).
      if (
        (edit.type === "insert_row" || edit.type === "delete_row") &&
        matches.length > 0
      ) {
        const [start, length] = matches[0];
        const n_cols = RedlineEngine._column_count_at(
          target_mapper,
          start,
          length,
        );
        if (n_cols === null) {
          errors.push(
            `- Edit ${i + 1 + index_offset} Failed: ${edit.type} target text was found, but it is not inside a table row. Anchor the operation on text that appears within the table.`,
          );
        } else if (
          edit.type === "insert_row" &&
          Array.isArray(edit.cells) &&
          edit.cells.length > n_cols
        ) {
          errors.push(
            `- Edit ${i + 1 + index_offset} Failed: insert_row provides ${edit.cells.length} cells but the target table has ${n_cols} column(s). The extra cell(s) would be dropped. Provide at most ${n_cols} cells — rows given fewer cells are padded with empty ones.`,
          );
        }
      }
    }
    return errors;
  }

  /**
   * Number of columns (w:tc elements) in the table row containing the text at
   * [start, start+length) in `mapper`, or null if that text is not inside a
   * table row.
   */
  /**
   * True when a replacement anchored in a table would ADD line-separated
   * pipe-delimited content — the text shape of a table row. Writing that
   * into a cell renders a fake row inside one cell while the real grid
   * stays unchanged (QA 2026-07-18 C2); such edits must use insert_row.
   */
  private static _introduces_table_row_text(
    mapper: DocumentMapper,
    start: number,
    length: number,
    final_target: string,
    final_new: string,
  ): boolean {
    if (!final_new.includes("\n") || !final_new.includes(" | ")) return false;
    const new_pipe_lines = final_new
      .split("\n")
      .filter((line) => line.includes(" | ")).length;
    const old_pipe_lines = final_target
      .split("\n")
      .filter((line) => line.includes(" | ")).length;
    if (new_pipe_lines <= old_pipe_lines) return false;
    return (
      RedlineEngine._column_count_at(mapper, start, Math.max(length, 1)) !==
      null
    );
  }

  private static _column_count_at(
    mapper: DocumentMapper,
    start: number,
    length: number,
  ): number | null {
    for (const s of mapper.spans) {
      if (s.end <= start || s.start >= start + length) {
        continue;
      }
      let curr: Node | null = null;
      if (s.run !== null) {
        curr = s.run._element;
      } else if (s.paragraph !== null) {
        curr = s.paragraph._element;
      }
      while (curr) {
        if (curr.nodeType === 1 && (curr as Element).tagName === "w:tr") {
          return findAllDescendants(curr as Element, "w:tc").filter(
            (tc) => tc.parentNode === curr,
          ).length;
        }
        curr = curr.parentNode;
      }
    }
    return null;
  }

  /**
   * `indices` maps each action's position in this array to its position in the
   * caller's `changes` array, so every "- Action N" names the item the caller
   * actually submitted. Omitted (direct callers): the array's own positions.
   */
  public validate_review_actions(
    actions: any[],
    indices?: number[],
    shape_only = false,
  ): string[] {
    const errors: string[] = [];
    const gidx = (pos: number) => (indices ? indices[pos] : pos);

    // Document-context-free shape checks (QA 2026-07-19 v8 F-07), mirroring
    // Python's validate_review_action_batch: blank replies render as empty
    // Word comment bubbles; a duplicated or conflicting accept/reject on one
    // target_id either double-counts as "applied" or contradicts itself.
    // Distinct IDs one action resolves as a group (a modification's del+ins
    // pair) stay legitimate, as do DIFFERENT replies to the same comment.
    const seen_resolutions = new Map<string, [number, string]>();
    const seen_replies = new Set<string>();
    for (let i = 0; i < actions.length; i++) {
      const action = actions[i];
      const type = action.type;
      const target_id = action.target_id ?? "";
      if (type === "reply") {
        if (!String(action.text ?? "").trim()) {
          errors.push(
            `- Action ${gidx(i) + 1} Failed: reply text for ${target_id} is empty or ` +
              `whitespace-only. Word would show a blank comment bubble — provide the ` +
              `reply content in 'text'.`,
          );
          continue;
        }
        const reply_key = target_id + '\x00' + String(action.text).trim();
        if (seen_replies.has(reply_key)) {
          errors.push(
            `- Action ${gidx(i) + 1} Failed: duplicate reply — this batch already replies to ` +
              `${target_id} with the same text. Remove the duplicate action.`,
          );
        }
        seen_replies.add(reply_key);
      } else if (type === "accept" || type === "reject") {
        // Ids are numbered per part (issue #114): the same target_id with
        // different explicit `part` selectors names two unrelated changes,
        // so duplicates/conflicts are tracked per (part, id). Bare ids keep
        // one shared bucket — two bare actions on one id are the same
        // target today as before.
        const { part: action_part } = this._action_part_filter(action);
        const resolution_key = `${action_part ?? ""}\x00${target_id}`;
        const prior = seen_resolutions.get(resolution_key);
        if (prior !== undefined) {
          const [first_idx, first_type] = prior;
          if (first_type === type) {
            errors.push(
              `- Action ${gidx(i) + 1} Failed: duplicate action — Action ${gidx(first_idx) + 1} in this ` +
                `batch already applies '${type}' to ${target_id}. A change can only be ` +
                `resolved once; remove the duplicate action.`,
            );
          } else {
            errors.push(
              `- Action ${gidx(i) + 1} Failed: conflicting actions — Action ${gidx(first_idx) + 1} in ` +
                `this batch applies '${first_type}' to ${target_id}, but this action applies ` +
                `'${type}'. Decide the outcome and keep exactly one of them.`,
            );
          }
        } else {
          seen_resolutions.set(resolution_key, [i, type]);
        }
      }
    }
    if (errors.length > 0) return errors;

    // `shape_only`: skip the document-context (id-exists) pass. Salvage mode
    // needs a stale id to be a SKIPPED action, not a fatal batch error, and
    // apply_review_actions already reports it that way with the same message
    // — which is exactly how Python splits the two (validate_review_action_batch
    // is shape-only; not-found surfaces inside apply, engine.py:2691,5246).
    if (shape_only) return errors;

    for (let i = 0; i < actions.length; i++) {
      const action = actions[i];
      const type = action.type;

      if (type === "reply") {
        const cid = action.target_id.replace("Com:", "");
        let found = false;
        const part = this.doc.pkg.parts.find(
          (p) =>
            p.contentType ===
            "application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml",
        );
        if (part) {
          const comments = findAllDescendants(part._element, "w:comment");
          found = comments.some((c) => c.getAttribute("w:id") === cid);
        }
        if (!found) {
          errors.push(
            this._action_not_found_error(action.target_id, "reply", `- Action ${gidx(i) + 1} Failed:`),
          );
        }
      } else if (type === "accept" || type === "reject") {
        const target_id = action.target_id.replace("Chg:", "");
        const { part, error: part_error } = this._action_part_filter(action);
        if (part_error) {
          errors.push(
            `- Action ${gidx(i) + 1} Failed: ${type} on ${action.target_id} — ${part_error}`,
          );
          continue;
        }
        // Existence spans every story part (issue #114): revisions live in
        // headers/footers/notes too, and the projection advertises their ids.
        // Tracked paragraph restyles (w:pPrChange) are resolvable revisions
        // too (QA 2026-07-23 F1a).
        let found = false;
        for (const tag of ["w:ins", "w:del", "w:pPrChange"]) {
          if (
            this._revisionsByTagIn(tag, part).some((n) => n.id === target_id)
          ) {
            found = true;
            break;
          }
        }
        if (!found) {
          errors.push(
            part !== null
              ? this._not_found_in_part_error(
                  action.target_id,
                  type,
                  part,
                  `- Action ${gidx(i) + 1} Failed:`,
                )
              : this._action_not_found_error(
                  action.target_id,
                  type,
                  `- Action ${gidx(i) + 1} Failed:`,
                ),
          );
        }
      }
    }
    return errors;
  }

  /**
   * Collects author names from all pending revisions and comments.
   *
   * The `w:author` attribute is the signal: every tracked-change and comment
   * marker carries it (w:ins, w:del, w:moveTo, w:pPrChange, w:tblPrChange,
   * w:cellIns, w:cellDel, w:comment, ...).
   *
   * Word's persona registry (people.xml) is skipped: its entries survive accepting
   * every revision, so its w:author attributes are metadata rather than pending revisions.
   */
  public get_pending_revision_authors(): Set<string> {
    const authors = new Set<string>();

    const collect = (root: any) => {
      if (!root) return;
      try {
        if (typeof root.getAttribute === "function") {
          const rootAuth = root.getAttribute("w:author");
          if (rootAuth) {
            authors.add(rootAuth);
          }
        }
        const descendants = findAllDescendants(root, "*");
        for (const el of descendants) {
          const auth = el.getAttribute("w:author");
          if (auth) {
            authors.add(auth);
          }
        }
      } catch {
        /* ignore element scan errors */
      }
    };

    try {
      if (this.doc?.element) {
        collect(this.doc.element);
      }
    } catch {
      /* ignore */
    }

    try {
      if (this.doc?.pkg) {
        const commentsData = extract_comments_data(this.doc.pkg);
        for (const cInfo of Object.values(commentsData)) {
          const cAuthor = (cInfo as any)?.author;
          if (cAuthor && cAuthor !== "Unknown") {
            authors.add(cAuthor);
          }
        }
      }
    } catch {
      /* ignore */
    }

    try {
      const parts = this.doc?.pkg?.parts || [];
      for (const part of parts) {
        if (
          part === this.doc?.part ||
          !String(part.contentType || "").endsWith("+xml")
        ) {
          continue;
        }
        const partname = String(part.partname || "").toLowerCase();
        const contentType = String(part.contentType || "");
        if (
          contentType === "application/vnd.ms-word.people+xml" ||
          partname.includes("people")
        ) {
          continue;
        }
        try {
          let root: any = part._element;
          if (!root && part.blob) {
            root = parseXml(part.blob);
          }
          if (root) {
            collect(root);
          }
        } catch {
          /* unparsable payload: ignore */
        }
      }
    } catch {
      /* ignore */
    }

    return authors;
  }

  /**
   * `original_indices` maps each element of `changes` to its position in the
   * caller's ORIGINAL array, for callers that already dropped items (the MCP
   * schema-salvage path): every "- Edit N" / "- Action N" and every `failed`
   * index then names what the caller submitted. Signature parity with
   * python/src/adeu/redline/engine.py process_batch (:2551-2556).
   */
  public process_batch(
    changes: any[],
    original_indices?: number[],
    partial: boolean = false,
  ): any {
    this._in_process_batch = true;
    try {
      const res = this._process_batch_inner(changes, original_indices, partial);
      if (this.markup_mode === "manual") {
        this._convert_revisions_to_manual_markup();
        // The receipt was built from the tracked revisions the conversion just
        // replaced with formatted runs: their Chg ids and counts no longer
        // exist in the saved document (Python twin).
        for (const rep of res?.edits || []) delete rep.change_ids;
        if (res) res.document_state = this._get_document_state_summary();
      }
      return res;
    } finally {
      this._in_process_batch = false;
    }
  }

  private _process_batch_inner(
    changes: any[],
    original_indices?: number[],
    partial: boolean = false,
  ): any {
    // Defensive sanitization: some LLM clients "double-serialize" nested
    // arrays, delivering each element of `changes` as a JSON string instead of
    // a parsed object. Downstream code mutates state trackers (e.g.
    // `edit._applied_status`) and reads `change.type` on these elements, which
    // throws a TypeError on string primitives. Parse stringified elements back
    // into objects here, leaving genuine objects (and unparseable strings)
    // untouched so validation can surface a clear error rather than crashing.
    if (Array.isArray(changes)) {
      changes = changes.map((item: any) => {
        if (typeof item === "string") {
          try {
            const parsed = JSON.parse(item);
            // Only swap in the parsed value if it is an object; a string that
            // parses to a scalar (e.g. "42") is not a valid change.
            if (parsed !== null && typeof parsed === "object") {
              return parsed;
            }
            return item;
          } catch {
            // Leave malformed strings as-is; the validation pass downstream
            // will report them rather than crashing on a raw TypeError.
            return item;
          }
        }
        return item;
      }) as DocumentChange[];
    }

    return this._process_batch_internal(changes, original_indices, partial);
  }

  /**
   * Everything a batch can change, cheaply. Compared before the batch and
   * after a rollback to VERIFY the rollback rather than assume it (see
   * rollback_verified).
   *
   * Every way a batch mutates a document lands here: an applied edit mints
   * new w:ins/w:del ids, accept/reject retires them, reply (and an edit's
   * `comment`) adds a comment id. Count AND ids, because a document may reuse
   * one w:id across several elements.
   *
   * Read from the TREE, never from the mapper: the mapper is rebuilt by the
   * rollback but not by every operation that precedes a batch (accept_all
   * leaves it stale by design), so a mapper-derived value would compare a
   * stale "before" against a fresh "after" and report a clean rollback as a
   * leak.
   */
  private _batch_fingerprint(): string {
    let revisions = 0;
    const ids = new Set<string>();
    for (const tag of ALL_REVISION_TAGS) {
      for (const n of this._revisionsByTag(tag)) {
        revisions++;
        if (n.id) ids.add(n.id);
      }
    }
    return [
      revisions,
      [...ids].sort().join(","),
      this._existing_comment_ids().join(","),
    ].join("|");
  }

  /** Undo everything this batch did and put the engine's projections back. */
  private _restore_batch_snapshot(snapshot: any, originalCurrentId: any): void {
    if (!snapshot) return;
    restoreSnapshot(this.doc, snapshot);
    this.current_id = originalCurrentId;
    this.mapper = new DocumentMapper(this.doc, false, false, this.resolve_numbering);
    // Offsets into mapper.full_text; rebuilt whenever the mapper is.
    this._cc_anchor_pairs = null;
    this._field_entries_cache = null;
    this.comments_manager = new CommentsManager(this.doc);
    this.clean_mapper = null;
    // The restore can swap whole parts for freshly parsed ones, so the
    // revision index's owner-document identity check is not enough to catch
    // every shape of it. Drop it: _batch_fingerprint reads through it, and a
    // stale index would let a leak verify itself as clean.
    this._revisionIndex = null;
  }

  /**
   * Did the rollback actually roll back? A rejected batch is a promise that
   * the document is untouched; this is the check that the promise held, and
   * the ONLY thing a caching caller can safely key document reuse off.
   */
  private _verify_rollback(pre_batch_fingerprint: string | null): void {
    // null = not fingerprinted (an edit-only batch): the edit rollback path is
    // unchanged and separately pinned, and fingerprinting every batch would
    // force a whole-document revision walk on the hot path for it.
    if (pre_batch_fingerprint === null) return;
    try {
      this.rollback_verified =
        this._batch_fingerprint() === pre_batch_fingerprint;
    } catch {
      this.rollback_verified = false;
    }
  }

  private _process_batch_internal(
    changes: DocumentChange[],
    original_indices?: number[],
    partial: boolean = false,
  ): any {
    // A fresh verdict per batch: a rejection that never mutated anything (a
    // validation failure before the first apply) is a verified rollback too.
    this.rollback_verified = true;

    const pending_authors = this.get_pending_revision_authors();
    const author_impersonation_warning =
      this.author && pending_authors.has(this.author)
        ? `[!] Warning: acting author '${this.author}' matches an author with pending revisions in this document.`
        : null;

    // Pre-process edits: strip identical leading heading hashes from target_text and new_text
    for (const c of changes) {
      if (
        c &&
        typeof c === "object" &&
        (c as any).type === "modify" &&
        (c as any).target_text &&
        (c as any).new_text
      ) {
        const [strippedTarget, strippedNew] = stripMatchingHeadingHashes(
          (c as any).target_text,
          (c as any).new_text,
        );
        (c as any).target_text = strippedTarget;
        (c as any).new_text = strippedNew;
      }
    }

    this.skipped_details = [];
    this._overridden_controls = [];
    // (0-based index in the CALLER's array, reason) for every failure, whatever
    // bucket it came from — the machine-readable half of the failure envelope
    // (B9, mirrors engine.py:2673).
    const failed_list: [number, string][] = [];

    // Buckets carry the caller's index with them: numbering each bucket from 1
    // blamed "Edit 1" for the caller's changes[1] whenever an action preceded
    // it (engine.py:2675-2687).
    const idx_of = (i: number) => (original_indices ? original_indices[i] : i);
    const is_action = (c: any) =>
      c !== null &&
      typeof c === "object" &&
      ["accept", "reject", "reply"].includes(c.type);
    const actions_with_idx = changes
      .map((c, i) => ({ c, i: idx_of(i) }))
      .filter(({ c }) => is_action(c));
    const edits_with_idx = changes
      .map((c, i) => ({ c, i: idx_of(i) }))
      .filter(({ c }) => !is_action(c));
    const actions = actions_with_idx.map(({ c }) => c);
    const action_indices = actions_with_idx.map(({ i }) => i);
    const edits = edits_with_idx.map(({ c }) => c);

    // Never pre-unwrap a foreign author's <w:ins> to make a partially
    // straddling edit fit: that turns their tracked-inserted text into
    // untracked committed body text before the edit applies, destroying
    // their provenance. A partial straddle surfaces the standard validation
    // error ("Modification targets an active insertion from another author
    // …") via validate_edits, matching the Python engine. An edit fully
    // CONTAINED inside a foreign <w:ins> is allowed and handled by nesting
    // the <w:del> inside that <w:ins> (see _apply_single_edit_indexed /
    // _insert_and_split_ins).

    // BUG-7: Unified single-pass validation.
    // The document-aware pairing check runs BEFORE any action mutates the
    // DOM: accept + reject across one replacement's del+ins pair is a
    // contradiction, not two independent operations (ADEU-QA-004).
    // G7/G4 (spec-gates §2): protection gates review actions BEFORE the
    // id-existence check, because "that id does not exist" would be a
    // misleading answer to "why did my Accept fail" in a document where no
    // Accept can succeed at all.
    let action_errors: string[] = [];
    for (let n = 0; n < actions.length; n++) {
      const err = checkProtectionBlocksReview(
        action_indices[n] + 1,
        (actions[n] as any)?.type ?? "",
        this.protection,
        this.gate_overrides,
      );
      if (err) action_errors.push(err);
    }
    if (action_errors.length === 0) {
      action_errors =
        actions.length > 0
          ? this.validate_review_actions(actions, action_indices, partial)
          : [];
    }
    if (actions.length > 0 && action_errors.length === 0) {
      action_errors = this.validate_action_pairing(actions, action_indices);
    }
    const validate_edits_now = edits.length > 0 && action_errors.length > 0;
    const edit_errors: string[] = [];
    if (validate_edits_now) {
      // One call per edit so each carries its own caller index; validate_edits
      // is a per-edit loop, so this is the same work in the same order.
      for (const { c, i } of edits_with_idx) {
        const single = this.validate_edits([c], i);
        if (single.length > 0) {
          edit_errors.push(...single);
          failed_list.push([i, single.join("\n")]);
        }
      }
    }
    const all_errors = [...action_errors, ...edit_errors];
    if (all_errors.length > 0) {
      // Action prose already names the caller's index — read it back rather
      // than tracking it twice (engine.py:2693,2700).
      failed_list.unshift(...extract_failed_indices(action_errors));
      throw new BatchValidationError(all_errors, failed_list);
    }

    let applied_actions = 0;
    let skipped_actions = 0;
    let already_resolved_actions = 0;

    // ONE transaction for the WHOLE batch. The snapshot has to predate the
    // review actions, not just the edits: they mutate the document too, and a
    // rejection promises the caller that "it was rolled back and nothing was
    // saved". Snapshotting after apply_review_actions made that promise false
    // for every accept/reject/reply in a batch that a later edit — or a later
    // ACTION — rejected, and the MCP layer then pinned the mutated DOM back
    // for the retry, so each rejected attempt stacked another reply on the
    // reviewer's comment (BUG 2026-08-12).
    //
    // Cost: an action-only batch now takes a snapshot it did not take before.
    // takeSnapshot skips the deep clone for parts that are still clean (the
    // ordinary case — the MCP loads a fresh document per call), so this is a
    // few array copies there, and the correctness it buys is not optional.
    const transactional = actions.length > 0 || edits.length > 0;
    const snapshot = transactional ? takeSnapshot(this.doc) : null;
    const pre_batch_fingerprint =
      actions.length > 0 ? this._batch_fingerprint() : null;
    const originalCurrentId = this.current_id;

    if (actions.length > 0) {
      try {
        const res = this.apply_review_actions(actions, action_indices);
        applied_actions = res[0];
        skipped_actions = res[1];
        already_resolved_actions = res[2];
        if (skipped_actions > 0) {
          failed_list.push(...extract_failed_indices(this.skipped_details));
          // Salvage mode keeps the skips as reported failures and carries on
          // with the edits (engine.py:2705-2709).
          if (!partial) {
            throw new BatchValidationError(this.skipped_details, failed_list);
          }
        }
      } catch (err) {
        if (!partial) {
          // An action can also fail at APPLY time (a reply whose parent cannot
          // be threaded, a w:id shared across authors) — long after validation
          // passed and after earlier actions in the batch already applied.
          this._restore_batch_snapshot(snapshot, originalCurrentId);
          this._verify_rollback(pre_batch_fingerprint);
          throw err;
        }
      }
      if (applied_actions > 0) {
        this.mapper["_build_map"]();
        if (this.clean_mapper) this.clean_mapper["_build_map"]();
      }
    }

    const [body_text] = split_structural_appendix(this.mapper.full_text);
    const pag_res = paginate(body_text, "");
    const page_offsets = pag_res.body_page_offsets;

    const edits_reports: any[] = [];
    let applied_edits = 0;
    let skipped_edits = 0;

    if (edits.length > 0) {
      // Sequential application rebuilds the mapper after every applied edit,
      // shifting every position at/after that edit. Caller-pinned indexes
      // (_match_start_index / _resolved_start_idx, e.g. generate_edits_from_text
      // output) are coordinates in the INITIAL document state, so apply indexed
      // edits bottom-up first — positions below an applied edit never move (the
      // same invariant apply_edits' reverse sweep relies on) — then let
      // text-anchored edits re-resolve against the mutated text as before.
      // Reports are keyed by `i` so they stay in batch order.
      const pinned_idx = (e: any): number | null => {
        if (
          e._resolved_start_idx !== undefined &&
          e._resolved_start_idx !== null
        )
          return e._resolved_start_idx;
        if (
          e._match_start_index !== undefined &&
          e._match_start_index !== null
        )
          return e._match_start_index;
        return null;
      };
      const ordered_edits = edits_with_idx
        .map(({ c, i: orig_idx }, i) => ({ edit: c as any, i, orig_idx }))
        .sort((a, b) => {
          const ka = pinned_idx(a.edit);
          const kb = pinned_idx(b.edit);
          if (ka === null && kb === null) return a.i - b.i;
          if (ka === null) return 1;
          if (kb === null) return -1;
          return kb - ka || a.i - b.i;
        });

      {
        // Sequential validate-and-apply, rolling back to the snapshot taken
        // above — before this batch's ACTIONS applied, not after them.
        try {
          const sequential_errors: string[] = [];
          let applied_so_far = 0;
          for (const { edit, orig_idx } of ordered_edits) {
            let single_errors: string[];
            try {
              single_errors = this.validate_edits([edit], orig_idx);
            } catch (e) {
              // Clean per-edit failure for time-budget violations (QA F5).
              if (!(e instanceof RegexTimeoutError)) throw e;
              single_errors = [`- Edit ${orig_idx + 1} Failed: ${e.message}`];
            }
            if (single_errors.length > 0) {
              const reason = single_errors.join("\n");
              failed_list.push([orig_idx, reason]);
              // The rollback hint is transactional-mode context: in salvage
              // mode nothing is rolled back, so it would be a lie
              // (engine.py:2811).
              if (applied_so_far > 0 && !partial) {
                const hint = sequential_context_hint(applied_so_far);
                single_errors = single_errors.map((err) => err + hint);
              }
              sequential_errors.push(...single_errors);
              // Salvage mode reaches the per-edit report builder below, which
              // reads the reason off the edit itself. A raw non-object change
              // cannot carry it (assigning to a string primitive throws under
              // ESM strict mode) — its reason already travels in `failed`.
              if (edit && typeof edit === "object") {
                (edit as any)._error_msg = reason;
              }
            } else {
              this.apply_edits([edit], page_offsets);
              if (
                (edit as any)._applied_status &&
                !(edit as any)._any_sub_failure
              ) {
                applied_so_far++;
                this.mapper = new DocumentMapper(this.doc, false, false, this.resolve_numbering);
    // Offsets into mapper.full_text; rebuilt whenever the mapper is.
    this._cc_anchor_pairs = null;
    this._field_entries_cache = null;
                this.clean_mapper = null;
              } else {
                // QA 2026-07-23 F2: an APPLY-stage failure ("Failed to locate
                // row target", "Failed to apply edit targeting", any skip)
                // rejects the batch through the SAME transactional path as a
                // validation failure — never a "skipped" edit in a saved
                // file. Stop here: later edits would validate against the
                // failed edit's partial mutations.
                let msg =
                  (edit as any)._error_msg ||
                  `- Edit ${orig_idx + 1} Failed: Failed to apply edit.`;
                if (edit && typeof edit === "object") {
                  (edit as any)._error_msg = msg;
                }
                failed_list.push([orig_idx, msg]);
                if (applied_so_far > 0 && !partial) {
                  msg += sequential_context_hint(applied_so_far);
                }
                sequential_errors.push(msg);
                if (!partial) break;
                // Salvage mode continues, so the projections must describe the
                // document as it actually reads now: a sub-edit failure can
                // have mutated the tree before giving up, and the next edit
                // validates against that state.
                if ((edit as any)._applied_status) {
                  this.mapper = new DocumentMapper(this.doc, false, false, this.resolve_numbering);
    // Offsets into mapper.full_text; rebuilt whenever the mapper is.
    this._cc_anchor_pairs = null;
    this._field_entries_cache = null;
                  this.clean_mapper = null;
                }
              }
            }
          }
          // Transactional rejection is the strict mode's contract only: with
          // partial the applied edits stay applied and every failure travels
          // in `failed` / the per-edit reports (engine.py:2851-2858).
          if (!partial && sequential_errors.length > 0) {
            throw new BatchValidationError(sequential_errors, failed_list);
          }
        } catch (err) {
          this._restore_batch_snapshot(snapshot, originalCurrentId);
          this._verify_rollback(pre_batch_fingerprint);
          throw err;
        }

        applied_edits = edits.filter(
          (e) =>
            (e as any)._applied_status && !(e as any)._any_sub_failure,
        ).length;
        skipped_edits = edits.length - applied_edits;

        for (const [pos, edit] of edits.entries()) {
          const success = (edit as any)._applied_status || false;
          const error_msg = (edit as any)._error_msg || null;
          let critic_markup = null;
          let clean_text = null;
          // Punctuation-anchor warning is failure-context only: on success the
          // redline preview below already reports the change cleanly.
          // Resolution advisories (edit._warning, e.g. the surviving-\N
          // backreference guardrail) surface in BOTH outcomes.
          let warning: string | null = (edit as any)._warning || null;
          if (success) {
            const previews = this._build_edit_context_previews(edit);
            critic_markup = previews[0];
            clean_text = previews[1];
          } else {
            warning =
              warning ||
              this._check_punctuation_warning((edit as any).target_text || "");
          }
          const raw_cids: string[] = Array.from(
            new Set(
              ((edit as any)._minted_change_ids || [])
                .map((x: any) => String(x))
                .filter(Boolean),
            ),
          );
          const change_ids = raw_cids.map((x) =>
            x.startsWith("Chg:") ? x : `Chg:${x}`,
          );
          const raw_com_ids: string[] = Array.from(
            new Set(
              ((edit as any)._minted_comment_ids || [])
                .map((x: any) => String(x))
                .filter(Boolean),
            ),
          );
          const comment_ids = raw_com_ids.map((x) =>
            x.startsWith("Com:") ? x : `Com:${x}`,
          );
          edits_reports.push({
            // Position in the caller's change list (same 0-based numbering as
            // `failed`): actions are filtered out of `edits`, so in a mixed
            // batch report order alone does not say which change a report
            // describes. Python twin: process_batch.
            index: edits_with_idx[pos].i,
            status: success ? "applied" : "failed",
            type: (edit as any).type || "modify",
            target_text: truncate_middle((edit as any).target_text || "", REPORT_ECHO_CAP),
            new_text: truncate_middle(RedlineEngine._report_new_text(edit), REPORT_ECHO_CAP),
            // Every per-edit report carries the edit's comment so any report
            // consumer can verify the annotation that was attached
            // (QA 2026-07-23 F7).
            comment: (edit as any).comment ?? null,
            warning: warning,
            error: error_msg,
            critic_markup: critic_markup,
            clean_text: clean_text,
            pages: (edit as any)._pages || [],
            heading_path: (edit as any)._heading_path || "",
            field: (edit as any)._field || "",
            // "header (word/header1.xml)" when the edit landed outside the
            // main story, "" in the body: a header edit repeats on every page.
            part: (edit as any)._part || "",
            occurrences_modified: (edit as any)._occurrences_modified || 0,
            match_mode: (edit as any).match_mode || "strict",
            ...(change_ids.length > 0 ? { change_ids } : {}),
            ...(comment_ids.length > 0 ? { comment_ids } : {}),
          });
        }
      }
    }

    // Cross-edit advisory: individually legal deletions can still add up to a
    // sentence that reads as gibberish once accepted. Runs only after the
    // batch has committed, and only ever appends to skipped_details.
    if (applied_edits > 0) {
      try {
        this._warn_stranded_comment_anchors(originalCurrentId);
      } catch {
        /* an advisory must never be able to fail a committed batch */
      }
    }

    return {
      // Uniform outcome keys (B9): a caller reads `status` and `failed`
      // without knowing which bucket a failure came from. Only salvage mode
      // can report "partial" — strict mode throws instead (B5);
      // engine.py:2864-2869.
      status: partial && failed_list.length > 0 ? "partial" : "ok",
      author_impersonation_warning: author_impersonation_warning,
      // spec-gates §5: an override that was actually exercised is disclosed in
      // the report header. Silence here would let a batch bypass a safety rail
      // with no trace for the human reviewing it.
      overrides_note: overridesNote(this.gate_overrides, this._overridden_controls),
      failed: failed_list.map(([index, reason]) => ({
        index,
        reason,
        error: reason,
      })),
      actions_applied: applied_actions,
      actions_skipped: skipped_actions,
      // Actions whose target was already resolved by an earlier action of
      // this batch (via its replacement pair): consistent no-ops, never
      // counted as applied — every reported "applied" action causes an
      // observable state transition (ADEU-QA-004).
      actions_already_resolved: already_resolved_actions,
      edits_applied: applied_edits,
      edits_skipped: skipped_edits,
      // edits_applied counts change OBJECTS; this is the total number of
      // document occurrences they modified (match_mode="all" fan-out), so
      // automation never has to guess which of the two a count means
      // (QA 2026-07-19 F-21).
      occurrences_modified: edits_reports.reduce(
        (sum: number, r: any) => sum + (r.occurrences_modified || 0),
        0,
      ),
      skipped_details: this.skipped_details,
      edits: edits_reports,
      ...((this as any)._last_action_reports?.length
        ? { actions: (this as any)._last_action_reports }
        : {}),
      document_state: this._get_document_state_summary(),
      engine: "node",
      version: CORE_VERSION,
    };
  }

  private _get_document_state_summary(): {
    tracked_changes: number;
    comments: number;
  } {
    const unique_ids = new Set<string>();
    for (const tag of [...REVISION_NODE_TAGS, ...PPC_TAGS]) {
      for (const entry of this._revisionsByTagIn(tag, null)) {
        if (entry.id) unique_ids.add(entry.id);
      }
    }
    return {
      tracked_changes: unique_ids.size,
      comments: this._existing_comment_ids().length,
    };
  }

  /**
   * Non-fatal guardrail, mirror image of the Python engine's $N guard
   * (QA round 3, finding 2.3): JavaScript's String.replace does not expand
   * Python-style \N or \g<N> backreferences, so a new_text containing "\1"
   * is written into the document as the literal text "\1" — silently. When
   * such a token survives substitution verbatim AND the pattern actually
   * has that capture group (a backreference was plausibly intended), stash
   * a warning for the edit report. Never a hard reject.
   */
  private static _flag_surviving_python_backreference(
    edit: any,
    substituted_text: string,
  ): void {
    const m = /\\(\d+)|\\g<(\d+)>/.exec(edit.new_text || "");
    if (!m || !substituted_text.includes(m[0])) return;
    let group_count = 0;
    try {
      // Count capture groups by probing an always-matching alternation.
      const { pattern: cleanSrc, flags: cleanFlags } = extractInlineRegexFlags(
        edit.target_text,
        "",
      );
      const probe = new RegExp(`(?:${cleanSrc})|`, cleanFlags).exec("");
      group_count = probe ? probe.length - 1 : 0;
    } catch {
      return;
    }
    const group_num = parseInt(m[1] ?? m[2], 10);
    if (!(group_num > 0 && group_num <= group_count)) return;
    edit._warning =
      `new_text contains '${m[0]}', which JavaScript's replace does not expand — ` +
      `the literal text '${m[0]}' was written into the document. For a ` +
      `capture-group backreference use $${group_num} (\\N and \\g<N> are Python ` +
      `syntax). If you meant literal text, ignore this warning.`;
  }

  /**
   * Which revision ids a resolved modify sub-edit will mint: [needs_del,
   * needs_ins]. Mirrors the op-resolution fallback in
   * _apply_single_edit_indexed so ids can be RESERVED in ascending document
   * order before the descending apply sweep (QA 2026-07-23 F20).
   */
  private static _ids_needed(edit: any): [boolean, boolean] {
    let op = edit._internal_op;
    if (op === undefined || op === null) {
      if (!edit.target_text && edit.new_text) op = "INSERTION";
      else if (edit.target_text && !edit.new_text) op = "DELETION";
      else op = "MODIFICATION";
    }
    if (op === "STYLE_ONLY") return [false, false];
    if (op === "STYLE_AND_TEXT") {
      if (edit.target_text && edit.new_text) op = "MODIFICATION";
      else if (!edit.target_text && edit.new_text) op = "INSERTION";
      else if (edit.target_text && !edit.new_text) op = "DELETION";
      else op = "COMMENT_ONLY";
    }
    return [
      op === "DELETION" || op === "MODIFICATION",
      op === "INSERTION" || op === "MODIFICATION",
    ];
  }

  public apply_edits(
    edits: any[],
    page_offsets: number[] = [],
  ): [number, number] {
    let applied = 0;
    let skipped = 0;

    if (!page_offsets || page_offsets.length === 0) {
      const [body_text] = split_structural_appendix(this.mapper.full_text);
      page_offsets = paginate(body_text, "").body_page_offsets;
    }
    const resolved_edits: [any, string | null][] = [];

    for (const edit of edits) {
      if (typeof edit !== "object" || edit === null) {
        skipped++;
        continue;
      }
      edit._applied_status = false;
      edit._error_msg = null;
      edit._any_sub_failure = false;
      // Revision/comment ids this logical edit mints — the post-apply report
      // previews locate the edit's actual spans through them (F6). Reset per
      // apply so a re-used edit object never reports a stale run's ids.
      edit._minted_change_ids = [];
      edit._minted_comment_ids = [];
      edit._reserved_del_id = null;
      edit._reserved_ins_id = null;
      edit._reserved_row_id = null;
    }

    for (const edit of edits) {
      if (typeof edit !== "object" || edit === null) continue;

      if (edit.type === "set_field") {
        // Before the pinned branch: `set_field` addresses its target by id,
        // so a caller-supplied offset would be meaningless - and taking the
        // pinned path would hand the apply layer a change with no
        // target_text at all.
        this._resolve_set_field(edit, resolved_edits);
        if (edit._error_msg) skipped += 1;
        continue;
      }

      if (
        (edit._resolved_start_idx !== undefined &&
          edit._resolved_start_idx !== null) ||
        (edit._match_start_index !== undefined &&
          edit._match_start_index !== null)
      ) {
        if (
          edit._resolved_start_idx === undefined ||
          edit._resolved_start_idx === null
        ) {
          edit._resolved_start_idx = edit._match_start_index;
        }
        // CC-14: caller-pinned edits skip resolution entirely and go straight
        // to the apply layer, so the shared-trailing-mark normalisation the
        // resolution path performs has to happen here too. Widening a target
        // to make it unique routinely produces this shape WITH a pinned index,
        // and such a batch applied in-process -- no JSON round trip to drop
        // the index -- silently lost a paragraph break. Structural ops carry
        // an explicit _internal_op and are left alone.
        if (
          edit.type === "modify" &&
          !edit._internal_op &&
          edit.target_text &&
          edit.new_text
        ) {
          [edit.target_text, edit.new_text] = trimSharedTrailingParagraphMark(
            edit.target_text,
            edit.new_text,
          );
        }
        // Caller-pinned indices (diff output) are CLEAN-view character
        // offsets; the raw-view mapper fallback would mis-anchor them on
        // documents whose views differ (AP-05).
        if (!edit._active_mapper_ref) {
          if (!this.clean_mapper) {
            this.clean_mapper = new DocumentMapper(this.doc, true, false, this.resolve_numbering);
          }
          edit._active_mapper_ref = this.clean_mapper;
        }
        // A pure insertion landing exactly between an empty control's anchors
        // is a field fill expressed as text (A4.10).
        if (
          edit.type === "modify" &&
          !edit.target_text &&
          edit.new_text &&
          !edit._insert_host_el
        ) {
          const host = this._empty_control_fill_host(
            edit._active_mapper_ref,
            edit._resolved_start_idx ?? 0,
          );
          if (host) edit._insert_host_el = host;
        }
        resolved_edits.push([edit, edit.new_text || null]);
      } else if (edit.type === "insert_row" || edit.type === "delete_row") {
        const { sub_edits, err_msg } = this._resolve_structural_table_edit(edit);
        if (err_msg) {
          skipped++;
          edit._applied_status = false;
          this.skipped_details.push(err_msg);
          edit._error_msg = err_msg;
        } else {
          resolved_edits.push(...sub_edits);
        }
      } else {
        let resolved: any;
        try {
          resolved = this._pre_resolve_heuristic_edit(edit);
        } catch (e) {
          // Direct apply_edits callers bypass validate_edits; the time
          // budget must still fail cleanly here (QA F5).
          if (!(e instanceof RegexTimeoutError)) throw e;
          skipped++;
          edit._applied_status = false;
          const msg = `- Failed to apply edit targeting: '${(edit.target_text || "").substring(0, 40)}...' (${e.message})`;
          this.skipped_details.push(msg);
          edit._error_msg = msg;
          continue;
        }
        if (resolved) {
          if (Array.isArray(resolved)) {
            for (const r of resolved) {
              r._resolved_start_idx = r._match_start_index;
              r._parent_edit_ref = edit;
              if (
                edit._resolved_start_idx === undefined ||
                edit._resolved_start_idx === null
              ) {
                edit._resolved_start_idx = r._resolved_start_idx;
              }
              if (!edit._resolved_proxy_edit) {
                edit._resolved_proxy_edit = r;
              }
              resolved_edits.push([r, r.new_text]);
            }
          } else {
            resolved._resolved_start_idx = resolved._match_start_index;
            resolved._parent_edit_ref = edit;
            edit._resolved_start_idx = resolved._resolved_start_idx;
            edit._resolved_proxy_edit = resolved;
            resolved_edits.push([resolved, (resolved as any).new_text]);
          }
        } else {
          skipped++;
          edit._applied_status = false;
          const display_text = edit.target_text || "insertion";
          const target_snippet = display_text.trim().substring(0, 40);
          const msg = `- Failed to apply edit targeting: '${target_snippet}...'`;
          this.skipped_details.push(msg);
          edit._error_msg = msg;
        }
      }
    }

    resolved_edits.sort(
      (a, b) =>
        (b[0]._resolved_start_idx || 0) - (a[0]._resolved_start_idx || 0),
    );

    // QA 2026-07-23 F20: reserve revision ids in ASCENDING document order
    // BEFORE the descending bottom-up apply sweep. Ids used to be minted at
    // DOM-mutation time inside the sweep, so a match_mode="all" fan-out
    // numbered its occurrences 5/6, 3/4, 1/2 top-to-bottom. Reservation keeps
    // the del-before-ins convention within each occurrence (a single modify
    // still yields del id 1, ins id 2).
    {
      const ascending = [...resolved_edits].sort(
        (a, b) =>
          (a[0]._resolved_start_idx || 0) - (b[0]._resolved_start_idx || 0),
      );
      for (const [res_edit] of ascending) {
        const owner = res_edit._parent_edit_ref || res_edit;
        if (!Array.isArray(owner._minted_change_ids)) {
          owner._minted_change_ids = [];
        }
        if (res_edit.type === "insert_row" || res_edit.type === "delete_row") {
          if (res_edit._reserved_row_id == null) {
            res_edit._reserved_row_id = this._getNextId();
            owner._minted_change_ids.push(res_edit._reserved_row_id);
          }
          continue;
        }
        if (res_edit.type !== "modify") continue;
        const [needs_del, needs_ins] = RedlineEngine._ids_needed(res_edit);
        if (needs_del && res_edit._reserved_del_id == null) {
          res_edit._reserved_del_id = this._getNextId();
          owner._minted_change_ids.push(res_edit._reserved_del_id);
        }
        if (needs_ins && res_edit._reserved_ins_id == null) {
          res_edit._reserved_ins_id = this._getNextId();
          owner._minted_change_ids.push(res_edit._reserved_ins_id);
        }
      }
    }

    // Snapshot preview context now, while every resolved offset still refers
    // to the untouched document. The sweep below mutates the DOM and rebuilds
    // the map, shifting offsets and injecting tracked-change markup —
    // slicing full_text at report time garbles previews (QA H1).
    for (const [res_edit] of resolved_edits) {
      this._capture_preview_context(res_edit);
      if (res_edit._parent_edit_ref) {
        this._capture_parent_preview_context(res_edit._parent_edit_ref);
      }
    }

    const occupied_ranges: [number, number][] = [];
    // Sub-edits split from one balanced multi-paragraph modification share a
    // _split_group_id; count the group as a single applied edit (and a single
    // occurrence), even though it touches several paragraphs.
    const counted_split_groups = new Set<number>();

    for (const [edit, orig_new] of resolved_edits) {
      const start = edit._resolved_start_idx || 0;
      // An insert_row does not consume its anchor text — it adds an adjacent
      // row. Give it a zero-width range so several inserts sharing one
      // anchor (consecutive new rows) never flag each other as overlapping.
      const end =
        edit.type === "insert_row"
          ? start
          : start + (edit.target_text ? edit.target_text.length : 0);

      const overlaps = occupied_ranges.some(
        ([occ_start, occ_end]) => start < occ_end && end > occ_start,
      );
      if (overlaps) {
        skipped++;
        const target_snippet = this._report_target(edit);
        const msg = `- Skipped overlapping edit targeting: '${target_snippet}...'`;
        this.skipped_details.push(msg);
        edit._applied_status = false;
        edit._error_msg = msg;
        edit._any_sub_failure = true;
        const parent = edit._parent_edit_ref;
        if (parent) {
          parent._applied_status = false;
          parent._error_msg = msg;
          parent._any_sub_failure = true;
        }
        continue;
      }

      let success = false;
      // Bracket the apply with id counters so the report previews can locate
      // exactly this logical edit's revisions/comments in the post-apply
      // projection (F6) — including auxiliary ids minted mid-apply (paragraph
      // merge marks) beyond the pre-reserved del/ins pair.
      const id_before = this.current_id;
      const comment_next_before = this.comments_manager.nextId;
      if (edit.type === "modify") {
        // Never rebuild the map inside the sweep: sub-edits apply in strictly
        // descending offset order, and every DOM mutation (run splits, w:del
        // wraps, w:ins insertions, bottom-up paragraph merges) happens at or
        // above the current offset, so spans below it stay valid in the stale
        // map. Rebuilding here made regex + match_mode="all"
        // O(occurrences × document) (QA 2026-07-19 F-06).
        success = this._apply_single_edit_indexed(edit, orig_new, false);
      } else if (edit.type === "insert_row" || edit.type === "delete_row") {
        success = this._apply_table_edit(edit, false);
      }
      if (success && edit._unwrap_sdt_after) {
        // After the content change, never before: the edit resolves against
        // offsets inside the control, and dissolving the wrapper first would
        // move them (CC-6(c), spec-set-field §4.4).
        unwrapSdt(edit._unwrap_sdt_after);
      }
      if (success) {
        const owner = edit._parent_edit_ref || edit;
        if (!Array.isArray(owner._minted_change_ids)) {
          owner._minted_change_ids = [];
        }
        for (let n = id_before + 1; n <= this.current_id; n++) {
          owner._minted_change_ids.push(String(n));
        }
        // Per sub-edit too: a word-mode group comment anchors on every id its
        // fragments wrote (_attach_group_comments), not only the reserved ones.
        edit._written_revision_ids = [];
        for (let n = id_before + 1; n <= this.current_id; n++) edit._written_revision_ids.push(String(n));
        if (!Array.isArray(owner._minted_comment_ids)) {
          owner._minted_comment_ids = [];
        }
        for (
          let n = comment_next_before;
          n < this.comments_manager.nextId;
          n++
        ) {
          owner._minted_comment_ids.push(String(n));
        }
      }

      if (success) {
        // A balanced multi-paragraph split fans one logical edit into several
        // paragraph sub-edits sharing a _split_group_id; count it once. Edits
        // with no group id (the common case) always count.
        const group_id = edit._split_group_id;
        const first_in_group =
          group_id === undefined ||
          group_id === null ||
          !counted_split_groups.has(group_id);
        if (first_in_group && group_id !== undefined && group_id !== null) {
          counted_split_groups.add(group_id);
        }
        if (first_in_group) applied++;
        occupied_ranges.push([start, end]);
        edit._applied_status = true;
        const parent = edit._parent_edit_ref;
        if (parent) {
          parent._applied_status = true;
          if (first_in_group) {
            parent._occurrences_modified =
              (parent._occurrences_modified || 0) + 1;
          }
          const [path, page] = this._get_heading_path_and_page(
            start,
            this.mapper.full_text,
            page_offsets,
          );
          const pages: number[] = parent._pages || [];
          if (!pages.includes(page)) pages.unshift(page);
          parent._pages = pages;
          parent._heading_path = path;
          parent._field = this._field_label_at(start);
          parent._part = (edit._active_mapper_ref || this.mapper).part_label_at(start);
        } else {
          if (first_in_group) {
            edit._occurrences_modified = (edit._occurrences_modified || 0) + 1;
          }
          const [path, page] = this._get_heading_path_and_page(
            start,
            this.mapper.full_text,
            page_offsets,
          );
          const pages: number[] = edit._pages || [];
          if (!pages.includes(page)) pages.unshift(page);
          edit._pages = pages;
          edit._heading_path = path;
          edit._field = this._field_label_at(start);
          edit._part = (edit._active_mapper_ref || this.mapper).part_label_at(start);
        }
      } else {
        skipped++;
        const target_snippet = this._report_target(edit);
        const msg = `- Failed to apply edit targeting: '${target_snippet}...'`;
        this.skipped_details.push(msg);
        edit._applied_status = false;
        edit._error_msg = msg;
        edit._any_sub_failure = true;
        const parent = edit._parent_edit_ref;
        if (parent) {
          parent._any_sub_failure = true;
          if (!parent._applied_status) {
            parent._applied_status = false;
            parent._error_msg = msg;
          }
        }
      }
    }

    this._attach_group_comments(resolved_edits);

    // Return LOGICAL edit counts over the caller's input list: one
    // match_mode="all" edit over N occurrences is one applied edit (its
    // occurrence count lives in _occurrences_modified / the report), never N
    // (QA 2026-07-19 F-21). An edit with any failed or skipped sub-edit
    // counts as skipped so the all-or-nothing batch contract is unchanged.
    let applied_logical = 0;
    let skipped_logical = 0;
    for (const input_edit of edits) {
      if (typeof input_edit !== "object" || input_edit === null) {
        skipped_logical++;
        continue;
      }
      if (input_edit._applied_status && !input_edit._any_sub_failure) {
        applied_logical++;
      } else {
        skipped_logical++;
      }
    }
    if (applied_logical > 0) {
      this._sync_fallbacks();
    }
    if (this.markup_mode === "manual" && !this._in_process_batch) {
      this._convert_revisions_to_manual_markup();
    }
    return [applied_logical, skipped_logical];
  }

  private _convert_revisions_to_manual_markup(): void {
    const roots = this._revision_roots();
    const prTags = [
      "w:rPrChange",
      "w:pPrChange",
      "w:tblPrChange",
      "w:trPrChange",
      "w:tcPrChange",
      "w:sectPrChange",
    ];
    for (const root of roots) {
      for (const prTag of prTags) {
        for (const el of findAllDescendants(root, prTag)) {
          if (el.parentNode) el.parentNode.removeChild(el);
        }
      }

      for (const delEl of findAllDescendants(root, "w:del")) {
        const parent = delEl.parentNode as Element | null;
        if (!parent) continue;
        if (parent.tagName === "w:rPr") {
          parent.removeChild(delEl);
          const gp = parent.parentNode as Element | null;
          const hasChildren = Array.from(parent.childNodes).some(
            (n) => n.nodeType === 1,
          );
          if (
            gp &&
            !hasChildren &&
            (!parent.attributes || parent.attributes.length === 0)
          ) {
            gp.removeChild(parent);
          }
          continue;
        }
        if (parent.tagName === "w:trPr") {
          const tr = parent.parentNode as Element | null;
          parent.removeChild(delEl);
          if (tr) {
            for (const r of findAllDescendants(tr, "w:r")) {
              this._apply_run_props(r, { strike: true });
            }
          }
          continue;
        }

        const nxt = getNextElement(delEl);
        let needSepSpace = false;
        if (nxt && nxt.tagName === "w:ins") {
          const delTxt = findAllDescendants(delEl, "w:delText")
            .map((dt) => dt.textContent || "")
            .join("");
          const insTxt = findAllDescendants(nxt, "w:t")
            .map((t) => t.textContent || "")
            .join("");
          if (
            delTxt.length > 0 &&
            insTxt.length > 0 &&
            !/\s$/.test(delTxt) &&
            !/^\s/.test(insTxt) &&
            !",.;:!?)];".includes(insTxt[0])
          ) {
            needSepSpace = true;
          }
        }

        const xmlDoc = delEl.ownerDocument!;
        for (const r of findAllDescendants(delEl, "w:r")) {
          for (const dt of findAllDescendants(r, "w:delText")) {
            const tEl = xmlDoc.createElement("w:t");
            this._set_text_content(tEl, dt.textContent || "");
            if (dt.parentNode) {
              dt.parentNode.insertBefore(tEl, dt);
              dt.parentNode.removeChild(dt);
            }
          }
          const rPr = findChild(r, "w:rPr");
          if (rPr) {
            const uEl = findChild(rPr, "w:u");
            if (uEl) rPr.removeChild(uEl);
          }
          this._apply_run_props(r, { strike: true });
        }

        for (const child of Array.from(delEl.childNodes)) {
          delEl.removeChild(child);
          parent.insertBefore(child, delEl);
        }
        if (needSepSpace) {
          const sepR = xmlDoc.createElement("w:r");
          const sepT = xmlDoc.createElement("w:t");
          this._set_text_content(sepT, " ");
          sepR.appendChild(sepT);
          parent.insertBefore(sepR, delEl);
        }
        parent.removeChild(delEl);
      }

      for (const insEl of findAllDescendants(root, "w:ins")) {
        const parent = insEl.parentNode as Element | null;
        if (!parent) continue;
        if (parent.tagName === "w:rPr" || parent.tagName === "w:trPr") {
          parent.removeChild(insEl);
          const gp = parent.parentNode as Element | null;
          const hasChildren = Array.from(parent.childNodes).some(
            (n) => n.nodeType === 1,
          );
          if (
            parent.tagName === "w:rPr" &&
            gp &&
            !hasChildren &&
            (!parent.attributes || parent.attributes.length === 0)
          ) {
            gp.removeChild(parent);
          }
          continue;
        }

        for (const r of findAllDescendants(insEl, "w:r")) {
          this._apply_run_props(r, {
            bold: true,
            underline: "single",
            color: "C00000",
          });
        }

        for (const child of Array.from(insEl.childNodes)) {
          insEl.removeChild(child);
          parent.insertBefore(child, insEl);
        }
        parent.removeChild(insEl);
      }
    }
    this._sync_fallbacks();
  }

  /**
   * True when the paragraph still carries visible content (w:t text, w:tab,
   * w:br) that is NOT wrapped in a tracked deletion — i.e. the paragraph
   * would render non-empty in the accepted document.
   */
  private _paragraph_has_visible_content(p_elem: Element): boolean {
    for (const tag of ["w:t", "w:tab", "w:br"]) {
      const nodes = findAllDescendants(p_elem, tag);
      for (const node of nodes) {
        let is_deleted = false;
        let curr = node.parentNode as Element | null;
        while (curr && curr !== p_elem.parentNode) {
          if (curr.tagName === "w:del") {
            is_deleted = true;
            break;
          }
          curr = curr.parentNode as Element | null;
        }
        if (!is_deleted) {
          if (tag === "w:t" && !node.textContent) continue;
          return true;
        }
      }
    }
    return false;
  }

  /**
   * True when p_elem is the only <w:p> left inside its containing table cell
   * — the floor for paragraph removal.
   *
   * ECMA-376 requires every <w:tc> to hold at least one block-level element,
   * and Word treats a cell with none as a corrupt document. So accepting or
   * rejecting a paragraph mark must never remove a cell's last paragraph; the
   * marker is stripped instead, leaving the cell empty but valid
   * (BUG_adeu_accept_all_table_row_loss).
   *
   * Paragraphs outside a table are unaffected: the body may legitimately end
   * up with none.
   */
  private _is_last_paragraph_in_cell(p_elem: Element): boolean {
    let container = p_elem.parentNode as Element | null;
    while (
      container &&
      container.tagName !== "w:tc" &&
      container.tagName !== QN_W_TXBXCONTENT
    ) {
      container = container.parentNode as Element | null;
    }
    if (!container) return false;
    if (container.tagName === QN_W_TXBXCONTENT) {
      return findChildren(container, "w:p").length <= 1;
    }
    return findAllDescendants(container, "w:p").length <= 1;
  }

  /**
   * All contiguous same-author w:ins/w:del siblings that form one logical
   * modification block with `node` (a replacement's del+ins pair). Mirrors
   * the Python engine's _get_paired_nodes: comment range markers and
   * rPr/pPr are transparent; a different author or any other element breaks
   * the group.
   *
   * QA 2026-07-23 F1: the walk additionally continues ACROSS a paragraph
   * boundary when that boundary was introduced by this very replacement —
   * i.e. the neighbouring paragraph's tracked paragraph-mark <w:ins>
   * (pPr/rPr/w:ins) carries the same author and an id already in the group.
   * A multi-paragraph insertion spreads one insert id across several
   * paragraphs; without the crossing, only the sibling-contiguous portion of
   * the replacement resolved. Ordinary sibling pairing is unchanged: a
   * boundary with no matching tracked mark still breaks the group.
   */
  private _get_paired_nodes(node: Element): Element[] {
    const pairs: Element[] = [];
    const author = node.getAttribute("w:author");
    const transparent = new Set([
      "w:commentRangeStart",
      "w:commentRangeEnd",
      "w:commentReference",
      "w:rPr",
      "w:pPr",
    ]);

    const group_ids = new Set<string>();
    const add_id = (el: Element) => {
      const id = el.getAttribute("w:id");
      if (id) group_ids.add(id);
    };
    add_id(node);

    const paragraph_of = (el: Element): Element | null => {
      let cur: Element | null = el;
      while (cur && cur.tagName !== "w:p") {
        cur = cur.parentNode as Element | null;
      }
      return cur;
    };

    // The tracked paragraph-mark insertion of `p`, if any.
    const mark_of = (p: Element): Element | null => {
      const pPr = findChild(p, "w:pPr");
      const rPr = pPr ? findChild(pPr, "w:rPr") : null;
      return rPr ? findChild(rPr, "w:ins") : null;
    };

    // True when the boundary INTO `p` (its own paragraph mark) was inserted
    // by this same replacement: same author, id already in the group.
    const boundary_is_ours = (p: Element): boolean => {
      const mark = mark_of(p);
      if (!mark) return false;
      if (mark.getAttribute("w:author") !== author) return false;
      const mid = mark.getAttribute("w:id");
      return mid !== null && group_ids.has(mid);
    };

    const walk = (start: Element, dir: "next" | "prev") => {
      let host: Element | null = paragraph_of(start);
      let cur: Node | null =
        dir === "next" ? start.nextSibling : start.previousSibling;
      while (true) {
        if (!cur) {
          // Ran out of siblings: cross the paragraph boundary only when the
          // boundary itself is tracked with a group id.
          if (!host) break;
          if (dir === "next") {
            let np = getNextElement(host);
            while (np && np.tagName !== "w:p") np = getNextElement(np);
            if (!np || !boundary_is_ours(np)) break;
            host = np;
            cur = np.firstChild;
          } else {
            if (!boundary_is_ours(host)) break;
            let pp = getPreviousElement(host);
            while (pp && pp.tagName !== "w:p") pp = getPreviousElement(pp);
            if (!pp) break;
            host = pp;
            cur = pp.lastChild;
          }
          continue;
        }
        if (cur.nodeType !== 1) {
          cur = dir === "next" ? cur.nextSibling : cur.previousSibling;
          continue;
        }
        const el = cur as Element;
        if (transparent.has(el.tagName)) {
          cur = dir === "next" ? cur.nextSibling : cur.previousSibling;
          continue;
        }
        if (
          (el.tagName === "w:ins" || el.tagName === "w:del") &&
          el.getAttribute("w:author") === author
        ) {
          pairs.push(el);
          add_id(el);
          cur = dir === "next" ? cur.nextSibling : cur.previousSibling;
          continue;
        }
        break;
      }
    };

    walk(node, "next");
    walk(node, "prev");
    return pairs;
  }

  /**
   * All revision ids that resolve as ONE unit with `target_id`: the ids of
   * every contiguous same-author w:ins/w:del sibling of its elements (a
   * replacement's del+ins pair), plus the id itself.
   *
   * `part` scopes the lookup to one OPC part. Ids are numbered per part
   * (issue #114), so a group is only well-defined within one part — callers
   * that pass null accept matches from anywhere and must have established
   * the id is unambiguous first.
   */
  private _resolution_group_ids(
    target_id: string,
    part: string | null = null,
  ): Set<string> {
    const nodes = [
      ...this._revisionsByTagIn("w:ins", part),
      ...this._revisionsByTagIn("w:del", part),
    ]
      .filter((n) => n.id === target_id)
      .map((n) => n.el);
    const group = new Set<string>();
    if (nodes.length === 0) {
      // A tracked paragraph restyle (w:pPrChange) is a revision of its own
      // (QA 2026-07-23 F1a) — resolvable even with no ins/del elements.
      const has_ppc = this._revisionsByTagIn("w:pPrChange", part).some(
        (n) => n.id === target_id,
      );
      if (has_ppc) group.add(target_id);
      return group;
    }
    group.add(target_id);
    for (const node of nodes) {
      for (const paired of this._get_paired_nodes(node)) {
        const pid = paired.getAttribute("w:id");
        if (pid) group.add(pid);
      }
    }
    return group;
  }

  /**
   * Document-aware validation (QA 2026-07-19 ADEU-QA-004): a replacement's
   * del+ins pair carries two distinct ids but resolves as one unit, so a
   * batch that accepts one side and rejects the other is contradictory.
   * Rejecting it up front — before any action mutates the document — keeps
   * the batch transactional.
   *
   * `indices` as in validate_review_actions: caller-index space for the prose.
   */
  public validate_action_pairing(actions: any[], indices?: number[]): string[] {
    const errors: string[] = [];
    const gidx = (pos: number) => (indices ? indices[pos] : pos);
    const group_first = new Map<string, [number, string, string]>();
    for (let pos = 0; pos < actions.length; pos++) {
      const act = actions[pos];
      if (act.type !== "accept" && act.type !== "reject") continue;
      const raw_id = String(act.target_id ?? "");
      if (raw_id.startsWith("Com:")) continue;
      const target_id = raw_id.startsWith("Chg:") ? raw_id.slice(4) : raw_id;
      // Groups are per-part (issue #114): accepting header1's Chg:1 and
      // rejecting the body's Chg:1 is NOT a contradiction. Scope to the
      // action's explicit part, else to the only part holding the id; an
      // ambiguous or unknown bare id is skipped here — apply/validation
      // report those with their own errors.
      const { part: requested_part, error: part_error } =
        this._action_part_filter(act);
      if (part_error) continue;
      let scope = requested_part;
      if (scope === null) {
        const parts_with_id = this._parts_holding_id(target_id);
        if (parts_with_id.length !== 1) continue;
        scope = parts_with_id[0];
      }
      const group = this._resolution_group_ids(target_id, scope);
      if (group.size === 0) continue; // unknown ids fail with their own not-found error
      const group_key = (gid: string) => `${scope} ${gid}`;
      let conflict: [number, string, string] | null = null;
      for (const gid of group) {
        const prior = group_first.get(group_key(gid));
        if (prior !== undefined && prior[1] !== act.type) {
          conflict = prior;
          break;
        }
      }
      if (conflict !== null) {
        const [first_pos, first_type, first_id] = conflict;
        errors.push(
          `- Action ${gidx(pos) + 1} Failed: conflicting actions on one replacement — Action ` +
            `${gidx(first_pos) + 1} applies '${first_type}' to Chg:${first_id}, and Chg:${target_id} is ` +
            `part of the same change (a replacement's contiguous del+ins pair resolves as one ` +
            `unit, so '${first_type}' already decides both sides). Accepting one side and ` +
            `rejecting the other is contradictory — decide the outcome and submit exactly one ` +
            `action for the pair.`,
        );
        continue;
      }
      for (const gid of group) {
        if (!group_first.has(group_key(gid))) {
          group_first.set(group_key(gid), [pos, act.type, target_id]);
        }
      }
    }
    return errors;
  }

  /**
   * Returns [applied, skipped, already_resolved]. `applied` counts actions
   * that caused an observable state transition; an action naming an id an
   * earlier action of this batch already resolved (via its replacement pair)
   * is counted in `already_resolved` instead — never as applied
   * (QA 2026-07-19 ADEU-QA-004).
   */
  /**
   * ONE preorder walk collecting every revision element, bucketed by tag in
   * document order (so each bucket equals what findAllDescendants would have
   * returned for that tag), with ids read once and ins/del nesting recorded.
   *
   * Driven by an explicit cursor stack over childNodes arrays rather than
   * sibling pointers — fast-xml's nextSibling is an indexOf scan, which would
   * make the walk itself quadratic (see docx/cell-anchor.ts).
   */
  private _buildRevisionIndex(
    storyRoots: [Element, string][],
  ): RevisionIndex {
    const byTag = new Map<string, IndexedRevision[]>();
    for (const tag of ALL_REVISION_TAGS) byTag.set(tag, []);
    const roots: RevisionIndex["roots"] = [];

    for (const [root, part] of storyRoots) {
      const od: any = (root as any).ownerDocument;
      roots.push({
        el: root,
        doc: od,
        inc: typeof od?._inc === "number" ? od._inc : null,
      });

      const nodes: any[] = [root];
      const cursors: number[] = [0];
      // Enclosing ins/del entries, with the stack depth each was opened at so
      // they can be closed when the walk leaves them.
      const openRevisions: IndexedRevision[] = [];
      const openAtDepth: number[] = [];

      while (nodes.length) {
        const top = nodes.length - 1;
        const children = nodes[top].childNodes;
        if (!children || cursors[top] >= children.length) {
          nodes.pop();
          cursors.pop();
          while (
            openAtDepth.length &&
            openAtDepth[openAtDepth.length - 1] > nodes.length
          ) {
            openAtDepth.pop();
            openRevisions.pop();
          }
          continue;
        }
        const child = children[cursors[top]++];
        if (child.nodeType !== 1) continue;
        if (
          child.tagName === "mc:Fallback" &&
          nodes[top]?.tagName === "mc:AlternateContent" &&
          activeAlternateContentBranch(nodes[top]) !== child
        ) {
          continue;
        }

        const bucket = byTag.get(child.tagName);
        let entry: IndexedRevision | null = null;
        if (bucket) {
          entry = {
            el: child,
            id: child.getAttribute("w:id"),
            part,
            nested: [],
          };
          bucket.push(entry);
        }
        const isRevisionNode =
          child.tagName === "w:ins" || child.tagName === "w:del";
        if (entry && isRevisionNode) {
          for (const ancestor of openRevisions) ancestor.nested.push(entry);
        }

        nodes.push(child);
        cursors.push(0);
        if (entry && isRevisionNode) {
          openRevisions.push(entry);
          openAtDepth.push(nodes.length);
        }
      }
    }
    return { roots, byTag };
  }

  /** Cached revision index, rebuilt when any story part changed (or was
   *  swapped out by a rollback), or the set of story parts itself changed,
   *  since the last build. */
  private _getRevisionIndex(): RevisionIndex {
    const storyRoots = this._story_roots();
    const cached = this._revisionIndex;
    const cacheValid =
      cached !== null &&
      cached.roots.length === storyRoots.length &&
      cached.roots.every((r, i) => {
        const el = storyRoots[i][0];
        const od: any = (el as any).ownerDocument;
        // inc === null (a DOM without a mutation counter) intentionally
        // rebuilds every time rather than risking a stale index.
        return (
          r.el === el &&
          r.doc === od &&
          r.inc !== null &&
          typeof od?._inc === "number" &&
          r.inc === od._inc
        );
      });
    if (cacheValid) return cached!;
    const built = this._buildRevisionIndex(storyRoots);
    this._revisionIndex = built;
    return built;
  }

  /** Revision elements of `tag` across every story part, per-part document
   *  order, id already read. */
  private _revisionsByTag(tag: string): IndexedRevision[] {
    return this._getRevisionIndex().byTag.get(tag) ?? [];
  }

  /** As _revisionsByTag, filtered to one OPC part (normalized path). A null
   *  part means no filter. */
  private _revisionsByTagIn(
    tag: string,
    part: string | null,
  ): IndexedRevision[] {
    const all = this._revisionsByTag(tag);
    if (part === null) return all;
    return all.filter((n) => n.part === part);
  }

  /**
   * Distinct normalized part paths holding a revision element (w:ins/w:del or
   * a format-change record) with `target_id`, in story-root order. More than
   * one entry means the bare id is ambiguous (issue #114): ids are numbered
   * per part.
   */
  private _parts_holding_id(target_id: string): string[] {
    const parts: string[] = [];
    for (const tag of ALL_REVISION_TAGS) {
      for (const n of this._revisionsByTag(tag)) {
        if (n.id === target_id && !parts.includes(n.part)) parts.push(n.part);
      }
    }
    return parts;
  }

  /**
   * Resolves an accept/reject action's optional `part` selector to a
   * normalized story-part path, or an error string when it names no part a
   * targeted action can address. `part: null` = no restriction (bare id).
   */
  private _action_part_filter(action: any): {
    part: string | null;
    error?: string;
  } {
    const raw = (action as any).part;
    if (raw === undefined || raw === null || raw === "") {
      return { part: null };
    }
    const story_parts = this._story_roots().map(([, name]) => name);
    if (typeof raw !== "string") {
      return {
        part: null,
        error:
          `\`part\` must be a string naming a package part ` +
          `(one of: ${story_parts.join(", ")}).`,
      };
    }
    const wanted = normalize_part_name(raw);
    if (!story_parts.includes(wanted)) {
      return {
        part: null,
        error:
          `part '${raw}' is not a package part that can carry tracked ` +
          `changes. Parts addressable by accept/reject: ${story_parts.join(", ")}.`,
      };
    }
    return { part: wanted };
  }

  /** Distinct tracked-change ids (w:id on w:ins/w:del/w:pPrChange) across
   *  every story part. */
  private _existing_change_ids(): string[] {
    const ids = new Set<string>();
    for (const tag of ALL_REVISION_TAGS) {
      for (const n of this._revisionsByTag(tag)) {
        if (n.id) ids.add(n.id);
      }
    }
    return Array.from(ids).sort((a, b) => {
      const na = /^\d+$/.test(a) ? parseInt(a, 10) : 0;
      const nb = /^\d+$/.test(b) ? parseInt(b, 10) : 0;
      return na - nb || a.localeCompare(b);
    });
  }

  /**
   * Batch-level advisory for the "stranded comment anchor" shape (demo run
   * 2026-08-12, defect B).
   *
   * Editing around a foreign comment — deleting the words before its anchor
   * and the words after it, while keeping the anchored phrase so the comment
   * survives — is a legitimate move, and each of those deletions is legal on
   * its own. Nothing cross-checked them against each other, so a batch could
   * leave "...shall not be disclosed Attorney's Eyes Only ;" behind and report
   * two cleanly applied edits. The caller never learned the sentence it wrote
   * is gibberish once accepted.
   *
   * So: warn, never reject. The condition is deliberately narrow, because a
   * false positive here trains the caller to ignore the warning:
   *   - the anchored text must SURVIVE (text deleted along with its comment
   *     is the normal case and is already reported elsewhere),
   *   - there must be deleted text on BOTH sides of it in its own paragraph,
   *   - and at least one of those deletions must come from THIS batch, so a
   *     condition the caller inherited is not re-reported on every batch.
   *
   * `watermark` is the engine's revision-id counter as it stood before the
   * batch: every id above it was minted by this batch (ids are monotonic, and
   * a rejected batch restores the counter along with the DOM).
   */
  private _warn_stranded_comment_anchors(watermark: number): void {
    let starts: Element[];
    try {
      starts = findAllDescendants(this.doc.element, "w:commentRangeStart");
    } catch {
      return;
    }
    if (starts.length === 0) return;

    // Document-order index of every element in a paragraph, so "before the
    // anchor" and "after the anchor" are decidable for nested runs too.
    const order = (p: Element): Map<Element, number> => {
      const seq = new Map<Element, number>();
      let i = 0;
      const walk = (node: Element) => {
        seq.set(node, i++);
        for (let c = node.firstChild; c; c = c.nextSibling) {
          if (c.nodeType === 1) walk(c as Element);
        }
      };
      walk(p);
      return seq;
    };

    const paragraphOf = (el: Element): Element | null => {
      let n: any = el.parentNode;
      while (n && n.nodeType === 1) {
        if (n.tagName === "w:p") return n as Element;
        n = n.parentNode;
      }
      return null;
    };

    const hasDeletedAncestorWithin = (el: Element, root: Element): boolean => {
      let n: any = el.parentNode;
      while (n && n.nodeType === 1 && n !== root) {
        if (n.tagName === "w:del") return true;
        n = n.parentNode;
      }
      return false;
    };

    let authors: Record<string, string> | null = null;
    const stranded: Array<[string, string]> = [];

    for (const start of starts) {
      const cid = start.getAttribute("w:id");
      if (!cid) continue;
      const para = paragraphOf(start);
      if (!para) continue;

      // A range that closes in a LATER paragraph is a block-level annotation,
      // not the single-sentence shape this advisory is about.
      const end = findAllDescendants(para, "w:commentRangeEnd").find(
        (e) => e.getAttribute("w:id") === cid,
      );
      if (!end) continue;

      const seq = order(para);
      const startPos = seq.get(start);
      const endPos = seq.get(end);
      if (startPos === undefined || endPos === undefined || endPos < startPos) {
        continue;
      }

      // Text inside the range that is NOT itself deleted: what a reader is
      // left with after accepting everything.
      let surviving = "";
      for (const t of findAllDescendants(para, "w:t")) {
        const pos = seq.get(t);
        if (pos === undefined || pos < startPos || pos > endPos) continue;
        if (hasDeletedAncestorWithin(t, para)) continue;
        surviving += t.textContent || "";
      }
      if (!surviving.trim()) continue;

      let deletedBefore = false;
      let deletedAfter = false;
      let ownedByThisBatch = false;
      for (const del of findAllDescendants(para, "w:del")) {
        const pos = seq.get(del);
        if (pos === undefined) continue;
        const side = pos < startPos ? "before" : pos > endPos ? "after" : null;
        if (!side) continue;
        const hasText = findAllDescendants(del, "w:delText").some((d) =>
          (d.textContent || "").trim(),
        );
        if (!hasText) continue;
        if (side === "before") deletedBefore = true;
        else deletedAfter = true;
        const rid = del.getAttribute("w:id") || "";
        if (/^\d+$/.test(rid) && parseInt(rid, 10) > watermark) {
          ownedByThisBatch = true;
        }
      }

      if (deletedBefore && deletedAfter && ownedByThisBatch) {
        if (authors === null) authors = this._comment_authors();
        stranded.push([cid, surviving.trim()]);
      }
    }

    for (const [cid, text] of stranded) {
      const who = authors?.[cid];
      const label = who ? `comment Com:${cid} (by ${who})` : `comment Com:${cid}`;
      this.skipped_details.push(
        `- Warning: this batch deleted text on both sides of ${label} but left its ` +
          `anchored text "${truncate_middle(text, 60)}" in place, so once the changes are ` +
          `accepted that text stands alone in its sentence. If you kept it to preserve the ` +
          `comment's anchor, re-read the sentence; if you meant to remove the clause, extend ` +
          `one edit over the anchored text too. The edits themselves were applied.`,
      );
    }
  }

  /** Public, read-only view of the document's tracked-change ids — the ledger
   *  (A1) filters against it so a stale bubble id never reaches the agent. */
  public existing_change_ids(): string[] {
    return this._existing_change_ids();
  }

  /** Comment ids present in the document, sorted for display. */
  private _existing_comment_ids(): string[] {
    let ids: string[] = [];
    try {
      ids = Object.keys(extract_comments_data(this.doc.pkg));
    } catch {
      ids = [];
    }
    return ids.sort((a, b) => {
      const na = /^\d+$/.test(a) ? parseInt(a, 10) : 0;
      const nb = /^\d+$/.test(b) ? parseInt(b, 10) : 0;
      return na - nb || a.localeCompare(b);
    });
  }

  /**
   * comment id -> author, for attributing a removal to a human. Callers that
   * also need the id SET derive it from `Object.keys` rather than calling
   * `_existing_comment_ids` as well: each call re-parses the comments part.
   */
  private _comment_authors(): Record<string, string> {
    const out: Record<string, string> = {};
    try {
      for (const [cid, data] of Object.entries(extract_comments_data(this.doc.pkg))) {
        out[cid] = (data as any)?.author || "Unknown";
      }
    } catch {
      /* a package without comments has no authors to report */
    }
    return out;
  }

  /**
   * Renders removed comments WITH their authors: an anonymous "removed comment
   * Com:1" reads like the engine's own bookkeeping, which is exactly how the
   * reported run rationalised destroying the reviewer's comment as success (B2).
   * "comment Com:1 (by Sarah Chen)" cannot be misread.
   */
  private static _describe_removed_comments(
    removed: string[],
    authors: Record<string, string>,
  ): string {
    const ids = [...removed].sort((a, b) => {
      const na = /^\d+$/.test(a) ? parseInt(a, 10) : 0;
      const nb = /^\d+$/.test(b) ? parseInt(b, 10) : 0;
      return na - nb || a.localeCompare(b);
    });
    const rendered = ids
      .map((cid) => (authors[cid] ? `Com:${cid} (by ${authors[cid]})` : `Com:${cid}`))
      .join(", ");
    return `${ids.length === 1 ? "comment" : "comments"} ${rendered}`;
  }

  private static _format_id_list(ids: string[], prefix: string, limit = 20): string {
    const shown = ids.slice(0, limit);
    let rendered = shown.map((i) => `${prefix}${i}`).join(", ");
    if (ids.length > shown.length) {
      rendered += `, … (+${ids.length - shown.length} more)`;
    }
    return rendered;
  }

  /**
   * Self-service diagnostic for accept/reject/reply on an id that resolved
   * nothing. The other errors in this engine explain WHY and HOW to recover;
   * this path used to emit only "Target ID X not found" with no way to find a
   * valid id (QA 2026-07-22 bug #3). Names the expected id kind, lists the ids
   * that actually exist, flags the common change/comment id mix-up, and points
   * at the command that prints current ids. `lead` is the full sentence
   * prefix (e.g. "- Action 3 Failed:") so callers can match the surrounding
   * error style.
   */
  private _action_not_found_error(
    raw_id: string,
    type: string,
    lead = "- Failed to apply action:",
  ): string {
    const change_ids = this._existing_change_ids();
    const comment_ids = this._existing_comment_ids();
    const has_prefix = raw_id.startsWith("Chg:") || raw_id.startsWith("Com:");
    // Bare numeric id, regardless of which prefix (or none) the caller used.
    const bare = raw_id.replace(/^(Chg:|Com:)/, "");
    const find_hint =
      this.id_discovery_hint ||
      "Call `read_docx` with `mode='changes'` on the document again to list the current change (Chg:) and comment (Com:) ids — ids shift between document states.";

    if (type === "reply") {
      const echo = has_prefix ? raw_id : `Com:${bare}`;
      if (change_ids.includes(bare)) {
        return (
          `${lead} reply on ${echo} — Chg:${bare} is a tracked-change id, not a comment. ` +
          "`reply` adds to an existing comment thread (Com:…); to comment on a change instead, " +
          `apply a modify with a \`comment\`. ${find_hint}`
        );
      }
      const avail =
        comment_ids.length > 0
          ? `Comment ids in this document: ${RedlineEngine._format_id_list(comment_ids, "Com:")}. `
          : "This document has no comments to reply to. ";
      return `${lead} reply on ${echo} — no comment with that id exists. ${avail}${find_hint}`;
    }

    const echo = has_prefix ? raw_id : `Chg:${bare}`;
    if (comment_ids.includes(bare)) {
      return (
        `${lead} ${type} on ${echo} — Com:${bare} is a comment id, ` +
        `not a tracked change. accept/reject act on tracked changes (Chg:…); to respond to a ` +
        `comment use \`reply\`. ${find_hint}`
      );
    }
    const avail =
      change_ids.length > 0
        ? `Tracked-change ids in this document: ${RedlineEngine._format_id_list(change_ids, "Chg:")}. `
        : "This document has no tracked changes. ";
    return (
      `${lead} ${type} on ${echo} — no tracked change with that id exists ` +
      `(it may already have been accepted or rejected, or the id is stale). ${avail}${find_hint}`
    );
  }

  /** Not-found variant for an action that named an explicit `part` (issue
   *  #114): says where the id DOES live instead of denying it exists. */
  private _not_found_in_part_error(
    raw_id: string,
    type: string,
    part: string,
    lead = "- Failed to apply action:",
  ): string {
    const bare = raw_id.replace(/^(Chg:|Com:)/, "");
    const echo = raw_id.startsWith("Chg:") ? raw_id : `Chg:${bare}`;
    const elsewhere = this._parts_holding_id(bare);
    const where =
      elsewhere.length > 0
        ? `Revisions with that id exist in: ${elsewhere.join(", ")}. `
        : "";
    const find_hint =
      this.id_discovery_hint ||
      "Call `read_docx` with `mode='changes'` on the document again to list the current change (Chg:) and comment (Com:) ids — ids shift between document states.";
    return (
      `${lead} ${type} on ${echo} — no tracked change with w:id=${bare} exists ` +
      `in part '${part}'. ${where}${find_hint}`
    );
  }

  /**
   * Refusal for a bare id matching revisions in several OPC parts (issue
   * #114). Mirrors the same-id-different-authors guard's principle: when an
   * id cannot name one change, refuse rather than guess — but unlike that
   * terminal case, this one is actionable, so the message says exactly how.
   */
  private _ambiguous_part_error(
    raw_id: string,
    type: string,
    parts: string[],
    lead: string,
  ): string {
    const bare = raw_id.replace(/^Chg:/, "");
    return (
      `${lead} ${type} on Chg:${bare} is ambiguous: revisions with ` +
      `w:id=${bare} exist in ${parts.length} document parts (${parts.join(", ")}). ` +
      `Revision ids are numbered per part, so the bare id cannot name one change. ` +
      `Re-issue the action with \`part\` set to the part whose change you mean, ` +
      `e.g. {"type": "${type}", "target_id": "${bare}", "part": "${parts[0]}"}.`
    );
  }

  /** `indices` as in validate_review_actions: caller-index space for the prose. */
  public apply_review_actions(
    actions: any[],
    indices?: number[],
  ): [number, number, number] {
    const gidx = (pos: number) => (indices ? indices[pos] : pos);
    let applied = 0;
    let skipped = 0;
    let already_resolved = 0;
    (this as any)._last_action_reports = [];
    // id -> how and WHERE it was resolved: ids are per-part (issue #114), so
    // a follow-up naming an explicit different part is a fresh lookup, not a
    // duplicate of this entry.
    const resolved_history = new Map<string, { type: string; part: string }>();

    // Sort actions internally: non-destructive metadata operations (ReplyComment) first,
    // followed by destructive structural operations (AcceptChange, RejectChange).
    // Stable sort preserves the original relative ordering, and we preserve `pos`
    // so diagnostic messages refer to the original array indexes.
    const sortedActions = actions
      .map((action, pos) => ({ action, pos }))
      .sort((a, b) => {
        const aPri = a.action.type === "reply" ? 0 : 1;
        const bPri = b.action.type === "reply" ? 0 : 1;
        if (aPri !== bPri) {
          return aPri - bPri;
        }
        return a.pos - b.pos;
      });

    for (const { action, pos } of sortedActions) {
      const type = action.type;
      if (type === "reply") {
        const cid = action.target_id.replace("Com:", "");
        if (!this._existing_comment_ids().includes(cid)) {
          skipped++;
          this.skipped_details.push(
            this._action_not_found_error(
              action.target_id,
              "reply",
              `- Action ${gidx(pos) + 1} Failed:`,
            ),
          );
          continue;
        }
        let new_id: string;
        try {
          new_id = this.comments_manager.addComment(
            this.author,
            action.text,
            cid,
            this.timestamp,
          );
        } catch (e) {
          if (e instanceof CommentThreadingError) {
            // A reply that cannot be threaded must NOT be written as a new
            // top-level comment. The old path wrote it anyway and reported
            // success, so the agent believed it had answered the reviewer, saw
            // a stray comment instead, retried, and made the document worse
            // (BUG_comment_threading_anchoring_and_typography.md B1).
            skipped++;
            this.skipped_details.push(
              `- Action ${gidx(pos) + 1} Failed: reply on ${action.target_id} — ${e.message}`,
            );
            continue;
          }
          throw e;
        }
        this._anchor_reply_comment(cid, new_id);
        applied++;
        const comLabel = action.target_id.startsWith("Com:")
          ? action.target_id
          : `Com:${cid}`;
        (this as any)._last_action_reports.push({
          index: gidx(pos),
          type: "reply",
          target_id: comLabel,
          resolved_ids: [comLabel],
          status: "applied",
        });
        continue;
      }

      const target_id = action.target_id.replace("Chg:", "");

      // Issue #114: the action may carry an explicit `part` selector.
      const { part: requested_part, error: part_error } =
        this._action_part_filter(action);
      if (part_error) {
        skipped++;
        this.skipped_details.push(
          `- Action ${gidx(pos) + 1} Failed: ${type} on ${action.target_id} — ${part_error}`,
        );
        continue;
      }

      const prior = resolved_history.get(target_id);
      if (
        prior !== undefined &&
        (requested_part === null || requested_part === prior.part)
      ) {
        if (prior.type === type) {
          // Consistent follow-up on the pair: legitimate agent workflow
          // ("accept both ids of the replacement"), but no state transition
          // happens — report it accurately (ADEU-QA-004).
          already_resolved++;
          this.skipped_details.push(
            `- Note: Action ${gidx(pos) + 1} ('${type}' on ${action.target_id}) had no additional effect — ` +
              `the change was already resolved together with its replacement pair by an earlier ` +
              `action in this batch. Counted as already_resolved, not applied.`,
          );
          continue;
        }
        // Contradiction. validate_action_pairing rejects this shape before
        // anything mutates; this guard covers direct callers.
        this.skipped_details.push(
          `- Action ${gidx(pos) + 1} Failed: contradictory action — '${type}' on ${action.target_id}, but ` +
            `the change was already resolved as '${prior.type}' together with its replacement ` +
            `pair by an earlier action in this batch.`,
        );
        skipped++;
        continue;
      }

      // One document walk backs every lookup below (see _getRevisionIndex);
      // it is rebuilt only after this batch's own mutations bump a part's
      // counter, so consecutive non-mutating actions share it.
      //
      // The part a bare id acts on must be UNIQUE (issue #114): ids are
      // numbered per part, so one w:id in two parts names two unrelated
      // changes, and resolving whichever a body-first walk happens to find
      // is exactly the silent mis-resolution this refuses. Same principle
      // as the different-authors guard below — refuse over guess — but this
      // one is actionable: the error says which parts and how to choose.
      const parts_with_id = this._parts_holding_id(target_id);
      let acting_part: string | null = requested_part;
      if (acting_part === null) {
        if (parts_with_id.length > 1) {
          skipped++;
          this.skipped_details.push(
            this._ambiguous_part_error(
              action.target_id,
              type,
              parts_with_id,
              `- Action ${gidx(pos) + 1} Failed:`,
            ),
          );
          continue;
        }
        acting_part = parts_with_id.length === 1 ? parts_with_id[0] : null;
      }

      const all_ins = this._revisionsByTagIn("w:ins", acting_part)
        .filter((n) => n.id === target_id)
        .map((n) => n.el);
      const all_del = this._revisionsByTagIn("w:del", acting_part)
        .filter((n) => n.id === target_id)
        .map((n) => n.el);
      const all_nodes = [...all_ins, ...all_del];
      // Tracked restyles named directly: STYLE_ONLY edits mint a pPrChange
      // with its own id (QA 2026-07-23 F1a), and Word-authored format-only
      // changes carry rPrChange/sectPrChange ids the projection advertises
      // as "[Chg:N format]" — all of them actionable by id
      // (QA round 3, finding 2.2).
      const direct_ppc = PPC_TAGS.flatMap((tag) =>
        this._revisionsByTagIn(tag, acting_part)
          .filter((n) => n.id === target_id)
          .map((n) => n.el),
      );

      if (all_nodes.length === 0 && direct_ppc.length === 0) {
        skipped++;
        this.skipped_details.push(
          // Indexed lead, as the reply branch above and Python
          // (engine.py:5246) already do: the failure envelope reads the
          // caller's index back out of this prose, and an unnumbered skip is
          // blamed on change #1.
          requested_part !== null
            ? this._not_found_in_part_error(
                action.target_id,
                type,
                requested_part,
                `- Action ${gidx(pos) + 1} Failed:`,
              )
            : this._action_not_found_error(
                action.target_id,
                type,
                `- Action ${gidx(pos) + 1} Failed:`,
              ),
        );
        continue;
      }

      // Refuse accept/reject on a w:id shared by revisions from DIFFERENT
      // authors. Uniqueness of w:id is assumed but not guaranteed for
      // externally produced documents (merges, cross-document copy-paste),
      // where one action would silently resolve several unrelated changes
      // (QA 2026-07-17 F9). Same-author reuse is legitimate — this engine
      // itself mints one id across every element of a single logical edit —
      // so authorship is the discriminator.
      const dup_authors = Array.from(
        new Set(
          [...all_nodes, ...direct_ppc].map(
            (n) => n.getAttribute("w:author") || "Unknown",
          ),
        ),
      ).sort();
      if (dup_authors.length > 1) {
        skipped++;
        this.skipped_details.push(
          `- Failed to apply action: ${type} on Chg:${target_id} is ambiguous. The document ` +
            `contains ${all_nodes.length} tracked-change elements sharing w:id=${target_id} from ` +
            `different authors (${dup_authors.join(", ")}) — duplicate revision IDs produced ` +
            `outside this engine (e.g. by a document merge or copy-paste). Acting on this ID ` +
            `would resolve all of them at once. Resolve these changes individually in Word, or ` +
            `apply the intended outcome as an explicit text edit instead.`,
        );
        continue;
      }

      // A modification is one logical unit stored as a contiguous
      // same-author del+ins pair: resolving either side resolves BOTH —
      // Word's atomic replacement handling, and the Python engine's
      // long-standing behavior. Without this, accepting the deletion side
      // left the paired insertion pending (engine divergence,
      // QA 2026-07-19 ADEU-QA-004).
      //
      // QA 2026-07-23 F1: the group is resolved by ID, part-wide. A
      // multi-paragraph replacement spreads ONE insert id across several
      // paragraphs (content <w:ins> elements plus tracked paragraph marks),
      // and the old node-set walk unwound only the sibling-contiguous
      // portion, leaving orphaned insertions pending — including a duplicate
      // of the text a reject had just restored. Collect the group's ids (the
      // named id plus its paired opposite side), then act on EVERY revision
      // element carrying any of them.
      const group_ids = new Set<string>([target_id]);
      for (const node of all_nodes) {
        for (const paired of this._get_paired_nodes(node)) {
          const pid = paired.getAttribute("w:id");
          if (pid) group_ids.add(pid);
        }
      }
      // Chained edits nest revisions (a transient <w:del> inside a pending
      // <w:ins>); they are consumed together with their host, so their ids
      // join the group's bookkeeping — otherwise a batch that enumerates
      // every id from a read hard-fails on the nested member with "no
      // tracked change with that id exists" (QA round 3, finding 2.1).
      //
      // The closure still iterates to a fixed point rather than taking one
      // pass: an id is shared across every element of a single logical edit,
      // so newly added ids can match elements ELSEWHERE in the document whose
      // own nested revisions then join the group. It is now pure in-memory
      // work over the index — the nested lists were recorded during the walk.
      //
      // Everything in the group stays inside acting_part: group ids are only
      // meaningful within the part that minted them (issue #114) — the same
      // number in another part is an unrelated change that must not resolve
      // along with this one.
      const indexedRevisionNodes = REVISION_NODE_TAGS.flatMap((tag) =>
        this._revisionsByTagIn(tag, acting_part),
      );
      let group_size = -1;
      while (group_size !== group_ids.size) {
        group_size = group_ids.size;
        for (const entry of indexedRevisionNodes) {
          if (!entry.id || !group_ids.has(entry.id)) continue;
          for (const nested of entry.nested) {
            if (nested.id) group_ids.add(nested.id);
          }
        }
      }
      const group_nodes: Element[] = [];
      // Insertions first, deletions second — the Python engine's two-pass
      // order. It is load-bearing for comment preservation: unwrapping the
      // <w:ins> side first breaks the wrapping-comment adjacency walk, so a
      // comment spanning the del+ins pair survives an accept (QA round 3,
      // finding 1.1).
      for (const tag of REVISION_NODE_TAGS) {
        for (const entry of this._revisionsByTagIn(tag, acting_part)) {
          if (entry.id && group_ids.has(entry.id)) group_nodes.push(entry.el);
        }
      }
      // Tracked restyles and format-only changes resolve with their group
      // (F1a / QA round 3 finding 2.2): accept strips the change record,
      // reject restores the original properties.
      const group_ppc = PPC_TAGS.flatMap((tag) =>
        this._revisionsByTagIn(tag, acting_part)
          .filter((entry) => entry.id !== null && group_ids.has(entry.id))
          .map((entry) => entry.el),
      );
      // The paragraph that holds the change, captured BEFORE resolving it:
      // afterwards the change element is gone (reject unwraps or deletes it),
      // and with it the only path back to its host (same upward walk as
      // _column_count_at). Used to anchor an accept/reject rationale below.
      const host_p = (() => {
        let curr: Node | null = all_nodes[0] ?? direct_ppc[0] ?? null;
        while (curr) {
          if (curr.nodeType === 1 && (curr as Element).tagName === "w:p")
            return curr as Element;
          curr = curr.parentNode;
        }
        return null;
      })();

      const resolved_now = new Set<string>();
      for (const node of [...group_nodes, ...group_ppc]) {
        const rid = node.getAttribute("w:id");
        if (rid) resolved_now.add(rid);
      }

      // Accept/reject can delete a comment as a side effect when the comment's
      // anchor falls inside the resolved change. Snapshot the comment ids AND
      // their authors first so a removal is reported explicitly — and
      // attributed — instead of happening silently under "1 applied"
      // (QA 2026-07-22 bug #1; authorship added for B2: "never silently delete
      // a comment authored by someone other than the caller").
      const comment_authors_before = this._comment_authors();
      const comments_before = new Set(Object.keys(comment_authors_before));

      // Paragraphs whose INSERTED paragraph mark was rejected: the paragraph
      // break never existed, so each merges back into the paragraph before it
      // (bottom-up, after the node loop).
      const rejected_mark_hosts: Element[] = [];

      // Process pilcrow deletions before content deletions so that paragraph splits
      // can locate the boundary while child <w:del> elements are still intact.
      const sorted_nodes = [...group_nodes].sort((a, b) => {
        const a_is_del_pm =
          a.tagName === "w:del" &&
          (a.parentNode as Element)?.tagName === "w:rPr" &&
          ((a.parentNode as Element)?.parentNode as Element)?.tagName === "w:pPr";
        const b_is_del_pm =
          b.tagName === "w:del" &&
          (b.parentNode as Element)?.tagName === "w:rPr" &&
          ((b.parentNode as Element)?.parentNode as Element)?.tagName === "w:pPr";
        if (a_is_del_pm && !b_is_del_pm) return -1;
        if (!a_is_del_pm && b_is_del_pm) return 1;
        return 0;
      });

      for (const node of sorted_nodes) {
        const is_ins = node.tagName === "w:ins";
        const parent_tag = node.parentNode
          ? (node.parentNode as Element).tagName
          : "";
        const is_trPr = parent_tag === "w:trPr";
        const is_paragraph_mark =
          parent_tag === "w:rPr" &&
          !!node.parentNode?.parentNode &&
          (node.parentNode.parentNode as Element).tagName === "w:pPr";

        if (type === "accept") {
          if (is_ins) {
            // No comment cleanup on the insertion side: accepting a change
            // keeps a comment anchored on the surviving text — Word
            // semantics and Python-engine parity (QA round 3, finding 1.1).
            if (is_trPr) node.parentNode?.removeChild(node);
            else {
              while (node.firstChild)
                node.parentNode?.insertBefore(node.firstChild, node);
              node.parentNode?.removeChild(node);
            }
          } else {
            this._clean_wrapping_comments(node);
            this._delete_comments_in_element(node);
            if (is_trPr) {
              const tr = node.parentNode?.parentNode;
              tr?.parentNode?.removeChild(tr);
            } else {
              node.parentNode?.removeChild(node);
            }
          }
        } else if (type === "reject") {
          if (is_ins) {
            if (is_paragraph_mark) {
              // Rejecting an inserted paragraph mark removes the break the
              // insertion introduced (QA 2026-07-23 F1): drop the mark now,
              // merge the paragraph into its predecessor below.
              let host: Element | null = node.parentNode as Element; // w:rPr
              node.parentNode?.removeChild(node);
              host = host?.parentNode as Element | null; // w:pPr
              host = host?.parentNode as Element | null; // w:p
              if (host && host.tagName === "w:p") {
                rejected_mark_hosts.push(host);
              }
              continue;
            }
            this._clean_wrapping_comments(node);
            this._delete_comments_in_element(node);
            if (is_trPr) {
              const tr = node.parentNode?.parentNode;
              tr?.parentNode?.removeChild(tr);
            } else node.parentNode?.removeChild(node);
          } else {
            // No comment cleanup on the deletion side of a reject: the
            // deleted text is being RESTORED, so a comment anchored on it
            // stays valid (Python-engine parity, QA round 3 finding 1.1).
            if (is_trPr) node.parentNode?.removeChild(node);
            else if (is_paragraph_mark) {
              const rPr = node.parentNode as Element;
              const pPr = rPr ? (rPr.parentNode as Element) : null;
              const hostP = pPr ? (pPr.parentNode as Element) : null;
              if (hostP && hostP.tagName === "w:p") {
                const allChildren = Array.from(hostP.childNodes) as Element[];
                const delNodes = allChildren.filter(
                  (c) => c.nodeType === 1 && c.tagName === "w:del",
                );
                if (delNodes.length > 0) {
                  const lastDel = delNodes[delNodes.length - 1];
                  const lastDelIdx = allChildren.indexOf(lastDel);
                  const trailingChildren = allChildren.slice(lastDelIdx + 1);
                  const hasContent = trailingChildren.some(
                    (c) =>
                      c.nodeType === 1 &&
                      (c.tagName === "w:r" ||
                        c.tagName === "w:sdt" ||
                        c.getElementsByTagName("w:t").length > 0),
                  );
                  if (hasContent && hostP.parentNode) {
                    const doc = hostP.ownerDocument!;
                    const newP = doc.createElement("w:p");
                    const newPPr = pPr!.cloneNode(true) as Element;
                    const newRPr = findChild(newPPr, "w:rPr");
                    if (newRPr) {
                      const dm = findChild(newRPr, "w:del");
                      if (dm) newRPr.removeChild(dm);
                    }
                    newP.appendChild(newPPr);
                    for (const c of trailingChildren) {
                      hostP.removeChild(c);
                      newP.appendChild(c);
                    }
                    hostP.parentNode.insertBefore(newP, hostP.nextSibling);
                  }
                }
              }
              node.parentNode?.removeChild(node);
            } else {
              const delTexts = Array.from(
                node.getElementsByTagName("w:delText"),
              );
              for (const dt of delTexts) {
                const t = dt.ownerDocument!.createElement("w:t");
                t.textContent = dt.textContent;
                if (dt.hasAttribute("xml:space"))
                  t.setAttribute("xml:space", "preserve");
                dt.parentNode?.replaceChild(t, dt);
              }
              while (node.firstChild)
                node.parentNode?.insertBefore(node.firstChild, node);
              node.parentNode?.removeChild(node);
            }
          }
        }
      }

      this._resolve_rejected_mark_hosts(rejected_mark_hosts);

      for (const ppc of group_ppc) {
        if (type === "accept") {
          // The new style/formatting becomes permanent; drop the record.
          ppc.parentNode?.removeChild(ppc);
        } else if (ppc.tagName === "w:pPrChange") {
          this._revert_ppr_change(ppc);
        } else {
          this._revert_props_change(ppc);
        }
      }

      for (const rid of resolved_now) {
        // acting_part is non-null here: matches existed, and every index
        // entry carries its part.
        resolved_history.set(rid, { type, part: acting_part! });
      }
      applied++;
      const resLabels = Array.from(resolved_now)
        .filter(Boolean)
        .sort((a, b) => Number(a) - Number(b))
        .map((r) => `Chg:${r}`);
      (this as any)._last_action_reports.push({
        index: gidx(pos),
        type,
        target_id: action.target_id,
        resolved_ids:
          resLabels.length > 0
            ? resLabels
            : [
                action.target_id.startsWith("Chg:")
                  ? action.target_id
                  : `Chg:${target_id}`,
              ],
        status: "applied",
      });

      if (comments_before.size > 0) {
        const after = new Set(this._existing_comment_ids());
        const removed = Array.from(comments_before).filter((c) => !after.has(c));
        if (removed.length > 0) {
          this.skipped_details.push(
            `- Note: ${type} on ${action.target_id} also removed ` +
              `${RedlineEngine._describe_removed_comments(removed, comment_authors_before)} ` +
              `(including any reply thread) because its anchor was inside the resolved change. ` +
              `This note is informational — the action itself succeeded.`,
          );
        }
      }

      // B4 (docs/improvement_spec.md §4): Node leads here; the Python mirror is required before release.
      // The rationale for an accept/reject is a margin comment, not a field the
      // engine swallows. The text it is about may have just been deleted, so it
      // lands on the nearest surviving run of the host paragraph — and on
      // nothing at all if there is none. Both outcomes are `- Note:` lines: the
      // resolution itself succeeded either way, and the counters keep meaning
      // what they say (spec §10).
      if (action.comment && String(action.comment).trim()) {
        const pos_label = gidx(pos) + 1;
        const anchor = host_p
          ? ((Array.from(host_p.childNodes).find(
              (n) => (n as Element).tagName === "w:r",
            ) as Element | undefined) ?? null)
          : null;
        if (host_p && anchor) {
          const cid = this._attach_comment(
            host_p,
            anchor,
            anchor,
            String(action.comment),
          );
          if (cid) {
            this.skipped_details.push(
              `- Note: Action ${pos_label} ('${type}' on ${action.target_id}) — rationale recorded as Com:${cid}.`,
            );
          }
        } else {
          this.skipped_details.push(
            `- Note: Action ${pos_label} ('${type}' on ${action.target_id}) — the rationale could not be anchored ` +
              `(the resolved text left no surviving run); the ${type} itself succeeded.`,
          );
        }
      }
    }
    // Once per batch, not per action: lookups must stay off one index
    // (review_action_index.test.ts pins the scan budget).
    if (applied > 0) {
      this._prune_empty_paragraph_properties();
      this._sync_fallbacks();
    }
    return [applied, skipped, already_resolved];
  }

  private _apply_table_edit(edit: any, rebuild_map: boolean): boolean {
    const start_idx =
      edit._resolved_start_idx !== undefined &&
      edit._resolved_start_idx !== null
        ? edit._resolved_start_idx
        : edit._match_start_index || 0;
    // The offset must be looked up in the coordinate space it was resolved
    // in: a clean-view offset applied to the raw
    // mapper points at earlier text once tracked changes exist.
    const active_mapper: DocumentMapper = edit._active_mapper_ref || this.mapper;
    const [anchor_run, anchor_para] = active_mapper.get_insertion_anchor(
      start_idx,
      rebuild_map,
    );

    let target_element: Element | null = null;
    if (anchor_run) target_element = anchor_run._element;
    else if (anchor_para) target_element = anchor_para._element;

    if (!target_element) return false;

    let tr: Element | null = target_element;
    while (tr && tr.tagName !== "w:tr") tr = tr.parentNode as Element;
    if (!tr) return false;

    // Reserved in ascending document order by apply_edits (F20); direct
    // callers still mint lazily.
    const row_rev_id =
      (edit._reserved_row_id ?? null) !== null
        ? String(edit._reserved_row_id)
        : null;
    if (edit.type === "delete_row") {
      let trPr = findChild(tr, "w:trPr");
      if (!trPr) {
        trPr = tr.ownerDocument!.createElement("w:trPr");
        tr.insertBefore(trPr, tr.firstChild);
      }
      trPr.appendChild(this._create_track_change_tag("w:del", "", row_rev_id));
      return true;
    } else if (edit.type === "insert_row") {
      const new_tr = tr.ownerDocument!.createElement("w:tr");
      const trPr = tr.ownerDocument!.createElement("w:trPr");
      new_tr.appendChild(trPr);
      trPr.appendChild(this._create_track_change_tag("w:ins", "", row_rev_id));
      // The new row must carry exactly as many cells as the anchor row has
      // columns: pad missing cells with empty strings and drop extras
      // (validation already rejects overfilled batches upfront, QA M3) so a
      // mismatched `cells` list can never produce a structurally
      // inconsistent table row.
      const anchor_cols = findAllDescendants(tr, "w:tc").filter(
        (tc) => tc.parentNode === tr,
      ).length;
      let cell_values: string[] = Array.isArray(edit.cells)
        ? [...edit.cells]
        : [];
      if (anchor_cols > 0) {
        while (cell_values.length < anchor_cols) cell_values.push("");
        cell_values = cell_values.slice(0, anchor_cols);
      }
      for (const value of cell_values) {
        // A page break has no meaning inside a cell, and U+000C cannot be stored.
        const cellText = value.replaceAll(PAGE_BREAK_TOKEN, "");
        const tc = tr.ownerDocument!.createElement("w:tc");
        const p = tr.ownerDocument!.createElement("w:p");
        const r = tr.ownerDocument!.createElement("w:r");
        const t = tr.ownerDocument!.createElement("w:t");
        t.textContent = cellText;
        if (cellText.trim() !== cellText)
          t.setAttribute("xml:space", "preserve");
        r.appendChild(t);
        p.appendChild(r);
        tc.appendChild(p);
        new_tr.appendChild(tc);
      }
      if (edit.position === "above") tr.parentNode?.insertBefore(new_tr, tr);
      else insertAfter(new_tr, tr);
      return true;
    }
    return false;
  }

  /**
   * True when [start_idx, start_idx + match_len) covers exactly one whole
   * paragraph's projected span.
   *
   * A markdown block marker only means "block" when the edit governs the whole
   * block. Gating the restyle on this is what stops a mid-paragraph fragment
   * from restyling its host: modify("Gamma", "- Delta") against "Alpha Gamma"
   * used to bullet the entire paragraph AND corrupt the deletion — the anchor
   * resolution split the run without rebuilding the map, so the <w:del> came
   * out empty and "Gamma" survived, projecting "* Alpha DeltaGamma". Mirrors
   * the Python engine's bounds test in _maybe_paragraph_replace.
   */
  private _match_spans_whole_paragraph(
    active_mapper: any,
    start_idx: number,
    match_len: number,
  ): boolean {
    const end_idx = start_idx + match_len;
    // Per paragraph: [lo, hi] over every span, plus real_lo over spans backed
    // by an actual run. They differ when the projection prepends a virtual
    // marker — a Heading 1 paragraph "2. Confidentiality" projects as
    // "# 2. Confidentiality", so an edit targeting the bare heading text
    // starts at real_lo, not lo. That is still a whole-paragraph edit, so
    // either start is admissible (repro_heading_bug TC-4).
    const bounds = new Map<any, [number, number, number]>();
    for (const s of active_mapper.spans as any[]) {
      if (s.paragraph === null || s.paragraph === undefined) continue;
      // Skip the inter-paragraph "\n\n" virtual separator.
      if (s.run === null && s.text === "\n\n") continue;
      const cur = bounds.get(s.paragraph);
      const real_lo = s.run !== null && s.run !== undefined ? s.start : Infinity;
      if (cur === undefined) {
        bounds.set(s.paragraph, [s.start, s.end, real_lo]);
      } else {
        if (s.start < cur[0]) cur[0] = s.start;
        if (s.end > cur[1]) cur[1] = s.end;
        if (real_lo < cur[2]) cur[2] = real_lo;
      }
    }
    for (const [lo, hi, real_lo] of bounds.values()) {
      if (hi !== end_idx) continue;
      if (lo === start_idx || real_lo === start_idx) return true;
    }
    return false;
  }

  /**
   * Puts back the hyperlink / cross-reference / bookmark markers a plain
   * anchor matched across (DocumentMapper._get_plain_projection): each
   * marker's visible text is located in the replacement by aligning it with
   * the matched plain text, and the marker is written back in its place, so
   * the marker-preserving split leaves the link / field XML untouched.
   * Returns new_text unchanged when the anchor did not cross a marker, and
   * null when the replacement changes or drops a marker's visible text.
   * Python twin: same name.
   */
  private static _restore_matched_whitespace(
    actual_doc_text: string,
    caller_target: string,
    new_text: string,
  ): string {
    if (!new_text || !actual_doc_text || !caller_target) return new_text;
    if (!/[\r\n]/.test(caller_target) || !/[\r\n]/.test(new_text)) {
      return new_text;
    }

    const minLen = Math.min(caller_target.length, new_text.length);
    let pLen = 0;
    while (pLen < minLen && caller_target[pLen] === new_text[pLen]) {
      pLen++;
    }
    let sLen = 0;
    while (
      sLen < minLen - pLen &&
      caller_target[caller_target.length - 1 - sLen] ===
        new_text[new_text.length - 1 - sLen]
    ) {
      sLen++;
    }
    if (pLen === 0 && sLen === 0) return new_text;

    const escapeRegExp = (s: string) =>
      s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const docPlain = actual_doc_text.replace(/(\*\*|__|_)/g, "");
    let prefix = new_text.slice(0, pLen);
    const middle = new_text.slice(
      pLen,
      sLen > 0 ? new_text.length - sLen : new_text.length,
    );
    let suffix = sLen > 0 ? new_text.slice(new_text.length - sLen) : "";

    if (/[\r\n]/.test(prefix)) {
      const matches = Array.from(
        prefix.matchAll(/(\S+)([ \t]*[\r\n]+[ \t\r\n]*)/g),
      );
      for (const m of matches) {
        const leftTok = m[1];
        const nlWs = m[2];
        if (!docPlain.includes(leftTok + nlWs)) {
          const mDoc = docPlain.match(
            new RegExp(escapeRegExp(leftTok) + "([ \\t]+)"),
          );
          if (mDoc) {
            prefix = prefix.replace(leftTok + nlWs, leftTok + mDoc[1]);
          }
        }
      }
    }

    if (/[\r\n]/.test(suffix)) {
      const matches = Array.from(
        suffix.matchAll(/([ \t]*[\r\n]+[ \t\r\n]*)(\S+)/g),
      );
      for (const m of matches) {
        const nlWs = m[1];
        const rightTok = m[2];
        if (!docPlain.includes(nlWs + rightTok)) {
          const mDoc = docPlain.match(
            new RegExp("([ \\t]+)" + escapeRegExp(rightTok)),
          );
          if (mDoc) {
            suffix = suffix.replace(nlWs + rightTok, mDoc[1] + rightTok);
          }
        }
      }
    }

    return prefix + middle + suffix;
  }

  private static _restore_matched_list_prefix(
    mapper: DocumentMapper,
    start_idx: number,
    actual_doc_text: string,
    caller_target: string,
    new_text: string,
  ): string {
    if (!new_text || !caller_target || actual_doc_text === caller_target) {
      return new_text;
    }
    for (const s of mapper.spans) {
      if (s.start > start_idx) break;
      if (s.start === start_idx && s.run === null && s.canonical_prefix) {
        if (
          !actual_doc_text.startsWith(s.text) ||
          caller_target.startsWith(s.text)
        ) {
          return new_text;
        }
        const doc_body = actual_doc_text.slice(s.text.length);
        if (!doc_body || caller_target.length <= doc_body.length) {
          return new_text;
        }
        const caller_prefix = caller_target.slice(
          0,
          caller_target.length - doc_body.length,
        );
        if (new_text.startsWith(caller_prefix)) {
          return s.text + new_text.slice(caller_prefix.length);
        }
        return new_text;
      }
    }
    return new_text;
  }

  private static _reinject_anchor_markers(
    mapper: DocumentMapper,
    start: number,
    length: number,
    caller_target: string,
    new_text: string,
  ): string | null {
    const has_marker = (s: string) => new RegExp(ANCHOR_MARKER_RE.source).test(s);
    if (!new_text || has_marker(caller_target || "")) return new_text;
    if (!has_marker(mapper.full_text.substring(start, start + length))) return new_text;
    const [plain, markers] = mapper.anchor_markers_in_range(start, length);
    if (markers.length === 0) return new_text;

    // A match widened over a whole marker carries plain text the caller's
    // target did not: frame the replacement with the same text.
    const norm_plain = normalize_smart_quotes(plain);
    const norm_target = normalize_smart_quotes(
      mapper._strip_markdown_formatting(caller_target),
    );
    const k = norm_target ? norm_plain.indexOf(norm_target) : -1;
    if (k >= 0) {
      new_text = plain.substring(0, k) + new_text + plain.substring(k + norm_target.length);
    }

    const dmp = new diff_match_patch();
    const diffs = dmp.diff_main(norm_plain, normalize_smart_quotes(new_text));
    const new_pos: (number | null)[] = new Array(plain.length).fill(null);
    let p = 0;
    let n = 0;
    for (const [op, chunk] of diffs) {
      if (op === 0) {
        for (let j = 0; j < chunk.length; j++) new_pos[p + j] = n + j;
      }
      if (op !== 1) p += chunk.length;
      if (op !== -1) n += chunk.length;
    }

    const placements: [number, number, string][] = [];
    for (const [marker, a, b] of markers) {
      if (a === b) {
        // bookmark: no visible text, keep its position
        let pos: number;
        if (a < plain.length && new_pos[a] !== null) pos = new_pos[a]!;
        else if (a > 0 && new_pos[a - 1] !== null) pos = new_pos[a - 1]! + 1;
        else pos = dmp.diff_xIndex(diffs, a);
        placements.push([pos, pos, marker]);
        continue;
      }
      const mapped = new_pos.slice(a, b);
      if (mapped.some((x) => x === null) || mapped[mapped.length - 1]! - mapped[0]! !== b - a - 1) {
        return null;
      }
      placements.push([mapped[0]!, mapped[mapped.length - 1]! + 1, marker]);
    }

    placements.sort((x, y) => y[0] - x[0] || y[1] - x[1]);
    for (const [s, e, marker] of placements) {
      new_text = new_text.substring(0, s) + marker + new_text.substring(e);
    }
    return new_text;
  }

  private _pre_resolve_heuristic_edit(edit: any): any {
    if (!edit.target_text) return null;

    const is_regex = edit.regex || false;
    const match_mode = edit.match_mode || "strict";

    let matches = this.mapper.drop_virtual_only_matches(
      this.mapper.find_all_match_indices(edit.target_text, is_regex),
    );
    let use_clean_map = false;

    if (matches.length === 0) {
      if (!this.clean_mapper)
        this.clean_mapper = new DocumentMapper(this.doc, true);
      matches = this.clean_mapper.drop_virtual_only_matches(
        this.clean_mapper.find_all_match_indices(edit.target_text, is_regex),
      );
      if (matches.length > 0) use_clean_map = true;
      else return null;
    }

    const active_mapper = use_clean_map ? this.clean_mapper! : this.mapper;

    let live_matches: [number, number][] = [];
    for (const [s, match_len] of matches) {
      const realSpans = active_mapper.spans.filter(
        (span) =>
          span.run !== null && span.end > s && span.start < s + match_len,
      );
      // Virtual-only matches were already dropped above; here we only skip
      // matches buried entirely inside tracked deletions.
      if (realSpans.length === 0 || realSpans.some((span) => !span.del_id)) {
        live_matches.push([s, match_len]);
      }
    }

    if (live_matches.length === 0) return null;

    if (match_mode === "strict" || match_mode === "first") {
      live_matches = live_matches.slice(0, 1);
    }

    const all_sub_edits: any[] = [];

    for (const [start_idx, match_len] of live_matches) {
      const actual_doc_text = active_mapper.full_text.substring(
        start_idx,
        start_idx + match_len,
      );
      let current_effective_new_text = edit.new_text || "";

      // Cell anchors ({#cell:<paraId>}) are pure position markers with no real
      // content — they let the model address an empty (or any) table cell that
      // has no run to diff against. Treat such a target as a clean INSERTION at
      // the anchor's paragraph: never delete the marker, never run trim_common_context
      // (which refuses to split inside {#...} markup and yields a no-op MODIFICATION).
      // Strip any echoed anchor from new_text so the model can send either
      // "June 22, 2026" or "June 22, 2026{#cell:...}" and get the same result.
      if (/^\{#cell:[^}]+\}$/.test(actual_doc_text.trim())) {
        let ins_text = current_effective_new_text;
        // Drop a leading/trailing copy of the same anchor token if echoed.
        ins_text = ins_text.split(actual_doc_text.trim()).join("");
        // A NON-empty cell: the anchor sits after the existing cell text, so
        // the insertion lands at the END of the cell — and a new_text that
        // echoes the existing content ("By: /s/ Signer" for a cell already
        // reading "By: ") must not duplicate it, nor glue words together
        // (QA round 3, finding 1.3).
        const anchor_span = active_mapper.spans.find(
          (s) =>
            s.start <= start_idx && start_idx < s.end && s.paragraph !== null,
        );
        if (anchor_span && ins_text) {
          const existing_cell_text = active_mapper.spans
            .filter(
              (s) =>
                s.end <= start_idx &&
                s.run !== null &&
                s.paragraph !== null &&
                s.paragraph._element === anchor_span.paragraph!._element,
            )
            .map((s) => s.text)
            .join("");
          if (existing_cell_text) {
            for (const candidate of [
              existing_cell_text,
              existing_cell_text.replace(/\s+$/, ""),
            ]) {
              if (candidate && ins_text.startsWith(candidate)) {
                ins_text = ins_text
                  .substring(candidate.length)
                  .replace(/^\s+/, "");
                break;
              }
            }
            if (
              ins_text &&
              !/\s$/.test(existing_cell_text) &&
              !/^\s/.test(ins_text)
            ) {
              ins_text = " " + ins_text;
            }
          }
        }
        if (ins_text) {
          all_sub_edits.push({
            type: "modify",
            target_text: "",
            new_text: ins_text,
            comment: edit.comment,
            // Insert at the anchor token's start so the new run lands inside
            // the cell paragraph that get_insertion_anchor resolves there.
            _match_start_index: start_idx,
            _internal_op: "INSERTION",
            _active_mapper_ref: active_mapper,
          });
        } else if (edit.comment) {
          // Anchor target with empty effective new_text but a comment: attach
          // the comment to the cell paragraph.
          all_sub_edits.push({
            type: "modify",
            target_text: "",
            new_text: "",
            comment: edit.comment,
            _match_start_index: start_idx,
            _internal_op: "COMMENT_ONLY",
            _active_mapper_ref: active_mapper,
          });
        }
        continue;
      }

      if (is_regex && current_effective_new_text) {
        try {
          current_effective_new_text = actual_doc_text.replace(
            compileRegexWithInlineFlags(edit.target_text),
            current_effective_new_text,
          );
        } catch (e) {}
        RedlineEngine._flag_surviving_python_backreference(
          edit,
          current_effective_new_text,
        );
      }

      // The matcher forgave a typographic mismatch to find this occurrence (an
      // LLM writes "parties' Master", the document reads "parties’ Master"), so
      // the writer must forgive the same one: otherwise the caller's straight
      // quotes are written back verbatim and every untargeted curly character
      // becomes a real tracked change on a provision nobody touched (B4,
      // BUG_comment_threading_anchoring_and_typography.md). Keyed on the MATCH
      // being typography-forgiving — a caller who quotes the document's own
      // characters and asks for different ones still gets the change.
      current_effective_new_text = RedlineEngine._restore_matched_list_prefix(
        active_mapper,
        start_idx,
        actual_doc_text,
        edit.target_text,
        current_effective_new_text,
      );
      current_effective_new_text = restore_matched_typography(
        actual_doc_text,
        edit.target_text,
        current_effective_new_text,
      );
      current_effective_new_text = RedlineEngine._restore_matched_whitespace(
        actual_doc_text,
        edit.target_text,
        current_effective_new_text,
      );
      const with_markers = RedlineEngine._reinject_anchor_markers(
        active_mapper,
        start_idx,
        match_len,
        edit.target_text,
        current_effective_new_text,
      );
      // validate_edits reports this; direct apply_edits callers bypass it,
      // so skip the occurrence rather than corrupt it.
      if (with_markers === null) continue;
      current_effective_new_text = with_markers;

      // Stash the first occurrence's full match for the report preview, so it
      // can show the complete logical change rather than only the first
      // word-diff sub-edit (e.g. "{--two--}{++five++} (2) years" for a
      // "two (2) years" -> "five (5) years" edit). Mirrors Python (QA H1).
      if (!edit._preview_span) {
        edit._preview_span = [start_idx, match_len];
        edit._preview_matched_text = actual_doc_text;
        edit._preview_new_text = current_effective_new_text;
        edit._preview_mapper_ref = active_mapper;
      }

      const [edit_target_clean, edit_target_style] = this._parse_markdown_style(
        edit.target_text,
      );
      const [edit_new_clean, edit_new_style] = this._parse_markdown_style(
        current_effective_new_text,
      );

      if (
        edit_target_style !== edit_new_style &&
        this._match_spans_whole_paragraph(active_mapper, start_idx, match_len)
      ) {
        const [actual_clean] = this._parse_markdown_style(actual_doc_text);
        const final_target = actual_clean;
        const final_new = edit_new_clean;
        const style_op =
          final_target === final_new ? "STYLE_ONLY" : "STYLE_AND_TEXT";
        const prefix_offset = actual_doc_text.indexOf(actual_clean);
        const effective_start_idx =
          start_idx + (prefix_offset !== -1 ? prefix_offset : 0);
        const resolved_style =
          edit_new_style !== null ? edit_new_style : "Normal";

        all_sub_edits.push({
          type: "modify",
          target_text: final_target,
          new_text: final_new,
          comment: edit.comment,
          _match_start_index: effective_start_idx,
          _internal_op: style_op,
          _new_style: resolved_style,
          _active_mapper_ref: active_mapper,
        });
        continue;
      }

      for (const sub of this._resolve_single_match(
        edit,
        start_idx,
        match_len,
        active_mapper,
        actual_doc_text,
        current_effective_new_text,
      )) {
        all_sub_edits.push(sub);
      }
    }

    if (all_sub_edits.length === 0) return null;
    if (match_mode === "all" || all_sub_edits.length > 1) return all_sub_edits;
    return all_sub_edits[0];
  }

  /**
   * Resolves an edit that keeps every structural marker it spans (same
   * cross-references, hyperlinks and images, in the same order) as one
   * sub-edit per CHANGED gap between the markers, so the markers' XML (REF
   * fields, w:hyperlink, drawings) is never touched. Without this, a kept
   * `[~2.1~](#_Ref1)` reached the whole-span markdown path (the `_` reads as
   * markup), the field result was track-deleted and the projection markup was
   * inserted as literal run text. A comment goes on the first changed gap, the
   * precedent the table-cell and paragraph splits set. Returns null when the
   * edit does not keep its markers. Python twin: same name.
   */
  private _split_around_kept_markers(
    edit: any,
    start_idx: number,
    active_mapper: any,
    actual_doc_text: string,
    effective_new_text: string,
  ): any[] | null {
    if (actual_doc_text === effective_new_text || !actual_doc_text.includes("](")) {
      return null;
    }
    const t_markers = [...actual_doc_text.matchAll(STRUCTURAL_MARKER_RE)];
    const n_markers = [...effective_new_text.matchAll(STRUCTURAL_MARKER_RE)];
    if (
      t_markers.length === 0 ||
      t_markers.length !== n_markers.length ||
      t_markers.some((m, k) => m[0] !== n_markers[k][0])
    ) {
      return null;
    }

    const overlaps_virtual_pipe =
      active_mapper &&
      active_mapper.spans.some(
        (s: any) =>
          s.text === " | " &&
          (s.run === null || s.run === undefined) &&
          s.start < start_idx + actual_doc_text.length &&
          s.end > start_idx,
      );
    const span_all_gaps =
      Boolean(edit.comment) &&
      this.commented_change_granularity === "word" &&
      !overlaps_virtual_pipe;

    const sub_edits: any[] = [];
    let comment = span_all_gaps ? null : edit.comment;
    let t_pos = 0;
    let n_pos = 0;
    for (let k = 0; k <= t_markers.length; k++) {
      const t_m = t_markers[k];
      const n_m = n_markers[k];
      const t_gap = actual_doc_text.substring(t_pos, t_m ? t_m.index : actual_doc_text.length);
      const n_gap = effective_new_text.substring(n_pos, n_m ? n_m.index : effective_new_text.length);
      if (t_gap !== n_gap) {
        const gap_edit = { type: "modify", target_text: t_gap, new_text: n_gap, comment };
        comment = null;
        sub_edits.push(
          ...this._resolve_single_match(gap_edit, start_idx + t_pos, t_gap.length, active_mapper, t_gap, n_gap),
        );
      }
      if (t_m && n_m) {
        t_pos = t_m.index + t_m[0].length;
        n_pos = n_m.index + n_m[0].length;
      }
    }

    if (span_all_gaps && sub_edits.length > 0) {
      if (sub_edits.every((se) => se._internal_op === "COMMENT_ONLY")) {
        sub_edits[0].comment = edit.comment;
      } else {
        for (const sub_edit of sub_edits) {
          if (sub_edit._internal_op !== "COMMENT_ONLY") {
            sub_edit._group_comment = edit.comment;
          }
        }
      }
    }
    for (const sub_edit of sub_edits) sub_edit._split_group_id = start_idx;
    return sub_edits.length > 0 ? sub_edits : null;
  }

  /**
   * Resolves ONE occurrence of a heuristic edit into apply-ready sub-edits.
   * Python twin: RedlineEngine._resolve_single_match. Kept separate so the
   * structural-marker split (_split_around_kept_markers) can resolve each
   * changed gap through the same rules.
   */
  private _resolve_single_match(
    edit: any,
    start_idx: number,
    match_len: number,
    active_mapper: any,
    actual_doc_text: string,
    current_effective_new_text: string,
  ): any[] {
    const kept_marker_edits = this._split_around_kept_markers(
      edit,
      start_idx,
      active_mapper,
      actual_doc_text,
      current_effective_new_text,
    );
    if (kept_marker_edits !== null) return kept_marker_edits;

    const out: any[] = [];
    if (
      actual_doc_text === current_effective_new_text ||
      edit.target_text === current_effective_new_text
    ) {
      out.push({
        type: "modify",
        target_text: actual_doc_text,
        new_text: actual_doc_text,
        comment: edit.comment,
        _match_start_index: start_idx,
        _internal_op: "COMMENT_ONLY",
        _active_mapper_ref: active_mapper,
      });
      return out;
    }

    let overlaps_virtual_pipe = false;
    if (active_mapper) {
      overlaps_virtual_pipe = active_mapper.spans.some(
        (s: any) =>
          s.text === " | " &&
          (s.run === null || s.run === undefined) &&
          s.start < start_idx + match_len &&
          s.end > start_idx,
      );
    }

    if (overlaps_virtual_pipe) {
      const actual_cells = actual_doc_text.split("|");
      const new_cells = current_effective_new_text.split("|");

      if (actual_cells.length !== new_cells.length) {
        throw new BatchValidationError([
          `Target text spans ${actual_cells.length} table cells, but replacement provides ${new_cells.length}. To modify text without altering table structure (rows or columns), ensure the replacement contains the exact same number of '|' separators (e.g., replace with 'CellC | ' to empty the second cell).`
        ]);
      }

      if (actual_cells.length > 1) {
        const sub_edits: any[] = [];

        // actual_doc_text IS the document slice at
        // [start_idx, start_idx + len): per-cell offsets are exact
        // arithmetic over that slice — never a search of mapper.full_text,
        // which cannot distinguish repeated cell text and lands in the
        // wrong cell when the matched range starts inside a " | "
        // separator.
        let cell_start_in_target = 0;

        // Determine which cell receives the comment
        let target_comment_idx = 0;
        for (let idx = 0; idx < actual_cells.length; idx++) {
          if (actual_cells[idx].trim() !== new_cells[idx].trim()) {
            target_comment_idx = idx;
            break;
          }
        }

        for (let cell_idx = 0; cell_idx < actual_cells.length; cell_idx++) {
          const a_cell = actual_cells[cell_idx];
          const n_cell = new_cells[cell_idx];
          const a_clean = a_cell.trim();
          const n_clean = n_cell.trim();
          const actual_start =
            start_idx +
            cell_start_in_target +
            (a_clean ? a_cell.indexOf(a_clean) : 0);

          const should_attach_comment = (edit.comment !== null && edit.comment !== undefined) && (cell_idx === target_comment_idx);

          if (a_clean !== n_clean || should_attach_comment) {
            const cell_sub_edits = this._word_diff_sub_edits(
              a_clean,
              n_clean,
              actual_start,
              should_attach_comment ? edit.comment : null,
              true,
              active_mapper,
            );
            for (const se of cell_sub_edits) {
              se._original_target_text = edit.target_text;
              se._split_group_id = start_idx;
              sub_edits.push(se);
            }
          }

          cell_start_in_target += a_cell.length + 1; // +1 for the '|'
        }

        for (const sub of sub_edits) {
          out.push(sub);
        }
        return out;
      }
      // Exactly one "cell": the target merely brushes a separator (its
      // match range starts or ends inside " | ") without crossing into
      // another cell's text. That is an ordinary in-cell edit — fall
      // through to the standard resolution.
    }

    let has_markdown = false;
    if (edit.target_text && (edit.target_text.includes("**") || edit.target_text.includes("_"))) {
      has_markdown = true;
    }
    if (current_effective_new_text && (current_effective_new_text.includes("**") || current_effective_new_text.includes("_"))) {
      has_markdown = true;
    }

    let effective_op = "";
    let final_target = "";
    let final_new = "";
    let effective_start_idx = start_idx;

    if (current_effective_new_text.startsWith(actual_doc_text)) {
      effective_op = "INSERTION";
      final_new = current_effective_new_text.substring(actual_doc_text.length);
      effective_start_idx = start_idx + match_len;
    } else {
      const [prefix_len, suffix_len] = trim_common_context(
        actual_doc_text,
        current_effective_new_text,
      );
      const t_end = actual_doc_text.length - suffix_len;
      const n_end = current_effective_new_text.length - suffix_len;

      final_target = actual_doc_text.substring(prefix_len, t_end);
      final_new = current_effective_new_text.substring(prefix_len, n_end);
      effective_start_idx = start_idx + prefix_len;
    }

    if (has_markdown) {
      if (!final_target && final_new) {
        effective_op = "INSERTION";
      } else if (final_target && !final_new) {
        effective_op = "DELETION";
      } else if (final_target && final_new) {
        effective_op = "MODIFICATION";
      } else {
        out.push({
          type: "modify",
          target_text: final_target,
          new_text: final_new,
          comment: edit.comment,
          _match_start_index: effective_start_idx,
          _internal_op: "COMMENT_ONLY",
          _active_mapper_ref: active_mapper,
        });
        return out;
      }

      out.push({
        type: "modify",
        target_text: final_target,
        new_text: final_new,
        comment: edit.comment,
        _resolved_start_idx: effective_start_idx,
        _match_start_index: effective_start_idx,
        _internal_op: effective_op,
        _active_mapper_ref: active_mapper,
      });
      return out;
    }

    // Balanced multi-paragraph modification: the matched span crosses one or
    // more paragraph breaks and the replacement preserves the same number of
    // breaks. Apply it as one independent sub-edit per paragraph segment so
    // the structural \n\n breaks are left intact. Each sub-edit shares a
    // _split_group_id (the occurrence's start index) so the batch report
    // counts it as a single applied edit. Unbalanced cases (a genuine
    // paragraph merge or split) fall through to the single-span path and are
    // rejected by validate_edits.
    const target_segs = actual_doc_text.split("\n\n");
    const new_segs = current_effective_new_text.split("\n\n");
    if (
      actual_doc_text.includes("\n\n") &&
      target_segs.length === new_segs.length
    ) {
      const split_sub_edits: any[] = [];
      let seg_offset = start_idx;
      let comment_assigned = false;
      for (let k = 0; k < target_segs.length; k++) {
        const t_seg = target_segs[k];
        const n_seg = new_segs[k];
        if (t_seg !== n_seg) {
          const seg_comment =
            edit.comment && !comment_assigned ? edit.comment : null;
          const seg_sub_edits = this._word_diff_sub_edits(
            t_seg,
            n_seg,
            seg_offset,
            seg_comment,
            false,
            active_mapper,
          );
          if (seg_sub_edits.some((se) => se.comment !== null && se.comment !== undefined)) {
            comment_assigned = true;
          }
          for (const se of seg_sub_edits) {
            se._split_group_id = start_idx;
            split_sub_edits.push(se);
          }
        }
        // Advance past this segment plus its "\n\n" separator span.
        seg_offset += t_seg.length + 2;
      }
      if (split_sub_edits.length > 0) {
        for (const sub of split_sub_edits) out.push(sub);
        return out;
      }
    }

    // After trimming shared context, an edit whose target remainder is
    // EMPTY is a pure insertion with exactly one hunk. Resolve it
    // directly at the effective offset instead of word-diffing the full
    // strings: dmp's alignment can cross-match punctuation between the
    // shared context and the inserted text (pairing the period of "two."
    // with "marker.") and split the insertion apart.
    if (!final_target && final_new) {
      out.push({
        type: "modify",
        target_text: "",
        new_text: final_new,
        comment: edit.comment,
        _resolved_start_idx: effective_start_idx,
        _match_start_index: effective_start_idx,
        _internal_op: "INSERTION",
        _active_mapper_ref: active_mapper,
      });
      return out;
    }

    const sub_edits = this._word_diff_sub_edits(
      actual_doc_text,
      current_effective_new_text,
      start_idx,
      edit.comment,
      false,
      active_mapper,
    );
    for (const se of sub_edits) {
      se._split_group_id = start_idx;
      out.push(se);
    }
    return out;
  }

  /**
   * Split a <w:ins> so that everything up to and INCLUDING split_after stays in
   * a left <w:ins>, new_elem is placed between, and the remainder moves to a
   * right <w:ins> — all at the grandparent level. Used when revising another
   * author's pending insertion: the <w:del> stays nested in their <w:ins> while
   * our replacement <w:ins> lands as a sibling, so we never nest <w:ins> in
   * <w:ins>.
   */
  private _insert_and_split_ins(
    parent_ins: Element,
    anchor: Element,
    new_elem: Element,
    split_before: boolean = false,
  ) {
    const grandparent = parent_ins.parentNode as Element | null;
    if (!grandparent) return;
    // cloneNode(false) copies the attributes (author/id/date) onto both halves.
    // The split lands after `anchor` by default; with split_before the anchor
    // itself goes to the right half so new_elem ends up in front of it.
    const left = parent_ins.cloneNode(false) as Element;
    const right = parent_ins.cloneNode(false) as Element;
    let toRight = false;
    for (const kid of Array.from(parent_ins.childNodes)) {
      parent_ins.removeChild(kid);
      if (split_before && kid === anchor) toRight = true;
      if (!toRight) {
        left.appendChild(kid);
        if (kid === anchor) toRight = true;
      } else {
        right.appendChild(kid);
      }
    }
    if (left.childNodes.length > 0) grandparent.insertBefore(left, parent_ins);
    grandparent.insertBefore(new_elem, parent_ins);
    if (right.childNodes.length > 0)
      grandparent.insertBefore(right, parent_ins);
    grandparent.removeChild(parent_ins);
  }

  private _apply_comment_only(
    edit: any,
    active_mapper: any,
    start_idx: number,
    length: number,
    rebuild_map: boolean,
  ): boolean {
    const target_runs = active_mapper.find_target_runs_by_index(
      start_idx,
      length,
      rebuild_map,
    );
    if (target_runs.length === 0) return false;
    if (!edit.comment) return true;

    const first_el = target_runs[0]._element;
    const last_el = target_runs[target_runs.length - 1]._element;

    let start_p: Element | null = first_el;
    while (start_p && start_p.tagName !== "w:p")
      start_p = start_p.parentNode as Element;
    let end_p: Element | null = last_el;
    while (end_p && end_p.tagName !== "w:p")
      end_p = end_p.parentNode as Element;
    if (!start_p || !end_p) return false;

    const ascend_to_paragraph_child = (el: Element, p: Element): Element => {
      let cur: Element = el;
      while (cur.parentNode && cur.parentNode !== p) {
        cur = cur.parentNode as Element;
      }
      return cur;
    };
    const first_anchor = ascend_to_paragraph_child(first_el, start_p);
    const last_anchor = ascend_to_paragraph_child(last_el, end_p);

    if (start_p === end_p) {
      this._attach_comment(start_p, first_anchor, last_anchor, edit.comment);
    } else {
      this._attach_comment_spanning(
        start_p,
        first_anchor,
        end_p,
        last_anchor,
        edit.comment,
      );
    }
    return true;
  }

  private _apply_single_edit_indexed(
    edit: any,
    orig_new: string | null,
    rebuild_map: boolean,
  ): boolean {
    let op = edit._internal_op;
    const active_mapper = edit._active_mapper_ref || this.mapper;
    const start_idx =
      edit._resolved_start_idx !== undefined &&
      edit._resolved_start_idx !== null
        ? edit._resolved_start_idx
        : edit._match_start_index || 0;
    const length = edit.target_text ? edit.target_text.length : 0;

    // Indexed edits (caller-supplied _match_start_index, e.g. straight from
    // generate_edits_from_text) bypass _pre_resolve_heuristic_edit — the only
    // place _internal_op is normally assigned. Without this fallback the
    // deletion sweep below still runs but no insertion branch does: a
    // replacement silently degrades to a pure tracked deletion and a pure
    // insertion fails. Mirrors the Python engine.
    if (op === undefined || op === null) {
      if (!edit.target_text && edit.new_text) {
        op = "INSERTION";
      } else if (edit.target_text && !edit.new_text) {
        op = "DELETION";
      } else {
        op = "MODIFICATION";
      }
    }

    // Explicit bold/italic markers in the edit make the markers
    // authoritative: inserted runs must not additionally inherit the replaced
    // span's emphasis (QA 2026-07-19 F-02). Keys on THIS resolved edit's
    // post-trim fields: identical markers on both sides were absorbed into
    // context (formatting unchanged — keep inheriting), and plain edits
    // fuzzy-matched onto styled text never receive marker hunks at all.
    const suppress_emphasis = this._edit_declares_emphasis(edit);

    // Restyling an EXISTING paragraph is deferred for STYLE_AND_TEXT until
    // the replacement's revision ids exist: the tracked w:pPrChange shares
    // the insertion's id so accept/reject resolve the restyle together with
    // the text change (QA 2026-07-23 F1a).
    let deferred_restyle_el: Element | null = null;

    if (op === "STYLE_ONLY" || op === "STYLE_AND_TEXT") {
      const [anchor_run, anchor_para] = active_mapper.get_insertion_anchor(
        start_idx,
        rebuild_map,
      );
      let target_para_el: Element | null = null;
      if (anchor_para) {
        target_para_el = anchor_para._element;
      } else if (anchor_run) {
        let walker: Element | null = anchor_run._element;
        while (walker && walker.tagName !== "w:p") {
          walker = walker.parentNode as Element | null;
        }
        target_para_el = walker;
      }

      if (target_para_el && edit._new_style) {
        if (op === "STYLE_ONLY") {
          // A pure restyle is a formatting revision of its own.
          this._set_paragraph_style(
            target_para_el,
            edit._new_style,
            this._getNextId(),
          );
        } else {
          deferred_restyle_el = target_para_el;
        }
      }

      if (op === "STYLE_ONLY") {
        if (edit.comment) {
          const target_runs = active_mapper.find_target_runs_by_index(
            start_idx,
            length,
            rebuild_map,
          );
          if (target_runs.length > 0) {
            const first_el = target_runs[0]._element;
            const last_el = target_runs[target_runs.length - 1]._element;
            let start_p: Element | null = first_el;
            while (start_p && start_p.tagName !== "w:p")
              start_p = start_p.parentNode as Element;
            let end_p: Element | null = last_el;
            while (end_p && end_p.tagName !== "w:p")
              end_p = end_p.parentNode as Element;
            if (start_p && end_p) {
              const ascend_to_paragraph_child = (
                el: Element,
                p: Element,
              ): Element => {
                let cur: Element = el;
                while (cur.parentNode && cur.parentNode !== p) {
                  cur = cur.parentNode as Element;
                }
                return cur;
              };
              const first_anchor = ascend_to_paragraph_child(first_el, start_p);
              const last_anchor = ascend_to_paragraph_child(last_el, end_p);
              if (start_p === end_p) {
                this._attach_comment(
                  start_p,
                  first_anchor,
                  last_anchor,
                  edit.comment,
                );
              } else {
                this._attach_comment_spanning(
                  start_p,
                  first_anchor,
                  end_p,
                  last_anchor,
                  edit.comment,
                );
              }
            }
          }
        }
        return true;
      }

      if (edit.target_text && edit.new_text) {
        op = "MODIFICATION";
      } else if (!edit.target_text && edit.new_text) {
        op = "INSERTION";
      } else if (edit.target_text && !edit.new_text) {
        op = "DELETION";
      } else {
        op = "COMMENT_ONLY";
      }
    }

    // Prefer the ids reserved in ascending document order by apply_edits
    // (QA 2026-07-23 F20); direct callers that bypass reservation still mint
    // here.
    const del_id = ["DELETION", "MODIFICATION"].includes(op)
      ? ((edit._reserved_del_id ?? null) !== null
          ? String(edit._reserved_del_id)
          : this._getNextId())
      : null;
    const ins_id = ["INSERTION", "MODIFICATION"].includes(op)
      ? ((edit._reserved_ins_id ?? null) !== null
          ? String(edit._reserved_ins_id)
          : this._getNextId())
      : null;

    if (deferred_restyle_el && edit._new_style) {
      this._set_paragraph_style(
        deferred_restyle_el,
        edit._new_style,
        ins_id ?? del_id ?? this._getNextId(),
      );
    }

    if (op === "COMMENT_ONLY") {
      return this._apply_comment_only(edit, active_mapper, start_idx, length, rebuild_map);
    }
    if (op === "INSERTION") {
      let final_new_text = edit.new_text || "";

      // A MACHINE-PINNED pure insertion (diff/text round-trip output:
      // authored with an empty target and no parent edit) positioned in the
      // separator gap between the body and a following part anchors to the
      // end of the BODY with forced new-paragraph semantics — anchoring on
      // the next part's first paragraph writes the new final body paragraph
      // into word/footer1.xml. Insertions DERIVED from a target-anchored
      // edit (parent ref set — e.g. prepending "DRAFT " to "FOOTER MARKER")
      // keep the user's chosen anchor: their context names the part they
      // meant.
      let boundary_anchor: TextSpan | null = null;
      const boundary =
        typeof (active_mapper as any).part_boundary_at === "function"
          ? active_mapper.part_boundary_at(start_idx)
          : null;
      const is_machine_pure_insertion =
        !edit.target_text &&
        (edit._parent_edit_ref === undefined || edit._parent_edit_ref === null);
      if (boundary !== null && is_machine_pure_insertion) {
        const [prev_i, next_i] = boundary;
        const prev_kind = active_mapper.part_kind_of(prev_i);
        const next_kind = active_mapper.part_kind_of(next_i);
        if (prev_kind === "body" && next_kind !== "body") {
          const real_before = active_mapper.spans.filter(
            (s: TextSpan) => s.run !== null && s.part_index === prev_i,
          );
          if (real_before.length > 0) {
            boundary_anchor = real_before[real_before.length - 1];
          }
        }
      }

      let anchor_run: Run | null;
      let anchor_para: Paragraph | null;
      if (boundary_anchor !== null) {
        anchor_run = boundary_anchor.run;
        anchor_para = boundary_anchor.paragraph;
        if (!final_new_text.startsWith("\n")) {
          final_new_text = "\n\n" + final_new_text;
        }
      } else if (edit._insert_host_el) {
        // An empty content control names its host explicitly, because
        // position alone can no longer reach it: once the ghost run is gone
        // there is no run inside `w:sdtContent` to anchor to, and the nearest
        // run by offset lives OUTSIDE the control. The insertion would then
        // land next to the field instead of in it - a filled-looking document
        // whose control is still empty, and whose value Word will not treat
        // as the field's content. Same shape as the OPC part boundary: a wall
        // that offsets cannot see, so the container is carried explicitly.
        anchor_run = null;
        anchor_para = null;
      } else {
        [anchor_run, anchor_para] = active_mapper.get_insertion_anchor(
          start_idx,
          rebuild_map,
        );
      }
      if (!anchor_run && !anchor_para && !edit._insert_host_el) return false;

      // QA 2026-07-18 C2 (apply-level backstop, pinned edits bypass
      // validate_edits): refuse insertions that would write row-shaped pipe
      // text into a table cell.
      if (
        RedlineEngine._introduces_table_row_text(
          active_mapper,
          start_idx,
          1,
          "",
          final_new_text,
        )
      ) {
        return false;
      }

      // BUG-23-3: a prefix insertion whose new_text ends in a paragraph break
      // (e.g. "Summary\n\n" inserted before "Conclusion") must become a NEW
      // paragraph placed BEFORE the anchor paragraph, not inline text merged
      // into a neighbouring paragraph. _track_insert_multiline drops the
      // trailing break and inlines the remainder, which both loses the
      // paragraph boundary and mis-orders the content. Handle this case here.
      // (Skipped when the C1 boundary re-anchor above took over the anchor.)
      const _bug233_new = final_new_text;
      const _bug233_trailing_break =
        boundary_anchor === null && /\n\s*$/.test(_bug233_new);
      let _bug233_target_para: Element | null = null;
      {
        const startingSpans = active_mapper.spans.filter(
          (s: TextSpan) => s.paragraph !== null && s.start === start_idx,
        );
        if (startingSpans.length > 0 && startingSpans[0].paragraph) {
          _bug233_target_para = startingSpans[0].paragraph._element;
        }
      }
      if (
        _bug233_trailing_break &&
        _bug233_target_para &&
        _bug233_target_para.parentNode
      ) {
        const body = _bug233_target_para.parentNode as Element;
        const xmlDoc = this.doc.part._element.ownerDocument!;
        const lines = _bug233_new
          .split(/[\r\n]+/)
          .filter((l: string) => l !== "");
        let firstNew: Element | null = null;
        let lastNew: Element | null = null;
        let lastIns: Element | null = null;
        for (const raw_line of lines) {
          const [clean_text, style_name] = this._parse_markdown_style(raw_line);
          const new_p = xmlDoc.createElement("w:p");
          if (style_name) {
            this._set_paragraph_style(new_p, style_name);
          } else {
            const existing_pPr = findChild(_bug233_target_para, "w:pPr");
            if (existing_pPr) {
              new_p.appendChild(
                this._clone_pPr_scrubbing_headings(
                  existing_pPr,
                  _bug233_target_para,
                ),
              );
            }
          }
          let pPr = findChild(new_p, "w:pPr");
          if (!pPr) {
            pPr = xmlDoc.createElement("w:pPr");
            new_p.insertBefore(pPr, new_p.firstChild);
          }
          let rPr = findChild(pPr, "w:rPr");
          if (!rPr) {
            rPr = xmlDoc.createElement("w:rPr");
            pPr.appendChild(rPr);
          }
          rPr.insertBefore(
            this._create_track_change_tag("w:ins", "", ins_id!),
            rPr.firstChild,
          );
          const content_ins = this._build_tracked_ins_for_line(
            clean_text,
            anchor_run,
            ins_id!,
            xmlDoc,
            suppress_emphasis,
          );
          if (content_ins) new_p.appendChild(content_ins);
          body.insertBefore(new_p, _bug233_target_para);
          if (!firstNew) firstNew = new_p;
          lastNew = new_p;
          lastIns = content_ins;
        }
        if (firstNew) {
          if (edit.comment && lastNew && lastIns) {
            const ascend = (el: Element, p: Element): Element => {
              let cur: Element = el;
              while (cur.parentNode && cur.parentNode !== p)
                cur = cur.parentNode as Element;
              return cur;
            };
            const startIns =
              findAllDescendants(firstNew, "w:ins")[0] || firstNew;
            this._attach_comment_spanning(
              firstNew,
              ascend(startIns, firstNew),
              lastNew,
              ascend(lastIns, lastNew),
              edit.comment,
            );
          }
          return true;
        }
      }

      let effective_suppress_emphasis = suppress_emphasis;
      if (
        start_idx > 0 &&
        anchor_run &&
        active_mapper.spans.some(
          (s: TextSpan) =>
            s.end === start_idx &&
            s.run === null &&
            (s.text.includes("*") || s.text.includes("_")),
        )
      ) {
        effective_suppress_emphasis = true;
      }

      const result = this._track_insert_multiline(
        final_new_text,
        anchor_run,
        anchor_para,
        ins_id!,
        null,
        effective_suppress_emphasis,
        // Insertions that attach BEFORE the anchor: the suffix relocation must
        // know, because everything it precedes belongs in the LAST inserted
        // paragraph. Two shapes reach here:
        //   - start_idx === 0: get_insertion_anchor(0) resolves to the
        //     document's FIRST run, which the insertion precedes (see
        //     before_anchor below).
        //   - no anchor RUN, only an anchor PARAGRAPH: nothing inside that
        //     paragraph precedes the insertion point, so it lands at paragraph
        //     START (the anchor_para branch below) and the paragraph's existing
        //     content is the suffix. Keying this on start_idx === 0 alone left
        //     the host text welded onto the first inserted line for every
        //     paragraph but the document's first. Mirrors the Python engine,
        //     which keys on the anchor kind (engine.py `insert_before`).
        start_idx === 0 || (anchor_run === null && anchor_para !== null),
      );

      if (!result.first_node) return false;

      // Place the inline <w:ins> (or block-mode first paragraph) into the DOM.
      // Block-mode first_node is already a freshly-inserted <w:p>; only the
      // inline case needs DOM splicing here.
      const is_inline_first = result.first_node.tagName === "w:ins";
      if (is_inline_first) {
        if (edit._insert_host_el) {
          // The control IS the anchor: append into its emptied sdtContent.
          edit._insert_host_el.appendChild(result.first_node);
        } else if (anchor_run) {
          let anchor_el: Element = anchor_run._element;
          let anchor_parent = anchor_el.parentNode as Element | null;
          // A tracked-deleted anchor (run inside <w:del>) cannot host the
          // new <w:ins> as a child — an insertion nested inside a deletion
          // is invalid revision XML. Lift the anchor to the <w:del> wrapper
          // so the insert lands beside the whole block (mirrors the Python
          // engine).
          if (anchor_parent && anchor_parent.tagName === "w:del") {
            anchor_el = anchor_parent;
            anchor_parent = anchor_el.parentNode as Element | null;
          }
          // get_insertion_anchor(0) resolves to the document's FIRST run: the
          // insertion point precedes it, so the new <w:ins> must land before
          // the anchor, not after (mirrors the Python engine's insert_before
          // path).
          const before_anchor = start_idx === 0;
          if (anchor_parent && anchor_parent.tagName === "w:ins") {
            // Inserting inside another author's pending <w:ins>: split it so our
            // new <w:ins> lands as a sibling right next to the anchor run, never
            // <w:ins> nested in <w:ins> (mirrors the MODIFICATION path and the
            // Python engine).
            this._insert_and_split_ins(
              anchor_parent,
              anchor_el,
              result.first_node,
              before_anchor,
            );
          } else if (before_anchor && anchor_parent) {
            anchor_parent.insertBefore(result.first_node, anchor_el);
          } else {
            insertAfter(result.first_node, anchor_el);
          }
        } else if (anchor_para) {
          // Paragraph-anchored insertion: the anchor resolves to a paragraph
          // (not a run) for zero-width paragraph-start spans — e.g. index 0 of
          // the document. The insertion point is the START of the paragraph
          // content, so land right after pPr, mirroring the Python engine;
          // appendChild would drop the text at the paragraph's END.
          const para_el = anchor_para._element;
          let ref: Node | null = para_el.firstChild;
          while (ref && (ref as Element).tagName === "w:pPr") {
            ref = ref.nextSibling;
          }
          para_el.insertBefore(result.first_node, ref);
        }
      }

      // Attach the comment if requested. Anchor depends on whether we created
      // additional paragraphs.
      if (edit.comment) {
        const ascend_to_paragraph_child = (
          el: Element,
          p: Element,
        ): Element => {
          let cur: Element = el;
          while (cur.parentNode && cur.parentNode !== p) {
            cur = cur.parentNode as Element;
          }
          return cur;
        };

        if (result.last_p && result.last_ins) {
          // Multi-paragraph: anchor from first_node (in its host paragraph)
          // through last_ins (inside last_p).
          let start_p: Element | null = result.first_node;
          while (start_p && start_p.tagName !== "w:p")
            start_p = start_p.parentNode as Element;
          if (start_p) {
            let first_anchor_target = result.first_node;
            if (result.first_node.tagName === "w:p") {
              first_anchor_target =
                findAllDescendants(result.first_node, "w:ins")[0] ||
                result.first_node;
            }
            const start_anchor = ascend_to_paragraph_child(
              first_anchor_target,
              start_p,
            );
            const end_anchor = ascend_to_paragraph_child(
              result.last_ins,
              result.last_p,
            );
            this._attach_comment_spanning(
              start_p,
              start_anchor,
              result.last_p,
              end_anchor,
              edit.comment,
            );
          }
        } else {
          // Inline only: anchor around first_node in its host paragraph.
          let host_p: Element | null = result.first_node;
          while (host_p && host_p.tagName !== "w:p")
            host_p = host_p.parentNode as Element;
          if (host_p) {
            let first_anchor_target = result.first_node;
            if (result.first_node.tagName === "w:p") {
              first_anchor_target =
                findAllDescendants(result.first_node, "w:ins")[0] ||
                result.first_node;
            }
            const anchor = ascend_to_paragraph_child(
              first_anchor_target,
              host_p,
            );
            this._attach_comment(host_p, anchor, anchor, edit.comment);
          }
        }
      }
      return true;
    }

    // QA 2026-07-18 C1 (apply-level backstop, pinned edits bypass
    // validate_edits): a modification/deletion may never mutate real text
    // from two different OPC parts in one span. Single-part documents skip
    // the scan.
    if (
      (op === "DELETION" || op === "MODIFICATION") &&
      length &&
      active_mapper.part_ranges.filter((r: [number, number, string]) => r[1] > r[0]).length > 1
    ) {
      const crossed_parts = new Set<number>();
      for (const s of active_mapper.spans) {
        if (s.run !== null && s.end > start_idx && s.start < start_idx + length) {
          crossed_parts.add(s.part_index);
        }
      }
      if (crossed_parts.size > 1) {
        console.error(
          `Refusing edit that spans OPC part boundary (start=${start_idx}, parts=${Array.from(crossed_parts).sort().join(",")})`,
        );
        return false;
      }
    }

    // CC-4 (apply-level backstop, same reason as C1 above): pinned edits skip
    // validate_edits AND the resolver, so a diff-generated batch reaches here
    // with no gate having run. Only the gates whose answer cannot change
    // between validate and apply are repeated — locks, binding and protection
    // are properties of the document, not of the match, so re-deriving them
    // here is cheap and cannot disagree.
    if ((op === "DELETION" || op === "MODIFICATION") && length) {
      const blocked = this._apply_gate_refusal(
        active_mapper,
        start_idx,
        length,
        edit._parent_edit_ref?.type === "set_field",
      );
      if (blocked) {
        console.error(
          `Refusing edit inside a gated content control (start=${start_idx}, reason=${blocked})`,
        );
        if (!edit._error_msg) edit._error_msg = blocked;
        return false;
      }
    }

    // DELETION / MODIFICATION
    const target_runs = active_mapper.find_target_runs_by_index(
      start_idx,
      length,
      rebuild_map,
    );
    const virtual_spans = active_mapper.get_virtual_spans_in_range(
      start_idx,
      length,
    );

    if (target_runs.length === 0 && virtual_spans.length === 0) return false;

    const affected_ps = new Set<Element>();
    for (const run of target_runs) {
      let p: Element | null = run._element.parentNode as Element;
      while (p && p.tagName !== "w:p") p = p.parentNode as Element;
      if (p) affected_ps.add(p);
    }

    let first_del: Element | null = null;
    let last_del: Element | null = null;
    for (const run of target_runs) {
      // One deletion may contain several styled runs. Do not repeat its ID
      // on sibling wrappers or move intervening anchors into the deletion.
      const can_append: boolean = last_del !== null && run._element.previousSibling === last_del;
      const del_tag: Element = can_append
        ? last_del!
        : this._create_track_change_tag("w:del", "", first_del === null ? del_id : null);
      const new_run = run._element.cloneNode(true) as Element;

      const tNodes = Array.from(new_run.getElementsByTagName("w:t"));
      tNodes.forEach((t) => {
        const delText = new_run.ownerDocument!.createElement("w:delText");
        delText.textContent = t.textContent;
        if (t.hasAttribute("xml:space"))
          delText.setAttribute("xml:space", "preserve");
        new_run.replaceChild(delText, t);
      });

      del_tag.appendChild(new_run);
      if (can_append) {
        run._element.parentNode?.removeChild(run._element);
      } else {
        run._element.parentNode?.replaceChild(del_tag, run._element);
      }
      if (first_del === null) first_del = del_tag;
      last_del = del_tag;
    }

    let ins_elem: Element | null = null;
    let mod_last_p: Element | null = null;
    let mod_last_ins: Element | null = null;

    if (op === "MODIFICATION" && edit.new_text && last_del) {
      // Resolve a paragraph anchor: the <w:p> hosting last_del.
      let mod_anchor_para_el: Element | null = last_del;
      while (mod_anchor_para_el && mod_anchor_para_el.tagName !== "w:p") {
        mod_anchor_para_el = mod_anchor_para_el.parentNode as Element | null;
      }
      const mod_anchor_para: Paragraph | null = mod_anchor_para_el
        ? new Paragraph(mod_anchor_para_el, null)
        : null;

      // The "anchor run" for style inheritance is the run we just deleted; reuse
      // the deleted run's rPr by sourcing the original target run if available.
      const style_source_run: Run | null =
        target_runs.length > 0 ? target_runs[target_runs.length - 1] : null;

      const result = this._track_insert_multiline(
        edit.new_text,
        style_source_run,
        mod_anchor_para,
        ins_id!,
        // The insertion physically follows the deletion block; the style
        // run was detached when the deletion cloned it into <w:del>.
        last_del,
        suppress_emphasis,
      );

      if (result.first_node) {
        const is_inline_first = result.first_node.tagName === "w:ins";
        if (is_inline_first) {
          const del_parent = last_del!.parentNode as Element | null;
          if (del_parent && del_parent.tagName === "w:ins") {
            // Revising another author's pending insertion: keep the <w:del>
            // nested in their <w:ins> and splice our new <w:ins> in right after
            // it by splitting their <w:ins>, so we never nest <w:ins> in
            // <w:ins>.
            this._insert_and_split_ins(
              del_parent,
              last_del!,
              result.first_node,
            );
          } else {
            // Inline: place the first <w:ins> immediately after last_del.
            insertAfter(result.first_node, last_del!);
          }
          ins_elem = result.first_node;
        } else {
          // Block-mode first paragraph was already inserted after the anchor
          // paragraph by the helper. We still need ins_elem for comment fallback.
          ins_elem = result.last_ins;
        }
        mod_last_p = result.last_p;
        mod_last_ins = result.last_ins;
      }
    }

    // PHASE 2: OOXML Paragraph Merge Protocol
    if (op === "DELETION" || op === "MODIFICATION") {
      if (
        op === "MODIFICATION" &&
        target_runs.length === 0 &&
        virtual_spans.length > 0 &&
        edit.new_text
      ) {
        const first_span = virtual_spans[0];
        if (first_span.paragraph) {
          const p1_el = first_span.paragraph._element;
          const last_runs = findAllDescendants(p1_el, "w:r");
          const anchor =
            last_runs.length > 0
              ? new Run(last_runs[last_runs.length - 1], first_span.paragraph)
              : null;

          const result = this._track_insert_multiline(
            edit.new_text,
            anchor,
            first_span.paragraph,
            ins_id!,
            null,
            suppress_emphasis,
          );
          if (result.first_node) {
            p1_el.appendChild(result.first_node);
          }
        }
      }

      for (const span of [...virtual_spans].reverse()) {
        if (span.paragraph) {
          const p1_element = span.paragraph._element;
          let p2_element = getNextElement(p1_element);
          while (p2_element && p2_element.tagName !== "w:p") {
            p2_element = getNextElement(p2_element);
          }

          if (p2_element && p2_element.tagName === "w:p") {
            const p1_fully_deleted =
              !this._paragraph_has_visible_content(p1_element);
            const p2_fully_deleted =
              !this._paragraph_has_visible_content(p2_element);
            const is_pure_deletion = op === "DELETION" || !edit.new_text;

            if (is_pure_deletion && p1_fully_deleted) {
              let pPr = findChild(p1_element, "w:pPr");
              if (!pPr) {
                pPr = p1_element.ownerDocument!.createElement("w:pPr") as Element;
                p1_element.insertBefore(
                  pPr,
                  p1_element.firstChild as Node | null,
                );
              }
              let rPr = findChild(pPr!, "w:rPr");
              if (!rPr) {
                rPr = p1_element.ownerDocument!.createElement("w:rPr") as Element;
                pPr!.appendChild(rPr);
              }
              if (!findChild(rPr!, "w:del")) {
                const del_mark = this._create_track_change_tag("w:del", "", del_id);
                const ins_existing = findChild(rPr!, "w:ins");
                if (ins_existing) {
                  rPr!.insertBefore(del_mark, ins_existing.nextSibling);
                } else {
                  rPr!.insertBefore(del_mark, rPr!.firstChild);
                }
              }
              continue;
            }

            if (is_pure_deletion && !p1_fully_deleted && p2_fully_deleted) {
              continue;
            }

            let pPr = findChild(p1_element, "w:pPr");
            if (p1_fully_deleted) {
              const p2_pPr = findChild(p2_element, "w:pPr");
              const adopted = (
                p2_pPr
                  ? p2_pPr.cloneNode(true)
                  : p1_element.ownerDocument!.createElement("w:pPr")
              ) as Element;
              // Section properties belong to p1's position in the document
              // flow, never to p2's styling — carry them over so a section
              // boundary is not destroyed.
              if (pPr) {
                const sect = findChild(pPr, "w:sectPr");
                if (sect && !findChild(adopted, "w:sectPr")) {
                  adopted.appendChild(sect.cloneNode(true));
                }
                p1_element.removeChild(pPr);
              }
              p1_element.insertBefore(
                adopted,
                p1_element.firstChild as Node | null,
              );
              pPr = adopted;
            }
            if (!pPr) {
              pPr = p1_element.ownerDocument!.createElement("w:pPr") as Element;
              p1_element.insertBefore(
                pPr,
                p1_element.firstChild as Node | null,
              );
            }
            let rPr = findChild(pPr!, "w:rPr");
            if (!rPr) {
              rPr = p1_element.ownerDocument!.createElement("w:rPr") as Element;
              pPr!.appendChild(rPr);
            }
            if (!findChild(rPr!, "w:del")) {
              const del_mark = this._create_track_change_tag("w:del", "", del_id);
              const ins_existing = findChild(rPr!, "w:ins");
              if (ins_existing) {
                rPr!.insertBefore(del_mark, ins_existing.nextSibling);
              } else {
                rPr!.insertBefore(del_mark, rPr!.firstChild);
              }
            }

            const children = Array.from(p2_element.childNodes);
            for (const child of children) {
              if (
                child.nodeType === 1 &&
                (child as Element).tagName === "w:pPr"
              ) {
                continue;
              }
              p1_element.appendChild(child);
            }

            if (p2_element.parentNode) {
              p2_element.parentNode.removeChild(p2_element);
            }
          }
        }
      }
    }

    // Attach comment around the modification or deletion if requested.
    if (edit.comment && first_del !== null) {
      // Resolve the comment END anchor. For multi-paragraph modifications,
      // the end anchor lives in the LAST inserted paragraph (mod_last_p);
      // otherwise it's the inline ins/del in the source paragraph.
      let end_anchor_el: Element;
      let end_p: Element | null;

      if (mod_last_p && mod_last_ins) {
        end_anchor_el = mod_last_ins;
        end_p = mod_last_p;
      } else {
        const final_anchor: Element = ins_elem !== null ? ins_elem : last_del!;
        end_anchor_el = final_anchor;
        end_p = final_anchor;
        while (end_p && end_p.tagName !== "w:p")
          end_p = end_p.parentNode as Element | null;
      }

      let start_p: Element | null = first_del;
      while (start_p && start_p.tagName !== "w:p")
        start_p = start_p.parentNode as Element | null;
      if (!start_p || !end_p) return true;

      const ascend_to_paragraph_child = (el: Element, p: Element): Element => {
        let cur: Element = el;
        while (cur.parentNode && cur.parentNode !== p) {
          cur = cur.parentNode as Element;
        }
        return cur;
      };
      const start_anchor = ascend_to_paragraph_child(first_del, start_p);
      const end_anchor = ascend_to_paragraph_child(end_anchor_el, end_p);

      if (start_p === end_p) {
        this._attach_comment(start_p, start_anchor, end_anchor, edit.comment);
      } else {
        this._attach_comment_spanning(
          start_p,
          start_anchor,
          end_p,
          end_anchor,
          edit.comment,
        );
      }
    }

    // PHASE 2: Check for orphaned paragraphs with zero visible content remaining
    for (const p_elem of affected_ps) {
      const has_visible = this._paragraph_has_visible_content(p_elem);

      if (!has_visible) {
        let pPr = findChild(p_elem, "w:pPr");
        if (!pPr) {
          pPr = p_elem.ownerDocument!.createElement("w:pPr") as Element;
          p_elem.insertBefore(pPr, p_elem.firstChild as Node | null);
        }
        let rPr = findChild(pPr!, "w:rPr");
        if (!rPr) {
          rPr = p_elem.ownerDocument!.createElement("w:rPr") as Element;
          pPr!.appendChild(rPr);
        }
        if (!findChild(rPr!, "w:del")) {
          const del_mark = this._create_track_change_tag("w:del", "", del_id);
          const ins_existing = findChild(rPr!, "w:ins");
          if (ins_existing) {
            rPr!.insertBefore(del_mark, ins_existing.nextSibling);
          } else {
            rPr!.insertBefore(del_mark, rPr!.firstChild);
          }
        }
      }
    }

    return true;
  }
}
