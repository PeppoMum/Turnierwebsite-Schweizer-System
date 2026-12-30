// Datenhaltung in Firestore hinter der Schnittstelle TournamentService (Gegenstück zu mockStore.ts).
// Lesen: onSnapshot-Abos füllen einen Zwischenspeicher, aus dem get/getAll/getPublic stabile
// Objekte liefern. Schreiben: über die Datenschicht in src/data (Transaktionen, Revision, Audit,
// öffentliche Projektion). Gäste lesen ausschließlich die öffentliche Projektion.
import type { Firestore } from 'firebase/firestore';
import { deleteField, doc, getDoc, getDocFromServer, writeBatch } from 'firebase/firestore';
import type { Bye, Field, Match, Round, Sponsor, Team, TieBreaker } from '../../domain';
import { zonedLocalToISO, type MatchPlacement } from '../../domain/schedule';
import {
  DataError,
  closeRound,
  commitMatchChanges,
  createTournament,
  diffMatches,
  deleteAsset,
  loadAudit,
  markMatchNotPlayed,
  newMatchId,
  reshapeTournamentData,
  publishStandings,
  paths,
  deleteTournamentData,
  restartTournamentData,
  publishRound as publishRoundData,
  recordResult,
  recordWalkover as recordWalkoverData,
  reopenMatchForCorrection,
  reopenRound,
  resetMatchToScheduled,
  restoreMatchState,
  restoreTeam as restoreTeamData,
  roundIdFor,
  saveAsset,
  saveRoundPreview,
  saveStageDraw,
  saveStageLot,
  setMatchLive,
  setTournamentStatus,
  setVisibility as setVisibilityData,
  shiftFutureMatches as shiftFutureMatchesData,
  subscribeByes,
  subscribeFields,
  subscribeMatches,
  subscribeMyTournamentRefs,
  subscribePublicMatches,
  subscribePublicResults,
  subscribePublicRounds,
  subscribePublicStages,
  subscribePublicStandings,
  subscribePublicTournament,
  subscribeQuery,
  subscribeReferees,
  subscribeRefereeing,
  subscribeRounds,
  subscribeSponsors,
  subscribeStages,
  subscribeTeams,
  subscribeTournament,
  syncPublicTournament,
  teamIdLists,
  toMatch,
  newOpenHelperLinkId,
  deleteReferee,
  saveRefereeName,
  setRefereeAssignments,
  setRefereeReport,
  undoField,
  updateTournamentConfig,
  withdrawTeam as withdrawTeamData,
  writeAudit,
  type ActorSource,
  type AssetDoc,
  type AssetKind,
  type AssetMimeType,
  type MatchDoc,
  type MatchWriteOptions,
  type PreparedAsset,
  type TournamentConfigPatch,
  type PublicMatchDoc,
  type PublicResultDoc,
  type PublicRoundDoc,
  type PublicStageDoc,
  type PublicStandingsDoc,
  type PublicTournamentDoc,
  type RefereeDoc,
  type RefereeingDoc,
  type StageDoc,
  type Unsubscribe,
  type WithId,
} from '../../data';
import { iso } from '../../data/mappers';
import { assertDetails, checkedTeamName, movedStartISO, nextTeamId } from './details';
import { undoCheck } from './undo';
import { restartLosses, restartedData } from './restart';
import { acceptStep, checkedRefereeName, checkedReport } from './referees';
import { computeStandings, previewNextRound } from './logic';
import { followingDrawRounds, planRound, type PlannedRound, type RoundSlot } from './roundEdit';
import type { TournamentService } from './service';
import {
  applyLayoutSnap,
  applyStagePlan,
  applyReshapeState,
  reshapeAuditRecord,
  reshapeSnapshot,
  type ReshapeState,
  assertFormat,
  assertPlayable,
  checkFinishWithoutDecider,
  checkGroupDraw,
  checkKnockoutResult,
  checkWalkover,
  fillSlotsIn,
  moveMatchIn,
  placeMatchesIn,
  scoreEditDecision,
  swapMatchesIn,
  swapSidesIn,
  withdrawQualifiedIn,
  type LayoutSnap,
} from './stages';
import type {
  GroupDraw,
  HistoryEntry,
  KnockoutResult,
  LotDecision,
  MatchMove,
  MatchSide,
  PairingPreview,
  PlannedStageMatch,
  PublicTournamentView,
  RefereeReport,
  Refereeing,
  ReshapeChange,
  SlotFill,
  TeamEdit,
  TournamentData,
  TournamentDetails,
  WithdrawalChoice,
  WizardDraft,
} from './types';

type Loaded<T> = { value: T; loaded: boolean };
const empty = <T>(value: T): Loaded<T> => ({ value, loaded: false });

interface PrivateEntry {
  tournament: Loaded<(TournamentData['tournament'] & { resultsRevision: number }) | null>;
  teams: Loaded<Team[]>;
  fields: Loaded<Field[]>;
  sponsors: Loaded<Sponsor[]>;
  rounds: Loaded<Round[]>;
  matches: Loaded<Match[]>;
  byes: Loaded<Bye[]>;
  assets: Loaded<Record<string, string>>;
  /** Baukasten: Gruppeneinteilung und Lose je Abschnitt. */
  stages: Loaded<WithId<StageDoc>[]>;
  /** Schiris und Einteilung (nur Turnierleitung, Helfer und Schiris lesen das). */
  referees: Loaded<WithId<RefereeDoc>[]>;
  refereeing: Loaded<WithId<RefereeingDoc>[]>;
  unsubs: Unsubscribe[];
  snapshot?: TournamentData;
  dirty: boolean;
  /** Zeitpunkt eines Lesefehlers (z. B. Rolle noch nicht angelegt); danach neuer Versuch. */
  failedAt?: number;
}

const RETRY_MS = 3000;

interface PublicEntry {
  doc: Loaded<PublicTournamentDoc | null>;
  rounds: Loaded<WithId<PublicRoundDoc>[]>;
  matches: Loaded<WithId<PublicMatchDoc>[]>;
  results: Loaded<WithId<PublicResultDoc>[]>;
  standings: Loaded<PublicStandingsDoc | null>;
  assets: Loaded<Record<string, string>>;
  stages: Loaded<WithId<PublicStageDoc>[]>;
  unsubs: Unsubscribe[];
  /** Abos, die vom Sichtbarkeitsmodus abhängen (Ergebnisse, Tabelle). */
  modeUnsubs: Unsubscribe[];
  mode?: PublicTournamentDoc['visibility'];
  view?: PublicTournamentView;
  dirty: boolean;
}

/** Ortszeit des Turniers als Zeitpunkt (wie im mockStore). */
/** Wird das Bild noch von etwas anderem als der Mannschaft `exceptTeamId` benutzt? */
function assetInUse(d: TournamentData, assetId: string, exceptTeamId: string): boolean {
  const t = d.tournament;
  return (
    t.organizerAssetId === assetId ||
    t.eventAssetId === assetId ||
    d.sponsors.some((s) => s.assetId === assetId) ||
    d.teams.some((tm) => tm.id !== exceptTeamId && tm.logoAssetId === assetId)
  );
}

function localStartISO(localDate: string, time: string, timeZone: string): string {
  return zonedLocalToISO(localDate, time || '09:00', timeZone);
}

