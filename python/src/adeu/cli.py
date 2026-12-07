import argparse
import codecs
import datetime
import json
import os
import platform
import re
import shutil
import sys
from io import BytesIO
from pathlib import Path
from typing import Any, Dict, List, NoReturn, Sequence

from pydantic import TypeAdapter, ValidationError

from adeu.markup import apply_edits_to_markdown, apply_structural_ops_to_markdown
from adeu.mcp_components.shared import get_build_info
from adeu.models import DeleteTableRow, DocumentChange, InsertTableRow, ModifyText, StrictBatchChanges
from adeu.pagination import parse_page_arg
from adeu.payloads import (
    BATCH_ERROR_CODES,
    BATCH_RECOVERY_PROTOCOL,
    FUSED_JSON_HINT,
    failure_envelope,
    has_fused_json_marker,
    shrink_batch_stats,
)
from adeu.redline.engine import (
    COMMENTED_CHANGE_GRANULARITIES,
    BatchValidationError,
    RedlineEngine,
    validate_edit_strings,
)
from adeu.sanitize.core import SanitizeError, SanitizeResult, sanitize_docx
from adeu.text_revision import (
    _CRITICMARKUP_TOKENS,
    _EXTRACT_HEADER_RE,
    _extract_clean_text_from_doc,
    _strip_page_chrome,
    check_major_deletions,
    verify_clean_text,
)
from adeu.text_revision import (
    get_default_author as _default_author,
)
from adeu.utils.console import configure_cli_streams, dynamic_stderr
from adeu.utils.docx import suggest_sibling_docx
from adeu.utils.text import batch_details_header


def _get_claude_config_path() -> Path:
    """Determine the location of claude_desktop_config.json based on OS."""
    system = platform.system()
    if system == "Windows":
        base = os.environ.get("APPDATA")
        if not base:
            raise OSError("APPDATA environment variable not found.")
        return Path(base) / "Claude" / "claude_desktop_config.json"
    elif system == "Darwin":  # macOS
        return Path.home() / "Library" / "Application Support" / "Claude" / "claude_desktop_config.json"
    else:
        return Path.home() / ".config" / "Claude" / "claude_desktop_config.json"


def handle_init(args: argparse.Namespace):
    """
    Configures Adeu in the Claude Desktop environment.
    1. Checks for 'uvx'.
    2. Locates config file.
    3. Backs up existing config.
    4. Injects MCP server entry.
    """
    print("🤖 Adeu Agentic Setup")

    try:
        config_path = _get_claude_config_path()
    except Exception as e:
        print(f"❌ Error locating Claude config: {e}", file=sys.stderr)
        sys.exit(1)

    if config_path.exists():
        print(f"📍 Config found: {config_path}")
    else:
        print(f"📍 Config will be created: {config_path}")

    data: Dict[str, Any] = {"mcpServers": {}}
    existing_valid_json = True
    if config_path.exists():
        try:
            with open(config_path, "r", encoding="utf-8") as f:
                content = f.read().strip()
                if content:
                    data = json.loads(content)
        except json.JSONDecodeError:
            existing_valid_json = False
            print("⚠️  Existing config was invalid JSON. Starting fresh.")

    mcp_servers = data.setdefault("mcpServers", {})

    if args.local:
        cwd = Path.cwd().resolve()
        python_exe = sys.executable
        # --local means "run the MCP server from this source checkout". From
        # an arbitrary directory that claim is false and the resulting config
        # is misleading (QA 2026-07-18 L6) — verify before writing.
        looks_like_checkout = (cwd / "src" / "adeu" / "__init__.py").is_file() or (
            (cwd / "pyproject.toml").is_file()
            and 'name = "adeu"' in (cwd / "pyproject.toml").read_text(encoding="utf-8", errors="ignore")
        )
        if not looks_like_checkout:
            print(
                f"❌ --local expects to run from an Adeu source checkout, but '{cwd}' contains "
                "no src/adeu package or adeu pyproject.toml.\n"
                "   cd into your adeu repository's python/ directory and re-run, or use plain "
                "'adeu init' to configure the installed package.",
                file=sys.stderr,
            )
            sys.exit(1)
        print("🔧 Configuring in LOCAL DEV mode.")
        print(f"   - CWD: {cwd}")
        print(f"   - Python: {python_exe}")

        mcp_servers["adeu"] = {
            "command": python_exe,
            "args": ["-m", "adeu.server"],
            "cwd": str(cwd),
        }
    else:
        # Resolve the absolute path to uvx so Claude Desktop (which runs
        # with a stripped PATH) can find it even on macOS/Linux where it
        # typically lives in ~/.local/bin — outside the GUI app's PATH.
        uvx_path = shutil.which("uvx")
        if not uvx_path:
            print(
                "❌ Could not find 'uvx' in your PATH.\n"
                "   Install uv first:\n"
                "     macOS/Linux: curl -LsSf https://astral.sh/uv/install.sh | sh\n"
                "     Windows:     powershell -ExecutionPolicy ByPass -c "
                '"irm https://astral.sh/uv/install.ps1 | iex"',
                file=sys.stderr,
            )
            sys.exit(1)

        print(f"🔍 Found uvx at: {uvx_path}")

        # Pin the package to the version doing the configuring: an unpinned
        # "--from adeu" makes every Claude Desktop launch resolve the latest
        # PyPI release, so the MCP server silently drifts away from the CLI
        # the user tested (QA 2026-07-19 F-16).
        version, _sha, _ = get_build_info()
        package_ref = f"adeu[mcp]=={version}" if version and version not in ("unknown", "0.0.0") else "adeu[mcp]"

        mcp_servers["adeu"] = {
            "command": uvx_path,  # absolute path, not bare "uvx"
            "args": ["--from", package_ref, "adeu-server", "--scope", args.scope],
        }

    new_content = json.dumps(data, indent=2, ensure_ascii=False)

    # No-op detection: re-running init with an unchanged result must neither
    # rewrite the config nor pile up .bak files (QA 2026-07-18 L5).
    if config_path.exists():
        try:
            current_content = config_path.read_text(encoding="utf-8")
        except OSError:
            current_content = None
        if current_content is not None and existing_valid_json:
            try:
                unchanged = json.loads(current_content or "{}") == data
            except json.JSONDecodeError:
                unchanged = False
            if unchanged:
                print("✅ Adeu is already configured — config unchanged, no backup needed.")
                return

        timestamp = datetime.datetime.now().strftime("%Y%m%d_%H%M%S")
        backup_path = config_path.with_name(f"{config_path.name}.{timestamp}.bak")
        shutil.copy2(config_path, backup_path)
        print(f"📦 Backup created: {backup_path.name}")

    config_path.parent.mkdir(parents=True, exist_ok=True)
    with open(config_path, "w", encoding="utf-8") as f:
        f.write(new_content)

    print("✅ Adeu successfully configured in Claude Desktop.")
    print("   Please restart Claude to load the new toolset.")


# When True (set per-invocation from a subcommand's --json flag), every fatal
# CLI error emits one machine-readable JSON object on stdout in addition to
# the human diagnostics on stderr. Without this, automation had to parse two
# unrelated error protocols (QA 2026-07-18 M8).
_JSON_MODE = False


def _set_json_mode(enabled: bool) -> None:
    global _JSON_MODE
    _JSON_MODE = bool(enabled)


# _cli_error signals failure with SystemExit, whose string form is a bare exit
# code ("1"). In-process callers — the `adeu serve` daemon, which must survive
# the exit and answer the next request — recover the code and diagnostics from
# here instead of stringifying the exception (QA 2026-08-12).
_LAST_CLI_ERROR: "Dict[str, Any] | None" = None


def take_last_cli_error() -> "Dict[str, Any] | None":
    """Pops the failure envelope recorded by the most recent _cli_error() call."""
    global _LAST_CLI_ERROR
    env, _LAST_CLI_ERROR = _LAST_CLI_ERROR, None
    return env


def _cli_error(
    code: str,
    message: str,
    exit_code: int = 1,
    hint: "str | None" = None,
    failed: "list[tuple[int, str]] | None" = None,
    errors: "list[str] | None" = None,
) -> NoReturn:
    """
    Terminates the CLI with a consistent error contract:
      - human-readable diagnostics on stderr (always, except for the response
        budget guard under --json: see below)
      - a single {"error": code, "failed": [...], "message": ...} JSON object on stdout when
        the invocation asked for --json
    Stable codes: file_not_found, invalid_input, invalid_docx,
    invalid_changes_file, write_failed, unsupported, batch_validation_failed,
    response_budget_exceeded.
    """
    if code in BATCH_ERROR_CODES:
        if BATCH_RECOVERY_PROTOCOL not in message and (not hint or BATCH_RECOVERY_PROTOCOL not in hint):
            hint = f"{hint}\n{BATCH_RECOVERY_PROTOCOL}" if hint else BATCH_RECOVERY_PROTOCOL
    # The budget guard exists to bound what an agent reads; echoing the same
    # refusal on stderr under --json doubles the very payload it is capping.
    # Every other code keeps its stderr diagnostics, --json or not.
    if not (_JSON_MODE and code == "response_budget_exceeded"):
        print(f"❌ {message}", file=sys.stderr)
        if hint:
            print(hint, file=sys.stderr)
    global _LAST_CLI_ERROR
    env = failure_envelope(code, failed or [], message, errors=errors)
    _LAST_CLI_ERROR = env
    if _JSON_MODE:
        print(json.dumps(env, ensure_ascii=False))
    sys.exit(exit_code)


def _print_sandbox_warning_and_exit(path: Path, exit_code: int = 1):
    siblings, _ = suggest_sibling_docx(path)
    hint = f"Did you mean: {', '.join(siblings)}?" if siblings else None
    _cli_error(
        "file_not_found",
        f"File not found: {path}",
        exit_code=exit_code,
        hint=hint,
    )


def _require_input_file(path: Path, exit_code: int = 1) -> None:
    """
    Validates that an input path exists AND is a regular file. A directory
    satisfies `.exists()`, so `.is_file()` is what turns `open(dir, 'rb')`'s
    raw IsADirectoryError into a clean CLI error (QA 2026-07-17 F7).
    """
    if not path.exists():
        _print_sandbox_warning_and_exit(path, exit_code)
    if not path.is_file():
        _cli_error("invalid_input", f"'{path}' is a directory, not a file.", exit_code=exit_code)


def _handle_docx_error_and_exit(filename: str, exc: Exception) -> None:
    err_str = str(exc)
    reason = "got bad zip signature"
    if "not a valid DOCX file" in err_str:
        match = re.search(r"not a valid DOCX file \(([^)]+)\)", err_str)
        if match:
            reason = match.group(1)
    _cli_error("invalid_docx", f"'{filename}' is not a valid DOCX file ({reason}).")


def _paths_alias_same_file(a: Path, b: Path) -> bool:
    """
    True when `a` and `b` name the same filesystem object — string-equal
    paths, relative/absolute aliases, symlinks, or hard links. Falls back to
    resolved-path comparison when either side does not exist yet.
    """
    try:
        if a.exists() and b.exists() and os.path.samefile(a, b):
            return True
    except OSError:
        pass
    try:
        return a.resolve() == b.resolve()
    except OSError:
        return False


def _guard_text_output_path(output: Path, protected: "list[tuple[Path, str]]", payload: str = "extracted text") -> None:
    """
    Refuses text-payload output paths that would destroy a document the
    command depends on — writing a text payload over a DOCX replaces the
    package wholesale. `protected` maps each input/output path to its
    role for the error message; DOCX-suffixed targets are rejected outright
    so extracted text can never masquerade as a Word document.
    """
    for path, role in protected:
        if path is not None and _paths_alias_same_file(output, path):
            _cli_error(
                "invalid_input",
                f"Output path '{output}' is the same file as the {role}. Writing {payload} "
                "over it would destroy it. Choose a different output path.",
            )
    if output.suffix.lower() == ".docx":
        _cli_error(
            "invalid_input",
            f"Refusing to write {payload} to '{output}': a .docx extension promises a Word "
            "document, but this command's output is text. Use a .md or .txt output path.",
        )


def _require_docx_output(output: "Path | None") -> None:
    """
    Commands whose output is a DOCX package require the output name to say
    so: a binary Word package behind result.txt breaks every downstream
    consumer that trusts the extension.
    """
    if output is not None and output.suffix.lower() != ".docx":
        _cli_error(
            "invalid_input",
            f"Output path '{output}' must end in .docx — this command writes a Word document, "
            f"not text. Rename the output (e.g. '{output.stem or output.name}.docx').",
            exit_code=2,
        )


