// Champions-League-Modus (docs/turnier-baukasten.md): Auslosung, Wertung, Ausfälle und ein ganzes Turnier.
import { describe, expect, it } from 'vitest';
import { FORMAT_TEMPLATES } from '../../domain/format';
import { calculateGroupStageStandings, gamesPerTeamPossible, groupFixtures } from '../../domain/groups';
import { buildStageModel, rematches } from '../screens/admin/stages/model';
import { reshapeOptions } from '../screens/admin/stages/reshape';
import { addFinalRound, checkBuilder, defaultBuilder, entryText, fromFormat, setFinalsMode, toFormat } from '../screens/wizard/builder';
import { createFormatTournament } from '../screens/wizard/create';
import { initialDraw } from '../screens/wizard/draw';
import { MockTournamentStore } from './mockStore';
import { createFixtures } from './fixtures';
import type { TournamentData, WizardDraft } from './types';

const ids = (n: number) => Array.from({ length: n }, (_, i) => `t${i + 1}`);
const template = (id: string) => FORMAT_TEMPLATES.find((t) => t.id === id)!;

const draft = (patch: Partial<WizardDraft> = {}): WizardDraft => ({
  id: 'u12',
  title: 'U12',
  organizerName: 'TuS',
  venue: '',
  localDate: '2027-05-15',
  timeZone: 'Europe/Berlin',
  sponsors: [],
  teams: ids(20).map((id, i) => ({ id, name: `Team ${i + 1}`, active: true })),
  roundsTotal: 0,
  preDrawRounds: 0,
  pairingMode: 'balanced',
  tieBreakers: [],
  buchholzEnabled: false,
  fields: [1, 2, 3, 4].map((n) => ({ id: `f${n}`, name: `Platz ${n}` })),
  startTime: '09:00',
  matchMinutes: 18,
  turnoverMinutes: 3,
  roundBreakMinutes: 0,
  restOptimization: true,
  hardRestMinutes: null,
  allocation: 'max_capacity',
  visibility: 'full',
  ...patch,
});

/** Kennung des Teams „Team n“ (der Speicher vergibt eigene). */
const teamId = (d: TournamentData, n: number) => d.teams.find((t) => t.name === `Team ${n}`)!.id;

async function create(templateId = 't20cl3', patch: Partial<WizardDraft> = {}) {
  const s = new MockTournamentStore(createFixtures(), false);
  const builder = { ...fromFormat(template(templateId).build()), breakBeforeFinalsMinutes: 5 };
  await createFormatTournament(s, draft(patch), builder, initialDraw(), [ids(20)], true);
  return s;
}

describe('Auslosung', () => {
  it('gibt jedem Team genau so viele Spiele gegen verschiedene Gegner', () => {
    for (let n = 4; n <= 33; n++) {
      for (let k = 1; k <= 8; k++) {
        if (!gamesPerTeamPossible(n, k)) continue;
        const list = groupFixtures(0, ids(n), false, k);
        const count = new Map<string, number>();
        for (const f of list) for (const t of [f.teamAId, f.teamBId]) count.set(t, (count.get(t) ?? 0) + 1);
        expect([...count.values()], `${n} Teams, ${k} Spiele`).toEqual(Array(n).fill(k));
        expect(new Set(list.map((f) => [f.teamAId, f.teamBId].sort().join())).size).toBe((n * k) / 2);
        const perRound = list.flatMap((f) => [`${f.round}|${f.teamAId}`, `${f.round}|${f.teamBId}`]);
        expect(new Set(perRound).size).toBe(perRound.length);
      }
    }
  });

  it('erkennt, was nicht aufgeht', () => {
    expect(gamesPerTeamPossible(19, 3)).toBe(false);
    expect(gamesPerTeamPossible(19, 4)).toBe(true);
    expect(gamesPerTeamPossible(4, 4)).toBe(false);
    const s = { ...fromFormat(template('t20cl3').build()) };
    expect(checkBuilder(s, 19).errors.join(' ')).toMatch(/3 Spiele pro Team gehen bei 19 Mannschaften nicht auf/);
  });
});

