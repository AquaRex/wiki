import React, { useEffect, useRef, useState } from "react";
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  ArrowDown01,
  ArrowDownAZ,
  ArrowUp01,
  ArrowUpAZ,
  Ban,
  Check,
  ChevronDown,
  Baseline,
  Bold,
  ClipboardPaste,
  Copy,
  Grid2x2,
  Highlighter,
  Italic,
  PaintBucket,
  PanelBottom,
  PanelLeft,
  PanelRight,
  PanelTop,
  Plus,
  Redo2,
  Rows3,
  Square,
  Table,
  Undo2,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { getStore } from "~/lib/store";
import { useAuth } from "~/lib/auth";
import { makeFormulaEngine } from "~/lib/sheet-formula";
import { anchorFormula, guessColumnTypes, parseClipboardHtml, stripPrice, type PastedGrid } from "~/lib/sheet-paste";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import {
  cellRef,
  colName,
  condMatches,
  isChecked,
  defaultSheet,
  SHEET_DEFAULT_COL_WIDTH,
  SHEET_DEFAULT_ROW_HEIGHT,
  SHEET_GROW_BUFFER,
  SHEET_MIN_VIEW_COLS,
  SHEET_MIN_VIEW_ROWS,
  type SheetBanding,
  type SheetCell,
  type SheetCellType,
  type SheetCondOp,
  type SheetCondRule,
  type SheetData,
  type SheetOptionStyle,
} from "~/lib/shared";

/*
 * A spreadsheet grid rendered by the :::cells directive. Like :::roadmap, its
 * data lives in its own `sheets` table row (loaded after the page so RLS can
 * withhold a private page's sheet), it is edit-gated, and every change saves
 * debounced.
 *
 * The grid is a sparse cell map: only populated cells are stored. Columns are
 * A..Z (grows via the context menu), rows are 1..N. Single-click selects a cell;
 * typing or double-click edits it. Drag selects a range; clicking a row number
 * or column letter selects the whole row/column. Right-click opens a context
 * menu (cut/copy/paste, colours, type, and — on rows/columns — resize/sort).
 * Dragging a selected cell onto another copies its value there.
 */

/* ------------------------------------------------------------------ */
/* Colour options — wiki tones + custom, with localStorage presets     */
/* ------------------------------------------------------------------ */

/** Named colours already used on the site, offered first in the picker. */
const TONE_SWATCHES: { name: string; label: string; css: string }[] = [
  { name: "", label: "Default", css: "transparent" },
  { name: "error", label: "Error", css: "var(--crit)" },
  { name: "warn", label: "Warn", css: "var(--warn)" },
  { name: "good", label: "Good", css: "var(--good)" },
  { name: "tips", label: "Tips", css: "var(--info)" },
  { name: "muted", label: "Muted", css: "var(--text-faint)" },
  { name: "white", label: "White", css: "#ffffff" },
];

/** The site's dark background shades — grouped apart so picking a header/cell
 *  background isn't lost among the accent colours. Stored verbatim as #hex. */
const BG_SWATCHES: { hex: string; label: string }[] = [
  { hex: "#0f1319", label: "Page bg" },
  { hex: "#10141a", label: "Deep" },
  { hex: "#12171e", label: "Code bg" },
  { hex: "#161b23", label: "Surface" },
  { hex: "#1c222c", label: "Surface 2" },
  { hex: "#29313d", label: "Border" },
  { hex: "#38414f", label: "Border strong" },
  { hex: "#2a2113", label: "Accent soft" },
];

/** The site's accent / text colours. */
const COLOR_SWATCHES: { hex: string; label: string }[] = [
  { hex: "#e5a64b", label: "Accent" },
  { hex: "#b9822f", label: "Accent line" },
  { hex: "#bb8a43", label: "Gold" },
  { hex: "#da781c", label: "Orange" },
  { hex: "#57b382", label: "Green" },
  { hex: "#e07070", label: "Red" },
  { hex: "#d99b3f", label: "Amber" },
  { hex: "#6aa9dd", label: "Blue" },
  { hex: "#e7eaf0", label: "Text" },
  { hex: "#9aa3b2", label: "Text dim" },
  { hex: "#6c7686", label: "Text faint" },
];

/** Distinct colours cycled through a formula's cell references (Excel-style). */
const REF_COLORS = ["#e5a64b", "#6aa9dd", "#57b382", "#e07070", "#c084fc", "#d99b3f", "#4dd0e1", "#f06292"];

const PRESETS_KEY = "wiki-sheet-color-presets";

function loadPresets(): string[] {
  if (typeof window === "undefined") {
    return [];
  }
  try {
    const raw = window.localStorage.getItem(PRESETS_KEY);
    return raw ? (JSON.parse(raw) as string[]) : [];
  } catch {
    return [];
  }
}

function savePreset(hex: string) {
  if (typeof window === "undefined") {
    return;
  }
  const existing = loadPresets().filter((c) => c.toLowerCase() !== hex.toLowerCase());
  const next = [hex, ...existing].slice(0, 12);
  try {
    window.localStorage.setItem(PRESETS_KEY, JSON.stringify(next));
  } catch {
    /* storage full or blocked — presets are best-effort */
  }
}

/** True for a #hex colour that reads on the dark chip: not black or a dark
 *  grey. Saturated colours count even when fairly dark (a deep red stays red). */