def _is_stdout_path(path: "Path | None") -> bool:
    """True when the user passed `-o -`: the Unix convention for stdout."""
    return path is not None and str(path) == "-"


def _write_output_or_exit(path: Path, data: "bytes | str") -> None:
    """
    Single write path for CLI output files:

      - creates missing parent directories (QA 2026-07-19 v8 F-13);
      - stages to a same-directory temporary file and os.replace()s it into
        place, so a failed or interrupted write never truncates or corrupts
        an existing output;
      - announces on stderr when an existing file is replaced;
      - converts filesystem failures (name too long, permission denied,
        parent is a file, disk full) into the standard exit-code-1 error
        contract instead of a raw traceback.

    Text payloads are written as UTF-8 with \\n newlines on every platform.
    """
    import tempfile

    # os.path.exists (not Path.exists): unstatable paths (e.g. a name past
    # the filesystem limit) report False here and produce the clean
    # write-failure error below instead of a raw OSError.
    if os.path.exists(path):
        print(f"⚠️  Overwriting existing '{path}'.", file=sys.stderr)

    payload = data if isinstance(data, bytes) else data.encode("utf-8")
    tmp_path: "Path | None" = None
    try:
        if path.parent and str(path.parent) not in ("", "."):
            path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent or "."))
        tmp_path = Path(tmp_name)
        with os.fdopen(fd, "wb") as fb:
            fb.write(payload)
        os.replace(tmp_path, path)
        tmp_path = None
    except OSError as e:
        _cli_error("write_failed", f"Could not write output file '{path}': {e.strerror or e}")
    finally:
        if tmp_path is not None:
            try:
                tmp_path.unlink()
            except OSError:
                pass


def _write_report_file(path: Path, report_text: str) -> None:
    """Writes a sanitize report to `path`, honoring `-` as stdout (F-05)."""
    if _is_stdout_path(path):
        print(report_text)
        return
    _write_output_or_exit(path, report_text)
    print(f"📄 Report saved to {path}", file=sys.stderr)


def _read_docx_text(path: Path, clean_view: bool = False) -> str:
    """Projects a DOCX to text through the single shared open path."""
    doc = _load_docx_or_exit(path)
    try:
        from adeu.ingest import _extract_text_from_doc

        return _extract_text_from_doc(doc, clean_view=clean_view)
    except SystemExit:
        raise
    except Exception as e:
        _cli_error("invalid_docx", f"Error reading DOCX file '{path.name}': {e}")
        raise AssertionError("unreachable") from None


def _load_roundtrip_text(path: Path, original: Path, command: str) -> str:
    """
    Loads the modified-text file for the apply/diff text paths, stripping
    extract chrome and refusing inputs that cannot round-trip safely:

      - a single page of a multi-page extract (everything absent would be
        diffed as deleted — QA 2026-07-17 F1)
      - markup-view text containing CriticMarkup tokens (apply/diff compare
        against the CLEAN view, so the tokens — including reviewer names and
        change IDs — would be written into the document as literal prose,
        QA 2026-07-17 F8)
    """
    text, page, total = _strip_page_chrome(_read_text_file(path))

    if total is not None and total > 1:
        print(
            f"❌ '{path.name}' looks like page {page or '?'} of {total} of a paginated extract — "
            "it contains only part of the document, and applying it would delete every page "
            "not present.\n"
            "   Re-extract the ENTIRE document first:\n"
            f"     adeu extract {original} --page all --clean-view -o {path.name}\n"
            f"   then edit that file and re-run {command}.",
            file=sys.stderr,
        )
        sys.exit(1)

    if any(tok in text for tok in _CRITICMARKUP_TOKENS):
        print(
            f"❌ '{path.name}' contains CriticMarkup tokens ({{++..++}}, {{--..--}}, {{~~..~>..~~}}, "
            "{==..==}, {>>..<<}), which means it was extracted in the default markup view. "
            f"`{command}` compares text against the document's CLEAN view, so markup-view text "
            "would be diffed into the document as literal prose (including reviewer names and "
            "change IDs).\n"
            "   Re-extract with --clean-view (add --page all for multi-page documents):\n"
            f"     adeu extract {original} --clean-view --page all -o {path.name}\n"
            "   then edit that file and re-run the command.",
            file=sys.stderr,
        )
        sys.exit(1)

    return text


def _read_text_file(path: Path) -> str:
    """Read a user-supplied text file with encoding tolerance.

    UTF-8 (with or without BOM) and BOM-marked UTF-16/32 decode silently;
    other content falls back to Windows-1252 with a loud warning — such files
    are typically produced by redirecting console output on a legacy Windows
    code page. Content with NUL bytes (BOM-less UTF-16, binaries) gets a
    guided error instead of flowing into edits as mojibake. Newlines are
    normalized to \\n, matching text-mode open(), and a leading extract
    file-path header is dropped so extract output round-trips cleanly.
    """
    _require_input_file(path)
    raw = path.read_bytes()

    bom_encoding = None
    if raw.startswith(codecs.BOM_UTF8):
        bom_encoding = "utf-8-sig"
    elif raw.startswith((codecs.BOM_UTF32_LE, codecs.BOM_UTF32_BE)):
        bom_encoding = "utf-32"
    elif raw.startswith((codecs.BOM_UTF16_LE, codecs.BOM_UTF16_BE)):
        bom_encoding = "utf-16"

    if bom_encoding is not None:
        try:
            text = raw.decode(bom_encoding)
        except UnicodeDecodeError as e:
            print(
                f"❌ '{path.name}' has a {bom_encoding} byte-order mark but its content "
                f"did not decode as {bom_encoding} ({e}). Re-save the file as UTF-8.",
                file=sys.stderr,
            )
            sys.exit(1)
    elif b"\x00" in raw:
        # NUL bytes never occur in text: this is BOM-less UTF-16/32 or a binary.
        print(
            f"❌ '{path.name}' does not look like a text file (contains NUL bytes). "
            "If it is UTF-16 text (e.g. from a PowerShell '>' redirect), re-save it as UTF-8.",
            file=sys.stderr,
        )
        sys.exit(1)
    else:
        try:
            text = raw.decode("utf-8")
        except UnicodeDecodeError as e:
            try:
                text = raw.decode("cp1252")
            except UnicodeDecodeError:
                print(
                    f"❌ Could not decode '{path.name}': not valid UTF-8 "
                    f"(byte 0x{raw[e.start]:02x} at offset {e.start}) and not Windows-1252 either. "
                    "Re-save the file as UTF-8.",
                    file=sys.stderr,
                )
                sys.exit(1)
            print(
                f"⚠️ '{path.name}' is not valid UTF-8 (byte 0x{raw[e.start]:02x} at offset {e.start}); "
                "decoded as Windows-1252. Re-save the file as UTF-8 to avoid ambiguity.",
                file=sys.stderr,
            )

    text = text.replace("\r\n", "\n").replace("\r", "\n")
    # Adeu's own extract output prepends a file-path header; strip it on
    # ingestion so the natural extract → edit → diff/apply round trip never
    # reports the header as a document change (QA 2026-07-16 run 2, F1).
    return _EXTRACT_HEADER_RE.sub("", text, count=1)


# One-line usage reference per change type, shown when a batch fails schema
# validation. These are otherwise only discoverable via the MCP schema.
_CHANGE_TYPE_REFERENCE = (
    "Each change must be a JSON object with a 'type' field. Valid types and their required fields:\n"
    '  modify     — {"type": "modify", "target_text": "...", "new_text": "..."}'
    " (optional: comment, match_mode, regex)\n"
    '  accept     — {"type": "accept", "target_id": "Chg:N"}\n'
    '  reject     — {"type": "reject", "target_id": "Chg:N"}\n'
    '  reply      — {"type": "reply", "target_id": "Com:N", "text": "..."}\n'
    '  insert_row — {"type": "insert_row", "target_text": "...", "cells": ["...", "..."]}'
    ' (optional: position "above"/"below")\n'
    '  delete_row — {"type": "delete_row", "target_text": "..."}\n'
    '  set_field  — {"type": "set_field", "field": "CC:4"|tag|alias, "value": "..."}'
    " (optional: match_mode, comment; run `adeu extract --mode fields` to list fields)"
)


def _extract_schema_failures(exc: "ValidationError") -> tuple[list[tuple[int, str]], str]:
    from collections import defaultdict

    reasons_by_idx: dict[int, list[str]] = defaultdict(list)
    lines: list[str] = []
    seen: set = set()
    for err in exc.errors():
        loc = err.get("loc", ())
        idx = loc[0] if (loc and isinstance(loc[0], int)) else 0
        item_no = f"Change #{idx + 1}" if (loc and isinstance(loc[0], int)) else "The batch"
        err_type = err.get("type", "")
        if err_type == "union_tag_not_found":
            reason = "missing the required 'type' field."
            msg = f"{item_no} is missing the required 'type' field."
        elif err_type == "union_tag_invalid":
            tag = err.get("ctx", {}).get("tag", "unknown")
            reason = f"has an unknown type: '{tag}'."
            if has_fused_json_marker(str(tag)):
                reason = f"has an unknown type: '{tag}'. {FUSED_JSON_HINT}"
            msg = f"{item_no} {reason}"
        elif err_type == "missing":
            variant = f" (type '{loc[1]}')" if len(loc) >= 2 else ""
            field = loc[-1] if len(loc) >= 3 else "a required field"
            reason = f"missing required field '{field}'."
            msg = f"{item_no}{variant} is missing required field '{field}'."
        elif err_type == "list_type" and not loc:
            reason = "JSON root must be a list of change objects."
            msg = "The JSON root must be a list of change objects."
        else:
            where = ".".join(str(p) for p in loc[1:]) if len(loc) > 1 else ""
            detail = err.get("msg", "is invalid")
            reason = f"field {where!r}: {detail}" if where else detail
            msg = f"{item_no}{f' field {where!r}' if where else ''}: {detail}."

        if reason not in reasons_by_idx[idx]:
            reasons_by_idx[idx].append(reason)
        if msg not in seen:
            seen.add(msg)
            lines.append(f"  - {msg}")

    failed: list[tuple[int, str]] = [(idx, "; ".join(reasons)) for idx, reasons in reasons_by_idx.items()]
    prose = "The changes file is not a valid edit batch:\n" + "\n".join(lines) + "\n\n" + _CHANGE_TYPE_REFERENCE
    return failed, prose


def _load_batch_from_json(path: Path) -> List[DocumentChange]:
    """
    Loads a batch of changes from a JSON file in the unified
    List[DocumentChange] format — the same shape the MCP `changes` parameter
    takes. A dict root carrying 'actions'/'edits' keys is the pre-v1.1.0
    batch shape; it gets a targeted migration error rather than a guess
    (QA 2026-07-17 F2).
    """
    try:
        data = json.loads(_read_text_file(path))

        if isinstance(data, dict) and ("actions" in data or "edits" in data):
            raise ValueError(
                'this file uses the removed pre-v1.1.0 {"actions": [...], "edits": [...]} format. '
                "Provide a flat JSON list of typed changes instead — rename 'action' to 'type', "
                "'original' to 'target_text', 'replace' to 'new_text', and merge both arrays "
                "into one list.\n\n" + _CHANGE_TYPE_REFERENCE
            )
        if not isinstance(data, list):
            raise ValueError("JSON root must be a list of change objects.\n\n" + _CHANGE_TYPE_REFERENCE)

        # StrictBatchChanges: stringified items and match_mode synonyms are
        # tolerated (LLM output quirks), but a missing 'type' is a hard error —
        # the CLI documents 'type' as required on every change, and silently
        # treating a typeless object as 'modify' turns malformed batches into
        # unintended edits (QA 2026-07-19 v8 F-03). The MCP server keeps its
        # documented unambiguous-inference tolerance.
        adapter = TypeAdapter(StrictBatchChanges)
        return adapter.validate_python(data)
    except SystemExit:
        raise
    except ValidationError as e:
        failed_pairs, prose_msg = _extract_schema_failures(e)
        _cli_error("invalid_changes_file", prose_msg, failed=failed_pairs)
        raise AssertionError("unreachable") from None
    except Exception as e:
        _cli_error("invalid_changes_file", f"Error parsing JSON batch: {e}")
        raise AssertionError("unreachable") from None


