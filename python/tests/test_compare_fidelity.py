"""One-step compare must produce the modified document, or refuse to save anything.

`adeu diff a.docx b.docx -o out.docx`, MCP `diff_docx_files(output_path=...)` and LangChain share `adeu.compare`.
Three ordinary edits used to save a wrong redline (or crash) while reporting success:

  - a header, footer or note in only one version made both documents diff as one flat text, so header text landed in
    the body and body text in the footer;
  - row edits, which are found by their text, were pinned to the start of their segment and overwrote it;
  - a page break projects as U+000C, which XML cannot store.

The checks here read the saved XML directly. The projection cannot be the judge of its own round trip: a literal "# "
written into a run and a real heading project identically.
"""

import io
import re
import zipfile
from copy import deepcopy
from pathlib import Path

import pytest
from docx import Document
from docx.enum.text import WD_BREAK
from lxml import etree

import adeu.compare as compare
from adeu.cli import main
from adeu.compare import ComparisonError, build_redline_comparison
from adeu.ingest import extract_text_from_stream
from tests.utils import run_cli

W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"

CLAUSES = [
    "Master Services Agreement",
    "This Agreement is made between Acme Ltd and Beta Inc.",
    "The Supplier shall deliver the Services with reasonable skill and care.",
    "Payment is due within thirty (30) days of the invoice date.",
    "Either party may terminate this Agreement on sixty (60) days notice.",
    "This Agreement is governed by the laws of Finland.",
]
EDITED = [c.replace("thirty (30)", "forty-five (45)") for c in CLAUSES]
APPENDED = CLAUSES + ["Schedule 1 applies."]
FEES = [["Service", "Unit", "Rate"], ["Setup", "project", "10,000"], ["Support", "month", "2,000"]]
FEES_EDITED = [FEES[0], ["Setup", "project", "12,000"], FEES[2]]
CONTACTS = [["Role", "Name"], ["Owner", "Ada"]]


def _doc(clauses=CLAUSES, header=None, footer=None, first_page=None, tables=(), post=None) -> bytes:
    d = Document()
    for i, text in enumerate(clauses):
        d.add_paragraph(text)
        if i == 3:
            for rows in tables:
                t = d.add_table(rows=len(rows), cols=len(rows[0]))
                for r, row in enumerate(rows):
                    for c, cell in enumerate(row):
                        t.cell(r, c).text = cell
                d.add_paragraph("")
    section = d.sections[0]
    if header:
        section.header.paragraphs[0].text = header
    if footer:
        section.footer.paragraphs[0].text = footer
    if first_page:
        section.different_first_page_header_footer = True
        section.first_page_header.paragraphs[0].text = first_page
    if post:
        post(d)
    b = io.BytesIO()
    d.save(b)
    return b.getvalue()


def _resolved(data: bytes, member: str, accept: bool) -> "list[str]":
    """Non-empty paragraph texts of one package member with every revision accepted or rejected, read from the XML."""
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        root = deepcopy(etree.fromstring(z.read(member)))
    drop = ("del", "moveFrom") if accept else ("ins", "moveTo")
    for row in list(root.iter(f"{W}tr")):
        if any(row.find(f"{W}trPr/{W}{t}") is not None for t in drop):
            row.getparent().remove(row)
    out, carry = [], ""
    for p in root.iter(f"{W}p"):
        text = "".join(
            e.text or ""
            for e in p.iter(f"{W}t", f"{W}delText")
            if not any(a.tag in {W + t for t in drop} for a in e.iterancestors())
        )
        carry += text
        # A paragraph mark that goes away merges its paragraph into the next one.
        if any(p.find(f"{W}pPr/{W}rPr/{W}{t}") is not None for t in drop):
            continue
        out.append(carry)
        carry = ""
    out.append(carry)
    return [s for s in (re.sub(r"\s+", " ", t).strip() for t in out) if s]


def _members(data: bytes, pattern: str) -> "list[str]":
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        return [n for n in z.namelist() if re.fullmatch(pattern, n)]


def _assert_body_round_trip(original: bytes, modified: bytes, redline: bytes) -> None:
    body = "word/document.xml"
    assert _resolved(redline, body, accept=True) == _resolved(modified, body, accept=True)
    assert _resolved(redline, body, accept=False) == _resolved(original, body, accept=False)


