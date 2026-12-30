// „Bearbeiten und neu starten“, Spiele verschieben beim Schweizer System und archivierte Turniere
// endgültig löschen – gegen den Emulator, über dieselben Wege wie der Assistent.
import { assertFails, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { collection, deleteDoc, doc, getDoc, getDocs } from 'firebase/firestore';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Actor, ActorSource } from '../../src/data';
import { FORMAT_TEMPLATES } from '../../src/domain/format';
import { FirestoreTournamentStore } from '../../src/ui/data/firestoreStore';
import { draftFromTournament } from '../../src/ui/data/restart';
import { undoCheck } from '../../src/ui/data/undo';
import type { WizardDraft } from '../../src/ui/data/types';
import { defaultBuilder, fromFormat, prelimSizes, swissBuilder } from '../../src/ui/screens/wizard/builder';
import { createFormatTournament, restartFromWizard } from '../../src/ui/screens/wizard/create';
import { currentGroups, initialDraw, type DrawState } from '../../src/ui/screens/wizard/draw';
import { HELPER, OWNER, createEnv, dbFor, forceSet } from './setup';

const fixed = (actor: Actor | null): ActorSource => ({ current: () => actor, onChange: () => () => undefined });

async function waitFor<T>(fn: () => T | undefined | false, ms = 10000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > until) throw new Error('Zeitüberschreitung beim Warten auf Daten');
    await new Promise((r) => setTimeout(r, 50));
  }
}

function swissDraft(id: string, n: number): WizardDraft {
  return {
    id,
    title: 'Schweizer Cup',
    organizerName: 'SV Test',
    venue: '',
    localDate: '2026-11-07',
    timeZone: 'Europe/Berlin',
    sponsors: [],
    teams: Array.from({ length: n }, (_, i) => ({ id: `x${i}`, name: `Team ${i + 1}`, active: true })),
    roundsTotal: 3,
    preDrawRounds: 1,
    pairingMode: 'balanced',
    tieBreakers: ['head_to_head', 'goal_diff', 'goals_for'],
    buchholzEnabled: false,
    fields: [
      { id: 'a', name: 'Platz 1' },
      { id: 'b', name: 'Platz 2' },
    ],
    startTime: '10:00',
    matchMinutes: 12,
    turnoverMinutes: 3,
    roundBreakMinutes: 5,
    restOptimization: false,
    hardRestMinutes: null,
    allocation: 'max_capacity',
    visibility: 'full',
  };
}

let env: RulesTestEnvironment;
let owner: FirestoreTournamentStore;
let guest: FirestoreTournamentStore;

beforeAll(async () => {
  env = await createEnv('demo-restart');
  await env.clearFirestore();
  owner = new FirestoreTournamentStore(dbFor(env, OWNER), fixed(OWNER));
  guest = new FirestoreTournamentStore(dbFor(env, null), fixed(null));
});

afterAll(async () => {
  owner.dispose();
  guest.dispose();
  await env.cleanup();
});

