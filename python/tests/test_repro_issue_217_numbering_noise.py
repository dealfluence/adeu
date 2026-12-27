"""Issue #217: how many edits does a comparison show when clause numbers or fonts change between two versions?

One small made-up contract. The new version always has the same real changes: a payment term, the governing law and
(except in the font case) one new section. Only the way the clauses are numbered differs.

  - automatic Word lists: only the real changes show up;
  - numbers typed as text: the lines after the new section get one more edit each, which changes only the number (the
    first of them shares its edit with the new section). Those edits belong in the redline, because accepting it has to
    give the modified document;
  - font name and size: no extra edits.
"""

import io
import re

import pytest
from docx import Document
from docx.shared import Pt

from adeu.compare import ComparisonError, build_redline_comparison
from adeu.diff import generate_structured_edits
from adeu.ingest import _extract_text_from_doc

SECTIONS = [
    ("Services", ["The Supplier shall deliver the Services with care.", "The Customer shall give access to its site."]),
    ("Payment", ["Payment is due within thirty days of the invoice.", "Late payments carry statutory interest."]),
    ("Confidentiality", ["Each party shall keep the other party's information confidential."]),
    ("Termination", ["Either party may terminate by written notice.", "The laws of Finland apply."]),
]
REWORDED = [
    (title, [c.replace("thirty", "sixty").replace("Finland", "Sweden") for c in clauses]) for title, clauses in SECTIONS
]
NEW_SECTION = ("Contacts", ["Each party shall name one contact person."])
REVISED = [REWORDED[0], NEW_SECTION, *REWORDED[1:]]


def _contract(sections, auto_titles: bool, auto_clauses: bool, font: "str | None" = None) -> bytes:
    """Each level is numbered by a Word list style (auto) or by a number typed into the text."""
    d = Document()

    def add(text: str, number: str, list_style: "str | None") -> None:
        run = d.add_paragraph(style=list_style).add_run(text if list_style else f"{number} {text}")
        if font:
            run.font.name, run.font.size = font, Pt(9)

    for i, (title, clauses) in enumerate(sections, 1):
        add(title, f"{i}.", "List Number" if auto_titles else None)
        for j, clause in enumerate(clauses, 1):
            add(clause, f"{i}.{j}", "List Number 2" if auto_clauses else None)
    b = io.BytesIO()
    d.save(b)
    return b.getvalue()


def _edits(original: bytes, modified: bytes) -> list:
    projections = []
    for data in (original, modified):
        projections += _extract_text_from_doc(
            Document(io.BytesIO(data)),
            clean_view=True,
            include_appendix=False,
            return_structure=True,
            resolve_numbering=False,
        )
    edits, warnings = generate_structured_edits(*projections)
    assert warnings == []
    return edits


def _changes_only_a_number(edit) -> bool:
    # Safe here because no real change in this contract is written in digits.
    old, new = (re.sub(r"[\d.]+", "", text or "") for text in (edit.target_text, edit.new_text))
    return old == new


@pytest.mark.parametrize(
    ("original", "modified", "real", "number_only"),
    [
        pytest.param(_contract(SECTIONS, False, False), _contract(REVISED, False, False), 3, 7, id="typed"),
        pytest.param(_contract(SECTIONS, True, True), _contract(REVISED, True, True), 3, 0, id="automatic"),
        pytest.param(_contract(SECTIONS, True, False), _contract(REVISED, True, False), 3, 5, id="mixed"),
        pytest.param(_contract(SECTIONS, False, False), _contract(REWORDED, False, False, "Arial"), 2, 0, id="fonts"),
    ],
)
def test_edits_for_real_changes_and_for_clause_numbers(original, modified, real, number_only):
    edits = _edits(original, modified)
    noise = [e for e in edits if _changes_only_a_number(e)]
    assert (len(edits) - len(noise), len(noise)) == (real, number_only)
    # The one-step redline carries all of them and is checked against the modified document before it is returned.
    assert build_redline_comparison(original, modified, author="Reviewer").applied == real + number_only


@pytest.mark.xfail(
    raises=ComparisonError,
    strict=True,
    reason="Known gap (#217): list numbers replaced by typed numbers cannot be written as tracked changes yet",
)
def test_automatic_list_retyped_as_plain_numbers_gives_a_redline():
    original, modified = _contract(SECTIONS, True, True), _contract(SECTIONS, False, False)
    build_redline_comparison(original, modified, author="Reviewer")
