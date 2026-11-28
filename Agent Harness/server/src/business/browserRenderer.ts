/// <reference lib="dom" />
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import type { Browser, Page } from "playwright-core";
import { ServiceError } from "../contracts/errors";
import { ToolInputError } from "../harness/toolRegistry";
import type { BrowserRenderer, PageContent } from "./browser";
import type { BrowserDocument } from "./browserNetwork";

const require = createRequire(import.meta.url);
const FIELD_SELECTOR = "form input, form textarea";
const FIELD_TYPES = ["text", "email", "tel", "number", "url", "date", "search", "textarea"];
const SECRET_FIELD = /(?:pass(?:word|code)|\bpin\b|security code|credential|credit.card|card.number|cvv|cvc|ssn|social.security|bank.account|routing.number|token|api.key)/i;
const CSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'; frame-src 'none'">`;

/** Playwright only sees a bounded HTML snapshot. It never gets an online or authenticated context. */
export function createPlaywrightRenderer(executablePath?: string): BrowserRenderer {
  let chromium: typeof import("playwright-core")["chromium"] | undefined;
  try { chromium = (require("playwright-core") as typeof import("playwright-core")).chromium; }
  catch { /* The browser dependency is optional. */ }
  const executable = executablePath ?? chromium?.executablePath();
  const available = () => !!chromium && !!executable && existsSync(executable);

  async function withPage<T>(document: BrowserDocument, signal: AbortSignal | undefined, fn: (page: Page) => Promise<T>): Promise<T> {
    signal?.throwIfAborted();
    if (!available()) throw new ServiceError("unavailable", "A supported browser executable is required.");
    let browser: Browser | undefined;
    const abort = () => { void browser?.close().catch(() => {}); };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      browser = await chromium!.launch({ executablePath: executable, headless: true, chromiumSandbox: true,
        timeout: 5_000, env: { PATH: process.env.PATH ?? "" } });
      signal?.throwIfAborted();
      const context = await browser.newContext({ offline: true, javaScriptEnabled: false, serviceWorkers: "block", acceptDownloads: false });
      await context.route("**/*", (route) => route.abort("blockedbyclient"));
      await context.routeWebSocket("**/*", (socket) => { void socket.close(); });
      const page = await context.newPage();
      page.setDefaultTimeout(2_500);
      await page.setContent(`${CSP}${document.html}`, { waitUntil: "domcontentloaded", timeout: 2_500 });
      const result = await fn(page);
      if (page.url() !== "about:blank" || context.pages().length !== 1) {
        throw new ServiceError("conflict", "The page changed unexpectedly during browser inspection.");
      }
      signal?.throwIfAborted();
      return result;
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof ServiceError || error instanceof ToolInputError) throw error;
      throw new ServiceError("unavailable", "Playwright could not inspect this page in its restricted context.");
    } finally {
      signal?.removeEventListener("abort", abort);
      await browser?.close().catch(() => {});
    }
  }

  return {
    available,
    capture(document, signal) {
      return withPage(document, signal, capturePage);
    },
    fill(document, fields, signal) {
      return withPage(document, signal, async (page) => {
        const current = await capturePage(page);
        if (fields.some(({ index }) => !current.fields.some((field) => field.index === index))) {
          throw new ServiceError("conflict", "The page's available fields changed. Inspect it again.");
        }
        for (const { index, value } of fields) {
          signal?.throwIfAborted();
          const control = page.locator(FIELD_SELECTOR).nth(index);
          try { await control.fill(value); }
          catch {
            signal?.throwIfAborted();
            throw new ToolInputError("A field did not accept its value. Check the field type and try again.");
          }
          if (await control.inputValue() !== value) throw new ServiceError("conflict", "A staged form value could not be verified.");
        }
      });
    },
  };
}

function capturePage(page: Page): Promise<PageContent> {
  return page.evaluate(({ fieldSelector, fieldTypes, secretField }) => {
    const secret = new RegExp(secretField, "i");
    const visibility = {
      show(element: HTMLElement) {
        if (element.closest("[hidden], [aria-hidden=true], .sr-only, .visually-hidden, .screen-reader-text")) return false;
        const style = window.getComputedStyle(element);
        return element.getClientRects().length > 0 && style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0";
      },
    };
    const links = Array.from(document.querySelectorAll<HTMLAnchorElement>("a[href]:not([download])")).slice(0, 100)
      .filter(visibility.show).slice(0, 30).map((anchor) => ({ label: anchor.innerText.trim().slice(0, 160), href: anchor.getAttribute("href")!.slice(0, 2_000) }));
    const controls = Array.from(document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(fieldSelector)).slice(0, 80);
    const fields = controls.flatMap((control, index) => {
      if (!fieldTypes.includes(control.type) || control.disabled || control.readOnly || !visibility.show(control)) return [];
      const label = Array.from(control.labels ?? []).map((element) => element.innerText).join(" ").trim() ||
        control.getAttribute("aria-label") || control.getAttribute("placeholder") || control.name || `Field ${index + 1}`;
      if (secret.test(`${label} ${control.name} ${control.id} ${control.autocomplete}`)) return [];
      return [{ label: label.slice(0, 150), index, required: control.required, type: control.type }];
    }).slice(0, 8);
    const tableElement = Array.from(document.querySelectorAll<HTMLTableElement>("table")).slice(0, 10).find(visibility.show);
    const table = tableElement ? Array.from(tableElement.rows).filter(visibility.show).slice(0, 5).map((row) =>
      Array.from(row.cells).filter(visibility.show).slice(0, 4).map((cell) => cell.innerText.trim().slice(0, 100))) : [];
    const main = document.querySelector<HTMLElement>("main, article") ?? document.body;
    return { title: document.title.slice(0, 200), text: (main?.innerText ?? "").slice(0, 8_000), links, fields, table };
  }, { fieldSelector: FIELD_SELECTOR, fieldTypes: FIELD_TYPES, secretField: SECRET_FIELD.source });
}
