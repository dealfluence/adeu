// FILE: node/packages/mcp-server/src/markdown-ui-xss.test.ts
//
// The ui://adeu/markdown-ui app renders read_docx Markdown, i.e. text taken
// from a .docx. It used to do `appDiv.innerHTML = marked.parse(markdown)`, so
// a document containing `<img src=x onerror=...>` ran script inside the app
// frame, where it could reach the host's tools/call bridge.
//
// These tests load the real page in jsdom, deliver tool results the way a
// host does, and check what reaches the DOM. They run against BOTH templates:
// the one this server serves (read back through resources/read from the built
// bundle) and python/src/adeu/templates/markdown_ui.html with the Python
// package's own marked asset, so the Python viewer is exercised too.
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { JSDOM, VirtualConsole } from "jsdom";
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const PYTHON_ADEU = resolve(here, "../../../../python/src/adeu");

// --- a minimal stdio MCP client for the built server ----------------------

let serverProc: ChildProcess;
let nextId = 1;

function rpc(method: string, params: unknown): Promise<any> {
  const id = nextId++;
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new Error(`RPC timeout: ${method}`)), 10000);
    let buf = "";
    const onData = (chunk: Buffer) => {
      buf += chunk.toString();
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim().startsWith("{")) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id === id) {
            clearTimeout(timer);
            serverProc.stdout?.off("data", onData);
            resolvePromise(msg);
          }
        } catch {
          /* partial or foreign line */
        }
      }
    };
    serverProc.stdout?.on("data", onData);
    serverProc.stdin?.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}

let servedHtml = "";
let tools: any[] = [];

beforeAll(async () => {
  serverProc = spawn("node", [resolve(here, "../dist/index.js")]);
  await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "markdown-ui-xss-test", version: "1.0.0" },
  });
  serverProc.stdin?.write(
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n",
  );
  tools = (await rpc("tools/list", {})).result.tools;
  const read = await rpc("resources/read", { uri: "ui://adeu/markdown-ui" });
  servedHtml = read.result.contents[0].text;
});

afterAll(() => {
  if (serverProc && !serverProc.killed) serverProc.kill();
});

// What python/src/adeu/mcp_components/resources/markdown_ui.py renders: the
// template's only Jinja expressions are these two substitutions.
function pythonHtml(): string {
  const template = readFileSync(resolve(PYTHON_ADEU, "templates/markdown_ui.html"), "utf-8");
  const marked = readFileSync(resolve(PYTHON_ADEU, "assets/marked.min.js"), "utf-8");
  const svg = readFileSync(resolve(PYTHON_ADEU, "assets/adeu.svg"), "utf-8");
  return template
    .replace("[[marked_js_code | safe]]", () => marked)
    .replace("[[ adeu_svg_code ]]", () => svg);
}

// --- driving the app in jsdom ---------------------------------------------

const open: JSDOM[] = [];

afterEach(() => {
  while (open.length) open.pop()!.window.close();
});

interface App {
  window: any;
  app: HTMLElement;
  errors: string[];
  /** Deliver a tool result as the host (the parent frame) would. */
  deliver(params: unknown, source?: unknown): void;
}

function load(html: string, beforeScripts?: (window: any) => void): App {
  const errors: string[] = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (e: Error) => errors.push(e.message));
  const dom = new JSDOM(html, {
    runScripts: "dangerously",
    pretendToBeVisual: true,
    virtualConsole,
    beforeParse(window: any) {
      // Not implemented by jsdom; the app only uses it to report its height.
      window.ResizeObserver = class {
        observe() {}
        disconnect() {}
      };
      window.__xss = 0;
    },
  });
  open.push(dom);
  const window = dom.window as any;
  beforeScripts?.(window);
  return {
    window,
    app: window.document.getElementById("app"),
    errors,
    deliver(params, source = window) {
      window.dispatchEvent(
        new window.MessageEvent("message", {
          data: { jsonrpc: "2.0", method: "ui/notifications/tool-result", params },
          source,
        }),
      );
    },
  };
}

