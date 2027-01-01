import { execFile } from "node:child_process";
import { imageSize } from "image-size";
import { ServiceError } from "../contracts/errors";
import { ToolInputError } from "../harness/toolRegistry";

// Pipe bytes only. No upload names on the command line, temporary images, or cloud requests.
const MAX_SIDE = 2_100;
const MAX_PIXELS = 20_000_000;
const MAX_OCR_PAGES = 12;
const MAX_TEXT = 180_000;
let running = 0;
class OcrUnavailable extends ToolInputError {}

function run(program: "pdftoppm" | "tesseract", args: string[], input: Buffer, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<Buffer>((resolve, reject) => {
    const child = execFile(program, args, {
      signal, killSignal: "SIGKILL", encoding: "buffer",
      env: { PATH: process.env.PATH, OMP_THREAD_LIMIT: "1" },
      maxBuffer: program === "pdftoppm" ? MAX_SIDE ** 2 + 1024 : 512 * 1024,
    }, (err, output) => {
      if (!err) return resolve(output);
      if (signal.aborted) return reject(signal.reason);
      if (err.code === "ENOENT") return reject(new OcrUnavailable(
        "Reading scanned pages needs local OCR. Install Tesseract and Poppler or upload a PDF with selectable text."));
      reject(new ToolInputError("I couldn't read this image. Try a clearer scan or a PDF with selectable text."));
    });
    // A decoder can reject the input and close its pipe before the write finishes.
    child.stdin!.on("error", () => {}).end(input);
  });
}

async function withOcr<T>(signal: AbortSignal | undefined, read: (stop: AbortSignal) => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  if (running >= 2) throw new ServiceError("unavailable", "Image reading is busy. Try again shortly.");
  const deadline = AbortSignal.timeout(7_500);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  running++;
  try {
    return await read(stop);
  } catch (err) {
    signal?.throwIfAborted();
    if (deadline.aborted) throw new ToolInputError("Reading the scan took too long. Try fewer pages or a smaller image.");
    throw err;
  } finally {
    running--;
  }
}

async function recognize(bytes: Buffer, stop: AbortSignal) {
  const text = await run("tesseract", ["stdin", "stdout", "-l", "eng"], bytes, stop);
  return text.toString("utf8").trim();
}

export async function readPhoto(bytes: Buffer, format: "png" | "jpg", signal?: AbortSignal) {
  let image;
  try { image = imageSize(bytes); } catch { throw new ToolInputError("This is not a readable PNG or JPEG image."); }
  if (image.type !== format || !image.width || !image.height) throw new ToolInputError("The image does not match its file type.");
  if (image.width * image.height > MAX_PIXELS || Math.max(image.width, image.height) > 10_000) {
    throw new ToolInputError("Please resize the photo to 20 megapixels or less with neither side over 10,000 pixels.");
  }
  const text = await withOcr(signal, stop => recognize(bytes, stop));
  if (!text) throw new ToolInputError("I couldn't find printed text in this image. Try a clearer, upright photo.");
  return text;
}

export async function readScans(bytes: Buffer, pages: number[], signal?: AbortSignal) {
  const recognized = new Map<number, string>();
  if (!pages.length) return recognized;
  await withOcr(signal, async stop => {
    let remaining = MAX_TEXT;
    for (const page of pages.slice(0, MAX_OCR_PAGES)) {
      if (!remaining) break;
      try {
        const image = await run("pdftoppm", ["-gray", "-singlefile", "-scale-to", String(MAX_SIDE),
          "-f", String(page), "-l", String(page), "-"], bytes, stop);
        const text = await recognize(image, stop);
        if (text) {
          recognized.set(page, text.slice(0, remaining));
          remaining -= Math.min(remaining, text.length);
        }
      } catch (error) {
        signal?.throwIfAborted();
        // Preserve pages we already read. The caller flags every omitted page.
        if (stop.aborted) break;
        if (error instanceof OcrUnavailable) throw error;
      }
    }
  });
  return recognized;
}
