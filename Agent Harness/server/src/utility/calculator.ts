/**
 * Deterministic calculator engine: a tokenizer + recursive-descent parser. No eval / Function / vm.
 *
 * Supports arithmetic (+ - * / ^, x/× as multiply, ÷), percentages with calculator conventions,
 * a few math and financial functions, and unit conversions ("5 mi to km"). Errors are thrown as
 * CalcError with messages written for a small model to act on.
 */

export class CalcError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CalcError";
  }
}

export interface CalcResult {
  value: number;
  unit?: string;
  formatted: string;
  normalized: string;
}

export const MAX_INPUT_LENGTH = 300;
export const MAX_TOKENS = 200;
export const MAX_DEPTH = 30;
export const MAX_POWER_RESULT = 1e15;

const UNKNOWN_HINT = "Use numbers only; ask the user for missing numbers.";

// ───────────── Units ─────────────

type Dimension = "length" | "mass" | "volume" | "time" | "temperature" | "area" | "data";
interface UnitDef {
  canonical: string;
  dim: Dimension;
  /** Multiply by this to get the dimension's base unit (not used for temperature). */
  factor: number;
}

const UNITS = new Map<string, UnitDef>();
function unit(dim: Dimension, canonical: string, factor: number, ...aliases: string[]) {
  const def = { canonical, dim, factor };
  for (const a of [canonical, ...aliases]) UNITS.set(a, def);
}
// length (base: metre)
unit("length", "mm", 0.001, "millimeter", "millimeters", "millimetre", "millimetres");
unit("length", "cm", 0.01, "centimeter", "centimeters", "centimetre", "centimetres");
unit("length", "m", 1, "meter", "meters", "metre", "metres");
unit("length", "km", 1000, "kilometer", "kilometers", "kilometre", "kilometres", "kms");
unit("length", "in", 0.0254, "inch", "inches");
unit("length", "ft", 0.3048, "foot", "feet");
unit("length", "yd", 0.9144, "yard", "yards", "yds");
unit("length", "mi", 1609.344, "mile", "miles");
// mass (base: gram)
unit("mass", "g", 1, "gram", "grams");
unit("mass", "kg", 1000, "kilogram", "kilograms", "kilo", "kilos", "kgs");
unit("mass", "oz", 28.349523125, "ounce", "ounces");
unit("mass", "lb", 453.59237, "lbs", "pound", "pounds");
// volume (base: millilitre)
unit("volume", "ml", 1, "milliliter", "milliliters", "millilitre", "millilitres");
unit("volume", "l", 1000, "liter", "liters", "litre", "litres");
unit("volume", "gal", 3785.411784, "gallon", "gallons");
unit("volume", "qt", 946.352946, "quart", "quarts");
unit("volume", "cup", 236.5882365, "cups");
unit("volume", "floz", 29.5735295625);
// time (base: second)
unit("time", "s", 1, "sec", "secs", "second", "seconds");
unit("time", "min", 60, "mins", "minute", "minutes");
unit("time", "h", 3600, "hr", "hrs", "hour", "hours");
unit("time", "day", 86400, "days");
unit("time", "week", 604800, "weeks", "wk", "wks");
// temperature (special-cased)
unit("temperature", "c", 1, "celsius", "centigrade");
unit("temperature", "f", 1, "fahrenheit");
unit("temperature", "k", 1, "kelvin");
// area (base: square metre)
unit("area", "sqft", 0.09290304);
unit("area", "sqm", 1);
// data (base: byte, decimal SI multiples)
unit("data", "kb", 1e3);
unit("data", "mb", 1e6);
unit("data", "gb", 1e9);
unit("data", "tb", 1e12);

/** Multi-word unit phrases rewritten to single tokens before tokenizing. */
const UNIT_PHRASES: [RegExp, string][] = [
  [/\b(?:square|sq\.?)\s*(?:feet|foot|ft)\b/g, "sqft"],
  [/\b(?:square|sq\.?)\s*(?:meters?|metres?|m)\b/g, "sqm"],
  [/\b(?:fluid|fl\.?)\s*(?:ounces?|oz)\b/g, "floz"],
  [/\bdegrees?\s+(celsius|fahrenheit|kelvin|c|f|k)\b/g, "$1"],
  [/°\s*([cfk])\b/g, "$1"],
];

