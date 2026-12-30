// Sicherheitsabfrage für Schritte, die Daten endgültig löschen: der erste Klick öffnet dieses Fenster,
// erst der zweite auf den roten Knopf führt es aus. So passiert nichts aus Versehen (Phil: zwei Klicks reichen).
import type { ReactNode } from 'react';
import { Dialog } from './ui';

export function DangerConfirm({
  title,
  action,
  busy,
  error,
  onConfirm,
  onCancel,
  children,
}: {
  title: string;
  /** Beschriftung des roten Knopfs. */
  action: string;
  busy?: boolean;
  error?: string | null;
  onConfirm: () => void;
  onCancel: () => void;
  children: ReactNode;
}) {
  return (
    <Dialog title={title} onClose={onCancel}>
      {children}
      {error && <span className="field-error">{error}</span>}
      <div className="row">
        {/* „Abbrechen“ zuerst: das Fenster setzt den Fokus auf den ersten Knopf, ein versehentliches Enter löscht so nichts. */}
        <button type="button" className="btn" onClick={onCancel}>
          Abbrechen
        </button>
        <button type="button" className="btn danger" disabled={busy} onClick={onConfirm}>
          {busy ? 'Einen Moment …' : action}
        </button>
      </div>
    </Dialog>
  );
}
