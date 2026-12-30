// „Bearbeiten und neu starten“: ein schon angelegtes (auch laufendes oder beendetes) Turnier mit den
// Angaben aus dem Assistenten zurücksetzen. Gleiche ID, also gleicher Link und QR-Code. Hier steht nur,
// wie der neue Stand aussieht; mockStore und firestoreStore speichern ihn.
import type { Field, Sponsor, Team, TieBreaker } from '../../domain';
import { zonedLocalToISO } from '../../domain/schedule';
import type { GroupDraw, TournamentData, WizardDraft } from './types';

function localStartISO(localDate: string, time: string, timeZone: string): string {
  return zonedLocalToISO(localDate, time || '09:00', timeZone);
}

function localTime(isoValue: string, timeZone: string): string {
  return new Intl.DateTimeFormat('de-DE', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(isoValue));
}

export interface RestartIds {
  /** Bild (Data-URL) -> Asset-ID; undefined = kein Bild. */
  assetFor: (dataUrl: string | undefined) => string | undefined;
  newSponsorId: () => string;
  nowISO: string;
}

export interface RestartResult {
  data: TournamentData;
  /** Team-ID im Assistenten -> gespeicherte Team-ID (neue Mannschaften bekommen eine neue). */
  teamIdMap: Map<string, string>;
  removedTeamIds: string[];
  removedFieldIds: string[];
  removedSponsorIds: string[];
}

/** Assistenten-Entwurf aus einem bestehenden Turnier (für „Bearbeiten und neu starten“ und „Kopieren“). */
export function draftFromTournament(d: TournamentData): WizardDraft {
  const t = d.tournament;
  const asset = (id?: string) => (id ? d.assets[id] : undefined);
  return {
    id: t.id,
    title: t.title,
    organizerName: t.organizerName,
    venue: t.venue ?? '',
    localDate: t.localDate,
    timeZone: t.timeZone,
    organizerLogo: asset(t.organizerAssetId),
    eventLogo: asset(t.eventAssetId),
    sponsors: [...d.sponsors].sort((a, b) => a.order - b.order).map((s) => ({ id: s.id, name: s.name, url: s.url ?? '', logo: asset(s.assetId) })),
    teams: [...d.teams]
      .sort((a, b) => (a.seed ?? 0) - (b.seed ?? 0))
      .map((tm) => ({
        id: tm.id,
        name: tm.name,
        // Zurückgezogene oder nicht erschienene Mannschaften stehen beim Neustart wieder als dabei; abwählen geht im Assistenten.
        active: tm.status !== 'inactive',
        logo: asset(tm.logoAssetId),
      })),
    roundsTotal: t.roundsTotal,
    preDrawRounds: t.preDrawRounds,
    pairingMode: t.pairingMode,
    tieBreakers: t.ranking.tieBreakers.filter((tb) => tb !== 'buchholz').length > 0 ? t.ranking.tieBreakers.filter((tb) => tb !== 'buchholz') : ['head_to_head', 'goal_diff', 'goals_for'],
    buchholzEnabled: t.ranking.tieBreakers.includes('buchholz'),
    fields: [...d.fields].sort((a, b) => a.order - b.order).map((f) => ({ id: f.id, name: f.name })),
    startTime: localTime(t.schedule.tournamentStartISO, t.timeZone),
    matchMinutes: t.schedule.matchMinutes,
    turnoverMinutes: t.schedule.turnoverMinutes,
    roundBreakMinutes: t.schedule.roundBreakMinutes,
    restOptimization: t.schedule.evenRest !== false,
    hardRestMinutes: t.schedule.optionalHardRestMinutes ?? null,
    allocation: t.schedule.allocation,
    visibility: t.visibility,
    ...(t.format ? { format: structuredClone(t.format) } : {}),
    ...(d.groupDraws
      ? { groupDraws: d.groupDraws.map((g) => ({ stageId: g.stageId, groups: g.groups.map((x) => [...x]), mode: g.mode, ...(g.pots ? { pots: g.pots } : {}) })) }
      : {}),
  };
}

/** Was beim Neustart verloren geht (für die Warnung vor dem Speichern). */
export function restartLosses(d: TournamentData): { matches: number; results: number; rounds: number } {
  const real = d.matches.filter((m) => m.status !== 'draft');
  return {
    matches: real.length,
    results: real.filter((m) => m.status === 'completed' || m.status === 'live' || m.status === 'not_played').length,
    rounds: d.rounds.filter((r) => r.status !== 'draft' && r.status !== 'preview').length,
  };
}

