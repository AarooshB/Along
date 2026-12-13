/**
 * Readable-text extraction from HTML without dependencies.
 *
 * 1. Comments and raw-text elements (script, style, svg, iframe, ...) are cut with regexes.
 * 2. A tokenizer walks tags/text. Boilerplate elements (nav, header, footer, aside, form, ...),
 *    elements whose class/id looks like ads/cookie banners/menus, and HIDDEN elements (hidden
 *    attribute, aria-hidden="true", display:none, visibility:hidden — a classic prompt-injection
 *    hiding spot) are skipped by tag-balancing: we count nested open/close tags of the same name.
 * 3. If the page has <main> or <article>, only their text is kept (falls back to the whole page
 *    when that yields almost nothing).
 * 4. Headings become "# " lines, list items "- ", table cells are joined with " | ".
 */
import { decodeEntities, toIsoDate } from "./util";

export interface ExtractedPage {
  title: string;
  text: string;
  truncated: boolean;
  publishedDate?: string;
}

const RAW_TEXT = ["script", "style", "noscript", "svg", "iframe", "template", "textarea", "math", "object", "canvas"];
const RAW_TEXT_OPEN = new RegExp(`<(${RAW_TEXT.join("|")})\\b`, "gi");
/** Hostile pages can be built to make backtracking regexes quadratic; extraction only ever sees this much HTML. */
const MAX_HTML_CHARS = 400_000;
const SKIP_TAGS = new Set(["nav", "footer", "aside", "form", "button", "select", "dialog"]);
const VOID = new Set(["br", "img", "input", "meta", "link", "hr", "wbr", "source", "area", "col", "embed", "param", "track", "base"]);
const BLOCK = new Set([
  "p", "div", "section", "article", "main", "br", "tr", "table", "ul", "ol", "dl", "dt", "dd", "blockquote", "pre",
  "figure", "figcaption", "address", "hr", "header", "li", "h1", "h2", "h3", "h4", "h5", "h6", "tbody", "thead",
]);
const BOILERPLATE_NAME =
  /(^|[-_\s])(ads?|advert\w*|sponsor\w*|promo\w*|cookies?|consent|banner|popup|modal|newsletter|subscribe|social|share|sharing|sidebar|menu|navbar|breadcrumbs?|related|comments?)([-_\s]|$)/i;