def _changes_file_is_json_batch(path: Path) -> bool:
    """
    The changes file's kind is decided by CONTENT, not filename:
    a JSON array (or object) is a structured edit
    batch whatever the file is called — temporary files rarely carry
    conventional suffixes. A .json suffix always means a batch, so a
    malformed .json file surfaces as a parse error instead of being diffed
    into the document as prose. Everything else is modified document text.
    """
    if path.suffix.lower() == ".json":
        return True
    text = _read_text_file(path).lstrip()
    if not text.startswith(("[", "{")):
        return False
    try:
        return isinstance(json.loads(text), (list, dict))
    except ValueError:
        return False


def _warn_ignored_extract_flags(args) -> None:
    """
    Flags that only apply to one extract mode are warned about (never silently
    dropped) when combined with a mode that ignores them (QA 2026-07-18 L2).
    """
    in_search = bool(getattr(args, "search_query", None))
    if in_search and args.mode != "full":
        print(
            f"⚠️  --search-query takes precedence over --mode {args.mode}: "
            "running search mode; the outline/appendix view is not produced.",
            file=sys.stderr,
        )
        return
    if args.mode == "outline" and args.page is not None:
        print(
            "⚠️  --page is ignored with --mode outline (the outline always covers the whole document).",
            file=sys.stderr,
        )
    if args.mode != "outline":
        if args.outline_verbose:
            print(f"⚠️  --outline-verbose is ignored with --mode {args.mode} (outline mode only).", file=sys.stderr)
        # argparse default is 2; only warn when the user explicitly set it.
        if args.outline_max_level != 2:
            print(f"⚠️  --outline-max-level is ignored with --mode {args.mode} (outline mode only).", file=sys.stderr)
    if args.mode != "changes":
        if getattr(args, "changes_author", None):
            print(f"⚠️  --changes-author is ignored with --mode {args.mode} (changes mode only).", file=sys.stderr)
        if getattr(args, "changes_offset", 0) != 0:
            print(f"⚠️  --changes-offset is ignored with --mode {args.mode} (changes mode only).", file=sys.stderr)
    if args.mode != "fields":
        if getattr(args, "fields_offset", 0) != 0:
            print(f"⚠️  --fields-offset is ignored with --mode {args.mode} (fields mode only).", file=sys.stderr)
    elif args.page is not None:
        # spec-fields-ledger §1: `page` does not apply to the ledger, which
        # paginates by entry count via --fields-offset instead.
        print(
            "⚠️  --page is ignored with --mode fields (use --fields-offset to paginate the ledger).",
            file=sys.stderr,
        )


def _fields_banner_for(doc, args, no_chrome: bool) -> "str | None":
    """The A1.9 banner for a CLI full-view read, or None.

    Returns None when there is nothing to say (no controls, no protection) so a
    plain document gains zero noise, and under `no_chrome`, which exists so the
    projection can round-trip.

    Counts come from `field_summary`, which walks the DOM only — this runs on
    the hot read path and must not pay for value previews nothing renders.
    """
    if no_chrome:
        return None
    try:
        from adeu.fields import banner_for_document, banner_for_path

        live = getattr(args, "live", False)
        target = "Active Document" if live else str(args.input)
        hint = f" \u00b7 run `adeu extract {target} --mode fields` for the field ledger"
        if doc is not None:
            return banner_for_document(doc, hint=hint)
        if live or not getattr(args, "input", None):
            return None
        # Not loaded on this path: go through the stat-keyed memo rather than
        # re-opening the package on every read.
        return banner_for_path(str(args.input), hint=hint)
    except Exception:
        # Advisory chrome. A malformed settings part must not fail the read.
        return None


def handle_extract(args):
    _set_json_mode(args.json)
    if args.mode == "changes" and args.clean_view:
        _cli_error("invalid_input", "--clean-view cannot be combined with --mode changes.", exit_code=2)
    _warn_ignored_extract_flags(args)
    # `-o -` means stdout (QA 2026-07-19 v8 F-05): identical to omitting -o,
    # never a literal file named '-'.
    if _is_stdout_path(args.output):
        args.output = None
    if args.output:
        # extract's -o payload is text (or JSON); it never lands on a path
        # that aliases the input DOCX.
        protected = [(args.input, "input DOCX")] if args.input else []
        _guard_text_output_path(args.output, protected)

    text: str = ""
    paragraph_offsets: Any = None
    cached_outline_nodes: Any = None
    cached_comments_data: Any = None
    cached_existing_change_ids: Any = None
    doc: Any = None
    use_cache = not args.live and not getattr(args, "debug", False)

    if args.live:
        if sys.platform != "win32":
            _cli_error("unsupported", "--live is only supported on Windows.")
        from adeu.mcp_components.tools.live_word import _read_active_word_document_core

        text, doc, paragraph_offsets = _read_active_word_document_core(clean_view=args.clean_view)
    else:
        if not args.input:
            _cli_error("invalid_input", "Must provide input file or use --live", exit_code=2)

        input_path = Path(args.input)
        _require_input_file(input_path)

        needs_appendix = args.mode == "appendix"
        needs_offsets = args.mode == "outline"
        needs_changes = args.mode == "changes"

        from adeu.disk_cache import disk_projection_cache

        cached_view = disk_projection_cache.get(input_path, clean_view=args.clean_view) if use_cache else None

        # A cached view serves a read only when it carries EVERY field that mode
        # renders. A partial entry falls through to a cold read, which merges the
        # missing fields into the same view (disk_cache.put merges per view).
        required: tuple[str, ...]
        if needs_appendix:
            required = ("text_with_appendix",)
        elif needs_offsets:
            required = ("base_text", "outline_nodes")
        elif needs_changes:
            required = ("base_text", "comments_data", "existing_change_ids")
        else:
            required = ("base_text",)

        hit = cached_view is not None and all(cached_view.get(field) is not None for field in required)

        if hit and cached_view is not None:
            text = str(cached_view["text_with_appendix" if needs_appendix else "base_text"])
            cached_outline_nodes = cached_view.get("outline_nodes")
            cached_comments_data = cached_view.get("comments_data")
            cached_existing_change_ids = cached_view.get("existing_change_ids")
        else:
            doc = _load_docx_or_exit(input_path)

            from adeu.ingest import _extract_text_from_doc

            extract_result = _extract_text_from_doc(
                doc,
                clean_view=args.clean_view,
                include_appendix=needs_appendix,
                return_paragraph_offsets=needs_offsets,
            )
            if needs_offsets:
                assert isinstance(extract_result, tuple)
                text = str(extract_result[0])
                paragraph_offsets = extract_result[1]
            else:
                assert isinstance(extract_result, str)
                text = extract_result

            # The cold path stays as lazy as the uncached CLI was: each mode pays
            # only for the fields it renders. Populating outline, comments and the
            # redline engine for every read cost uncached reads 25-69% (QA).
            view_data: Dict[str, Any] = {}
            if needs_appendix:
                view_data["text_with_appendix"] = text
            else:
                view_data["base_text"] = text
            if needs_offsets:
                cached_outline_nodes = _extract_outline_nodes(doc, text, paragraph_offsets)
                view_data["outline_nodes"] = cached_outline_nodes
            if needs_changes:
                from adeu.redline.comments import CommentsManager

                cached_comments_data = CommentsManager(doc).extract_comments_data()
                view_data["comments_data"] = cached_comments_data
                try:
                    engine = _open_redline_engine_or_exit(input_path)
                    cached_existing_change_ids = sorted(engine._existing_change_ids())
                    view_data["existing_change_ids"] = cached_existing_change_ids
                except Exception:
                    pass

            if use_cache:
                disk_projection_cache.put(input_path, args.clean_view, view_data)

    from adeu.mcp_components._response_builders import (
        build_appendix_response,
        build_outline_response,
        build_paginated_response,
        build_search_response,
    )

    try:
        # In search mode, `page` supports 'all' and is validated (with clear
        # errors) inside build_search_response. In full mode, 'all' returns
        # the entire document without page chrome — the round-trip artifact
        # for text-based apply/diff (QA 2026-07-17 F1). For the remaining
        # modes it must be a positive integer; anything else is a hard error,
        # never a silent fallback to page 1 (QA L1).
        page_num = 1
        # Writing to a file (`-o <path>`, where `-o -` was already normalized to
        # None above) defaults to the full document when `--page` is omitted:
        # synthetic pagination protects stdout/LLM context windows, whereas file
        # extraction is expected to contain the whole document.
        want_all_pages = bool(
            args.page is None and args.output and args.mode == "full" and not getattr(args, "search_query", None)
        )
        is_page_range = False
        range_start = 1
        range_end = 1
        # Outline mode has already warned that --page is ignored; validating
        # the ignored value afterwards produced a contradictory message pair
        # ("--page is ignored" followed by "Invalid --page value", QA
        # 2026-07-19 F-18).
        if args.page is not None and not getattr(args, "search_query", None) and args.mode != "outline":
            try:
                kind, page_val = parse_page_arg(args.page)
            except ValueError:
                _cli_error(
                    "invalid_input",
                    f"Invalid --page value: '{args.page}'. Provide a positive integer "
                    "(pages are 1-indexed; 'all' is valid for --mode full and --search-query; or range 'N-M').",
                    exit_code=2,
                )

            if kind == "range":
                if args.mode == "appendix":
                    _cli_error(
                        "invalid_input",
                        "Page range pagination is only supported in 'full' mode, not 'appendix' mode.",
                        exit_code=2,
                    )
                assert isinstance(page_val, tuple)
                is_page_range = True
                range_start, range_end = page_val
            elif kind == "all":
                if args.mode == "full" or args.mode == "changes":
                    want_all_pages = True
                else:
                    _cli_error(
                        "invalid_input",
                        f"Invalid --page value: '{args.page}'. Provide a positive integer "
                        "(pages are 1-indexed; 'all' is valid for --mode full and --search-query; or range 'N-M').",
                        exit_code=2,
                    )
            else:
                assert isinstance(page_val, int)
                page_num = page_val

        no_chrome = getattr(args, "no_chrome", False)

        if getattr(args, "search_query", None):
            if args.page is not None:
                try:
                    kind, _ = parse_page_arg(args.page)
                    if kind == "range":
                        _cli_error(
                            "invalid_input",
                            f"Page ranges (e.g. '{args.page}') are not supported with --search-query.",
                            exit_code=2,
                        )
                except ValueError:
                    pass
            res = build_search_response(
                text,
                args.search_query,
                getattr(args, "search_regex", False),
                not getattr(args, "search_case_insensitive", False),
                args.page,
                "Active Document" if args.live else str(args.input),
                is_cli=True,
                max_matches=getattr(args, "max_matches", 20),
                match_offset=getattr(args, "match_offset", 0),
                full_paragraph=getattr(args, "full_paragraph", False),
                no_chrome=no_chrome,
            )
        elif args.mode == "outline":
            res = build_outline_response(
                doc,
                text,
                "Active Document" if args.live else str(args.input),
                outline_max_level=args.outline_max_level,
                outline_verbose=args.outline_verbose,
                paragraph_offsets=paragraph_offsets,
                is_cli=True,
                outline_nodes=cached_outline_nodes,
                no_chrome=no_chrome,
            )
        elif args.mode == "fields":
            from adeu.mcp_components._response_builders import build_fields_response

            if doc is None:
                doc = _load_docx_or_exit(input_path)
            res = build_fields_response(
                doc,
                text,
                str(input_path),
                offset=args.fields_offset,
                is_cli=True,
            )

        elif args.mode == "changes":
            from adeu.mcp_components._response_builders import build_changes_response
            from adeu.redline.comments import CommentsManager

            comments_data = (
                cached_comments_data
                if cached_comments_data is not None
                else (CommentsManager(doc).extract_comments_data() if doc is not None else None)
            )
            existing_change_ids = set(cached_existing_change_ids) if cached_existing_change_ids is not None else None
            if existing_change_ids is None and doc is not None and getattr(args, "input", None):
                try:
                    engine = _open_redline_engine_or_exit(Path(args.input))
                    existing_change_ids = set(engine._existing_change_ids())
                except Exception:
                    pass
            elif existing_change_ids is None and getattr(args, "live", False) and doc is not None:
                try:
                    from io import BytesIO

                    buf = BytesIO()
                    doc.save(buf)
                    buf.seek(0)
                    engine = RedlineEngine(buf)
                    existing_change_ids = set(engine._existing_change_ids())
                except Exception:
                    pass

            res = build_changes_response(
                text,
                "Active Document" if args.live else str(args.input),
                comments_data=comments_data,
                author_filter=getattr(args, "changes_author", None),
                page=args.page,
                offset=getattr(args, "changes_offset", 0),
                is_cli=True,
                existing_change_ids=existing_change_ids,
                no_chrome=no_chrome,
            )
        elif is_page_range:
            from adeu.mcp_components._response_builders import build_page_range_response

            res = build_page_range_response(
                text,
                range_start,
                range_end,
                "Active Document" if args.live else str(args.input),
                is_cli=True,
                no_chrome=no_chrome,
            )
        elif args.mode == "appendix":
            res = build_appendix_response(
                text,
                page_num,
                "Active Document" if args.live else str(args.input),
                is_cli=True,
                no_chrome=no_chrome,
            )
        elif want_all_pages:
            from adeu.payloads import response_budget_limit

            # -o writes to a file, not into an agent's context window: the
            # budget guard has nothing to protect there, and `--page all -o`
            # is the documented round-trip artifact for apply/diff.
            if (
                getattr(args, "output", None) is None
                and not getattr(args, "force", False)
                and len(text) > response_budget_limit()
            ):
                from adeu.mcp_components._response_builders import build_budget_guard_message

                # The refusal carries an L1 heading map. This is the only place a
                # non-outline mode needs it, so it is computed here — on a warm
                # read the nodes come from the cache instead of a second parse.
                guard_outline_nodes = cached_outline_nodes
                if guard_outline_nodes is None and not args.live:
                    if doc is None:
                        doc = _load_docx_or_exit(Path(args.input))
                    guard_outline_nodes = _extract_outline_nodes(doc, text, paragraph_offsets)
                    if use_cache:
                        from adeu.disk_cache import disk_projection_cache

                        disk_projection_cache.put(
                            Path(args.input), args.clean_view, {"outline_nodes": guard_outline_nodes}
                        )

                _cli_error(
                    "response_budget_exceeded",
                    build_budget_guard_message(
                        text,
                        "Active Document" if args.live else str(args.input),
                        doc=doc,
                        outline_nodes=guard_outline_nodes,
                        paragraph_offsets=paragraph_offsets,
                        is_cli=True,
                    ),
                    exit_code=1,
                )

            from adeu.mcp_components._response_builders import build_full_document_response

            res = build_full_document_response(
                text,
                "Active Document" if args.live else str(args.input),
                no_chrome=no_chrome,
                fields_banner=_fields_banner_for(doc, args, no_chrome),
            )
        else:
            res = build_paginated_response(
                text,
                page_num,
                "Active Document" if args.live else str(args.input),
                is_cli=True,
                no_chrome=no_chrome,
                fields_banner=_fields_banner_for(doc, args, no_chrome),
            )

        if isinstance(res.content, list):
            output_text = "\n".join(item.text if hasattr(item, "text") else str(item) for item in res.content)
        else:
            output_text = str(res.content)
    except SystemExit:
        raise
    except Exception as e:
        # BuilderError carries argument-shaped failures (invalid
        # --search-regex pattern, bad page value): a usage error, exit
        # code 2. Everything else is a runtime failure, exit code 1.
        from adeu.mcp_components._response_builders import BuilderError

        _cli_error("invalid_input", f"Error: {e}", exit_code=2 if isinstance(e, BuilderError) else 1)
        raise AssertionError("unreachable") from None

    json_output = json.dumps(res.structured_content or {}, ensure_ascii=False) if args.json else None

    if args.output:
        # -o redirects the PRIMARY payload: the JSON object under --json, the
        # extracted text otherwise. stdout stays quiet either way — printing
        # the full payload again surprised pipeline users (QA 2026-07-18 L4).
        _write_output_or_exit(args.output, json_output if json_output is not None else output_text)
        status_msg = f"Extracted {'JSON' if json_output is not None else 'text'} to {args.output}"
        if not getattr(args, "search_query", None) and args.mode == "full" and not want_all_pages:
            from adeu.pagination import PAGE_RANGE_MAX_PAGES, paginate, split_structural_appendix

            total_pages = paginate(split_structural_appendix(text)[0], "").total_pages
            if is_page_range:
                shown_end = min(range_end, range_start + PAGE_RANGE_MAX_PAGES - 1, total_pages)
                if range_start > 1 or shown_end < total_pages:
                    status_msg = (
                        f"Extracted pages {range_start}-{shown_end} of {total_pages} to {args.output} "
                        "(partial extract; pass --page all for the full document)"
                    )
            elif total_pages > 1:
                status_msg = (
                    f"Extracted page {page_num} of {total_pages} to {args.output} "
                    "(partial extract; pass --page all for the full document)"
                )
        elif args.mode == "appendix" and "Continues on appendix page " in output_text:
            status_msg = (
                f"Extracted appendix page {page_num} to {args.output} "
                "(partial appendix extract; pass --page N for subsequent pages)"
            )
        print(status_msg, file=sys.stderr)
    elif json_output is not None:
        print(json_output)
    else:
        print(output_text)


