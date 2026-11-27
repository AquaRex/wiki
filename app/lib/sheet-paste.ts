import type { SheetCell, SheetCellType } from "~/lib/shared";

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
  // Rich text: Sheets wraps styled runs in spans — take the first run's style as the cell's.
  const run = td.querySelector("span[style]");
  const runStyle = run ? parseStyle(run.getAttribute("style") ?? "") : {};
  const pick = (key: string) => style[key] ?? runStyle[key];

  const cell: PastedCell = { v: (td.textContent ?? "").replace(/ /g, " ") };

  const formula = td.getAttribute("data-sheets-formula");
  if (formula) {
    cell.formulaValue = cell.v;
    cell.v = markR1C1(formula);
  }

  const bg = toHex(pick("background-color") ?? pick("background"));
  if (bg && bg !== "#ffffff") {
    cell.bg = bg;
  }
  const color = toHex(pick("color"));
  // Black text is Sheets' default; keep it only on a coloured background where
  // the wiki's white text would lose contrast.
  if (color && (color !== "#000000" || cell.bg)) {
    cell.color = color;
  }
  const weight = pick("font-weight");
  if (weight === "bold" || parseInt(weight ?? "", 10) >= 600) {
    cell.bold = true;
  }
  if (pick("font-style") === "italic") {
    cell.italic = true;
  }
  const pt = parsePt(`font-size:${pick("font-size") ?? ""}`);
  if (pt && Math.abs(pt - basePt) > 0.5) {
    cell.size = Math.round((pt * 4) / 3);
  }
  const align = pick("text-align");
  if (align === "center" || align === "right") {
    cell.align = align;
  }
  return cell;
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