const UNIT_LABELS: Record<string, string> = { c: "°C", f: "°F", k: "K" };

function toTemperatureKelvin(v: number, u: string): number {
  if (u === "c") return v + 273.15;
  if (u === "f") return ((v - 32) * 5) / 9 + 273.15;
  return v;
}
function fromTemperatureKelvin(k: number, u: string): number {
  if (u === "c") return k - 273.15;
  if (u === "f") return ((k - 273.15) * 9) / 5 + 32;
  return k;
}

export function convertUnits(value: number, from: string, to: string): { value: number; unit: string } {
  const a = UNITS.get(from);
  const b = UNITS.get(to);
  if (!a) throw new CalcError(`Unknown unit '${from}'.`);
  if (!b) throw new CalcError(`Unknown unit '${to}'.`);
  if (a.dim !== b.dim) throw new CalcError(`Cannot convert ${a.dim} (${a.canonical}) to ${b.dim} (${b.canonical}).`);
  const out =
    a.dim === "temperature"
      ? fromTemperatureKelvin(toTemperatureKelvin(value, a.canonical), b.canonical)
      : (value * a.factor) / b.factor;
  return { value: checkFinite(out), unit: b.canonical };
}

// ───────────── Tokenizer ─────────────

type Token =
  | { t: "num"; v: number; dollar: boolean; text: string }
  | { t: "op"; v: "+" | "-" | "*" | "/" | "^" | "%" }
  | { t: "lp" }
  | { t: "rp" }
  | { t: "comma" }
  | { t: "id"; v: string };

const NUM_THOUSANDS = /^\d{1,3}(?:,\d{3})+(?:\.\d+)?/;
const NUM_PLAIN = /^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?/;

function tokenize(src: string): Token[] {
  const tokens: Token[] = [];
  // Stack of "is this paren a function call" so commas inside f(...) separate arguments.
  const parenIsCall: boolean[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    let dollar = false;
    let j = i;
    if (ch === "$") {
      dollar = true;
      j++;
      while (j < src.length && src[j] === " ") j++;
    }
    const rest = src.slice(j);
    if (/^(?:\d|\.\d)/.test(rest)) {
      const inCall = parenIsCall.length > 0 && parenIsCall[parenIsCall.length - 1];
      let m = !inCall ? NUM_THOUSANDS.exec(rest) : null;
      // Only treat "1,234" as one number when the next char doesn't continue a digit run.
      if (m && /^\d/.test(rest.slice(m[0].length))) m = null;
      if (!m) m = NUM_PLAIN.exec(rest);
      if (!m) throw new CalcError(`Could not read the number near "${rest.slice(0, 10)}".`);
      const text = m[0];
      const v = Number(text.replace(/,/g, ""));
      if (!Number.isFinite(v)) throw new CalcError(`Number too large: ${text}.`);
      tokens.push({ t: "num", v, dollar, text: (dollar ? "$" : "") + text });
      i = j + text.length;
    } else if (dollar) {
      throw new CalcError("A '$' must be followed by a number.");
    } else if ("+-*/^%".includes(ch)) {
      if (ch === "*" && src[i + 1] === "*") {
        tokens.push({ t: "op", v: "^" });
        i += 2;
        continue;
      }
      tokens.push({ t: "op", v: ch as "+" });
      i++;
    } else if (ch === "×" || ch === "·") {
      tokens.push({ t: "op", v: "*" });
      i++;
    } else if (ch === "÷") {
      tokens.push({ t: "op", v: "/" });
      i++;
    } else if (ch === "(") {
      const prev = tokens[tokens.length - 1];
      parenIsCall.push(prev?.t === "id");
      tokens.push({ t: "lp" });
      i++;
    } else if (ch === ")") {
      parenIsCall.pop();
      tokens.push({ t: "rp" });
      i++;
    } else if (ch === ",") {
      tokens.push({ t: "comma" });
      i++;
    } else if (/[a-z]/i.test(ch)) {
      const m = /^[a-z]+/i.exec(src.slice(i))!;
      tokens.push({ t: "id", v: m[0].toLowerCase() });
      i += m[0].length;
    } else {
      throw new CalcError(`Unexpected character '${ch}'. ${UNKNOWN_HINT}`);
    }
    if (tokens.length > MAX_TOKENS) throw new CalcError(`Expression is too long (max ${MAX_TOKENS} parts).`);
  }
  return tokens;
}

