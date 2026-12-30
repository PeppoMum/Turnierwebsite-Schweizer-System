import { createFixtures } from './fixtures';
import { MockTournamentStore } from './mockStore';
import { draftFromTournament, restartLosses } from './restart';
import { undoChecks } from './undo';
import { describeHistory } from './history';

const TID = 'herbstcup';

describe('Bearbeiten und neu starten (Beispieldaten)', () => {
  it('setzt das laufende Turnier zurück, behält IDs und blockiert älteres Rückgängig', async () => {
    const s = new MockTournamentStore(createFixtures(), false);
    const before = s.get(TID)!;
    const live = before.matches.find((m) => m.status === 'live')!;
    await s.setMatchStatus(TID, live.id, 'completed');
    const losses = restartLosses(s.get(TID)!);
    expect(losses.results).toBeGreaterThan(0);

    const draft = draftFromTournament(s.get(TID)!);
    draft.title = 'Herbstcup neu';
    draft.teams = draft.teams.slice(1);
    draft.fields.push({ id: 'neu', name: 'Platz 9' });
    await s.restartTournament(TID, draft);

    const after = s.get(TID)!;
    expect(after.tournament).toMatchObject({ id: TID, title: 'Herbstcup neu', status: 'draft', currentRound: 0 });
    expect(after.tournament.restartedAt).toBeTruthy();
    expect(after.matches).toHaveLength(0);
    expect(after.rounds).toHaveLength(0);
    expect(after.teams.map((t) => t.id)).toEqual(before.teams.slice(1).map((t) => t.id));
    expect(after.fields).toHaveLength(before.fields.length + 1);
    expect(after.fields.at(-1)!.id).toMatch(new RegExp(`^${TID}-f`));
    expect(s.getPublic(TID)).toBeUndefined();

    const history = await s.loadHistory(TID);
    expect(history[0]!.action).toBe('tournament.restart');
    expect(describeHistory(history, after).find((x) => x.id === history[0]!.id)?.text).toMatch(/neu gestartet/);
    const checks = undoChecks(history, after);
    expect(checks.get(history[0]!.id)).toMatchObject({ ok: false });
    const older = history.find((e) => e.action === 'match.complete' || e.action.startsWith('match.'));
    if (older) expect(checks.get(older.id)?.ok ?? false).toBe(false);
  });

  it('löscht nur archivierte Turniere', async () => {
    const s = new MockTournamentStore(createFixtures(), false);
    await expect(s.deleteTournament(TID)).rejects.toThrow(/archiviert/);
    await s.setArchived(TID, true);
    await s.deleteTournament(TID);
    expect(s.get(TID)).toBeUndefined();
  });
});
