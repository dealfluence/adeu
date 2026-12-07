import { unzipSync } from "fflate";
import diff_match_patch from "diff-match-patch";
import { DeleteTableRow, InsertTableRow, ModifyText } from "./models.js";
import type {
  ExtractStructure,
  RowGeometry,
  TableGeometry,
} from "./ingest.js";

export type DiffEdit = ModifyText | InsertTableRow | DeleteTableRow;

function _count_standalone_underscores(s: string): number {
  let count = 0;
  let i = 0;
  const n = s.length;
  const isAlnum = (char: string) => /[a-zA-Z0-9]/.test(char);
  while (i < n) {
    if (s[i] === "_") {
      // Is it part of "__"?
      let is_double = false;
      if ((i > 0 && s[i - 1] === "_") || (i < n - 1 && s[i + 1] === "_")) {
        is_double = true;
      }

      // Is it intra-word?
      let is_intra = false;
      if (i > 0 && isAlnum(s[i - 1]) && i < n - 1 && isAlnum(s[i + 1])) {
        is_intra = true;
      }

      if (!is_double && !is_intra) {
        count++;
      }
    }
    i++;
  }
  return count;
}

// Terminal sentence punctuation that may end a common prefix right after a
// word. ":" is excluded: "https:" would then split a URL.
const BOUNDARY_PUNCT = new Set([".", ",", ";", "!", "?"]);
const isWordChar = (c: string) => /[\p{L}\p{N}_]/u.test(c);

/**
 * Whether ending the common prefix at index `i` splits a token mid-word.
 * Clean cuts: whitespace, or a word character meeting terminal punctuation
 * (`.,;!?`) that is not wedged between two word characters — so `Cause.` ->
 * `Cause;` redlines only the punctuation. Punctuation inside a token
 * (`10,000.00`, `example.com`, `https://x`) is not a boundary. Python twin:
 * _splits_prefix_token in diff.py.
 */
function splitsPrefixToken(target: string, new_val: string, i: number): boolean {
  for (const s of [target, new_val]) {
    const a = s[i - 1];
    const b = s[i];
    if (/\s/.test(a) || /\s/.test(b)) continue;
    if (isWordChar(a) && BOUNDARY_PUNCT.has(b) && (i + 1 >= s.length || !isWordChar(s[i + 1]))) continue;
    if (isWordChar(b) && BOUNDARY_PUNCT.has(a) && (i < 2 || !isWordChar(s[i - 2]))) continue;
    return true;
  }
  return false;
}

export function trim_common_context(
  target: string,
  new_val: string,
): [number, number] {
  if (!target || !new_val) return [0, 0];

  const isSpace = (char: string) => /\s/.test(char);

  // 1. Prefix with Word Boundary Check
  let prefix_len = 0;
  let limit = Math.min(target.length, new_val.length);
  while (prefix_len < limit && target[prefix_len] === new_val[prefix_len]) {
    prefix_len++;
  }

  // Backtrack to the nearest token boundary if we split a word (whitespace,
  // or a word <-> terminal punctuation transition).
  if (prefix_len < target.length && prefix_len < new_val.length) {
    while (prefix_len > 0 && splitsPrefixToken(target, new_val, prefix_len)) {
      prefix_len--;
    }
  }

  // Backtrack prefix to avoid splitting markdown markers
  while (prefix_len > 0) {
    if (prefix_len < target.length) {
      const charSeq = target.substring(prefix_len - 1, prefix_len + 1);
      if (charSeq === "**" || charSeq === "__") {
        prefix_len--;
        continue;
      }
    }

    const left = target.substring(0, prefix_len);
    const b_count = (left.match(/\*\*/g) || []).length;
    const u2_count = (left.match(/__/g) || []).length;
    const u1_count = _count_standalone_underscores(left);

    if (b_count % 2 !== 0) {
      prefix_len = left.lastIndexOf("**");
      continue;
    }
    if (u2_count % 2 !== 0) {
      prefix_len = left.lastIndexOf("__");
      continue;
    }
    if (u1_count % 2 !== 0) {
      let idx = left.length - 1;
      const isAlnum = (char: string) => /[a-zA-Z0-9]/.test(char);
      while (idx >= 0) {
        if (
          left[idx] === "_" &&
          (idx === 0 || left[idx - 1] !== "_") &&
          (idx === left.length - 1 || left[idx + 1] !== "_")
        ) {
          const is_intra = idx > 0 && isAlnum(left[idx - 1]) && idx < left.length - 1 && isAlnum(left[idx + 1]);
          if (!is_intra) {
            prefix_len = idx;
            break;
          }
        }
        idx--;
      }
      continue;
    }

    // Safety: Backtrack if we consumed a Markdown Header marker (#)
    let temp_len = prefix_len;
    let hit_header = false;
    while (temp_len > 0) {
      const char = target[temp_len - 1];
      if (char === "#") {
        prefix_len = temp_len - 1;
        while (prefix_len > 0 && target[prefix_len - 1] !== "\n") {
          prefix_len--;
        }
        hit_header = true;
        break;
      }
      if (char === "\n") break;
      temp_len--;
    }
    if (hit_header) continue;

    break;
  }

  // 2. Suffix with Word Boundary Check
  let suffix_len = 0;
  const target_rem_len = target.length - prefix_len;
  const new_rem_len = new_val.length - prefix_len;
  const limit_suffix = Math.min(target_rem_len, new_rem_len);

  while (
    suffix_len < limit_suffix &&
    target[target.length - 1 - suffix_len] ===
      new_val[new_val.length - 1 - suffix_len]
  ) {
    suffix_len++;
  }

  if (suffix_len > 0) {
    while (suffix_len > 0) {
      let target_split = false;
      if (suffix_len < target.length) {
        target_split =
          !isSpace(target[target.length - 1 - suffix_len]) &&
          !isSpace(target[target.length - suffix_len]);
      }
      let new_split = false;
      if (suffix_len < new_val.length) {
        new_split =
          !isSpace(new_val[new_val.length - 1 - suffix_len]) &&
          !isSpace(new_val[new_val.length - suffix_len]);
      }
      if (target_split || new_split) {
        suffix_len--;
      } else {
        break;
      }
    }
  }

  while (suffix_len > 0) {
    const idx = target.length - suffix_len;
    if (idx > 0) {
      const charSeq = target.substring(idx - 1, idx + 1);
      if (charSeq === "**" || charSeq === "__") {
        suffix_len--;
        continue;
      }
    }

    const right = target.substring(target.length - suffix_len);
    const b_count = (right.match(/\*\*/g) || []).length;
    const u2_count = (right.match(/__/g) || []).length;
    const u1_count = _count_standalone_underscores(right);

    if (b_count % 2 !== 0) {
      suffix_len -= right.indexOf("**") + 2;
      continue;
    }
    if (u2_count % 2 !== 0) {
      suffix_len -= right.indexOf("__") + 2;
      continue;
    }
    if (u1_count % 2 !== 0) {
      let idx_in_right = 0;
      const isAlnum = (char: string) => /[a-zA-Z0-9]/.test(char);
      while (idx_in_right < right.length) {
        if (
          right[idx_in_right] === "_" &&
          (idx_in_right === 0 || right[idx_in_right - 1] !== "_") &&
          (idx_in_right === right.length - 1 || right[idx_in_right + 1] !== "_")
        ) {
          const is_intra = idx_in_right > 0 && isAlnum(right[idx_in_right - 1]) && idx_in_right < right.length - 1 && isAlnum(right[idx_in_right + 1]);
          if (!is_intra) {
            suffix_len -= idx_in_right + 1;
            break;
          }
        }
        idx_in_right++;
      }
      continue;
    }
    break;
  }

  if (
    suffix_len > 0 &&
    /^\s+$/.test(target.substring(target.length - suffix_len))
  ) {
    suffix_len = 0;
  }

  // Absorb balanced wrappers
  for (const marker of ["**", "__", "_"]) {
    const mlen = marker.length;
    const tgt_rem = target.substring(prefix_len, target.length - suffix_len);
    const new_rem = new_val.substring(prefix_len, new_val.length - suffix_len);

    if (
      tgt_rem.startsWith(marker) &&
      new_rem.startsWith(marker) &&
      tgt_rem.endsWith(marker) &&
      new_rem.endsWith(marker) &&
      tgt_rem.length >= 2 * mlen &&
      new_rem.length >= 2 * mlen
    ) {
      prefix_len += mlen;
      suffix_len += mlen;
    }
  }

  return [prefix_len, suffix_len];
}

