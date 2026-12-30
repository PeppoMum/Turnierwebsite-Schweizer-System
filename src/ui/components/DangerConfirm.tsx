// Sicherheitsabfrage für Schritte, die Daten endgültig löschen: erst wenn das Bestätigungswort
// eingetippt ist, wird der rote Knopf frei. So passiert nichts aus Versehen.
import { useState, type ReactNode } from 'react';
import { Dialog } from './ui';

export function DangerConfirm({
  title,
  word,
  action,
  busy,
  error,
  onConfirm,
  onCancel,
  children,
}: {
  title: string;
  /** Wort, das eingetippt werden muss (Groß-/Kleinschreibung egal). */
  word: string;
  /** Beschriftung des roten Knopfs. */
  action: string;
  busy?: boolean;
  error?: string | null;
  onConfirm: () => void;
  onCancel: () => void;
  children: ReactNode;
}) {
  const [typed, setTyped] = useState('');
  const ok = typed.trim().toLowerCase() === word.toLowerCase();
  return (
    <Dialog title={title} onClose={onCancel}>
      {children}
      <label className="field">
        <span className="label">
          Zum Bestätigen tippe <b>{word}</b> ein
        </span>
        <input
          className="input"
          value={typed}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          onChange={(e) => setTyped(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && ok && !busy) onConfirm();
          }}
        />
      </label>
      {error && <span className="field-error">{error}</span>}
      <div className="row">
        <button type="button" className="btn danger" disabled={!ok || busy} onClick={onConfirm}>
          {busy ? 'Einen Moment …' : action}
        </button>
        <button type="button" className="btn" onClick={onCancel}>
          Abbrechen
        </button>
      </div>
    </Dialog>
  );
}
