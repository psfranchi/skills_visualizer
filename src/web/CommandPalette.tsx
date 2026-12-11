import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from 'react';
import { type PaletteItem, rankPalette } from './palette';

interface CommandPaletteProps {
  items: readonly PaletteItem[];
  onRun(item: PaletteItem): void;
  onClose(): void;
}

const GROUP_LABEL: Record<PaletteItem['group'], string> = {
  command: 'Command',
  filter: 'Filter',
  directory: 'Directory',
  node: 'File',
};

function optionId(index: number): string {
  return `palette-option-${index}`;
}

/**
 * Modal command palette on a native `<dialog>` (`showModal`: the page behind is inert, Escape
 * closes from anywhere in it): a combobox over a ranked listbox (arrows, Enter). Focus returns
 * to where it was on close.
 */
export function CommandPalette({ items, onRun, onClose }: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const results = useMemo(() => rankPalette(items, query), [items, query]);

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
    inputRef.current?.focus();
    return () => {
      if (dialog?.open) dialog.close();
      previous?.focus?.();
    };
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset the highlight when the query changes.
  useEffect(() => setActive(0), [query]);
  useEffect(() => {
    listRef.current?.querySelector(`#${optionId(active)}`)?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const run = (item: PaletteItem | undefined) => {
    if (!item) return;
    onClose();
    onRun(item);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActive((i) => Math.min(results.length - 1, i + 1));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActive((i) => Math.max(0, i - 1));
    } else if (event.key === 'Enter') {
      event.preventDefault();
      run(results[active]);
    }
  };

  return (
    // Clicks on the dialog element itself land on its backdrop (the content box fills it).
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape closes via the dialog's cancel event.
    <dialog
      ref={dialogRef}
      className="palette"
      aria-label="Command palette"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === dialogRef.current) onClose();
      }}
      onPointerDown={(event) => {
        // Pointer presses outside the input (hint, padding) keep the combobox focused.
        const target = event.target as HTMLElement;
        if (target !== inputRef.current && !target.closest('[role="option"]')) {
          event.preventDefault();
        }
      }}
    >
      <div className="palette-box">
        <input
          ref={inputRef}
          className="palette-input"
          role="combobox"
          aria-expanded="true"
          aria-controls="palette-list"
          aria-autocomplete="list"
          aria-activedescendant={results.length > 0 ? optionId(active) : undefined}
          placeholder="Jump to a file, run a command, filter…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={onKeyDown}
        />
        <div
          ref={listRef}
          id="palette-list"
          className="palette-list"
          role="listbox"
          aria-label="Results"
        >
          {results.length === 0 && <p className="muted palette-empty">No matches</p>}
          {results.map((item, index) => (
            // biome-ignore lint/a11y/useKeyWithClickEvents: keyboard handled by the combobox input.
            <div
              key={item.id}
              id={optionId(index)}
              role="option"
              tabIndex={-1}
              aria-selected={index === active}
              className={index === active ? 'active' : undefined}
              onPointerMove={() => setActive(index)}
              onClick={() => run(item)}
            >
              <span className={`palette-group group-${item.group}`}>{GROUP_LABEL[item.group]}</span>
              <span className="palette-label">{item.label}</span>
              {item.detail && <span className="palette-detail">{item.detail}</span>}
            </div>
          ))}
        </div>
        <p className="palette-hint muted">↑↓ to move · Enter to run · Esc to close</p>
      </div>
    </dialog>
  );
}