describe('Assistent', () => {
  it('schlägt Endrunden über die ganze Tabelle vor', () => {
    const s = setFinalsMode({ ...defaultBuilder(), prelim: 'champions', placement: false }, 'tiers', 20);
    expect(s.finals.map((r) => entryText(r))).toEqual(['Platz 1 bis 8', 'Platz 9 bis 16', 'Platz 17 bis 20']);
    expect(checkBuilder(s, 20)).toMatchObject({ errors: [], eliminated: 0 });
    expect(toFormat(s, 20, 'pots')!.stages[0]).toMatchObject({ groupCount: 1, gamesPerTeam: 3, draw: 'random' });
    expect(checkBuilder({ ...s, finals: s.finals.slice(0, 2) }, 20)).toMatchObject({ errors: [], eliminated: 4 });
    expect(addFinalRound({ ...s, finals: s.finals.slice(0, 2) }, 20).finals).toHaveLength(3);
  });

  it('kennt die gespeicherte Form wieder', () => {
    const f = template('t20cl4').build();
    const s = fromFormat(f);
    expect([s.prelim, s.gamesPerTeam]).toEqual(['champions', 4]);
    expect(toFormat(s, 20, 'random')!.stages).toEqual(f.stages);
  });
});

describe('Wertung', () => {
  const teams = ids(4).map((id) => ({ id, name: id, status: 'active' as const }));
  const game = (a: string, b: string, goalsA: number, goalsB: number) => ({ teamAId: a, teamBId: b, status: 'completed' as const, goalsA, goalsB });
  const input = {
    stage: { id: 'v', doubleRoundRobin: false, gamesPerTeam: 2 },
    groups: [ids(4)],
    matches: [game('t1', 't2', 1, 0), game('t3', 't4', 1, 1), game('t1', 't3', 0, 1), game('t2', 't4', 2, 0)],
    variant: 'goals_first' as const,
  };

  it('ist fertig, wenn alle angesetzten Spiele gespielt sind', () => {
    expect(calculateGroupStageStandings({ ...input, teams }).groupComplete).toEqual([true]);
    const open = [...input.matches.slice(0, 3), { ...input.matches[3]!, status: 'scheduled' as const }];
    expect(calculateGroupStageStandings({ ...input, teams, matches: open }).groupComplete).toEqual([false]);
  });

  it('zählt nach einem Rückzug Punkte pro Spiel', () => {
    // Ohne t4: t3 hat 3 Punkte aus einem Spiel und steht vor t1 mit 3 Punkten aus zwei Spielen.
    const withdrawn = teams.map((t) => (t.id === 't4' ? { ...t, status: 'withdrawn' as const } : t));
    const st = calculateGroupStageStandings({ ...input, teams: withdrawn });
    expect(st.groups[0]!.map((r) => [r.teamId, r.points, r.played])).toEqual([
      ['t3', 3, 1],
      ['t1', 3, 2],
      ['t2', 0, 1],
    ]);
    expect(st.groupComplete).toEqual([true]);
  });
});

