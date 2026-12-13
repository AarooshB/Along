import { addAbortSignal } from "node:stream";
import { SaxesParser } from "saxes";
import { fromBufferPromise } from "yauzl";
import { ToolInputError } from "../harness/toolRegistry";

const MAX_ENTRIES = 150;
const MAX_PART_BYTES = 6 * 1024 * 1024;
const MAX_EXPANDED_BYTES = 16 * 1024 * 1024;

export function decodeUtf8(bytes: Buffer): string {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (!/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(text)) return text;
  } catch {
    // Invalid UTF-8 is reported without quoting the original data.
  }
  throw new ToolInputError("The file does not contain valid UTF-8 text.");
}

/** Read Office XML parts in memory. ZIP paths are never extracted to disk. */
export async function readOfficeArchive(bytes: Buffer, signal?: AbortSignal): Promise<Map<string, Buffer>> {
  signal?.throwIfAborted();
  if (bytes.length < 4 || bytes.readUInt32LE(0) !== 0x04034b50) throw new ToolInputError("The file is not an Office ZIP package.");
  try {
    const zip = await fromBufferPromise(bytes, { strictFileNames: true, validateEntrySizes: true });
    try {
      if (zip.entryCount > MAX_ENTRIES) throw new ToolInputError("The Office package has too many parts.");
      const parts = new Map<string, Buffer>();
      const seen = new Set<string>();
      let expanded = 0;
      for await (const entry of zip.eachEntry()) {
        signal?.throwIfAborted();
        const name = entry.fileName;
        if (seen.has(name) || /[\u0000-\u001f]/u.test(name)) throw new ToolInputError("The Office package contains invalid part names.");
        seen.add(name);
        expanded += entry.uncompressedSize;
        if (entry.uncompressedSize > MAX_PART_BYTES || expanded > MAX_EXPANDED_BYTES) {
          throw new ToolInputError("The expanded Office package exceeds the size limit.");
        }
        if (entry.isEncrypted() || /(?:^|\/)vbaProject\.bin$/i.test(name)) {
          throw new ToolInputError("Encrypted and macro-enabled Office packages are unsupported.");
        }
        if (!/\.(?:xml|rels)$/i.test(name)) continue;
        const input = await zip.openReadStreamPromise(entry);
        const stream = signal ? addAbortSignal(signal, input) : input;
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of stream) {
          size += chunk.length;
          if (size > entry.uncompressedSize || size > MAX_PART_BYTES) {
            throw new ToolInputError("An Office part expanded beyond its declared size.");
          }
          chunks.push(chunk);
        }
        parts.set(name, Buffer.concat(chunks, size));
      }
      if (!parts.has("[Content_Types].xml")) throw new ToolInputError("The archive is missing Office content types.");
      return parts;
    } finally {
      zip.close();
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof ToolInputError) throw error;
    throw new ToolInputError("The Office package could not be opened safely.");
  }
}

interface XmlHandlers {
  open?(name: string, attributes: Record<string, string>): void;
  close?(name: string): void;
  text?(value: string): void;
}

export function readOfficeXml(bytes: Buffer | undefined, handlers: XmlHandlers, signal?: AbortSignal): void {
  if (!bytes) throw new ToolInputError("A required Office package part is missing.");
  const xml = decodeUtf8(bytes);
  const parser = new SaxesParser();
  let depth = 0;
  const local = (name: string) => name.slice(name.indexOf(":") + 1);
  parser.on("doctype", () => { throw new ToolInputError("Office XML document type declarations are unsupported."); });
  parser.on("error", () => { throw new ToolInputError("The Office package contains malformed XML."); });
  parser.on("opentag", (tag) => {
    if (++depth > 100) throw new ToolInputError("The Office package contains excessively nested XML.");
    handlers.open?.(local(tag.name), tag.attributes);
  });
  parser.on("closetag", (tag) => {
    depth--;
    handlers.close?.(local(tag.name));
  });
  parser.on("text", (value) => handlers.text?.(value));
  parser.on("cdata", (value) => handlers.text?.(value));
  for (let i = 0; i < xml.length; i += 16_384) {
    signal?.throwIfAborted();
    parser.write(xml.slice(i, i + 16_384));
  }
  parser.close();
}