// ───────────── Values ─────────────

interface Val {
  v: number;
  /** Came straight from a postfix "%" (drives "+ 15%" and "15% of" conventions). */
  pct?: boolean;
  /** Display as a percentage (v is a fraction). */
  showPct?: boolean;
  /** Format with 2 decimals. */
  money?: boolean;
  /** Prefix "$". */
  dollar?: boolean;
}

function checkFinite(v: number): number {
  if (!Number.isFinite(v)) throw new CalcError("Result is too large or undefined.");
  return Object.is(v, -0) ? 0 : v;
}

const num = (v: number, from: Val[] = []): Val => ({
  v: checkFinite(v),
  money: from.some((f) => f.money),
  dollar: from.some((f) => f.dollar),
});

/** Rates/percent args: 5% or 0.05; a bare number >= 1 (e.g. 5) is read as a percent. */
function asRate(a: Val): number {
  if (a.pct) return a.v;
  return Math.abs(a.v) >= 1 ? a.v / 100 : a.v;
}

function positiveCount(a: Val, name: string, what: string): number {
  if (!(a.v > 0)) throw new CalcError(`${name}: ${what} must be greater than 0.`);
  return a.v;
}

type Fn = { min: number; max: number; run: (args: Val[]) => Val };
const FUNCTIONS = new Map<string, Fn>();
const one = (f: (x: number) => number) => ({ min: 1, max: 1, run: (a: Val[]) => num(f(a[0].v), a) });

FUNCTIONS.set("round", {
  min: 1,
  max: 2,
  run: (a) => {
    const d = a.length > 1 ? a[1].v : 0;
    if (!Number.isInteger(d) || d < 0 || d > 10) throw new CalcError("round: decimals must be a whole number 0-10.");
    const f = 10 ** d;
    return num(Math.round((a[0].v + Number.EPSILON * Math.sign(a[0].v)) * f) / f, [a[0]]);
  },
});
FUNCTIONS.set("floor", one(Math.floor));
FUNCTIONS.set("ceil", one(Math.ceil));
FUNCTIONS.set("abs", one(Math.abs));
FUNCTIONS.set("sqrt", {
  min: 1,
  max: 1,
  run: (a) => {
    if (a[0].v < 0) throw new CalcError("sqrt of a negative number is not defined.");
    return num(Math.sqrt(a[0].v), a);
  },
});
const MANY = 100;
FUNCTIONS.set("min", { min: 1, max: MANY, run: (a) => num(Math.min(...a.map((x) => x.v)), a) });
FUNCTIONS.set("max", { min: 1, max: MANY, run: (a) => num(Math.max(...a.map((x) => x.v)), a) });
FUNCTIONS.set("sum", { min: 1, max: MANY, run: (a) => num(a.reduce((s, x) => s + x.v, 0), a) });
const avg: Fn = { min: 1, max: MANY, run: (a) => num(a.reduce((s, x) => s + x.v, 0) / a.length, a) };
FUNCTIONS.set("avg", avg);
FUNCTIONS.set("mean", avg);
FUNCTIONS.set("average", avg);

const money = (v: number, from: Val[]): Val => ({ ...num(v, from), money: true });