describe('Ganzes Turnier mit 20 Teams', () => {
  it.each([
    ['t20cl3', {}, 58, '2027-05-15T12:17:00.000Z'],
    ['t20cl4', { startTime: '14:15', matchMinutes: 14, turnoverMinutes: 2 }, 68, '2027-05-15T16:50:00.000Z'],
  ] as const)('%s: Spielplan ist so kurz wie geplant', async (id, patch, count, end) => {
    const d = (await create(id, patch)).get('u12')!;
    expect(d.matches).toHaveLength(count);
    const last = Math.max(...d.matches.map((m) => Date.parse(m.startISO!) + m.durationMinutes * 60_000));
    expect(new Date(last).toISOString() <= end, new Date(last).toISOString()).toBe(true);
    // Kein Team ohne Pause, kein Feld doppelt belegt.
    expect(buildStageModel(d)!.issues.map((i) => i.message)).toEqual([]);
  });

  it('spielt von der Vorrunde bis zu allen 20 Plätzen durch', async () => {
    const s = await create();
    const names = new Map(s.get('u12')!.teams.map((t) => [t.id, t.name]));
    const strength = (id: string) => Number(names.get(id)!.slice(5));
    const model = () => buildStageModel(s.get('u12')!)!;
    const fill = async () => {
      const fills = model().resolution.changes.map((c) => ({ matchId: c.matchId, side: c.side, teamId: c.toTeamId }));
      if (fills.length > 0) await s.confirmSlotFills('u12', fills);
    };
    // Verschiedene Tordifferenzen, damit kein Los nötig ist: Team 1 ist am stärksten.
    for (const m of s.get('u12')!.matches.filter((x) => x.stageId === 'vorrunde')) {
      const aWins = strength(m.teamAId) < strength(m.teamBId);
      const goals = 40 - Math.min(strength(m.teamAId), strength(m.teamBId));
      await s.recordScore('u12', m.id, aWins ? goals : 0, aWins ? 0 : goals);
      await s.setMatchStatus('u12', m.id, 'completed');
    }
    for (const lot of model().openLots) await s.saveLot('u12', { stageId: lot.stageId, groupIndex: lot.groupIndex, order: lot.teamIds });
    expect(model().standings.vorrunde!.groupComplete).toEqual([true]);
    await fill();

    // Setzliste: 1 gegen 8, und wiederholte Duelle werden gemeldet.
    const table = model().standings.vorrunde!.groups[0]!.map((r) => r.teamId);
    const d = s.get('u12')!;
    const qf1 = d.matches.find((m) => m.stageId === 'gold' && m.matchKey === 'QF1')!;
    expect([qf1.teamAId, qf1.teamBId]).toEqual([table[0], table[7]]);
    const pair = (m: { teamAId: string; teamBId: string }) => [m.teamAId, m.teamBId].sort().join();
    const prelim = new Set(d.matches.filter((m) => m.stageId === 'vorrunde').map(pair));
    const expected = d.matches.filter((m) => m.stageId !== 'vorrunde' && m.teamAId && m.teamBId && prelim.has(pair(m))).map((m) => m.id);
    expect(rematches(d, d.tournament.format!).map((m) => m.id)).toEqual(expected);

    for (let i = 0; i < 4; i++) {
      for (const m of s.get('u12')!.matches.filter((x) => x.status === 'scheduled' && x.teamAId && x.teamBId)) {
        const aWins = strength(m.teamAId) < strength(m.teamBId);
        await s.finishKnockoutMatch('u12', m.id, { goalsA: aWins ? 1 : 0, goalsB: aWins ? 0 : 1, decidedBy: 'regular' });
      }
      await fill();
    }
    const done = s.get('u12')!;
    expect(done.matches.every((m) => m.status === 'completed')).toBe(true);
    const places = model().placements.placements.map((p) => ('placeFrom' in p ? [p.placeFrom, p.placeTo] : null));
    expect(places.map((p) => p![0]).sort((a, b) => a! - b!)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(places.every((p) => p![0] === p![1])).toBe(true);
    // Platz 1–16: 6 Spiele, Platz 17–20: 5 Spiele.
    const games = done.teams.map(({ id: t }) => done.matches.filter((m) => m.teamAId === t || m.teamBId === t).length);
    expect(games.filter((n) => n === 6)).toHaveLength(16);
    expect(games.filter((n) => n === 5)).toHaveLength(4);
  });
});

describe('Teams fehlen', () => {
  it('ein Team weniger: Paarungen und Zeiten der anderen bleiben, letzte Endrunde wird zur Dreiergruppe', async () => {
    const d = (await create()).get('u12')!;
    const out = teamId(d, 7);
    const options = reshapeOptions(d, [out]);
    expect(options.map((o) => o.suggestion.kind)).toEqual(['gap']);
    const plan = options[0]!.plan;
    const kept = d.matches.filter((m) => m.stageId === 'vorrunde' && m.teamAId !== out && m.teamBId !== out);
    expect(kept).toHaveLength(27);
    const now = plan.filter((p) => p.stageId === 'vorrunde');
    expect(now.map((p) => [p.id, p.startISO, p.fieldId]).sort()).toEqual(kept.map((m) => [m.id, m.startISO, m.fieldId]).sort());
    expect(options[0]!.suggestion.threeTeamStages).toHaveLength(1);
  });

  it('zwei Teams weniger: zuerst neu auslosen, wieder 3 Spiele für alle', async () => {
    const d = (await create()).get('u12')!;
    const [redraw, gap] = reshapeOptions(d, [teamId(d, 7), teamId(d, 8)]);
    expect([redraw!.suggestion.kind, gap!.suggestion.kind]).toEqual(['regroup', 'gap']);
    const prelim = redraw!.plan.filter((p) => p.stageId === 'vorrunde');
    expect(prelim).toHaveLength(27);
    expect(redraw!.problems).toEqual([]);
  });

  it('nach dem Anpfiff bleiben gespielte Spiele und Paarungen stehen', async () => {
    const s = await create();
    const first = [...s.get('u12')!.matches].sort((a, b) => a.startISO!.localeCompare(b.startISO!))[0]!;
    await s.recordScore('u12', first.id, 1, 0);
    await s.setMatchStatus('u12', first.id, 'completed');
    const out = s.get('u12')!.teams.map((t) => t.id).find((t) => t !== first.teamAId && t !== first.teamBId)!;
    await s.withdrawTeam('u12', out);
    const d = s.get('u12')!;
    const [o] = reshapeOptions(d, []);
    expect(o!.suggestion.kind).toBe('finals');
    const pairs = new Set(d.matches.filter((m) => m.stageId === 'vorrunde').map((m) => m.id));
    expect(o!.plan.filter((p) => p.stageId === 'vorrunde').every((p) => p.id && pairs.has(p.id))).toBe(true);
    expect(o!.plan.filter((p) => p.stageId === 'vorrunde')).toHaveLength(26);
  });
});