// Every class excludes "<", so an unclosed tag start fails at the next "<" instead of scanning to
// the end of the page (linear time on adversarial input; see the timing test).
const TOKEN_RE = /<![^<>]*>|<\?[^<>]*>|<(\/?)([a-zA-Z][\w:-]*)((?:[^<>"']|"[^"<]*"|'[^'<]*')*)>|[^<]+|</g;
const ATTR_RE = /([^\s"'>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

function parseAttrs(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of s.matchAll(ATTR_RE)) out[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? "";
  return out;
}

function isHidden(a: Record<string, string>): boolean {
  if ("hidden" in a) return true;
  if ((a["aria-hidden"] ?? "").toLowerCase() === "true") return true;
  const style = (a.style ?? "").toLowerCase().replace(/\s+/g, "");
  if (/display:none|visibility:hidden|font-size:0(?![.\d])|opacity:0(?![.\d])|(?:left|top|text-indent):-\d{3,}|clip:rect\(0|(?:width|height):0(?:px)?;.*overflow:hidden/.test(style)) return true;
  // Common "screen-reader only" utility classes hide text visually: treat as hidden on untrusted pages.
  return (a.class ?? "").split(/\s+/).some((c) => /^(?:sr-only|visually-hidden|visuallyhidden|screen-reader-text|hidden|d-none|is-hidden|invisible)$/i.test(c));
}

function isBoilerplate(a: Record<string, string>): boolean {
  const role = (a.role ?? "").toLowerCase();
  if (["navigation", "banner", "contentinfo", "complementary", "search", "dialog", "alertdialog"].includes(role)) return true;
  return [a.class, a.id].some((v) => v && v.split(/\s+/).some((tok) => BOILERPLATE_NAME.test(tok)));
}

function extractPublishedDate(html: string): string | undefined {
  const patterns = [
    /<meta\b[^<>]*(?:property|name|itemprop)\s*=\s*["'](?:article:published_time|datePublished|date|pubdate|publish-date|og:published_time|dc\.date)["'][^<>]*>/i,
  ];
  for (const re of patterns) {
    const tag = html.match(re)?.[0];
    const content = tag?.match(/content\s*=\s*["']([^"']+)["']/i)?.[1];
    const d = toIsoDate(content);
    if (d) return d;
  }
  const ld = html.match(/"datePublished"\s*:\s*"([^"<]{1,40})"/i)?.[1];
  if (toIsoDate(ld)) return toIsoDate(ld);
  const time = html.match(/<time\b[^<>]*datetime\s*=\s*["']([^"'<>]+)["']/i)?.[1];
  return toIsoDate(time);
}

/** Walk the tokens and produce text. `scoped` = only keep text inside <main>/<article>. */
function walk(html: string, scoped: boolean): { text: string; title: string } {
  let out = "";
  let title = "";
  let inTitle = false;
  let skipTag: string | null = null;
  let skipDepth = 0;
  let scopeDepth = 0;
  const emit = (s: string) => {
    if (!scoped || scopeDepth > 0) out += s;
  };
  for (const m of html.matchAll(TOKEN_RE)) {
    const tok = m[0];
    if (m[2] === undefined) {
      if (tok.startsWith("<!") || tok.startsWith("<?")) continue;
      if (skipTag) continue;
      const text = tok.replace(/\s+/g, " ");
      if (inTitle) title += text;
      else emit(decodeEntities(text));
      continue;
    }
    const closing = m[1] === "/";
    const tag = m[2].toLowerCase();
    const selfClosing = /\/\s*$/.test(m[3]) || VOID.has(tag);
    if (skipTag) {
      if (tag === skipTag && !selfClosing) skipDepth += closing ? -1 : 1;
      if (skipDepth === 0) skipTag = null;
      continue;
    }
    if (tag === "title") {
      inTitle = !closing;
      continue;
    }
    if (!closing) {
      const attrs = parseAttrs(m[3]);
      const drop =
        SKIP_TAGS.has(tag) || (tag === "header" && scopeDepth === 0) || isHidden(attrs) || (tag !== "main" && tag !== "body" && isBoilerplate(attrs));
      if (drop) {
        if (!selfClosing) {
          skipTag = tag;
          skipDepth = 1;
        }
        continue;
      }
    }
    if (tag === "main" || tag === "article") scopeDepth = Math.max(0, scopeDepth + (closing ? -1 : 1));
    if (/^h[1-6]$/.test(tag)) {
      emit(closing ? "\n" : `\n${"#".repeat(Math.min(3, Number(tag[1])))} `);
    } else if (tag === "li" && !closing) {
      emit("\n- ");
    } else if ((tag === "td" || tag === "th") && !closing) {
      emit(" | ");
    } else if (BLOCK.has(tag)) {
      emit("\n");
    }
  }
  return { text: out, title: decodeEntities(title).replace(/\s+/g, " ").trim() };
}

function tidy(raw: string): string {
  const lines: string[] = [];
  for (let line of raw.split("\n")) {
    line = line.replace(/[ \t ]+/g, " ").trim();
    line = line.replace(/^\|\s*/, "").replace(/\s*\|$/, "").trim(); // table row edges
    if (/^(#+|-)$/.test(line)) continue;
    if (line.length < 2) continue;
    if (lines[lines.length - 1] === line) continue;
    lines.push(line);
  }
  return lines.join("\n");
}

/** Cut text at maxChars on a line or sentence boundary (falls back to a word boundary). */
export function truncateText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  const cut = text.slice(0, maxChars);
  const boundary = Math.max(cut.lastIndexOf("\n"), cut.lastIndexOf(". ") + 1, cut.lastIndexOf("! ") + 1, cut.lastIndexOf("? ") + 1);
  if (boundary > maxChars * 0.5) return { text: cut.slice(0, boundary).trimEnd(), truncated: true };
  const space = cut.lastIndexOf(" ");
  return { text: (space > maxChars * 0.5 ? cut.slice(0, space) : cut).trimEnd(), truncated: true };
}

export function extractReadable(html: string, opts: { maxChars: number }): ExtractedPage {
  html = html.slice(0, MAX_HTML_CHARS);
  const publishedDate = extractPublishedDate(html.slice(0, 64_000));
  const cleaned = stripRawText(stripComments(html));
  const hasScope = /<(main|article)\b/i.test(cleaned);
  let { text, title } = walk(cleaned, hasScope);
  text = tidy(text);
  if (hasScope && text.length < 200) {
    const whole = walk(cleaned, false);
    const wholeText = tidy(whole.text);
    if (wholeText.length > text.length) text = wholeText;
  }
  const t = truncateText(text, opts.maxChars);
  return { title, text: t.text, truncated: t.truncated, ...(publishedDate ? { publishedDate } : {}) };
}

/** Remove <!-- comments --> in one forward pass (an unclosed comment drops the rest). */
function stripComments(html: string): string {
  let out = "";
  let i = 0;
  for (;;) {
    const start = html.indexOf("<!--", i);
    if (start < 0) return out + html.slice(i);
    out += html.slice(i, start) + " ";
    const end = html.indexOf("-->", start + 4);
    if (end < 0) return out;
    i = end + 3;
  }
}

/** Remove <script>, <style>, ... elements in one forward pass (an unclosed one drops the rest). */
function stripRawText(html: string): string {
  let out = "";
  let i = 0;
  const lower = html.toLowerCase();
  for (;;) {
    RAW_TEXT_OPEN.lastIndex = i;
    const m = RAW_TEXT_OPEN.exec(html);
    if (!m) return out + html.slice(i);
    out += html.slice(i, m.index) + " ";
    const end = lower.indexOf(`</${m[1].toLowerCase()}`, m.index + m[0].length);
    if (end < 0) return out;
    const close = html.indexOf(">", end);
    if (close < 0) return out;
    i = close + 1;
  }
}