/** Neuer Stand nach dem Neustart: Konfiguration aus dem Entwurf, keine Runden, Spiele, Lose oder Schiri-Einteilungen. */
export function restartedData(d: TournamentData, draft: WizardDraft, ids: RestartIds): RestartResult {
  const tid = d.tournament.id;
  if (draft.format && draft.format.stages.length === 0) throw new Error('Das Turnier braucht mindestens einen Abschnitt.');
  if (!draft.title.trim()) throw new Error('Bitte gib dem Turnier einen Namen.');

  const oldTeams = new Map(d.teams.map((t) => [t.id, t]));
  const used = new Set(d.teams.map((t) => t.id));
  let n = 1;
  const newTeamId = () => {
    while (used.has(`${tid}-t${n}`)) n++;
    used.add(`${tid}-t${n}`);
    return `${tid}-t${n}`;
  };
  const teamIdMap = new Map<string, string>();
  const teams: Team[] = draft.teams
    .filter((x) => x.name.trim())
    .map((x, i) => {
      const prev = oldTeams.get(x.id);
      const id = prev ? prev.id : newTeamId();
      teamIdMap.set(x.id, id);
      const logoAssetId = ids.assetFor(x.logo);
      const team: Team = {
        id,
        tournamentId: tid,
        name: x.name.trim(),
        status: x.active ? 'active' : 'inactive',
        joinedAt: prev?.joinedAt ?? ids.nowISO,
        seed: i + 1,
      };
      if (logoAssetId) team.logoAssetId = logoAssetId;
      if (prev?.checkedInAt) team.checkedInAt = prev.checkedInAt;
      if (prev?.externalNote) team.externalNote = prev.externalNote;
      return team;
    });

  const oldFields = new Set(d.fields.map((f) => f.id));
  const usedFields = new Set(d.fields.map((f) => f.id));
  let fn = 1;
  const fields: Field[] = draft.fields.map((f, i) => {
    let id = f.id;
    if (!oldFields.has(id)) {
      while (usedFields.has(`${tid}-f${fn}`)) fn++;
      id = `${tid}-f${fn}`;
      usedFields.add(id);
    }
    return { id, tournamentId: tid, name: f.name.trim(), order: i, active: true };
  });

  const oldSponsors = new Set(d.sponsors.map((s) => s.id));
  const sponsors: Sponsor[] = draft.sponsors
    .filter((s) => s.name.trim())
    .map((s, i) => {
      const assetId = ids.assetFor(s.logo);
      const sp: Sponsor = { id: oldSponsors.has(s.id) ? s.id : ids.newSponsorId(), name: s.name.trim(), order: i };
      if (s.url.trim()) sp.url = s.url.trim();
      if (assetId) sp.assetId = assetId;
      return sp;
    });

  const tieBreakers: TieBreaker[] = draft.tieBreakers.filter((tb) => tb !== 'buchholz' || draft.buchholzEnabled);
  if (draft.buchholzEnabled && !tieBreakers.includes('buchholz')) tieBreakers.push('buchholz');
  const t = d.tournament;
  const tournament: TournamentData['tournament'] = {
    ...t,
    title: draft.title.trim(),
    organizerName: draft.organizerName.trim(),
    venue: draft.venue.trim() || undefined,
    localDate: draft.localDate,
    timeZone: draft.timeZone,
    organizerAssetId: ids.assetFor(draft.organizerLogo),
    eventAssetId: ids.assetFor(draft.eventLogo),
    status: 'draft',
    visibility: draft.visibility,
    roundsTotal: draft.roundsTotal,
    preDrawRounds: draft.preDrawRounds,
    pairingMode: draft.pairingMode,
    ranking: { primary: 'points_per_played_match', tieBreakers },
    schedule: {
      tournamentStartISO: localStartISO(draft.localDate, draft.startTime, draft.timeZone),
      matchMinutes: draft.matchMinutes,
      turnoverMinutes: draft.turnoverMinutes,
      roundBreakMinutes: draft.roundBreakMinutes,
      optionalHardRestMinutes: draft.hardRestMinutes ?? undefined,
      evenRest: draft.restOptimization,
      allocation: draft.allocation,
    },
    fieldIds: fields.map((f) => f.id),
    currentRound: 0,
    revision: t.revision + 1,
    format: draft.format ? structuredClone(draft.format) : undefined,
    publishedAt: undefined,
    finishedAt: undefined,
    restartedAt: ids.nowISO,
    updatedAt: ids.nowISO,
  };
  if (!tournament.format) delete tournament.format;

  const remap = (list: string[]) => list.map((id) => teamIdMap.get(id) ?? id);
  const groupDraws: GroupDraw[] | undefined = draft.format
    ? (draft.groupDraws ?? []).map((g) => ({
        stageId: g.stageId,
        groups: g.groups.map(remap),
        mode: g.mode,
        ...(g.pots ? { pots: g.pots.map(remap) } : {}),
        ...(g.seed !== undefined ? { seed: g.seed } : {}),
        updatedAt: ids.nowISO,
      }))
    : undefined;

  const keptTeams = new Set(teams.map((x) => x.id));
  const keptFields = new Set(fields.map((x) => x.id));
  const keptSponsors = new Set(sponsors.map((x) => x.id));
  return {
    data: {
      tournament,
      teams,
      fields,
      sponsors,
      rounds: [],
      matches: [],
      byes: [],
      assets: d.assets,
      ...(groupDraws ? { groupDraws } : {}),
      ...(d.referees ? { referees: d.referees } : {}),
      refereeing: [],
    },
    teamIdMap,
    removedTeamIds: d.teams.filter((x) => !keptTeams.has(x.id)).map((x) => x.id),
    removedFieldIds: d.fields.filter((x) => !keptFields.has(x.id)).map((x) => x.id),
    removedSponsorIds: d.sponsors.filter((x) => !keptSponsors.has(x.id)).map((x) => x.id),
  };
}