def _extract_outline_nodes(doc, projected_text: str, paragraph_offsets=None):
    """
    Computes the heading map for `projected_text` — the cacheable outline nodes.

    Shared by outline mode and the budget guard refusal so both cache (and read
    back) exactly the same nodes; the fast and legacy extract_outline paths are
    pinned as equivalent by tests/test_outline_fast_equivalence.py.
    """
    from adeu.mcp_components._response_builders import paginate, split_structural_appendix
    from adeu.outline import extract_outline

    body, _appendix = split_structural_appendix(projected_text)
    pagination = paginate(body, "")
    return extract_outline(
        doc,
        body,
        pagination.body_pages,
        pagination.body_page_offsets,
        paragraph_offsets=paragraph_offsets,
    )


def _load_docx_or_exit(path: Path):
    """Loads a python-docx Document from `path` with the shared error handling."""
    _require_input_file(path)
    # Content beats extension: a valid ZIP is loaded whatever the filename
    # says (temp files, extension-less artifacts). The extension only shapes
    # the error message when the content is NOT a DOCX package (QA L3: a
    # .txt input deserves "must be a DOCX file", not a zip-signature error).
    try:
        with open(path, "rb") as _fh:
            _magic = _fh.read(4)
    except OSError as e:
        _cli_error("invalid_input", f"Could not read '{path.name}': {e.strerror or e}")
        raise AssertionError("unreachable") from None
    if _magic != b"PK\x03\x04" and path.suffix.lower() != ".docx":
        _cli_error(
            "invalid_docx",
            f"'{path.name}' must be a DOCX file (got {path.suffix or 'no extension'}).",
        )
    import zipfile

    try:
        with open(path, "rb") as f:
            stream = BytesIO(f.read())
        from adeu.utils.docx import strip_bom_from_docx_bytes

        sanitized_bytes = strip_bom_from_docx_bytes(stream.getvalue())
        from adeu.utils.opc import load_document

        return load_document(BytesIO(sanitized_bytes))
    except Exception as e:
        if (
            "bad zip signature" in str(e)
            or "not a zip file" in str(e).lower()
            or "not a valid DOCX file" in str(e)
            or isinstance(e, zipfile.BadZipFile)
        ):
            _handle_docx_error_and_exit(path.name, e)
        raise


def _open_redline_engine_or_exit(
    path: Path,
    author: "str | None" = None,
    terse_errors: bool = False,
    gate_overrides: "dict | None" = None,
    markup_mode: str = "track_changes",
    commented_change_granularity: str = "atomic",
) -> RedlineEngine:
    """Opens a RedlineEngine on `path` through the single shared error path."""
    _require_input_file(path)
    import zipfile

    gates = gate_overrides or {}
    try:
        with open(path, "rb") as f:
            stream = BytesIO(f.read())
        if author is not None:
            return RedlineEngine(
                stream,
                author=author,
                terse_errors=terse_errors,
                markup_mode=markup_mode,
                commented_change_granularity=commented_change_granularity,
                **gates,
            )
        return RedlineEngine(
            stream,
            terse_errors=terse_errors,
            markup_mode=markup_mode,
            commented_change_granularity=commented_change_granularity,
            **gates,
        )
    except SystemExit:
        raise
    except Exception as e:
        if (
            "bad zip signature" in str(e)
            or "not a zip file" in str(e).lower()
            or "not a valid DOCX file" in str(e)
            or isinstance(e, zipfile.BadZipFile)
        ):
            _handle_docx_error_and_exit(path.name, e)
        raise


def handle_diff(args):
    _set_json_mode(args.json)
    if _is_stdout_path(getattr(args, "output", None)):
        args.output = None
    if getattr(args, "output", None):
        protected = []
        if getattr(args, "original", None):
            protected.append((args.original, "original DOCX"))
        if getattr(args, "modified", None):
            protected.append((args.modified, "modified file"))
        # A .docx output (without --json) is the one-step redline, with or
        # without --author: guard the inputs here instead of refusing the
        # extension as a text payload.
        if args.output.suffix.lower() == ".docx" and not args.json:
            for path, role in protected:
                if path is not None and _paths_alias_same_file(args.output, path):
                    _cli_error(
                        "invalid_input",
                        f"Output path '{args.output}' is the same file as the {role}. Writing diff output "
                        "over it would destroy it. Choose a different output path.",
                    )
        else:
            _guard_text_output_path(args.output, protected, payload="diff output")

    from adeu.diff import DiffEdit, make_edits_self_contained

    edits: "Sequence[DiffEdit]"
    if args.modified.suffix.lower() == ".docx":
        compare_clean = getattr(args, "compare_clean", True)
        from adeu.ingest import _extract_text_from_doc

        # Appendix always excluded: its generated text ("used N times",
        # diagnostics) is not writable document content, and diffing it emits
        # edits apply can never resolve (QA 2026-07-18 H1). Extraction is
        # structure-aware so the diff can compare part-by-part (QA C1) and
        # emit structured table-row operations (QA C2).
        try:
            doc_orig = _load_docx_or_exit(args.original)
            text_orig, struct_orig = _extract_text_from_doc(
                doc_orig,
                clean_view=compare_clean,
                include_appendix=False,
                return_structure=True,
                resolve_numbering=False,
            )
            doc_mod = _load_docx_or_exit(args.modified)
            text_mod, struct_mod = _extract_text_from_doc(
                doc_mod,
                clean_view=compare_clean,
                include_appendix=False,
                return_structure=True,
                resolve_numbering=False,
            )
        except SystemExit:
            raise
        except Exception as e:
            # Projection failures (corrupt comments/notes/numbering parts)
            # must honor the CLI error contract, not dump a traceback (QA M8).
            _cli_error("invalid_docx", f"Could not extract text for comparison: {e}")
            raise AssertionError("unreachable") from None

        from adeu.diff import collect_media_difference_warnings, generate_structured_edits

        edits, diff_warnings = generate_structured_edits(text_orig, struct_orig, text_mod, struct_mod)
        # A text diff cannot see image bytes: when embedded media differ, an
        # empty edit list must never read as "the documents are identical"
        # (QA 2026-07-19 F-04).
        diff_warnings.extend(collect_media_difference_warnings(args.original.read_bytes(), args.modified.read_bytes()))
        for warning in diff_warnings:
            print(f"⚠️  {warning}", file=sys.stderr)
    else:
        doc = _load_docx_or_exit(args.original)

        from adeu.ingest import _extract_text_from_doc

        text_orig = _extract_text_from_doc(doc, clean_view=True, include_appendix=False)

        text_mod = _load_roundtrip_text(args.modified, args.original, "diff")

        from adeu.diff import generate_edits_via_paragraph_alignment

        text_edits = generate_edits_via_paragraph_alignment(text_orig, text_mod)
        # diff output must be re-appliable by text matching alone: JSON
        # consumers never see the private position index, so widen
        # ambiguous/pure-insertion edits with surrounding context until each
        # target is unique (QA C1).
        edits = make_edits_self_contained(text_edits, text_orig)

    if args.json:
        output_data = []
        for edit in edits:
            d = edit.model_dump(exclude_defaults=True)
            if "comment" in d and isinstance(d["comment"], str) and d["comment"].startswith("Diff:"):
                del d["comment"]
            output_data.append({"type": edit.type, **d})
        json_output = json.dumps(output_data, separators=(",", ":"), ensure_ascii=False)
        if getattr(args, "output", None):
            _write_output_or_exit(args.output, json_output)
            print(f"Diff JSON saved to {args.output}", file=sys.stderr)
        else:
            print(json_output)
    elif getattr(args, "output", None) and args.output.suffix.lower() == ".docx":
        from adeu.compare import ComparisonError, apply_comparison_edits

        eff_author = (getattr(args, "author", None) or "").strip() or _default_author()
        try:
            # A text file carries no formatting or parts to check the redline against.
            modified = args.modified.read_bytes() if args.modified.suffix.lower() == ".docx" else None
            data, applied = apply_comparison_edits(args.original.read_bytes(), edits, eff_author, modified=modified)
        except ComparisonError as e:
            _cli_error("unsupported", str(e), errors=e.details)
        _write_output_or_exit(args.output, data)
        print(f"Redline saved to {args.output} ({applied} applied, Author: {eff_author})", file=sys.stderr)
    elif not edits:
        # An explicit statement, on stdout: bare "Found 0 changes:" left the
        # reader to infer the documents are identical (QA 2026-07-23 F14).
        msg = "No textual differences found."
        if getattr(args, "output", None):
            _write_output_or_exit(args.output, msg + "\n")
            print(f"Diff output saved to {args.output}", file=sys.stderr)
        else:
            print(msg)
    else:
        summary_lines = []
        for edit in edits:
            if isinstance(edit, InsertTableRow):
                summary_lines.append(f"[+row] {' | '.join(edit.cells)} ({edit.position} '{edit.target_text[:40]}')")
            elif isinstance(edit, DeleteTableRow):
                summary_lines.append(f"[-row] {edit.target_text}")
            elif not edit.new_text:
                summary_lines.append(f"[-] {edit.target_text}")
            elif not edit.target_text:
                summary_lines.append(f"[+] {edit.new_text}")
            else:
                summary_lines.append(f"[~] '{edit.target_text}' -> '{edit.new_text}'")

        if getattr(args, "output", None):
            _write_output_or_exit(args.output, "\n".join(summary_lines) + "\n")
            print(f"Found {len(edits)} changes (saved to {args.output}):", file=sys.stderr)
        else:
            print(f"Found {len(edits)} changes:", file=sys.stderr)
            for line in summary_lines:
                print(line)


