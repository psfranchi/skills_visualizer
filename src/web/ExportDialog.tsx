import { useEffect, useRef, useState } from 'react';
import type { ExportFormat } from './export';

interface ExportDialogProps {
  /** Shown while an export runs, then its result ("Saved …" or an error). */
  status: { busy: boolean; message: string | null; error: boolean };
  onExport(format: ExportFormat, includeAnnotations: boolean): void;
  onClose(): void;
}

const FORMATS: { format: ExportFormat; label: string; detail: string }[] = [
  {
    format: 'svg',
    label: 'SVG',
    detail: 'Vector image of the whole graph as shown: filters, selection, lens, current theme.',
  },
  { format: 'png', label: 'PNG (2×)', detail: 'The same image rasterized at twice its size.' },
  {
    format: 'json',
    label: 'Graph JSON',
    detail: 'The scanned graph the viewer serves (nodes, edges, diagnostics).',
  },
];

/**
 * Export dialog (UI5) on a native modal `<dialog>`, like the command palette: the page behind
 * is inert, Escape closes it, focus returns to where it was.
 */
export function ExportDialog({ status, onExport, onClose }: ExportDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const firstRef = useRef<HTMLButtonElement>(null);
  const [annotations, setAnnotations] = useState(false);

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
    firstRef.current?.focus();
    return () => {
      if (dialog?.open) dialog.close();
      previous?.focus?.();
    };
  }, []);

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape closes via the dialog's cancel event.
    <dialog
      ref={dialogRef}
      className="export-dialog"
      aria-labelledby="export-title"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === dialogRef.current) onClose();
      }}
    >
      <div className="export-box">
        <h2 id="export-title">Export</h2>
        <ul className="export-formats">
          {FORMATS.map(({ format, label, detail }, i) => (
            <li key={format}>
              <button
                type="button"
                ref={i === 0 ? firstRef : undefined}
                disabled={status.busy}
                onClick={() => onExport(format, annotations)}
              >
                {label}
              </button>
              <span className="muted">{detail}</span>
            </li>
          ))}
        </ul>
        <label className="chip">
          <input
            type="checkbox"
            checked={annotations}
            onChange={(event) => setAnnotations(event.target.checked)}
          />
          Include AI annotations in the JSON (annotation edges and the findings shown)
        </label>
        <p className="muted export-note">
          Files are plain text-safe markup or data: no scripts, no links to other sites. The images
          show what the graph shows; turn AI annotations on in the toolbar to include their arcs.
        </p>
        <p className={`export-status${status.error ? ' error' : ''}`} role="status">
          {status.busy ? 'Exporting…' : (status.message ?? '')}
        </p>
        <div className="export-actions">
          <button type="button" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </dialog>
  );
}
