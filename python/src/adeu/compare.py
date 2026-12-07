"""
One-step comparison: the difference between two DOCX files written as a
tracked-changes redline of the original.

Shared by `adeu diff a.docx b.docx -o out.docx`, the MCP
`diff_docx_files(output_path=...)` tool and LangChain's `adeu_diff_docx`, so
the three surfaces apply the same edits under the same three rules:

  - Transactional: a computed change that cannot be applied raises and
    nothing is written. A partial redline silently shows the skipped
    passages as unchanged, the false-success shape `adeu apply` and sanitize
    already refuse.
  - Faithful: accepting every change must give the modified document. The
    diff works on a text projection of the documents, so a change can apply
    cleanly and still land in the wrong place or as the wrong text; the saved
    XML is checked before anyone is handed it.
  - Never over an input: the redline may not replace either document it was
    computed from.

The output is a new document, so it also gets ECMA-376 property-container
order (adeu.utils.schema_order); every other save path stays surgical.
"""

from __future__ import annotations

import os
import re
from collections import Counter
from dataclasses import dataclass, field
from io import BytesIO
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Union

from docx import Document
from docx.oxml.ns import qn

from adeu.diff import _IMAGE_MARKER_RE, DiffEdit, collect_media_difference_warnings, generate_structured_edits
from adeu.ingest import _extract_text_from_doc
from adeu.redline.engine import BatchValidationError, RedlineEngine
from adeu.utils.content_controls import part_element
from adeu.utils.docx import iter_document_parts_with_kind, strip_bom_from_docx_bytes
from adeu.utils.schema_order import repair_schema_order
from adeu.utils.text import clamp_text

PathLike = Union[str, "os.PathLike[str]"]


class ComparisonError(Exception):
    """The comparison cannot be written as a faithful redline; nothing was saved."""

    def __init__(self, message: str, details: Sequence[str] = ()):
        super().__init__(message)
        self.details = list(details)


@dataclass
class RedlineComparison:
    data: bytes
    applied: int
    warnings: List[str] = field(default_factory=list)


def _same_file(a: PathLike, b: PathLike) -> bool:
    try:
        if os.path.exists(a) and os.path.exists(b) and os.path.samefile(a, b):
            return True
    except OSError:
        pass
    try:
        return Path(a).resolve() == Path(b).resolve()
    except OSError:
        return False


def refuse_input_alias(output_path: PathLike, original_path: PathLike, modified_path: PathLike) -> None:
    """Raises ComparisonError when `output_path` names either input document."""
    for path, role in ((original_path, "original"), (modified_path, "modified")):
        if _same_file(output_path, path):
            raise ComparisonError(
                f"output_path '{output_path}' is the same file as the {role} document; writing the redline "
                "there would destroy it. Choose a different output path."
            )


_DROPPED_ON_ACCEPT = frozenset(
    {qn("w:del"), qn("w:moveFrom"), "{http://schemas.openxmlformats.org/markup-compatibility/2006}Fallback"}
)


def _next_paragraph(p: Any) -> Any:
    """The paragraph a deleted paragraph mark merges `p` into, or None (a table or the end of the story follows)."""
    el = p.getnext()
    while el is not None and el.tag not in (qn("w:p"), qn("w:tbl")):
        el = el.getnext()
    return el if el is not None and el.tag == qn("w:p") else None