def _print_detailed_edit_reports(stats: Dict[str, Any]) -> None:
    if stats.get("edits"):
        print("\nDetailed Edit Reports:", file=sys.stderr)
        for i, report in enumerate(stats["edits"]):
            status_indicator = "✅ [applied]" if report["status"] == "applied" else "❌ [failed]"
            print(f"Edit {i + 1} {status_indicator}:", file=sys.stderr)
            if "target_text" in report:
                print(f"  Target: '{report['target_text']}'", file=sys.stderr)
            if report.get("part"):
                print(f"  Part: {report['part']}", file=sys.stderr)
            edit_type = report.get("type", "modify")
            if edit_type == "delete_row":
                print("  Deleted row", file=sys.stderr)
            elif "new_text" in report:
                label = "Inserted row" if edit_type == "insert_row" else "New text"
                print(f"  {label}: '{report['new_text']}'", file=sys.stderr)
            if report.get("warning"):
                print(f"  Warning: {report['warning']}", file=sys.stderr)
            if report.get("error"):
                print(f"  Error: {report['error']}", file=sys.stderr)
            if report.get("critic_markup"):
                print(
                    f"  Preview (CriticMarkup): {report['critic_markup']}",
                    file=sys.stderr,
                )
            if report.get("clean_text"):
                print(f"  Clean text preview: {report['clean_text']}", file=sys.stderr)


def handle_apply(args):
    _set_json_mode(args.json)
    # Author flows into w:author attributes; XML-illegal control characters
    # would otherwise surface as a raw lxml traceback mid-apply (QA F11).
    from adeu.redline.engine import describe_illegal_control_chars

    author_ctrl = describe_illegal_control_chars(args.author or "")
    if author_ctrl:
        _cli_error(
            "invalid_input",
            f"--author contains control character(s) ({author_ctrl}) that cannot be "
            "stored in a DOCX. Remove them and re-run.",
        )

    if args.live:
        # Live Word applies each edit through COM with no partial-batch
        # bookkeeping, so --partial cannot be honoured here. Refuse it up
        # front instead of silently ignoring the flag, mirroring how
        # text-file input rejects it below.
        if getattr(args, "partial", False):
            _cli_error("invalid_input", "--partial is not supported for live Word mode", exit_code=2)
        if getattr(args, "commented_change_granularity", "atomic") == "word":
            _cli_error(
                "unsupported",
                "--commented-change-granularity=word is only supported for disk DOCX files, not live Word mode",
                exit_code=2,
            )
        if args.changes is None and args.original is not None:
            # Shift positional arguments if only one is provided
            args.changes = args.original
            args.original = None

    if not args.changes:
        _cli_error("invalid_input", "Must provide changes file.", exit_code=2)

    _require_docx_output(args.output)

    changes: List[DocumentChange] = []
    # For the text-file path, the supplied text IS the intended final clean
    # document — keep it to verify the applied result (QA 2026-07-19 F-05).
    verify_against: "str | None" = None

    if _changes_file_is_json_batch(args.changes):
        if not args.json:
            print(f"Loading structured batch from {args.changes}...", file=sys.stderr)
        changes = _load_batch_from_json(args.changes)
        if not changes:
            print(
                f"⚠️  '{args.changes.name}' contains 0 changes — nothing to do. "
                "The output will be an unmodified copy of the original.",
                file=sys.stderr,
            )
    else:
        if getattr(args, "partial", False):
            _cli_error(
                "invalid_input", "--partial is only supported with JSON batch input, not text files.", exit_code=2
            )
        if not args.json:
            print(f"Calculating diff from text file {args.changes}...", file=sys.stderr)
        if args.live:
            if sys.platform != "win32":
                _cli_error("unsupported", "--live is only supported on Windows.")
            from adeu.mcp_components.tools.live_word import (
                _read_active_word_document_core,
            )

            text_orig, _, _ = _read_active_word_document_core(clean_view=False)
        else:
            if not args.original:
                _cli_error("invalid_input", "Must provide original file if not using --live", exit_code=2)
            doc = _load_docx_or_exit(args.original)

            # Canonical baseline for text-file input: the CLEAN (accepted)
            # view. Extract with --clean-view (and --page all on multi-page
            # documents) to produce a file this path can round-trip.
            text_orig = _extract_clean_text_from_doc(doc)

            text_mod = _load_roundtrip_text(args.changes, args.original, "apply")

            try:
                check_major_deletions(
                    text_orig,
                    text_mod,
                    allow_major_deletions=args.allow_major_deletions,
                    source_name=args.changes.name,
                )
            except ValueError as e:
                print(f"❌ {e}", file=sys.stderr)
                sys.exit(1)

            from adeu.diff import generate_edits_via_paragraph_alignment

            changes.extend(generate_edits_via_paragraph_alignment(text_orig, text_mod))
            verify_against = text_mod

    if args.live:
        if sys.platform != "win32":
            _cli_error("unsupported", "--live is only supported on Windows.")
        from adeu.mcp_components.tools.live_word import _process_active_word_batch_core

        if not args.json:
            print(f"Applying {len(changes)} changes to live Word document...", file=sys.stderr)
        stats = _process_active_word_batch_core(changes, args.author)
        if args.json:
            print(json.dumps(stats, ensure_ascii=False))
        else:
            print(
                f"✅ Live Word Batch complete. Applied: {stats['applied']}, Failed: {stats['failed']}",
                file=sys.stderr,
            )
        if stats["failed"] > 0:
            sys.exit(1)
        return

    if not args.original:
        _cli_error("invalid_input", "Must provide original file if not using --live", exit_code=2)
    _require_input_file(args.original)

    if not args.json:
        print(f"Applying {len(changes)} changes to {args.original.name}...", file=sys.stderr)
    engine = _open_redline_engine_or_exit(
        args.original,
        author=args.author,
        terse_errors=getattr(args, "terse_errors", False),
        gate_overrides={
            "ignore_control_locks": getattr(args, "ignore_control_locks", False),
            "ignore_document_protection": getattr(args, "ignore_document_protection", False),
            "allow_untracked_writes": getattr(args, "allow_untracked_writes", False),
        },
        markup_mode="manual" if getattr(args, "manual", False) else "track_changes",
        commented_change_granularity=getattr(args, "commented_change_granularity", "atomic"),
    )
    try:
        stats = engine.process_batch(changes, partial=getattr(args, "partial", False))
    except BatchValidationError as e:
        if args.json:
            env = failure_envelope(
                "batch_validation_failed", e.failed, "Batch rejected. Edits failed validation.", errors=e.errors
            )
            print(json.dumps(env, ensure_ascii=False))
        else:
            print(
                f"\n❌ Batch rejected. {len(e.errors)} edits failed validation:\n",
                file=sys.stderr,
            )
            for err in e.errors:
                print(err, file=sys.stderr)
                print("", file=sys.stderr)
            print(BATCH_RECOVERY_PROTOCOL, file=sys.stderr)
        sys.exit(1)

    is_partial = (stats.get("status") == "partial" or bool(stats.get("failed"))) and getattr(args, "partial", False)
    applied_count = stats.get("edits_applied", 0) + stats.get("actions_applied", 0)

    if is_partial and applied_count > 0:
        batch_failed = False
    elif getattr(args, "partial", False) and applied_count == 0 and len(changes) > 0:
        batch_failed = True
    else:
        batch_failed = stats["actions_skipped"] > 0 or stats["edits_skipped"] > 0

    output_path: "Path | None" = None
    if not batch_failed:
        output_path = args.output
        if not output_path:
            if re.search(r"(?:_|-|\.)(processed|redlined|redline|markup|marked)$", args.original.stem, re.IGNORECASE):
                output_path = args.original
            else:
                output_path = args.original.with_name(f"{args.original.stem}_redlined.docx")

    # Post-apply verification (text-file path only): the accepted view of the
    # applied document must read exactly as the supplied text. Structural
    # remnants a text replacement cannot remove (empty headings, table
    # skeletons) otherwise ship behind a success report whose clean_text
    # preview says something else (QA 2026-07-19 F-05). Verification runs
    # BEFORE anything reaches disk: on failure the requested output path must
    # not exist — automation that checks file existence would consume a wrong
    # document (QA 2026-07-19 ADEU-QA-003). The failed result is written to a
    # clearly-marked `.unverified.docx` sibling for inspection instead.
    verification_error = None
    unverified_path = None
    if verify_against is not None and not batch_failed:
        verified, divergence = verify_clean_text(engine.doc, verify_against)

        if not verified:
            assert output_path is not None
            unverified_path = output_path.with_name(f"{output_path.stem}.unverified.docx")
            verification_error = (
                f"{divergence} Nothing was written to '{output_path}'; a diagnostic copy was "
                f"kept at '{unverified_path}' — it is NOT the requested document."
            )
            stats["verified"] = False
            stats["verification_error"] = verification_error

            # Post-apply verification failed: no output was written to the requested destination.
            # Re-mark stats and edit reports so they accurately reflect 0 applied edits/actions.
            stats["edits_skipped"] = stats.get("edits_applied", 0) + stats.get("edits_skipped", 0)
            stats["edits_applied"] = 0
            stats["actions_skipped"] = stats.get("actions_applied", 0) + stats.get("actions_skipped", 0)
            stats["actions_applied"] = 0

            if stats.get("edits"):
                for report in stats["edits"]:
                    report["status"] = "failed"
                    report["error"] = "Not applied: post-apply verification failed."
                    report["critic_markup"] = None
                    report["clean_text"] = None
        else:
            stats["verified"] = True

    if not batch_failed:
        assert output_path is not None
        if verification_error is not None:
            assert unverified_path is not None
            _write_output_or_exit(unverified_path, engine.save_to_stream().getvalue())
        else:
            _write_output_or_exit(output_path, engine.save_to_stream().getvalue())

    # Exit status is authoritative, but output_path must never point at a
    # file that does not represent success (ADEU-QA-003).
    stats["output_path"] = str(output_path) if output_path and verification_error is None else None
    if unverified_path is not None:
        stats["unverified_output_path"] = str(unverified_path)

    if getattr(args, "report", "standard") == "minimal":
        stats = shrink_batch_stats(stats)

    if args.json:
        print(json.dumps(stats, ensure_ascii=False))
    else:
        if batch_failed:
            print(
                "❌ Batch failed — no output was written. Fix the failed edits below and re-run.",
                file=sys.stderr,
            )
            print(BATCH_RECOVERY_PROTOCOL, file=sys.stderr)
        elif verification_error is not None:
            print(
                f"❌ Verification failed — no output was written to: {output_path}\n"
                f"   A diagnostic copy (NOT the requested document) was kept at: {unverified_path}",
                file=sys.stderr,
            )
        else:
            if is_partial:
                failed_items = stats.get("failed", [])
                total_c = len(changes)
                failed_cnt = (
                    len(failed_items)
                    if failed_items
                    else (stats.get("edits_skipped", 0) + stats.get("actions_skipped", 0))
                )
                print(
                    f"PARTIAL: applied {applied_count} of {total_c} changes. {failed_cnt} failed:",
                    file=sys.stderr,
                )
                for item in failed_items:
                    print(f"  - Change #{item['index'] + 1} Failed: {item['reason']}", file=sys.stderr)
            print(f"Batch complete. Saved to: {output_path}", file=sys.stderr)
            if stats.get("overrides_note"):
                # spec-gates §5. stderr, like the impersonation warning: it is
                # a note about how the batch ran, not part of the result.
                print(f"⚠️  {stats['overrides_note']}", file=sys.stderr)
            if stats.get("author_impersonation_warning"):
                print(f"⚠️  {stats['author_impersonation_warning']}", file=sys.stderr)

        occurrences = stats.get("occurrences_modified", 0)
        occ_text = f" ({occurrences} occurrences)" if occurrences > stats["edits_applied"] else ""
        already = stats.get("actions_already_resolved", 0)
        already_text = f", {already} already resolved (no effect)" if already else ""
        print(
            f"Actions: {stats['actions_applied']} applied, {stats['actions_skipped']} skipped{already_text}.\n"
            f"Edits: {stats['edits_applied']} applied{occ_text}, {stats['edits_skipped']} skipped.",
            file=sys.stderr,
        )

        _print_detailed_edit_reports(stats)

        if stats.get("skipped_details"):
            print("\n" + batch_details_header(stats["skipped_details"]), file=sys.stderr)
            for detail in stats["skipped_details"]:
                print(detail, file=sys.stderr)

    if verification_error is not None:
        if not args.json:
            print(f"\n❌ {verification_error}", file=sys.stderr)
        sys.exit(1)

    if (stats["actions_skipped"] > 0 or stats["edits_skipped"] > 0) and not (is_partial and applied_count > 0):
        sys.exit(1)


