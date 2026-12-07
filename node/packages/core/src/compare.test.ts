import { describe, it, expect, vi, afterEach } from "vitest";
import { createTestDocument, addParagraph, addTable, attachHeaderFooter, setCellText } from "./test-utils.js";
import { DocumentObject } from "./docx/bridge.js";
import { findAllDescendants, findChild } from "./docx/dom.js";
import { extractTextFromBuffer } from "./ingest.js";
import { RedlineEngine } from "./engine.js";
import { build_redline_comparison, ComparisonError } from "./compare.js";
import { partElement } from "./utils/content-controls.js";
import { iter_document_parts_with_kind } from "./utils/docx.js";

// Mirrors python/tests/test_onestep_compare.py.
async function confirmation(suffix: string): Promise<Buffer> {
  const doc = await createTestDocument();
  for (const heading of ["5. Close-out and Early Termination", "5.1 Close-out Amount" + suffix]) {
    const p = addParagraph(doc, heading);
    const r = p.getElementsByTagName("w:r")[0];
    const rPr = r.ownerDocument!.createElement("w:rPr");
    rPr.appendChild(r.ownerDocument!.createElement("w:b"));
    r.insertBefore(rPr, r.firstChild);
  }
  addParagraph(doc, "The Close-out Amount shall be determined by the Determining Party.");
  addParagraph(doc, "References to 5.1 Close-out Amount include any successor provision.");
  return doc.save();
}

async function rejected(buf: Buffer): Promise<string> {
  const doc = await DocumentObject.load(buf);
  new RedlineEngine(doc).reject_all_revisions();
  return extractTextFromBuffer(await doc.save(), true);
}

describe("build_redline_comparison (one-step compare)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("writes a redline whose accepted view is the modified document and rejected view the original", async () => {
    const v1 = await confirmation("");
    const v2 = await confirmation(" — Mandatory Dealer Poll");
    const res = await build_redline_comparison(v1, v2, "Reviewer");
    expect(res.applied).toBeGreaterThan(0);
    const out = Buffer.from(res.data);
    expect(await extractTextFromBuffer(out, true)).toBe(await extractTextFromBuffer(v2, true));
    expect(await rejected(out)).toBe(await extractTextFromBuffer(v1, true));
  });

  it("writes property containers in schema order (inherited tblBorders after tblLook)", async () => {
    // compare-v1-v2's v1 lists w:tblBorders after w:tblLook in every table; ordinary saves keep that (surgical), but
    // the comparison redline is a new document. Twin: test_one_step_compare_writes_property_containers_in_schema_order.
    const bordered = async (cell: string) => {
      const d = await createTestDocument();
      addParagraph(d, "Schedule of rates");
      const xml = d.element.ownerDocument!;
      const tbl = xml.createElement("w:tbl");
      const tblPr = xml.createElement("w:tblPr");
      for (const tag of ["w:tblW", "w:tblLook", "w:tblBorders"]) tblPr.appendChild(xml.createElement(tag));
      tbl.appendChild(tblPr);
      const grid = xml.createElement("w:tblGrid");
      grid.appendChild(xml.createElement("w:gridCol"));
      tbl.appendChild(grid);
      const tr = xml.createElement("w:tr");
      const tc = xml.createElement("w:tc");
      const p = xml.createElement("w:p");
      const r = xml.createElement("w:r");
      const t = xml.createElement("w:t");
      t.textContent = cell;
      r.appendChild(t);
      p.appendChild(r);
      tc.appendChild(p);
      tr.appendChild(tc);
      tbl.appendChild(tr);
      d.element.appendChild(tbl);
      return d.save();
    };
    const tblPrKids = async (buf: Buffer) => {
      const d = await DocumentObject.load(buf);
      const tblPr = d.element.getElementsByTagName("w:tblPr")[0];
      return Array.from(tblPr.childNodes)
        .filter((n) => n.nodeType === 1)
        .map((n) => (n as Element).tagName);
    };
    const v1 = await bordered("Rate: 5.00%");
    const v2 = await bordered("Rate: 5.25%");
    expect((await tblPrKids(v1)).at(-1)).toBe("w:tblBorders");

    const out = Buffer.from((await build_redline_comparison(v1, v2, "Reviewer")).data);

    const kids = await tblPrKids(out);
    expect(kids.indexOf("w:tblBorders")).toBeLessThan(kids.indexOf("w:tblLook"));
    expect(await extractTextFromBuffer(out, true)).toBe(await extractTextFromBuffer(v2, true));
  });

  it("throws and returns nothing when any computed change is skipped", async () => {
    const v1 = await confirmation("");
    const v2 = await confirmation(" — Mandatory Dealer Poll");
    // Fault injection at the engine boundary: an apply-stage skip the diff could not foresee.
    vi.spyOn(RedlineEngine.prototype, "apply_edits").mockImplementation((edits: any[]) => [edits.length - 1, 1]);
    await expect(build_redline_comparison(v1, v2, "Reviewer")).rejects.toThrow(ComparisonError);
    await expect(build_redline_comparison(v1, v2, "Reviewer")).rejects.toThrow(
      /could not be written as tracked changes/,
    );
  });
});