def _accepted_lines(root: Any) -> List[str]:
    """
    The text of one part with every revision accepted, the way Word accepts
    them: one entry per non-empty paragraph or line break. Read from the XML,
    so Markdown written into the document as literal text shows up here even
    though it projects like the real thing. Field results are left out: page
    numbers and the like differ between versions of their own accord.
    """
    dropped: set = set()
    for el in root.iter():
        row_deleted = el.tag == qn("w:tr") and el.find(f"{qn('w:trPr')}/{qn('w:del')}") is not None
        separate_part = el.tag == qn("w:txbxContent") and el is not root
        if el.tag in _DROPPED_ON_ACCEPT or row_deleted or separate_part or el.getparent() in dropped:
            dropped.add(el)

    text: Dict[Any, str] = {}
    field_depth = 0
    for el in root.iter(qn("w:p"), qn("w:t"), qn("w:br"), qn("w:cr"), qn("w:noBreakHyphen"), qn("w:fldChar")):
        if el in dropped:
            continue
        if el.tag == qn("w:p"):
            text[el] = ""
            continue
        if el.tag == qn("w:fldChar"):
            kind = el.get(qn("w:fldCharType"))
            field_depth = max(0, field_depth + {"begin": 1, "end": -1}.get(kind, 0))
            continue
        if field_depth or next(el.iterancestors(qn("w:fldSimple")), None) is not None:
            continue
        owner = next(el.iterancestors(qn("w:p")), None)
        if owner in text:
            text[owner] += {qn("w:t"): el.text or "", qn("w:noBreakHyphen"): "-"}.get(el.tag, "\n")

    # Document order, so a run of deleted marks carries its text all the way down.
    for p in list(text):
        mark_deleted = p.find(f"{qn('w:pPr')}/{qn('w:rPr')}/{qn('w:del')}") is not None
        following = _next_paragraph(p) if mark_deleted else None
        if following in text:
            text[following] = text[p] + text[following]
            text[p] = ""

    return [line.strip() for value in text.values() for line in value.split("\n") if line.strip()]


def _accepted_lines_by_kind(doc: Any) -> Dict[str, List[str]]:
    by_kind: Dict[str, List[str]] = {}
    for part, kind in iter_document_parts_with_kind(doc):
        if not getattr(part, "in_deleted_anchor", False):
            by_kind.setdefault(kind, []).extend(_accepted_lines(part_element(part)))
    return by_kind


def _projected_by_kind(doc: Any) -> Dict[str, List[str]]:
    """Each part's accepted projection, grouped by kind."""
    full, structure = _extract_text_from_doc(
        doc, clean_view=True, include_appendix=False, return_structure=True, resolve_numbering=False
    )
    out: Dict[str, List[str]] = {}
    for start, end, kind in structure.part_ranges:
        if end > start:
            out.setdefault(kind, []).append(full[start:end])
    return out


def _expressible_text(projection: str) -> str:
    """
    `projection` without what a text diff cannot express: images, control and
    cell anchors, list, heading and emphasis markers, cell walls, whitespace.
    """
    text = _IMAGE_MARKER_RE.sub("", projection)
    text = re.sub(r"\{#[^}]*\}", "", text)
    text = re.sub(r"^[-| ]+$", "", text, flags=re.MULTILINE)
    text = re.sub(r"^\s*(?:#+|[*-]|\d+\.)\s+", "", text, flags=re.MULTILINE)
    return re.sub(r"[\s*_\\|]+", "", text)


def _first_unmatched(lines: List[str], others: List[str]) -> Optional[str]:
    """The first of `lines` with no equal, spacing aside, left among `others`."""
    available = Counter(re.sub(r"\s+", "", line) for line in others)
    for line in lines:
        key = re.sub(r"\s+", "", line)
        if key and not available[key]:
            return line
        available[key] -= 1
    return None


def _contrast(got: str, want: str) -> str:
    """Both texts around the first character where they part ways."""
    at = next((i for i, (x, y) in enumerate(zip(got, want, strict=False)) if x != y), min(len(got), len(want)))
    start = max(0, at - 30)
    a, b = (("..." if start else "") + clamp_text(side[start:], 70) for side in (got, want))
    return f"it would read '{a}' instead of '{b}'"


