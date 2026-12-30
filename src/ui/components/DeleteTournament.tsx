// „Endgültig löschen“ für archivierte Turniere, mit Sicherheitsabfrage (zweiter Klick).
import { useRef, useState } from 'react';
import { useService } from '../data/context';
import type { TournamentData } from '../data/types';
import { navigate } from '../router';
import { DangerConfirm } from './DangerConfirm';
import { Icon } from './Icon';

export function DeleteTournamentButton({ data, compact }: { data: TournamentData; compact?: boolean }) {
  const service = useService();
  const t = data.tournament;
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);
  if (t.status !== 'archived') return null;
  const results = data.matches.filter((m) => m.status === 'completed').length;
  const run = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await service.deleteTournament(t.id);
      setOpen(false);
      navigate({ name: 'dashboard' });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Das Löschen hat nicht geklappt.');
      busyRef.current = false;
      setBusy(false);
    }
  };
  return (
    <>
      <button
        type="button"
        className={compact ? 'btn sq' : 'btn warn'}
        aria-label="Endgültig löschen"
        title="Endgültig löschen"
        onClick={() => setOpen(true)}
      >
        <Icon name="trash" />
        {!compact && 'Endgültig löschen'}
      </button>
      {open && (
        <DangerConfirm
          title="Turnier endgültig löschen?"
          action="Ja, endgültig löschen"
          busy={busy}
          error={error}
          onConfirm={run}
          onCancel={() => {
            setOpen(false);
            setError(null);
          }}
        >
          <p style={{ margin: 0 }}>
            <b>{t.title}</b> wird mit allen Mannschaften, Spielen{results > 0 ? ` und ${results === 1 ? 'einem Ergebnis' : `${results} Ergebnissen`}` : ''}, Bildern und dem
            Verlauf gelöscht. Der Link und der QR-Code funktionieren danach nicht mehr.
          </p>
          <p style={{ margin: 0 }}>
            <b>Das lässt sich nicht rückgängig machen.</b> Wenn du das Turnier nur aus der Liste haben willst, reicht das Archiv.
          </p>
        </DangerConfirm>
      )}
    </>
  );
}