FUNCTIONS.set("pmt", {
  min: 3,
  max: 3,
  run: (a) => {
    const r = asRate(a[0]);
    const n = positiveCount(a[1], "pmt", "periods");
    const p = a[2].v;
    const pay = r === 0 ? p / n : (p * r) / (1 - (1 + r) ** -n);
    return money(pay, [a[2]]);
  },
});
FUNCTIONS.set("fv", {
  min: 3,
  max: 4,
  run: (a) => {
    const r = asRate(a[0]);
    const n = positiveCount(a[1], "fv", "periods");
    const pay = a[2].v;
    const pv = a[3]?.v ?? 0;
    const g = (1 + r) ** n;
    return money(r === 0 ? pv + pay * n : pv * g + (pay * (g - 1)) / r, a.slice(2));
  },
});
FUNCTIONS.set("pv", {
  min: 3,
  max: 3,
  run: (a) => {
    const r = asRate(a[0]);
    const n = positiveCount(a[1], "pv", "periods");
    const pay = a[2].v;
    return money(r === 0 ? pay * n : (pay * (1 - (1 + r) ** -n)) / r, [a[2]]);
  },
});
FUNCTIONS.set("compound", {
  min: 3,
  max: 4,
  run: (a) => {
    const p = a[0].v;
    const r = asRate(a[1]);
    const years = a[2].v;
    if (years < 0) throw new CalcError("compound: years must not be negative.");
    const m = a.length > 3 ? positiveCount(a[3], "compound", "timesPerYear") : 1;
    return money(p * (1 + r / m) ** (m * years), [a[0]]);
  },
});
FUNCTIONS.set("margin", {
  min: 2,
  max: 2,
  run: (a) => {
    const [cost, price] = a;
    if (price.v === 0) throw new CalcError("Division by zero");
    return { v: checkFinite((price.v - cost.v) / price.v), showPct: true };
  },
});
FUNCTIONS.set("markup", {
  min: 2,
  max: 2,
  run: (a) => money(a[0].v * (1 + asRate(a[1])), [a[0]]),
});

const CONSTANTS = new Map<string, number>([["pi", Math.PI]]);

// ───────────── Parser ─────────────

class Parser {
  private pos = 0;
  private depth = 0;
  constructor(private readonly tokens: Token[]) {}

  parseAll(): Val {
    if (this.tokens.length === 0) throw new CalcError("Empty expression. Give a calculation using numbers.");
    const v = this.expr();
    if (this.pos < this.tokens.length) this.unexpected(this.tokens[this.pos]);
    return v;
  }

  private peek(): Token | undefined {
    return this.tokens[this.pos];
  }

  private unexpected(tok: Token | undefined): never {
    if (!tok) throw new CalcError("The expression ends too early (missing a number or ')').");
    if (tok.t === "id") throw unknownWord(tok.v);
    const show = tok.t === "num" ? tok.text : tok.t === "op" ? tok.v : tok.t === "lp" ? "(" : tok.t === "rp" ? ")" : ",";
    throw new CalcError(`Unexpected '${show}' in the expression.`);
  }

  private isMulOp(tok: Token | undefined, left: Val): "*" | "/" | "of" | undefined {
    if (!tok) return undefined;
    if (tok.t === "op" && (tok.v === "*" || tok.v === "/")) return tok.v;
    if (tok.t === "id" && tok.v === "x") return "*";
    if (tok.t === "id" && tok.v === "of" && left.pct) return "of";
    return undefined;
  }

  private expr(): Val {
    let left = this.term();
    for (;;) {
      const tok = this.peek();
      if (!tok || tok.t !== "op" || (tok.v !== "+" && tok.v !== "-")) return left;
      this.pos++;
      const right = this.term();
      const sign = tok.v === "+" ? 1 : -1;
      if (right.pct && !left.pct) {
        // Calculator convention: 4200 + 15% = 4200 * 1.15
        left = num(left.v * (1 + sign * right.v), [left]);
      } else {
        const out = num(left.v + sign * right.v, [left, right]);
        if (left.pct && right.pct) {
          out.pct = true;
          out.showPct = true;
        }
        left = out;
      }
    }
  }

