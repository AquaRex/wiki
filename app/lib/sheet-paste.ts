import type { SheetCell, SheetCellType, SheetRun } from "~/lib/shared";

/** A pasted block: one optional cell per position, plus column widths when the
 *  source (Google Sheets / Excel HTML) provides them. */
export interface PastedGrid {
  cells: (PastedCell | undefined)[][];
  colWidths: (number | undefined)[];
}

/** Per-column type detected from the pasted values. `fromRow` skips a header. */
export interface ColumnGuess {
  type: SheetCellType;
  options?: string[];
  fromRow: number;
}

/* ------------------------------------------------------------------ */
/* HTML (Google Sheets / Excel clipboard) → grid                       */
/* ------------------------------------------------------------------ */

/** Parses the text/html clipboard flavour. Returns null when it holds no table. */
export function parseClipboardHtml(html: string): PastedGrid | null {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const table = doc.querySelector("table");
  if (!table) {
    return null;
  }
  const basePt = parsePt(table.getAttribute("style") ?? "") ?? 10;
  const colWidths = Array.from(table.querySelectorAll("colgroup col")).map((col) => {
    const w = parseFloat(col.getAttribute("width") ?? "");
    return isNaN(w) ? undefined : Math.round(w);
  });

  const cells: (PastedCell | undefined)[][] = [];
  Array.from(table.querySelectorAll("tr")).forEach((tr, r) => {
    cells[r] = cells[r] ?? [];
    let c = 0;
    for (const td of Array.from(tr.querySelectorAll("td, th"))) {
      while (c in cells[r]) {
        c++;
      }
      const cell = readCell(td as HTMLElement, basePt);
      const colspan = Math.max(1, parseInt(td.getAttribute("colspan") ?? "1", 10) || 1);
      const rowspan = Math.max(1, parseInt(td.getAttribute("rowspan") ?? "1", 10) || 1);
      for (let dr = 0; dr < rowspan; dr++) {
        cells[r + dr] = cells[r + dr] ?? [];
        for (let dc = 0; dc < colspan; dc++) {
          // Merged areas: the value lives in the top-left cell, the rest keep the styling.
          cells[r + dr][c + dc] = dr === 0 && dc === 0 ? cell : cell && { ...cell, v: "" };
        }
      }
      c += colspan;
    }
  });
  return { cells, colWidths };
}

function readCell(td: HTMLElement, basePt: number): PastedCell {
  td.querySelectorAll("br").forEach((br) => br.replaceWith("\n"));
  const style = parseStyle(td.getAttribute("style") ?? "");
  const bgRaw = themeBg(toHex(style["background-color"] ?? style["background"]));
  // Sheets omits its default (black) text colour from the clipboard. On a filled
  // cell that black is what the sheet shows, so start from it; on an unfilled
  // cell the wiki's own text colour stands in for the default instead.
  const runs = readRuns(td, runStyleOf({ t: "", color: bgRaw ? "#000000" : undefined }, style, !!bgRaw), !!bgRaw);
  const cell: PastedCell = { v: runs.map((r) => r.t).join("") };

  const formula = td.getAttribute("data-sheets-formula");
  if (formula) {
    cell.formulaValue = cell.v;
    cell.v = markR1C1(formula);
  }

  if (bgRaw) {
    cell.bg = bgRaw;
  }

  // Text styling shared by the whole text becomes the cell's own style; when it
  // varies (one bold word, a red phrase) the runs are kept as rich text.
  const shared = <K extends keyof SheetRun>(key: K) =>
    runs.length > 0 && runs.every((r) => r[key] === runs[0][key]) ? runs[0][key] : undefined;
  const uniform = (["bold", "italic", "color", "underline", "strike"] as const).every(
    (key) => runs.length === 0 || shared(key) !== undefined || runs.every((r) => !r[key])
  );
  cell.bold = shared("bold") || undefined;
  cell.italic = shared("italic") || undefined;
  cell.color = shared("color") || undefined;
  const decorated = runs.some((r) => r.underline || r.strike);
  if (!formula && (!uniform || decorated)) {
    cell.runs = runs;
  }

  const firstSpan = td.querySelector("span[style]");
  const spanStyle = firstSpan ? parseStyle(firstSpan.getAttribute("style") ?? "") : {};
  const pt = parsePt(`font-size:${style["font-size"] ?? spanStyle["font-size"] ?? ""}`);
  if (pt && Math.abs(pt - basePt) > 0.5) {
    cell.size = Math.round((pt * 4) / 3);
  }
  const align = style["text-align"];
  if (align === "center" || align === "right") {
    cell.align = align;
  }
  return cell;
}

