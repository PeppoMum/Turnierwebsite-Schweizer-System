// Letzte Abfrage vor „Bearbeiten und neu starten“: was gelöscht wird, Bestätigung per Eintippen.
import { DangerConfirm } from '../../components/DangerConfirm';
import { restartLosses } from '../../data/restart';
import type { TournamentData } from '../../data/types';

export function RestartConfirm({
  data,
  publish,
  onConfirm,
  onCancel,
}: {
  data: TournamentData;
  publish: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const l = restartLosses(data);
  const lost: string[] = [];
  if (l.matches > 0) lost.push(l.matches === 1 ? 'ein geplantes Spiel' : `${l.matches} geplante Spiele`);
  if (l.results > 0) lost.push(l.results === 1 ? 'ein eingetragenes Ergebnis' : `${l.results} eingetragene Ergebnisse`);
  if (l.rounds > 0) lost.push(l.rounds === 1 ? 'eine ausgeloste Runde' : `${l.rounds} ausgeloste Runden`);
  return (
    <DangerConfirm title="Turnier wirklich neu starten?" word="neu starten" action="Ja, neu starten" onConfirm={onConfirm} onCancel={onCancel}>
      <p style={{ margin: 0 }}>
        {lost.length > 0 ? (
          <>
            Dabei wird <b>alles gelöscht</b>, was bisher gespielt oder geplant wurde: {lost.join(', ')}. Das lässt sich nicht rückgängig machen.
          </>
        ) : (
          <>Der Spielplan wird mit deinen neuen Angaben neu gebaut.</>
        )}
      </p>
      <p style={{ margin: 0 }}>
        Link, QR-Code, Helfer und Schiris bleiben.{' '}
        {publish ? 'Zuschauer sehen danach sofort den neuen Plan.' : 'Danach ist das Turnier ein Entwurf: Zuschauer sehen erst wieder etwas, wenn du veröffentlichst.'}
      </p>
    </DangerConfirm>
  );
}
