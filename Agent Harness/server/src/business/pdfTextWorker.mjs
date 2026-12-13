import { parentPort, workerData } from "node:worker_threads";
import { getDocumentProxy } from "unpdf";

const MAX_PAGES = 80;
const MAX_TEXT = 180_000;

async function extract(bytes) {
  const pdf = await getDocumentProxy(bytes, {
    isEvalSupported: false,
    useSystemFonts: false,
    useWorkerFetch: false,
    disableFontFace: true,
    stopAtErrors: true,
    verbosity: 0,
  });
  try {
    const { info } = await pdf.getMetadata();
    const title = typeof info.Title === "string" ? info.Title.slice(0, 240) : undefined;
    const sections = [];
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
        page.cleanup();
      }
      if (text.trim()) sections.push({ location: `Page ${number}`, text: text.trim() });
    }
    return { title, pages: pdf.numPages, sections, truncated: !room || pdf.numPages > MAX_PAGES };
  } finally {
    await pdf.destroy();
  }
}

try {
  parentPort.postMessage({ result: await extract(workerData) });
} catch {
  parentPort.postMessage({ error: true });
}
