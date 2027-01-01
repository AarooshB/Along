import { parentPort, workerData } from "node:worker_threads";
import { getDocumentProxy, getResolvedPDFJS } from "unpdf";

const MAX_PAGES = 80;
const MAX_TEXT = 180_000;

async function extract(bytes) {
  const pdf = await getDocumentProxy(bytes, {
    isEvalSupported: false,
    useSystemFonts: false,
    useWorkerFetch: false,
    disableFontFace: true,
    maxImageSize: 20_000_000,
    stopAtErrors: true,
    verbosity: 0,
  });
  try {
    const { info } = await pdf.getMetadata();
    const title = typeof info.Title === "string" ? info.Title.slice(0, 240) : undefined;
    const sections = [];
    const scanCandidates = [];
    const { OPS } = await getResolvedPDFJS();
    let room = MAX_TEXT;
    for (let number = 1; number <= Math.min(pdf.numPages, MAX_PAGES) && room; number++) {
      const page = await pdf.getPage(number);
      const reader = page.streamTextContent().getReader();
      let text = "";
      try {
        while (room) {
          const { done, value } = await reader.read();
          if (done) break;
          for (const item of value.items) {
            if (typeof item.str !== "string") continue;
            const part = `${item.str}${item.hasEOL ? "\n" : " "}`.slice(0, room);
            text += part;
            room -= part.length;
            if (!room) break;
          }
        }
      } finally {
        if (!room) await reader.cancel();
        reader.releaseLock();
      }
      const native = text.trim();
      if (native) sections.push({ location: `Page ${number}`, text: native });
      // Some scanners overlay just the page number or a running header on an image.
      if (!native) scanCandidates.push(number);
      else if (room && native.length < 100) {
        const ops = await page.getOperatorList().catch(() => null);
        if (ops?.fnArray.some(op => op === OPS.paintImageXObject || op === OPS.paintInlineImageXObject)) {
          scanCandidates.push(number);
        }
      }
      page.cleanup();
    }
    return { title, pages: pdf.numPages, sections, scanCandidates, truncated: !room || pdf.numPages > MAX_PAGES };
  } finally {
    await pdf.destroy();
  }
}

try {
  parentPort.postMessage({ result: await extract(workerData) });
} catch {
  parentPort.postMessage({ error: true });
}