  private term(): Val {
    let left = this.unary();
    for (;;) {
      const op = this.isMulOp(this.peek(), left);
      if (!op) return left;
      this.pos++;
      const right = this.unary();
      if (op === "/") {
        if (right.v === 0) throw new CalcError("Division by zero");
        const out = num(left.v / right.v, [left, right]);
        if (left.dollar && right.dollar) out.dollar = out.money = false;
        left = out;
      } else {
        left = num(left.v * right.v, [left, right]);
      }
    }
  }

  private unary(): Val {
    const tok = this.peek();
    if (tok?.t === "op" && (tok.v === "-" || tok.v === "+")) {
      this.pos++;
      this.enter();
      const inner = this.unary();
      this.depth--;
      return tok.v === "-" ? { ...inner, v: checkFinite(-inner.v) } : inner;
    }
    return this.power();
  }

  private power(): Val {
    const base = this.postfix();
    const tok = this.peek();
    if (tok?.t === "op" && tok.v === "^") {
      this.pos++;
      this.enter();
      const exp = this.unary(); // right-associative
      this.depth--;
      const v = base.v ** exp.v;
      if (Number.isNaN(v)) throw new CalcError("That power is not a real number.");
      if (!Number.isFinite(v) || Math.abs(v) > MAX_POWER_RESULT) {
        throw new CalcError(`Result is too large (limit ${MAX_POWER_RESULT.toExponential()}).`);
      }
      return num(v, [base]);
    }
    return base;
  }

  private postfix(): Val {
    const v = this.primary();
    const tok = this.peek();
    if (tok?.t === "op" && tok.v === "%") {
      this.pos++;
      return { v: checkFinite(v.v / 100), pct: true, showPct: true };
    }
    return v;
  }

  private enter() {
    if (++this.depth > MAX_DEPTH) throw new CalcError(`Expression is nested too deeply (max ${MAX_DEPTH}).`);
  }

  private primary(): Val {
    const tok = this.peek();
    if (!tok) this.unexpected(tok);
    if (tok.t === "num") {
      this.pos++;
      return { v: tok.v, dollar: tok.dollar, money: tok.dollar };
    }
    if (tok.t === "lp") {
      this.pos++;
      this.enter();
      const v = this.expr();
      this.depth--;
      this.expect("rp", ")");
      return v;
    }
    if (tok.t === "id") {
      const fn = FUNCTIONS.get(tok.v);
      const next = this.tokens[this.pos + 1];
      if (fn && next?.t === "lp") {
        this.pos += 2;
        this.enter();
        const args: Val[] = [];
        if (this.peek()?.t !== "rp") {
          args.push(this.expr());
          while (this.peek()?.t === "comma") {
            this.pos++;
            args.push(this.expr());
          }
        }
        this.depth--;
        this.expect("rp", ")");
        if (args.length < fn.min || args.length > fn.max) {
          const want = fn.min === fn.max ? `${fn.min}` : fn.max === MANY ? `at least ${fn.min}` : `${fn.min}-${fn.max}`;
          throw new CalcError(`${tok.v}() takes ${want} argument(s), got ${args.length}.`);
        }
        return fn.run(args);
      }
      const c = CONSTANTS.get(tok.v);
      if (c !== undefined) {
        this.pos++;
        return { v: c };
      }
      throw unknownWord(tok.v);
    }
    this.unexpected(tok);
  }

  private expect(t: "rp", show: string) {
    const tok = this.peek();
    if (tok?.t !== t) throw new CalcError(`Missing '${show}'.`);
    this.pos++;
  }
}

function unknownWord(word: string): CalcError {
  if (FUNCTIONS.has(word)) return new CalcError(`${word} needs parentheses, e.g. ${word}(...).`);
  return new CalcError(`Unknown value '${word}'. ${UNKNOWN_HINT}`);
}

// ───────────── Formatting ─────────────