function readsOnDark(css: string | undefined): boolean {
  const m = /^#([0-9a-f]{6})$/i.exec(css ?? "");
  if (!m) {
    return false;
  }
  const n = parseInt(m[1], 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  const sat = (Math.max(r, g, b) - Math.min(r, g, b)) / 255;
  return lum > 0.3 || (sat > 0.35 && lum > 0.06);
}

/** True for a #hex colour light enough that white text would not read on it. */
function isLightColor(css: string | undefined): boolean {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(css ?? "");
  if (!m) {
    return false;
  }
  const hex = m[1].length === 3 ? m[1].replace(/./g, (ch) => ch + ch) : m[1];
  const n = parseInt(hex, 16);
  const lum = (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255;
  return lum > 0.45;
}

/** Resolves a stored colour (tone name or #hex) to a CSS value. */
function colorToCss(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  const tone = TONE_SWATCHES.find((t) => t.name === value && t.name !== "");
  if (tone) {
    return tone.css;
  }
  return value; // a #hex custom colour, stored verbatim
}

/* ------------------------------------------------------------------ */
/* Selection model                                                     */
/* ------------------------------------------------------------------ */

interface Rect {
  c1: number;
  r1: number;
  c2: number;
  r2: number;
}

function normRect(a: { c: number; r: number }, b: { c: number; r: number }): Rect {
  return {
    c1: Math.min(a.c, b.c),
    c2: Math.max(a.c, b.c),
    r1: Math.min(a.r, b.r),
    r2: Math.max(a.r, b.r),
  };
}

function rectHas(rect: Rect | null, c: number, r: number): boolean {
  return !!rect && c >= rect.c1 && c <= rect.c2 && r >= rect.r1 && r <= rect.r2;
}

/** Keeps a sheet crash contained to its block rather than blanking the page. */
class SheetBoundary extends React.Component<{ children: React.ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (this.state.failed) {
      return <div className="sheet-empty">This sheet couldn’t be drawn.</div>;
    }
    return this.props.children;
  }
}

interface SheetLayout {
  /** Break out of the text column to fill the content area (the default). */
  full: boolean;
  /** Fixed width in px; null = the text column's width (when not full). */
  width: number | null;
  /** Fixed grid height in px; null = the default capped height. */
  height: number | null;
  align?: "left" | "center" | "right";
  /** Fill the parent's height (a cells page) instead of the framed in-page box. */
  fill?: boolean;
  /** Overrides the edit-mode gate (a cells page open to every viewer). */
  editable?: boolean;
}

export function Sheet(props: { pagePath: string; sheetKey: string } & SheetLayout) {
  return (
    <SheetBoundary>
      <SheetGrid {...props} />
    </SheetBoundary>
  );
}

type MenuState = {
  x: number;
  y: number;
  /** Whether the selection is a full set of columns / rows (enables resize/sort). */
  scope: "cells" | "columns" | "rows";
} | null;

function SheetGrid(props: { pagePath: string; sheetKey: string } & SheetLayout) {
  const { pagePath, sheetKey } = props;
  const auth = useAuth();
  const editUnlocked = props.editable ?? auth.editUnlocked;
  const [sheet, setSheet] = useState<SheetData | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");

  const [sel, setSel] = useState<Rect | null>(null);
  const anchor = useRef<{ c: number; r: number } | null>(null);
  const dragging = useRef(false);
  const [editing, setEditing] = useState<{ c: number; r: number } | null>(null);
  const editValue = useRef("");
  const [menu, setMenu] = useState<MenuState>(null);
  // The dragged cell; `block` is the selection rect when dragging a whole
  // multi-cell selection (a move), null for a single cell (a copy).
  const cellDrag = useRef<{ c: number; r: number; block: Rect | null } | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  // Set on mousedown when a list cell was already the sole active cell, so the
  // ensuing click opens its dropdown instead of merely re-selecting.
  const clickToEdit = useRef(false);
  // Set when the press landed inside an existing multi-cell selection: the
  // selection is kept (not collapsed) so a hold can drag the whole block; a
  // plain click then collapses to the pressed cell.
  const pressInside = useRef(false);
  const pendingCollapse = useRef<{ c: number; r: number } | null>(null);
  // Dragging a column letter / row number to reorder: the dragged index range.
  const headerDrag = useRef<{ kind: "col" | "row"; a: number; b: number } | null>(null);
  // Formula "point mode": while editing a formula that expects a value, clicking
  // or dragging cells inserts their reference into the formula (Excel-style).
  const editInputRef = useRef<HTMLInputElement | null>(null);
  const pointStart = useRef<number | null>(null); // caret index where the inserted ref begins
  const pointLen = useRef(0); // length of the currently inserted ref text
  const pointDragging = useRef(false);
  const pointAnchor = useRef<{ c: number; r: number } | null>(null);
  const [headerDropTarget, setHeaderDropTarget] = useState<{ kind: "col" | "row"; i: number } | null>(null);
  // The last internal copy, kept so an internal paste restores colours/types the
  // plain-text OS clipboard can't carry. `tsv` is what we wrote to the OS
  // clipboard; a paste whose text matches it is known to be our own copy.
  const lastCopy = useRef<{ tsv: string; cells: (SheetCell | undefined)[][] } | null>(null);
  // A cell only becomes HTML5-draggable after a short press-and-hold, so the
  // default press gesture stays selection. Moving to select disarms it.
  const [armedCell, setArmedCell] = useState<{ c: number; r: number } | null>(null);
  const armTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Options being edited in the list-type dialog, or null when it's closed.
  const [listDialog, setListDialog] = useState<{
    options: string[];
    colors: Record<string, SheetOptionStyle>;
  } | null>(null);
  // Live text of the cell being edited — drives formula reference highlighting.
  const [editText, setEditText] = useState("");
  // Which aggregate the format-bar readout shows for a multi-cell selection.
  const [aggFn, setAggFn] = useState<"SUM" | "AVERAGE" | "COUNT" | "MIN" | "MAX">("SUM");
  const [aggOpen, setAggOpen] = useState(false);
  const [borderOpen, setBorderOpen] = useState(false);
  const [colorPop, setColorPop] = useState<"color" | "bg" | "band" | "cond" | null>(null);
  // Measured width of the scroll viewport, so the default grid fills it exactly.
  const [viewW, setViewW] = useState(0);

  const disarm = () => {
    if (armTimer.current) {
      clearTimeout(armTimer.current);
      armTimer.current = null;
    }
    setArmedCell((a) => (a ? null : a));
  };

  useEffect(() => {
    let cancelled = false;
    getStore()
      .getSheet(pagePath, sheetKey)
      .then((data) => {
        if (!cancelled) {
          setSheet(data ?? defaultSheet());
          setStatus("ready");
        }
      })
      .catch(() => {
        if (!cancelled) {
          setStatus("error");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [pagePath, sheetKey]);

  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const undoStack = useRef<SheetData[]>([]);
  const redoStack = useRef<SheetData[]>([]);

  const scheduleSave = (next: SheetData) => {
    setSheet(next);
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
    }
    saveTimer.current = setTimeout(() => {
      getStore()
        .saveSheet(pagePath, sheetKey, next)
        .catch((e) => alert(e instanceof Error ? e.message : "Could not save sheet."));
    }, 500);
  };

  // Every user edit routes through commit, which snapshots the prior state for
  // undo. Redo is cleared because a fresh edit forks a new history branch.
  const commit = (next: SheetData) => {
    if (sheet) {
      undoStack.current.push(sheet);
      if (undoStack.current.length > 100) {
        undoStack.current.shift();
      }
    }
    redoStack.current = [];
    scheduleSave(next);
  };

  const undo = () => {
    const prev = undoStack.current.pop();
    if (!prev || !sheet) {
      return;
    }
    redoStack.current.push(sheet);
    scheduleSave(prev);
  };

  const redo = () => {
    const nextState = redoStack.current.pop();
    if (!nextState || !sheet) {
      return;
    }
    undoStack.current.push(sheet);
    scheduleSave(nextState);
  };

  // Close the context menu on any outside click / Escape.
  useEffect(() => {
    if (!menu) {
      return;
    }
    const close = () => setMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMenu(null);
      }
    };
    window.addEventListener("click", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [menu]);

  // Close the aggregate dropdown on any outside click.
  useEffect(() => {
    if (!aggOpen) {
      return;
    }
    const close = (e: MouseEvent) => {
      if (!(e.target as HTMLElement).closest(".sheet-agg")) {
        setAggOpen(false);
      }
    };
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, [aggOpen]);

  // Track the scroll viewport width so the default column count fills it.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") {
      return;
    }
    const ro = new ResizeObserver(() => setViewW(el.clientWidth));
    ro.observe(el);
    setViewW(el.clientWidth);
    return () => ro.disconnect();
  }, [status]);

  // Close the toolbar popovers (borders / colours) on any outside click.
  useEffect(() => {
    if (!borderOpen && !colorPop) {
      return;
    }
    const close = (e: MouseEvent) => {
      if (!(e.target as HTMLElement).closest(".sheet-border")) {
        setBorderOpen(false);
        setColorPop(null);
      }
    };
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, [borderOpen, colorPop]);

  if (status === "loading") {
    return <div className="sheet-empty">Loading sheet…</div>;
  }
  if (status === "error" || !sheet) {
    return <div className="sheet-empty">This sheet couldn’t be loaded.</div>;
  }

  // The rendered grid grows to fit the used data (plus a small buffer) or the
  // manual minimum — NOT a fixed 26×50 — so an empty sheet stays compact and
  // horizontal/vertical scrollbars only appear once content extends past the view.
  let usedMaxCol = -1;
  let usedMaxRow = -1;
  for (const [ref, cell] of Object.entries(sheet.cells)) {
    // Only cells with an actual value extend the grid — a formatting-only cell
    // (e.g. from colouring a whole row) is still empty and must not force the
    // grid wider/taller or a scrollbar would always show.
    if (!cell.v || cell.v.trim() === "") {
      continue;
    }
    const { c, r } = parseRef(ref);
    if (c > usedMaxCol) {
      usedMaxCol = c;
    }
    if (r > usedMaxRow) {
      usedMaxRow = r;
    }
  }
  const colWidths = sheet.colWidths ?? {};
  const rowHeights = sheet.rowHeights ?? {};
  const colTypes = sheet.colTypes ?? {};
  const colLists = sheet.colLists ?? {};
  const colListColors = sheet.colListColors ?? {};
  const freezeCols = sheet.freezeCols ?? 0;
  const freezeRows = sheet.freezeRows ?? 0;

  const widthOf = (c: number) => colWidths[c] ?? SHEET_DEFAULT_COL_WIDTH;
  const heightOf = (r: number) => rowHeights[r] ?? SHEET_DEFAULT_ROW_HEIGHT;

  // How many columns fit the measured viewport width — the default minimum, so
  // an empty sheet fills the panel exactly without spilling into a scrollbar.
  let fitCols = 0;
  if (viewW > 0) {
    let acc = ROW_HEADER_W;
    while (fitCols < 200) {
      acc += widthOf(fitCols);
      if (acc > viewW) {
        break;
      }
      fitCols += 1;
    }
  }
  const minCols = sheet.minCols ?? (fitCols > 0 ? fitCols : SHEET_MIN_VIEW_COLS);
  const cols = Math.max(usedMaxCol + 1 + SHEET_GROW_BUFFER, minCols);
  const rows = Math.max(usedMaxRow + 1 + SHEET_GROW_BUFFER, sheet.minRows ?? SHEET_MIN_VIEW_ROWS);
  // Left edge (px from the grid start) of a frozen column's sticky anchor, and
  // top edge of a frozen row's — the running sum of the sizes before it, past
  // the row-header / column-letter gutters that are always pinned.
  const frozenLeft = (c: number) => {
    let x = ROW_HEADER_W;
    for (let i = 0; i < c; i++) {
      x += widthOf(i);
    }
    return x;
  };
  const frozenTop = (r: number) => {
    let y = HEADER_ROW_H;
    for (let i = 0; i < r; i++) {
      y += heightOf(i);
    }
    return y;
  };
  const typeOf = (c: number, r: number): SheetCellType =>
    sheet.cells[cellRef(c, r)]?.type ?? colTypes[c] ?? "normal";

  /* ---- cell mutations ---- */

  const setCell = (draft: SheetData, c: number, r: number, patch: Partial<SheetCell>) => {
    const ref = cellRef(c, r);
    const current = draft.cells[ref] ?? {};
    const merged: SheetCell = { ...current, ...patch };
    // Drop empty cells from the sparse map entirely. A cell counts as populated
    // if it carries any value, colour, type or formatting (so a pre-formatted
    // header cell survives even before it holds text).
    const empty =
      !merged.v &&
      !merged.color &&
      !merged.bg &&
      !merged.type &&
      !merged.bold &&
      !merged.italic &&
      !merged.size &&
      !merged.align &&
      !merged.bt &&
      !merged.bb &&
      !merged.bl &&
      !merged.br;
    if (empty) {
      const { [ref]: _drop, ...rest } = draft.cells;
      draft.cells = rest;
    } else {
      draft.cells = { ...draft.cells, [ref]: merged };
    }
  };

  const cloneSheet = (): SheetData => ({
    ...sheet,
    cells: { ...sheet.cells },
    colWidths: { ...colWidths },
    rowHeights: { ...rowHeights },
    colTypes: { ...colTypes },
    colLists: { ...colLists },
    colListColors: { ...colListColors },
  });

  const applyToSelection = (patch: Partial<SheetCell>) => {
    if (!sel) {
      return;
    }
    const next = cloneSheet();
    for (let c = sel.c1; c <= sel.c2; c++) {
      for (let r = sel.r1; r <= sel.r2; r++) {
        setCell(next, c, r, patch);
      }
    }
    commit(next);
  };

  const setCellValue = (c: number, r: number, v: string) => {
    const next = cloneSheet();
    // Rich-text runs describe the old text; once the text changes they no longer fit.
    const changed = v !== (sheet.cells[cellRef(c, r)]?.v ?? "");
    setCell(next, c, r, changed ? { v, runs: undefined } : { v });
    commit(next);
  };

  /* ---- formatting (applies to the whole selection) ---- */

  const activeCell = (): SheetCell | undefined => (sel ? sheet.cells[cellRef(sel.c1, sel.r1)] : undefined);

  const toggleBold = () => applyToSelection({ bold: !activeCell()?.bold });
  const toggleItalic = () => applyToSelection({ italic: !activeCell()?.italic });
  const bumpSize = (delta: number) => {
    const current = activeCell()?.size ?? SHEET_DEFAULT_FONT_SIZE;
    const size = Math.max(9, Math.min(48, current + delta));
    applyToSelection({ size: size === SHEET_DEFAULT_FONT_SIZE ? undefined : size });
  };
  const setAlign = (align: "left" | "center" | "right") =>
    applyToSelection({ align: align === "left" ? undefined : align });

  /** Applies a border preset to the selection: outer edges, all cell edges,
   *  a single side, or clears them. */
  const applyBorders = (kind: "all" | "outer" | "top" | "bottom" | "left" | "right" | "none") => {
    if (!sel) {
      return;
    }
    const next = cloneSheet();
    for (let c = sel.c1; c <= sel.c2; c++) {
      for (let r = sel.r1; r <= sel.r2; r++) {
        const patch: Partial<SheetCell> = {};
        if (kind === "none") {
          patch.bt = undefined;
          patch.bb = undefined;
          patch.bl = undefined;
          patch.br = undefined;
        } else if (kind === "all") {
          patch.bt = patch.bb = patch.bl = patch.br = true;
        } else if (kind === "outer") {
          if (r === sel.r1) patch.bt = true;
          if (r === sel.r2) patch.bb = true;
          if (c === sel.c1) patch.bl = true;
          if (c === sel.c2) patch.br = true;
        } else if (kind === "top" && r === sel.r1) {
          patch.bt = true;
        } else if (kind === "bottom" && r === sel.r2) {
          patch.bb = true;
        } else if (kind === "left" && c === sel.c1) {
          patch.bl = true;
        } else if (kind === "right" && c === sel.c2) {
          patch.br = true;
        }
        if (Object.keys(patch).length > 0) {
          setCell(next, c, r, patch);
        }
      }
    }
    commit(next);
  };

  /* ---- selection handlers ---- */

  const beginEdit = (c: number, r: number, initial?: string) => {
    // A checkbox has no text to edit — "editing" it (F2, double-click) ticks it.
    if (typeOf(c, r) === "checkbox") {
      toggleChecks({ c1: c, r1: r, c2: c, r2: r }, c, r);
      return;
    }
    editValue.current = initial ?? sheet.cells[cellRef(c, r)]?.v ?? "";
    setEditText(editValue.current);
    pointStart.current = null;
    setEditing({ c, r });
  };

  /** Ticks or unticks every checkbox in `rect`, all to the opposite of the
   *  clicked/active cell (c, r) — like Space over a selection in Sheets. */
  const toggleChecks = (rect: Rect, c: number, r: number) => {
    const to = isChecked(sheet.cells[cellRef(c, r)]?.v) ? "FALSE" : "TRUE";
    const next = cloneSheet();
    for (let cc = rect.c1; cc <= rect.c2; cc++) {
      for (let rr = rect.r1; rr <= rect.r2; rr++) {
        if (typeOf(cc, rr) === "checkbox") {
          setCell(next, cc, rr, { v: to });
        }
      }
    }
    commit(next);
  };

  /** Adds a new option to a list column from its open dropdown and picks it. */
  const addListOption = (c: number, r: number, text: string) => {
    const option = text.trim();
    if (!option) {
      return;
    }
    const next = cloneSheet();
    const list = next.colLists?.[c] ?? [];
    if (!list.includes(option)) {
      next.colLists = { ...next.colLists, [c]: [...list, option] };
    }
    setCell(next, c, r, { v: option, runs: undefined });
    commit(next);
  };

  const commitEdit = () => {
    if (editing) {
      setCellValue(editing.c, editing.r, editValue.current);
    }
    pointStart.current = null;
    pointDragging.current = false;
    setEditing(null);
  };

  /* ---- formula point mode: click/drag cells into a formula ---- */

  /** True when the edited cell is a formula whose caret expects a cell reference
   *  (just after =, (, comma, an operator, or mid-insertion of a ref). */
  const inPointMode = (): boolean => {
    const input = editInputRef.current;
    if (!input || !editText.startsWith("=")) {
      return false;
    }
    if (pointStart.current !== null) {
      return true;
    }
    const before = input.value.slice(0, input.selectionStart ?? input.value.length).replace(/\s+$/, "");
    if (before === "") {
      return false;
    }
    return "=(,+-*/^&<>:".includes(before[before.length - 1]);
  };

  /** Inserts (or, mid-drag, replaces) a reference at the formula caret. */
  const insertRefAtPoint = (refText: string) => {
    const input = editInputRef.current;
    if (!input) {
      return;
    }
    const text = input.value;
    let start: number;
    let end: number;
    if (pointStart.current !== null) {
      start = pointStart.current;
      end = start + pointLen.current;
    } else {
      start = input.selectionStart ?? text.length;
      end = input.selectionEnd ?? start;
      pointStart.current = start;
    }
    const next = text.slice(0, start) + refText + text.slice(end);
    pointLen.current = refText.length;
    input.value = next;
    editValue.current = next;
    setEditText(next);
    const caret = start + refText.length;
    input.setSelectionRange(caret, caret);
  };

  const selectCell = (c: number, r: number, extend: boolean) => {
    if (extend && anchor.current) {
      setSel(normRect(anchor.current, { c, r }));
    } else {
      anchor.current = { c, r };
      setSel({ c1: c, r1: r, c2: c, r2: r });
    }
  };

  const selectColumns = (c1: number, c2: number) => {
    anchor.current = { c: c1, r: 0 };
    setSel({ c1: Math.min(c1, c2), c2: Math.max(c1, c2), r1: 0, r2: rows - 1 });
  };

  const selectRows = (r1: number, r2: number) => {
    anchor.current = { c: 0, r: r1 };
    setSel({ c1: 0, c2: cols - 1, r1: Math.min(r1, r2), r2: Math.max(r1, r2) });
  };

  const selectAll = () => {
    anchor.current = { c: 0, r: 0 };
    setSel({ c1: 0, r1: 0, c2: cols - 1, r2: rows - 1 });
    scrollRef.current?.focus({ preventScroll: true });
  };

  const selScope = (): "cells" | "columns" | "rows" => {
    if (!sel) {
      return "cells";
    }
    if (sel.r1 === 0 && sel.r2 === rows - 1 && !(sel.c1 === 0 && sel.c2 === cols - 1)) {
      return "columns";
    }
    if (sel.c1 === 0 && sel.c2 === cols - 1 && !(sel.r1 === 0 && sel.r2 === rows - 1)) {
      return "rows";
    }
    return "cells";
  };

  const openMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    setMenu({ x: e.clientX, y: e.clientY, scope: selScope() });
  };

  /* ---- clipboard (TSV interop with Excel / Sheets) ---- */

  const buildCopy = (): { tsv: string; cells: (SheetCell | undefined)[][] } | null => {
    if (!sel) {
      return null;
    }
    const cells: (SheetCell | undefined)[][] = [];
    for (let r = sel.r1; r <= sel.r2; r++) {
      const row: (SheetCell | undefined)[] = [];
      for (let c = sel.c1; c <= sel.c2; c++) {
        const cell = sheet.cells[cellRef(c, r)];
        row.push(cell ? { ...cell } : undefined);
      }
      cells.push(row);
    }
    const tsv = toTSV(cells.map((row) => row.map((cell) => cell?.v ?? "")));
    return { tsv, cells };
  };

  /** Writes the selection to a clipboard event (used by native copy/cut). */
  const writeClipboard = (e: React.ClipboardEvent): boolean => {
    const copy = buildCopy();
    if (!copy) {
      return false;
    }
    lastCopy.current = copy;
    e.clipboardData.setData("text/plain", copy.tsv);
    return true;
  };

  /** Fallback copy for the toolbar button (no clipboard event to write into). */
  const doCopyButton = () => {
    const copy = buildCopy();
    if (!copy) {
      return;
    }
    lastCopy.current = copy;
    navigator.clipboard?.writeText(copy.tsv).catch(() => {});
  };

  /** Pastes clipboard content at the selection, growing the sheet to fit. Our
   *  own copy restores the style-carrying cells; an external paste prefers the
   *  HTML flavour (Google Sheets / Excel: colours, bold, widths, formulas) and
   *  detects dropdown and price columns from the values. */
  const pasteClipboard = (text: string, html: string) => {
    if (!sel || (!text && !html)) {
      return;
    }
    const internal = lastCopy.current && text === lastCopy.current.tsv ? lastCopy.current.cells : null;
    if (internal) {
      pasteGrid({ cells: internal, colWidths: [] }, false);
      return;
    }
    const rich = html ? parseClipboardHtml(html) : null;
    pasteGrid(rich ?? { cells: fromTSV(text).map((row) => row.map((v) => ({ v }))), colWidths: [] }, true);
  };

  const pasteGrid = (grid: PastedGrid, external: boolean) => {
    if (!sel || grid.cells.length === 0) {
      return;
    }
    const startC = sel.c1;
    const startR = sel.r1;
    const height = grid.cells.length;
    const width = Math.max(...grid.cells.map((row) => row.length));
    const next = cloneSheet();
    next.cols = Math.max(next.cols, startC + width);
    next.rows = Math.max(next.rows, startR + height);
    const formulas: { c: number; r: number; shown: string }[] = [];
    for (let dr = 0; dr < height; dr++) {
      for (let dc = 0; dc < width; dc++) {
        const { formulaValue, ...src } = grid.cells[dr][dc] ?? {};
        const c = startC + dc;
        const r = startR + dr;
        const v = src.v?.startsWith("=") ? anchorFormula(src.v, c, r) : src.v ?? "";
        setCell(next, c, r, { ...CLEAR_CELL, ...src, v });
        if (formulaValue !== undefined) {
          formulas.push({ c, r, shown: formulaValue });
        }
      }
    }
    // A formula using a function we don't support keeps the value Sheets showed.
    const check = makeFormulaEngine((c, r) => next.cells[cellRef(c, r)]?.v ?? "");
    const broken = formulas.filter((f) => check.get(f.c, f.r).startsWith("#") && !f.shown.startsWith("#"));
    for (const f of broken) {
      setCell(next, f.c, f.r, { v: f.shown });
    }
    if (external) {
      grid.colWidths.forEach((w, dc) => {
        if (w) {
          next.colWidths = { ...next.colWidths, [startC + dc]: w };
        }
      });
      const values = grid.cells.map((row) => row.map((cell) => cell?.formulaValue ?? cell?.v ?? ""));
      guessColumnTypes(values).forEach((guess, dc) => {
        if (!guess) {
          return;
        }
        const c = startC + dc;
        if (guess.type === "list") {
          const existing = next.colLists?.[c] ?? [];
          next.colLists = { ...next.colLists, [c]: [...existing, ...guess.options!.filter((o) => !existing.includes(o))] };
          // An option whose cells all share one (non-default) text colour gets
          // that colour as its own, so every chip of it shows it.
          const styles = { ...next.colListColors?.[c] };
          for (const option of guess.options!) {
            const colours = new Set<string | undefined>();
            for (let dr = guess.fromRow; dr < height; dr++) {
              const cell = next.cells[cellRef(c, startR + dr)];
              if (cell?.v === option) {
                colours.add(cell.color);
              }
            }
            const [only] = [...colours];
            if (colours.size === 1 && only && only !== "#000000" && !styles[option]) {
              styles[option] = { color: only };
            }
          }
          next.colListColors = { ...next.colListColors, [c]: styles };
        }
        for (let dr = guess.fromRow; dr < height; dr++) {
          const ref = cellRef(c, startR + dr);
          const v = next.cells[ref]?.v ?? "";
          const patch: Partial<SheetCell> = { type: guess.type };
          if (guess.type === "price" && !v.startsWith("=")) {
            patch.v = stripPrice(v);
          }
          setCell(next, c, startR + dr, patch);
        }
      });
    }
    commit(next);
    setSel({ c1: startC, r1: startR, c2: startC + width - 1, r2: startR + height - 1 });
  };

  const doPasteButton = () => {
    navigator.clipboard
      ?.readText()
      .then((text) => pasteClipboard(text, ""))
      .catch(() => {});
  };

  const doCutButton = () => {
    doCopyButton();
    applyToSelection({ v: "" });
  };

  /** Moves a whole block of cells by (dc, dr) — clears the source, overwrites
   *  the destination — and follows it with the selection. */
  const moveBlock = (block: Rect, dc: number, dr: number) => {
    if (block.c1 + dc < 0 || block.r1 + dr < 0) {
      return; // would move off the top / left edge
    }
    const next = cloneSheet();
    const moved: { ref: string; cell: SheetCell }[] = [];
    for (let cc = block.c1; cc <= block.c2; cc++) {
      for (let rr = block.r1; rr <= block.r2; rr++) {
        const cell = next.cells[cellRef(cc, rr)];
        if (cell) {
          moved.push({ ref: cellRef(cc + dc, rr + dr), cell });
        }
        delete next.cells[cellRef(cc, rr)];
      }
    }
    // Clear the destination region, then drop the moved cells in.
    for (let cc = block.c1 + dc; cc <= block.c2 + dc; cc++) {
      for (let rr = block.r1 + dr; rr <= block.r2 + dr; rr++) {
        delete next.cells[cellRef(cc, rr)];
      }
    }
    for (const m of moved) {
      next.cells[m.ref] = m.cell;
    }
    next.cols = Math.max(next.cols, block.c2 + dc + 1);
    next.rows = Math.max(next.rows, block.r2 + dr + 1);
    commit(next);
    setSel({ c1: block.c1 + dc, r1: block.r1 + dr, c2: block.c2 + dc, r2: block.r2 + dr });
  };

  /* ---- structure ops ---- */

  const addColumns = (n: number) => commit({ ...cloneSheet(), minCols: cols + n });
  const addRows = (n: number) => commit({ ...cloneSheet(), minRows: rows + n });

  /** Inserts `n` empty columns at index `at`, shifting everything from there right. */
  const insertColumns = (at: number, n: number) => {
    const next = cloneSheet();
    const moved: Record<string, SheetCell> = {};
    for (const [ref, cell] of Object.entries(next.cells)) {
      const { c, r } = parseRef(ref);
      moved[c >= at ? cellRef(c + n, r) : ref] = cell;
    }
    next.cells = moved;
    next.minCols = Math.max(next.minCols ?? 0, cols + n);
    shiftIndexMaps(next, "col", at, -n);
    if (freezeCols > at) {
      next.freezeCols = freezeCols + n;
    }
    commit(next);
  };

  /** Inserts `n` empty rows at index `at`, shifting everything from there down. */
  const insertRows = (at: number, n: number) => {
    const next = cloneSheet();
    const moved: Record<string, SheetCell> = {};
    for (const [ref, cell] of Object.entries(next.cells)) {
      const { c, r } = parseRef(ref);
      moved[r >= at ? cellRef(c, r + n) : ref] = cell;
    }
    next.cells = moved;
    next.minRows = Math.max(next.minRows ?? 0, rows + n);
    shiftIndexMaps(next, "row", at, -n);
    if (freezeRows > at) {
      next.freezeRows = freezeRows + n;
    }
    commit(next);
  };

  const deleteColumns = (c1: number, c2: number) => {
    const next = cloneSheet();
    const kept: Record<string, SheetCell> = {};
    const removed = c2 - c1 + 1;
    for (const [ref, cell] of Object.entries(next.cells)) {
      const { c, r } = parseRef(ref);
      if (c < c1) {
        kept[ref] = cell;
      } else if (c > c2) {
        kept[cellRef(c - removed, r)] = cell;
      }
    }
    next.cells = kept;
    next.cols = Math.max(1, cols - removed);
    shiftIndexMaps(next, "col", c1, removed);
    commit(next);
    setSel(null);
  };

  const deleteRows = (r1: number, r2: number) => {
    const next = cloneSheet();
    const kept: Record<string, SheetCell> = {};
    const removed = r2 - r1 + 1;
    for (const [ref, cell] of Object.entries(next.cells)) {
      const { c, r } = parseRef(ref);
      if (r < r1) {
        kept[ref] = cell;
      } else if (r > r2) {
        kept[cellRef(c, r - removed)] = cell;
      }
    }
    next.cells = kept;
    next.rows = Math.max(1, rows - removed);
    shiftIndexMaps(next, "row", r1, removed);
    commit(next);
    setSel(null);
  };

  /** Reorders columns c1..c2 to sit before `target`, remapping cells and the
   *  per-column sizing/type/list maps. Follows the moved block with selection. */
  const moveColumns = (c1: number, c2: number, target: number) => {
    if (target >= c1 && target <= c2) {
      return; // dropped onto itself
    }
    const order: number[] = [];
    for (let i = 0; i < cols; i++) {
      order.push(i);
    }
    const count = c2 - c1 + 1;
    const moving = order.splice(c1, count);
    const pos = order.indexOf(target);
    const insertAt = pos === -1 ? order.length : pos;
    order.splice(insertAt, 0, ...moving);
    // order[newIndex] = oldIndex → invert to oldIndex → newIndex.
    const newOf: Record<number, number> = {};
    order.forEach((oldC, newC) => (newOf[oldC] = newC));

    const next = cloneSheet();
    const cells: Record<string, SheetCell> = {};
    for (const [ref, cell] of Object.entries(next.cells)) {
      const { c, r } = parseRef(ref);
      cells[cellRef(newOf[c] ?? c, r)] = cell;
    }
    next.cells = cells;
    next.colWidths = remapIndexMap(next.colWidths, newOf);
    next.colTypes = remapIndexMap(next.colTypes, newOf);
    next.colLists = remapIndexMap(next.colLists, newOf);
    next.colListColors = remapIndexMap(next.colListColors, newOf);
    commit(next);
    setSel({ c1: insertAt, c2: insertAt + count - 1, r1: 0, r2: rows - 1 });
  };

  const moveRows = (r1: number, r2: number, target: number) => {
    if (target >= r1 && target <= r2) {
      return;
    }
    const order: number[] = [];
    for (let i = 0; i < rows; i++) {
      order.push(i);
    }
    const count = r2 - r1 + 1;
    const moving = order.splice(r1, count);
    const pos = order.indexOf(target);
    const insertAt = pos === -1 ? order.length : pos;
    order.splice(insertAt, 0, ...moving);
    const newOf: Record<number, number> = {};
    order.forEach((oldR, newR) => (newOf[oldR] = newR));

    const next = cloneSheet();
    const cells: Record<string, SheetCell> = {};
    for (const [ref, cell] of Object.entries(next.cells)) {
      const { c, r } = parseRef(ref);
      cells[cellRef(c, newOf[r] ?? r)] = cell;
    }
    next.cells = cells;
    next.rowHeights = remapIndexMap(next.rowHeights, newOf);
    commit(next);
    setSel({ c1: 0, c2: cols - 1, r1: insertAt, r2: insertAt + count - 1 });
  };

  const resizeSelection = (px: number) => {
    const scope = selScope();
    if (!sel || (scope !== "columns" && scope !== "rows")) {
      return;
    }
    const next = cloneSheet();
    if (scope === "columns") {
      for (let c = sel.c1; c <= sel.c2; c++) {
        next.colWidths = { ...next.colWidths, [c]: px };
      }
    } else {
      for (let r = sel.r1; r <= sel.r2; r++) {
        next.rowHeights = { ...next.rowHeights, [r]: px };
      }
    }
    commit(next);
  };

  const setSelectionType = (type: SheetCellType, list?: string[], colors?: Record<string, SheetOptionStyle>) => {
    if (!sel) {
      return;
    }
    const next = cloneSheet();
    const scope = selScope();
    // List options are shared per column, so store them for every column the
    // selection spans regardless of whether whole columns or just cells are
    // selected — otherwise a cell-scoped list would have an empty dropdown.
    if (type === "list" && list) {
      for (let col = sel.c1; col <= sel.c2; col++) {
        next.colLists = { ...next.colLists, [col]: list };
        next.colListColors = { ...next.colListColors, [col]: colors ?? {} };
      }
    }
    if (scope === "columns") {
      // A whole-column type is stored per-column so new cells inherit it.
      for (let col = sel.c1; col <= sel.c2; col++) {
        next.colTypes = { ...next.colTypes, [col]: type };
      }
    } else {
      for (let col = sel.c1; col <= sel.c2; col++) {
        for (let r = sel.r1; r <= sel.r2; r++) {
          setCell(next, col, r, { type });
        }
      }
    }
    commit(next);
  };

  /** Orders a line of non-empty cells. Alpha = pure text order; numeric = by
   *  number with any non-numeric cells kept together after the numbers. */
  const orderCells = (cells: SheetCell[], mode: "alpha" | "num", dir: "asc" | "desc"): SheetCell[] => {
    const sign = dir === "asc" ? 1 : -1;
    if (mode === "alpha") {
      return [...cells].sort((a, b) => sign * (a.v ?? "").localeCompare(b.v ?? "", undefined, { sensitivity: "base" }));
    }
    // Numeric: split numbers from text so the two kinds never interleave.
    const numeric: SheetCell[] = [];
    const text: SheetCell[] = [];
    for (const cell of cells) {
      const n = Number((cell.v ?? "").trim());
      if ((cell.v ?? "").trim() !== "" && !isNaN(n)) {
        numeric.push(cell);
      } else {
        text.push(cell);
      }
    }
    numeric.sort((a, b) => sign * (Number(a.v) - Number(b.v)));
    return [...numeric, ...text];
  };

  /** Sorts each column in c1..c2 over rows rowStart..rowEnd (so a header row can
   *  be excluded), independently per column. Empty cells sink to the bottom. */
  const sortColumns = (c1: number, c2: number, rowStart: number, rowEnd: number, mode: "alpha" | "num", dir: "asc" | "desc") => {
    const next = cloneSheet();
    for (let c = c1; c <= c2; c++) {
      const filled: SheetCell[] = [];
      for (let r = rowStart; r <= rowEnd; r++) {
        const cell = sheet.cells[cellRef(c, r)];
        if (cell && (cell.v ?? "").trim() !== "") {
          filled.push(cell);
        }
        delete next.cells[cellRef(c, r)];
      }
      orderCells(filled, mode, dir).forEach((cell, i) => {
        next.cells[cellRef(c, rowStart + i)] = cell;
      });
    }
    commit(next);
  };

  /** Sorts each row in r1..r2 over columns colStart..colEnd, empties to the right. */
  const sortRows = (r1: number, r2: number, colStart: number, colEnd: number, mode: "alpha" | "num", dir: "asc" | "desc") => {
    const next = cloneSheet();
    for (let r = r1; r <= r2; r++) {
      const filled: SheetCell[] = [];
      for (let c = colStart; c <= colEnd; c++) {
        const cell = sheet.cells[cellRef(c, r)];
        if (cell && (cell.v ?? "").trim() !== "") {
          filled.push(cell);
        }
        delete next.cells[cellRef(c, r)];
      }
      orderCells(filled, mode, dir).forEach((cell, i) => {
        next.cells[cellRef(colStart + i, r)] = cell;
      });
    }
    commit(next);
  };

  /* ---- render ---- */

  let totalWidth = ROW_HEADER_W;
  for (let c = 0; c < cols; c++) {
    totalWidth += widthOf(c);
  }

  // Fresh formula engine each render over the current cells (memoised + cycle
  // safe internally). A cell whose text starts with "=" shows its result.
  const engine = makeFormulaEngine((c, r) => sheet.cells[cellRef(c, r)]?.v ?? "");

  // Conditional rules (first match wins) and alternating row fills. Precedence
  // when styling a cell: conditional > the cell's own style > banding.
  const condRules = (sheet.cond ?? []).flatMap((rule) => {
    const rect = parseRange(rule.range);
    return rect ? [{ rule, rect }] : [];
  });
  const condFor = (c: number, r: number) =>
    condRules.find(({ rule, rect }) => rectHas(rect, c, r) && condMatches(rule, engine.get(c, r)))?.rule;
  const bandFor = (c: number, r: number): string | undefined => {
    const b = sheet.banding;
    if (!b || c > usedMaxCol || r > usedMaxRow) {
      return undefined;
    }
    if (r === 0 && b.header) {
      return b.header;
    }
    return (b.header ? r - 1 : r) % 2 === 0 ? b.a : b.b;
  };

  // While editing a formula, parse its cell references so we can outline them in
  // the grid (dotted, one colour each) and colour the matching text.
  const activeFormula = editing && editText.startsWith("=") ? analyzeFormula(editText) : null;

  const pxLeft = (c: number) => frozenLeft(c);
  const pxTop = (r: number) => frozenTop(r);

  // Format-bar readout: the active cell's raw value (formula visible) plus, for a
  // multi-cell selection, a chosen aggregate of the numeric values in it.
  const isMultiSel = !!sel && (sel.c1 !== sel.c2 || sel.r1 !== sel.r2);
  const activeRaw = sel ? sheet.cells[cellRef(sel.c1, sel.r1)]?.v ?? "" : "";
  const activeRawSegments = activeRaw.startsWith("=") ? analyzeFormula(activeRaw).segments : null;
  const aggregateReadout = (): string => {
    if (!sel) {
      return "";
    }
    const nums: number[] = [];
    for (let c = sel.c1; c <= sel.c2; c++) {
      for (let r = sel.r1; r <= sel.r2; r++) {
        const raw = sheet.cells[cellRef(c, r)]?.v ?? "";
        const s = raw.startsWith("=") ? engine.get(c, r) : raw;
        const n = Number(s);
        if (s.trim() !== "" && !isNaN(n)) {
          nums.push(n);
        }
      }
    }
    if (aggFn === "COUNT") {
      return String(nums.length);
    }
    if (!nums.length) {
      return "—";
    }
    const sum = nums.reduce((p, x) => p + x, 0);
    const val =
      aggFn === "SUM" ? sum : aggFn === "AVERAGE" ? sum / nums.length : aggFn === "MIN" ? Math.min(...nums) : Math.max(...nums);
    return String(Math.round(val * 1e6) / 1e6);
  };

  const onGridKeyDown = (e: React.KeyboardEvent) => {
    if (editing) {
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") {
      e.preventDefault();
      selectAll();
      return;
    }
    if (!editUnlocked || !sel) {
      return;
    }
    const active = { c: sel.c1, r: sel.r1 };
    const move = (dc: number, dr: number) => {
      e.preventDefault();
      selectCell(
        Math.max(0, Math.min(cols - 1, active.c + dc)),
        Math.max(0, Math.min(rows - 1, active.r + dr)),
        e.shiftKey
      );
    };
    if (e.ctrlKey || e.metaKey) {
      const key = e.key.toLowerCase();
      // Copy / cut / paste are handled by the native clipboard events on the
      // grid (so Excel/Sheets interop works both ways) — not intercepted here.
      if (key === "z" && !e.shiftKey) {
        e.preventDefault();
        undo();
        return;
      }
      if (key === "y" || (key === "z" && e.shiftKey)) {
        e.preventDefault();
        redo();
        return;
      }
      if (key === "b") {
        e.preventDefault();
        toggleBold();
        return;
      }
      if (key === "i") {
        e.preventDefault();
        toggleItalic();
        return;
      }
    }
    switch (e.key) {
      case "ArrowUp":
        return move(0, -1);
      case "ArrowDown":
      case "Enter":
        return move(0, 1);
      case "ArrowLeft":
        return move(-1, 0);
      case "ArrowRight":
      case "Tab":
        return move(1, 0);
      case "Delete":
      case "Backspace":
        e.preventDefault();
        applyToSelection({ v: "" });
        return;
      case "F2":
        e.preventDefault();
        beginEdit(active.c, active.r);
        return;
    }
    // A printable character starts editing, replacing the cell (Excel behaviour).
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (typeOf(active.c, active.r) === "checkbox") {
        if (e.key === " ") {
          e.preventDefault();
          toggleChecks(sel, active.c, active.r);
        }
        return;
      }
      if (typeOf(active.c, active.r) !== "list") {
        e.preventDefault();
        beginEdit(active.c, active.r, e.key);
      }
    }
  };

  const active = activeCell();

  /** The selection as an A1 range ("D:D" for whole columns) for new rules. */
  const selRange = (): string => {
    if (!sel) {
      return "A1";
    }
    if (selScope() === "columns") {
      return `${colName(sel.c1)}:${colName(sel.c2)}`;
    }
    const a = cellRef(sel.c1, sel.r1);
    const b = cellRef(sel.c2, sel.r2);
    return a === b ? a : `${a}:${b}`;
  };

  const zoom = sheet.zoom ?? 1;
  const zoomPct = Math.round(zoom * 100);
  const setZoomPct = (pct: number) =>
    scheduleSave({ ...sheet, zoom: Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(pct))) / 100 });
  const viewControls = (
    <>
      <button className="sheet-fmt-btn" title="Zoom out" disabled={zoomPct <= ZOOM_MIN} onClick={() => setZoomPct(zoomPct - 5)}>
        <ZoomOut />
      </button>
      <label className="sheet-zoom-label" title="Zoom — type a percentage">
        <input
          key={zoomPct}
          className="sheet-zoom-input"
          defaultValue={zoomPct}
          inputMode="numeric"
          onFocus={(e) => e.target.select()}
          onBlur={(e) => {
            const pct = parseInt(e.target.value, 10);
            if (isNaN(pct)) {
              e.target.value = String(zoomPct);
            } else {
              setZoomPct(pct);
            }
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.currentTarget.blur();
            } else if (e.key === "Escape") {
              e.currentTarget.value = String(zoomPct);
              e.currentTarget.blur();
            }
          }}
        />
        %
      </label>
      <button className="sheet-fmt-btn" title="Zoom in" disabled={zoomPct >= ZOOM_MAX} onClick={() => setZoomPct(zoomPct + 5)}>
        <ZoomIn />
      </button>
    </>
  );

  return (
    <div
      className={[
        "sheet",
        props.fill ? "fill" : props.full ? "full" : "",
        !props.full && props.width != null && props.align && props.align !== "left" ? `h-${props.align}` : "",
      ]
        .filter(Boolean)
        .join(" ")}
      style={!props.full && props.width != null ? { width: props.width, maxWidth: "100%" } : undefined}
      onContextMenu={(e) => e.preventDefault()}
    >
      {editUnlocked && (
        <div className="sheet-formatbar">
          <button className="sheet-fmt-btn" title="Undo (Ctrl+Z)" disabled={undoStack.current.length === 0} onClick={undo}>
            <Undo2 />
          </button>
          <button className="sheet-fmt-btn" title="Redo (Ctrl+Y)" disabled={redoStack.current.length === 0} onClick={redo}>
            <Redo2 />
          </button>
          <span className="sheet-fmt-sep" />
          <button className="sheet-fmt-btn" title="Copy (Ctrl+C)" disabled={!sel} onClick={doCopyButton}>
            <Copy />
          </button>
          <button className="sheet-fmt-btn" title="Paste (Ctrl+V)" disabled={!sel} onClick={doPasteButton}>
            <ClipboardPaste />
          </button>
          <span className="sheet-fmt-sep" />
          <button
            className={`sheet-fmt-btn${active?.bold ? " on" : ""}`}
            title="Bold (Ctrl+B)"
            disabled={!sel}
            onClick={toggleBold}
          >
            <Bold />
          </button>
          <button
            className={`sheet-fmt-btn${active?.italic ? " on" : ""}`}
            title="Italic (Ctrl+I)"
            disabled={!sel}
            onClick={toggleItalic}
          >
            <Italic />
          </button>
          <span className="sheet-fmt-sep" />
          <button className="sheet-fmt-btn" title="Smaller text" disabled={!sel} onClick={() => bumpSize(-2)}>
            <span className="sheet-fmt-az small">A</span>
          </button>
          <span className="sheet-fmt-size">{active?.size ?? SHEET_DEFAULT_FONT_SIZE}</span>
          <button className="sheet-fmt-btn" title="Larger text" disabled={!sel} onClick={() => bumpSize(2)}>
            <span className="sheet-fmt-az large">A</span>
          </button>
          <span className="sheet-fmt-sep" />
          <button
            className={`sheet-fmt-btn${(active?.align ?? "left") === "left" ? " on" : ""}`}
            title="Align left"
            disabled={!sel}
            onClick={() => setAlign("left")}
          >
            <AlignLeft />
          </button>
          <button
            className={`sheet-fmt-btn${active?.align === "center" ? " on" : ""}`}
            title="Align center"
            disabled={!sel}
            onClick={() => setAlign("center")}
          >
            <AlignCenter />
          </button>
          <button
            className={`sheet-fmt-btn${active?.align === "right" ? " on" : ""}`}
            title="Align right"
            disabled={!sel}
            onClick={() => setAlign("right")}
          >
            <AlignRight />
          </button>
          <span className="sheet-fmt-sep" />
          {(["color", "bg"] as const).map((kind) => (
            <span key={kind} className="sheet-border">
              <button
                className={`sheet-fmt-btn${colorPop === kind ? " on" : ""}`}
                title={kind === "color" ? "Text colour" : "Fill colour"}
                disabled={!sel}
                onClick={() => setColorPop((p) => (p === kind ? null : kind))}
              >
                <span className="sheet-color-btn">
                  {kind === "color" ? <Baseline /> : <PaintBucket />}
                  <span
                    className="sheet-color-bar"
                    style={{ background: colorToCss(active?.[kind]) }}
                  />
                </span>
              </button>
              {colorPop === kind && (
                <span className="sheet-border-pop sheet-bar-colorpop">
                  <ColorSwatchPanel
                    onPick={(v) => {
                      applyToSelection(kind === "color" ? { color: v } : { bg: v });
                      setColorPop(null);
                    }}
                  />
                </span>
              )}
            </span>
          ))}
          <span className="sheet-border">
            <button
              className={`sheet-fmt-btn${colorPop === "band" ? " on" : ""}`}
              title="Alternating colours"
              onClick={() => setColorPop((p) => (p === "band" ? null : "band"))}
            >
              <Rows3 />
            </button>
            {colorPop === "band" && (
              <span className="sheet-border-pop sheet-bar-colorpop">
                <BandingPanel value={sheet.banding} onChange={(banding) => scheduleSave({ ...sheet, banding })} />
              </span>
            )}
          </span>
          <span className="sheet-border">
            <button
              className={`sheet-fmt-btn${colorPop === "cond" ? " on" : ""}`}
              title="Conditional formatting"
              onClick={() => setColorPop((p) => (p === "cond" ? null : "cond"))}
            >
              <Highlighter />
            </button>
            {colorPop === "cond" && (
              <span className="sheet-border-pop sheet-cond-pop">
                <CondPanel
                  rules={sheet.cond ?? []}
                  newRange={selRange()}
                  onChange={(cond) => scheduleSave({ ...sheet, cond })}
                />
              </span>
            )}
          </span>
          <span className="sheet-border">
            <button
              className={`sheet-fmt-btn${borderOpen ? " on" : ""}`}
              title="Borders"
              disabled={!sel}
              onClick={() => setBorderOpen((o) => !o)}
            >
              <Table />
            </button>
            {borderOpen && (
              <span className="sheet-border-pop">
                <button className="sheet-fmt-btn" title="All borders" onClick={() => (applyBorders("all"), setBorderOpen(false))}>
                  <Grid2x2 />
                </button>
                <button className="sheet-fmt-btn" title="Outer border" onClick={() => (applyBorders("outer"), setBorderOpen(false))}>
                  <Square />
                </button>
                <button className="sheet-fmt-btn" title="Top border" onClick={() => (applyBorders("top"), setBorderOpen(false))}>
                  <PanelTop />
                </button>
                <button className="sheet-fmt-btn" title="Bottom border" onClick={() => (applyBorders("bottom"), setBorderOpen(false))}>
                  <PanelBottom />
                </button>
                <button className="sheet-fmt-btn" title="Left border" onClick={() => (applyBorders("left"), setBorderOpen(false))}>
                  <PanelLeft />
                </button>
                <button className="sheet-fmt-btn" title="Right border" onClick={() => (applyBorders("right"), setBorderOpen(false))}>
                  <PanelRight />
                </button>
                <button className="sheet-fmt-btn" title="No border" onClick={() => (applyBorders("none"), setBorderOpen(false))}>
                  <Ban />
                </button>
              </span>
            )}
          </span>

          {/* Right-aligned readout: aggregate (multi-select) + active cell value. */}
          <span className="sheet-fmt-grow" />
          {isMultiSel && (
            <span className="sheet-agg">
              <button className="sheet-agg-btn" onClick={() => setAggOpen((o) => !o)} title="Choose aggregate">
                {aggFn.charAt(0) + aggFn.slice(1).toLowerCase()}: <b>{aggregateReadout()}</b> ▾
              </button>
              {aggOpen && (
                <span className="sheet-agg-pop">
                  {(["SUM", "AVERAGE", "COUNT", "MIN", "MAX"] as const).map((fn) => (
                    <button
                      key={fn}
                      className={`sheet-menu-item${fn === aggFn ? " on" : ""}`}
                      onClick={() => {
                        setAggFn(fn);
                        setAggOpen(false);
                      }}
                    >
                      {fn.charAt(0) + fn.slice(1).toLowerCase()}
                    </button>
                  ))}
                </span>
              )}
            </span>
          )}
          <span className="sheet-bar-value" title={activeRaw || undefined}>
            {activeRawSegments ? (
              activeRawSegments.map((seg, i) => (
                <span key={i} style={seg.color ? { color: seg.color } : undefined}>
                  {seg.text}
                </span>
              ))
            ) : activeRaw ? (
              activeRaw
            ) : (
              <span className="sheet-bar-empty">—</span>
            )}
          </span>
          {viewControls}
        </div>
      )}
      <div
        ref={scrollRef}
        className="sheet-scroll"
        style={props.height != null ? { height: props.height, maxHeight: "none" } : undefined}
        tabIndex={0}
        onKeyDown={onGridKeyDown}
        onCopy={(e) => {
          if (!editing && writeClipboard(e)) {
            e.preventDefault();
          }
        }}
        onCut={(e) => {
          if (!editing && editUnlocked && writeClipboard(e)) {
            e.preventDefault();
            applyToSelection({ v: "" });
          }
        }}
        onPaste={(e) => {
          if (editing || !editUnlocked) {
            return;
          }
          const text = e.clipboardData.getData("text/plain");
          const html = e.clipboardData.getData("text/html");
          if (text || html) {
            e.preventDefault();
            pasteClipboard(text, html);
          }
        }}
        onMouseUp={() => {
          dragging.current = false;
          disarm();
          if (pointDragging.current) {
            pointDragging.current = false;
            // Keep the formula editor focused so typing continues the formula.
            editInputRef.current?.focus({ preventScroll: true });
          }
        }}
        onMouseLeave={() => {
          dragging.current = false;
          disarm();
        }}
      >
        <div className="sheet-grid" style={{ width: totalWidth, zoom }}>
          {/* Header row: corner + column letters */}
          <div className="sheet-row sheet-head-row">
            <div
              className="sheet-corner"
              title="Select all"
              style={{ width: ROW_HEADER_W, zIndex: 20, cursor: "pointer" }}
              onClick={selectAll}
            />
            {Array.from({ length: cols }, (_, c) => (
              <div
                key={c}
                className={`sheet-colhead${sel && sel.c1 <= c && c <= sel.c2 ? " sel" : ""}${
                  c < freezeCols ? " frozen" : ""
                }${c === freezeCols - 1 ? " freeze-edge" : ""}${
                  headerDropTarget?.kind === "col" && headerDropTarget.i === c ? " drop-target" : ""
                }`}
                style={{
                  width: widthOf(c),
                  ...(c < freezeCols ? { position: "sticky", left: frozenLeft(c), zIndex: 11 } : null),
                }}
                draggable={editUnlocked}
                onClick={(e) => {
                  if (e.shiftKey && anchor.current) {
                    selectColumns(anchor.current.c, c);
                  } else {
                    selectColumns(c, c);
                  }
                }}
                onContextMenu={(e) => {
                  if (!sel || !(sel.c1 <= c && c <= sel.c2 && selScope() === "columns")) {
                    selectColumns(c, c);
                  }
                  openMenu(e);
                }}
                onDragStart={(e) => {
                  const inSel = !!sel && selScope() === "columns" && sel.c1 <= c && c <= sel.c2;
                  const a = inSel ? sel!.c1 : c;
                  const b = inSel ? sel!.c2 : c;
                  if (!inSel) {
                    selectColumns(c, c);
                  }
                  headerDrag.current = { kind: "col", a, b };
                  e.dataTransfer.setData("text/plain", "");
                }}
                onDragOver={(e) => {
                  if (headerDrag.current?.kind === "col") {
                    e.preventDefault();
                    setHeaderDropTarget({ kind: "col", i: c });
                  }
                }}
                onDragEnd={() => {
                  headerDrag.current = null;
                  setHeaderDropTarget(null);
                }}
                onDrop={(e) => {
                  const h = headerDrag.current;
                  headerDrag.current = null;
                  setHeaderDropTarget(null);
                  if (h?.kind === "col") {
                    e.preventDefault();
                    moveColumns(h.a, h.b, c);
                  }
                }}
              >
                {colName(c)}
                {editUnlocked && (
                  <span
                    className="sheet-col-resize"
                    onMouseDown={(e) =>
                      startResize(e, "col", c, widthOf(c), zoom, (px) => {
                        const next = cloneSheet();
                        next.colWidths = { ...next.colWidths, [c]: px };
                        commit(next);
                      })
                    }
                    onClick={(e) => e.stopPropagation()}
                  />
                )}
              </div>
            ))}
          </div>

          {/* Data rows */}
          {Array.from({ length: rows }, (_, r) => (
            <div
              className={`sheet-row${r < freezeRows ? " frozen-row" : ""}${
                r === freezeRows - 1 ? " freeze-edge-row" : ""
              }`}
              key={r}
              style={{ height: heightOf(r), ...(r < freezeRows ? { position: "sticky", top: frozenTop(r), zIndex: 8 } : null) }}
            >
              <div
                className={`sheet-rowhead${sel && sel.r1 <= r && r <= sel.r2 ? " sel" : ""}${
                  r < freezeRows ? " frozen" : ""
                }${headerDropTarget?.kind === "row" && headerDropTarget.i === r ? " drop-target" : ""}`}
                style={{ width: ROW_HEADER_W, ...(r < freezeRows ? { zIndex: 9 } : null) }}
                draggable={editUnlocked}
                onClick={(e) => {
                  if (e.shiftKey && anchor.current) {
                    selectRows(anchor.current.r, r);
                  } else {
                    selectRows(r, r);
                  }
                }}
                onContextMenu={(e) => {
                  if (!sel || !(sel.r1 <= r && r <= sel.r2 && selScope() === "rows")) {
                    selectRows(r, r);
                  }
                  openMenu(e);
                }}
                onDragStart={(e) => {
                  const inSel = !!sel && selScope() === "rows" && sel.r1 <= r && r <= sel.r2;
                  const a = inSel ? sel!.r1 : r;
                  const b = inSel ? sel!.r2 : r;
                  if (!inSel) {
                    selectRows(r, r);
                  }
                  headerDrag.current = { kind: "row", a, b };
                  e.dataTransfer.setData("text/plain", "");
                }}
                onDragOver={(e) => {
                  if (headerDrag.current?.kind === "row") {
                    e.preventDefault();
                    setHeaderDropTarget({ kind: "row", i: r });
                  }
                }}
                onDragEnd={() => {
                  headerDrag.current = null;
                  setHeaderDropTarget(null);
                }}
                onDrop={(e) => {
                  const h = headerDrag.current;
                  headerDrag.current = null;
                  setHeaderDropTarget(null);
                  if (h?.kind === "row") {
                    e.preventDefault();
                    moveRows(h.a, h.b, r);
                  }
                }}
              >
                {r + 1}
                {editUnlocked && (
                  <span
                    className="sheet-row-resize"
                    onMouseDown={(e) =>
                      startResize(e, "row", r, heightOf(r), zoom, (px) => {
                        const next = cloneSheet();
                        next.rowHeights = { ...next.rowHeights, [r]: px };
                        commit(next);
                      })
                    }
                    onClick={(e) => e.stopPropagation()}
                  />
                )}
              </div>

              {Array.from({ length: cols }, (_, c) => {
                const ref = cellRef(c, r);
                const cell = sheet.cells[ref];
                const cond = condFor(c, r);
                const fill = colorToCss(cond?.bg || cell?.bg || bandFor(c, r));
                const textColor = colorToCss(cond?.color || cell?.color);
                const selected = rectHas(sel, c, r);
                const isEditing = editing?.c === c && editing?.r === r;
                const type = typeOf(c, r);
                const list = colLists[c] ?? [];
                return (
                  <div
                    key={c}
                    className={`sheet-cell${selected ? " sel" : ""}${
                      selected && sel && sel.c1 === c && sel.r1 === r ? " active" : ""
                    }${isEditing && type === "list" ? " editing-list" : ""}${c < freezeCols ? " frozen-col" : ""}${
                      c === freezeCols - 1 ? " freeze-edge" : ""
                    }`}
                    style={{
                      width: widthOf(c),
                      color: colorToCss(cond?.color || cell?.color),
                      background: fill,
                      fontWeight: cond?.bold || cell?.bold ? 700 : undefined,
                      fontStyle: cell?.italic ? "italic" : undefined,
                      fontSize: cell?.size ? `${cell.size}px` : undefined,
                      borderTop: cell?.bt ? "2px solid var(--text-dim)" : undefined,
                      borderBottom: cell?.bb ? "2px solid var(--text-dim)" : undefined,
                      borderLeft: cell?.bl ? "2px solid var(--text-dim)" : undefined,
                      borderRight: cell?.br ? "2px solid var(--text-dim)" : undefined,
                      ...(c < freezeCols ? { position: "sticky", left: frozenLeft(c), zIndex: 5 } : null),
                    }}
                    draggable={editUnlocked && !isEditing && armedCell?.c === c && armedCell?.r === r}
                    onMouseDown={(e) => {
                      if (e.button !== 0) {
                        return;
                      }
                      // Editing this very cell — let the input handle the mouse so
                      // the caret moves and text can be selected without collapsing
                      // the cell or stealing focus back to the grid.
                      if (editing && editing.c === c && editing.r === r) {
                        return;
                      }
                      // Formula point mode: insert this cell's reference into the
                      // formula instead of selecting. preventDefault keeps the
                      // editor focused (no blur/commit). Skip the cell being edited
                      // so clicking into its own input just moves the caret.
                      if (editing && !(editing.c === c && editing.r === r) && inPointMode()) {
                        e.preventDefault();
                        pointDragging.current = true;
                        pointAnchor.current = { c, r };
                        insertRefAtPoint(cellRef(c, r));
                        return;
                      }
                      scrollRef.current?.focus({ preventScroll: true });
                      const multiSel = !!sel && (sel.c1 !== sel.c2 || sel.r1 !== sel.r2);
                      // Pressing inside an existing multi-selection keeps it (so a
                      // hold can drag the whole block); a plain click collapses it.
                      if (multiSel && rectHas(sel, c, r) && !e.shiftKey) {
                        clickToEdit.current = false;
                        pressInside.current = true;
                        pendingCollapse.current = { c, r };
                        dragging.current = false;
                        if (editUnlocked) {
                          if (armTimer.current) {
                            clearTimeout(armTimer.current);
                          }
                          armTimer.current = setTimeout(() => setArmedCell({ c, r }), 100);
                        }
                        return;
                      }
                      // A click on an already-active cell (not a fresh select) begins
                      // editing it — one click selects, a second click edits (or, for
                      // a list cell, opens its dropdown).
                      const wasSoleActive =
                        !!sel && sel.c1 === c && sel.c2 === c && sel.r1 === r && sel.r2 === r;
                      clickToEdit.current = wasSoleActive && !e.shiftKey;
                      pressInside.current = false;
                      pendingCollapse.current = null;
                      dragging.current = true;
                      selectCell(c, r, e.shiftKey);
                      // Arm this cell for dragging only after a press-and-hold, so
                      // a normal press still starts a selection drag.
                      if (editUnlocked && !e.shiftKey) {
                        if (armTimer.current) {
                          clearTimeout(armTimer.current);
                        }
                        armTimer.current = setTimeout(() => setArmedCell({ c, r }), 100);
                      }
                    }}
                    onMouseEnter={() => {
                      if (pointDragging.current && pointAnchor.current) {
                        // Extend the formula reference to cover the dragged range.
                        const a = pointAnchor.current;
                        const refText =
                          a.c === c && a.r === r
                            ? cellRef(c, r)
                            : `${cellRef(Math.min(a.c, c), Math.min(a.r, r))}:${cellRef(Math.max(a.c, c), Math.max(a.r, r))}`;
                        insertRefAtPoint(refText);
                        return;
                      }
                      if (dragging.current && anchor.current) {
                        // Moving to extend the selection means this isn't a drag —
                        // cancel the pending arm so it stays a selection gesture.
                        clickToEdit.current = false;
                        disarm();
                        setSel(normRect(anchor.current, { c, r }));
                      } else if (pressInside.current && pendingCollapse.current && !armedCell) {
                        // Pressed inside a selection then moved before the block
                        // armed → begin a fresh selection from the pressed cell.
                        const start = pendingCollapse.current;
                        pressInside.current = false;
                        pendingCollapse.current = null;
                        disarm();
                        dragging.current = true;
                        anchor.current = start;
                        setSel(normRect(start, { c, r }));
                      }
                    }}
                    onClick={() => {
                      if (pressInside.current && pendingCollapse.current) {
                        const p = pendingCollapse.current;
                        pressInside.current = false;
                        pendingCollapse.current = null;
                        if (!armedCell) {
                          selectCell(p.c, p.r, false);
                        }
                        return;
                      }
                      // A checkbox ticks only from its box (or Space / F2), not
                      // from a click elsewhere in the cell.
                      if (editUnlocked && clickToEdit.current && !isEditing && type !== "checkbox") {
                        beginEdit(c, r);
                      }
                    }}
                    onDoubleClick={() => {
                      if (editUnlocked && type !== "checkbox") {
                        beginEdit(c, r);
                      }
                    }}
                    onContextMenu={(e) => {
                      if (!selected) {
                        selectCell(c, r, false);
                      }
                      openMenu(e);
                    }}
                    onDragStart={(e) => {
                      const isBlock = !!sel && rectHas(sel, c, r) && (sel.c1 !== sel.c2 || sel.r1 !== sel.r2);
                      cellDrag.current = { c, r, block: isBlock ? sel : null };
                      pressInside.current = false;
                      pendingCollapse.current = null;
                      e.dataTransfer.setData("text/plain", isBlock ? "" : cell?.v ?? "");
                      if (isBlock && sel) {
                        // Show the whole selection being dragged, not a single cell.
                        const ghost = buildDragGhost(
                          sel,
                          (cc, rr) => {
                            const rw = sheet.cells[cellRef(cc, rr)]?.v ?? "";
                            return rw.startsWith("=") ? engine.get(cc, rr) : rw;
                          },
                          widthOf,
                          heightOf
                        );
                        document.body.appendChild(ghost);
                        e.dataTransfer.setDragImage(ghost, 12, 10);
                        setTimeout(() => ghost.remove(), 0);
                      }
                    }}
                    onDragEnd={() => {
                      // A native drag consumes the mouseup, so our selection flag
                      // never cleared — reset it here or the next mouse-move would
                      // start selecting without the button held.
                      dragging.current = false;
                      pressInside.current = false;
                      pendingCollapse.current = null;
                      cellDrag.current = null;
                      disarm();
                    }}
                    onDragOver={(e) => {
                      if (editUnlocked && cellDrag.current) {
                        e.preventDefault();
                      }
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      const from = cellDrag.current;
                      cellDrag.current = null;
                      disarm();
                      if (!editUnlocked || !from) {
                        return;
                      }
                      if (from.block) {
                        moveBlock(from.block, c - from.c, r - from.r);
                        return;
                      }
                      if (from.c === c && from.r === r) {
                        return;
                      }
                      const src = sheet.cells[cellRef(from.c, from.r)];
                      const next = cloneSheet();
                      setCell(next, c, r, {
                        v: src?.v ?? "",
                        color: src?.color,
                        bg: src?.bg,
                        type: src?.type,
                        bold: src?.bold,
                        italic: src?.italic,
                        size: src?.size,
                      });
                      commit(next);
                    }}
                  >
                    {isEditing && type === "list" ? (
                      <ListDropdown
                        value={cell?.v ?? ""}
                        options={list}
                        styles={colListColors[c] ?? {}}
                        zoom={zoom}
                        onPick={(v) => {
                          setCellValue(c, r, v);
                          setEditing(null);
                        }}
                        onAdd={(text) => {
                          addListOption(c, r, text);
                          setEditing(null);
                        }}
                        onEditOptions={() => {
                          setEditing(null);
                          setListDialog({ options: list, colors: colListColors[c] ?? {} });
                        }}
                        onClose={() => setEditing(null)}
                      />
                    ) : isEditing ? (
                      <div className="sheet-edit-wrap">
                        {activeFormula && (
                          <div className="sheet-formula-hl" aria-hidden>
                            {activeFormula.segments.map((seg, i) => (
                              <span key={i} style={seg.color ? { color: seg.color } : undefined}>
                                {seg.text}
                              </span>
                            ))}
                          </div>
                        )}
                        <input
                          autoFocus
                          ref={editInputRef}
                          className={`sheet-input${activeFormula ? " transparent-text" : ""}`}
                          style={{ textAlign: cell?.align, caretColor: colorToCss(cell?.color) ?? "var(--text)" }}
                          defaultValue={editValue.current}
                          onChange={(e) => {
                            editValue.current = e.target.value;
                            setEditText(e.target.value);
                            // Typing ends any in-progress point-mode ref insertion.
                            pointStart.current = null;
                          }}
                          onScroll={(e) => {
                            const hl = e.currentTarget.parentElement?.querySelector(".sheet-formula-hl") as HTMLElement | null;
                            if (hl) {
                              hl.scrollLeft = e.currentTarget.scrollLeft;
                            }
                          }}
                          onBlur={commitEdit}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              commitEdit();
                              selectCell(c, Math.min(r + 1, rows - 1), false);
                              // Return focus to the grid so the newly-selected cell
                              // is immediately typeable (start typing to edit it).
                              scrollRef.current?.focus({ preventScroll: true });
                            } else if (e.key === "Escape") {
                              e.preventDefault();
                              setEditing(null);
                              scrollRef.current?.focus({ preventScroll: true });
                            } else if (e.key === "Tab") {
                              e.preventDefault();
                              commitEdit();
                              selectCell(Math.min(c + 1, cols - 1), r, false);
                              scrollRef.current?.focus({ preventScroll: true });
                            }
                          }}
                        />
                      </div>
                    ) : (
                      (() => {
                        const raw = cell?.v ?? "";
                        const shown = raw.startsWith("=") ? engine.get(c, r) : cell?.v;
                        const isErr = raw.startsWith("=") && typeof shown === "string" && shown.startsWith("#");
                        const justify =
                          cell?.align === "center" ? "center" : cell?.align === "right" ? "flex-end" : undefined;
                        return (
                          <span className={`sheet-value${isErr ? " err" : ""}`} style={{ justifyContent: justify }}>
                            {type === "checkbox" ? (
                              <span
                                className={`sheet-check${isChecked(cell?.v) ? " on" : ""}${editUnlocked ? " live" : ""}`}
                                role="checkbox"
                                aria-checked={isChecked(cell?.v)}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  if (editUnlocked) {
                                    toggleChecks({ c1: c, r1: r, c2: c, r2: r }, c, r);
                                  }
                                }}
                                onDoubleClick={(e) => e.stopPropagation()}
                              >
                                <Check />
                              </span>
                            ) : cell?.runs && !raw.startsWith("=") && type === "normal" ? (
                              <span className="sheet-runs">
                                {cell.runs.map((run, i) => (
                                  <span
                                    key={i}
                                    style={{
                                      fontWeight: run.bold ? 700 : undefined,
                                      fontStyle: run.italic ? "italic" : undefined,
                                      color: colorToCss(run.color),
                                      textDecoration:
                                        [run.underline && "underline", run.strike && "line-through"].filter(Boolean).join(" ") ||
                                        undefined,
                                    }}
                                  >
                                    {run.t}
                                  </span>
                                ))}
                              </span>
                            ) : type === "list" && shown ? (
                              // A solid chip (Sheets style): dark on a light fill, a
                              // lighter slate on a dark one, so it never blends in.
                              // Keeps the cell's text colour only if it reads on it.
                              <OptionChip
                                text={shown}
                                style={colListColors[c]?.[shown]}
                                cellColor={textColor}
                                onLight={isLightColor(fill)}
                                caret
                              />
                            ) : (
                              displayValue(shown, type)
                            )}
                            {type === "list" && !shown && <ChevronDown className="sheet-list-caret" />}
                          </span>
                        );
                      })()
                    )}
                  </div>
                );
              })}
            </div>
          ))}

          {/* Dotted outlines over the cells a formula-in-progress references. */}
          {activeFormula?.refs.map((ref, i) => {
            const c1 = Math.max(0, Math.min(ref.c1, cols - 1));
            const c2 = Math.max(0, Math.min(ref.c2, cols - 1));
            const r1 = Math.max(0, Math.min(ref.r1, rows - 1));
            const r2 = Math.max(0, Math.min(ref.r2, rows - 1));
            return (
              <div
                key={i}
                className="sheet-ref-box"
                style={{
                  left: pxLeft(c1),
                  top: pxTop(r1),
                  width: pxLeft(c2 + 1) - pxLeft(c1),
                  height: pxTop(r2 + 1) - pxTop(r1),
                  borderColor: ref.color,
                }}
              />
            );
          })}
        </div>
      </div>

      {editUnlocked && (
        <div className="sheet-toolbar">
          <button className="sheet-tool-btn" onClick={() => addRows(10)}>
            + 10 rows
          </button>
          <button className="sheet-tool-btn" onClick={() => addColumns(4)}>
            + 4 columns
          </button>
        </div>
      )}

      {menu && editUnlocked && (
        <SheetMenu
          menu={menu}
          selEndCol={sel ? sel.c2 : 0}
          selEndRow={sel ? sel.r2 : 0}
          selColCount={sel ? sel.c2 - sel.c1 + 1 : 1}
          selRowCount={sel ? sel.r2 - sel.r1 + 1 : 1}
          frozen={freezeCols > 0 || freezeRows > 0}
          onClose={() => setMenu(null)}
          onCut={doCutButton}
          onCopy={doCopyButton}
          onPaste={doPasteButton}
          onColor={(v) => applyToSelection({ color: v })}
          onBg={(v) => applyToSelection({ bg: v })}
          onType={(t) => setSelectionType(t)}
          onListEditor={() =>
            setListDialog({
              options: sel ? colLists[sel.c1] ?? [] : [],
              colors: sel ? colListColors[sel.c1] ?? {} : {},
            })
          }
          onFreezeCols={() => commit({ ...cloneSheet(), freezeCols: sel ? sel.c2 + 1 : 0 })}
          onFreezeRows={() => commit({ ...cloneSheet(), freezeRows: sel ? sel.r2 + 1 : 0 })}
          onUnfreeze={() => commit({ ...cloneSheet(), freezeCols: 0, freezeRows: 0 })}
          onResize={resizeSelection}
          onSort={(mode, dir) => {
            if (!sel) {
              return;
            }
            if (menu.scope === "rows") {
              // A whole-row selection keeps its first cell (column A) as a header.
              const colStart = sel.c1 === 0 && sel.c2 === cols - 1 ? 1 : sel.c1;
              sortRows(sel.r1, sel.r2, colStart, sel.c2, mode, dir);
            } else {
              // A whole-column selection keeps row 1 (the header) in place.
              const rowStart = sel.r1 === 0 && sel.r2 === rows - 1 ? 1 : sel.r1;
              sortColumns(sel.c1, sel.c2, rowStart, sel.r2, mode, dir);
            }
          }}
          onInsertCols={(side) => sel && insertColumns(side === "before" ? sel.c1 : sel.c2 + 1, sel.c2 - sel.c1 + 1)}
          onInsertRows={(side) => sel && insertRows(side === "before" ? sel.r1 : sel.r2 + 1, sel.r2 - sel.r1 + 1)}
          onDeleteColumns={() => sel && deleteColumns(sel.c1, sel.c2)}
          onDeleteRows={() => sel && deleteRows(sel.r1, sel.r2)}
        />
      )}

      {listDialog && (
        <ListEditorDialog
          initial={listDialog.options}
          initialColors={listDialog.colors}
          onCancel={() => setListDialog(null)}
          onSave={(options, colors) => {
            setSelectionType("list", options, colors);
            setListDialog(null);
          }}
        />
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Context menu                                                        */
/* ------------------------------------------------------------------ */

function SheetMenu({
  menu,
  selEndCol,
  selEndRow,
  selColCount,
  selRowCount,
  frozen,
  onClose,
  onCut,
  onCopy,
  onPaste,
  onColor,
  onBg,
  onType,
  onListEditor,
  onFreezeCols,
  onFreezeRows,
  onUnfreeze,
  onResize,
  onSort,
  onInsertCols,
  onInsertRows,
  onDeleteColumns,
  onDeleteRows,
}: {
  menu: NonNullable<MenuState>;
  selEndCol: number;
  selEndRow: number;
  selColCount: number;
  selRowCount: number;
  frozen: boolean;
  onClose: () => void;
  onCut: () => void;
  onCopy: () => void;
  onPaste: () => void;
  onColor: (v: string) => void;
  onBg: (v: string) => void;
  onType: (t: SheetCellType) => void;
  onListEditor: () => void;
  onFreezeCols: () => void;
  onFreezeRows: () => void;
  onUnfreeze: () => void;
  onResize: (px: number) => void;
  onSort: (mode: "alpha" | "num", dir: "asc" | "desc") => void;
  /** Insert as many columns / rows as are selected, before or after the selection. */
  onInsertCols: (side: "before" | "after") => void;
  onInsertRows: (side: "before" | "after") => void;
  onDeleteColumns: () => void;
  onDeleteRows: () => void;
}) {
  const [sub, setSub] = useState<"color" | "bg" | "type" | "resize" | null>(null);
  const isCols = menu.scope === "columns";
  const isRows = menu.scope === "rows";
  const colWord = selColCount > 1 ? `${selColCount} columns` : "column";
  const rowWord = selRowCount > 1 ? `${selRowCount} rows` : "row";

  return (
    <div
      className="sheet-menu"
      style={{ left: menu.x, top: menu.y }}
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
    >
      <button className="sheet-menu-item" onClick={() => (onCut(), onClose())}>
        Cut
      </button>
      <button className="sheet-menu-item" onClick={() => (onCopy(), onClose())}>
        Copy
      </button>
      <button className="sheet-menu-item" onClick={() => (onPaste(), onClose())}>
        Paste
      </button>

      <div className="sheet-menu-sep" />

      <button className="sheet-menu-item" onClick={() => (onFreezeCols(), onClose())}>
        Freeze up to column {colName(selEndCol)}
      </button>
      <button className="sheet-menu-item" onClick={() => (onFreezeRows(), onClose())}>
        Freeze up to row {selEndRow + 1}
      </button>
      {frozen && (
        <button className="sheet-menu-item" onClick={() => (onUnfreeze(), onClose())}>
          Unfreeze all
        </button>
      )}

      <div className="sheet-menu-sep" />

      <ColorMenuItem label="Text Color" open={sub === "color"} onToggle={() => setSub(sub === "color" ? null : "color")} onPick={(v) => (onColor(v), onClose())} />
      <ColorMenuItem label="Background Color" open={sub === "bg"} onToggle={() => setSub(sub === "bg" ? null : "bg")} onPick={(v) => (onBg(v), onClose())} />

      <div className="sheet-menu-item has-sub" onClick={() => setSub(sub === "type" ? null : "type")}>
        Type ▸
        {sub === "type" && (
          <div className="sheet-submenu" onClick={(e) => e.stopPropagation()}>
            <button className="sheet-menu-item" onClick={() => (onType("normal"), onClose())}>
              Normal
            </button>
            <button className="sheet-menu-item" onClick={() => (onType("price"), onClose())}>
              Price ($)
            </button>
            <button className="sheet-menu-item" onClick={() => (onType("checkbox"), onClose())}>
              Checkbox
            </button>
            <button className="sheet-menu-item" onClick={() => (onListEditor(), onClose())}>
              List…
            </button>
          </div>
        )}
      </div>

      {(isCols || isRows) && (
        <>
          <div className="sheet-menu-sep" />
          <div className="sheet-menu-item has-sub" onClick={() => setSub(sub === "resize" ? null : "resize")}>
            Resize…
            {sub === "resize" && (
              <div className="sheet-submenu" onClick={(e) => e.stopPropagation()}>
                <button
                  className="sheet-menu-item"
                  onClick={() => {
                    const raw = window.prompt(
                      `${isCols ? "Width" : "Height"} in pixels:`,
                      String(isCols ? SHEET_DEFAULT_COL_WIDTH : SHEET_DEFAULT_ROW_HEIGHT)
                    );
                    const px = parseInt(raw ?? "", 10);
                    if (!isNaN(px) && px > 12) {
                      onResize(px);
                    }
                    onClose();
                  }}
                >
                  Set {isCols ? "width" : "height"}…
                </button>
              </div>
            )}
          </div>
          <button className="sheet-menu-item" onClick={() => (onSort("alpha", "asc"), onClose())}>
            <ArrowDownAZ className="sheet-menu-icon" /> Sort A → Z
          </button>
          <button className="sheet-menu-item" onClick={() => (onSort("alpha", "desc"), onClose())}>
            <ArrowUpAZ className="sheet-menu-icon" /> Sort Z → A
          </button>
          <button className="sheet-menu-item" onClick={() => (onSort("num", "asc"), onClose())}>
            <ArrowDown01 className="sheet-menu-icon" /> Sort 0 → 9
          </button>
          <button className="sheet-menu-item" onClick={() => (onSort("num", "desc"), onClose())}>
            <ArrowUp01 className="sheet-menu-icon" /> Sort 9 → 0
          </button>
          <div className="sheet-menu-sep" />
          {isCols ? (
            <>
              <button className="sheet-menu-item" onClick={() => (onInsertCols("before"), onClose())}>
                Insert {colWord} left
              </button>
              <button className="sheet-menu-item" onClick={() => (onInsertCols("after"), onClose())}>
                Insert {colWord} right
              </button>
              <button className="sheet-menu-item danger" onClick={() => (onDeleteColumns(), onClose())}>
                Delete column(s)
              </button>
            </>
          ) : (
            <>
              <button className="sheet-menu-item" onClick={() => (onInsertRows("before"), onClose())}>
                Insert {rowWord} above
              </button>
              <button className="sheet-menu-item" onClick={() => (onInsertRows("after"), onClose())}>
                Insert {rowWord} below
              </button>
              <button className="sheet-menu-item danger" onClick={() => (onDeleteRows(), onClose())}>
                Delete row(s)
              </button>
            </>
          )}
        </>
      )}

      {!isCols && !isRows && (
        <>
          <div className="sheet-menu-sep" />
          <button className="sheet-menu-item" onClick={() => (onInsertRows("before"), onClose())}>
            Insert {rowWord} above
          </button>
          <button className="sheet-menu-item" onClick={() => (onInsertRows("after"), onClose())}>
            Insert {rowWord} below
          </button>
          <button className="sheet-menu-item" onClick={() => (onInsertCols("before"), onClose())}>
            Insert {colWord} left
          </button>
          <button className="sheet-menu-item" onClick={() => (onInsertCols("after"), onClose())}>
            Insert {colWord} right
          </button>
        </>
      )}
    </div>
  );
}

/** A colour menu row with an expandable swatch grid (tones + custom + presets). */
function ColorMenuItem({
  label,
  open,
  onToggle,
  onPick,
}: {
  label: string;
  open: boolean;
  onToggle: () => void;
  onPick: (value: string) => void;
}) {
  return (
    <div className="sheet-menu-item has-sub" onClick={onToggle}>
      {label} ▸
      {open && (
        <div className="sheet-submenu sheet-color-pop" onClick={(e) => e.stopPropagation()}>
          <ColorSwatchPanel onPick={onPick} />
        </div>
      )}
    </div>
  );
}

/** Swatch grid (tones, accents, dark backgrounds, presets) + custom colour picker. */
function ColorSwatchPanel({ onPick }: { onPick: (value: string) => void }) {
  const [presets, setPresets] = useState<string[]>(() => loadPresets());
  const [custom, setCustom] = useState("#e5a64b");

  return (
    <>
      <div className="sheet-swatch-group-label">Colours</div>
      <div className="sheet-swatches">
        {TONE_SWATCHES.map((t) => (
          <button
            key={t.name || "default"}
            className="sheet-swatch"
            title={t.label}
            style={{ background: t.css, border: t.name === "" ? "1px dashed var(--border-strong)" : undefined }}
            onClick={() => onPick(t.name)}
          />
        ))}
        {COLOR_SWATCHES.map((s) => (
          <button
            key={s.hex}
            className="sheet-swatch"
            title={`${s.label} (${s.hex})`}
            style={{ background: s.hex }}
            onClick={() => onPick(s.hex)}
          />
        ))}
      </div>
      <div className="sheet-swatch-group-label">Backgrounds</div>
      <div className="sheet-swatches">
        {BG_SWATCHES.map((s) => (
          <button
            key={s.hex}
            className="sheet-swatch"
            title={`${s.label} (${s.hex})`}
            style={{ background: s.hex }}
            onClick={() => onPick(s.hex)}
          />
        ))}
      </div>
      {presets.length > 0 && (
        <>
          <div className="sheet-swatch-group-label">Presets</div>
          <div className="sheet-swatches">
            {presets.map((hex) => (
              <button
                key={hex}
                className="sheet-swatch"
                title={hex}
                style={{ background: hex }}
                onClick={() => onPick(hex)}
              />
            ))}
          </div>
        </>
      )}
      <div className="sheet-custom-color">
        <input type="color" value={custom} onChange={(e) => setCustom(e.target.value)} />
        <button
          className="sheet-menu-item"
          onClick={() => {
            savePreset(custom);
            setPresets(loadPresets());
            onPick(custom);
          }}
        >
          Use {custom}
        </button>
      </div>
    </>
  );
}

/* ------------------------------------------------------------------ */
/* Alternating colours + conditional formatting panels                 */
/* ------------------------------------------------------------------ */

const BANDING_PRESETS: { label: string; value: SheetBanding }[] = [
  { label: "Slate", value: { header: "#2a3240", b: "#1b212b" } },
  { label: "Amber", value: { header: "#3a2a12", b: "#1f1c17" } },
  { label: "Blue", value: { header: "#222a44", b: "#1a1f2c" } },
  { label: "Green", value: { header: "#1d3326", b: "#18211d" } },
  { label: "Red", value: { header: "#3d1f1f", b: "#211819" } },
];

/** A colour swatch button that opens the shared swatch panel underneath. */
function SwatchPicker({ label, value, onPick }: { label: string; value?: string; onPick: (v: string) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="sheet-swatch-picker">
      <button className="sheet-swatch-pick" title={label} onClick={() => setOpen((o) => !o)}>
        <span
          className="sheet-swatch"
          style={{ background: colorToCss(value), border: value ? undefined : "1px dashed var(--border-strong)" }}
        />
        {label}
      </button>
      {open && (
        <div className="sheet-swatch-picker-pop">
          <ColorSwatchPanel
            onPick={(v) => {
              onPick(v);
              setOpen(false);
            }}
          />
        </div>
      )}
    </div>
  );
}

function BandingPanel({ value, onChange }: { value?: SheetBanding; onChange: (v: SheetBanding | undefined) => void }) {
  const set = (patch: Partial<SheetBanding>) => onChange({ ...value, ...patch });
  return (
    <>
      <div className="sheet-swatch-group-label">Alternating colours</div>
      <div className="sheet-band-presets">
        <button className="sheet-band-preset off" title="Off" onClick={() => onChange(undefined)}>
          <Ban />
        </button>
        {BANDING_PRESETS.map((p) => (
          <button key={p.label} className="sheet-band-preset" title={p.label} onClick={() => onChange(p.value)}>
            <span style={{ background: p.value.header }} />
            <span style={{ background: p.value.a ?? "var(--surface)" }} />
            <span style={{ background: p.value.b }} />
            <span style={{ background: p.value.a ?? "var(--surface)" }} />
          </button>
        ))}
      </div>
      <SwatchPicker label="Header row" value={value?.header} onPick={(v) => set({ header: v || undefined })} />
      <SwatchPicker label="Row colour 1" value={value?.a} onPick={(v) => set({ a: v || undefined })} />
      <SwatchPicker label="Row colour 2" value={value?.b} onPick={(v) => set({ b: v || undefined })} />
    </>
  );
}

const COND_OPS: { op: SheetCondOp; label: string }[] = [
  { op: "eq", label: "is" },
  { op: "neq", label: "is not" },
  { op: "contains", label: "contains" },
  { op: "notcontains", label: "does not contain" },
  { op: "gt", label: "greater than" },
  { op: "lt", label: "less than" },
  { op: "empty", label: "is empty" },
  { op: "notempty", label: "is not empty" },
];

function CondPanel({
  rules,
  newRange,
  onChange,
}: {
  rules: SheetCondRule[];
  newRange: string;
  onChange: (rules: SheetCondRule[]) => void;
}) {
  const setAt = (i: number, patch: Partial<SheetCondRule>) =>
    onChange(rules.map((rule, j) => (j === i ? { ...rule, ...patch } : rule)));
  return (
    <>
      <div className="sheet-swatch-group-label">Conditional formatting (first matching rule wins)</div>
      {rules.map((rule, i) => (
        <div key={i} className="sheet-cond-rule">
          <div className="sheet-cond-line">
            <input
              className="sheet-cond-input sheet-cond-range"
              value={rule.range}
              title="Range, e.g. D2:D200 or D:D"
              onChange={(e) => setAt(i, { range: e.target.value.toUpperCase() })}
            />
            <select
              className="sheet-cond-input"
              value={rule.op}
              onChange={(e) => setAt(i, { op: e.target.value as SheetCondOp })}
            >
              {COND_OPS.map((o) => (
                <option key={o.op} value={o.op}>
                  {o.label}
                </option>
              ))}
            </select>
            {rule.op !== "empty" && rule.op !== "notempty" && (
              <input
                className="sheet-cond-input sheet-cond-value"
                value={rule.value}
                placeholder="value"
                onChange={(e) => setAt(i, { value: e.target.value })}
              />
            )}
            <button className="sheet-list-remove" title="Remove rule" onClick={() => onChange(rules.filter((_, j) => j !== i))}>
              <X />
            </button>
          </div>
          <div className="sheet-cond-line">
            <SwatchPicker label="Text" value={rule.color} onPick={(v) => setAt(i, { color: v || undefined })} />
            <SwatchPicker label="Fill" value={rule.bg} onPick={(v) => setAt(i, { bg: v || undefined })} />
            <button
              className={`sheet-fmt-btn${rule.bold ? " on" : ""}`}
              title="Bold"
              onClick={() => setAt(i, { bold: !rule.bold || undefined })}
            >
              <Bold />
            </button>
          </div>
        </div>
      ))}
      <button
        className="sheet-list-add"
        onClick={() => onChange([...rules, { range: newRange, op: "eq", value: "", color: "#e5a64b", bg: "#2a2113" }])}
      >
        <Plus /> Add rule for {newRange}
      </button>
    </>
  );
}

/* ------------------------------------------------------------------ */
/* List cell dropdown (themed, replaces the native <select>)           */
/* ------------------------------------------------------------------ */

/**
 * A dropdown option's chip. Its own option colours win; otherwise it keeps the
 * cell's text colour when that reads on the dark chip, else white. A chip with
 * a light fill of its own gets dark text so it stays legible.
 */
function OptionChip({
  text,
  style,
  cellColor,
  onLight,
  caret,
}: {
  text: string;
  style?: SheetOptionStyle;
  cellColor?: string;
  onLight?: boolean;
  caret?: boolean;
}) {
  const bg = colorToCss(style?.bg);
  const color =
    colorToCss(style?.color) ?? (bg && isLightColor(bg) ? "#1d2431" : readsOnDark(cellColor) ? cellColor : undefined);
  return (
    <span className={`sheet-chip${onLight ? " on-light" : ""}`} style={{ background: bg, color }}>
      <span className="sheet-chip-text">{text}</span>
      {caret && <ChevronDown className="sheet-chip-caret" />}
    </span>
  );
}

function ListDropdown({
  value,
  options,
  styles,
  zoom,
  onPick,
  onAdd,
  onEditOptions,
  onClose,
}: {
  value: string;
  options: string[];
  styles: Record<string, SheetOptionStyle>;
  zoom: number;
  onPick: (v: string) => void;
  onAdd: (text: string) => void;
  onEditOptions: () => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState("");
  const anchorRef = useRef<HTMLSpanElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number; width: number } | null>(null);

  // Position fixed against the host cell so the scroll container can't clip it.
  useEffect(() => {
    const cell = anchorRef.current?.parentElement;
    if (cell) {
      const r = cell.getBoundingClientRect();
      // Fixed positions inside the zoomed grid are scaled again, so undo the zoom.
      setPos({ left: r.left / zoom, top: r.bottom / zoom, width: r.width / zoom });
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, zoom]);

  return (
    <>
      <span ref={anchorRef} className="sheet-listdrop-anchor" />
      {/* Full-screen catcher so a click anywhere else closes the dropdown. */}
      <div className="sheet-listdrop-backdrop" onMouseDown={onClose} />
      <div
        className="sheet-listdrop"
        style={pos ? { left: pos.left, top: pos.top, minWidth: pos.width } : { visibility: "hidden" }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        {options.map((opt) => (
          <button key={opt} className={`sheet-listopt${value === opt ? " on" : ""}`} onMouseDown={() => onPick(opt)}>
            <OptionChip text={opt} style={styles[opt]} />
            {value === opt && <Check className="sheet-listopt-tick" />}
          </button>
        ))}
        {value !== "" && (
          <button className="sheet-listopt sheet-listopt-clear" onMouseDown={() => onPick("")}>
            Clear
          </button>
        )}
        <div className="sheet-listopt-new">
          <Plus />
          <input
            value={draft}
            placeholder="New option…"
            onChange={(e) => setDraft(e.target.value)}
            onMouseDown={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter") {
                onAdd(draft);
              } else if (e.key === "Escape") {
                onClose();
              }
            }}
          />
        </div>
        <button className="sheet-listopt sheet-listopt-clear" onMouseDown={onEditOptions}>
          Edit options &amp; colours…
        </button>
      </div>
    </>
  );
}

/* ------------------------------------------------------------------ */
/* List option editor dialog                                          */
/* ------------------------------------------------------------------ */

function ListEditorDialog({
  initial,
  initialColors,
  onSave,
  onCancel,
}: {
  initial: string[];
  initialColors: Record<string, SheetOptionStyle>;
  onSave: (options: string[], colors: Record<string, SheetOptionStyle>) => void;
  onCancel: () => void;
}) {
  type Item = { text: string } & SheetOptionStyle;
  const [items, setItems] = useState<Item[]>(
    initial.length ? initial.map((text) => ({ text, ...initialColors[text] })) : [{ text: "" }]
  );

  const setAt = (i: number, patch: Partial<Item>) => setItems((xs) => xs.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  const removeAt = (i: number) => setItems((xs) => (xs.length > 1 ? xs.filter((_, j) => j !== i) : [{ text: "" }]));
  const add = () => setItems((xs) => [...xs, { text: "" }]);

  const save = () => {
    const kept = items.map((it) => ({ ...it, text: it.text.trim() })).filter((it) => it.text);
    const colors: Record<string, SheetOptionStyle> = {};
    for (const it of kept) {
      if (it.color || it.bg) {
        colors[it.text] = { color: it.color, bg: it.bg };
      }
    }
    onSave(
      kept.map((it) => it.text),
      colors
    );
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onCancel()}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Dropdown options</DialogTitle>
          <DialogDescription>
            The values a cell in this column can be set to, and the colours each one&apos;s chip shows in.
          </DialogDescription>
        </DialogHeader>
        {/* .wiki so the sheet's swatch / chip styles apply inside the portal. */}
        <div className="wiki sheet-list-editor flex flex-col gap-2 py-1">
          {items.map((item, i) => (
            <div key={i} className="flex items-center gap-2">
              <Input
                value={item.text}
                autoFocus={i === items.length - 1}
                placeholder={`Option ${i + 1}`}
                className="font-mono"
                onChange={(e) => setAt(i, { text: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    add();
                  }
                }}
              />
              <SwatchPicker label="Text" value={item.color} onPick={(v) => setAt(i, { color: v || undefined })} />
              <SwatchPicker label="Fill" value={item.bg} onPick={(v) => setAt(i, { bg: v || undefined })} />
              <span className="sheet-list-preview">
                <OptionChip text={item.text || "Preview"} style={item} />
              </span>
              <button className="sheet-list-remove" title="Remove" onClick={() => removeAt(i)}>
                <X />
              </button>
            </div>
          ))}
          <button className="sheet-list-add" onClick={add}>
            <Plus /> Add option
          </button>
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
          <Button onClick={save}>Save options</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

/** Every style field unset — spread under a pasted cell so it fully replaces the old one. */
const CLEAR_CELL: Partial<SheetCell> = {
  color: undefined,
  bg: undefined,
  type: undefined,
  bold: undefined,
  italic: undefined,
  size: undefined,
  align: undefined,
  runs: undefined,
  bt: undefined,
  bb: undefined,
  bl: undefined,
  br: undefined,
};

/** Zoom limits in percent. */
const ZOOM_MIN = 25;
const ZOOM_MAX = 300;

const ROW_HEADER_W = 44;
const HEADER_ROW_H = 30;
const SHEET_DEFAULT_FONT_SIZE = 13;

function displayValue(v: string | undefined, type: SheetCellType): string {
  if (!v) {
    return "";
  }
  if (type === "price") {
    const n = parseFloat(v);
    return isNaN(n) ? v : `$${v}`;
  }
  return v;
}

/** Serialises a value grid to TSV, quoting fields that contain a tab, newline
 *  or quote so Excel / Google Sheets round-trip them. */
function toTSV(grid: string[][]): string {
  return grid
    .map((row) =>
      row
        .map((v) => {
          const s = v ?? "";
          if (/[\t\n\r"]/.test(s)) {
            return `"${s.replace(/"/g, '""')}"`;
          }
          return s;
        })
        .join("\t")
    )
    .join("\n");
}

/** Parses TSV (as pasted from Excel / Sheets) into a value grid, honouring
 *  quoted fields that may contain tabs, newlines and escaped ("") quotes. */
function fromTSV(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let i = 0;
  const push = () => {
    row.push(field);
    field = "";
  };
  const pushRow = () => {
    push();
    rows.push(row);
    row = [];
  };
  // Strip a single trailing newline so a copied block doesn't yield a blank row.
  const src = text.replace(/\r\n/g, "\n").replace(/\n$/, "");
  while (i < src.length) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i++;
        continue;
      }
      field += ch;
      i++;
      continue;
    }
    if (ch === '"' && field === "") {
      quoted = true;
      i++;
    } else if (ch === "\t") {
      push();
      i++;
    } else if (ch === "\n") {
      pushRow();
      i++;
    } else {
      field += ch;
      i++;
    }
  }
  pushRow();
  return rows;
}

/** Parses an A1-style ref back to 0-based { c, r }. */
/** "D2:F9", "C5" or whole columns "D:F" -> Rect; null if malformed. */
function parseRange(range: string): Rect | null {
  const parts = range.trim().toUpperCase().split(":");
  const ends = parts.map((part) => /^([A-Z]+)(\d*)$/.exec(part));
  if (parts.length > 2 || ends.some((m) => !m)) {
    return null;
  }
  const [a, b = a] = ends as RegExpExecArray[];
  const col = (letters: string) => parseRef(`${letters}1`).c;
  return {
    c1: col(a[1]),
    r1: a[2] ? parseInt(a[2], 10) - 1 : 0,
    c2: col(b[1]),
    r2: b[2] ? parseInt(b[2], 10) - 1 : Number.MAX_SAFE_INTEGER,
  };
}

function parseRef(ref: string): { c: number; r: number } {
  const m = /^([A-Z]+)(\d+)$/.exec(ref);
  if (!m) {
    return { c: 0, r: 0 };
  }
  let c = 0;
  for (const ch of m[1]) {
    c = c * 26 + (ch.charCodeAt(0) - 64);
  }
  return { c: c - 1, r: parseInt(m[2], 10) - 1 };
}

/** Parses a formula's text into coloured segments (for display) and the cell
 *  reference rects they map to (for outlining), sharing one colour per ref. */
function analyzeFormula(text: string): {
  segments: { text: string; color?: string }[];
  refs: { c1: number; r1: number; c2: number; r2: number; color: string }[];
} {
  const re = /([A-Za-z]+[0-9]+)(?::([A-Za-z]+[0-9]+))?/g;
  const segments: { text: string; color?: string }[] = [];
  const refs: { c1: number; r1: number; c2: number; r2: number; color: string }[] = [];
  const colorOf = new Map<string, string>();
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) {
      segments.push({ text: text.slice(last, m.index) });
    }
    const key = m[0].toUpperCase();
    let color = colorOf.get(key);
    if (!color) {
      color = REF_COLORS[colorOf.size % REF_COLORS.length];
      colorOf.set(key, color);
      const a = parseRef(m[1].toUpperCase());
      const b = m[2] ? parseRef(m[2].toUpperCase()) : a;
      refs.push({
        c1: Math.min(a.c, b.c),
        r1: Math.min(a.r, b.r),
        c2: Math.max(a.c, b.c),
        r2: Math.max(a.r, b.r),
        color,
      });
    }
    segments.push({ text: m[0], color });
    last = m.index + m[0].length;
  }
  if (last < text.length) {
    segments.push({ text: text.slice(last) });
  }
  return { segments, refs };
}