// One complete CriticMarkup block. The [\s\S] stands in for Python's DOTALL:
// meta bubbles ({>>…<<}) legally span lines (change header + comment thread).
// Mirrors python/src/adeu/diff.py CRITICMARKUP_BLOCK_RE.
//
// The `g` flag makes this object stateful: use it with String.matchAll or
// String.replace (both of which leave `lastIndex` at 0) and never with
// RegExp.test/exec, which would carry an offset into the next caller.
export const CRITICMARKUP_BLOCK_RE =
  /\{--[\s\S]*?--\}|\{\+\+[\s\S]*?\+\+\}|\{>>[\s\S]*?<<\}|\{==[\s\S]*?==\}/g;

function _words_to_chars(
  text1: string,
  text2: string,
): [string, string, string[]] {
  const token_array: string[] = [];
  // Null-prototype: the keys are raw document words, so "constructor",
  // "toString" and "__proto__" must be plain entries. On a `{}` literal they
  // resolve through Object.prototype — `token in token_hash` is true before the
  // token has ever been seen, and String.fromCharCode(<inherited value>) is
  // "\u0000", which decodes back as token_array[0]: the wrong word, and a
  // decoded length that undercounts the original, shifting _match_start_index
  // for every later edit. Python's dict (python/src/adeu/diff.py:382) has no
  // such chain, so this restores dual-engine parity.
  const token_hash: Record<string, number> = Object.create(null);

  // RegExp equivalent to Python's r"(\s+|\w+|[^\w\s])" with unicode support
  const split_pattern = /(\s+|[\p{L}\p{N}_]+|[^\p{L}\p{N}_\s])/gu;

  const encode_text = (text: string) => {
    // Keep delimiters via capture group in split
    const tokens = text.split(split_pattern).filter(Boolean);
    let encoded_chars = "";
    for (const token of tokens) {
      if (token in token_hash) {
        encoded_chars += String.fromCharCode(token_hash[token]);
      } else {
        const code = token_array.length;
        token_hash[token] = code;
        token_array.push(token);
        encoded_chars += String.fromCharCode(code);
      }
    }
    return encoded_chars;
  };

  return [encode_text(text1), encode_text(text2), token_array];
}

export function generate_edits_from_text(
  original_text: string,
  modified_text: string,
): ModifyText[] {
  const dmp = new diff_match_patch.diff_match_patch();
  dmp.Diff_Timeout = 2.0; // Enforce strict 2-second timeout to prevent deep recursion hangs

  const [chars1, chars2, token_array] = _words_to_chars(
    original_text,
    modified_text,
  );
  const diffs = dmp.diff_main(chars1, chars2, false);
  dmp.diff_cleanupSemantic(diffs);

  // Manually map characters back to words to bypass prototype volatility (diff_charsToLines_)
  for (let i = 0; i < diffs.length; i++) {
    const chars = diffs[i][1];
    let text = "";
    for (let j = 0; j < chars.length; j++)
      text += token_array[chars.charCodeAt(j)];
    diffs[i][1] = text;
  }

  const edits: ModifyText[] = [];
  let current_original_index = 0;
  let pending_delete: [number, string] | null = null;

  for (const [op, text] of diffs) {
    if (op === 0) {
      // Equal
      if (pending_delete) {
        const [idx, del_txt] = pending_delete;
        edits.push({
          type: "modify",
          target_text: del_txt,
          new_text: "",
          comment: "Diff: Text deleted",
          _match_start_index: idx,
        });
        pending_delete = null;
      }
      current_original_index += text.length;
    } else if (op === -1) {
      // Delete
      pending_delete = [current_original_index, text];
      current_original_index += text.length;
    } else if (op === 1) {
      // Insert
      if (pending_delete) {
        const [idx, del_txt] = pending_delete;
        edits.push({
          type: "modify",
          target_text: del_txt,
          new_text: text,
          comment: "Diff: Replacement",
          _match_start_index: idx,
        });
        pending_delete = null;
      } else {
        edits.push({
          type: "modify",
          target_text: "",
          new_text: text,
          comment: "Diff: Text inserted",
          _match_start_index: current_original_index,
        });
      }
    }
  }

  if (pending_delete) {
    const [idx, del_txt] = pending_delete;
    edits.push({
      type: "modify",
      target_text: del_txt,
      new_text: "",
      comment: "Diff: Text deleted",
      _match_start_index: idx,
    });
  }

  return edits;
}
// ---------------------------------------------------------------------------
// Structured (part- and table-aware) diff — QA 2026-07-18 C1/C2.
// ---------------------------------------------------------------------------

type Opcode = [
  tag: "equal" | "replace" | "delete" | "insert",
  i1: number,
  i2: number,
  j1: number,
  j2: number,
];

/**
 * difflib.SequenceMatcher.get_opcodes() equivalent over string arrays,
 * LCS-based. The row-key arrays this runs on are tiny (table row counts), so
 * the O(n*m) table is negligible. Adjacent non-equal steps coalesce into one
 * "replace"/"delete"/"insert" block exactly like difflib's opcodes.
 */
function _sequence_opcodes(a: string[], b: string[]): Opcode[] {
  const n = a.length;
  const m = b.length;
  // dp[i][j] = LCS length of a[i:] vs b[j:]
  const dp: Int32Array[] = [];
  for (let i = 0; i <= n; i++) dp.push(new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] =
        a[i] === b[j]
          ? dp[i + 1][j + 1] + 1
          : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const ops: Opcode[] = [];
  let i = 0;
  let j = 0;
  let pend_i1 = 0;
  let pend_j1 = 0;
  let pend_del = 0;
  let pend_ins = 0;

  const flushPending = () => {
    if (pend_del === 0 && pend_ins === 0) return;
    const tag =
      pend_del > 0 && pend_ins > 0
        ? "replace"
        : pend_del > 0
          ? "delete"
          : "insert";
    ops.push([tag, pend_i1, pend_i1 + pend_del, pend_j1, pend_j1 + pend_ins]);
    pend_del = 0;
    pend_ins = 0;
  };

  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      flushPending();
      const i1 = i;
      const j1 = j;
      while (i < n && j < m && a[i] === b[j]) {
        i++;
        j++;
      }
      ops.push(["equal", i1, i, j1, j]);
    } else {
      if (pend_del === 0 && pend_ins === 0) {
        pend_i1 = i;
        pend_j1 = j;
      }
      if (j < m && (i === n || dp[i][j + 1] >= dp[i + 1][j])) {
        pend_ins++;
        j++;
      } else {
        pend_del++;
        i++;
      }
    }
  }
  flushPending();
  return ops;
}

function _word_similarity_ratio(s1: string, s2: string): number {
  const a = s1.trim().split(/\s+/).filter(Boolean);
  const b = s2.trim().split(/\s+/).filter(Boolean);
  if (a.length === 0 && b.length === 0) return 1.0;
  if (a.length === 0 || b.length === 0) return 0.0;
  const ops = _sequence_opcodes(a, b);
  let matches = 0;
  for (const [tag, i1, i2] of ops) {
    if (tag === "equal") matches += i2 - i1;
  }
  return (2.0 * matches) / (a.length + b.length);
}

/**
 * True when a "\n\n"-separated block reads as projected table rows: every
 * line carries the " | " cell separator. Table rows are separated by single
 * newlines, so a whole table is one block in the paragraph alignment.
 */
function _is_table_blob(block: string): boolean {
  const lines = block.split("\n");
  return lines.length > 0 && lines.every((line) => line.includes(" | "));
}

/**
 * Pairwise row-level edits between two aligned table blobs, or null when the
 * blobs cannot be row-aligned (different row counts — a structural change the
 * text path hands to the engine's row guards). Row edits are unpinned: the
 * full row text is the anchor, and the engine's per-cell splitter resolves
 * them — word-level hunks across " | " separators land in the wrong cell.
 */
