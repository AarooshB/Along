import { ToolInputError } from "../harness/toolRegistry";
import { MAX_INDEX_TEXT, type SourceSection } from "./documentRead";
import { readOfficeArchive, readOfficeXml } from "./officeArchive";

/** Only the top-level slide list determines order. Section extensions also contain sldId lists. */
function slidePaths(archive: Map<string, Buffer>, signal?: AbortSignal): string[] {
  const invalid = () => new ToolInputError("The presentation contains invalid slide references.");
  const ids = new Set<string>();
  const stack: string[] = [];
  readOfficeXml(archive.get("ppt/presentation.xml"), {
    open(tag, attrs) {
      if (!stack.length && tag !== "presentation") throw invalid();
      if (stack.length === 2 && stack[1] === "sldIdLst" && tag === "sldId") {
        const key = Object.keys(attrs).find(name => name.endsWith(":id"));
        if (!key || !attrs[key] || ids.has(attrs[key]) || ids.size >= archive.size) throw invalid();
        ids.add(attrs[key]);
      }
      stack.push(tag);
    },
    close() { stack.pop(); },
  }, signal);
  const paths = new Map<string, string>();
  const seen = new Set<string>();
  readOfficeXml(archive.get("ppt/_rels/presentation.xml.rels"), {
    open(tag, attrs) {
      if (tag !== "Relationship" || !ids.has(attrs.Id)) return;
      if (!attrs.Type?.endsWith("/slide") || !attrs.Target || attrs.TargetMode === "External") throw invalid();
      const path = attrs.Target.startsWith("/") ? attrs.Target.slice(1) : "ppt/" + attrs.Target.replace(/^\.\//, "");
      if (!/^ppt\/slides\/[^/\\]+\.xml$/i.test(path) || !archive.has(path) || paths.has(attrs.Id) || seen.has(path)) throw invalid();
      paths.set(attrs.Id, path);
      seen.add(path);
    },
  }, signal);
  if (paths.size !== ids.size) throw invalid();
  return Array.from(ids, id => paths.get(id)!);
}

export async function readSlidesText(bytes: Buffer, signal?: AbortSignal): Promise<{
  sections: SourceSection[]; slides: number; truncated: boolean;
}> {
  const archive = await readOfficeArchive(bytes, signal);
  readOfficeXml(archive.get("[Content_Types].xml"), {
    open(_tag, attrs) {
      if (/macroEnabled/i.test(attrs.ContentType)) throw new ToolInputError("Macro-enabled presentations are unsupported.");
    },
  }, signal);
  const paths = slidePaths(archive, signal);
  const sections: SourceSection[] = [];
  let remaining = MAX_INDEX_TEXT;
  let truncated = false;
  for (const [index, path] of paths.entries()) {
    let first = true, hidden = false, reading = false, graphic = false;
    let text = "", separator = "";
    function append(value: string) {
      if (!value) return;
      const part = separator + value;
      separator = "";
      if (part.length > remaining) {
        truncated = true;
        text += part.slice(0, remaining).replace(/[\uD800-\uDBFF]$/, "");
        remaining = 0;
      } else {
        text += part;
        remaining -= part.length;
      }
    }
    readOfficeXml(archive.get(path), {
      open(tag, attrs) {
        if (first) {
          if (tag !== "sld") throw new ToolInputError("The presentation contains an invalid slide.");
          hidden = /^(?:0|false|off)$/i.test(attrs.show);
          first = false;
        }
        if (hidden) return;
        if (tag === "pic" || tag === "blip" || tag === "graphicFrame") graphic = true;
        if (tag === "t") reading = true;
        if (tag === "br") append("\n");
      },
      text(value) { if (reading) append(value); },
      close(tag) {
        if (tag === "t") reading = false;
        // Join adjacent runs without spaces. Only separate whole paragraphs and table cells.
        if (text && (tag === "p" || tag === "tr")) separator = "\n";
        if (text && tag === "tc") separator = "\t";
      },
    }, signal);
    if (text.trim()) sections.push({ location: `Slide ${index + 1}`, text: text.trim() });
    else if (graphic) truncated = true;
  }
  if (!sections.length) throw new ToolInputError("No visible PowerPoint slide has readable text. For image-only slides, export the presentation to PDF.");
  return { sections, slides: paths.length, truncated };
}
