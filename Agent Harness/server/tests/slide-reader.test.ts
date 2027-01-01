import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { MAX_INDEX_TEXT } from "../src/business/documentRead";
import { LocalFileProvider } from "../src/business/files";
import { readSlidesText } from "../src/business/slidesRead";
import { ArtifactWorkspace } from "../src/business/workspace";
import { openDatabase } from "../src/local/db";

const paragraph = (text: string) => `<a:p><a:r><a:t>${text}</a:t></a:r></a:p>`;
const slide = (content: string, attrs = "") => `<p:sld ${attrs}><p:cSld><p:spTree>${content}</p:spTree></p:cSld></p:sld>`;

async function deck(slides: string[], order = slides.map((_, i) => i + 1), edit?: (zip: JSZip) => void) {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", "<Types/>");
  zip.file("ppt/presentation.xml", `<p:presentation><p:sldIdLst>
    ${order.map(n => `<p:sldId id="${256 + n}" r:id="rId${n}"/>`).join("")}
    </p:sldIdLst><p:extLst><p14:section><p14:sldIdLst><p14:sldId id="257"/></p14:sldIdLst></p14:section></p:extLst>
    </p:presentation>`);
  zip.file("ppt/_rels/presentation.xml.rels", `<Relationships>
    ${slides.map((_, i) => `<Relationship Id="rId${i + 1}" Type="relationships/slide" Target="${i % 2 ? "/ppt/" : ""}slides/slide${i + 1}.xml"/>`).join("")}
    <Relationship Id="notes" Type="relationships/notesSlide" Target="notesSlides/notesSlide1.xml"/>
    </Relationships>`);
  slides.forEach((xml, i) => zip.file(`ppt/slides/slide${i + 1}.xml`, xml));
  zip.file("ppt/notesSlides/notesSlide1.xml", `<p:notes>${paragraph("Speaker notes")}</p:notes>`);
  edit?.(zip);
  return zip.generateAsync({ type: "nodebuffer" });
}

describe("PowerPoint reader", () => {
  it("uses presentation order and excludes hidden, unlisted, and speaker-only text", async () => {
    const bytes = await deck([
      slide(paragraph("Final slide")),
      slide(paragraph("Hidden draft"), 'show="0"'),
      slide('<a:p><a:r><a:t>Opening </a:t></a:r><a:r><a:t>R&amp;D</a:t></a:r><a:br/><a:r><a:t>Next</a:t></a:r></a:p>' + paragraph("Plan")),
      slide(paragraph("Orphan slide")),
      slide(paragraph("Hidden too"), 'show="false"'),
    ], [3, 2, 5, 1]);
    expect(await readSlidesText(bytes)).toEqual({ slides: 4, truncated: false, sections: [
      { location: "Slide 1", text: "Opening R&D\nNext\nPlan" },
      { location: "Slide 4", text: "Final slide" },
    ] });
  });

  it("flags missed picture-only slides without inventing any text", async () => {
    const picture = slide("<p:pic><a:blip/></p:pic>");
    expect(await readSlidesText(await deck([picture, slide(paragraph("Forecast"))]))).toEqual({
      slides: 2, truncated: true, sections: [{ location: "Slide 2", text: "Forecast" }],
    });
    await expect(readSlidesText(await deck([picture]))).rejects.toThrow(/readable text/);
    await expect(readSlidesText(await deck([slide(paragraph("Hidden"), 'show="0"')]))).rejects.toThrow(/readable text/);
  });

  it("indexes PowerPoint table labels and values with the correct slide citation", async () => {
    const row = (a: string, b: string) => `<a:tr><a:tc>${paragraph(a)}</a:tc><a:tc>${paragraph(b)}</a:tc></a:tr>`;
    const bytes = await deck([slide(paragraph("Supplies")), slide(`<p:graphicFrame><a:tbl>
      ${row("Pencils", "18")}${row("Notebooks", "42")}</a:tbl></p:graphicFrame>`)]);
    const db = openDatabase(":memory:");
    try {
      const workspace = new ArtifactWorkspace(db, () => new Date("2026-01-01T00:00:00Z"));
      const files = new LocalFileProvider(workspace, db);
      const actor = { companyId: "shop", userId: "m", displayName: "Mel", role: "manager" as const };
      const prepared = await files.prepare("inventory.pptx", bytes);
      const file = workspace.put(actor, { name: prepared.name, mimeType: prepared.mimeType, bytes, kind: "upload" });
      expect(files.commitIndex(actor, file.id, prepared)).toMatchObject({ format: "pptx", slides: 2, truncated: false });
      expect(files.search(actor, "Notebooks").matches).toMatchObject([
        { location: "Slide 2", excerpt: "Pencils\t18\nNotebooks\t42" },
      ]);
      expect(files.search(actor, "Speaker").matches).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("honors one text budget for all visible slides and never cuts a surrogate pair", async () => {
    const long = slide(paragraph("x".repeat(MAX_INDEX_TEXT - 1)));
    const exact = await readSlidesText(await deck([long, slide(paragraph("y"))]));
    expect(exact.truncated).toBe(false);
    const clipped = await readSlidesText(await deck([long, slide(paragraph("📊 chart"))]));
    expect(clipped.truncated).toBe(true);
    expect(clipped.sections).toHaveLength(1);
    expect(clipped.sections[0].text.length).toBe(MAX_INDEX_TEXT - 1);
  });

  it("rejects missing and external slide references, duplicate slides, and non-slide targets", async () => {
    const content = [slide(paragraph("Draft"))];
    await expect(readSlidesText(await deck(content, [2]))).rejects.toThrow(/slide/i);
    await expect(readSlidesText(await deck(content, [1, 1]))).rejects.toThrow(/slide/i);
    for (const target of ['TargetMode="External" Target="slides/slide1.xml"', 'Target="notesSlides/notesSlide1.xml"']) {
      const bytes = await deck(content, [1], zip => zip.file("ppt/_rels/presentation.xml.rels",
        `<Relationships><Relationship Id="rId1" Type="relationships/slide" ${target}/></Relationships>`));
      await expect(readSlidesText(bytes)).rejects.toThrow(/slide/i);
    }
  });

  it("applies Office format checks and aborts before reading cancelled work", async () => {
    const content = [slide(paragraph("Draft"))];
    const macro = await deck(content, [1], zip => zip.file("ppt/vbaProject.bin", "fixture"));
    await expect(readSlidesText(macro)).rejects.toThrow(/macro/i);
    const macroType = await deck(content, [1], zip => zip.file("[Content_Types].xml",
      '<Types><Override ContentType="application/vnd.ms-powerpoint.presentation.macroEnabled.main+xml"/></Types>'));
    await expect(readSlidesText(macroType)).rejects.toThrow(/macro/i);
    await expect(readSlidesText(Buffer.from("legacy"))).rejects.toThrow(/Office ZIP/);
    await expect(readSlidesText(await deck(content), AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
  });
});