function _table_blob_row_edits(
  orig_blob: string,
  mod_blob: string,
): ModifyText[] | null {
  const rows_o = orig_blob.split("\n");
  const rows_m = mod_blob.split("\n");
  if (rows_o.length !== rows_m.length) return null;
  const row_edits: ModifyText[] = [];
  for (let k = 0; k < rows_o.length; k++) {
    if (rows_o[k] === rows_m[k]) continue;
    row_edits.push({
      type: "modify",
      target_text: rows_o[k],
      new_text: rows_m[k],
      comment: "Diff: Table row modified",
      _is_table_edit: true,
    });
  }
  return row_edits;
}

/**
 * Splits generated hunks the engine would reject: an UNBALANCED target
 * spanning a paragraph break with body text on both sides ("tail of A\n\n
 * head of B" — the shape dmp produces when adjacent paragraphs share a
 * prefix). Each leading paragraph piece becomes its own separator-carrying
 * deletion (an allowed merge shape) and the final piece carries the whole
 * replacement text; sequential application produces the identical merged
 * result. Without this, one such hunk poisons the entire batch — apply is
 * all-or-nothing (QA 2026-07-19 ADEU-QA-002 A).
 */
function _split_cross_paragraph_hunks(edits: ModifyText[]): ModifyText[] {
  const out: ModifyText[] = [];
  for (const e of edits) {
    const target = e.target_text || "";
    const newText = e.new_text || "";
    const idx = e._match_start_index;
    if (
      idx === undefined ||
      idx === null ||
      !target.includes("\n\n") ||
      target.split("\n\n").length - 1 === newText.split("\n\n").length - 1
    ) {
      out.push(e);
      continue;
    }
    const parts = target.split("\n\n");
    if (parts.length < 2 || !parts[0].trim() || !parts[parts.length - 1].trim()) {
      // One-sided shapes (separator-carrying deletions/insertions) are the
      // engine's supported merge protocol — leave them intact.
      out.push(e);
      continue;
    }
    let offset = idx;
    for (const piece of parts.slice(0, -1)) {
      out.push({
        type: "modify",
        target_text: piece + "\n\n",
        new_text: "",
        comment: e.comment || "Diff: Text deleted",
        _match_start_index: offset,
      });
      offset += piece.length + 2;
    }
    out.push({
      type: "modify",
      target_text: parts[parts.length - 1],
      new_text: newText,
      comment: e.comment,
      _match_start_index: offset,
    });
  }
  return out;
}

/**
 * Aligns original and modified text by paragraph (using the difflib-style
 * opcodes), then performs precise word-level diffing on replaced blocks.
 * Whole-paragraph structural changes come out as engine-applicable shapes:
 * a deleted paragraph is ONE deletion per paragraph carrying its "\n\n"
 * separator, an inserted paragraph carries its separator — a raw word-level
 * diff instead legally shifts hunk boundaries across paragraphs sharing a
 * prefix ("...arrears.\n\nThe "), which the engine rightly rejects; every
 * paragraph deletion/reordering in the QA corpus failed replay that way
 * (QA 2026-07-19 ADEU-QA-002 A). Mirrors the Python engine's
 * generate_edits_via_paragraph_alignment.
 */
