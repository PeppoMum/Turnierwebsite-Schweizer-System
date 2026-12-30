import { createFixtures } from './fixtures';
import { MockTournamentStore } from './mockStore';
import { roundTimes } from './logic';

const TID = 'wintercup';

function store(preDrawRounds: number) {
  const fx = createFixtures();
  const w = fx.find((d) => d.tournament.id === TID)!;
  w.tournament.preDrawRounds = preDrawRounds;
  return new MockTournamentStore(fx, false);
}

async function finishRound(s: MockTournamentStore, n: number) {
  for (const m of s.get(TID)!.matches.filter((x) => x.roundNumber === n)) await s.setMatchStatus(TID, m.id, 'completed');
}

describe('Vorab ausgeloste Runden', () => {
  it('veröffentlicht alle Losrunden auf einmal, ohne doppelte Begegnungen', async () => {
    const s = store(3);
    const d = s.get(TID)!;
    await s.publishRound(TID, s.previewNextRound(TID, 1), d.tournament.schedule.tournamentStartISO);
    const after = s.get(TID)!;
    expect(after.rounds.map((r) => [r.number, r.status, r.mode])).toEqual([
      [1, 'published', 'draw'],
      [2, 'published', 'draw'],
      [3, 'published', 'draw'],
    ]);
    // Laufende Runde bleibt die erste.
    expect(after.tournament.currentRound).toBe(1);
    expect(after.tournament.status).toBe('published');
    // 10 Teams: 5 Spiele je Runde, keine Begegnung doppelt.
    const keys = after.matches.map((m) => [m.teamAId, m.teamBId].sort().join('|'));
    expect(keys).toHaveLength(15);
    expect(new Set(keys).size).toBe(15);
    // Kein Team spielt zweimal gleichzeitig, und die Runden folgen zeitlich aufeinander.
    for (const n of [2, 3]) {
      const prevEnd = Math.max(...after.matches.filter((m) => m.roundNumber === n - 1).map((m) => Date.parse(m.startISO!) + m.durationMinutes * 60000));
      const start = Math.min(...after.matches.filter((m) => m.roundNumber === n).map((m) => Date.parse(m.startISO!)));
      expect(start).toBeGreaterThanOrEqual(prevEnd);
    }
    expect(roundTimes(after).filter((r) => !r.estimated).map((r) => r.number)).toEqual([1, 2, 3]);
  });

  it('macht nach dem Abschluss einer Losrunde direkt mit der nächsten weiter', async () => {
    const s = store(3);
    await s.publishRound(TID, s.previewNextRound(TID, 1), s.get(TID)!.tournament.schedule.tournamentStartISO);
    await finishRound(s, 1);
    await s.closeCurrentRound(TID);
    expect(s.get(TID)!.tournament.currentRound).toBe(2);
    await finishRound(s, 2);
    await s.closeCurrentRound(TID);
    await finishRound(s, 3);
    await s.closeCurrentRound(TID);
    const t = s.get(TID)!.tournament;
    // Nach der letzten Losrunde: Runde 3 abgeschlossen, Runde 4 wird nach Tabelle gepaart.
    expect(t.currentRound).toBe(3);
    const next = s.previewNextRound(TID, 1);
    expect(next.roundNumber).toBe(4);
    expect(next.mode).toBe('swiss');
  });

  it('lost bei nur einer Losrunde wie bisher nur Runde 1 aus', async () => {
    const s = store(1);
    await s.publishRound(TID, s.previewNextRound(TID, 1), s.get(TID)!.tournament.schedule.tournamentStartISO);
    expect(s.get(TID)!.rounds.map((r) => r.number)).toEqual([1]);
  });
});