function markdownResult(markdown: string, extra: Record<string, unknown> = {}) {
  return {
    content: [{ type: "text", text: markdown }],
    structuredContent: { markdown, title: "doc.docx", file_path: "/tmp/doc.docx", ...extra },
  };
}

// Elements marked emits for Markdown once raw HTML is escaped.
const ALLOWED_TAGS = new Set([
  "A", "BLOCKQUOTE", "BR", "CODE", "DEL", "EM", "H1", "H2", "H3", "H4", "H5", "H6", "HR",
  "INPUT", "LI", "OL", "P", "PRE", "STRONG", "TABLE", "TBODY", "TD", "TH", "THEAD", "TR", "UL",
]);
const ALLOWED_ATTRIBUTES: Record<string, string[]> = {
  A: ["href", "title"],
  CODE: ["class"],
  INPUT: ["checked", "disabled", "type"],
  OL: ["start"],
  TD: ["align"],
  TH: ["align"],
};

/** Every element and attribute under #app is one the renderer may produce. */
function expectOnlySafeMarkup(app: HTMLElement) {
  for (const el of Array.from(app.querySelectorAll("*"))) {
    expect(ALLOWED_TAGS, `unexpected <${el.tagName}>`).toContain(el.tagName);
    for (const attr of Array.from(el.attributes)) {
      expect(ALLOWED_ATTRIBUTES[el.tagName] ?? [], `${el.tagName}[${attr.name}]`).toContain(
        attr.name,
      );
    }
  }
  for (const a of Array.from(app.querySelectorAll("a[href]"))) {
    const href = a.getAttribute("href")!;
    expect(href, `href ${href}`).toMatch(/^(?:https?:|mailto:|#)/i);
  }
}

/** No element anywhere in the page carries an inline event handler. */
function expectNoEventHandlers(window: any) {
  for (const el of Array.from(window.document.querySelectorAll("*")) as Element[]) {
    for (const attr of Array.from(el.attributes)) {
      expect(attr.name.toLowerCase().startsWith("on"), `${el.tagName}[${attr.name}]`).toBe(false);
    }
  }
}

const XSS_PAYLOADS = [
  `<img src=x onerror="window.__xss=1">`,
  `<script>window.__xss=2</script>`,
  `text <b onmouseover="window.__xss=3">hover</b> text`,
  `<svg/onload="window.__xss=4">`,
  `<iframe srcdoc="<script>parent.__xss=5</script>"></iframe>`,
  `<a href="javascript:window.__xss=6">raw anchor</a>`,
  `[md link](javascript:window.__xss=7)`,
  `[md link upper](JaVaScRiPt:window.__xss=8)`,
  `[md link tab](<java\tscript:window.__xss=9>)`,
  `[data link](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)`,
  `![image](javascript:window.__xss=10)`,
  `![alt"onerror="window.__xss=11](x)`,
  // After an inline <code>/<pre>/<kbd> tag marked emits the following text
  // verbatim; this <img/src> form is not even an HTML token to marked.
  `<code><img/src=x onerror="window.__xss=12">`,
  `inline <kbd> <img/src=x onerror="window.__xss=13">`,
  `<style>@import "https://evil.example/x.css";</style>`,
  `<form action="https://evil.example"><input name=q autofocus onfocus="window.__xss=14"></form>`,
  `<math><mtext><table><mglyph><style><img src=x onerror="window.__xss=15">`,
  `| col | <img src=x onerror="window.__xss=16"> |\n|---|---|\n| <script>window.__xss=17</script> | ok |`,
];

const NORMAL_MARKDOWN = [
  "# Master Services Agreement",
  "## 1. Definitions",
  "**Bold term** and _italic term_ and ~~struck~~ and `inline code`.",
  "> **File Path:** `/tmp/doc.docx`",
  "- first item\n- second item",
  "1. one\n2. two",
  "```\nconst x = 1;\n```",
  "| Party | Role |\n|:---|---:|\n| Acme | Supplier |",
  "See [~2.1~](#_Ref1), [the site](https://adeu.ai), and [legal](mailto:legal@adeu.ai).",
  "Picture: ![RED logo](docx-image:1)",
  "Placeholder: <Party Name> signs on <Effective Date>.",
].join("\n\n");

const TEMPLATES: Array<[string, () => string]> = [
  ["node (served by the built server)", () => servedHtml],
  ["python (python/src/adeu/templates)", pythonHtml],
];

describe.each(TEMPLATES)("markdown UI XSS hardening: %s template", (_name, html) => {
  it("ships the sanitising renderer instead of the raw innerHTML sink", () => {
    const page = html();
    expect(page).toContain('<script id="adeu-safe-markdown">');
    expect(page).not.toMatch(/innerHTML\s*=\s*marked\.parse/);
    expect(page).not.toMatch(/\[\[\s*(?:marked_js_code|adeu_svg_code)/);
  });

  it("still renders ordinary Markdown formatting", () => {
    const { app, window, deliver, errors } = load(html());
    deliver(markdownResult(NORMAL_MARKDOWN));

    for (const selector of [
      "h1", "h2", "strong", "em", "del", "code", "pre code", "blockquote", "ul > li", "ol > li",
      "table thead th[align=left]", "table tbody td[align=right]",
    ]) {
      expect(app.querySelector(selector), selector).not.toBeNull();
    }
    expect(app.querySelector("h1")!.textContent).toBe("Master Services Agreement");
    expect(app.querySelector('a[href="#_Ref1"]')).not.toBeNull();
    expect(app.querySelector('a[href="https://adeu.ai"]')!.textContent).toBe("the site");
    expect(app.querySelector('a[href="mailto:legal@adeu.ai"]')).not.toBeNull();
    // Images become their alt text; contract placeholders stay visible text.
    expect(app.textContent).toContain("Picture: RED logo");
    expect(app.textContent).toContain("Placeholder: <Party Name> signs on <Effective Date>.");
    expect(window.document.getElementById("nav-title").textContent).toBe("doc.docx");
    expectOnlySafeMarkup(app);
    expect(errors).toEqual([]);
  });

  it.each(XSS_PAYLOADS)("neutralises %j", (payload) => {
    const { app, window, deliver, errors } = load(html());
    deliver(markdownResult(`Intro **paragraph**.\n\n${payload}\n\nOutro _paragraph_.`));

    expect(app.querySelector("strong")!.textContent).toBe("paragraph");
    expect(app.querySelector("em")!.textContent).toBe("paragraph");
    for (const tag of ["script", "img", "svg", "iframe", "style", "form", "math"]) {
      expect(app.querySelector(tag), tag).toBeNull();
    }
    expectOnlySafeMarkup(app);
    expectNoEventHandlers(window);
    expect(window.__xss).toBe(0);
    expect(errors).toEqual([]);
  });

  it("shows raw HTML from the document as literal text", () => {
    const { app, deliver } = load(html());
    deliver(markdownResult(`Before <img src=x onerror="window.__xss=1"> after`));
    expect(app.textContent).toContain(`Before <img src=x onerror="window.__xss=1"> after`);
  });

  it("prunes markup even if the Markdown layer were bypassed", () => {
    // Stand-in for a future marked bug: hand the DOM layer raw HTML. The
    // bundle's exports are getters, so swap the whole global.
    const { app, window, deliver } = load(html(), (w) => {
      w.marked = {
        Marked: class {
          parse(source: string) {
            return source;
          }
        },
      };
    });
    deliver(
      markdownResult(
        [
          `<p style="color:red" onclick="window.__xss=1">kept <strong>bold</strong></p>`,
          `<img src=x onerror="window.__xss=2"><script>window.__xss=3</script>`,
          `<svg><a href="javascript:alert(1)">svg link</a></svg>`,
          `<a href="javascript:window.__xss=4" title="t">js link</a>`,
          `<a href="https://adeu.ai" target="_top" title="ok">safe link</a>`,
          `<input type="text" value="x"><input type="checkbox" checked disabled onclick="x()">`,
          `<table><tbody><tr><td align="left" class="c">cell</td></tr></tbody></table>`,
          `<!-- comment --><template><img src=x onerror="window.__xss=5"></template>`,
        ].join(""),
      ),
    );

    expect(app.querySelector("p")!.getAttribute("style")).toBeNull();
    expect(app.querySelector("p strong")!.textContent).toBe("bold");
    expect(app.querySelector("a[title=t]")!.hasAttribute("href")).toBe(false);
    const safe = app.querySelector("a[title=ok]")!;
    expect(safe.getAttribute("href")).toBe("https://adeu.ai");
    expect(safe.hasAttribute("target")).toBe(false);
    expect(app.querySelectorAll("input")).toHaveLength(1);
    expect(app.querySelector("input")!.getAttribute("type")).toBe("checkbox");
    expect(app.querySelector("td")!.getAttribute("align")).toBe("left");
    expect(app.querySelector("td")!.hasAttribute("class")).toBe(false);
    expect(app.textContent).not.toContain("svg link");
    expect(app.innerHTML).not.toContain("<!--");
    expectOnlySafeMarkup(app);
    expectNoEventHandlers(window);
    expect(window.__xss).toBe(0);
  });

  it("escapes a hostile document title", () => {
    const { window, deliver } = load(html());
    const title = `<img src=x onerror="window.__xss=1">.docx`;
    deliver(markdownResult("body", { title }));
    const nav = window.document.getElementById("nav-title");
    expect(nav.textContent).toBe(title);
    expect(nav.querySelector("img")).toBeNull();
  });

  it("keeps the dependency error escaped", () => {
    const { app, window, deliver } = load(html(), (w) => {
      w.__MARKED_ERROR = `<img src=x onerror="window.__xss=1">`;
    });
    deliver(markdownResult("body"));
    expect(app.querySelector(".alert-title")!.textContent).toContain("Missing Dependency");
    expect(app.querySelector(".alert-details")!.textContent).toBe(
      `<img src=x onerror="window.__xss=1">`,
    );
    expect(app.querySelector("img")).toBeNull();
    expect(window.__xss).toBe(0);
  });

  it("ignores tool results that do not come from the host frame", () => {
    const { app, deliver } = load(html());
    const skeleton = app.innerHTML;
    const other = new JSDOM("");
    open.push(other);
    deliver(markdownResult("# Forged"), null);
    deliver(markdownResult("# Forged"), other.window);
    expect(app.innerHTML).toBe(skeleton);
    deliver(markdownResult("# Genuine"));
    expect(app.querySelector("h1")!.textContent).toBe("Genuine");
  });
});

describe("markdown UI templates", () => {
  it("the Python template is byte-identical to the node template", () => {
    const node = readFileSync(resolve(here, "templates/markdown_ui.html"));
    const python = readFileSync(resolve(PYTHON_ADEU, "templates/markdown_ui.html"));
    expect(python.equals(node)).toBe(true);
  });
});

describe("_meta.ui.visibility", () => {
  // The UI's only tools/call is open_local_file, which this server does not
  // provide, so no tool may be callable from the app iframe.
  it("marks every tool model-only so the app iframe cannot call it", () => {
    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) {
      expect(tool._meta?.ui?.visibility, tool.name).toEqual(["model"]);
    }
  });

  it("keeps read_docx wired to the markdown UI", () => {
    const readDocx = tools.find((t) => t.name === "read_docx");
    expect(readDocx._meta.ui.resourceUri).toBe("ui://adeu/markdown-ui");
    expect(readDocx._meta["ui/resourceUri"]).toBe("ui://adeu/markdown-ui");
  });
});