export function generate_edits_via_paragraph_alignment(
  original_text: string,
  modified_text: string,
): ModifyText[] {
  // Normalize trailing whitespace/newlines in modified_text to match original_text
  const orig_stripped = original_text.trimEnd();
  const orig_ws = original_text.slice(orig_stripped.length);
  const mod_stripped = modified_text.trimEnd();
  modified_text = mod_stripped + orig_ws;

  const orig_paragraphs = original_text.split("\n\n");
  const mod_paragraphs = modified_text.split("\n\n");

  const orig_offsets: number[] = [];
  let current_offset = 0;
  for (const p of orig_paragraphs) {
    orig_offsets.push(current_offset);
    current_offset += p.length + 2;
  }

  const opcodes = _sequence_opcodes(orig_paragraphs, mod_paragraphs);
  const edits: ModifyText[] = [];

  for (const [tag, i1, i2, j1, j2] of opcodes) {
    if (tag === "equal") continue;

    const offset =
      i1 < orig_offsets.length ? orig_offsets[i1] : original_text.length;

    if (tag === "delete") {
      // Multi-paragraph mid-document blocks are emitted as ONE deletion PER
      // paragraph ("A\n\n", "B\n\n"), never "A\n\nB\n\n": the engine's merge
      // protocol supports one deleted paragraph break per edit
      // (QA 2026-07-19 ADEU-QA-002 A). The document's trailing block takes
      // the LEADING separator instead (QA 2026-07-19 v8 F-12 fallout).
      if (i2 < orig_paragraphs.length) {
        let piece_offset = offset;
        for (let k = i1; k < i2; k++) {
          const piece = orig_paragraphs[k] + "\n\n";
          edits.push({
            type: "modify",
            target_text: piece,
            new_text: "",
            comment: "Diff: Text deleted",
            _match_start_index: piece_offset,
          });
          piece_offset += piece.length;
        }
      } else {
        let deleted_text = orig_paragraphs.slice(i1, i2).join("\n\n");
        let del_offset = offset;
        if (i1 > 0) {
          deleted_text = "\n\n" + deleted_text;
          del_offset -= 2;
        }
        edits.push({
          type: "modify",
          target_text: deleted_text,
          new_text: "",
          comment: "Diff: Text deleted",
          _match_start_index: del_offset,
        });
      }
    } else if (tag === "insert") {
      // An inserted paragraph must CARRY its paragraph separator, or the
      // engine (rightly) treats the text as an inline insertion and glues it
      // to the neighboring paragraph (QA 2026-07-18 v6 H2).
      let inserted_text = mod_paragraphs.slice(j1, j2).join("\n\n");
      if (i1 < orig_paragraphs.length) {
        inserted_text = inserted_text + "\n\n";
      } else {
        inserted_text = "\n\n" + inserted_text;
      }
      edits.push({
        type: "modify",
        target_text: "",
        new_text: inserted_text,
        comment: "Diff: Text inserted",
        _match_start_index: offset,
      });
    } else if (tag === "replace") {
      if (i2 - i1 === j2 - j1) {
        for (let k = 0; k < i2 - i1; k++) {
          const orig_p = orig_paragraphs[i1 + k];
          const mod_p = mod_paragraphs[j1 + k];
          if (orig_p === mod_p) continue;
          const pair_offset = orig_offsets[i1 + k];
          const row_edits =
            _is_table_blob(orig_p) && _is_table_blob(mod_p)
              ? _table_blob_row_edits(orig_p, mod_p)
              : null;
          if (row_edits !== null) {
            edits.push(...row_edits);
            continue;
          }
          if (_word_similarity_ratio(orig_p, mod_p) < 0.35) {
            edits.push({
              type: "modify",
              target_text: orig_p,
              new_text: mod_p,
              comment: "Diff: Replacement",
              _match_start_index: pair_offset,
            });
          } else {
            const pair_edits = generate_edits_from_text(orig_p, mod_p);
            for (const ce of pair_edits) {
              ce._match_start_index = (ce._match_start_index || 0) + pair_offset;
              edits.push(ce);
            }
          }
        }
        continue;
      }

      const orig_ps = orig_paragraphs.slice(i1, i2);
      const mod_ps = mod_paragraphs.slice(j1, j2);
      if (orig_ps.some(_is_table_blob) || mod_ps.some(_is_table_blob)) {
        const orig_chunk = orig_ps.join("\n\n");
        const mod_chunk = mod_ps.join("\n\n");
        const chunk_edits = generate_edits_from_text(orig_chunk, mod_chunk);
        for (const ce of chunk_edits) {
          ce._match_start_index = (ce._match_start_index || 0) + offset;
          edits.push(ce);
        }
        continue;
      }
      const m_len = orig_ps.length;
      const n_len = mod_ps.length;
      const dp: number[][] = Array.from({ length: m_len + 1 }, () =>
        new Array(n_len + 1).fill(0),
      );
      const back: Array<Array<["pair" | "delete" | "insert", number, number] | null>> =
        Array.from({ length: m_len + 1 }, () => new Array(n_len + 1).fill(null));
      const sim: number[][] = Array.from({ length: m_len }, (_, oi) =>
        Array.from({ length: n_len }, (__, mj) =>
          _word_similarity_ratio(orig_ps[oi], mod_ps[mj]),
        ),
      );

      for (let oi = m_len - 1; oi >= 0; oi--) {
        for (let mj = n_len - 1; mj >= 0; mj--) {
          let best = dp[oi + 1][mj];
          let bop: ["pair" | "delete" | "insert", number, number] = ["delete", oi, mj];
          if (dp[oi][mj + 1] > best) {
            best = dp[oi][mj + 1];
            bop = ["insert", oi, mj];
          }
          if (sim[oi][mj] >= 0.35 && sim[oi][mj] + dp[oi + 1][mj + 1] >= best) {
            best = sim[oi][mj] + dp[oi + 1][mj + 1];
            bop = ["pair", oi, mj];
          }
          dp[oi][mj] = best;
          back[oi][mj] = bop;
        }
      }

      const raw_ops: Array<["pair" | "delete" | "insert", number, number]> = [];
      let oi_cur = 0;
      let mj_cur = 0;
      while (oi_cur < m_len || mj_cur < n_len) {
        if (oi_cur === m_len) {
          raw_ops.push(["insert", oi_cur, mj_cur]);
          mj_cur++;
        } else if (mj_cur === n_len) {
          raw_ops.push(["delete", oi_cur, mj_cur]);
          oi_cur++;
        } else {
          const step = back[oi_cur][mj_cur]!;
          raw_ops.push(step);
          if (step[0] === "pair") {
            oi_cur++;
            mj_cur++;
          } else if (step[0] === "delete") {
            oi_cur++;
          } else {
            mj_cur++;
          }
        }
      }

      const collapsed: Array<["pair" | "delete" | "pending_insert", number, number[]]> = [];
      let idx_op = 0;
      while (idx_op < raw_ops.length) {
        if (raw_ops[idx_op][0] === "pair") {
          collapsed.push(["pair", raw_ops[idx_op][1], [raw_ops[idx_op][2]]]);
          idx_op++;
        } else {
          const dels: number[] = [];
          const inss: number[] = [];
          while (
            idx_op < raw_ops.length &&
            (raw_ops[idx_op][0] === "delete" || raw_ops[idx_op][0] === "insert")
          ) {
            if (raw_ops[idx_op][0] === "delete") dels.push(raw_ops[idx_op][1]);
            else inss.push(raw_ops[idx_op][2]);
            idx_op++;
          }
          const k_pair = Math.min(dels.length, inss.length);
          for (let p_idx = 0; p_idx < k_pair; p_idx++) {
            collapsed.push(["pair", dels[p_idx], [inss[p_idx]]]);
          }
          for (let p_idx = k_pair; p_idx < dels.length; p_idx++) {
            collapsed.push(["delete", dels[p_idx], []]);
          }
          if (inss.length > k_pair) {
            const rem_ins = inss.slice(k_pair);
            if (collapsed.length > 0 && collapsed[collapsed.length - 1][0] === "pair") {
              collapsed[collapsed.length - 1][2].push(...rem_ins);
            } else {
              collapsed.push(["pending_insert", -1, rem_ins]);
            }
          }
        }
      }

      const final_subops: Array<["pair" | "delete" | "pending_insert", number, number[]]> = [];
      let pending_ins: number[] = [];
      for (const item of collapsed) {
        if (item[0] === "pending_insert") {
          pending_ins.push(...item[2]);
        } else if (item[0] === "pair" && pending_ins.length > 0) {
          final_subops.push(["pair", item[1], [...pending_ins, ...item[2]]]);
          pending_ins = [];
        } else {
          final_subops.push(item);
        }
      }
      if (pending_ins.length > 0 && final_subops.length > 0) {
        for (let rev_i = final_subops.length - 1; rev_i >= 0; rev_i--) {
          if (final_subops[rev_i][0] === "pair") {
            final_subops[rev_i][2].push(...pending_ins);
            pending_ins = [];
            break;
          }
        }
      }

      let last_paired_oi = -1;
      for (const item of final_subops) {
        if (item[0] === "pair" && item[1] > last_paired_oi) {
          last_paired_oi = item[1];
        }
      }
      const has_surviving_after_block = i2 < orig_paragraphs.length;

      for (const [sub_kind, oi_rel, mj_list] of final_subops) {
        const orig_abs = i1 + oi_rel;
        const p_offset = orig_offsets[orig_abs];
        const orig_p = orig_paragraphs[orig_abs];
        if (sub_kind === "delete") {
          if (has_surviving_after_block || oi_rel < last_paired_oi) {
            edits.push({
              type: "modify",
              target_text: orig_p + "\n\n",
              new_text: "",
              comment: "Diff: Text deleted",
              _match_start_index: p_offset,
            });
          } else {
            const del_txt = orig_abs > 0 ? "\n\n" + orig_p : orig_p;
            const del_off = orig_abs > 0 ? p_offset - 2 : p_offset;
            edits.push({
              type: "modify",
              target_text: del_txt,
              new_text: "",
              comment: "Diff: Text deleted",
              _match_start_index: del_off,
            });
          }
        } else if (sub_kind === "pair") {
          const mod_p = mj_list.map((mj) => mod_ps[mj]).join("\n\n");
          if (orig_p === mod_p) continue;
          if (
            mj_list.length === 1 &&
            _is_table_blob(orig_p) &&
            _is_table_blob(mod_p)
          ) {
            const row_edits = _table_blob_row_edits(orig_p, mod_p);
            if (row_edits !== null) {
              edits.push(...row_edits);
              continue;
            }
          }
          if (_word_similarity_ratio(orig_p, mod_p) < 0.35) {
            edits.push({
              type: "modify",
              target_text: orig_p,
              new_text: mod_p,
              comment: "Diff: Replacement",
              _match_start_index: p_offset,
            });
          } else {
            const sub_edits = generate_edits_from_text(orig_p, mod_p);
            for (const ce of sub_edits) {
              ce._match_start_index = (ce._match_start_index || 0) + p_offset;
              edits.push(ce);
            }
          }
        }
      }
    }
  }

  // Word-level diffs over unequal replace chunks can still emit hunks that
  // straddle a paragraph break with body text on both sides; split them into
  // engine-applicable pieces (ADEU-QA-002 A).
  return _split_cross_paragraph_hunks(edits);
}

export const _IMAGE_MARKER_RE = /!\[[^\]]*\]\(docx-image:[^)]*\)/g;

/**
 * Removes generated edits whose image-marker multisets differ between
 * target and new text. The engine (validate_edit_strings) rightly refuses
 * such edits — markers are read-only projections — so emitting them would
 * make the diff pipeline reject its own output. An added/removed image is
 * reported as a warning instead of an unappliable edit.
 */
function _drop_image_marker_hunks(
  edits: ModifyText[],
  warnings: string[],
): ModifyText[] {
  const _normalized = (s: string): string =>
    s.replace(_IMAGE_MARKER_RE, "").replace(/\s+/g, " ").trim();

  const kept: ModifyText[] = [];
  for (const e of edits) {
    const t_imgs = ((e.target_text || "").match(_IMAGE_MARKER_RE) || []).sort();
    const n_imgs = ((e.new_text || "").match(_IMAGE_MARKER_RE) || []).sort();
    if (JSON.stringify(t_imgs) === JSON.stringify(n_imgs)) {
      kept.push(e);
      continue;
    }
    if (_normalized(e.target_text || "") === _normalized(e.new_text || "")) {
      warnings.push(
        "An inline image was added or removed between the documents. Images cannot be " +
          "transferred by text edits — the image-only difference was skipped; apply it " +
          "manually in Word.",
      );
    } else {
      warnings.push(
        "A text change overlapping an added/removed inline image was skipped — images " +
          "cannot be transferred by text edits. Apply that section manually in Word.",
      );
    }
  }
  return kept;
}