describe('Bearbeiten und neu starten', () => {
  it('Schweizer System: laufendes Turnier mit Ergebnis neu starten, mit einer Mannschaft mehr', async () => {
    const tid = await owner.createTournament(swissDraft('swiss-restart', 6), true);
    const d = await waitFor(() => owner.get(tid)?.rounds[0]?.status === 'published' && owner.get(tid));
    const m = d.matches[0]!;
    await owner.recordScore(tid, m.id, 2, 1);
    await owner.setMatchStatus(tid, m.id, 'completed');
    const running = await waitFor(() => owner.get(tid)?.matches.some((x) => x.status === 'completed') && owner.get(tid));
    const oldTeamIds = running.teams.map((x) => x.id);

    const draft = draftFromTournament(running);
    draft.title = 'Schweizer Cup (neu)';
    draft.teams.push({ id: 'neu', name: 'Nachzügler', active: true });
    const builder = swissBuilder(defaultBuilder());
    await restartFromWizard(owner, tid, draft, builder, initialDraw(), [], true);

    const after = await waitFor(() => {
      const x = owner.get(tid);
      return x && x.tournament.title === 'Schweizer Cup (neu)' && x.rounds.length === 1 && x.rounds[0]!.status === 'published' && x.matches.length > 0 && x;
    });
    expect(after.tournament.status).toBe('published');
    expect(after.tournament.currentRound).toBe(1);
    expect(after.tournament.restartedAt).toBeTruthy();
    expect(after.matches.every((x) => x.status === 'scheduled')).toBe(true);
    expect(after.teams).toHaveLength(7);
    // Bestehende Mannschaften behalten ihre ID (gleicher Link, Helfer-Felder usw. passen weiter).
    expect(after.teams.map((x) => x.id)).toEqual(expect.arrayContaining(oldTeamIds));

    // Zuschauer (Seite neu geladen) sehen den neuen Plan, ohne das alte Ergebnis.
    const fresh = new FirestoreTournamentStore(dbFor(env, null), fixed(null));
    const pub = await waitFor(() => {
      const v = fresh.getPublic(tid);
      return v?.tournament.title === 'Schweizer Cup (neu)' && v.matches.length > 0 && v;
    });
    expect(pub.matches.some((x) => x.status === 'completed')).toBe(false);
    fresh.dispose();

    // Verlauf: Neustart steht drin, ältere Schritte lassen sich nicht mehr zurücknehmen.
    const history = await owner.loadHistory(tid);
    const restart = history.find((e) => e.action === 'tournament.restart')!;
    expect(restart).toBeTruthy();
    expect(undoCheck(restart, after)).toMatchObject({ ok: false });
    const oldResult = history.find((e) => e.action.startsWith('match.') && e.atISO < restart.atISO);
    if (oldResult) expect(undoCheck(oldResult, after)).toMatchObject({ ok: false });
  });

  it('Kinderfußball (keine öffentlichen Ergebnisse): Neustart und endgültiges Löschen klappen', async () => {
    const kids = { ...swissDraft('kids-restart', 20), visibility: 'kids' as const, roundsTotal: 6 };
    const tid = await owner.createTournament(kids, true);
    const d = await waitFor(() => owner.get(tid)?.rounds[0]?.status === 'published' && owner.get(tid));
    await owner.recordScore(tid, d.matches[0]!.id, 1, 1);
    await owner.setMatchStatus(tid, d.matches[0]!.id, 'completed');
    const played = await waitFor(() => owner.get(tid)?.matches.some((x) => x.status === 'completed') && owner.get(tid));
    await restartFromWizard(owner, tid, draftFromTournament(played), swissBuilder(defaultBuilder()), initialDraw(), [], true);
    await waitFor(() => {
      const x = owner.get(tid);
      return x && !!x.tournament.restartedAt && x.rounds[0]?.status === 'published' && x.matches.length > 0 && x.matches.every((m) => m.status === 'scheduled');
    });
    await owner.setArchived(tid, true);
    await waitFor(() => owner.get(tid)?.tournament.status === 'archived');
    await owner.deleteTournament(tid);
    await env.withSecurityRulesDisabled(async (ctx) => {
      expect((await getDoc(doc(ctx.firestore(), `tournaments/${tid}`))).exists()).toBe(false);
    });
  });

  it('Schweizer System: veröffentlichtes Spiel früher/später und auf ein anderes Feld verschieben', async () => {
    const tid = 'swiss-restart';
    const d = owner.get(tid)!;
    const [a, b] = d.matches.filter((m) => m.status === 'scheduled').sort((x, y) => x.startISO!.localeCompare(y.startISO!) || x.fieldId!.localeCompare(y.fieldId!));
    await owner.swapMatches(tid, a!.id, b!.id);
    const swapped = await waitFor(() => owner.get(tid)!.matches.find((m) => m.id === a!.id)!.fieldId === b!.fieldId && owner.get(tid));
    expect(swapped.matches.find((m) => m.id === b!.id)!.fieldId).toBe(a!.fieldId);
    const later = new Date(Date.parse(a!.startISO!) + 60 * 60000).toISOString();
    await owner.moveMatch(tid, a!.id, { startISO: later, fieldId: a!.fieldId! });
    await waitFor(() => owner.get(tid)!.matches.find((m) => m.id === a!.id)!.startISO === later);
    const viewer = new FirestoreTournamentStore(dbFor(env, null), fixed(null));
    await waitFor(() => viewer.getPublic(tid)?.matches.find((m) => m.id === a!.id)?.startISO === later);
    viewer.dispose();
  });

  it('Baukasten: angefangenes Gruppenturnier als Entwurf neu starten, mit anderen Gruppen', async () => {
    const tpl = FORMAT_TEMPLATES.find((t) => t.teamCount === 8) ?? FORMAT_TEMPLATES[0]!;
    const builder = fromFormat(tpl.build(), tpl.id);
    const draft = swissDraft('gruppen-restart', tpl.teamCount);
    const teamIds = draft.teams.map((t) => t.id);
    const draw: DrawState = { mode: 'random', seed: 3, pots: {}, manual: null };
    const groups = currentGroups(draw, teamIds, { groupCount: builder.groupCount, groupSizes: prelimSizes(builder, tpl.teamCount) });
    const tid = await createFormatTournament(owner, draft, builder, draw, groups, true);
    const d = await waitFor(() => (owner.get(tid)?.matches.length ?? 0) > 0 && owner.get(tid));
    const first = d.matches.find((m) => m.teamAId && m.teamBId)!;
    await owner.recordScore(tid, first.id, 1, 0);
    await owner.setMatchStatus(tid, first.id, 'completed');
    const played = await waitFor(() => owner.get(tid)?.matches.some((m) => m.status === 'completed') && owner.get(tid));
    const count = played.matches.length;

    const again = draftFromTournament(played);
    const draw2: DrawState = { mode: 'random', seed: 99, pots: {}, manual: null };
    const ids = again.teams.map((t) => t.id);
    const groups2 = currentGroups(draw2, ids, { groupCount: builder.groupCount, groupSizes: prelimSizes(builder, tpl.teamCount) });
    await restartFromWizard(owner, tid, again, fromFormat(played.tournament.format!), draw2, groups2, false);

    const after = await waitFor(() => {
      const x = owner.get(tid);
      return x && !!x.tournament.restartedAt && x.matches.length === count && x.matches.every((m) => m.status === 'scheduled') && x;
    });
    expect(after.tournament.status).toBe('draft');
    expect(after.groupDraws![0]!.groups).toEqual(groups2);
    // Entwurf: Zuschauer sehen nichts mehr.
    await waitFor(() => !guest.getPublic(tid));
  });
});