// Mirrors python/tests/test_compare_fidelity.py: one-step compare produces the modified document, or refuses. The
// checks read the saved XML, because the projection cannot judge its own round trip: a literal "# " written into a run
// and a real heading project identically.
const CLAUSES = [
  "Master Services Agreement",
  "This Agreement is made between Acme Ltd and Beta Inc.",
  "The Supplier shall deliver the Services with reasonable skill and care.",
  "Payment is due within thirty (30) days of the invoice date.",
  "Either party may terminate this Agreement on sixty (60) days notice.",
  "This Agreement is governed by the laws of Finland.",
];
const EDITED = CLAUSES.map((c) => c.replace("thirty (30)", "forty-five (45)"));
const APPENDED = [...CLAUSES, "Schedule 1 applies."];
const FEES = [
  ["Service", "Unit", "Rate"],
  ["Setup", "project", "10,000"],
  ["Support", "month", "2,000"],
];
const CONTACTS = [
  ["Role", "Name"],
  ["Owner", "Ada"],
];

interface Spec {
  clauses?: string[];
  header?: string;
  footer?: string;
  firstPage?: string;
  tables?: string[][][];
  /** Adds a page break in a paragraph of its own, or at the end of the third clause. */
  pageBreak?: "paragraph" | "end";
}

async function contract(spec: Spec = {}): Promise<Buffer> {
  const doc = await createTestDocument();
  const pageBreak = (p: Element) => {
    const r = p.ownerDocument!.createElement("w:r");
    const br = p.ownerDocument!.createElement("w:br");
    br.setAttribute("w:type", "page");
    r.appendChild(br);
    p.appendChild(r);
  };
  (spec.clauses ?? CLAUSES).forEach((clause, i) => {
    if (i === 3 && spec.pageBreak === "paragraph") {
      const p = addParagraph(doc, "");
      p.removeChild(p.firstChild!);
      pageBreak(p);
    }
    const p = addParagraph(doc, clause);
    if (i === 2 && spec.pageBreak === "end") pageBreak(p);
    if (i !== 3) return;
    for (const rows of spec.tables ?? []) {
      const tbl = addTable(doc, rows.length, rows[0].length);
      rows.forEach((row, r) => row.forEach((cell, c) => setCellText(tbl, r, c, cell)));
      addParagraph(doc, "");
    }
  });
  const para = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;
  if (spec.header) attachHeaderFooter(doc, "header", para(spec.header));
  if (spec.footer) attachHeaderFooter(doc, "footer", para(spec.footer));
  if (spec.firstPage) attachHeaderFooter(doc, "header", para(spec.firstPage), { type: "first" });
  return doc.save();
}

/** Every w:hdr or w:ftr root the sections of `doc` refer to. */
function partRoots(doc: DocumentObject, wanted: string[]): Element[] {
  return [...iter_document_parts_with_kind(doc)].filter(([, kind]) => wanted.includes(kind)).map(([p]) => partElement(p));
}

function hasAncestor(el: Element, tags: string[]): boolean {
  for (let n: any = el.parentNode; n; n = n.parentNode) if (tags.includes(n.tagName)) return true;
  return false;
}

