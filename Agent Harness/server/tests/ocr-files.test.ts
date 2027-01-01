import { execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import PDFDocument from "pdfkit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalFileProvider } from "../src/business/files";
import { ArtifactWorkspace } from "../src/business/workspace";
import { openDatabase, type DB } from "../src/local/db";

const actor = { companyId: "cafe", userId: "owner", role: "manager", displayName: "Owner" } as const;
const poppler = spawnSync("pdftoppm", ["-v"], { timeout: 3000 }).status === 0;
const languages = spawnSync("tesseract", ["--list-langs"], { encoding: "utf8", timeout: 3000 });
const ocr = poppler && languages.status === 0 && /^eng\s*$/m.test(languages.stdout);
let db: DB, workspace: ArtifactWorkspace, files: LocalFileProvider;
beforeEach(() => {
  db = openDatabase(":memory:");
  workspace = new ArtifactWorkspace(db);
  files = new LocalFileProvider(workspace, db);
});
afterEach(() => {
  vi.unstubAllEnvs();
  db.close();
});

async function pdf(draw: (doc: PDFKit.PDFDocument) => void) {
  const doc = new PDFDocument({ size: [540, 300], margin: 20 });
  const parts: Buffer[] = [];
  doc.on("data", part => parts.push(part));
  const end = once(doc, "end");
  draw(doc);
  doc.end();
  await end;
  return Buffer.concat(parts);
}

// Rasterize the printed text first so extraction cannot pass by reading the original text layer.
async function photo(format: "png" | "jpeg" = "png", text = "Inventory report") {
  const input = await pdf(doc => doc.fontSize(32).text(text, 45, 115));
  return execFileSync("pdftoppm", ["-singlefile", "-" + format, "-scale-to", "1300", "-"], { input, timeout: 5000 });
}

async function index(name: string, bytes: Buffer) {
  const prepared = await files.prepare(name, bytes);
  const { id } = workspace.put(actor, { name, kind: "upload", mimeType: prepared.mimeType, bytes });
  const metadata = files.commitIndex(actor, id, prepared);
  return { id, metadata };
}

describe("Local file OCR", () => {
  it("indexes short native PDF pages without needing OCR binaries", async () => {
    vi.stubEnv("PATH", "");
    const bytes = await pdf(doc => doc.text("Cover page").addPage().text("Appendix"));
    const { metadata, id } = await index("report.pdf", bytes);
    expect(metadata).toMatchObject({ pages: 2, truncated: false, indexedChunks: 2 });
    expect(metadata.ocrPages).toBeUndefined();
    expect((await files.read(actor, id)).matches.map(m => m.excerpt)).toEqual(["Cover page", "Appendix"]);
  });

  it.skipIf(!ocr)("merges native, image-only and short header pages in order, marking a blank page as unread", async () => {
    const scan = await photo();
    const bytes = await pdf(doc => {
      doc.text("Cover page");
      doc.addPage().image(scan, 0, 0, { width: 540 });
      doc.addPage().image(scan, 0, 0, { width: 540 }).fontSize(16).text("Appendix", 25, 20);
      doc.addPage();
      doc.addPage().text("Summary");
    });
    const { id, metadata } = await index("mixed.pdf", bytes);
    expect(metadata).toMatchObject({ pages: 5, ocrPages: [2, 3], unreadPages: [4], truncated: true });
    const { matches } = await files.read(actor, id);
    expect(matches.map(m => m.location)).toEqual(["Page 1", "Page 2", "Page 3", "Page 5"]);
    expect(matches[2].excerpt).toContain("Appendix");
    expect(files.search(actor, "Inventory").matches.map(m => m.location).sort()).toEqual(["Page 2", "Page 3"]);
    expect(files.search({ ...actor, companyId: "other" }, "Inventory").matches).toEqual([]);
  }, 15_000);

  it.skipIf(!ocr).each(["png", "jpeg"] as const)("indexes printed words from a %s photo as untrusted excerpts", async format => {
    const { id, metadata } = await index("scan." + format, await photo(format));
    expect(metadata).toMatchObject({ format: format === "jpeg" ? "jpg" : "png", ocrPages: [1], truncated: false });
    expect(files.search(actor, "Inventory")).toMatchObject({
      untrusted: true, matches: [{ fileId: id, location: "Image (OCR)", excerpt: expect.stringMatching(/Inventory report/i) }],
    });
  });

  it.skipIf(!poppler)("reports missing OCR, preserving native pages in a mixed PDF", async () => {
    const scan = await photo();
    const bytes = await pdf(doc => doc.text("Cover page").addPage().image(scan, 0, 0, { width: 540 }));
    vi.stubEnv("PATH", "");
    await expect(files.prepare("scan.png", scan)).rejects.toThrow(/local OCR/i);
    const result = await files.prepare("mixed.pdf", bytes);
    expect(result.metadata).toMatchObject({ pages: 2, unreadPages: [2], truncated: true });
    expect(result.chunks).toEqual([{ location: "Page 1", text: "Cover page" }]);
  });

  it.skipIf(!ocr)("cancels active OCR, bounds concurrency and releases capacity for the next image", async () => {
    const bytes = await photo();
    const controller = new AbortController();
    const stop = new Error("User cancelled the upload");
    const read = () => files.prepare("scan.png", bytes, controller.signal);
    const jobs = Promise.allSettled([read(), read(), read()]);
    controller.abort(stop);
    expect(await jobs).toMatchObject([
      { status: "rejected", reason: stop }, { status: "rejected", reason: stop },
      { status: "rejected", reason: { code: "unavailable" } },
    ]);
    expect((await files.prepare("retry.png", bytes)).chunks[0].text).toMatch(/Inventory/i);
  });

  it("rejects pre-cancelled jobs, invalid images and incorrect file types before indexing", async () => {
    const bad = Buffer.from("not an image");
    await expect(files.prepare("scan.png", bad, AbortSignal.abort(new Error("cancelled")))).rejects.toThrow("cancelled");
    await expect(files.prepare("scan.png", bad)).rejects.toThrow(/readable PNG or JPEG/i);
    await expect(files.prepare("scan.jpg", bad)).rejects.toThrow(/readable PNG or JPEG/i);
    const header = Buffer.from("89504e470d0a1a0a0000000d4948445200001388000013880802000000", "hex");
    await expect(files.prepare("large.png", header)).rejects.toThrow(/20 megapixels/i);
    await expect(files.prepare("renamed.jpg", header)).rejects.toThrow(/file type/i);
    expect(workspace.list(actor)).toEqual([]);
  });

  it.skipIf(!ocr)("returns a clear error when neither a photo nor a scanned PDF has printed text", async () => {
    const blank = await photo("png", "");
    await expect(files.prepare("blank.png", blank)).rejects.toThrow(/printed text/i);
    const bytes = await pdf(doc => doc.image(blank, 0, 0, { width: 540 }));
    await expect(files.prepare("blank.pdf", bytes)).rejects.toThrow(/any PDF page/i);
  });
});