/** Builds an off-screen element mirroring a selection block, for the drag image. */
function buildDragGhost(
  block: Rect,
  valueAt: (c: number, r: number) => string,
  widthOf: (c: number) => number,
  heightOf: (r: number) => number
): HTMLElement {
  const wrap = document.createElement("div");
  wrap.style.cssText =
    "position:fixed;top:-1000px;left:-1000px;pointer-events:none;font-family:var(--font-mono,monospace);font-size:12px;border:1px solid #e5a64b;box-shadow:0 6px 20px rgba(0,0,0,.4);opacity:.9;";
  const maxCols = Math.min(block.c2 - block.c1 + 1, 6);
  const maxRows = Math.min(block.r2 - block.r1 + 1, 8);
  for (let r = block.r1; r < block.r1 + maxRows; r++) {
    const row = document.createElement("div");
    row.style.cssText = "display:flex;";
    for (let c = block.c1; c < block.c1 + maxCols; c++) {
      const cell = document.createElement("div");
      cell.textContent = valueAt(c, r);
      cell.style.cssText = `width:${Math.min(widthOf(c), 90)}px;height:${Math.min(
        heightOf(r),
        26
      )}px;box-sizing:border-box;padding:2px 6px;border-right:1px solid #29313d;border-bottom:1px solid #29313d;background:#161b23;color:#fff;white-space:nowrap;overflow:hidden;`;
      row.appendChild(cell);
    }
    wrap.appendChild(row);
  }
  return wrap;
}

