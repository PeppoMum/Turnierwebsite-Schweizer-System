// Turnier zurücksetzen („Bearbeiten und neu starten“) und archivierte Turniere endgültig löschen.
// Beides löscht viele Dokumente; Firestore kennt kein kaskadierendes Löschen, deshalb hier in Paketen.
import {
  deleteField,
  doc,
  getDoc,
  getDocs,
  runTransaction,
  serverTimestamp,
  writeBatch,
  type CollectionReference,
  type DocumentReference,
  type Firestore,
  type UpdateData,
} from 'firebase/firestore';
import { clean, writeAudit, type Actor } from './audit';
import { DataError, notFound, toDataError } from './errors';
import type { FieldDoc, SponsorDoc, TeamDoc, TournamentDoc } from './model';
import { paths } from './paths';

const CHUNK = 400;

/** Abgelehnt trotz Turnierleitung: dann fehlen fast sicher die neuen Schutzregeln in Firebase. */
function explain(err: unknown, what: string): DataError {
  const e = toDataError(err);
  if (e.code !== 'permission_denied') return e;
  return new DataError(
    'permission_denied',
    `Firebase hat das ${what} abgelehnt. Meist fehlen dann noch die neuen Schutzregeln: Bitte den Text aus „schutzregeln-neustart-loeschen.txt“ in Firebase unter Firestore > Regeln einfügen und veröffentlichen, dann noch einmal versuchen.`,
    { cause: err },
  );
}

async function refsOf(cols: Array<CollectionReference<unknown>>): Promise<Array<DocumentReference<unknown>>> {
  const snaps = await Promise.all(cols.map((c) => getDocs(c)));
  return snaps.flatMap((s) => s.docs.map((d) => d.ref));
}

/** Öffentliche Ergebnisse zu allen Spielen, ohne sie lesen zu müssen (Löschen eines fehlenden Dokuments ist erlaubt). */
async function resultRefs(db: Firestore, tid: string): Promise<Array<DocumentReference<unknown>>> {
  const [matches, pubMatches] = await Promise.all([getDocs(paths.matches(db, tid)), getDocs(paths.publicMatches(db, tid))]);
  const ids = new Set([...matches.docs.map((d) => d.id), ...pubMatches.docs.map((d) => d.id)]);
  return [...ids].map((id) => paths.publicResult(db, tid, id) as DocumentReference<unknown>);
}

async function deleteRefs(db: Firestore, refs: ReadonlyArray<DocumentReference<unknown>>): Promise<void> {
  for (let i = 0; i < refs.length; i += CHUNK) {
    const batch = writeBatch(db);
    for (const r of refs.slice(i, i + CHUNK)) batch.delete(r);
    await batch.commit();
  }
}

/** Alles, was beim Spielen entsteht: Runden, Spiele, Ergebnisse, Freilose, Gruppen, Lose, Schiri-Einteilung. */
function playCollections(db: Firestore, tid: string): Array<CollectionReference<unknown>> {
  return [
    paths.matches(db, tid),
    paths.rounds(db, tid),
    paths.byes(db, tid),
    paths.stages(db, tid),
    paths.refereeing(db, tid),
    paths.publicMatches(db, tid),
    // publicResults nicht auflisten: im Kindermodus dürfen auch Mitglieder sie nicht lesen (die Regeln
    // lehnen dann die ganze Abfrage ab). Sie werden über die Spiel-IDs gelöscht, siehe resultRefs.
    paths.publicRounds(db, tid),
    paths.publicStages(db, tid),
  ] as Array<CollectionReference<unknown>>;
}

export interface RestartInput {
  teams: Array<{ id: string } & TeamDoc>;
  fields: Array<{ id: string } & FieldDoc>;
  sponsors: Array<{ id: string } & SponsorDoc>;
  removedTeamIds: string[];
  removedFieldIds: string[];
  removedSponsorIds: string[];
  /** Neue Konfiguration; `undefined`-Werte werden gelöscht. */
  config: Partial<Omit<TournamentDoc, 'ownerUid' | 'revision' | 'resultsRevision' | 'createdAt' | 'updatedAt'>>;
  audit: { before: Record<string, unknown>; after: Record<string, unknown> };
}

/**
 * Turnier an Ort und Stelle zurücksetzen: Spiel-Daten löschen, Mannschaften/Felder/Sponsoren ersetzen,
 * Konfiguration neu setzen, Status Entwurf. Helfer, Schiris, Links und Verlauf bleiben.
 */
