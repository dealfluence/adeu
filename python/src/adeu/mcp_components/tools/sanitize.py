import asyncio
import time
from pathlib import Path
from typing import Annotated, Optional

from fastmcp import Context
from fastmcp.exceptions import ToolError
from fastmcp.tools import tool

from adeu import path_policy
from adeu.mcp_components.shared import add_timing_if_debug, model_only_meta


@tool(
    description=(
        "Sanitizes a DOCX file by stripping dangerous metadata (rsids, author names, "
        "template paths, DMS metadata, hidden text, orphaned content) and producing "
        "an audit report of everything removed. Use this before sending documents to "
        "external parties. Supports three modes: full scrub (for signing/closing), "
        "keep-markup (preserves your track changes and open comments), or baseline "
        "(recomputes your delta against the original document)."
    ),
    annotations={"destructiveHint": True},
    meta=model_only_meta(),
)
async def sanitize_docx(
    file_path: Annotated[str, "Absolute path to the DOCX file to sanitize."],
    ctx: Context,
    output_path: Annotated[
        Optional[str],
        "Output path for the sanitized file. Defaults to <stem>_sanitized.docx.",
    ] = None,
    keep_markup: Annotated[
        bool,
        "Keep existing track changes and open comments. Strips resolved comments and all metadata. "
        "Use this when sending a redline to counterparty.",
    ] = False,
    baseline_path: Annotated[
        Optional[str],
        "Path to the original/baseline document. When provided, the tool recomputes your changes "
        "as a clean delta against this baseline. Use when Track Changes was off, or to collapse "
        "multiple rounds of markup into a single clean redline.",
    ] = None,
    author: Annotated[
        Optional[str],
        "Replace all author names on track changes and comments with this value. "
        "Used with keep_markup or baseline_path.",
    ] = None,
    accept_all: Annotated[
        bool,
        "Accept all unresolved track changes (full sanitize mode only). "
        "Required if the document contains unresolved changes. "
        "The report will list every change that was auto-accepted.",
    ] = False,
    allow_low_similarity_baseline: Annotated[
        bool,
        "Baseline mode only: proceed even when the baseline shares less than half of its content "
        "with the working document. Without this, such a mismatch is blocked because it almost "
        "always means the wrong baseline file was selected — proceeding would replace the "
        "document's content with the baseline's.",
    ] = False,
    reasoning: Annotated[
        Optional[str],
        "Why do I need to sanitize this document? State this reason before any other parameter.",
    ] = "",
) -> dict:
    start_time = time.perf_counter()
    del reasoning  # reason-first UX; not used by the tool.
    from adeu.sanitize.core import SanitizeError
    from adeu.sanitize.core import sanitize_docx as _sanitize

    await ctx.info(
        f"Sanitizing document: {Path(file_path).name}",
        extra={
            "file_path": file_path,
            "keep_markup": keep_markup,
            "baseline_path": baseline_path,
            "author": author,
            "accept_all": accept_all,
        },
    )

    try:
        folders = path_policy.get_allowed_directories()
        source = path_policy.resolved_input_path(file_path, folders=folders)
        if folders.enabled and baseline_path is not None:
            baseline_path = str(folders.check(baseline_path))
        target = source.with_name(f"{source.stem}_sanitized{source.suffix}") if output_path is None else output_path
        output_path = str(path_policy.checked_output_path(target, source, folders=folders))
        if not source.exists():
            raise FileNotFoundError(f"File not found: {file_path}")
        if baseline_path is not None:
            baseline = path_policy.resolved_input_path(baseline_path, folders=folders)
            if not baseline.exists():
                raise FileNotFoundError(f"Baseline file not found: {baseline_path}")
            baseline_path = str(baseline)
        # Wrap the heavy synchronous sanitize operation in a thread to avoid blocking the MCP event loop
        result = await asyncio.to_thread(
            _sanitize,
            str(source),
            output_path=output_path,
            keep_markup=keep_markup,
            baseline_path=baseline_path,
            author=author,
            accept_all=accept_all,
            allow_low_similarity_baseline=allow_low_similarity_baseline,
        )

        await ctx.info(
            "Sanitization complete",
            extra={
                "output_path": result.output_path,
                "status": result.status,
                "tracked_changes_found": result.tracked_changes_found,
                "comments_removed": result.comments_removed,
            },
        )

        res = {
            "output_path": result.output_path,
            "status": result.status,
            "tracked_changes_found": result.tracked_changes_found,
            "tracked_changes_accepted": result.tracked_changes_accepted,
            "comments_removed": result.comments_removed,
            "comments_kept": result.comments_kept,
            "metadata_stripped": result.metadata_stripped,
            "warnings": result.warnings,
            "report_text": result.report_text,
        }
        return add_timing_if_debug(start_time, res)

    except path_policy.FolderAccessError as e:
        raise ToolError(str(e)) from None
    except SanitizeError as e:
        await ctx.warning(
            "Sanitization blocked",
            extra={"reason": str(e)},
        )
        # A refused-but-well-understood operation travels on the SAME channel
        # as a rejected batch: a normal payload describing the refusal, never
        # a protocol error. Orchestrators branching on the MCP error flag get
        # one consistent behavior for both refusals (QA round 3, finding 3.1).
        return {
            "status": "blocked",
            "report_text": str(e),
        }

    except Exception as e:
        await ctx.error(
            "Sanitization failed",
            extra={"error": str(e)},
        )
        raise ToolError(f"Error sanitizing document: {str(e)}") from e