/** Non-empty paragraph texts with every revision accepted or rejected, read from the XML. */
function resolved(root: Element, accept: boolean): string[] {
  const drop = accept ? ["w:del", "w:moveFrom"] : ["w:ins", "w:moveTo"];
  const goes = (el: Element, ...path: string[]) => {
    let at: Element | null | undefined = el;
    for (const tag of path) at = at && findChild(at, tag);
    return !!at && drop.some((tag) => !!findChild(at!, tag));
  };
  const inDroppedRow = (el: any): boolean => {
    for (let n = el.parentNode; n; n = n.parentNode) if (n.tagName === "w:tr" && goes(n, "w:trPr")) return true;
    return false;
  };
  const out: string[] = [];
  let carry = "";
  for (const p of findAllDescendants(root, "w:p")) {
    if (inDroppedRow(p)) continue;
    for (const t of [...findAllDescendants(p, "*")]) {
      if ((t.tagName === "w:t" || t.tagName === "w:delText") && !hasAncestor(t, drop)) carry += t.textContent ?? "";
    }
    if (goes(p, "w:pPr", "w:rPr")) continue;
    out.push(carry);
    carry = "";
  }
  out.push(carry);
  return out.map((s) => s.replace(/\s+/g, " ").trim()).filter(Boolean);
}

async function expectBodyRoundTrip(original: Buffer, modified: Buffer, redline: Buffer): Promise<DocumentObject> {
  const out = await DocumentObject.load(redline);
  const body = async (buf: Buffer) => (await DocumentObject.load(buf)).element;
  expect(resolved(out.element, true)).toEqual(resolved(await body(modified), true));
  expect(resolved(out.element, false)).toEqual(resolved(await body(original), false));
  return out;
}

async function redlineOf(original: Buffer, modified: Buffer) {
  const res = await build_redline_comparison(original, modified, "Reviewer");
  return { ...res, data: Buffer.from(res.data) };
}

describe("a header, footer or note in only one version", () => {
  it.each<[string, Spec, Spec]>([
    ["header added", {}, { clauses: EDITED, header: "DRAFT 2" }],
    ["footer added", {}, { clauses: EDITED, footer: "Confidential" }],
    ["footer added, clause appended", {}, { clauses: APPENDED, footer: "Confidential" }],
    ["first-page header added", { header: "H" }, { clauses: EDITED, header: "H", firstPage: "Cover" }],
    ["header added, footer kept", { footer: "F" }, { clauses: EDITED, header: "DRAFT 2", footer: "F" }],
    ["footer removed, clause appended", { footer: "Confidential" }, { clauses: APPENDED }],
    [
      "footer removed, last clause edited",
      { footer: "Confidential" },
      { clauses: CLAUSES.map((c) => c.replace("Finland", "Sweden")) },
    ],
    ["header removed", { header: "DRAFT 1" }, { clauses: EDITED }],
    [
      "both removed, body rewritten",
      { header: "DRAFT 1", footer: "Confidential" },
      { clauses: ["Employment contract", "The employee starts on 1 May.", "Salary is 5,000."] },
    ],
  ])("never moves text between the body and it: %s", async (_name, before, after) => {
    const [original, modified] = [await contract(before), await contract(after)];
    const res = await redlineOf(original, modified);

    const out = await expectBodyRoundTrip(original, modified, res.data);
    for (const root of partRoots(out, ["header", "footer"])) {
      expect(findAllDescendants(root, "w:t").filter((t) => hasAncestor(t, ["w:ins"]))).toEqual([]);
    }
    expect(res.warnings.join("\n")).toContain("different part layouts");
  });

  it("marks a header removed from the new version as deleted", async () => {
    const res = await redlineOf(await contract({ header: "DRAFT 1 - Confidential" }), await contract({ clauses: EDITED }));
    const [header] = partRoots(await DocumentObject.load(res.data), ["header"]);
    expect(resolved(header, true)).toEqual([]);
    expect(resolved(header, false)).toEqual(["DRAFT 1 - Confidential"]);
  });

  it("names what only the new version has in the warning", async () => {
    const modified = await contract({ clauses: EDITED, header: "DRAFT 2", footer: "Confidential" });
    const { warnings } = await redlineOf(await contract(), modified);
    expect(warnings.find((w) => w.includes("different part layouts"))).toMatch(/not included.*1 header and 1 footer/);
  });
});