/**
 * Removes generated hunks whose pinned range cuts INTO a read-only image
 * marker without covering it whole — the shape an alt-text-only difference
 * produces (`RED` -> `BLUE` inside `![RED logo](docx-image:1)`). The engine
 * categorically rejects such edits, so emitting them makes diff output
 * unappliable by apply (QA 2026-07-19 F-04/F-14). Hunks that contain
 * complete markers are judged by _drop_image_marker_hunks instead.
 */
function _drop_marker_interior_hunks(
  edits: ModifyText[],
  text_orig: string,
  warnings: string[],
): ModifyText[] {
  const marker_spans: [number, number][] = [];
  for (const m of text_orig.matchAll(_IMAGE_MARKER_RE)) {
    marker_spans.push([m.index!, m.index! + m[0].length]);
  }
  if (marker_spans.length === 0) return edits;

  const kept: ModifyText[] = [];
  let warned = false;
  for (const e of edits) {
    const idx = e._match_start_index;
    if (idx === undefined || idx === null) {
      kept.push(e);
      continue;
    }
    const end = idx + (e.target_text || "").length;
    const cuts_into_marker = marker_spans.some(
      ([m_start, m_end]) =>
        m_start < end && idx < m_end && !(idx <= m_start && m_end <= end),
    );
    if (!cuts_into_marker) {
      kept.push(e);
      continue;
    }
    if (!warned) {
      warnings.push(
        "An image's alternative text differs between the documents. Image markers " +
          "(![alt](docx-image:N)) are read-only projections, so this difference cannot be " +
          "expressed as a text edit — it was skipped; update the image or its alt text " +
          "manually in Word.",
      );
      warned = true;
    }
  }
  return kept;
}

/**
 * True when every projected row reads exactly as its cells joined by " | ".
 * Rows wrapped in tracked-row CriticMarkup ({++ … ++} / {-- … --}) do not,
 * and such tables are diffed as plain text rather than as row structures.
 */
function _rows_are_plain(text: string, table: TableGeometry): boolean {
  for (const row of table.rows) {
    if (text.substring(row.start, row.end) !== row.cells.join(" | ")) {
      return false;
    }
  }
  return true;
}

const _ROW_KEY_SEP = "\x1f";

/**
 * Row-level alignment opcodes between two tables, or null when the row sets
 * differ only cell-internally (no rows added/removed) — the caller then
 * keeps fine-grained word-level text edits instead of row operations.
 */
function _table_row_opcodes(
  rows_o: RowGeometry[],
  rows_m: RowGeometry[],
): Opcode[] | null {
  const keys_o = rows_o.map((r) => r.cells.join(_ROW_KEY_SEP));
  const keys_m = rows_m.map((r) => r.cells.join(_ROW_KEY_SEP));
  const opcodes = _sequence_opcodes(keys_o, keys_m);
  for (const [tag, i1, i2, j1, j2] of opcodes) {
    if (
      tag === "insert" ||
      tag === "delete" ||
      (tag === "replace" && i2 - i1 !== j2 - j1)
    ) {
      return opcodes;
    }
  }
  return null;
}

/**
 * Emits structured operations (delete_row / insert_row / per-row modify)
 * that transform table_o's row set into table_m's, following the alignment
 * `opcodes` from _table_row_opcodes (QA 2026-07-18 C2: a generic text edit
 * cannot add or remove rows — it writes fake pipe text into one cell or is
 * rejected by the cell-count validator).
 */
function _row_ops_for_table(
  table_o: TableGeometry,
  table_m: TableGeometry,
  opcodes: Opcode[],
  warnings: string[],
): DiffEdit[] {
  const rows_o = table_o.rows;
  const rows_m = table_m.rows;
  const keys_o = rows_o.map((r) => r.cells.join(_ROW_KEY_SEP));

  const row_text = (r: RowGeometry): string => r.cells.join(" | ");

  // Duplicate row texts make text-anchored row operations ambiguous. The
  // engine fails closed with a strict-mode ambiguity error at apply time;
  // tell the user up front so the rejection is not a surprise.
  if (new Set(keys_o).size !== keys_o.length) {
    warnings.push(
      "A table contains rows with identical text; the generated row operations anchor by " +
        "row text and may be rejected as ambiguous at apply time. If that happens, apply the " +
        "row changes with explicit insert_row/delete_row edits.",
    );
  }

  // Rows removed by the transformation (deletes + surplus rows of shrinking
  // replaces) can never anchor an insert.
  const removed = new Set<number>();
  const replaced_new_text: Record<number, string> = {};
  for (const [tag, i1, i2, j1, j2] of opcodes) {
    if (tag === "delete") {
      for (let k = i1; k < i2; k++) removed.add(k);
    } else if (tag === "replace") {
      const pairs = Math.min(i2 - i1, j2 - j1);
      for (let k = i1 + pairs; k < i2; k++) removed.add(k);
      for (let k = 0; k < pairs; k++) {
        replaced_new_text[i1 + k] = row_text(rows_m[j1 + k]);
      }
    }
  }

  const surviving: number[] = [];
  for (let k = 0; k < rows_o.length; k++) {
    if (!removed.has(k)) surviving.push(k);
  }

  const anchor_text = (orig_idx: number): string => {
    // Anchor on the row's FINAL text: modified rows are matched via the
    // engine's clean-view fallback after their own edit applies.
    return replaced_new_text[orig_idx] !== undefined
      ? replaced_new_text[orig_idx]
      : row_text(rows_o[orig_idx]);
  };

  const insert_ops = (
    new_rows: RowGeometry[],
    at_orig_index: number,
  ): DiffEdit[] => {
    const ops: DiffEdit[] = [];
    const before = surviving.filter((k) => k < at_orig_index);
    const after = surviving.filter((k) => k >= at_orig_index);
    if (before.length > 0) {
      // Insert below the preceding surviving row. Emitting in reverse keeps
      // the final order: below-A(B), then below-A(C) yields A,C,B — so emit
      // C first.
      const anchor_idx = before[before.length - 1];
      const anchor = anchor_text(anchor_idx);
      for (const r of [...new_rows].reverse()) {
        ops.push({
          type: "insert_row",
          target_text: anchor,
          position: "below",
          cells: [...r.cells],
          // Pin to the anchor row's offset: text anchors alone are
          // ambiguous when tables share identical rows. Pins do not
          // survive JSON round-trips (the strict text match applies then,
          // failing closed with the duplicate-row warning above).
          _match_start_index: rows_o[anchor_idx].start,
        });
      }
    } else if (after.length > 0) {
      const anchor_idx = after[0];
      const anchor = anchor_text(anchor_idx);
      for (const r of new_rows) {
        ops.push({
          type: "insert_row",
          target_text: anchor,
          position: "above",
          cells: [...r.cells],
          _match_start_index: rows_o[anchor_idx].start,
        });
      }
    } else {
      warnings.push(
        "A table gained rows but no original row survives to anchor them; " +
          "these row insertions were skipped — add them with explicit insert_row operations.",
      );
    }
    return ops;
  };

  const ops: DiffEdit[] = [];
  for (const [tag, i1, i2, j1, j2] of opcodes) {
    if (tag === "equal") continue;
    if (tag === "replace") {
      const pairs = Math.min(i2 - i1, j2 - j1);
      for (let k = 0; k < pairs; k++) {
        const o_txt = row_text(rows_o[i1 + k]);
        const m_txt = row_text(rows_m[j1 + k]);
        if (o_txt !== m_txt) {
          ops.push({
            type: "modify",
            target_text: o_txt,
            new_text: m_txt,
            comment: "Diff: Table row modified",
            _is_table_edit: true,
          });
        }
      }
      for (let k = i1 + pairs; k < i2; k++) {
        ops.push({
          type: "delete_row",
          target_text: row_text(rows_o[k]),
          _match_start_index: rows_o[k].start,
        });
      }
      const surplus_new = rows_m.slice(j1 + pairs, j2);
      if (surplus_new.length > 0) {
        ops.push(...insert_ops(surplus_new, i2));
      }
    } else if (tag === "delete") {
      for (let k = i1; k < i2; k++) {
        ops.push({
          type: "delete_row",
          target_text: row_text(rows_o[k]),
          _match_start_index: rows_o[k].start,
        });
      }
    } else if (tag === "insert") {
      ops.push(...insert_ops(rows_m.slice(j1, j2), i1));
    }
  }
  return ops;
}

