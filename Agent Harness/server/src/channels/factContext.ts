/** Normalize one short question. Leave drafts, quoted text and multi-line requests to their own routes. */
export function readText(text: string): string {
  if (text.length > 220 || /[\r\n;]|^(?:\s*[>"“‘'«`])/.test(text)) return "";
  return text.toLowerCase().replace(/’/g, "'").trim().replace(/\s+/g, " ")
    .replace(/^(?:(?:please|pls|just|can you|could you|would you|can you check|hey along)[, ]+)+/, "")
    .replace(/[?!.]+$/, "").replace(/,? (?:please|pls)$/, "").trim();
}