/** Rebuilds an index-keyed map (widths/types/…) under an old→new index remap. */
function remapIndexMap<T>(map: Record<number, T> | undefined, newOf: Record<number, number>): Record<number, T> {
  const out: Record<number, T> = {};
  for (const [k, val] of Object.entries(map ?? {})) {
    const i = Number(k);
    out[newOf[i] ?? i] = val;
  }
  return out;
}

/** Shifts colWidths/colTypes/colLists (or row heights) after a delete of
 *  `removed` indices at `from`; a negative `removed` opens a gap (insert). */
function shiftIndexMaps(sheet: SheetData, axis: "col" | "row", from: number, removed: number) {
  const shiftMap = <T,>(map: Record<number, T> | undefined): Record<number, T> => {
    const out: Record<number, T> = {};
    for (const [k, val] of Object.entries(map ?? {})) {
      const i = Number(k);
      if (i < from) {
        out[i] = val;
      } else if (i >= from + removed) {
        out[i - removed] = val;
      }
    }
    return out;
  };
  if (axis === "col") {
    sheet.colWidths = shiftMap(sheet.colWidths);
    sheet.colTypes = shiftMap(sheet.colTypes);
    sheet.colLists = shiftMap(sheet.colLists);
    sheet.colListColors = shiftMap(sheet.colListColors);
  } else {
    sheet.rowHeights = shiftMap(sheet.rowHeights);
  }
}

/** Drives a drag-resize on a column width or row height. */
function startResize(
  e: React.MouseEvent,
  axis: "col" | "row",
  index: number,
  start: number,
  zoom: number,
  onCommit: (px: number) => void
) {
  e.preventDefault();
  e.stopPropagation();
  const origin = axis === "col" ? e.clientX : e.clientY;
  let latest = start;
  const move = (ev: MouseEvent) => {
    const delta = ((axis === "col" ? ev.clientX : ev.clientY) - origin) / zoom;
    latest = Math.max(axis === "col" ? 40 : 18, Math.round(start + delta));
    onCommit(latest);
  };
  const up = () => {
    window.removeEventListener("mousemove", move);
    window.removeEventListener("mouseup", up);
  };
  window.addEventListener("mousemove", move);
  window.addEventListener("mouseup", up);
}