export type PartRange = [start: number, end: number, kind: string];

/** Parts whose text is generated around note markers; it cannot be deleted as text. */
const NOTE_KINDS = new Set(["footnotes", "endnotes"]);

/**
 * Pairs each part of the original with its counterpart of the same kind in
 * the modified document: { pairs: [original, modified or null], only_mod }.
 *
 * Parts of one kind pair in document order. When the counts differ, as many
 * as possible pair up, choosing the most similar texts - a first-page header
 * added in front of the running header must not shift the running header onto
 * it. Python twin: _pair_parts in diff.py.
 */
function _pair_parts(
  parts_o: PartRange[],
  text_orig: string,
  parts_m: PartRange[],
  text_mod: string,
): { pairs: [PartRange, PartRange | null][]; only_mod: PartRange[] } {
  const counterpart = new Map<PartRange, PartRange>();
  const paired_m = new Set<PartRange>();
  for (const kind of new Set(parts_o.map((p) => p[2]))) {
    const side_o = parts_o.filter((p) => p[2] === kind);
    const side_m = parts_m.filter((p) => p[2] === kind);
    const [n_o, n_m] = [side_o.length, side_m.length];
    let matches: [PartRange, PartRange][] = [];
    if (n_o === n_m) {
      matches = side_o.map((p, k) => [p, side_m[k]]);
    } else {
      // Order-preserving alignment. Every pair scores 1 + similarity, so
      // pairing more parts always beats pairing fewer, better ones.
      const score = side_o.map((a) =>
        side_m.map(
          (b) =>
            1 +
            _word_similarity_ratio(
              text_orig.substring(a[0], a[1]),
              text_mod.substring(b[0], b[1]),
            ),
        ),
      );
      const best = Array.from({ length: n_o + 1 }, () => new Array<number>(n_m + 1).fill(0));
      for (let i = n_o - 1; i >= 0; i--) {
        for (let j = n_m - 1; j >= 0; j--) {
          best[i][j] = Math.max(best[i + 1][j], best[i][j + 1], score[i][j] + best[i + 1][j + 1]);
        }
      }
      for (let i = 0, j = 0; i < n_o && j < n_m; ) {
        if (best[i][j] === score[i][j] + best[i + 1][j + 1]) {
          matches.push([side_o[i++], side_m[j++]]);
        } else if (best[i][j] === best[i + 1][j]) {
          i++;
        } else {
          j++;
        }
      }
    }
    for (const [a, b] of matches) {
      counterpart.set(a, b);
      paired_m.add(b);
    }
  }
  return {
    pairs: parts_o.map((p) => [p, counterpart.get(p) ?? null]),
    only_mod: parts_m.filter((p) => !paired_m.has(p)),
  };
}

/** Counts `parts` by kind, e.g. "1 header and 2 footers". */
function _describe_parts(parts: PartRange[]): string {
  const names: Record<string, string> = {
    footnotes: "footnotes part",
    endnotes: "endnotes part",
    textbox: "text box",
  };
  return [...new Set(parts.map((p) => p[2]))]
    .map((kind) => {
      const n = parts.filter((p) => p[2] === kind).length;
      const name = names[kind] ?? kind;
      return `${n} ${n === 1 ? name : name + (name.endsWith("x") ? "es" : "s")}`;
    })
    .join(" and ");
}

/**
 * Moves segment-relative pins to document offsets. Row edits are located by
 * their text and carry no pin: giving them one wrote the row over whatever
 * stood at the start of the segment, usually the document's title.
 */
function _shift_pins(edits: ModifyText[], offset: number): void {
  for (const e of edits) {
    if (e._match_start_index !== undefined && e._match_start_index !== null) {
      e._match_start_index += offset;
    }
  }
}

/**
 * DOCX-to-DOCX diff over projections extracted with return_structure=true.
 *
 * Improvements over a flat generate_edits_from_text pass:
 *   - each OPC part (header/body/footer/notes) diffs against its
 *     counterpart, so no edit can span a part boundary and content that
 *     moved between parts is reported instead of hidden (QA 2026-07-18 C1);
 *   - table row insertions/deletions become structured insert_row /
 *     delete_row operations instead of pipe-text edits (QA C2).
 *
 * Every ModifyText keeps its _match_start_index pinned into text_orig, which
 * the engine consumes positionally (the Node engine has no
 * make_edits_self_contained JSON round trip like the Python CLI).
 *
 * Returns { edits, warnings }. Warnings describe fallbacks the caller should
 * surface (differing part layouts, unanchorable rows, …).
 */
