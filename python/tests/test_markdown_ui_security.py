"""Hardening of the ui://adeu/markdown-ui MCP App against document-borne XSS.

The viewer renders read_docx Markdown, i.e. text taken from a .docx. It used to
assign `marked.parse(markdown)` straight to innerHTML, so a document containing
`<img src=x onerror=...>` ran script inside the app frame, where it could reach
the host's tools/call bridge.

The browser-level behaviour (payloads in, DOM out) is exercised by
node/packages/mcp-server/src/markdown-ui-xss.test.ts, which loads THIS
package's template and marked asset in jsdom as well as the node server's.
These tests pin the Python side: what the server actually serves, that the
template has not drifted from the node copy, and which tools an app may call.
"""

import asyncio
import re
from pathlib import Path

import pytest

ADEU_DIR = Path(__file__).resolve().parents[1] / "src" / "adeu"
NODE_TEMPLATE = (
    Path(__file__).resolve().parents[2] / "node" / "packages" / "mcp-server" / "src" / "templates" / "markdown_ui.html"
)


def _with_client(action):
    from fastmcp import Client

    from adeu.server import mcp

    async def _run():
        async with Client(mcp) as client:
            return await action(client)

    return asyncio.run(_run())


def _meta(obj) -> dict:
    return getattr(obj, "meta", None) or getattr(obj, "_meta", None) or {}


def _served_html() -> str:
    from adeu.mcp_components.shared import MARKDOWN_UI_URI

    contents = _with_client(lambda client: client.read_resource(MARKDOWN_UI_URI))
    return contents[0].text


def test_served_viewer_renders_through_the_sanitising_renderer():
    html = _served_html()
    assert '<script id="adeu-safe-markdown">' in html
    assert "window.AdeuMarkdown.render(rawMarkdownText, appDiv)" in html
    assert not re.search(r"innerHTML\s*=\s*marked\.parse", html), "raw marked output reaches innerHTML again"
    # The message handler only accepts tool results from the host frame.
    assert "if (event.source !== window.parent) return;" in html


def test_served_viewer_is_self_contained():
    """The sanitiser and marked are inlined, so the page needs no script origin
    beyond what UI_CSP already declares (Google Fonts only)."""
    html = _served_html()
    assert "marked v15" in html, "marked.min.js was not inlined"
    assert not re.search(r"\[\[\s*(?:marked_js_code|adeu_svg_code)", html), "unrendered template placeholder"
    assert not re.search(r"<script[^>]*\ssrc=", html), "the viewer must not load external scripts"


def test_served_viewer_matches_the_template_the_node_suite_exercises():
    """markdown-ui-xss.test.ts composes this template with two plain string
    substitutions; Jinja must produce the same page, or the node suite would be
    testing something Python never serves."""
    template = (ADEU_DIR / "templates" / "markdown_ui.html").read_text(encoding="utf-8")
    marked = (ADEU_DIR / "assets" / "marked.min.js").read_text(encoding="utf-8")
    svg = (ADEU_DIR / "assets" / "adeu.svg").read_text(encoding="utf-8")
    composed = template.replace("[[marked_js_code | safe]]", marked).replace("[[ adeu_svg_code ]]", svg)
    assert _served_html().rstrip("\n") == composed.rstrip("\n")


def test_resource_csp_declares_no_script_origins():
    from adeu.mcp_components.shared import MARKDOWN_UI_URI

    resources = _with_client(lambda client: client.list_resources())
    ui = next(r for r in resources if str(r.uri) == MARKDOWN_UI_URI)
    csp = _meta(ui)["ui"]["csp"]
    fonts = {"https://fonts.googleapis.com", "https://fonts.gstatic.com"}
    assert set(csp["resourceDomains"]) == fonts
    assert set(csp["connectDomains"]) == fonts


@pytest.mark.skipif(not NODE_TEMPLATE.exists(), reason="node workspace not present (e.g. sdist checkout)")
def test_template_is_byte_identical_to_the_node_template():
    python_template = (ADEU_DIR / "templates" / "markdown_ui.html").read_bytes()
    assert python_template == NODE_TEMPLATE.read_bytes(), (
        "python/src/adeu/templates/markdown_ui.html and the node copy have drifted; the XSS hardening must ship in both"
    )


def _listed_tools():
    return _with_client(lambda client: client.list_tools())


def test_only_open_local_file_is_callable_from_the_app():
    """MCP Apps hosts let the viewer iframe call any tool whose
    `_meta.ui.visibility` includes "app" (the default). The viewer only ever
    calls open_local_file, from its Open button."""
    tools = _listed_tools()
    names = {t.name for t in tools}
    for expected in (
        "read_docx",
        "process_document_batch",
        "accept_all_changes",
        "apply_text_revision",
        "diff_docx_files",
        "sanitize_docx",
        "open_local_file",
    ):
        assert expected in names, f"{expected} is no longer listed"

    for tool in tools:
        visibility = _meta(tool).get("ui", {}).get("visibility")
        if tool.name == "open_local_file":
            assert visibility == ["model", "app"], visibility
        else:
            assert visibility == ["model"], f"{tool.name} is callable from the app iframe: {visibility}"


def test_optional_test_tools_are_model_only_too(monkeypatch):
    """The Windows debug and live-Word tools behind ADEU_ENABLE_TEST_TOOLS drive
    Word and write files. Discover them the way test_tool_path_policy does."""
    from fastmcp.server.providers import FileSystemProvider

    from adeu.server import mcp_dir

    monkeypatch.setenv("ADEU_ENABLE_TEST_TOOLS", "1")
    tools = asyncio.run(FileSystemProvider(root=mcp_dir).list_tools())
    assert tools
    for tool in tools:
        visibility = (tool.meta or {}).get("ui", {}).get("visibility")
        expected = ["model", "app"] if tool.name == "open_local_file" else ["model"]
        assert visibility == expected, f"{tool.name}: {visibility}"


def test_read_docx_stays_wired_to_the_viewer():
    from adeu.mcp_components.shared import MARKDOWN_UI_URI

    read_docx = next(t for t in _listed_tools() if t.name == "read_docx")
    assert _meta(read_docx)["ui"]["resourceUri"] == MARKDOWN_UI_URI


def test_model_only_meta_returns_a_fresh_dict_each_call():
    """Each tool gets its own meta, so nothing downstream can mutate one tool's
    visibility through another."""
    from adeu.mcp_components.shared import model_only_meta

    first, second = model_only_meta(), model_only_meta(resourceUri="ui://x")
    assert first == {"ui": {"visibility": ["model"]}}
    assert second == {"ui": {"resourceUri": "ui://x", "visibility": ["model"]}}
    assert first["ui"]["visibility"] is not second["ui"]["visibility"]
