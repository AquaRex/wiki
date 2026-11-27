import { useEffect, useRef, useState } from "react";
import { Plus, X } from "lucide-react";
import { getStore } from "~/lib/store";
import { Sheet } from "~/components/wiki/sheet";

/**
 * A cells page: a full-window workbook of sheets with Excel-style tabs along
 * the bottom. Each tab is its own row in the sheets table (keyed by the tab
 * name); the tab order lives in a manifest row managed by the store.
 */
export function Workbook({ pagePath, editable }: { pagePath: string; editable: boolean }) {
  const [tabs, setTabs] = useState<string[] | null>(null);
  const [active, setActive] = useState("");
  const [renaming, setRenaming] = useState<string | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    setTabs(null);
    getStore()
      .getWorkbookTabs(pagePath)
      .then((t) => {
        if (!cancelled) {
          setTabs(t);
          setActive(t[0]);
        }
      })
      .catch((e) => !cancelled && setError(e instanceof Error ? e.message : "Could not load the workbook."));
    return () => {
      cancelled = true;
    };
  }, [pagePath]);

  const run = (work: Promise<void>) =>
    work.catch((e) => alert(e instanceof Error ? e.message : "Could not update the workbook."));

  const saveTabs = (next: string[]) => {
    setTabs(next);
    return getStore().saveWorkbookTabs(pagePath, next);
  };

  const addTab = () => {
    if (!tabs) {
      return;
    }
    let n = tabs.length + 1;
    while (tabs.includes(`Sheet${n}`)) {
      n++;
    }
    const name = `Sheet${n}`;
    setActive(name);
    run(saveTabs([...tabs, name]));
  };

  const renameTab = (from: string, raw: string) => {
    setRenaming(null);
    const to = raw.trim();
    if (!tabs || !to || to === from) {
      return;
    }
    if (to.startsWith("__") || tabs.includes(to)) {
      alert(`"${to}" can't be used as a sheet name.`);
      return;
    }
    if (active === from) {
      setActive(to);
    }
    run(
      getStore()
        .renameSheet(pagePath, from, to)
        .then(() => saveTabs(tabs.map((t) => (t === from ? to : t))))
    );
  };

  const deleteTab = (name: string) => {
    if (!tabs || tabs.length < 2 || !confirm(`Delete the sheet "${name}" and everything in it?`)) {
      return;
    }
    const next = tabs.filter((t) => t !== name);
    if (active === name) {
      setActive(next[Math.max(0, tabs.indexOf(name) - 1)]);
    }
    run(
      getStore()
        .deleteSheet(pagePath, name)
        .then(() => saveTabs(next))
    );
  };

  if (error) {
    return <div className="sheet-empty">{error}</div>;
  }
  if (!tabs) {
    return <div className="sheet-empty">Loading workbook…</div>;
  }

  return (
    <div className="workbook">
      <Sheet
        key={active}
        pagePath={pagePath}
        sheetKey={active}
        full={false}
        width={null}
        height={null}
        fill
        editable={editable}
      />
      <div className="workbook-tabs">
        {editable && (
          <button className="workbook-tab-add" title="Add sheet" onClick={addTab}>
            <Plus />
          </button>
        )}
        {tabs.map((name) =>
          renaming === name ? (
            <TabNameInput key={name} initial={name} onDone={(v) => renameTab(name, v)} />
          ) : (
            <div
              key={name}
              className={`workbook-tab${name === active ? " on" : ""}`}
              onClick={() => setActive(name)}
              onDoubleClick={() => editable && setRenaming(name)}
              title={editable ? "Double-click to rename" : undefined}
            >
              {name}
              {editable && tabs.length > 1 && (
                <button
                  className="workbook-tab-del"
                  title="Delete sheet"
                  onClick={(e) => {
                    e.stopPropagation();
                    deleteTab(name);
                  }}
                >
                  <X />
                </button>
              )}
            </div>
          )
        )}
      </div>
    </div>
  );
}

function TabNameInput({ initial, onDone }: { initial: string; onDone: (value: string) => void }) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    ref.current?.select();
  }, []);
  return (
    <input
      ref={ref}
      className="workbook-tab-input"
      defaultValue={initial}
      autoFocus
      onBlur={(e) => onDone(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.currentTarget.blur();
        } else if (e.key === "Escape") {
          e.currentTarget.value = initial;
          e.currentTarget.blur();
        }
      }}
    />
  );
}