function formatNumber(v: number): string {
  const r = Number(v.toPrecision(10));
  const abs = Math.abs(r);
  if (abs !== 0 && (abs >= 1e21 || abs < 1e-6)) return r.toPrecision(10).replace(/\.?0+e/, "e");
  return r.toLocaleString("en-US", { maximumFractionDigits: 10 });
}

function formatVal(val: Val): string {
  if (val.showPct) return `${formatNumber(val.v * 100)}%`;
  if (val.money || val.dollar) {
    const s = Math.abs(val.v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return `${val.v < 0 ? "-" : ""}${val.dollar ? "$" : ""}${s}`;
  }
  return formatNumber(val.v);
}

// ───────────── Entry points ─────────────

const WORD_OPERATORS: [RegExp, string][] = [
  [/\bmultiplied\s+by\b/g, "*"],
  [/\bdivided\s+by\b/g, "/"],
  [/\btimes\b/g, "*"],
  [/\bplus\b/g, "+"],
  [/\bminus\b/g, "-"],
  [/\bpercent\b(?!\s*(?:change|increase|decrease))/g, "%"],
  [/\bout\s+of\b/g, "of"],
];

function clean(expression: string): string {
  if (typeof expression !== "string") throw new CalcError("Expression must be text.");
  if (expression.length > MAX_INPUT_LENGTH) {
    throw new CalcError(`Expression is too long (max ${MAX_INPUT_LENGTH} characters).`);
  }
  let s = expression.toLowerCase().replace(/\s+/g, " ").trim();
  s = s.replace(/[=?]+\s*$/, "").trim();
  for (const [re, rep] of UNIT_PHRASES) s = s.replace(re, rep);
  return s;
}

function evalTokens(src: string): Val {
  let s = src;
  for (const [re, rep] of WORD_OPERATORS) s = s.replace(re, rep);
  // Report the first unknown word before anything else, so the model learns to ask for the number.
  for (const m of s.matchAll(/(?<![\d.a-z])[a-z]+/g)) {
    const w = m[0];
    if (!FUNCTIONS.has(w) && !CONSTANTS.has(w) && w !== "x" && w !== "of") throw unknownWord(w);
  }
  return new Parser(tokenize(s)).parseAll();
}

const PCT_WORD = "(?:percent|percentage|%)";
const PERCENT_FORMS: { re: RegExp; parts: (m: RegExpExecArray) => [string, string]; kind: "ratio" | "change" }[] = [
  // what percent is 30 of 120
  { re: new RegExp(`^what ${PCT_WORD} is (.+?) (?:of|out of) (.+)$`), parts: (m) => [m[1], m[2]], kind: "ratio" },
  // what percent of 120 is 30
  { re: new RegExp(`^what ${PCT_WORD} of (.+?) is (.+)$`), parts: (m) => [m[2], m[1]], kind: "ratio" },
  // 30 is what percent of 120
  { re: new RegExp(`^(.+?) is what ${PCT_WORD} (?:of|out of) (.+)$`), parts: (m) => [m[1], m[2]], kind: "ratio" },
  // 30 as a percent of 120
  { re: new RegExp(`^(.+?) as an? ${PCT_WORD} of (.+)$`), parts: (m) => [m[1], m[2]], kind: "ratio" },
  // percent change from 80 to 100
  {
    re: new RegExp(`^${PCT_WORD} (?:change|increase|decrease|difference) (?:from )?(.+?) to (.+)$`),
    parts: (m) => [m[1], m[2]],
    kind: "change",
  },
];

/**
 * Evaluate a numeric expression. Throws CalcError for anything it cannot compute exactly.
 */
export function evaluate(expression: string): CalcResult {
  const s = clean(expression);
  if (!s) throw new CalcError("Empty expression. Give a calculation using numbers.");

  for (const form of PERCENT_FORMS) {
    const m = form.re.exec(s);
    if (!m) continue;
    const [aSrc, bSrc] = form.parts(m);
    const a = evalTokens(aSrc).v;
    const b = evalTokens(bSrc).v;
    const denom = form.kind === "ratio" ? b : a;
    if (denom === 0) throw new CalcError("Division by zero");
    const ratio = form.kind === "ratio" ? a / b : (b - a) / Math.abs(a);
    const val: Val = { v: checkFinite(ratio), showPct: true };
    return { value: checkFinite(Number((ratio * 100).toPrecision(12))), unit: "%", formatted: formatVal(val), normalized: s };
  }

  // Unit conversion: "<expr> <unit> to|in|into|as <unit>"
  const conv = /^(.*?)\s*([a-z]+)\s+(?:to|in|into|as)\s+([a-z]+)$/.exec(s);
  if (conv && conv[1] && !/[a-z]$/.test(conv[1]) && UNITS.has(conv[2]) && UNITS.has(conv[3])) {
    const amount = evalTokens(conv[1]);
    const from = UNITS.get(conv[2])!.canonical;
    const to = UNITS.get(conv[3])!.canonical;
    const out = convertUnits(amount.v, from, to);
    return {
      value: out.value,
      unit: out.unit,
      formatted: `${formatNumber(out.value)} ${UNIT_LABELS[out.unit] ?? out.unit}`,
      normalized: `${conv[1]} ${from} to ${to}`,
    };
  }

  const val = evalTokens(s);
  const value = val.showPct ? checkFinite(Number((val.v * 100).toPrecision(12))) : val.v;
  return {
    value,
    ...(val.showPct ? { unit: "%" } : val.dollar ? { unit: "$" } : {}),
    formatted: formatVal(val),
    normalized: s,
  };
}

// ───────────── Pulling a calculation out of a sentence ─────────────

const LEAD_IN =
  /(?:^|\b)(?:what(?:'s| is| are| does)?|whats|how much (?:is|are|does)|calculate|compute|convert|evaluate|work out|figure out|solve)\s+(.+)$/;
const TRAILING_FILLER = /\s+(?:for me|please|exactly|again|equal|come to|add up to)$/;

/** Signals that a sentence is about dates, times or records rather than arithmetic. */
const NOT_A_CALCULATION = [
  /\d{4}-\d{1,2}-\d{1,2}/, // ISO date
  /\b(?:0?[1-9]|1[0-2])\/(?:0?[1-9]|[12]\d|3[01])(?:\/\d{2,4})?\b/, // US date
  /\b\d{1,2}:\d{2}\b/, // clock time
  /\b\d+\s*(?:am|pm)\b/,
  /\b(?:ticket|task|order|invoice|room|table|shift|id)\s*#?\s*\d/,
  /#\d/,
];

/** True when the expression actually computes something (not just a bare number). */
function hasOperation(expr: string): boolean {
  return /[+\-*/^%×÷]|\bx\b|\b(?:of|to|in|into|plus|minus|times|divided|multiplied|percent)\b|[a-z]+\s*\(/.test(expr);
}

/**
 * Pull a self-contained, fully numeric calculation out of a natural sentence, or undefined.
 * Conservative: the candidate must contain an operation and evaluate successfully on its own.
 */
export function extractExpression(text: string): string | undefined {
  if (typeof text !== "string" || !text.trim() || text.length > 500) return undefined;
  const lower = text.toLowerCase().replace(/\s+/g, " ").trim();
  if (NOT_A_CALCULATION.some((re) => re.test(lower))) return undefined;

  const candidates: string[] = [];
  // Try the last sentence/clause first (questions usually come last), then the whole text.
  for (const clause of lower.split(/(?<=[.!?:;])\s+/).reverse()) {
    const m = LEAD_IN.exec(clause);
    if (m) candidates.push(m[1]);
    candidates.push(clause);
  }
  for (let cand of candidates) {
    cand = cand.replace(/[?.!,;:]+$/, "").trim();
    while (TRAILING_FILLER.test(cand)) cand = cand.replace(TRAILING_FILLER, "").trim();
    if (!cand || !/\d/.test(cand) || !hasOperation(cand)) continue;
    try {
      const r = evaluate(cand);
      return r.normalized;
    } catch {
      // not a self-contained calculation
    }
  }
  return undefined;
}