export function generate_structured_edits(
  text_orig: string,
  struct_orig: ExtractStructure,
  text_mod: string,
  struct_mod: ExtractStructure,
): { edits: DiffEdit[]; warnings: string[] } {
  const warnings: string[] = [];
  const edits: DiffEdit[] = [];

  const parts_o = struct_orig.part_ranges.filter(([s, e]) => e > s) as PartRange[];
  const parts_m = struct_mod.part_ranges.filter(([s, e]) => e > s) as PartRange[];
  const paired = _pair_parts(parts_o, text_orig, parts_m, text_mod);
  const only_orig = paired.pairs.filter(([, m]) => m === null).map(([o]) => o);
  let only_mod = paired.only_mod;

  if (parts_o.length === 0) {
    // Nothing to align or anchor to: the modified body is one insertion.
    const body = parts_m.find((p) => p[2] === "body");
    if (body) {
      only_mod = only_mod.filter((p) => p !== body);
      edits.push(
        ...generate_edits_via_paragraph_alignment("", text_mod.substring(body[0], body[1])),
      );
    }
  }

  if (only_orig.length > 0 || only_mod.length > 0) {
    // A whole part cannot be added or removed as a tracked change. Parts only
    // ever diff against their own kind: comparing the flattened text instead
    // wrote headers into the body and the body into the footer.
    const kinds_o = parts_o.map((p) => p[2]).join(" + ") || "none";
    const kinds_m = parts_m.map((p) => p[2]).join(" + ") || "none";
    let notice = `The documents have different part layouts (${kinds_o} vs ${kinds_m}).`;
    const notes = only_orig.filter((p) => NOTE_KINDS.has(p[2]));
    const cleared = only_orig.filter((p) => !NOTE_KINDS.has(p[2]));
    if (cleared.length > 0) {
      notice += ` Only in the original: ${_describe_parts(cleared)}, marked as deleted text.`;
    }
    if (notes.length > 0) {
      notice += ` Only in the original and not included in the diff: ${_describe_parts(notes)}.`;
    }
    if (only_mod.length > 0) {
      notice +=
        ` Only in the modified document and not included in the diff: ${_describe_parts(only_mod)}; ` +
        "add that content manually in Word.";
    }
    warnings.push(notice);
  }

  for (const [[po_start, po_end, kind], counterpart] of paired.pairs) {
    if (counterpart === null && NOTE_KINDS.has(kind)) continue;
    // A part with no counterpart diffs against nothing: its text is deleted.
    const [pm_start, pm_end] = counterpart ?? [0, 0];

    const tables_o = struct_orig.tables.filter(
      (t) => po_start <= t.start && t.end <= po_end,
    );
    const tables_m = struct_mod.tables.filter(
      (t) => pm_start <= t.start && t.end <= pm_end && pm_end > pm_start,
    );

    const tables_alignable =
      tables_o.length === tables_m.length &&
      tables_o.every((t) => _rows_are_plain(text_orig, t)) &&
      tables_m.every((t) => _rows_are_plain(text_mod, t));
    if (tables_o.length !== tables_m.length) {
      warnings.push(
        `A ${kind} part has ${tables_o.length} table(s) in the ` +
          `original but ${tables_m.length} in the modified document; its tables were compared as plain ` +
          "text. Adding or removing whole tables is not supported via diff/apply.",
      );
    }

    if (!tables_alignable) {
      const part_edits = generate_edits_via_paragraph_alignment(
        text_orig.substring(po_start, po_end),
        text_mod.substring(pm_start, pm_end),
      );
      _shift_pins(part_edits, po_start);
      edits.push(...part_edits);
      continue;
    }

    // Walk interleaved segments: text-before-table, table, text-after…
    const boundaries_o: [number, number][] = [
      [po_start, po_start],
      ...tables_o.map((t) => [t.start, t.end] as [number, number]),
      [po_end, po_end],
    ];
    const boundaries_m: [number, number][] = [
      [pm_start, pm_start],
      ...tables_m.map((t) => [t.start, t.end] as [number, number]),
      [pm_end, pm_end],
    ];

    for (let seg_idx = 0; seg_idx < boundaries_o.length - 1; seg_idx++) {
      const seg_o_start = boundaries_o[seg_idx][1];
      const seg_o_end = boundaries_o[seg_idx + 1][0];
      const seg_m_start = boundaries_m[seg_idx][1];
      const seg_m_end = boundaries_m[seg_idx + 1][0];
      // Paragraph alignment, never a raw word-level diff over the whole
      // segment: dmp legally shifts hunk boundaries across paragraphs
      // sharing a prefix, and the engine rightly rejects a deletion with
      // body text on both sides of a paragraph break (ADEU-QA-002 A).
      const seg_edits = generate_edits_via_paragraph_alignment(
        text_orig.substring(seg_o_start, seg_o_end),
        text_mod.substring(seg_m_start, seg_m_end),
      );
      _shift_pins(seg_edits, seg_o_start);
      edits.push(...seg_edits);

      if (seg_idx < tables_o.length) {
        const t_o = tables_o[seg_idx];
        const t_m = tables_m[seg_idx];
        const row_opcodes = _table_row_opcodes(t_o.rows, t_m.rows);
        if (row_opcodes !== null) {
          edits.push(..._row_ops_for_table(t_o, t_m, row_opcodes, warnings));
        } else {
          // Cell-internal changes only (row sets align 1:1). Emit one
          // ROW-LEVEL edit per differing row — the engine splits it into
          // per-cell sub-edits along the " | " boundaries. A word-level diff
          // over the whole table span produces hunks that start or end
          // inside a cell separator, which apply into the wrong cell or
          // write literal pipe text. Unpinned like every other table edit:
          // pinned application bypasses the cell splitter, and the full row
          // text is the anchor contract.
          for (let k = 0; k < t_o.rows.length; k++) {
            const o_txt = t_o.rows[k].cells.join(" | ");
            const m_txt = t_m.rows[k].cells.join(" | ");
            if (o_txt === m_txt) continue;
            edits.push({
              type: "modify",
              target_text: o_txt,
              new_text: m_txt,
              comment: "Diff: Table row modified",
              _is_table_edit: true,
            });
          }
        }
      }
    }
  }

  // Row operations anchor by row text (pins do not survive JSON): if the
  // anchor text also appears elsewhere in the document — e.g. two tables
  // sharing a header row — the strict text match at apply time is
  // ambiguous. In-process consumers ride the pinned offsets; JSON consumers
  // fail closed, so tell the user why up front.
  const countOccurrences = (haystack: string, needle: string): number => {
    let count = 0;
    let from = 0;
    while (true) {
      const idx = haystack.indexOf(needle, from);
      if (idx === -1) break;
      count++;
      from = idx + needle.length;
    }
    return count;
  };
  let ambiguous_anchor_warned = false;
  for (const e of edits) {
    if (
      (e.type === "insert_row" ||
        e.type === "delete_row" ||
        (e as any)._is_table_edit) &&
      !ambiguous_anchor_warned
    ) {
      if (e.target_text && countOccurrences(text_orig, e.target_text) > 1) {
        warnings.push(
          `The row anchor "${e.target_text.substring(0, 60)}" appears more than once in the document. ` +
            "Applying this diff from its JSON output may be rejected as ambiguous — " +
            "make the anchor rows unique, or apply the row changes with explicit " +
            "insert_row/delete_row edits.",
        );
        ambiguous_anchor_warned = true;
      }
    }
  }

  // Our own output must never trip the engine's read-only image-marker
  // validation: an added/removed image becomes a warning, not an edit —
  // and so does an alt-text change, whose hunk lands INSIDE a marker.
  const modify_edits = edits.filter(
    (e): e is ModifyText => e.type === "modify",
  );
  const kept_modifies = new Set(
    _drop_marker_interior_hunks(
      _drop_image_marker_hunks(modify_edits, warnings),
      text_orig,
      warnings,
    ),
  );
  const final_edits = edits.filter(
    (e) => e.type !== "modify" || kept_modifies.has(e as ModifyText),
  );
  for (const e of final_edits) {
    if (
      e.type === "modify" &&
      typeof e.comment === "string" &&
      e.comment.startsWith("Diff:")
    ) {
      delete e.comment;
    }
  }

  return { edits: final_edits, warnings };
}

/**
 * Compares embedded media bytes (word/media/*) between two DOCX packages.
 * Adeu's diff is a text comparison: two documents whose images differ but
 * whose projections agree produce an empty diff, which reads as "visually
 * identical" unless the caller says otherwise (QA 2026-07-19 F-04). Returns
 * warning strings describing changed/added/removed media members; empty when
 * the media sets are byte-identical (or either package is unreadable — the
 * caller has already surfaced package-level errors).
 */
export function collect_media_difference_warnings(
  original_docx: Uint8Array,
  modified_docx: Uint8Array,
): string[] {
  const media_hashes = (data: Uint8Array): Map<string, string> => {
    const hashes = new Map<string, string>();
    try {
      const unzipped = unzipSync(data);
      for (const [name, bytes] of Object.entries(unzipped)) {
        if (!name.startsWith("word/media/")) continue;
        // FNV-1a over the bytes: cheap, dependency-free content fingerprint.
        let h1 = 0x811c9dc5;
        let h2 = 0xcbf29ce4;
        for (let i = 0; i < bytes.length; i++) {
          h1 = Math.imul(h1 ^ bytes[i], 0x01000193) >>> 0;
          h2 = Math.imul(h2 ^ bytes[bytes.length - 1 - i], 0x01000193) >>> 0;
        }
        hashes.set(name, `${bytes.length}:${h1.toString(16)}:${h2.toString(16)}`);
      }
    } catch {
      return new Map();
    }
    return hashes;
  };

  const hashes_orig = media_hashes(original_docx);
  const hashes_mod = media_hashes(modified_docx);

  const changed: string[] = [];
  const added: string[] = [];
  const removed: string[] = [];
  for (const [name, hash] of hashes_orig) {
    if (!hashes_mod.has(name)) removed.push(name);
    else if (hashes_mod.get(name) !== hash) changed.push(name);
  }
  for (const name of hashes_mod.keys()) {
    if (!hashes_orig.has(name)) added.push(name);
  }
  changed.sort();
  added.sort();
  removed.sort();
  if (changed.length + added.length + removed.length === 0) return [];

  const parts: string[] = [];
  if (changed.length) parts.push(`${changed.length} changed`);
  if (added.length) parts.push(`${added.length} added`);
  if (removed.length) parts.push(`${removed.length} removed`);
  const names = [...changed, ...added, ...removed].slice(0, 5).join(", ");
  return [
    `The documents' embedded media differ (${parts.join(", ")}: ${names}). This diff compares ` +
      "TEXT only — an empty edit list does not mean the documents are visually identical. " +
      "Image changes must be applied manually in Word.",
  ];
}