def find_redline_mismatch(redline: bytes, original: bytes, modified: bytes) -> Optional[str]:
    """
    Why accepting every change in `redline` would not give `modified`, or None
    when it would. Differences a text diff cannot express and warns about
    (images, formatting, a header or note part in only one document) are not
    mismatches.
    """
    docs = [Document(BytesIO(strip_bom_from_docx_bytes(data))) for data in (redline, original, modified)]
    got, before, want = (_projected_by_kind(doc) for doc in docs)
    written, base, revised = (_accepted_lines_by_kind(doc) for doc in docs)

    def comparable(kind: str) -> bool:
        # Otherwise parts of this kind come and go, and the diff has warned that it leaves them out.
        return kind == "body" or len(before.get(kind, [])) == len(want.get(kind, []))

    # What the file says. Read first because it names the passage.
    for kind in sorted({*written, *revised}):
        has, needs = written.get(kind, []), revised.get(kind, [])
        if not comparable(kind):
            known = {re.sub(r"\s+", "", line) for line in [*base.get(kind, []), *needs]}
            extra = next((line for line in has if re.sub(r"\s+", "", line) not in known), None)
            missing = None
        else:
            extra, missing = _first_unmatched(has, needs), _first_unmatched(needs, has)
        if extra and missing:
            return f"in the {kind}, {_contrast(extra, missing)}"
        if extra or missing:
            verb = "add" if extra else "leave out"
            return f"in the {kind}, it would {verb} '{clamp_text(extra or missing or '', 80)}'"

    # What Adeu reads back, which adds the order of the passages and the fields.
    for kind in sorted({"body", *before, *want}):
        if not comparable(kind):
            continue
        a, b = ("".join(map(_expressible_text, side.get(kind, []))) for side in (got, want))
        if a != b:
            return f"in the {kind}, {_contrast(a, b)}"
    return None


def apply_comparison_edits(
    original: bytes,
    edits: Sequence[DiffEdit],
    author: str,
    resolve_numbering: bool = False,
    modified: Optional[bytes] = None,
) -> "tuple[bytes, int]":
    """
    Applies diff-generated edits to `original` as tracked changes; all of them
    or none. With `modified`, also refuses a redline that would not become it.
    """
    engine = RedlineEngine(BytesIO(original), author=author, resolve_numbering=resolve_numbering)
    try:
        applied, skipped = engine.apply_edits(list(edits))  # type: ignore[arg-type]
    except BatchValidationError as e:
        raise ComparisonError(
            "The differences could not be written as tracked changes, so no redline was saved.", e.errors
        ) from e
    if skipped:
        raise ComparisonError(
            f"{skipped} of {len(edits)} computed change(s) could not be written as tracked changes, so no "
            "redline was saved: a partial redline would show those passages as unchanged.",
            engine.skipped_details,
        )
    # The redline is a new document: normalise property-container order the
    # original got wrong, so it does not validate as a new error against the
    # revised version. Ordinary saves stay surgical.
    for root in engine._revision_roots():
        repair_schema_order(root)
    data = engine.save_to_stream().getvalue()
    if modified is not None:
        mismatch = find_redline_mismatch(data, original, modified)
        if mismatch:
            raise ComparisonError(
                "Accepting every change would not give the modified document, so no redline was saved: "
                f"{mismatch}. Make this change in Word, or compare versions without it."
            )
    return data, applied


def build_redline_comparison(
    original: bytes, modified: bytes, author: str, compare_clean: bool = True
) -> RedlineComparison:
    """Diffs two DOCX packages part by part and writes the result as a redline of `original`."""
    # Appendix excluded: its generated text is not writable content (QA 2026-07-18 H1).
    text_o, struct_o = _extract_text_from_doc(
        Document(BytesIO(original)),
        clean_view=compare_clean,
        include_appendix=False,
        return_structure=True,
        resolve_numbering=False,
    )
    text_m, struct_m = _extract_text_from_doc(
        Document(BytesIO(modified)),
        clean_view=compare_clean,
        include_appendix=False,
        return_structure=True,
        resolve_numbering=False,
    )
    edits, warnings = generate_structured_edits(text_o, struct_o, text_m, struct_m)  # type: ignore[arg-type]
    warnings = list(warnings) + collect_media_difference_warnings(original, modified)
    data, applied = apply_comparison_edits(original, edits, author, modified=modified)
    return RedlineComparison(data=data, applied=applied, warnings=warnings)