def handle_accept_all(args: argparse.Namespace):
    """
    Accepts all tracked changes and (by default) removes all comments,
    producing a finalized clean document. Mirrors the `accept_all_changes` MCP
    tool — including its default.

    The default DELIBERATELY differs from the library API
    (`accept_all_revisions(remove_comments=False)`): this command produces a
    distributable artifact, and shipping a counterparty a file that still
    carries internal review notes is the more expensive failure
    (QA_ISSUES_DISCOVERED #10). What
    BUG_comment_threading_anchoring_and_typography.md B2 correctly objected to
    was that the inversion was SILENT and unavoidable — `--no-remove-comments`
    now exists, `--help` states the default, and every deleted comment is
    reported by id and author.
    """
    _set_json_mode(args.json)
    _require_docx_output(args.output)
    engine = _open_redline_engine_or_exit(args.input)

    remove_comments = getattr(args, "remove_comments", True)
    stats = engine.accept_all_revisions(remove_comments=remove_comments)
    removed_comment_notes = list(engine.removed_comment_notes)

    output_path = args.output
    if not output_path:
        output_path = args.input.with_name(f"{args.input.stem}_clean{args.input.suffix}")

    _write_output_or_exit(output_path, engine.save_to_stream().getvalue())

    if args.json:
        stats = stats or {}
        result = {
            "status": "ok",
            "output_path": str(output_path),
            "accepted_insertions": stats.get("accepted_insertions", 0),
            "accepted_deletions": stats.get("accepted_deletions", 0),
            "accepted_formatting": stats.get("accepted_formatting", 0),
            "removed_comments": stats.get("removed_comments", 0),
            "removed_comment_details": removed_comment_notes,
        }
        print(json.dumps(result, ensure_ascii=False))
    else:
        print(f"✅ Accepted all changes. Saved to: {output_path}", file=sys.stderr)
        if removed_comment_notes:
            # Deleting somebody else's review note is never a footnote.
            print(
                "⚠️  Comments deleted: " + ", ".join(removed_comment_notes),
                file=sys.stderr,
            )


def handle_markup(args):
    """Handler for the 'markup' subcommand."""
    _set_json_mode(getattr(args, "json", False))
    if args.input.suffix.lower() == ".docx":
        text = _read_docx_text(args.input)
    else:
        text = _read_text_file(args.input)

    if not args.edits.exists():
        _cli_error("file_not_found", f"Edits file not found: {args.edits}")

    changes = _load_batch_from_json(args.edits)
    # markup renders the batch as two filtered subsets (text edits, row ops),
    # so a subset position is NOT the position the caller submitted. Keep each
    # item's batch index alongside it: that index is what every failure report
    # AND its human prose must name (QA: a row op failing at batch index 1 was
    # reported as 0; a text edit at batch index 1 was named "Edit 1").
    edit_items = [(i, c) for i, c in enumerate(changes) if isinstance(c, ModifyText)]
    row_items = [(i, c) for i, c in enumerate(changes) if isinstance(c, (InsertTableRow, DeleteTableRow))]
    edits = [c for _, c in edit_items]
    row_ops = [c for _, c in row_items]
    ignored = [c for c in changes if not isinstance(c, (ModifyText, InsertTableRow, DeleteTableRow))]

    if ignored:
        # Review actions (accept/reject/reply) act on existing change IDs and
        # have no textual rendering in a preview — say so rather than
        # dropping them silently (QA 2026-07-18 M1).
        type_counts: Dict[str, int] = {}
        for c in ignored:
            type_counts[c.type] = type_counts.get(c.type, 0) + 1
        summary = ", ".join(f"{count}× {name}" for name, count in sorted(type_counts.items()))
        print(
            f"⚠️  {len(ignored)} review action(s) ignored by markup ({summary}). "
            "markup previews text and table-row changes — run review actions through `adeu apply`.",
            file=sys.stderr,
        )

    if not edits and not row_ops:
        print("Warning: No renderable edits found in JSON file.", file=sys.stderr)

    # Same string-shape validation `apply` enforces. Without it, new_text
    # containing raw CriticMarkup tags ({++..++}, {>>..<<}) passes straight
    # into the rendered output, where a downstream CriticMarkup consumer would
    # parse user data as structural markup (QA L3).
    # Validated one edit at a time so `index_offset` can carry each edit's
    # BATCH position: numbering a filtered subset from 1 would name an edit the
    # caller never submitted there.
    shape_errors = [err for i, c in edit_items for err in validate_edit_strings([c], index_offset=i)]
    if shape_errors:
        _cli_error(
            "batch_validation_failed",
            f"{len(shape_errors)} edit(s) failed validation:\n" + "\n".join(shape_errors),
        )

    edit_reports: List[Dict[str, Any]] = []
    result = apply_edits_to_markdown(
        markdown_text=text,
        edits=edits,
        include_index=args.index,
        highlight_only=args.highlight,
        edit_reports=edit_reports,
        indices=[i for i, _ in edit_items],
    )

    # Structural row operations render into the same preview: deleted rows
    # wrapped in {--…--}, inserted rows as {++…++} lines beside their anchor.
    result = apply_structural_ops_to_markdown(result, row_ops, edit_reports, indices=[i for i, _ in row_items])

    failed = [r for r in edit_reports if r["status"] == "failed"]
    applied = [r for r in edit_reports if r["status"] == "applied"]

    stats_line = f"Stats: {len(applied)} applied, {len(failed)} failed" + (
        f", {len(ignored)} review actions ignored." if ignored else "."
    )

    if failed:
        # Mirror apply's transactional behavior: a preview of half the batch
        # is not a faithful preview (QA 2026-07-18 M1). Under --json the
        # error object on stdout is the whole story — the human diagnostics
        # stay off stderr, matching apply's JSON contract (QA 2026-07-19
        # v8 F-08).
        if _JSON_MODE:
            failed_tuples = [(r["index"], r.get("error", "")) for r in failed]
            err_list = [r["error"] for r in failed if r.get("error")]
            env = failure_envelope(
                "batch_validation_failed",
                failed_tuples,
                f"{len(failed)} edit(s) failed validation.",
                errors=err_list,
            )
            print(json.dumps(env, ensure_ascii=False))
        else:
            print(f"\n❌ {len(failed)} edit(s) failed — no markup was written:\n", file=sys.stderr)
            for r in failed:
                print(r["error"], file=sys.stderr)
                print("", file=sys.stderr)
            print(stats_line, file=sys.stderr)
            print(BATCH_RECOVERY_PROTOCOL, file=sys.stderr)
        sys.exit(1)

    # `-o -` streams the CriticMarkup to stdout (QA 2026-07-19 v8 F-05);
    # under --json the payload travels inside the JSON object instead, so
    # stdout stays a single machine-readable document.
    to_stdout = _is_stdout_path(args.output)
    output_path = args.output
    if not output_path:
        output_path = args.input.with_suffix(".md")
        if args.input.suffix.lower() == ".md":
            output_path = args.input.with_name(f"{args.input.stem}_markup.md")

    if not to_stdout:
        # markup's output is CriticMarkup text: it may never replace the DOCX
        # input or the JSON edits batch. In-place output
        # over a MARKDOWN input stays allowed — text-to-text preview in place is
        # an intentional workflow.
        protected = [(args.edits, "JSON edits file")]
        if args.input.suffix.lower() == ".docx":
            protected.append((args.input, "input DOCX"))
        _guard_text_output_path(output_path, protected, payload="CriticMarkup text")

        _write_output_or_exit(output_path, result)

    if _JSON_MODE:
        json_result = {
            "status": "ok",
            "output_path": "-" if to_stdout else str(output_path),
            "applied": len(applied),
            "failed": 0,
            "ignored_actions": len(ignored),
        }
        if to_stdout:
            json_result["content"] = result
        print(json.dumps(json_result, ensure_ascii=False))
        # --json promises machine-clean streams: no decorative success/stats
        # lines on stderr (QA 2026-07-19 v8 F-08).
        return
    if to_stdout:
        print(result)
        print(stats_line, file=sys.stderr)
        return
    print(f"✅ Saved CriticMarkup to {output_path}", file=sys.stderr)
    print(stats_line, file=sys.stderr)