def _inserted_text(data: bytes, pattern: str) -> str:
    out = ""
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        for name in _members(data, pattern):
            for t in etree.fromstring(z.read(name)).iter(f"{W}t"):
                if any(a.tag == f"{W}ins" for a in t.iterancestors()):
                    out += t.text or ""
    return out


# --- headers, footers and notes in only one version ----------------------------------------------------------------


@pytest.mark.parametrize(
    ("original", "modified"),
    [
        pytest.param(_doc(), _doc(EDITED, header="DRAFT 2"), id="header-added"),
        pytest.param(_doc(), _doc(EDITED, footer="Confidential"), id="footer-added"),
        pytest.param(_doc(), _doc(APPENDED, footer="Confidential"), id="footer-added-clause-appended"),
        pytest.param(_doc(header="H"), _doc(EDITED, header="H", first_page="Cover"), id="first-page-header-added"),
        pytest.param(_doc(footer="F"), _doc(EDITED, header="DRAFT 2", footer="F"), id="header-added-footer-kept"),
        pytest.param(_doc(footer="Confidential"), _doc(APPENDED), id="footer-removed-clause-appended"),
        pytest.param(
            _doc(footer="Confidential"),
            _doc([c.replace("Finland", "Sweden") for c in CLAUSES]),
            id="footer-removed-last-clause-edited",
        ),
        pytest.param(_doc(header="DRAFT 1"), _doc(EDITED), id="header-removed"),
        pytest.param(
            _doc(header="DRAFT 1", footer="Confidential"),
            _doc(["Employment contract", "The employee starts on 1 May.", "Salary is 5,000."]),
            id="both-removed-body-rewritten",
        ),
    ],
)
def test_a_part_in_only_one_version_never_moves_text_between_body_and_header(original, modified):
    result = build_redline_comparison(original, modified, "Reviewer")

    _assert_body_round_trip(original, modified, result.data)
    assert not _inserted_text(result.data, r"word/(header|footer)\d*\.xml")
    assert any("different part layouts" in w for w in result.warnings)


def test_a_header_removed_from_the_new_version_is_marked_deleted():
    original = _doc(header="DRAFT 1 - Confidential")
    result = build_redline_comparison(original, _doc(EDITED), "Reviewer")

    for name in _members(result.data, r"word/header\d*\.xml"):
        assert _resolved(result.data, name, accept=True) == []
        assert _resolved(result.data, name, accept=False) == _resolved(original, name, accept=False)


def test_a_header_only_in_the_new_version_is_named_in_the_warning():
    result = build_redline_comparison(_doc(), _doc(EDITED, header="DRAFT 2", footer="Confidential"), "Reviewer")
    warning = next(w for w in result.warnings if "different part layouts" in w)
    assert "1 header" in warning and "1 footer" in warning and "not included" in warning


# --- edits located by text are never pinned to an offset -----------------------------------------------------------


@pytest.mark.parametrize("position", [2, 5])
def test_editing_a_line_with_pipes_leaves_the_rest_of_the_document_alone(position):
    def with_line(line):
        return _doc(CLAUSES[:position] + [line] + CLAUSES[position:])

    original, modified = with_line("Tel 1 | Fax 2"), with_line("Tel 1 | Fax 3")
    _assert_body_round_trip(original, modified, build_redline_comparison(original, modified, "Reviewer").data)


def test_editing_one_table_while_another_is_removed_edits_the_right_cell():
    original, modified = _doc(tables=[FEES, CONTACTS]), _doc(tables=[FEES_EDITED])
    _assert_body_round_trip(original, modified, build_redline_comparison(original, modified, "Reviewer").data)


# --- page breaks ---------------------------------------------------------------------------------------------------


def _break_paragraph(d):
    d.paragraphs[3].insert_paragraph_before().add_run().add_break(WD_BREAK.PAGE)


def _break_at_end(d):
    d.paragraphs[2].add_run().add_break(WD_BREAK.PAGE)


def _page_breaks(data: bytes, inside: str) -> int:
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        root = etree.fromstring(z.read("word/document.xml"))
    return sum(
        1
        for br in root.iter(f"{W}br")
        if br.get(f"{W}type") == "page" and any(a.tag == W + inside for a in br.iterancestors())
    )