/** Walks a cell's nodes into styled text runs, merging neighbours that match. */
function readRuns(node: Node, inherited: SheetRun, onFill: boolean): SheetRun[] {
  const runs: SheetRun[] = [];
  const push = (run: SheetRun) => {
    const last = runs[runs.length - 1];
    if (last && sameStyle(last, run)) {
      last.t += run.t;
    } else if (run.t) {
      runs.push({ ...run });
    }
  };
  node.childNodes.forEach((child) => {
    if (child.nodeType === Node.TEXT_NODE) {
      push({ ...inherited, t: (child.textContent ?? "").replace(/\u00a0/g, " ") });
    } else if (child instanceof HTMLElement) {
      const tag = child.tagName.toLowerCase();
      // Old-style <font color="…"> (Excel's HTML uses it for rich text).
      const fontColor = tag === "font" ? child.getAttribute("color") : null;
      const base: SheetRun = {
        ...inherited,
        bold: inherited.bold || tag === "b" || tag === "strong" || undefined,
        italic: inherited.italic || tag === "i" || tag === "em" || undefined,
        underline: inherited.underline || tag === "u" || undefined,
        strike: inherited.strike || tag === "s" || tag === "strike" || tag === "del" || undefined,
        color: fontColor ? themeText(toHex(fontColor), onFill) : inherited.color,
      };
      readRuns(child, runStyleOf(base, parseStyle(child.getAttribute("style") ?? ""), onFill), onFill).forEach(push);
    }
  });
  return runs;
}

/** Applies an element's inline CSS on top of the style it inherits. */
function runStyleOf(inherited: SheetRun, style: Record<string, string>, onFill: boolean): SheetRun {
  const run: SheetRun = { ...inherited, t: "" };
  const weight = style["font-weight"];
  if (weight) {
    run.bold = weight === "bold" || parseInt(weight, 10) >= 600 || undefined;
  }
  if (style["font-style"]) {
    run.italic = style["font-style"] === "italic" || undefined;
  }
  const deco = style["text-decoration"] ?? style["text-decoration-line"];
  if (deco) {
    run.underline = deco.includes("underline") || undefined;
    run.strike = deco.includes("line-through") || undefined;
  }
  if (style["color"]) {
    run.color = themeText(toHex(style["color"]), onFill);
  }
  return run;
}

function sameStyle(a: SheetRun, b: SheetRun): boolean {
  return a.bold === b.bold && a.italic === b.italic && a.underline === b.underline && a.strike === b.strike && a.color === b.color;
}

/** A pasted cell; `formulaValue` is the value Sheets displayed for a formula. */
export interface PastedCell extends SheetCell {
  formulaValue?: string;
}

/** Marks Sheets' R1C1 refs (relative R[-1]C[2] / absolute R3C4) as `{R..C..}`
 *  placeholders; `anchorFormula` turns them into A1 refs once the cell's final
 *  position is known. */
function markR1C1(formula: string): string {
  return formula.replace(/R(\[-?\d+\]|\d+)C(\[-?\d+\]|\d+)/g, (_m, rr: string, cc: string) => `{R${rr}C${cc}}`);
}

/** Resolves `{R..C..}` placeholders now that the cell's final position is known. */
export function anchorFormula(v: string, col: number, row: number): string {
  return v.replace(/\{R(\[-?\d+\]|\d+)C(\[-?\d+\]|\d+)\}/g, (_m, rr: string, cc: string) => {
    const r = rr.startsWith("[") ? row + parseInt(rr.slice(1), 10) : parseInt(rr, 10) - 1;
    const c = cc.startsWith("[") ? col + parseInt(cc.slice(1), 10) : parseInt(cc, 10) - 1;
    return r < 0 || c < 0 ? "#REF!" : `${colLetters(c)}${r + 1}`;
  });
}