export async function restartTournamentData(db: Firestore, actor: Actor, tid: string, input: RestartInput): Promise<void> {
  try {
    const results = await resultRefs(db, tid);
    const play = await refsOf(playCollections(db, tid));
    await deleteRefs(db, [...results, ...play, paths.publicStandings(db, tid) as DocumentReference<unknown>]);

    const batch = writeBatch(db);
    for (const id of input.removedTeamIds) batch.delete(paths.team(db, tid, id));
    for (const id of input.removedFieldIds) batch.delete(doc(paths.fields(db, tid), id));
    for (const id of input.removedSponsorIds) batch.delete(doc(paths.sponsors(db, tid), id));
    for (const { id, ...t } of input.teams) batch.set(paths.team(db, tid, id), clean(t) as TeamDoc);
    for (const { id, ...f } of input.fields) batch.set(doc(paths.fields(db, tid), id), clean(f) as FieldDoc);
    for (const { id, ...s } of input.sponsors) batch.set(doc(paths.sponsors(db, tid), id), clean(s) as SponsorDoc);
    await batch.commit();

    await runTransaction(db, async (tx) => {
      const ref = paths.tournament(db, tid);
      const snap = await tx.get(ref);
      if (!snap.exists()) throw notFound('Das Turnier');
      const current = snap.data();
      const update: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(input.config)) update[k] = v === undefined ? deleteField() : clean(v);
      writeAudit(db, tx, tid, actor, {
        action: 'tournament.restart',
        targetType: 'tournament',
        targetId: tid,
        before: input.audit.before,
        after: input.audit.after,
      });
      tx.update(ref, {
        ...update,
        status: 'draft',
        currentRound: 0,
        publishedAt: deleteField(),
        finishedAt: deleteField(),
        restartedAt: serverTimestamp(),
        revision: current.revision + 1,
        resultsRevision: current.resultsRevision + 1,
        updatedAt: serverTimestamp(),
      } as UpdateData<TournamentDoc>);
    });
  } catch (err) {
    throw explain(err, 'Neu starten');
  }
}

/**
 * Archiviertes Turnier endgültig löschen, mit allem, was dazugehört. Nicht rückgängig zu machen.
 * Die Schutzregeln lassen das nur für die Turnierleitung und nur bei archivierten Turnieren zu.
 */
export async function deleteTournamentData(db: Firestore, actor: Actor, tid: string): Promise<void> {
  try {
    const t = await getDocs(paths.roleGrants(db, tid));
    const tRef = paths.tournament(db, tid);
    const snap = await getDoc(tRef);
    if (!snap.exists()) throw notFound('Das Turnier');
    const data = snap.data();
    if (data.status !== 'archived') throw new DataError('invalid_state', 'Nur archivierte Turniere lassen sich löschen.');
    if (data.ownerUid !== actor.uid) throw new DataError('permission_denied', 'Nur die Turnierleitung kann das Turnier löschen.');

    const results = await resultRefs(db, tid);
    const sub = await refsOf([
      ...playCollections(db, tid),
      paths.teams(db, tid),
      paths.fields(db, tid),
      paths.sponsors(db, tid),
      paths.invitations(db, tid),
      paths.assets(db, tid),
      paths.referees(db, tid),
      paths.publicAssets(db, tid),
    ] as Array<CollectionReference<unknown>>);
    const otherGrants = t.docs.filter((g) => g.id !== actor.uid).map((g) => g.ref as DocumentReference<unknown>);
    await deleteRefs(db, [...results, ...sub, ...otherGrants, paths.publicStandings(db, tid) as DocumentReference<unknown>]);
    // Öffentliche Seite: nach den Unterlisten, sonst sähen Zuschauer kurz Reste.
    await deleteRefs(db, [paths.publicTournament(db, tid) as DocumentReference<unknown>]);
    // Verlauf zuletzt vor dem Turnier selbst (die Regeln erlauben das nur bei archivierten Turnieren).
    await deleteRefs(db, await refsOf([paths.audit(db, tid)] as Array<CollectionReference<unknown>>));

    const batch = writeBatch(db);
    batch.delete(tRef);
    batch.delete(paths.roleGrant(db, tid, actor.uid));
    batch.delete(paths.tournamentRef(db, actor.uid, tid));
    await batch.commit();
  } catch (err) {
    throw explain(err, 'Löschen');
  }
}
