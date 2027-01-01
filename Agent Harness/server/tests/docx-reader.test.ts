import { Document, Footer, Header, Packer, Paragraph, Table, TableCell, TableRow } from "docx";
import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { MAX_INDEX_TEXT, readDocxText } from "../src/business/documentRead";
import { LocalFileProvider } from "../src/business/files";
import { ArtifactWorkspace } from "../src/business/workspace";
import { openDatabase } from "../src/local/db";

function fixture(body: string, parts: Record<string, string> = {}) {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", "<Types/>");
  zip.file("word/document.xml", `<w:document><w:body>${body}</w:body></w:document>`);
  for (const [path, xml] of Object.entries(parts)) zip.file(path, xml);
  return zip.generateAsync({ type: "nodebuffer" });
}

const paragraph = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;

describe("DOCX text and source locations", () => {
  it.each([10_000, 10_001])("reports truncation only when a nonempty section is omitted (%i paragraphs)", async (count) => {
    const result = await readDocxText(await fixture(paragraph("word").repeat(count) + "<w:p/>"));
    expect(result.paragraphs).toBe(count + 1);
    expect(result.sections).toHaveLength(10_000);
    expect(result.truncated).toBe(count > 10_000);
  });

  it("ends a clipped paragraph before a split Unicode character", async () => {
    const text = "x".repeat(MAX_INDEX_TEXT - 1);
    const result = await readDocxText(await fixture(paragraph(text + "📃") + paragraph("y")));
    expect(result.truncated).toBe(true);
    expect(result.sections).toHaveLength(1);
    expect(result.sections[0].text.length).toBe(text.length);
  });

  it("keeps a complete Unicode title at the metadata limit", async () => {
    const title = "x".repeat(239);
    const result = await readDocxText(await fixture(paragraph("Body"), {
      "docProps/core.xml": `<cp:coreProperties><dc:title>${title}📃</dc:title></cp:coreProperties>`,
    }));
    expect(result.title).toBe(title);
  });

  it("keeps a table's values with their row labels and indexes headers and footers", async () => {
    const rows = [["Haircut", "$45"], ["Styling", "$60"]].map(values => new TableRow({
      children: values.map(value => new TableCell({ children: [new Paragraph(value)] })),
    }));
    const bytes = await Packer.toBuffer(new Document({ title: "Prices", sections: [{
      headers: { default: new Header({ children: [new Paragraph("Downtown branch")] }) },
      footers: { default: new Footer({ children: [new Paragraph("Valid until September")] }) },
      children: [new Paragraph("Price list"), new Table({ rows }), new Paragraph("Ask about discounts")],
    }] }));
    const db = openDatabase(":memory:");
    try {
      const workspace = new ArtifactWorkspace(db, () => new Date("2026-01-01T00:00:00Z"));
      const actor = { companyId: "salon", userId: "m", displayName: "Mel", role: "manager" as const };
      const files = new LocalFileProvider(workspace, db);
      const prepared = await files.prepare("prices.docx", bytes);
      const file = workspace.put(actor, { name: prepared.name, mimeType: prepared.mimeType, bytes, kind: "upload" });
      files.commitIndex(actor, file.id, prepared);
      const find = (query: string) => files.search(actor, query).matches[0];
      expect(prepared.metadata).toMatchObject({ title: "Prices", truncated: false });
      expect(find("Haircut")).toMatchObject({ location: "Table 1 row 1", excerpt: "Haircut\t$45" });
      expect(find("Styling")).toMatchObject({ location: "Table 1 row 2", excerpt: "Styling\t$60" });
      expect(find("discounts").location).toBe("Paragraph 6");
      expect(find("Downtown").location).toContain("Header");
      expect(find("September").location).toContain("Footer");
    } finally {
      db.close();
    }
  });

  it("reads only linked local parts once and shares one text budget with the body", async () => {
    const refs = '<w:headerReference r:id="h"/><w:footerReference r:id="f"/>';
    const parts = {
      "word/_rels/document.xml.rels": `<Relationships>
        <Relationship Id="h" Type="word/header" Target="/word/header1.xml"/>
        <Relationship Id="f" Type="word/footer" Target="footer1.xml"/>
        <Relationship Id="old" Type="word/header" Target="header2.xml"/>
      </Relationships>`,
      "word/header1.xml": `<w:hdr>${paragraph("Heading")}</w:hdr>`,
      "word/header2.xml": `<w:hdr>${paragraph("Old heading")}</w:hdr>`,
      "word/footer1.xml": `<w:ftr>${paragraph("Footer")}</w:ftr>`,
    };
    const result = await readDocxText(await fixture(paragraph("Body") + refs.repeat(2), parts));
    expect(result.sections.map(s => s.text)).toEqual(["Body", "Heading", "Footer"]);
    expect(result.truncated).toBe(false);
    const clipped = await readDocxText(await fixture(paragraph("x".repeat(MAX_INDEX_TEXT - 8)) + refs, parts));
    expect(clipped.truncated).toBe(true);
    expect(clipped.sections.map(s => s.text.length)).toEqual([MAX_INDEX_TEXT - 8, 7, 1]);
  });

  it("keeps paragraphs within cells, empty columns and nested table rows distinct", async () => {
    const table = (row: string) => `<w:tbl><w:tr>${row}</w:tr></w:tbl>`;
    const cell = (content: string) => `<w:tc>${content}</w:tc>`;
    const nested = table(cell(paragraph("Quantity")) + cell(paragraph("2")));
    const body = table(cell(paragraph("Lamps") + paragraph("Blue")) + cell("<w:p/>") + cell(nested + paragraph("$45")));
    const result = await readDocxText(await fixture(body + paragraph("Delivery")));
    expect(result.sections).toHaveLength(3);
    expect(result.sections).toContainEqual({ location: "Table 1 row 1", text: "Lamps\nBlue\t\t$45" });
    expect(result.sections).toContainEqual({ location: "Table 2 row 1", text: "Quantity\t2" });
    expect(result.sections.at(-1)).toEqual({ location: "Paragraph 7", text: "Delivery" });
  });

  it("leaves external or missing parts out of search and marks incomplete extraction", async () => {
    const bytes = await fixture(paragraph("Body") + '<w:headerReference r:id="h"/><w:footerReference r:id="f"/>', {
      "word/_rels/document.xml.rels": `<Relationships>
        <Relationship Id="h" Type="word/header" TargetMode="External" Target="header1.xml"/>
        <Relationship Id="f" Type="word/footer" Target="missing.xml"/>
      </Relationships>`,
      "word/header1.xml": `<w:hdr>${paragraph("Unrelated")}</w:hdr>`,
    });
    const result = await readDocxText(bytes);
    expect(result.sections).toEqual([{ location: "Paragraph 1", text: "Body" }]);
    expect(result.truncated).toBe(true);
    await expect(readDocxText(bytes, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
  });
});