def handle_sanitize(args: argparse.Namespace):
    from adeu.redline.engine import describe_illegal_control_chars

    author_ctrl = describe_illegal_control_chars(args.author or "")
    if author_ctrl:
        print(
            f"❌ --author contains control character(s) ({author_ctrl}) that cannot be "
            "stored in a DOCX. Remove them and re-run.",
            file=sys.stderr,
        )
        sys.exit(2)

    _require_docx_output(args.output)

    # Contradictory option combinations are usage errors, never silent
    # preferences (QA 2026-07-19 F-07/F-08).
    if args.keep_markup and args.accept_all:
        print(
            "❌ --keep-markup and --accept-all are mutually exclusive: --keep-markup preserves "
            "tracked changes and comments, --accept-all resolves them into the text. "
            "Pass exactly one of them.",
            file=sys.stderr,
        )
        sys.exit(2)
    if args.output and args.outdir:
        print(
            "❌ -o/--output and --outdir are mutually exclusive: -o names a single output file, "
            "--outdir selects batch mode. Pass exactly one of them.",
            file=sys.stderr,
        )
        sys.exit(2)

    input_files: List[Path] = args.input
    is_batch = len(input_files) > 1 or args.outdir

    if not is_batch and args.baseline and len(input_files) > 1:
        print("❌ --baseline only works with a single input file.", file=sys.stderr)
        sys.exit(2)

    if not is_batch and len(input_files) == 1:
        # Single file mode
        input_path = input_files[0]
        # Missing/invalid inputs are operational failures: exit 1 through the
        # same path every other subcommand uses, never argparse's exit 2
        # (QA 2026-07-19 v8 F-09).
        _require_input_file(input_path)

        output_path = args.output
        if not output_path:
            output_path = input_path.parent / f"{input_path.stem}_sanitized{input_path.suffix}"

        if args.report_file and not _is_stdout_path(args.report_file):
            # The report is text: it may never land on the input DOCX or
            # the sanitized output path.
            _guard_text_output_path(
                args.report_file,
                [(input_path, "input DOCX"), (output_path, "sanitized output")],
                payload="the sanitize report",
            )

        try:
            result = sanitize_docx(
                input_path=str(input_path),
                output_path=str(output_path),
                keep_markup=args.keep_markup,
                baseline_path=str(args.baseline) if args.baseline else None,
                author=args.author,
                accept_all=args.accept_all,
                allow_low_similarity_baseline=args.allow_low_similarity_baseline,
            )
            if args.report or args.report_file:
                if args.report:
                    print(result.report_text, file=sys.stderr)
                if args.report_file:
                    _write_report_file(args.report_file, result.report_text)

            print(f"✅ Sanitized → {output_path}", file=sys.stderr)

        except SanitizeError as e:
            # Block reason goes to stderr BEFORE the report write: if the
            # report path turns out unwritable, _write_report_file exits the
            # process and the reason would otherwise be lost.
            print(str(e), file=sys.stderr)
            if args.report_file:
                _write_report_file(args.report_file, str(e))
            sys.exit(1)
        except FileNotFoundError as e:
            _cli_error("file_not_found", str(e))
        except Exception as e:
            if "bad zip signature" in str(e) or "not a zip file" in str(e).lower() or "not a valid DOCX file" in str(e):
                _handle_docx_error_and_exit(input_path.name, e)
            # Runtime failures follow the operational contract: exit 1
            # (argument/usage errors exit 2 — QA 2026-07-19 v8 F-09).
            _cli_error("invalid_input", f"Error: {e}")
    else:
        # Batch mode
        outdir = args.outdir
        if not outdir:
            print("❌ Batch mode requires --outdir.", file=sys.stderr)
            sys.exit(2)

        # Destination collision check BEFORE any processing: two inputs with
        # the same basename would silently overwrite each other in --outdir
        # while the summary counts both as successes (QA 2026-07-18 H2).
        dest_map: Dict[str, List[Path]] = {}
        for input_path in input_files:
            dest_map.setdefault(input_path.name, []).append(input_path)
        collisions = {name: paths for name, paths in dest_map.items() if len(paths) > 1}
        if collisions:
            print(
                "❌ Output filename collision — refusing to overwrite results silently:",
                file=sys.stderr,
            )
            for name, paths in collisions.items():
                sources = ", ".join(str(p) for p in paths)
                print(f"   {outdir / name}  would collide from: {sources}", file=sys.stderr)
            print(
                "   Rename the inputs, run them in separate batches, or use distinct --outdir targets.",
                file=sys.stderr,
            )
            sys.exit(2)

        if args.report_file and not _is_stdout_path(args.report_file):
            # Same text-report guard as single-file mode, across every batch
            # input and every computed destination.
            batch_protected = [(p, "input DOCX") for p in input_files]
            batch_protected.extend((outdir / p.name, "sanitized output") for p in input_files)
            _guard_text_output_path(args.report_file, batch_protected, payload="the sanitize report")

        outdir.mkdir(parents=True, exist_ok=True)

        # The batch is all-or-nothing: every output is
        # sanitized into a staging file first; the staged files move into
        # place only when EVERY input succeeded. A blocked or failed input
        # means no outputs at all — automation never has to clean up a
        # partial result set. The staging files themselves are output
        # artifacts too: the finally-sweep below guarantees none survive a
        # failed batch, whatever the exit path (QA 2026-07-19 v8 F-02).
        all_reports: list[SanitizeResult | SanitizeError] = []
        staged: List[tuple[Path, Path]] = []
        blocked = 0
        succeeded = 0

        try:
            for input_path in input_files:
                if not input_path.exists():
                    print(f"❌ File not found: {input_path}", file=sys.stderr)
                    blocked += 1
                    continue

                output_path = outdir / input_path.name
                staging_path = outdir / f".{input_path.name}.staging.tmp"

                # Resolve baseline for batch mode
                baseline = None
                if args.baseline:
                    if args.baseline.is_dir():
                        baseline = str(args.baseline / input_path.name)
                    else:
                        baseline = str(args.baseline)

                try:
                    result = sanitize_docx(
                        input_path=str(input_path),
                        output_path=str(staging_path),
                        keep_markup=args.keep_markup,
                        baseline_path=baseline,
                        author=args.author,
                        accept_all=args.accept_all,
                        allow_low_similarity_baseline=args.allow_low_similarity_baseline,
                    )
                    result.output_path = str(output_path)
                    staged.append((staging_path, output_path))
                    all_reports.append(result)
                    succeeded += 1
                    status = "clean"
                    if result.warnings:
                        status = f"clean ({len(result.warnings)} warning{'s' if len(result.warnings) > 1 else ''})"
                    print(f"  ✓ {input_path.name:<30} — {status}", file=sys.stderr)

                except SanitizeError as e:
                    blocked += 1
                    print(f"  ✗ {input_path.name:<30} — BLOCKED", file=sys.stderr)
                    all_reports.append(e)

                except Exception as e:
                    # An invalid input blocks the batch like any other failure;
                    # it must NOT exit the process here — an early exit skips
                    # the staged-file cleanup and leaves document content
                    # behind as .staging.tmp files (QA 2026-07-19 v8 F-02).
                    blocked += 1
                    if (
                        "bad zip signature" in str(e)
                        or "not a zip file" in str(e).lower()
                        or "not a valid DOCX file" in str(e)
                    ):
                        print(
                            f"  ✗ {input_path.name:<30} — ERROR: not a valid DOCX file (bad zip signature)",
                            file=sys.stderr,
                        )
                    else:
                        print(f"  ✗ {input_path.name:<30} — ERROR: {e}", file=sys.stderr)

            if blocked == 0:
                for staging_path, output_path in staged:
                    try:
                        os.replace(staging_path, output_path)
                    except OSError as e:
                        _cli_error("write_failed", f"Could not write output file '{output_path}': {e.strerror or e}")
        finally:
            # Failed batches promise "NO outputs are written": sweep every
            # staging file that was not committed, on every exit path
            # (including _cli_error's SystemExit).
            for staging_path, _ in staged:
                try:
                    if staging_path.exists():
                        staging_path.unlink()
                except OSError:
                    pass

        # Batch summary
        total = succeeded + blocked
        summary = f"\nBatch Summary: {total} documents processed, {succeeded} succeeded, {blocked} blocked"
        if blocked > 0:
            summary += "\nBatch failed — no outputs were written (the batch is all-or-nothing)."
        print(summary, file=sys.stderr)

        # Write reports
        if args.report or args.report_file:
            full_report = []
            for r in all_reports:
                if isinstance(r, SanitizeError):
                    full_report.append(str(r))
                else:
                    full_report.append(r.report_text)
                full_report.append("")

            full_report.append(summary)
            report_text = "\n".join(full_report)

            if args.report:
                print(report_text, file=sys.stderr)
            if args.report_file:
                _write_report_file(args.report_file, report_text)

        if blocked > 0:
            sys.exit(1)


def main():
    """CLI entry point: run the parser/dispatcher with Unix pipe manners.

    A downstream consumer closing the pipe early (`adeu extract doc.docx |
    head`) is normal shell behavior, not an application error. Python
    surfaces it as BrokenPipeError from any print; without handling it, the
    CLI dumps a traceback and pytest-style noise into the terminal
    (QA 2026-07-19 ADEU-QA-006). Exit quietly with the platform-conventional
    128+SIGPIPE status instead, and point stdout at devnull first so the
    interpreter's shutdown flush cannot raise a second BrokenPipeError.
    """
    try:
        _main_impl()
    except BrokenPipeError:
        import os

        devnull = os.open(os.devnull, os.O_WRONLY)
        for stream in (sys.stdout, sys.stderr):
            try:
                os.dup2(devnull, stream.fileno())
            except Exception:
                # Wrapped/captured streams without a real fd (tests, hosts)
                # have no shutdown-flush problem to begin with.
                pass
        sys.exit(128 + 13)


