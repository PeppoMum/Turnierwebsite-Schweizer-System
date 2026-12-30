// Spiele in der Reihenfolge verschieben (wie in einer Spielplan-Liste): „Früher“ tauscht Uhrzeit und Feld
// mit dem Spiel direkt davor, „Später“ mit dem direkt danach. Nur noch nicht angepfiffene Spiele; alles steht
// im Verlauf und lässt sich dort rückgängig machen.
import { useState } from 'react';
import type { Match } from '../../../domain';
import { useService } from '../../data/context';
import { isOpen } from '../../data/stages';
import { Icon } from '../../components/Icon';

/** Noch nicht angepfiffene Spiele mit Zeit und Feld, nach Anstoß und Feld sortiert. */
export function playOrder(matches: readonly Match[], fieldOrder: (id?: string) => number): Match[] {
  return matches
    .filter((m) => isOpen(m) && m.startISO && m.fieldId && m.decidedBy !== 'walkover')
    .sort((a, b) => a.startISO!.localeCompare(b.startISO!) || fieldOrder(a.fieldId) - fieldOrder(b.fieldId) || a.id.localeCompare(b.id));
}

export function neighborOf(order: readonly Match[], id: string, dir: -1 | 1): Match | undefined {
  const i = order.findIndex((m) => m.id === id);
  if (i < 0) return undefined;
  return order[i + dir];
}

export function OrderButtons({
  tid,
  order,
  match,
  label,
  onError,
}: {
  tid: string;
  order: readonly Match[];
  match: Match;
  /** z. B. „Team A gegen Team B“ für die Bildschirmleser-Beschriftung. */
  label: string;
  onError: (message: string | null) => void;
}) {
  const service = useService();
  const [busy, setBusy] = useState(false);
  const prev = neighborOf(order, match.id, -1);
  const next = neighborOf(order, match.id, 1);
  const go = async (other: Match | undefined) => {
    if (!other) return;
    setBusy(true);
    onError(null);
    try {
      await service.swapMatches(tid, match.id, other.id);
    } catch (e) {
      onError(e instanceof Error ? e.message : 'Das Verschieben hat nicht geklappt.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <button type="button" className="btn compact sq" disabled={busy || !prev} aria-label={`${label} früher`} title="Früher (tauscht mit dem Spiel davor)" onClick={() => go(prev)}>
        <Icon name="up" />
      </button>
      <button type="button" className="btn compact sq" disabled={busy || !next} aria-label={`${label} später`} title="Später (tauscht mit dem Spiel danach)" onClick={() => go(next)}>
        <Icon name="down" />
      </button>
    </>
  );
}
