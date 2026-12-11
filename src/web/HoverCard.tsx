import { useEffect, useRef, useState } from 'react';
import { fetchFile } from './api';
import type { HoverAnchor } from './GraphCanvas';
import type { NodeAction } from './graph-render';
import {
  formatSize,
  type HoverCardModel,
  hoverActionsPosition,
  hoverCardPosition,
} from './node-card';
import { SEVERITY_GLYPH } from './theme';

/** File sizes by `path@hash`, fetched once per content version. */
const sizes = new Map<string, Promise<number | null>>();

function fileSize(path: string, hash: string | null): Promise<number | null> {
  const key = `${path}@${hash ?? ''}`;
  let pending = sizes.get(key);
  if (!pending) {
    pending = fetchFile(path).then(
      (file) => new TextEncoder().encode(file.text).length,
      () => null,
    );
    sizes.set(key, pending);
  }
  return pending;
}

const CARD = { width: 320, height: 230 };

interface HoverCardProps {
  model: HoverCardModel;
  anchor: HoverAnchor;
  keepOpen(open: boolean): void;
  onAction(id: string, action: NodeAction): void;
  /** Clients that load the file (UI3), e.g. `Claude (always), Codex (on trigger, unverified)`. */
  loadedBy?: string | null;
}

/** Element id of the preview; the node it describes points here with `aria-describedby`. */
export const HOVER_CARD_ID = 'hover-card';

/**
 * Node preview next to the hovered (or keyboard-focused) node. The card itself ignores the
 * pointer (it never blocks the nodes it covers); the quick actions sit in a small bar right
 * above the node, in the row gap, and keep the preview open while the pointer is on them.
 */
export function HoverCard({ model, anchor, keepOpen, onAction, loadedBy }: HoverCardProps) {
  const [size, setSize] = useState<string>('…');
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!model.path) {
      setSize('—');
      return;
    }
    let live = true;
    setSize('…');
    fileSize(model.path, model.contentHash).then((bytes) => {
      if (live) setSize(bytes === null ? 'unavailable' : formatSize(bytes));
    });
    return () => {
      live = false;
    };
  }, [model.path, model.contentHash]);
  const height = ref.current?.offsetHeight ?? CARD.height;
  const at = hoverCardPosition(anchor.rect, anchor.frame, { width: CARD.width, height });
  const bar = hoverActionsPosition(anchor.rect, anchor.frame);
  return (
    <>
      <div
        ref={ref}
        id={HOVER_CARD_ID}
        className="hover-card"
        role="tooltip"
        style={{ left: at.left, top: at.top, width: CARD.width }}
      >
        <div className="hover-card-head">
          <span className={`kind-badge kind-${model.kind}`}>{model.kindLabel}</span>
          <span className="engine-badge">{model.engine}</span>
          <strong className="hover-card-name">{model.name}</strong>
        </div>
        {model.path && <code className="hover-card-path">{model.path}</code>}
        {model.description && <p className="hover-card-desc">{model.description}</p>}
        <dl className="hover-card-facts">
          {model.activation && (
            <>
              <dt>Activation</dt>
              <dd>{model.activation}</dd>
            </>
          )}
          {model.globs.length > 0 && (
            <>
              <dt>Globs</dt>
              <dd>
                <code>{model.globs.join(', ')}</code>
              </dd>
            </>
          )}
          <dt>Size</dt>
          <dd>{size}</dd>
          {loadedBy && (
            <>
              <dt>Loaded by</dt>
              <dd>{loadedBy}</dd>
            </>
          )}
        </dl>
        {model.diagnosticCount > 0 && (
          <ul className="hover-card-diagnostics">
            {model.diagnostics.map((d, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: diagnostics have no id and do not reorder.
              <li key={i} className={`severity-${d.severity}`}>
                <span className="glyph" aria-hidden="true">
                  {SEVERITY_GLYPH[d.severity]}
                </span>
                <span className="visually-hidden">{d.severity}: </span>
                {d.message}
              </li>
            ))}
            {model.diagnosticCount > model.diagnostics.length && (
              <li className="muted">+{model.diagnosticCount - model.diagnostics.length} more</li>
            )}
          </ul>
        )}
        <p className="hover-card-hint muted">
          {anchor.byFocus
            ? `Enter select · O open source · F focus · P ${model.pinned ? 'unpin' : 'pin'}`
            : 'Actions above the node · click to select'}
        </p>
      </div>
      {!anchor.byFocus && (
        <div
          className="hover-actions"
          role="toolbar"
          aria-label={`Quick actions for ${model.name}`}
          style={{ left: bar.left, top: bar.top }}
          onPointerEnter={() => keepOpen(true)}
          onPointerLeave={() => keepOpen(false)}
        >
          <button type="button" onClick={() => onAction(model.id, 'open')}>
            Open source
          </button>
          <button type="button" onClick={() => onAction(model.id, 'focus')}>
            Focus
          </button>
          <button type="button" onClick={() => onAction(model.id, 'pin')}>
            {model.pinned ? 'Unpin' : 'Pin'}
          </button>
        </div>
      )}
    </>
  );
}