describe('Archivierte Turniere endgültig löschen', () => {
  it('Helfer und nicht archivierte Turniere: abgelehnt', async () => {
    const tid = 'gruppen-restart';
    await forceSet(env, `tournaments/${tid}/roleGrants/${HELPER.uid}`, {
      uid: HELPER.uid,
      tournamentId: tid,
      role: 'results_helper',
      createdBy: OWNER.uid,
    });
    await assertFails(deleteDoc(doc(dbFor(env, OWNER), `tournaments/${tid}`)));
    await expect(owner.deleteTournament(tid)).rejects.toThrow(/archiviert/);
    await owner.setArchived(tid, true);
    await waitFor(() => owner.get(tid)?.tournament.status === 'archived');
    await assertFails(deleteDoc(doc(dbFor(env, HELPER), `tournaments/${tid}`)));
  });

  it('löscht das archivierte Turnier mit allem, was dazugehört', async () => {
    const tid = 'gruppen-restart';
    await owner.deleteTournament(tid);
    await waitFor(() => !owner.getAll().some((x) => x.tournament.id === tid));
    await env.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      expect((await getDoc(doc(db, `tournaments/${tid}`))).exists()).toBe(false);
      expect((await getDoc(doc(db, `publicTournaments/${tid}`))).exists()).toBe(false);
      expect((await getDoc(doc(db, `users/${OWNER.uid}/tournamentRefs/${tid}`))).exists()).toBe(false);
      for (const sub of ['matches', 'teams', 'audit', 'roleGrants', 'stages', 'fields']) {
        expect((await getDocs(collection(db as never, `tournaments/${tid}/${sub}`))).size).toBe(0);
      }
    });
    // Das andere Turnier bleibt.
    expect(owner.get('swiss-restart')).toBeTruthy();
  });
});

describe('Vorab ausgeloste Runden', () => {
  it('Neustart mit 3 Losrunden: alle drei Runden stehen sofort fest, auch für Zuschauer', async () => {
    const tid = await owner.createTournament(swissDraft('swiss-predraw', 8), false);
    const d = await waitFor(() => owner.get(tid));
    const draft = draftFromTournament(d);
    draft.roundsTotal = 5;
    draft.preDrawRounds = 3;
    draft.visibility = 'kids';
    await restartFromWizard(owner, tid, draft, swissBuilder(defaultBuilder()), initialDraw(), [], true);

    const after = await waitFor(() => {
      const x = owner.get(tid);
      return x && x.rounds.length === 3 && x.rounds.every((r) => r.status === 'published') && x.matches.length === 12 && x.tournament.status === 'published' && x;
    });
    expect(after.tournament.currentRound).toBe(1);
    const keys = after.matches.map((m) => [m.teamAId, m.teamBId].sort().join('|'));
    expect(new Set(keys).size).toBe(12);

    const fresh = new FirestoreTournamentStore(dbFor(env, null), fixed(null));
    const pub = await waitFor(() => {
      const v = fresh.getPublic(tid);
      return v && v.rounds.length === 3 && v.matches.length === 12 && v;
    });
    expect(pub.tournament.currentRound).toBe(1);
    fresh.dispose();

    // Runde 1 fertig und abgeschlossen: es geht direkt mit Runde 2 weiter.
    for (const m of after.matches.filter((x) => x.roundNumber === 1)) await owner.setMatchStatus(tid, m.id, 'completed');
    await waitFor(() => owner.get(tid)?.matches.filter((x) => x.roundNumber === 1).every((x) => x.status === 'completed'));
    await owner.closeCurrentRound(tid);
    const t2 = await waitFor(() => owner.get(tid)?.tournament.currentRound === 2 && owner.get(tid));
    expect(t2.rounds.find((r) => r.number === 1)?.status).toBe('closed');
  });
});