function colLetters(index: number): string {
  let n = index;
  let name = "";
  do {
    name = String.fromCharCode(65 + (n % 26)) + name;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return name;
}

/* ------------------------------------------------------------------ */
/* Light-theme colours → the wiki's dark theme                         */
/* ------------------------------------------------------------------ */

/** Fills paste exactly as they are, except white and near-white: that is the
 *  spreadsheet's own page colour (and table banding), which would be a glaring
 *  white block on the wiki's dark background. */
function themeBg(hex: string | undefined): string | undefined {
  if (!hex) {
    return undefined;
  }
  return toHsl(hex)[2] >= 0.96 ? undefined : hex;
}

/** Text colours paste exactly, except black and dark greys — the spreadsheet's
 *  default text colour, unreadable on the dark page. On a filled cell even those
 *  are kept, since the fill decides what reads well. */
function themeText(hex: string | undefined, onFill: boolean): string | undefined {
  if (!hex) {
    return undefined;
  }
  const [, s, l] = toHsl(hex);
  return !onFill && s < 0.15 && l < 0.45 ? undefined : hex;
}

function toHsl(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  const r = ((n >> 16) & 255) / 255;
  const g = ((n >> 8) & 255) / 255;
  const b = (n & 255) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) {
    return [0, 0, l];
  }
  const s = d / (1 - Math.abs(2 * l - 1));
  const h = max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h * 60, s, l];
}

function parseStyle(style: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const decl of style.split(";")) {
    const i = decl.indexOf(":");
    if (i > 0) {
      out[decl.slice(0, i).trim().toLowerCase()] = decl.slice(i + 1).trim().toLowerCase();
    }
  }
  return out;
}

function parsePt(style: string): number | undefined {
  const m = /font-size:\s*([\d.]+)(pt|px)/i.exec(style);
  if (!m) {
    return undefined;
  }
  const n = parseFloat(m[1]);
  return m[2].toLowerCase() === "px" ? (n * 3) / 4 : n;
}

function toHex(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  const hex = /#([0-9a-f]{3}|[0-9a-f]{6})\b/i.exec(value);
  if (hex) {
    const h = hex[1].length === 3 ? hex[1].replace(/./g, (ch) => ch + ch) : hex[1];
    return `#${h.toLowerCase()}`;
  }
  const rgb = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?/i.exec(value);
  if (rgb) {
    if (rgb[4] !== undefined && parseFloat(rgb[4]) === 0) {
      return undefined;
    }
    return `#${[rgb[1], rgb[2], rgb[3]].map((n) => parseInt(n, 10).toString(16).padStart(2, "0")).join("")}`;
  }
  return undefined;
}

/* ------------------------------------------------------------------ */
/* Column type inference (dropdowns / prices)                          */
/* ------------------------------------------------------------------ */

const PRICE_RE = /^-?\$\s?\d[\d,]*(\.\d+)?$/;
const NUMBER_RE = /^-?[\d,]*\.?\d+%?$/;

/** Guesses which pasted columns are dropdowns or prices, the way a Sheets
 *  table with data validation looks: a header row, then a column whose values
 *  repeat from a small set of short labels (at least 4 values). Any column of
 *  only $-amounts is a price column. */
export function guessColumnTypes(grid: string[][]): (ColumnGuess | undefined)[] {
  const width = Math.max(0, ...grid.map((row) => row.length));
  const header = grid.length > 1 && grid[0].every((v) => !v || !NUMBER_RE.test(v.trim()));
  const fromRow = header ? 1 : 0;
  const guesses: (ColumnGuess | undefined)[] = [];
  for (let c = 0; c < width; c++) {
    const values = grid
      .slice(fromRow)
      .map((row) => (row[c] ?? "").trim())
      .filter((v) => v !== "");
    if (values.length > 1 && values.every((v) => /^(true|false)$/i.test(v))) {
      guesses[c] = { type: "checkbox", fromRow };
      continue;
    }
    if (values.length > 0 && values.every((v) => PRICE_RE.test(v))) {
      guesses[c] = { type: "price", fromRow };
      continue;
    }
    if (values.length < 4) {
      continue;
    }
    const distinct = Array.from(new Set(values));
    const isLabelSet =
      distinct.length <= 30 &&
      values.length >= distinct.length * 2 &&
      values.every((v) => v.length <= 40 && !NUMBER_RE.test(v) && !v.startsWith("="));
    if (isLabelSet) {
      guesses[c] = { type: "list", options: distinct, fromRow };
    }
  }
  return guesses;
}

/** "$1,234.50" → "1234.50" (price cells store the bare number; display adds $). */
export function stripPrice(v: string): string {
  return v.replace(/[$,\s]/g, "");
}