export function create_unified_diff(
  original_text: string,
  modified_text: string,
  context_lines: number = 3,
): string {
  const dmp = new diff_match_patch.diff_match_patch();
  dmp.Diff_Timeout = 2.0;

  const a = dmp.diff_linesToChars_(original_text, modified_text);
  const diffs = dmp.diff_main(a.chars1, a.chars2, false);
  dmp.diff_charsToLines_(diffs, a.lineArray);

  const output: string[] = [];
  output.push("--- Original");
  output.push("+++ Modified");

  let i = 0;
  while (i < diffs.length) {
    while (i < diffs.length && diffs[i][0] === 0) i++;
    if (i >= diffs.length) break;

    let start = i;
    let preContext: string[] = [];
    if (start > 0 && diffs[start - 1][0] === 0) {
      const lines = diffs[start - 1][1].replace(/\n$/, "").split("\n");
      preContext = lines.slice(-context_lines);
    }

    const chunk: string[] = [];
    chunk.push(...preContext.map((l) => ` ${l}`));

    while (i < diffs.length) {
      const [op, text] = diffs[i];
      const lines = text.replace(/\n$/, "").split("\n");

      if (op === 0) {
        if (lines.length > context_lines * 2) break;
        chunk.push(...lines.map((l) => ` ${l}`));
      } else {
        const prefix = op === -1 ? "-" : "+";
        chunk.push(...lines.map((l) => `${prefix}${l}`));
      }
      i++;
    }

    let postContext: string[] = [];
    if (i < diffs.length && diffs[i][0] === 0) {
      const lines = diffs[i][1].replace(/\n$/, "").split("\n");
      postContext = lines.slice(0, context_lines);
    }
    chunk.push(...postContext.map((l) => ` ${l}`));

    output.push("@@ ... @@");
    output.push(...chunk);
  }

  if (output.length === 2) return ""; // No changes
  return output.join("\n");
}

// ---------------------------------------------------------------------------
// QA 2026-07-23 F15: CriticMarkup delimiters must stay atomic in word-patch
// DIFF OUTPUT. dmp legally splits an inserted `{==anchor==}{>>bubble<<}`
// around the surviving anchor text, leaving "+ {==" alone in one hunk and the
// orphaned "==}{>>…<<}" opening a later one; trim_common_context can likewise
// cut a shared "{" prefix mid-token. Both repairs live strictly on the diff
// OUTPUT path (create_word_patch_diff) — the tokenizer the APPLY paths use
// (generate_edits_from_text) is untouched.
// ---------------------------------------------------------------------------

const _CRITIC_DELIM_RE = /\{\+\+|\{--|\{==|\{>>|\+\+\}|--\}|==\}|<<\}/g;
const _CRITIC_CLOSER_FOR: Record<string, string> = {
  "{++": "++}",
  "{--": "--}",
  "{==": "==}",
  "{>>": "<<}",
};

/**
 * True when a hunk payload contains only COMPLETE, correctly paired
 * CriticMarkup delimiter tokens — no bare opener/closer whose partner sits in
 * another hunk, and no partial fragment at either boundary (`…{`, `…{=`,
 * leading `=}`). Keeping a bubble's opener, content and closer in ONE payload
 * follows from the pairing requirement.
 */
function _critic_payload_atomic(payload: string): boolean {
  if (!payload) return true;
  if (/\{[=+\-><]?$/.test(payload)) return false;
  if (/^[=+\-><]?\}/.test(payload)) return false;
  const stack: string[] = [];
  _CRITIC_DELIM_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = _CRITIC_DELIM_RE.exec(payload)) !== null) {
    const tok = m[0];
    if (tok.startsWith("{")) stack.push(tok);
    else if (stack.length === 0 || _CRITIC_CLOSER_FOR[stack.pop()!] !== tok)
      return false;
  }
  return stack.length === 0;
}

/**
 * Shrinks trim_common_context's prefix/suffix so neither cut lands strictly
 * inside a CriticMarkup delimiter token of either string (reducing trim only
 * re-adds SHARED context to both payloads — always safe for display).
 */
function _clamp_trim_outside_critic_tokens(
  target: string,
  new_val: string,
  prefix_len: number,
  suffix_len: number,
): [number, number] {
  let changed = true;
  while (changed) {
    changed = false;
    for (const s of [target, new_val]) {
      const cut_end = s.length - suffix_len;
      _CRITIC_DELIM_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = _CRITIC_DELIM_RE.exec(s)) !== null) {
        const t0 = m.index;
        const t1 = m.index + m[0].length;
        if (prefix_len > t0 && prefix_len < t1) {
          prefix_len = t0;
          changed = true;
        }
        if (cut_end > t0 && cut_end < t1) {
          suffix_len = s.length - t1;
          changed = true;
          break; // cut_end moved — rescan from the top
        }
      }
    }
  }
  return [Math.max(0, prefix_len), Math.max(0, suffix_len)];
}

/** Post-trim display payloads for one word-patch hunk. */
function _word_patch_displays(
  raw_target: string,
  raw_new: string,
): [string, string] {
  let [prefix_len, suffix_len] = trim_common_context(raw_target, raw_new);
  [prefix_len, suffix_len] = _clamp_trim_outside_critic_tokens(
    raw_target,
    raw_new,
    prefix_len,
    suffix_len,
  );
  return [
    raw_target.substring(prefix_len, raw_target.length - suffix_len),
    raw_new.substring(prefix_len, raw_new.length - suffix_len),
  ];
}

/**
 * Merges consecutive diff edits whose rendered payloads would split a
 * CriticMarkup token across hunks. The stable gap between two merged edits is
 * an "equal" run of the underlying diff, so it reads identically in both
 * documents and can safely join the targets and the replacements.
 */
function _merge_critic_split_hunks(
  edits: ModifyText[],
  original_text: string,
): ModifyText[] {
  const merged: ModifyText[] = [];
  let i = 0;
  while (i < edits.length) {
    let target = edits[i].target_text || "";
    let new_text = edits[i].new_text || "";
    const start = edits[i]._match_start_index || 0;
    let j = i + 1;
    for (;;) {
      const [d_target, d_new] = _word_patch_displays(target, new_text);
      if (_critic_payload_atomic(d_target) && _critic_payload_atomic(d_new))
        break;
      if (j >= edits.length) break;
      const nxt = edits[j];
      const nxt_start = nxt._match_start_index || 0;
      const gap_start = start + target.length;
      const gap =
        nxt_start >= gap_start
          ? original_text.substring(gap_start, nxt_start)
          : "";
      target = target + gap + (nxt.target_text || "");
      new_text = new_text + gap + (nxt.new_text || "");
      j++;
    }
    if (j > i + 1) {
      merged.push({
        ...edits[i],
        target_text: target,
        new_text,
        _match_start_index: start,
      });
    } else {
      merged.push(edits[i]);
    }
    i = j;
  }
  return merged;
}

export function create_word_patch_diff(
  original_text: string,
  modified_text: string,
  original_path: string = "Original",
  modified_path: string = "Modified"
): string {
  const edits = _merge_critic_split_hunks(
    generate_edits_from_text(original_text, modified_text),
    original_text,
  );
  const output: string[] = [
    `--- ${original_path}`,
    `+++ ${modified_path}`,
    ""
  ];

  const CONTEXT_SIZE = 40;

  for (const edit of edits) {
    const raw_start = edit._match_start_index || 0;
    const raw_target = edit.target_text || "";
    const raw_new = edit.new_text || "";

    let [prefix_len, suffix_len] = trim_common_context(raw_target, raw_new);
    [prefix_len, suffix_len] = _clamp_trim_outside_critic_tokens(
      raw_target,
      raw_new,
      prefix_len,
      suffix_len,
    );

    const target_end_in_target = raw_target.length - suffix_len;
    const new_end_in_new = raw_new.length - suffix_len;

    const display_target = raw_target.substring(prefix_len, target_end_in_target);
    const display_new = raw_new.substring(prefix_len, new_end_in_new);

    const change_start = raw_start + prefix_len;
    const change_end = change_start + display_target.length;

    let pre_start = Math.max(0, change_start - CONTEXT_SIZE);
    let pre_context = original_text.substring(pre_start, change_start);
    if (pre_start > 0) pre_context = "..." + pre_context;

    let post_end = Math.min(original_text.length, change_end + CONTEXT_SIZE);
    let post_context = original_text.substring(change_end, post_end);
    if (post_end < original_text.length) post_context = post_context + "...";

    pre_context = pre_context.replace(/\n/g, " ").replace(/\r/g, "");
    post_context = post_context.replace(/\n/g, " ").replace(/\r/g, "");

    output.push("@@ Word Patch @@");
    output.push(` ${pre_context}`);
    if (display_target) output.push(`- ${display_target}`);
    if (display_new) output.push(`+ ${display_new}`);
    output.push(` ${post_context}`);
    output.push("");
  }

  return output.join("\n");
}
