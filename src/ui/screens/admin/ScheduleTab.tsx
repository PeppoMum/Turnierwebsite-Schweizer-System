import { useMemo, useState } from 'react';
import type { Match } from '../../../domain';
import { zonedLocalToISO } from '../../../domain/schedule';
import { useService } from '../../data/context';
import { formatTime } from '../../format';
import { Dialog, EmptyState, MatchStatusPill, Notice, TeamName } from '../../components/ui';
import { Icon } from '../../components/Icon';
import { OrderButtons, playOrder } from './Reorder';
import { ScheduleFilter, matchesFilter, useScheduleFilter } from '../../components/ScheduleFilter';
import { RoundTimes } from '../../components/RoundTimes';
import { roundTimes } from '../../data/logic';
import { groupByWave } from './LiveTab';
import type { AdminCtx } from './AdminTournament';

function hasScore(m: Match): boolean {
  return m.status === 'completed' || m.status === 'live';
}

function scoreA(m: Match): string {
  return hasScore(m) ? String(m.goalsA ?? 0) : m.status === 'not_played' ? 'n. a.' : '';
}

function scoreB(m: Match): string {
  return hasScore(m) ? String(m.goalsB ?? 0) : '';
}

export function ScheduleTab({ ctx }: { ctx: AdminCtx }) {
  const { data } = ctx;
  const t = data.tournament;
  const drawnUpTo = Math.max(t.currentRound, ...data.rounds.map((r) => r.number));
  const [filter, setFilter] = useScheduleFilter();
  const [moving, setMoving] = useState<Match | null>(null);
  const [error, setError] = useState<string | null>(null);
  const canEdit = t.status !== 'finished' && t.status !== 'archived';
  const fieldOrder = useMemo(() => {
    const order = new Map(data.fields.map((f) => [f.id, f.order]));
    return (id?: string) => (id ? (order.get(id) ?? 99) : 100);
  }, [data.fields]);
  const editable = (m: Match) => canEdit && m.status === 'scheduled' && !!m.startISO && !!m.fieldId;
  const label = (m: Match) => `${ctx.teamName(m.teamAId)} gegen ${ctx.teamName(m.teamBId)}`;
  const allRounds = [...data.rounds].sort((a, b) => a.number - b.number);
  const rounds = allRounds.filter((r) => filter.round === null || r.number === filter.round);
  const teams = data.teams.map((tm) => ({
    id: tm.id,
    name: tm.name,
    logo: ctx.teamLogo(tm.id),
  }));
  const status = new Map(allRounds.map((r) => [r.number, r.status]));
  const timeline = <RoundTimes rounds={roundTimes(data)} statusOf={(n) => status.get(n)} timeZone={t.timeZone} />;
  if (allRounds.length === 0) {
    return (
      <>
        <EmptyState text="Hier erscheinen die Paarungen, sobald die erste Runde ausgelost ist." />
        {timeline}
      </>
    );
  }
  return (
    <>
      <div className="row no-print">
        <button type="button" className="btn" onClick={() => window.print()}>
          Drucken
        </button>
      </div>
      {timeline}
      {canEdit && (
        <span className="small-text no-print">
          Noch nicht angepfiffene Spiele kannst du verschieben: Mit den Pfeilen rutscht ein Spiel innerhalb seiner Runde einen Platz früher oder
          später (es tauscht Uhrzeit und Feld mit dem Nachbarspiel). „Zeit oder Feld“ setzt beides frei.
        </span>
      )}
      {error && <Notice tone="warn" title={error} onClose={() => setError(null)} />}
      <ScheduleFilter rounds={allRounds.map((r) => r.number)} teams={teams} value={filter} onChange={setFilter} />
      {rounds.map((r) => {
        const bye = data.byes.find((b) => b.roundId === r.id && (!filter.teamId || b.teamId === filter.teamId));
        const waves = groupByWave(data.matches.filter((m) => m.roundId === r.id && matchesFilter(filter, m)));
        const order = playOrder(
          data.matches.filter((m) => m.roundId === r.id),
          fieldOrder,
        );
        const sorted = waves
          .flatMap((w) => w.matches)
          .sort((a, b) => (a.startISO ?? '').localeCompare(b.startISO ?? '') || fieldOrder(a.fieldId) - fieldOrder(b.fieldId));
        const tools = (m: Match) =>
          editable(m) && (
            <span className="row no-print" style={{ gap: 4, flexWrap: 'nowrap' }}>
              <OrderButtons tid={t.id} order={order} match={m} label={label(m)} onError={setError} />
              <button
                type="button"
                className="btn compact sq"
                aria-label={`${label(m)}: Zeit oder Feld ändern`}
                title="Zeit oder Feld ändern"
                onClick={() => setMoving(m)}
              >
                <Icon name="clock" />
              </button>
            </span>
          );
        return (
          <section key={r.id} className="section">
            <div className="section-head">
              <h2 className="section-title">Runde {r.number}</h2>
              <span className="small-text">{formatTime(r.plannedStartISO, t.timeZone)} Uhr</span>
            </div>
            {waves.length > 0 && (
              <>
                <div className="list phone-only">
                  {sorted.map((m) => (
                    <div key={m.id} className="fixture">
                      <span className="when">
                        <b>{formatTime(m.startISO, t.timeZone)}</b>
                        {ctx.fieldName(m.fieldId)}
                      </span>
                      <TeamName name={ctx.teamName(m.teamAId)} logo={ctx.teamLogo(m.teamAId)} />
                      <span className="goals">{scoreA(m)}</span>
                      <TeamName name={ctx.teamName(m.teamBId)} logo={ctx.teamLogo(m.teamBId)} />
                      <span className="goals">{scoreB(m)}</span>
                      {tools(m) && <span style={{ gridColumn: '1 / -1' }}>{tools(m)}</span>}
                    </div>
                  ))}
                </div>
                <div className="table-box phone-hide">
                  <table className="table">
                    <thead>
                      <tr>
                        <th className="l">Zeit</th>
                        <th className="l">Feld</th>
                        <th className="l">Heim</th>
                        <th>Ergebnis</th>
                        <th className="l">Gast</th>
                        <th className="l">Status</th>
                        {canEdit && <th className="l no-print">Verschieben</th>}
                      </tr>
                    </thead>
                    <tbody>
                      {sorted.map((m) => (
                        <tr key={m.id}>
                          <td className="l">{formatTime(m.startISO, t.timeZone)}</td>
                          <td className="l">{ctx.fieldName(m.fieldId)}</td>
                          <td className="l">
                            <TeamName name={ctx.teamName(m.teamAId)} logo={ctx.teamLogo(m.teamAId)} />
                          </td>
                          <td style={{ fontWeight: 700 }}>
                            {m.status === 'completed' || m.status === 'live'
                              ? `${m.goalsA ?? 0}:${m.goalsB ?? 0}`
                              : m.status === 'not_played'
                                ? 'n. a.'
                                : '–'}
                          </td>
                          <td className="l">
                            <TeamName name={ctx.teamName(m.teamBId)} logo={ctx.teamLogo(m.teamBId)} />
                          </td>
                          <td className="l">
                            <MatchStatusPill status={m.status} />
                          </td>
                          {canEdit && <td className="l no-print">{tools(m)}</td>}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
            {bye && <span className="small-text">Freilos: {ctx.teamName(bye.teamId)}</span>}
            {waves.length === 0 && !bye && (
              <span className="muted">{filter.teamId ? `${ctx.teamName(filter.teamId)} spielt in dieser Runde nicht.` : 'Keine Spiele.'}</span>
            )}
          </section>
        );
      })}
      {moving && <SwissMoveDialog ctx={ctx} match={moving} onClose={() => setMoving(null)} />}
      {drawnUpTo < t.roundsTotal && (
        <p className="muted">
          {drawnUpTo + 1 === t.roundsTotal
            ? `Runde ${t.roundsTotal} wird nach dem Tabellenstand gepaart und erscheint, sobald die Runde davor abgeschlossen ist.`
            : `Runde ${drawnUpTo + 1} bis ${t.roundsTotal} werden nach dem jeweiligen Tabellenstand gepaart und erscheinen nach und nach.`}
        </p>
      )}
    </>
  );
}

function SwissMoveDialog({ ctx, match, onClose }: { ctx: AdminCtx; match: Match; onClose: () => void }) {
  const service = useService();
  const t = ctx.data.tournament;
  const [fieldId, setFieldId] = useState(match.fieldId ?? ctx.data.fields[0]?.id ?? '');
  const [time, setTime] = useState(formatTime(match.startISO, t.timeZone));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const validTime = /^\d{2}:\d{2}$/.test(time);
  const startISO = validTime ? zonedLocalToISO(t.localDate, time, t.timeZone) : undefined;
  const end = (m: Match) => new Date(m.startISO!).getTime() + m.durationMinutes * 60000;
  const clash =
    startISO &&
    ctx.data.matches.find(
      (m) =>
        m.id !== match.id &&
        m.startISO &&
        m.status !== 'cancelled' &&
        (m.fieldId === fieldId || [m.teamAId, m.teamBId].some((id) => id === match.teamAId || id === match.teamBId)) &&
        new Date(startISO).getTime() < end(m) &&
        new Date(m.startISO).getTime() < new Date(startISO).getTime() + match.durationMinutes * 60000,
    );
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await service.moveMatch(t.id, match.id, {
        fieldId,
        ...(startISO ? { startISO } : {}),
      });
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Das hat nicht geklappt.');
      setBusy(false);
    }
  };
  return (
    <Dialog title="Uhrzeit oder Feld ändern" onClose={onClose}>
      <p style={{ margin: 0 }}>
        <b>
          {ctx.teamName(match.teamAId)} – {ctx.teamName(match.teamBId)}
        </b>
        <br />
        <span className="small-text">Runde {match.roundNumber}</span>
      </p>
      <div className="form-grid">
        <label className="field">
          <span className="label">Feld</span>
          <select className="select" value={fieldId} onChange={(e) => setFieldId(e.target.value)}>
            {[...ctx.data.fields]
              .sort((a, b) => a.order - b.order)
              .map((f) => (
                <option key={f.id} value={f.id}>
                  {f.name}
                </option>
              ))}
          </select>
        </label>
        <label className="field">
          <span className="label">Anstoß</span>
          <input className="input" type="time" value={time} onChange={(e) => setTime(e.target.value)} />
        </label>
      </div>
      {clash && (
        <Notice tone="hint" title="Achtung">
          Zur gleichen Zeit läuft schon {ctx.teamName(clash.teamAId)} – {ctx.teamName(clash.teamBId)} ({ctx.fieldName(clash.fieldId)}). Du kannst
          trotzdem speichern.
        </Notice>
      )}
      <span className="small-text">Die Änderung steht im Verlauf und lässt sich dort rückgängig machen. Zuschauer sehen sie sofort.</span>
      {error && <span className="field-error">{error}</span>}
      <div className="row">
        <button type="button" className="btn pri" disabled={busy || !validTime} onClick={save}>
          {busy ? 'Speichert …' : 'Speichern'}
        </button>
        <button type="button" className="btn" onClick={onClose}>
          Abbrechen
        </button>
      </div>
    </Dialog>
  );
}