describe("edits located by their text", () => {
  it.each([2, 5])("leave the rest of the document alone (line with pipes at %i)", async (at) => {
    const withLine = (line: string) => contract({ clauses: [...CLAUSES.slice(0, at), line, ...CLAUSES.slice(at)] });
    const [original, modified] = [await withLine("Tel 1 | Fax 2"), await withLine("Tel 1 | Fax 3")];
    await expectBodyRoundTrip(original, modified, (await redlineOf(original, modified)).data);
  });

  it("edit the right cell while another table is removed", async () => {
    const edited = [FEES[0], ["Setup", "project", "12,000"], FEES[2]];
    const [original, modified] = [await contract({ tables: [FEES, CONTACTS] }), await contract({ tables: [edited] })];
    await expectBodyRoundTrip(original, modified, (await redlineOf(original, modified)).data);
  });
});

describe("an added page break", () => {
  it.each<["paragraph" | "end", string, string[]]>([
    ["paragraph", "alone", CLAUSES],
    ["paragraph", "with an edit", EDITED],
    ["end", "alone", CLAUSES],
    ["end", "with an edit", EDITED],
  ])("is a tracked page break (%s, %s)", async (pageBreak, _name, clauses) => {
    const [original, modified] = [await contract(), await contract({ clauses, pageBreak })];
    const { data } = await redlineOf(original, modified);

    const out = await expectBodyRoundTrip(original, modified, data);
    const breaks = findAllDescendants(out.element, "w:br").filter((b) => b.getAttribute("w:type") === "page");
    expect(breaks.filter((b) => hasAncestor(b, ["w:ins"]))).toHaveLength(1);
    expect(await extractTextFromBuffer(data, true)).toContain("\f");
  });
});

describe("the save-time check", () => {
  afterEach(() => vi.restoreAllMocks());

  /** Makes the engine store `replacement` where it should have stored `text`. Call once the inputs are built. */
  function corruptNextSave(kind: string, text: string, replacement: string) {
    const real = DocumentObject.prototype.save;
    vi.spyOn(DocumentObject.prototype, "save").mockImplementation(async function (this: DocumentObject) {
      const hit = partRoots(this, [kind])
        .flatMap((root) => findAllDescendants(root, "w:t"))
        .find((t) => (t.textContent ?? "").includes(text))!;
      hit.textContent = hit.textContent!.replace(text, replacement);
      return real.call(this);
    });
  }

  it.each([
    ["an untouched clause changed", "Finland", "Norway"],
    // Projects exactly like a real heading: only the stored text gives it away.
    ["a literal heading marker", "Master Services", "# Master Services"],
  ])("refuses a redline that would not become the modified document: %s", async (_name, text, replacement) => {
    const [original, modified] = [await contract(), await contract({ clauses: EDITED })];
    corruptNextSave("body", text, replacement);
    const attempt = build_redline_comparison(original, modified, "Reviewer");
    await expect(attempt).rejects.toThrow(ComparisonError);
    await expect(attempt).rejects.toThrow(/no redline was saved/);
  });

  it("refuses text written to the wrong part", async () => {
    const original = await contract({ footer: "Confidential" });
    const modified = await contract({ clauses: EDITED, footer: "Confidential" });
    corruptNextSave("footer", "Confidential", "Schedule 1 applies.");
    await expect(build_redline_comparison(original, modified, "Reviewer")).rejects.toThrow(/in the footer/);
  });

  it("reports an edit the engine rejects as a comparison error", async () => {
    const original = await contract({ tables: [FEES] });
    const modified = await contract({ tables: [FEES.map((row) => [...row, "Note"])] });
    const error = await build_redline_comparison(original, modified, "Reviewer").catch((e) => e);
    expect(error).toBeInstanceOf(ComparisonError);
    expect(error.message).toContain("no redline was saved");
    expect(error.details.length).toBeGreaterThan(0);
  });
});