def _main_impl():
    # Must run before anything prints and before structlog captures stderr:
    # forces deterministic UTF-8 output and picks emoji-vs-ASCII glyphs.
    configure_cli_streams()

    _version, _sha, _ = get_build_info()
    _ver_str = f"{_version}+{_sha}" if _sha and _sha != "unknown" else _version
    parser = argparse.ArgumentParser(
        prog="adeu",
        description=f"Adeu: Agentic DOCX Redlining Engine (version {_ver_str})",
        epilog=(
            "Track Changes for the LLM era -- LLMs speak Markdown; reviewers speak Track Changes.\n"
            "Built and maintained by the team at Adeu (https://adeu.ai).\n"
            "Docs, MCP server & agent skills: https://github.com/dealfluence/adeu"
        ),
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument("-v", "--version", action="version", version=f"%(prog)s {_ver_str}")
    parser.add_argument("--debug", action="store_true", help="Enable debug logging")
    subparsers = parser.add_subparsers(dest="command", required=True, help="Subcommands")

    live_help_prefix = "Windows-only: " if sys.platform != "win32" else ""

    p_extract = subparsers.add_parser("extract", help="Extract raw text from a DOCX file")
    p_extract.add_argument("input", type=Path, nargs="?", help="Input DOCX file (omit if --live)")
    p_extract.add_argument(
        "--live",
        action="store_true",
        help=f"{live_help_prefix}Extract text from live active Word document",
    )
    p_extract.add_argument(
        "-o",
        "--output",
        type=Path,
        help="Output file ('-' or omitted: stdout; defaults --page to 'all' in full mode when omitted)",
    )
    p_extract.add_argument(
        "--force",
        action="store_true",
        help="Override response budget limit and return full document text even if oversized.",
    )
    p_extract.add_argument(
        "--clean-view",
        action="store_true",
        help="If specified, returns the 'Accepted' text without track changes and comments.",
    )
    p_extract.add_argument(
        "--mode",
        type=str,
        choices=["full", "outline", "appendix", "changes", "fields"],
        default="full",
        help=(
            "Extraction mode: 'full' for body text, 'outline' for headings, "
            "'appendix' for defined terms, 'changes' for tracked change ledger, "
            "'fields' for the content-control ledger."
        ),
    )
    p_extract.add_argument(
        "--changes-author",
        type=str,
        default=None,
        help="For mode='changes' only: filter tracked changes ledger by author name.",
    )
    p_extract.add_argument(
        "--changes-offset",
        type=int,
        default=0,
        help="For mode='changes' only: entry offset for paginating tracked changes ledger.",
    )
    p_extract.add_argument(
        "--fields-offset",
        type=int,
        default=0,
        help="For mode='fields' only: entry offset for paginating the content-control ledger.",
    )
    p_extract.add_argument(
        "--page",
        type=str,
        default=None,
        help=(
            "Page number (1-indexed) for 'full' and 'appendix' modes (defaults to 1 on stdout and 'all' "
            "when writing to -o <file>), or 'all' to emit the entire document in one output (mode 'full' "
            "and search). A single page of a multi-page document cannot round-trip into `adeu apply`/`adeu diff`. "
            "Note: pages are synthetic, length-based content chunks sized for LLM consumption — they do "
            "NOT correspond to printed Word pages or explicit page breaks."
        ),
    )
    p_extract.add_argument("--search-query", type=str, help="The substring or regex pattern to search for.")
    p_extract.add_argument(
        "--search-regex",
        action="store_true",
        help="Set to true to interpret search_query as a regular expression.",
    )
    p_extract.add_argument(
        "--search-case-insensitive",
        action="store_true",
        help="Perform case-insensitive matching.",
    )
    p_extract.add_argument(
        "--max-matches",
        type=int,
        default=20,
        help="Maximum number of search matches to return (default 20).",
    )
    p_extract.add_argument(
        "--match-offset",
        type=int,
        default=0,
        help="0-based match offset to start search results from for pagination (default 0).",
    )
    p_extract.add_argument(
        "--full-paragraph",
        action="store_true",
        help="Return full paragraph for search matches instead of clamping snippets to ±120 chars.",
    )

    def _outline_level(value: str) -> int:
        level = int(value)
        if not 1 <= level <= 6:
            raise argparse.ArgumentTypeError(f"must be between 1 and 6 (got {value})")
        return level

    p_extract.add_argument(
        "--outline-max-level",
        type=_outline_level,
        default=2,
        help="For mode='outline' only: maximum heading depth to show (1-6).",
    )
    p_extract.add_argument(
        "--outline-verbose",
        action="store_true",
        help="For mode='outline' only: include heading metadata.",
    )
    p_extract.add_argument(
        "--json",
        action="store_true",
        help="Emit the extraction result as a machine-readable JSON object on stdout.",
    )
    p_extract.add_argument(
        "--no-chrome",
        action="store_true",
        help="Strip navigation prose, banners, footers, and appendix pointers from extract output.",
    )
    p_extract.set_defaults(func=handle_extract)

    p_init = subparsers.add_parser("init", help="Auto-configure Adeu for Claude Desktop")
    p_init.add_argument(
        "--local",
        action="store_true",
        help="Configure to run from current source (for dev/testing)",
    )
    p_init.add_argument(
        "--scope",
        choices=["all", "docx"],
        default="all",
        help="Limit exposed tools to local manipulation ('docx') or everything ('all').",
    )
    p_init.set_defaults(func=handle_init)

    default_author = _default_author()

    p_diff = subparsers.add_parser("diff", help="Compare two files (DOCX vs DOCX/Text)")
    p_diff.add_argument("original", type=Path, help="Original DOCX")
    p_diff.add_argument("modified", type=Path, help="Modified DOCX or Text file")
    p_diff.add_argument(
        "-o",
        "--output",
        type=Path,
        help="Output file path (if ending in .docx without --json, writes a redlined DOCX; default: stdout)",
    )
    p_diff.add_argument(
        "--author",
        default=None,
        help=f"Author name when saving a redlined .docx via -o (default: '{default_author}')",
    )
    p_diff.add_argument("--json", action="store_true", help="Output raw JSON edits")
    p_diff.add_argument(
        "--compare-clean",
        action=argparse.BooleanOptionalAction,
        default=True,
        help=(
            "Compare clean/accepted views of documents instead of raw views "
            "including existing track changes/markup (default: True)"
        ),
    )
    p_diff.set_defaults(func=handle_diff)

    p_apply = subparsers.add_parser(
        "apply",
        help="Apply edits to a DOCX",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=(
            "changes file format\n"
            "  Detected by content: a JSON array is a structured edit batch; anything\n"
            "  else is treated as the document's full modified text (extract with\n"
            "  --clean-view --page all, edit, apply).\n\n" + _CHANGE_TYPE_REFERENCE + "\n\n"
            "  'modify' options:\n"
            "    match_mode — strict (default: exactly one occurrence must match),\n"
            "                 first (edit the first occurrence), all (edit every occurrence)\n"
            "    regex      — treat target_text as a regular expression\n"
            "    comment    — attach a Word comment to the change\n"
        ),
    )
    p_apply.add_argument("original", type=Path, nargs="?", help="Original DOCX (omit if --live)")
    p_apply.add_argument("changes", type=Path, nargs="?", help="JSON edits file OR Modified Text file")
    p_apply.add_argument(
        "--live",
        action="store_true",
        help=f"{live_help_prefix}Apply edits to live active Word document",
    )
    p_apply.add_argument(
        "--manual",
        action="store_true",
        help=(
            "Apply changes as manual inline formatting (strikethrough deletions and "
            "bold underlined red #C00000 insertions) instead of Word Track Changes"
        ),
    )
    p_apply.add_argument(
        "--commented-change-granularity",
        choices=list(COMMENTED_CHANGE_GRANULARITIES),
        default="atomic",
        help=(
            "How a modify edit carrying a comment is tracked: 'atomic' (default: one single "
            "replacement wrapping the whole edit) or 'word' (word-level fragments wrapped by "
            "one spanning Word comment)."
        ),
    )
    p_apply.add_argument("-o", "--output", type=Path, help="Output DOCX path")
    p_apply.add_argument(
        "--author",
        type=str,
        default=default_author,
        help=(
            f"Author name for Track Changes (default: '{default_author}'). Defaults to the "
            "ADEU_AUTHOR environment variable, then the OS username; machine accounts like "
            "'root' fall back to 'Adeu AI'."
        ),
    )
    p_apply.add_argument(
        "--allow-major-deletions",
        action="store_true",
        help=(
            "Text-file apply only: allow the supplied text to be far shorter than the "
            "document's clean text. Without this flag such an apply is refused, because a truncated "
            "input (e.g. a single page of a paginated extract) would silently delete everything "
            "it does not contain. The guard arms at 50%% deletion for documents of 2,000+ "
            "characters, and at 75%% deletion below that — so halving a small draft stays a "
            "one-command workflow. This flag never overrides the separate 'page N of M' guard: "
            "a paginated partial extract is refused outright — re-extract with --page all."
        ),
    )
    p_apply.add_argument(
        "--report",
        choices=["minimal", "standard"],
        default="standard",
        help="Report detail level for batch output (default: standard).",
    )
    salvage_group = p_apply.add_mutually_exclusive_group()
    salvage_group.add_argument(
        "--partial",
        action="store_true",
        help="Apply valid edits even if some fail (salvage partial batch).",
    )
    salvage_group.add_argument(
        "--atomic",
        action="store_true",
        help="Reject whole batch if any edit fails (default).",
    )
    p_apply.add_argument(
        "--terse-errors",
        action="store_true",
        help="Reduce ambiguity examples (2 max, ±25 chars context) and listed stale IDs (8 max) in error payloads.",
    )
    # CC-4 write-gate overrides (spec-gates.md §1). Three separate flags, not
    # one --force: they license different things, and a single flag would make
    # a caller who wanted one silently accept all three.
    p_apply.add_argument(
        "--ignore-control-locks",
        action="store_true",
        help="Apply edits even inside content-locked or grouped content controls (Word refuses these).",
    )
    p_apply.add_argument(
        "--ignore-document-protection",
        action="store_true",
        help="Apply changes even when the document carries enforced editing protection.",
    )
    p_apply.add_argument(
        "--allow-untracked-writes",
        action="store_true",
        help=(
            "Permit writes Word records WITHOUT tracked changes (fill-in-forms-protected documents only). "
            "Concedes Adeu's always-tracked guarantee; every such write is flagged in the report."
        ),
    )
    p_apply.add_argument(
        "--json",
        action="store_true",
        help="Emit the batch result stats as machine-readable JSON on stdout, suppressing human-readable logs.",
    )
    p_apply.set_defaults(func=handle_apply)

    p_accept = subparsers.add_parser(
        "accept-all",
        help="Accept all tracked changes and remove all comments (finalize a document)",
    )
    p_accept.add_argument("input", type=Path, help="Input DOCX file")
    p_accept.add_argument(
        "-o",
        "--output",
        type=Path,
        help="Output DOCX path (default: <input>_clean.docx)",
    )
    p_accept.add_argument(
        "--remove-comments",
        action=argparse.BooleanOptionalAction,
        default=True,
        help=(
            "Also delete every comment (DEFAULT: enabled). This command produces a "
            "distributable clean document, and comments are internal review notes that must "
            "not travel to a counterparty. Use --no-remove-comments to accept the tracked "
            "changes while KEEPING the comments. Either way, a comment whose anchored text an "
            "accepted deletion consumes is removed (Word does the same) and every deleted "
            "comment is reported by id and author."
        ),
    )
    p_accept.add_argument(
        "--json",
        action="store_true",
        help=(
            "Emit a machine-readable JSON result on stdout. The accepted_* counts are "
            "REVISION MARKS (the same unit sanitize reports), not user-level edits: Word "
            "splits one revision into several marks when formatting changes mid-revision, "
            "so one typed sentence can count as more than one insertion."
        ),
    )
    p_accept.set_defaults(func=handle_accept_all)

    p_markup = subparsers.add_parser(
        "markup",
        help="Apply edits to a document and output as CriticMarkup Markdown",
    )
    p_markup.add_argument("input", type=Path, help="Input DOCX or Markdown file")
    p_markup.add_argument("edits", type=Path, help="JSON file containing edits")
    p_markup.add_argument(
        "-o",
        "--output",
        type=Path,
        help="Output Markdown path (default: input.md; '-' streams the CriticMarkup to stdout)",
    )
    p_markup.add_argument(
        "-i",
        "--index",
        action="store_true",
        help="Include edit indices [Edit:N] in the output",
    )
    p_markup.add_argument(
        "--highlight",
        action="store_true",
        help="Highlight-only mode: mark targets with {==...==} without applying changes",
    )
    p_markup.add_argument(
        "--json",
        action="store_true",
        help="Emit the result (output path, applied/failed counts) as machine-readable JSON on stdout.",
    )
    p_markup.set_defaults(func=handle_markup)

    p_sanitize = subparsers.add_parser(
        "sanitize",
        help="Strip metadata and sensitive information from a DOCX file",
    )
    p_sanitize.add_argument("input", type=Path, nargs="+", help="Input DOCX file(s)")
    p_sanitize.add_argument("-o", "--output", type=Path, help="Output DOCX path (single file mode)")
    p_sanitize.add_argument(
        "--outdir",
        type=Path,
        help=(
            "Output directory (batch mode). The batch is all-or-nothing: if any input is "
            "blocked or fails, NO outputs are written."
        ),
    )
    p_sanitize.add_argument(
        "--keep-markup",
        action="store_true",
        help="Keep existing track changes and open comments; strip everything else",
    )
    p_sanitize.add_argument(
        "--baseline",
        type=Path,
        help="Baseline document for delta recomputation",
    )
    p_sanitize.add_argument(
        "--allow-low-similarity-baseline",
        action="store_true",
        help=(
            "Proceed even when the baseline shares less than half of its content with the "
            "input document. Without this flag such a mismatch is blocked (exit 1, no output "
            "written), because it almost always means the wrong --baseline file was selected — "
            "and proceeding would replace the document's content with the baseline's."
        ),
    )
    p_sanitize.add_argument(
        "--author",
        type=str,
        help="Replace all author names with this value",
    )
    p_sanitize.add_argument(
        "--accept-all",
        action="store_true",
        help="Accept all unresolved track changes (full sanitize only)",
    )
    p_sanitize.add_argument(
        "--report",
        action="store_true",
        help="Print sanitization report to stderr",
    )
    p_sanitize.add_argument(
        "--report-file",
        type=Path,
        help="Write report to file",
    )
    p_sanitize.set_defaults(func=handle_sanitize)

    p_serve = subparsers.add_parser("serve", help="Run JSON-lines daemon for persistent document caching")

    def handle_serve(serve_args: argparse.Namespace):
        from adeu.serve import run_serve

        sys.exit(run_serve())

    p_serve.set_defaults(func=handle_serve)

    # `adeu help` / `adeu help <command>` — the shell convention alongside
    # -h/--help (QA 2026-07-19 v8 F-13).
    p_help = subparsers.add_parser("help", help="Show help for adeu or a subcommand")
    p_help.add_argument("topic", nargs="?", help="Subcommand to show help for")

    def handle_help(help_args: argparse.Namespace):
        topic = getattr(help_args, "topic", None)
        target = subparsers.choices.get(topic) if topic else None
        if topic and target is None:
            parser.error(f"unknown command '{topic}' (available: {', '.join(sorted(subparsers.choices))})")
        (target or parser).print_help()

    p_help.set_defaults(func=handle_help)

    # Accept --debug in either position (`adeu --debug extract` and
    # `adeu extract --debug`, QA 2026-07-19 v8 F-13). SUPPRESS keeps the
    # subcommand-level flag from clobbering the global one when absent.
    for sub in subparsers.choices.values():
        sub.add_argument("--debug", action="store_true", default=argparse.SUPPRESS, help=argparse.SUPPRESS)

    args, unknown_args = parser.parse_known_args()
    if unknown_args:
        # Route the error through the invoked subcommand's parser so the
        # usage hint matches the command actually run — argparse's default
        # reports these against the top-level parser (QA 2026-07-16 run 2, F2).
        invoked = subparsers.choices.get(getattr(args, "command", None) or "")
        (invoked or parser).error(f"unrecognized arguments: {' '.join(unknown_args)}")

    import logging

    import structlog

    log_level = logging.DEBUG if args.debug else logging.WARNING
    # stdout is reserved for document data / JSON results; all logging must
    # stay on stderr so `adeu extract doc.docx > out.md` stays clean. The
    # dynamic proxy (not sys.stderr itself) keeps this global config valid
    # even if the stderr object is replaced or closed after configure time.
    structlog.configure(
        wrapper_class=structlog.make_filtering_bound_logger(log_level),
        logger_factory=structlog.PrintLoggerFactory(file=dynamic_stderr),  # type: ignore[arg-type]
    )

    _set_json_mode(bool(getattr(args, "json", False)))
    args.func(args)


if __name__ == "__main__":
    main()