@pytest.mark.parametrize("add_break", [_break_paragraph, _break_at_end])
@pytest.mark.parametrize("clauses", [CLAUSES, EDITED])
def test_an_added_page_break_is_a_tracked_page_break(add_break, clauses):
    original, modified = _doc(), _doc(clauses, post=add_break)
    result = build_redline_comparison(original, modified, "Reviewer")

    _assert_body_round_trip(original, modified, result.data)
    assert _page_breaks(result.data, inside="ins") == 1
    assert "\f" in extract_text_from_stream(io.BytesIO(result.data), clean_view=True)


# --- the save-time check -------------------------------------------------------------------------------------------


def _corrupting(monkeypatch, member: str, old: str, new: str) -> None:
    """Makes the engine write `new` where it should have written `old`."""
    real = compare.RedlineEngine.save_to_stream

    def save(self):
        out = io.BytesIO()
        with zipfile.ZipFile(real(self)) as src, zipfile.ZipFile(out, "w") as dst:
            for name in src.namelist():
                payload = src.read(name)
                if name == member:
                    assert old.encode() in payload
                    payload = payload.replace(old.encode(), new.encode())
                dst.writestr(name, payload)
        out.seek(0)
        return out

    monkeypatch.setattr(compare.RedlineEngine, "save_to_stream", save)


@pytest.mark.parametrize(
    ("old", "new"),
    [
        pytest.param("Finland", "Norway", id="untouched-clause-changed"),
        # Projects exactly like a real heading: only the stored text gives it away.
        pytest.param("Master Services", "# Master Services", id="literal-heading-marker"),
    ],
)
def test_a_redline_that_would_not_become_the_modified_document_is_refused(monkeypatch, old, new):
    _corrupting(monkeypatch, "word/document.xml", old, new)
    with pytest.raises(ComparisonError, match="no redline was saved"):
        build_redline_comparison(_doc(), _doc(EDITED), "Reviewer")


def test_text_written_to_the_wrong_part_is_refused(monkeypatch):
    _corrupting(monkeypatch, "word/footer1.xml", "Confidential", "Schedule 1 applies.")
    with pytest.raises(ComparisonError, match="footer"):
        build_redline_comparison(_doc(footer="Confidential"), _doc(EDITED, footer="Confidential"), "Reviewer")


def test_cli_reports_an_edit_the_engine_rejects_and_writes_nothing(tmp_path: Path):
    a, b, out = tmp_path / "a.docx", tmp_path / "b.docx", tmp_path / "out.docx"
    a.write_bytes(_doc(tables=[FEES]))
    b.write_bytes(_doc(tables=[[[*row, "Note"] for row in FEES]]))

    res = run_cli("diff", str(a), str(b), "-o", str(out))

    assert res.returncode != 0
    assert "no redline was saved" in res.stderr
    assert "Traceback" not in res.stderr
    assert not out.exists()


def test_cli_checks_the_redline_before_saving_it(tmp_path: Path, monkeypatch, capsys):
    a, b, out = tmp_path / "a.docx", tmp_path / "b.docx", tmp_path / "out.docx"
    a.write_bytes(_doc())
    b.write_bytes(_doc(EDITED))
    _corrupting(monkeypatch, "word/document.xml", "Finland", "Norway")
    monkeypatch.setattr("sys.argv", ["adeu", "diff", str(a), str(b), "-o", str(out)])

    with pytest.raises(SystemExit) as exc:
        main()

    assert exc.value.code not in (0, None)
    assert "no redline was saved" in capsys.readouterr().err
    assert not out.exists()


def test_an_image_in_only_one_version_still_saves_the_text_changes():
    png = bytes.fromhex(
        "89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cfc0000003"
        "0101006aef2cd90000000049454e44ae426082"
    )

    def picture(d):
        d.add_paragraph().add_run().add_picture(io.BytesIO(png))

    original, modified = _doc(), _doc(EDITED, post=picture)
    result = build_redline_comparison(original, modified, "Reviewer")
    _assert_body_round_trip(original, modified, result.data)
    assert any("image" in w for w in result.warnings)