/** Uhrzeit HH:MM eines Zeitpunkts in der Zeitzone des Turniers. */
function localTime(isoValue: string, timeZone: string): string {
  return new Intl.DateTimeFormat('de-DE', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(
    new Date(isoValue),
  );
}

const DATA_URL_TYPE = /^data:(image\/(?:png|jpeg|webp));base64,/;

/** Data-URL aus der Bildauswahl in ein speicherbares Asset umwandeln. */
async function toPreparedAsset(dataUrl: string): Promise<PreparedAsset> {
  const match = DATA_URL_TYPE.exec(dataUrl);
  if (!match) {
    throw new DataError('invalid_input', 'Dieses Bildformat kann nicht gespeichert werden. Nimm bitte PNG, JPG oder WebP.');
  }
  let width = 256;
  let height = 256;
  try {
    const bitmap = await createImageBitmap(await (await fetch(dataUrl)).blob());
    width = bitmap.width;
    height = bitmap.height;
    bitmap.close();
  } catch {
    // Ohne Bild-API (z. B. in Tests) gilt die Standardgröße der Bildauswahl.
  }
  return { dataUrl, mimeType: match[1] as AssetMimeType, width, height };
}

/** Gruppeneinteilung und Lose aus den Abschnitts-Dokumenten. */
function stageData(stages: WithId<StageDoc>[]): Pick<TournamentData, 'groupDraws' | 'lots'> {
  const groupDraws: GroupDraw[] = stages
    .filter((s) => s.groups && s.groups.length > 0)
    .map((s) => ({
      stageId: s.stageId ?? s.id,
      groups: teamIdLists(s.groups),
      mode: s.mode ?? 'manual',
      ...(s.pots ? { pots: teamIdLists(s.pots) } : {}),
      ...(s.seed != null ? { seed: s.seed } : {}),
      updatedAt: iso(s.updatedAt) ?? '',
    }));
  const lots: LotDecision[] = stages.flatMap((s) =>
    (s.lots ?? []).map((l) => ({
      id: l.id,
      stageId: s.stageId ?? s.id,
      ...(l.groupIndex != null ? { groupIndex: l.groupIndex } : {}),
      ...(l.place != null ? { place: l.place } : {}),
      order: [...l.order],
      atISO: l.atISO,
    })),
  );
  return { groupDraws, lots };
}

function refereeData(referees: WithId<RefereeDoc>[], entries: WithId<RefereeingDoc>[]): Pick<TournamentData, 'referees' | 'refereeing'> {
  if (referees.length === 0 && entries.length === 0) return {};
  return {
    referees: referees
      .map((r) => ({ id: r.id, name: r.name, joinedAt: iso(r.joinedAt) ?? '' }))
      .sort((a, b) => a.joinedAt.localeCompare(b.joinedAt) || a.name.localeCompare(b.name)),
    refereeing: entries.map((e): Refereeing => {
      const r = e.report;
      return {
        matchId: e.id,
        ...(e.refereeId ? { refereeId: e.refereeId } : {}),
        ...(r
          ? {
              report: {
                refereeId: r.refereeId,
                goalsA: r.goalsA,
                goalsB: r.goalsB,
                ...(r.decidedBy ? { decidedBy: r.decidedBy } : {}),
                ...(r.penaltiesA != null ? { penaltiesA: r.penaltiesA } : {}),
                ...(r.penaltiesB != null ? { penaltiesB: r.penaltiesB } : {}),
                atISO: iso(r.at) ?? '',
              },
            }
          : {}),
      };
    }),
  };
}

export class FirestoreTournamentStore implements TournamentService {
  private listeners = new Set<() => void>();
  private priv = new Map<string, PrivateEntry>();
  private pub = new Map<string, PublicEntry>();
  private refIds: string[] = [];
  private refsLoaded = false;
  private refsUnsub?: Unsubscribe;
  private all: TournamentData[] = [];
  private allDirty = true;
  private uid: string | null = null;
  /** Gerade endgültig gelöschte Turniere: nicht wieder abonnieren. */
  private gone = new Set<string>();

  constructor(
    private db: Firestore,
    private actors: ActorSource,
    private onError: (error: DataError) => void = (e) => console.error(e),
  ) {
    const initial = actors.current();
    this.uid = initial?.uid ?? null;
    // Anonyme Helfer (Helferlink ohne Anmeldung) haben keine Turnierliste.
    if (initial && !initial.anonymous) this.watchRefs();
    actors.onChange((actor) => {
      if ((actor?.uid ?? null) === this.uid) return;
      this.uid = actor?.uid ?? null;
      this.resetPrivate();
      if (actor && !actor.anonymous) this.watchRefs();
      this.emit();
    });
  }

  // ---------- Lesen ----------

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getAll = (): TournamentData[] => {
    if (this.allDirty) {
      this.all = this.refIds
        .filter((id) => !this.gone.has(id))
        .map((id) => this.snapshotOf(id))
        .filter((d): d is TournamentData => !!d)
        .sort((a, b) => b.tournament.createdAt.localeCompare(a.tournament.createdAt));
      this.allDirty = false;
    }
    return this.all;
  };

  get = (id: string): TournamentData | undefined => {
    if (!this.uid || this.gone.has(id)) return undefined;
    this.watchPrivate(id);
    return this.snapshotOf(id);
  };

  isLoading = (id?: string): boolean => {
    if (id === undefined) return !!this.uid && (!this.refsLoaded || this.refIds.some((r) => !this.isPrivateLoaded(r)));
    const p = this.priv.get(id);
    if (p) return !this.isPrivateLoaded(id);
    const q = this.pub.get(id);
    return q ? !this.isPublicLoaded(q) : true;
  };

  getPublic = (id: string): PublicTournamentView | undefined => {
    const entry = this.watchPublic(id);
    if (!this.isPublicLoaded(entry) || !entry.doc.value) return undefined;
    if (entry.dirty || !entry.view) {
      entry.view = this.buildPublicView(id, entry);
      entry.dirty = false;
    }
    return entry.view;
  };

  private emit(): void {
    this.allDirty = true;
    this.listeners.forEach((l) => l());
  }

  private reportError = (error: DataError) => this.onError(error);

  private watchRefs(): void {
    this.refsUnsub?.();
    this.refsLoaded = false;
    this.refsUnsub = subscribeMyTournamentRefs(
      this.db,
      this.uid!,
      (refs, meta) => {
        this.refIds = refs.map((r) => r.id);
        this.refsLoaded = true;
        // Eigene, noch nicht bestätigte Referenzen erst abonnieren, wenn der Server sie hat –
        // sonst lehnen die Regeln das Lesen ab, weil die Rolle dort noch fehlt.
        if (!meta.hasPendingWrites) for (const id of this.refIds) if (!this.gone.has(id)) this.watchPrivate(id);
        this.emit();
      },
      this.reportError,
    );
  }

  private resetPrivate(): void {
    this.refsUnsub?.();
    this.refsUnsub = undefined;
    for (const e of this.priv.values()) e.unsubs.forEach((u) => u());
    this.priv.clear();
    this.refIds = [];
    this.refsLoaded = false;
  }

  private watchPrivate(tid: string): PrivateEntry {
    const existing = this.priv.get(tid);
    if (existing && !(existing.failedAt && Date.now() - existing.failedAt > RETRY_MS)) return existing;
    existing?.unsubs.forEach((u) => u());
    const entry: PrivateEntry = {
      tournament: empty(null),
      teams: empty([]),
      fields: empty([]),
      sponsors: empty([]),
      rounds: empty([]),
      matches: empty([]),
      byes: empty([]),
      assets: empty({}),
      stages: empty([]),
      referees: empty([]),
      refereeing: empty([]),
      unsubs: [],
      dirty: true,
    };
    this.priv.set(tid, entry);
    const set =
      <K extends 'tournament' | 'teams' | 'fields' | 'sponsors' | 'rounds' | 'matches' | 'byes' | 'assets' | 'stages' | 'referees' | 'refereeing'>(key: K) =>
      (value: PrivateEntry[K]['value']) => {
        entry[key] = { value, loaded: true } as PrivateEntry[K];
        entry.dirty = true;
        this.emit();
      };
    const fail = (err: DataError) => {
      if (!entry.failedAt) this.reportError(err);
      entry.failedAt = Date.now();
    };
    const db = this.db;
    entry.unsubs.push(
      subscribeTournament(db, tid, set('tournament'), fail),
      subscribeTeams(db, tid, (teams) => set('teams')(teams as Team[]), fail),
      subscribeFields(db, tid, (fields) => set('fields')(fields as Field[]), fail),
      subscribeSponsors(db, tid, (sponsors) => set('sponsors')(sponsors as Sponsor[]), fail),
      subscribeRounds(db, tid, (rounds) => set('rounds')(rounds), fail),
      subscribeMatches(db, tid, set('matches'), fail),
      subscribeByes(db, tid, (byes) => set('byes')(byes as Bye[]), fail),
      subscribeQuery(
        paths.assets(db, tid),
        (assets: WithId<AssetDoc>[]) => set('assets')(Object.fromEntries(assets.map((a) => [a.id, a.dataUrl]))),
        fail,
      ),
      // Ältere Schutzregeln kennen die Abschnitte noch nicht: dann einfach keine (Schweizer System läuft weiter).
      subscribeStages(db, tid, set('stages'), () => set('stages')([])),
      // Ebenso Schiris: ältere Schutzregeln kennen sie nicht, dann eben keine.
      subscribeReferees(db, tid, set('referees'), () => set('referees')([])),
      subscribeRefereeing(db, tid, set('refereeing'), () => set('refereeing')([])),
    );
    return entry;
  }

  private isPrivateLoaded(tid: string): boolean {
    const e = this.priv.get(tid);
    if (!e) return false;
    return [e.tournament, e.teams, e.fields, e.sponsors, e.rounds, e.matches, e.byes, e.assets, e.stages, e.referees, e.refereeing].every((x) => x.loaded);
  }

  private snapshotOf(tid: string): TournamentData | undefined {
    const e = this.priv.get(tid);
    if (!e || !this.isPrivateLoaded(tid) || !e.tournament.value) return undefined;
    if (e.dirty || !e.snapshot) {
      const { resultsRevision: _r, ...tournament } = e.tournament.value;
      void _r;
      e.snapshot = {
        tournament,
        teams: e.teams.value,
        fields: e.fields.value,
        sponsors: e.sponsors.value,
        rounds: e.rounds.value,
        matches: e.matches.value,
        byes: e.byes.value,
        assets: e.assets.value,
        ...(tournament.format ? stageData(e.stages.value) : {}),
        ...refereeData(e.referees.value, e.refereeing.value),
      };
      e.dirty = false;
    }
    return e.snapshot;
  }

  private watchPublic(tid: string): PublicEntry {
    const existing = this.pub.get(tid);
    if (existing) return existing;
    const entry: PublicEntry = {
      doc: empty(null),
      rounds: empty([]),
      matches: empty([]),
      results: empty([]),
      standings: empty(null),
      assets: empty({}),
      stages: empty([]),
      unsubs: [],
      modeUnsubs: [],
      dirty: true,
    };
    this.pub.set(tid, entry);
    const update = () => {
      entry.dirty = true;
      this.emit();
    };
    const db = this.db;
    entry.unsubs.push(
      subscribePublicTournament(
        db,
        tid,
        (d) => {
          entry.doc = { value: d, loaded: true };
          this.applyPublicMode(tid, entry, d?.visibility);
          update();
        },
        (err) => {
          // Nicht (mehr) öffentlich: wie „nicht vorhanden“ behandeln.
          entry.doc = { value: null, loaded: true };
          if (err.code !== 'permission_denied') this.reportError(err);
          update();
        },
      ),
      subscribePublicRounds(db, tid, (r) => ((entry.rounds = { value: r, loaded: true }), update()), () => {
        entry.rounds = { value: [], loaded: true };
        update();
      }),
      subscribePublicMatches(db, tid, (m) => ((entry.matches = { value: m, loaded: true }), update()), () => {
        entry.matches = { value: [], loaded: true };
        update();
      }),
      subscribeQuery(
        paths.publicAssets(db, tid),
        (assets: WithId<AssetDoc>[]) => {
          entry.assets = { value: Object.fromEntries(assets.map((a) => [a.id, a.dataUrl])), loaded: true };
          update();
        },
        () => {
          entry.assets = { value: {}, loaded: true };
          update();
        },
      ),
      subscribePublicStages(db, tid, (s) => ((entry.stages = { value: s, loaded: true }), update()), () => {
        entry.stages = { value: [], loaded: true };
        update();
      }),
    );
    return entry;
  }

  /** Ergebnis- und Tabellen-Abos nur, wenn der Modus sie erlaubt (sonst lehnen die Regeln ab). */
  private applyPublicMode(tid: string, entry: PublicEntry, mode: PublicEntry['mode']): void {
    if (mode === entry.mode) return;
    entry.mode = mode;
    entry.modeUnsubs.forEach((u) => u());
    entry.modeUnsubs = [];
    entry.results = { value: [], loaded: mode !== 'full' && mode !== 'no_standings' };
    entry.standings = { value: null, loaded: mode !== 'full' };
    const update = () => {
      entry.dirty = true;
      this.emit();
    };
    if (mode === 'full' || mode === 'no_standings') {
      entry.modeUnsubs.push(
        subscribePublicResults(this.db, tid, (r) => ((entry.results = { value: r, loaded: true }), update()), () => {
          entry.results = { value: [], loaded: true };
          update();
        }),
      );
    }
    if (mode === 'full') {
      entry.modeUnsubs.push(
        subscribePublicStandings(this.db, tid, (s) => ((entry.standings = { value: s, loaded: true }), update()), () => {
          entry.standings = { value: null, loaded: true };
          update();
        }),
      );
    }
  }

  private isPublicLoaded(e: PublicEntry): boolean {
    if (!e.doc.loaded) return false;
    if (!e.doc.value) return true;
    return [e.rounds, e.matches, e.results, e.standings, e.assets, e.stages].every((x) => x.loaded);
  }

  private buildPublicView(tid: string, e: PublicEntry): PublicTournamentView {
    const d = e.doc.value!;
    const logo = (id: string | null) => (id ? e.assets.value[id] : undefined);
    const showScores = d.visibility !== 'kids';
    const results = new Map(e.results.value.map((r) => [r.matchId, r]));
    return {
      tournament: {
        id: tid,
        title: d.title,
        organizerName: d.organizerName,
        venue: d.venue ?? undefined,
        localDate: d.localDate,
        timeZone: d.timeZone,
        status: d.status,
        visibility: d.visibility,
        roundsTotal: d.roundsTotal,
        currentRound: d.currentRound,
      },
      organizerLogo: logo(d.organizerAssetId),
      eventLogo: logo(d.eventAssetId),
      teams: d.teams.map((t) => ({ id: t.id, name: t.name, status: t.status, logo: logo(t.logoAssetId) })),
      fields: d.fields.map((f) => ({ id: f.id, name: f.name, order: f.order })),
      sponsors: d.sponsors.map((s) => ({ id: s.id, name: s.name, url: s.url ?? undefined, logo: logo(s.assetId) })),
      rounds: e.rounds.value.map((r) => ({ number: r.number, plannedStartISO: r.plannedStartISO, status: r.status })),
      matches: e.matches.value.map((m) => {
        const r = showScores ? results.get(m.matchId) : undefined;
        const withScore = r && (m.status === 'completed' || m.status === 'live') && r.goalsA !== null && r.goalsB !== null;
        const stage = m.stageId
          ? {
              stageId: m.stageId,
              ...(m.groupIndex != null ? { groupIndex: m.groupIndex } : {}),
              ...(m.matchKey ? { matchKey: m.matchKey } : {}),
              ...(m.slotA ? { slotA: m.slotA } : {}),
              ...(m.slotB ? { slotB: m.slotB } : {}),
              ...(m.penaltyOnly ? { penaltyOnly: true } : {}),
              ...(m.decidedBy ? { decidedBy: m.decidedBy } : {}),
              ...(m.walkoverWinner ? { walkoverWinner: m.walkoverWinner } : {}),
              ...(r && r.penaltiesA != null && r.penaltiesB != null ? { penaltiesA: r.penaltiesA, penaltiesB: r.penaltiesB } : {}),
            }
          : {};
        return {
          ...stage,
          id: m.matchId,
          roundNumber: m.roundNumber,
          teamAId: m.teamAId,
          teamBId: m.teamBId,
          fieldId: m.fieldId ?? undefined,
          waveIndex: m.waveIndex ?? undefined,
          startISO: m.startISO ?? undefined,
          ...(typeof m.durationMinutes === 'number' ? { durationMinutes: m.durationMinutes } : {}),
          status: m.status,
          ...(withScore ? { goalsA: r.goalsA!, goalsB: r.goalsB! } : {}),
          ...(showScores && m.status === 'live' && !withScore ? { goalsA: 0, goalsB: 0 } : {}),
        };
      }),
      byes: e.rounds.value.flatMap((r) => (r.byeTeamIds ?? []).map((teamId) => ({ roundNumber: r.number, teamId }))),
      ...(d.visibility === 'full' && e.standings.value && !d.format ? { standings: e.standings.value.rows } : {}),
      ...(d.timing ? { timing: d.timing } : {}),
      ...(d.format
        ? {
            format: d.format,
            groupDraws: e.stages.value.map((s) => ({ stageId: s.stageId ?? s.id, groups: teamIdLists(s.groups) })),
            ...(d.visibility === 'full'
              ? {
                  lots: e.stages.value.flatMap((s) =>
                    (s.lots ?? []).map((l) => ({
                      id: l.id,
                      stageId: s.stageId ?? s.id,
                      ...(l.groupIndex != null ? { groupIndex: l.groupIndex } : {}),
                      ...(l.place != null ? { place: l.place } : {}),
                      order: [...l.order],
                      atISO: l.atISO,
                    })),
                  ),
                }
              : {}),
          }
        : {}),
      updatedAt: iso(d.updatedAt) ?? new Date().toISOString(),
    };
  }

  // ---------- Schreiben ----------

  private actor() {
    const actor = this.actors.current();
    if (!actor) {
      throw new DataError('permission_denied', 'Bitte melde dich an, um Änderungen zu speichern.');
    }
    return actor;
  }

  /** Geladene Daten oder eine verständliche Meldung, wenn sie (noch) fehlen. */
  private data(tid: string): TournamentData & { resultsRevision: number } {
    const d = this.get(tid);
    const t = this.priv.get(tid)?.tournament.value;
    if (!d || !t) {
      throw new DataError('not_found', 'Das Turnier ist noch nicht geladen. Bitte versuche es gleich noch einmal.');
    }
    return { ...d, resultsRevision: t.resultsRevision };
  }

  private match(tid: string, matchId: string): Match {
    const m = this.data(tid).matches.find((x) => x.id === matchId);
    if (!m) throw new DataError('not_found', 'Das Spiel wurde nicht gefunden.');
    return m;
  }

  /** Tabelle nach einer Spieländerung, für die öffentliche Projektion. */
  private standingsAfter(tid: string): MatchWriteOptions {
    // Baukasten: Tabellen rechnet die Zuschauerseite selbst aus Ergebnissen und Gruppen.
    if (this.priv.get(tid)?.tournament.value?.format) return {};
    return {
      standingsAfter: (updated: MatchDoc & { id: string }) => {
        const d = this.data(tid);
        const next = toMatch(updated.id, updated);
        const matches = d.matches.map((m) => (m.id === next.id ? next : m));
        return { rows: computeStandings({ ...d, matches }), throughRound: d.tournament.currentRound };
      },
    };
  }

  private standingsFor(d: TournamentData) {
    if (d.tournament.format) return undefined;
    return { rows: computeStandings(d), throughRound: d.tournament.currentRound };
  }

  /** Nach dem ersten Anpfiff: Turnier läuft (nur der Owner darf das Turnier ändern). */
  private async markRunning(tid: string): Promise<void> {
    const t = this.priv.get(tid)?.tournament.value;
    if (!t || t.status !== 'published' || t.ownerUid !== this.uid) return;
    await setTournamentStatus(this.db, this.actor(), tid, t.revision, 'running').catch(() => undefined);
  }

  async createTournament(draft: WizardDraft, publish: boolean): Promise<string> {
    if (draft.format && draft.format.stages.length === 0) {
      throw new DataError('invalid_input', 'Das Turnier braucht mindestens einen Abschnitt.');
    }
    const actor = this.actor();
    const db = this.db;
    const requested = /^[A-Za-z0-9_-]{1,64}$/.test(draft.id) ? draft.id : undefined;
    const startISO = localStartISO(draft.localDate, draft.startTime, draft.timeZone);
    const tieBreakers: TieBreaker[] = draft.tieBreakers.filter((tb) => tb !== 'buchholz' || draft.buchholzEnabled);
    const tid = await createTournament(
      db,
      actor,
      {
        title: draft.title,
        organizerName: draft.organizerName.trim(),
        venue: draft.venue.trim() || undefined,
        localDate: draft.localDate,
        timeZone: draft.timeZone,
        visibility: draft.visibility,
        roundsTotal: draft.roundsTotal,
        preDrawRounds: draft.preDrawRounds,
        pairingMode: draft.pairingMode,
        points: { win: 3, draw: 1, loss: 0 },
        ranking: { primary: 'points_per_played_match', tieBreakers },
        schedule: {
          tournamentStartISO: startISO,
          matchMinutes: draft.matchMinutes,
          turnoverMinutes: draft.turnoverMinutes,
          roundBreakMinutes: draft.roundBreakMinutes,
          optionalHardRestMinutes: draft.hardRestMinutes ?? undefined,
          evenRest: draft.restOptimization,
          allocation: draft.allocation,
        },
        fieldIds: [],
        ...(draft.format ? { format: draft.format } : {}),
      },
      { tournamentId: requested },
    );

    // Gleiches Bild (z. B. Wappen mehrerer Mannschaften eines Vereins) nur einmal speichern.
    const saved = new Map<string, Promise<string>>();
    const asset = (dataUrl: string | undefined, kind: AssetKind) => {
      if (!dataUrl) return Promise.resolve(undefined);
      let id = saved.get(dataUrl);
      if (!id) {
        id = toPreparedAsset(dataUrl).then((a) => saveAsset(db, tid, a, kind, { isPublic: true }));
        saved.set(dataUrl, id);
      }
      return id;
    };
    const now = new Date().toISOString();
    const fields: Field[] = draft.fields.map((f, i) => ({
      id: `${tid}-f${i + 1}`,
      tournamentId: tid,
      name: f.name.trim(),
      order: i,
      active: true,
    }));
    const teams: Team[] = [];
    const teamIdMap = new Map<string, string>();
    for (const [i, t] of draft.teams.filter((x) => x.name.trim()).entries()) {
      teamIdMap.set(t.id, `${tid}-t${i + 1}`);
      const logoAssetId = await asset(t.logo, 'team');
      teams.push({
        id: `${tid}-t${i + 1}`,
        tournamentId: tid,
        name: t.name.trim(),
        status: t.active ? 'active' : 'inactive',
        joinedAt: now,
        seed: i + 1,
        ...(logoAssetId ? { logoAssetId } : {}),
      });
    }
    const sponsors: Sponsor[] = [];
    for (const [i, s] of draft.sponsors.filter((x) => x.name.trim()).entries()) {
      const assetId = await asset(s.logo, 'sponsor');
      sponsors.push({
        id: `${tid}-s${i + 1}`,
        name: s.name.trim(),
        order: i,
        ...(s.url.trim() ? { url: s.url.trim() } : {}),
        ...(assetId ? { assetId } : {}),
      });
    }
    const organizerAssetId = await asset(draft.organizerLogo, 'organizer');
    const eventAssetId = await asset(draft.eventLogo, 'event');

    const batch = writeBatch(db);
    for (const { id, ...f } of fields) batch.set(doc(paths.fields(db, tid), id), f);
    for (const { id, ...t } of teams) batch.set(paths.team(db, tid, id), t);
    for (const { id, ...s } of sponsors) batch.set(doc(paths.sponsors(db, tid), id), s);
    await batch.commit();
    let revision = await updateTournamentConfig(db, actor, tid, 0, {
      fieldIds: fields.map((f) => f.id),
      ...(organizerAssetId ? { organizerAssetId } : {}),
      ...(eventAssetId ? { eventAssetId } : {}),
    });

    if (draft.format) {
      // Baukasten: keine Schweizer-System-Runde. Zuschauer sehen erst nach „Veröffentlichen“ etwas.
      await syncPublicTournament(db, tid, { isPublic: false });
      const remap = (ids: string[]) => ids.map((id) => teamIdMap.get(id) ?? id);
      for (const g of draft.groupDraws ?? []) {
        await saveStageDraw(db, actor, tid, {
          stageId: g.stageId,
          groups: g.groups.map(remap),
          mode: g.mode,
          ...(g.pots ? { pots: g.pots.map(remap) } : {}),
          ...(g.seed !== undefined ? { seed: g.seed } : {}),
        });
      }
      if (publish) {
        await setTournamentStatus(db, actor, tid, revision, 'published');
        await syncPublicTournament(db, tid, { isPublic: true });
      }
      return tid;
    }

    if (publish) {
      revision = await setTournamentStatus(db, actor, tid, revision, 'published');
      await syncPublicTournament(db, tid, { isPublic: true });
      const data: TournamentData = {
        tournament: {
          id: tid,
          ownerUid: actor.uid,
          title: draft.title.trim(),
          organizerName: draft.organizerName.trim(),
          localDate: draft.localDate,
          timeZone: draft.timeZone,
          status: 'published',
          visibility: draft.visibility,
          roundsTotal: draft.roundsTotal,
          preDrawRounds: draft.preDrawRounds,
          pairingMode: draft.pairingMode,
          points: { win: 3, draw: 1, loss: 0 },
          ranking: { primary: 'points_per_played_match', tieBreakers },
          schedule: {
            tournamentStartISO: startISO,
            matchMinutes: draft.matchMinutes,
            turnoverMinutes: draft.turnoverMinutes,
            roundBreakMinutes: draft.roundBreakMinutes,
            optionalHardRestMinutes: draft.hardRestMinutes ?? undefined,
            evenRest: draft.restOptimization,
            allocation: draft.allocation,
          },
          fieldIds: fields.map((f) => f.id),
          currentRound: 0,
          revision,
          createdAt: now,
          updatedAt: now,
        },
        teams,
        fields,
        sponsors,
        rounds: [],
        matches: [],
        byes: [],
        assets: {},
      };
      await this.publishWithFollowing(tid, { ...data, resultsRevision: 0 }, previewNextRound(data), startISO);
    } else {
      await syncPublicTournament(db, tid, { isPublic: false });
    }
    return tid;
  }

  async duplicateTournament(id: string): Promise<string> {
    const src = this.data(id);
    const t = src.tournament;
    const asset = (assetId?: string) => (assetId ? src.assets[assetId] : undefined);
    return this.createTournament(
      {
        id: '',
        title: `${t.title} (Kopie)`,
        organizerName: t.organizerName,
        venue: t.venue ?? '',
        localDate: t.localDate,
        timeZone: t.timeZone,
        organizerLogo: asset(t.organizerAssetId),
        eventLogo: asset(t.eventAssetId),
        sponsors: src.sponsors.map((s) => ({ id: s.id, name: s.name, url: s.url ?? '', logo: asset(s.assetId) })),
        teams: src.teams.map((tm) => ({
          id: tm.id,
          name: tm.name,
          active: tm.status !== 'inactive',
          logo: asset(tm.logoAssetId),
        })),
        roundsTotal: t.roundsTotal,
        preDrawRounds: t.preDrawRounds,
        pairingMode: t.pairingMode,
        tieBreakers: t.ranking.tieBreakers,
        buchholzEnabled: t.ranking.tieBreakers.includes('buchholz'),
        fields: src.fields.map((f) => ({ id: f.id, name: f.name })),
        startTime: localTime(t.schedule.tournamentStartISO, t.timeZone),
        matchMinutes: t.schedule.matchMinutes,
        turnoverMinutes: t.schedule.turnoverMinutes,
        roundBreakMinutes: t.schedule.roundBreakMinutes,
        restOptimization: t.schedule.evenRest !== false,
        hardRestMinutes: t.schedule.optionalHardRestMinutes ?? null,
        allocation: t.schedule.allocation,
        visibility: t.visibility,
        ...(t.format ? { format: t.format } : {}),
        ...(src.groupDraws
          ? { groupDraws: src.groupDraws.map((g) => ({ stageId: g.stageId, groups: g.groups, mode: g.mode, ...(g.pots ? { pots: g.pots } : {}) })) }
          : {}),
      },
      false,
    );
  }

  async restartTournament(tid: string, draft: WizardDraft): Promise<void> {
    const d = this.data(tid);
    const actor = this.actor();
    const db = this.db;
    // Bilder vorab speichern (gleiches Bild nur einmal), dann rechnet restartedData synchron.
    const urlIds = new Map<string, string>();
    for (const [id, url] of Object.entries(d.assets)) if (!urlIds.has(url)) urlIds.set(url, id);
    const want: Array<[string | undefined, AssetKind]> = [
      [draft.organizerLogo, 'organizer'],
      [draft.eventLogo, 'event'],
      ...draft.teams.map((t) => [t.logo, 'team'] as [string | undefined, AssetKind]),
      ...draft.sponsors.map((s) => [s.logo, 'sponsor'] as [string | undefined, AssetKind]),
    ];
    for (const [url, kind] of want) {
      if (!url || urlIds.has(url)) continue;
      urlIds.set(url, await saveAsset(db, tid, await toPreparedAsset(url), kind, { isPublic: true }));
    }
    const next = restartedData(d, draft, {
      assetFor: (url) => (url ? urlIds.get(url) : undefined),
      newSponsorId: () => doc(paths.sponsors(db, tid)).id,
      nowISO: new Date().toISOString(),
    });
    const nt = next.data.tournament;
    const losses = restartLosses(d);
    await restartTournamentData(db, actor, tid, {
      teams: next.data.teams.map(({ id, ...t }) => ({ id, ...t })),
      fields: next.data.fields.map(({ id, ...f }) => ({ id, ...f })),
      sponsors: next.data.sponsors.map(({ id, ...s }) => ({ id, ...s })),
      removedTeamIds: next.removedTeamIds,
      removedFieldIds: next.removedFieldIds,
      removedSponsorIds: next.removedSponsorIds,
      config: {
        title: nt.title,
        organizerName: nt.organizerName,
        venue: nt.venue,
        localDate: nt.localDate,
        timeZone: nt.timeZone,
        organizerAssetId: nt.organizerAssetId,
        eventAssetId: nt.eventAssetId,
        visibility: nt.visibility,
        roundsTotal: nt.roundsTotal,
        preDrawRounds: nt.preDrawRounds,
        pairingMode: nt.pairingMode,
        ranking: nt.ranking,
        schedule: nt.schedule,
        fieldIds: nt.fieldIds,
        format: nt.format,
      },
      audit: {
        before: { status: d.tournament.status, ...losses },
        after: { title: nt.title, teamCount: next.data.teams.filter((t) => t.status === 'active').length },
      },
    });
    for (const g of next.data.groupDraws ?? []) {
      await saveStageDraw(db, actor, tid, {
        stageId: g.stageId,
        groups: g.groups,
        mode: g.mode,
        ...(g.pots ? { pots: g.pots } : {}),
        ...(g.seed !== undefined ? { seed: g.seed } : {}),
      });
    }
    await syncPublicTournament(db, tid, { isPublic: false });
  }

  async deleteTournament(id: string): Promise<void> {
    const d = this.data(id);
    if (d.tournament.status !== 'archived') throw new DataError('invalid_state', 'Nur archivierte Turniere lassen sich löschen.');
    const actor = this.actor();
    // Vorher die Abos beenden, sonst melden sie beim Löschen fehlende Berechtigungen.
    this.gone.add(id);
    const entry = this.priv.get(id);
    entry?.unsubs.forEach((u) => u());
    this.priv.delete(id);
    this.allDirty = true;
    this.emit();
    try {
      await deleteTournamentData(this.db, actor, id);
    } catch (err) {
      this.gone.delete(id);
      this.allDirty = true;
      this.emit();
      throw err;
    }
  }

  async setArchived(id: string, archived: boolean): Promise<void> {
    const t = this.data(id).tournament;
    const status = archived ? 'archived' : t.finishedAt ? 'finished' : t.publishedAt ? 'published' : 'draft';
    await setTournamentStatus(this.db, this.actor(), id, t.revision, status);
  }

  async setVisibility(id: string, visibility: TournamentData['tournament']['visibility']): Promise<void> {
    const d = this.data(id);
    await setVisibilityData(this.db, this.actor(), id, d.tournament.revision, visibility, {
      standings: visibility === 'full' ? this.standingsFor(d) : undefined,
    });
  }

  async setOpenHelperLink(id: string, mode: 'on' | 'off' | 'renew'): Promise<void> {
    const d = this.data(id);
    if (mode === 'on' && d.tournament.openHelperLinkId) return;
    await updateTournamentConfig(this.db, this.actor(), id, d.tournament.revision, {
      openHelperLinkId: mode === 'off' ? null : newOpenHelperLinkId(),
    });
  }

  async recordScore(tid: string, matchId: string, goalsA: number, goalsB: number): Promise<void> {
    const d = this.data(tid);
    assertPlayable(d, matchId);
    const decision = scoreEditDecision(d, matchId, goalsA, goalsB);
    const m = this.match(tid, matchId);
    await recordResult(this.db, this.actor(), tid, matchId, goalsA, goalsB, m.revision, {
      ...this.standingsAfter(tid),
      finish: m.status === 'completed',
      ...(decision ? { decided: { ...decision, penaltiesA: null, penaltiesB: null } } : {}),
    });
    await this.markRunning(tid);
  }

  async setMatchStatus(tid: string, matchId: string, status: 'scheduled' | 'live' | 'completed'): Promise<void> {
    const m = this.match(tid, matchId);
    const actor = this.actor();
    const opts = this.standingsAfter(tid);
    if (status !== 'scheduled') assertPlayable(this.data(tid), matchId);
    if (status === 'scheduled') {
      if (m.status !== 'scheduled') await resetMatchToScheduled(this.db, actor, tid, matchId, m.revision, opts);
    } else if (status === 'live') {
      if (m.status === 'scheduled') await setMatchLive(this.db, actor, tid, matchId, m.revision, opts);
      else if (m.status === 'completed') await reopenMatchForCorrection(this.db, actor, tid, matchId, m.revision, opts);
      else if (m.status === 'not_played') {
        const reopened = await reopenMatchForCorrection(this.db, actor, tid, matchId, m.revision, opts);
        await setMatchLive(this.db, actor, tid, matchId, reopened.revision, opts);
      }
      await this.markRunning(tid);
    } else {
      const decidedBy = checkFinishWithoutDecider(this.data(tid), matchId);
      await recordResult(this.db, actor, tid, matchId, m.goalsA ?? 0, m.goalsB ?? 0, m.revision, {
        ...opts,
        finish: true,
        ...(decidedBy ? { decided: { decidedBy, penaltiesA: null, penaltiesB: null } } : {}),
      });
      await this.markRunning(tid);
    }
  }

  async markNotPlayed(tid: string, matchId: string, reason: NonNullable<Match['notPlayedReason']>): Promise<void> {
    const m = this.match(tid, matchId);
    await markMatchNotPlayed(this.db, this.actor(), tid, matchId, reason, m.revision, this.standingsAfter(tid));
  }

  async reopenMatch(tid: string, matchId: string): Promise<void> {
    const m = this.match(tid, matchId);
    await reopenMatchForCorrection(this.db, this.actor(), tid, matchId, m.revision, this.standingsAfter(tid));
  }

  previewNextRound = (tid: string, seed?: number): PairingPreview => previewNextRound(this.data(tid), seed);

  async publishRound(tid: string, preview: PairingPreview, startISO: string, slots?: RoundSlot[]): Promise<void> {
    await this.publishWithFollowing(tid, this.data(tid), preview, startISO, slots);
  }

  private async publishWithFollowing(
    tid: string,
    d: TournamentData & { resultsRevision: number },
    preview: PairingPreview,
    startISO: string,
    slots?: RoundSlot[],
  ): Promise<void> {
    let first: PlannedRound;
    try {
      first = { preview, startISO, slots: slots ?? planRound(d, preview, startISO) };
    } catch (e) {
      throw new DataError('invalid_state', e instanceof Error ? e.message : String(e));
    }
    // Vorab ausgeloste Runden: die übrigen Losrunden gleich mit auslosen und freigeben.
    let more: PlannedRound[];
    try {
      more = followingDrawRounds(d, first);
    } catch {
      more = [];
    }
    await this.publishPreview(tid, d, preview, startISO, first.slots);
    for (const r of more) await this.publishPreview(tid, d, r.preview, r.startISO, r.slots, true);
  }

  /** Felder/Wellen planen (oder von Hand gesetzte übernehmen), Vorschau speichern und freigeben. */
  private async publishPreview(
    tid: string,
    d: TournamentData & { resultsRevision: number },
    preview: PairingPreview,
    startISO: string,
    manual?: RoundSlot[],
    following = false,
  ): Promise<void> {
    const actor = this.actor();
    const s = d.tournament.schedule;
    let planned: RoundSlot[];
    try {
      planned = manual ?? planRound(d, preview, startISO);
    } catch (e) {
      throw new DataError('invalid_state', e instanceof Error ? e.message : String(e));
    }
    if (planned.length !== preview.pairs.length) throw new DataError('invalid_input', 'Spielplan und Paarungen passen nicht zusammen.');
    const { roundId } = await saveRoundPreview(this.db, actor, tid, {
      number: preview.roundNumber,
      mode: preview.mode,
      plannedStartISO: planned.map((x) => x.startISO).sort()[0] ?? startISO,
      generatedFromRevision: d.resultsRevision,
      frozenPairings: true,
      pairingDiagnostics: preview.diagnostics,
      matches: preview.pairs.map((p, i) => {
        const sm = planned[i];
        return {
          teamAId: p.teamAId,
          teamBId: p.teamBId,
          fieldId: sm?.fieldId,
          waveIndex: sm?.waveIndex,
          startISO: sm?.startISO,
          durationMinutes: s.matchMinutes,
        };
      }),
      byeTeamIds: preview.byeTeamId ? [preview.byeTeamId] : [],
    });
    await publishRoundData(this.db, actor, tid, roundId, { keepCurrentRound: following });
    if (following) {
      await this.syncPublicIfShown(tid, 'published');
    } else if (d.tournament.status === 'draft') {
      // Revision frisch vom Server holen; ändert sich dazwischen noch etwas (z. B. ein zweiter Klick), nochmal versuchen.
      for (let attempt = 1; ; attempt++) {
        const fresh = await getDocFromServer(paths.tournament(this.db, tid)).catch(() => getDoc(paths.tournament(this.db, tid)));
        const current = fresh.data();
        if (current && current.status !== 'draft') break;
        try {
          await setTournamentStatus(this.db, actor, tid, current?.revision ?? d.tournament.revision, 'published');
          break;
        } catch (e) {
          if (!(e instanceof DataError && e.code === 'revision_conflict') || attempt >= 4) throw e;
        }
      }
      await syncPublicTournament(this.db, tid, { isPublic: true });
    } else {
      // Rundenstand und Zeitwerte der öffentlichen Seite nachziehen.
      await this.syncPublicIfShown(tid, d.tournament.status);
    }
  }

  async closeCurrentRound(tid: string): Promise<void> {
    const d = this.data(tid);
    await closeRound(this.db, this.actor(), tid, roundIdFor(d.tournament.currentRound));
    // Rundenstand der öffentlichen Seite nachziehen (vorab ausgeloste Folgerunde läuft jetzt).
    await this.syncPublicIfShown(tid, d.tournament.status);
  }

  shiftFutureMatches(tid: string, deltaMinutes: number): Promise<number> {
    return shiftFutureMatchesData(this.db, this.actor(), tid, deltaMinutes);
  }

  async withdrawTeam(tid: string, teamId: string): Promise<void> {
    const d = this.data(tid);
    const teams = d.teams.map((t) => (t.id === teamId ? { ...t, status: 'withdrawn' as const } : t));
    await withdrawTeamData(this.db, this.actor(), tid, teamId, { standings: this.standingsFor({ ...d, teams }) });
  }

  async restoreTeam(tid: string, teamId: string): Promise<void> {
    const d = this.data(tid);
    const teams = d.teams.map((t) => (t.id === teamId ? { ...t, status: 'active' as const } : t));
    await restoreTeamData(this.db, this.actor(), tid, teamId, { standings: this.standingsFor({ ...d, teams }) });
  }

  async finishTournament(tid: string): Promise<void> {
    const t = this.data(tid).tournament;
    await setTournamentStatus(this.db, this.actor(), tid, t.revision, 'finished');
  }

  /** Bild behalten, wenn es sich nicht geändert hat, sonst als neues Asset speichern. */
  private async keepOrSaveAsset(d: TournamentData, assetId: string | undefined, next: string | undefined, kind: AssetKind) {
    if (!next) return undefined;
    if (assetId && d.assets[assetId] === next) return assetId;
    // Schon vorhandenes gleiches Bild (Wappen einer anderen Mannschaft) mitbenutzen.
    const same = Object.keys(d.assets).find((id) => d.assets[id] === next);
    if (same) return same;
    return saveAsset(this.db, d.tournament.id, await toPreparedAsset(next), kind, { isPublic: true });
  }

  /** Öffentliche Projektion nachziehen, sobald das Turnier öffentlich ist. */
  private async syncPublicIfShown(tid: string, status: TournamentData['tournament']['status']): Promise<void> {
    if (status !== 'draft') await syncPublicTournament(this.db, tid, { isPublic: true });
  }

  async updateDetails(tid: string, details: TournamentDetails): Promise<void> {
    const d = this.data(tid);
    const actor = this.actor();
    assertDetails(d, details);
    const t = d.tournament;
    const organizerAssetId = await this.keepOrSaveAsset(d, t.organizerAssetId, details.organizerLogo, 'organizer');
    const eventAssetId = await this.keepOrSaveAsset(d, t.eventAssetId, details.eventLogo, 'event');
    const oldSponsors = new Map(d.sponsors.map((s) => [s.id, s]));
    const sponsors: Sponsor[] = [];
    for (const [i, s] of details.sponsors.entries()) {
      const prev = oldSponsors.get(s.id);
      const assetId = await this.keepOrSaveAsset(d, prev?.assetId, s.logo, 'sponsor');
      sponsors.push({
        id: prev ? s.id : doc(paths.sponsors(this.db, tid)).id,
        name: s.name.trim(),
        order: i,
        ...(s.url.trim() ? { url: s.url.trim() } : {}),
        ...(assetId ? { assetId } : {}),
      });
    }
    const keptSponsorIds = new Set(sponsors.map((s) => s.id));
    const batch = writeBatch(this.db);
    for (const id of oldSponsors.keys()) if (!keptSponsorIds.has(id)) batch.delete(doc(paths.sponsors(this.db, tid), id));
    for (const { id, ...s } of sponsors) batch.set(doc(paths.sponsors(this.db, tid), id), s);
    await batch.commit();

    const startISO = movedStartISO(d, details.localDate);
    // null statt Löschen, damit derselbe Patch auch im Audit-Eintrag stehen kann.
    await updateTournamentConfig(this.db, actor, tid, t.revision, {
      title: details.title.trim(),
      organizerName: details.organizerName.trim(),
      venue: (details.venue.trim() || null) as never,
      localDate: details.localDate,
      organizerAssetId: (organizerAssetId ?? null) as never,
      eventAssetId: (eventAssetId ?? null) as never,
      ...(startISO ? { schedule: { ...t.schedule, tournamentStartISO: startISO } } : {}),
    });
    await this.syncPublicIfShown(tid, t.status);

    // Nicht mehr benutzte Bilder freigeben (höchstens 50 pro Turnier).
    const used = new Set([organizerAssetId, eventAssetId, ...sponsors.map((s) => s.assetId)]);
    const dropped = [t.organizerAssetId, t.eventAssetId, ...d.sponsors.map((s) => s.assetId)].filter(
      (id): id is string => !!id && !used.has(id),
    );
    const forTeams = new Set(d.teams.map((tm) => tm.logoAssetId));
    await Promise.all(dropped.filter((id) => !forTeams.has(id)).map((id) => deleteAsset(this.db, tid, id).catch(() => undefined)));
  }

  saveTeam(tid: string, teamId: string | null, team: TeamEdit): Promise<void> {
    return this.writeTeam(tid, teamId, team);
  }

  private async writeTeam(tid: string, teamId: string | null, team: TeamEdit, undoOf?: string): Promise<void> {
    const d = this.data(tid);
    const actor = this.actor();
    const name = checkedTeamName(d, teamId, team);
    const existing = teamId ? d.teams.find((t) => t.id === teamId) : undefined;
    const logoAssetId = await this.keepOrSaveAsset(d, existing?.logoAssetId, team.logo, 'team');
    const id = teamId ?? nextTeamId(d);
    const next: Team = existing
      ? { ...existing, name }
      : { id, tournamentId: tid, name, status: 'active', joinedAt: new Date().toISOString(), seed: d.teams.length + 1 };
    if (logoAssetId) next.logoAssetId = logoAssetId;
    else delete next.logoAssetId;

    const batch = writeBatch(this.db);
    const { id: _id, ...teamDoc } = next;
    void _id;
    batch.set(paths.team(this.db, tid, id), teamDoc);
    writeAudit(this.db, batch, tid, actor, {
      action: existing ? 'team.update' : 'team.add',
      targetType: 'team',
      targetId: id,
      before: existing ? { name: existing.name } : undefined,
      after: { teamId: id, name, ...undoField({ undoOf }) },
    });
    await batch.commit();
    await this.syncPublicIfShown(tid, d.tournament.status);
    // Neue Mannschaft erscheint sofort mit 0 Spielen in der öffentlichen Tabelle.
    if (!existing && d.tournament.status !== 'draft' && d.tournament.visibility === 'full') {
      const after = { ...d, teams: [...d.teams, next] };
      await publishStandings(this.db, tid, computeStandings(after), d.tournament.currentRound, d.resultsRevision).catch(() => undefined);
    }
    if (existing?.logoAssetId && existing.logoAssetId !== logoAssetId && !assetInUse(d, existing.logoAssetId, existing.id)) {
      await deleteAsset(this.db, tid, existing.logoAssetId).catch(() => undefined);
    }
  }

  async loadHistory(tid: string): Promise<HistoryEntry[]> {
    const entries = await loadAudit(this.db, tid);
    return entries.map((e) => ({
      id: e.id,
      atISO: e.atISO,
      actorUid: e.actorUid,
      action: e.action,
      targetType: e.targetType,
      targetId: e.targetId,
      before: e.before ?? undefined,
      after: e.after ?? undefined,
    }));
  }

  async undoHistory(tid: string, entry: HistoryEntry): Promise<void> {
    const d = this.data(tid);
    const check = undoCheck(entry, d);
    if (!check?.ok) throw new DataError('invalid_state', check?.reason ?? 'Dieser Schritt lässt sich nicht rückgängig machen.');
    const actor = this.actor();
    const undo = { undoOf: entry.id };
    const plan = check.plan;
    switch (plan.kind) {
      case 'match': {
        const m = this.match(tid, plan.matchId);
        await restoreMatchState(this.db, actor, tid, m.id, plan.target, m.revision, { ...this.standingsAfter(tid), ...undo });
        return;
      }
      case 'team-restore': {
        const teams = d.teams.map((t) => (t.id === plan.teamId ? { ...t, status: 'active' as const } : t));
        await restoreTeamData(this.db, actor, tid, plan.teamId, {
          standings: this.standingsFor({ ...d, teams }),
          reopenMatchIds: plan.reopenMatchIds,
          ...undo,
        });
        return;
      }
      case 'team-withdraw': {
        const teams = d.teams.map((t) => (t.id === plan.teamId ? { ...t, status: 'withdrawn' as const } : t));
        await withdrawTeamData(this.db, actor, tid, plan.teamId, { standings: this.standingsFor({ ...d, teams }), ...undo });
        return;
      }
      case 'team-rename': {
        const team = d.teams.find((t) => t.id === plan.teamId);
        const logo = team?.logoAssetId ? d.assets[team.logoAssetId] : undefined;
        await this.writeTeam(tid, plan.teamId, { name: plan.name, logo }, entry.id);
        return;
      }
      case 'details': {
        const t = d.tournament;
        const startISO = plan.patch.localDate ? movedStartISO(d, plan.patch.localDate) : undefined;
        await updateTournamentConfig(
          this.db,
          actor,
          tid,
          t.revision,
          {
            ...(plan.patch as TournamentConfigPatch),
            ...(startISO ? { schedule: { ...t.schedule, tournamentStartISO: startISO } } : {}),
          },
          undo,
        );
        await this.syncPublicIfShown(tid, t.status);
        return;
      }
      case 'visibility':
        await setVisibilityData(this.db, actor, tid, d.tournament.revision, plan.visibility, {
          standings: plan.visibility === 'full' ? this.standingsFor(d) : undefined,
          ...undo,
        });
        return;
      case 'shift':
        await shiftFutureMatchesData(this.db, actor, tid, plan.deltaMinutes, undo);
        return;
      case 'round-reopen':
        await reopenRound(this.db, actor, tid, plan.roundId, undo);
        return;
      case 'tournament-reopen':
        await setTournamentStatus(this.db, actor, tid, d.tournament.revision, 'running', undo);
        return;
      case 'layout':
        await this.changeMatches(
          tid,
          'matches.undo',
          (x) => {
            for (const snap of plan.target) {
              const m = x.matches.find((y) => y.id === snap.id);
              if (!m) continue;
              applyLayoutSnap(m, snap);
              if (plan.reopen && m.status === 'not_played' && m.decidedBy === 'walkover') {
                m.status = 'scheduled';
                m.notPlayedReason = undefined;
                m.decidedBy = undefined;
                m.walkoverWinner = undefined;
              }
            }
            return { before: plan.current, after: plan.target };
          },
          {},
          entry.id,
          !plan.reopen,
        );
        return;
      case 'group-draw':
        await this.saveGroupDraw(tid, plan.draw, entry.id);
        return;
      case 'reshape':
        await this.commitReshape(tid, plan.title, plan.state, entry.id);
        return;
      case 'team-present':
        await this.writeTeamPresent(tid, plan.teamId, plan.present, entry.id);
        return;
    }
  }

  // ---------- Turnier-Baukasten ----------

  private formatData(tid: string): TournamentData & { resultsRevision: number } {
    const d = this.data(tid);
    assertFormat(d);
    return d;
  }

  /**
   * Änderung an mehreren Spielen: dieselbe Prüfung und Änderung wie im mockStore auf einer Kopie,
   * dann nur die Unterschiede atomar speichern (mit erwarteter Revision je Spiel).
   */
  private async changeMatches(
    tid: string,
    action: string,
    fn: (d: TournamentData) => { before: LayoutSnap[]; after: LayoutSnap[] } | void,
    /** Zusatzangaben für den Verlauf; als Funktion, wenn sie erst nach `fn` feststehen. */
    extra: Record<string, unknown> | (() => Record<string, unknown>) = {},
    undoOf?: string,
    /** Auch bei Schweizer-System-Turnieren erlaubt (nur Uhrzeit und Feld). */
    swissOk = false,
  ): Promise<void> {
    const d = swissOk ? this.data(tid) : this.formatData(tid);
    const copy: TournamentData = structuredClone(d);
    const res = fn(copy);
    const changes = diffMatches(d.matches, copy.matches);
    if (changes.writes.length === 0 && (changes.deletes ?? []).length === 0) return;
    await commitMatchChanges(this.db, this.actor(), tid, changes, {
      action,
      before: res ? { matches: res.before } : undefined,
      after: { ...(res ? { matches: res.after } : {}), ...(typeof extra === 'function' ? extra() : extra) },
      undoOf,
    });
  }

  async saveGroupDraw(tid: string, draw: Omit<GroupDraw, 'updatedAt'>, undoOf?: string): Promise<void> {
    const clean = checkGroupDraw(this.formatData(tid), draw);
    await saveStageDraw(this.db, this.actor(), tid, clean, { undoOf });
  }

  async saveStagePlan(tid: string, matches: PlannedStageMatch[]): Promise<string[]> {
    let ids: string[] = [];
    await this.changeMatches(
      tid,
      'schedule.save',
      (d) => {
        ids = applyStagePlan(d, matches, () => newMatchId(this.db, tid), new Date().toISOString());
      },
      () => ({ matchCount: ids.length }),
    );
    return ids;
  }

  async finishKnockoutMatch(tid: string, matchId: string, result: KnockoutResult): Promise<void> {
    const d = this.formatData(tid);
    checkKnockoutResult(d, matchId, result);
    const m = this.match(tid, matchId);
    await recordResult(this.db, this.actor(), tid, matchId, result.goalsA, result.goalsB, m.revision, {
      finish: true,
      decided: {
        decidedBy: result.decidedBy,
        penaltiesA: result.decidedBy === 'penalties' ? result.penaltiesA : null,
        penaltiesB: result.decidedBy === 'penalties' ? result.penaltiesB : null,
      },
    });
    await this.markRunning(tid);
  }

  async recordWalkover(tid: string, matchId: string, winner: 'A' | 'B'): Promise<void> {
    const r = checkWalkover(this.formatData(tid), matchId, winner);
    const m = this.match(tid, matchId);
    await recordWalkoverData(this.db, this.actor(), tid, matchId, r, m.revision, this.standingsAfter(tid));
    await this.markRunning(tid);
  }

  swapMatches(tid: string, matchIdA: string, matchIdB: string): Promise<void> {
    return this.changeMatches(tid, 'match.swap', (d) => swapMatchesIn(d, matchIdA, matchIdB), {}, undefined, true);
  }

  swapTeams(tid: string, a: MatchSide, b: MatchSide): Promise<void> {
    return this.changeMatches(tid, 'match.swap_teams', (d) => swapSidesIn(d, a, b));
  }

  moveMatch(tid: string, matchId: string, move: MatchMove): Promise<void> {
    return this.changeMatches(tid, 'match.move', (d) => moveMatchIn(d, matchId, move), {}, undefined, true);
  }

  confirmSlotFills(tid: string, fills: SlotFill[]): Promise<void> {
    return this.changeMatches(tid, 'finals.fill', (d) => fillSlotsIn(d, fills));
  }

  async saveLot(tid: string, lot: Omit<LotDecision, 'id' | 'atISO'>): Promise<void> {
    const d = this.formatData(tid);
    if (!d.tournament.format?.stages.some((s) => s.id === lot.stageId)) throw new DataError('invalid_input', 'Unbekannter Abschnitt.');
    await saveStageLot(this.db, this.actor(), tid, lot);
  }

  async withdrawQualifiedTeam(tid: string, teamId: string, choice: WithdrawalChoice): Promise<void> {
    const before = this.formatData(tid);
    // Erst die Endrunden-Spiele umstellen, dann die übrigen offenen Spiele wie beim normalen Rückzug.
    await this.changeMatches(tid, 'team.withdraw_qualified', (d) => withdrawQualifiedIn(d, teamId, choice), {
      teamId,
      choice: choice.kind,
      ...(choice.kind === 'replace' ? { byTeamId: choice.byTeamId } : {}),
    });
    if (before.teams.find((t) => t.id === teamId)?.status === 'active') {
      await withdrawTeamData(this.db, this.actor(), tid, teamId, {});
    }
  }

  setTeamPresent(tid: string, teamId: string, present: boolean): Promise<void> {
    return this.writeTeamPresent(tid, teamId, present);
  }

  private async writeTeamPresent(tid: string, teamId: string, present: boolean, undoOf?: string): Promise<void> {
    const d = this.data(tid);
    const team = d.teams.find((t) => t.id === teamId);
    if (!team) throw new DataError('invalid_input', 'Mannschaft nicht gefunden.');
    if (Boolean(team.checkedInAt) === present) return;
    const batch = writeBatch(this.db);
    batch.update(paths.team(this.db, tid, teamId), { checkedInAt: present ? new Date().toISOString() : deleteField() });
    writeAudit(this.db, batch, tid, this.actor(), {
      action: 'team.present',
      targetType: 'team',
      targetId: teamId,
      before: { present: !present },
      after: { teamId, present, ...undoField({ undoOf }) },
    });
    await batch.commit();
  }

  placeMatches(tid: string, reason: 'compact' | 'longer', placements: MatchPlacement[]): Promise<void> {
    return this.changeMatches(tid, `schedule.${reason}`, (d) => placeMatchesIn(d, placements));
  }

  async publishTournament(tid: string): Promise<void> {
    const t = this.formatData(tid).tournament;
    if (t.status !== 'draft') return;
    await setTournamentStatus(this.db, this.actor(), tid, t.revision, 'published');
    await syncPublicTournament(this.db, tid, { isPublic: true });
  }
  // ---------- Schiris ----------
  // Ohne Audit: Schiri-Angaben ändern nichts am Turnier. „Übernehmen“ läuft über die üblichen
  // Ergebnis-Wege und steht deshalb im Verlauf.

  async setOpenRefereeLink(id: string, mode: 'on' | 'off' | 'renew'): Promise<void> {
    const d = this.data(id);
    if (mode === 'on' && d.tournament.openRefereeLinkId) return;
    await updateTournamentConfig(this.db, this.actor(), id, d.tournament.revision, {
      openRefereeLinkId: mode === 'off' ? null : newOpenHelperLinkId(),
    });
  }

  async saveReferee(tid: string, name: string, refereeId?: string): Promise<string> {
    this.data(tid);
    const id = refereeId ?? this.actor().uid;
    await saveRefereeName(this.db, tid, id, checkedRefereeName(name));
    return id;
  }

  async removeReferee(tid: string, refereeId: string): Promise<void> {
    const d = this.data(tid);
    const assigned = (d.refereeing ?? []).filter((e) => e.refereeId === refereeId).map((e) => e.matchId);
    await deleteReferee(this.db, tid, refereeId, assigned);
  }

  async assignReferees(tid: string, changes: Array<{ matchId: string; refereeId: string | null }>): Promise<void> {
    const d = this.data(tid);
    for (const c of changes) {
      if (!d.matches.some((m) => m.id === c.matchId)) throw new DataError('not_found', 'Das Spiel wurde nicht gefunden.');
      if (c.refereeId && !d.referees?.some((r) => r.id === c.refereeId)) {
        throw new DataError('not_found', 'Diesen Schiri gibt es nicht mehr.');
      }
    }
    if (changes.length) await setRefereeAssignments(this.db, tid, changes);
  }

  async reportRefereeResult(tid: string, matchId: string, report: Omit<RefereeReport, 'atISO'> | null): Promise<void> {
    const d = this.data(tid);
    try {
      await setRefereeReport(this.db, tid, matchId, report ? checkedReport(d, matchId, report) : null);
    } catch (err) {
      throw err instanceof DataError ? err : new DataError('invalid_input', err instanceof Error ? err.message : String(err));
    }
  }

  async acceptRefereeReport(tid: string, matchId: string): Promise<void> {
    const step = acceptStep(this.data(tid), matchId);
    if (step.kind === 'knockout') return this.finishKnockoutMatch(tid, matchId, step.result);
    const d = this.data(tid);
    assertPlayable(d, matchId);
    const m = this.match(tid, matchId);
    await recordResult(this.db, this.actor(), tid, matchId, step.goalsA, step.goalsB, m.revision, {
      ...this.standingsAfter(tid),
      finish: true,
    });
    await this.markRunning(tid);
  }


  async reshapeTournament(tid: string, change: ReshapeChange): Promise<void> {
    const d = this.formatData(tid);
    const missing = change.missingTeamIds.filter((id) => d.teams.find((t) => t.id === id)?.status === 'active');
    const first = d.tournament.format!.stages[0]!;
    const oldDraw = d.groupDraws?.find((g) => g.stageId === first.id);
    await this.commitReshape(tid, change.title, {
      format: change.format,
      draw: change.groups ? { stageId: first.id, groups: change.groups, mode: oldDraw?.mode ?? 'manual' } : null,
      teamStatus: missing.map((id) => ({ id, status: 'no_show' })),
      plan: change.plan,
    });
  }

  /** Wie im mockStore: auf einer Kopie prüfen und anwenden, dann alles in einer Transaktion speichern. */
  private async commitReshape(tid: string, title: string, target: ReshapeState, undoOf?: string): Promise<void> {
    const d = this.formatData(tid);
    const before = reshapeSnapshot(d, target.teamStatus.map((t) => t.id));
    const copy: TournamentData = structuredClone(d);
    const ids = applyReshapeState(copy, target, () => newMatchId(this.db, tid), new Date().toISOString());
    await reshapeTournamentData(
      this.db,
      this.actor(),
      tid,
      {
        expectedRevision: d.tournament.revision,
        format: target.format,
        ...(target.draw ? { draw: { stageId: target.draw.stageId, groups: target.draw.groups, mode: target.draw.mode } } : {}),
        teams: target.teamStatus.filter((t) => d.teams.find((x) => x.id === t.id)?.status !== t.status),
        changes: diffMatches(d.matches, copy.matches),
      },
      {
        action: 'tournament.reshape',
        before: reshapeAuditRecord(before),
        after: { title, ...reshapeAuditRecord({ ...target, plan: [] }), matches: null, matchIds: ids },
        undoOf,
      },
    );
    await this.syncPublicIfShown(tid, d.tournament.status);
  }

  /** Alle Abos beenden (z. B. beim Abmelden oder in Tests). */
  dispose(): void {
    this.resetPrivate();
    for (const e of this.pub.values()) [...e.unsubs, ...e.modeUnsubs].forEach((u) => u());
    this.pub.clear();
  }
}

