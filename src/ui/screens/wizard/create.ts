// Baukasten-Turnier speichern: erst das Turnier mit Format und Gruppeneinteilung, dann den Spielplan.
import type { TournamentService } from '../../data/service';
import type { TournamentData, WizardDraft } from '../../data/types';
import type { TournamentFormat } from '../../../domain/format';
import { toFormat, type BuilderState } from './builder';
import { potLists, type DrawState } from './draw';
import { planCreation, prelimDraw, toPlannedMatches } from './plan';
import { activeTeams } from './preview';

/**
 * Baukasten-Turnier anlegen: Turnier mit Format und Gruppeneinteilung speichern, dann den Spielplan
 * (Gruppenspiele mit Teams, Endrunden mit Platzhaltern) und auf Wunsch veröffentlichen.
 * `resume`: Das Turnier wurde bei einem früheren Versuch schon angelegt (`onCreated`), dann nur den
 * Rest nachholen – ein zweites Anlegen mit derselben ID lehnen die Schutzregeln ab.
 */
export async function createFormatTournament(
  service: TournamentService,
  draft: WizardDraft,
  builder: BuilderState,
  draw: DrawState,
  groups: string[][],
  publish: boolean,
  resume?: { created: string | null; onCreated: (id: string) => void },
): Promise<string> {
  const teamCount = activeTeams(draft).length;
  const format = toFormat(builder, teamCount, draw.mode);
  if (!format) throw new Error('Schweizer-System-Turniere werden ohne Baukasten angelegt.');
  const pots =
    draw.mode === 'pots'
      ? potLists(
          draw,
          activeTeams(draft).map((t) => t.id),
        )
      : undefined;
  const id =
    resume?.created ??
    (await service.createTournament(
      {
        ...draft,
        format,
        groupDraws: [prelimDraw(format, groups, draw.mode, draw.seed, pots)],
      },
      false,
    ));
  resume?.onCreated(id);
  await planAndPublish(service, id, format, teamCount, publish);
  return id;
}

/** Spielplan eines frisch gespeicherten Baukasten-Turniers anlegen und auf Wunsch veröffentlichen. */
async function planAndPublish(
  service: TournamentService,
  id: string,
  format: TournamentFormat,
  teamCount: number,
  publish: boolean,
  ready: (d: TournamentData) => boolean = () => true,
): Promise<void> {
  const firstStage = format.stages[0]!;
  const needsGroups = firstStage.kind === 'groups' && !firstStage.entry;
  // Firebase liefert das neue Turnier erst kurz nach dem Speichern: warten, bis Teams und Gruppen da sind,
  // sonst würde der Spielplan mit Ersatz-Teams gebaut.
  const data = await loaded(
    service,
    id,
    (d) =>
      !!d.tournament.format &&
      activeCount(d) >= teamCount &&
      (!needsGroups || !!d.groupDraws?.some((g) => g.stageId === firstStage.id)) &&
      ready(d),
  );
  if (!data?.tournament.format) throw new Error('Das Turnier wurde gespeichert, aber der Spielplan fehlt noch. Bitte lade die Seite neu.');
  const saved = data.groupDraws?.find((g) => g.stageId === firstStage.id)?.groups;
  const sched = data.tournament.schedule;
  const plan = planCreation(
    data.tournament.format,
    teamCount,
    data.fields.map((f) => ({
      id: f.id,
      name: f.name,
      order: f.order,
      active: f.active,
    })),
    {
      tournamentStartISO: sched.tournamentStartISO,
      matchMinutes: sched.matchMinutes,
      turnoverMinutes: sched.turnoverMinutes,
      roundBreakMinutes: sched.roundBreakMinutes,
      evenRest: sched.evenRest,
    },
    saved,
  );
  if (data.matches.length === 0) await service.saveStagePlan(id, toPlannedMatches(data.tournament.format, plan, sched.matchMinutes));
  if (publish) await service.publishTournament(id);
}

function activeCount(d: TournamentData): number {
  return d.teams.filter((t) => t.status === 'active').length;
}

/**
 * „Bearbeiten und neu starten“: dasselbe Turnier mit den Angaben aus dem Assistenten zurücksetzen und
 * danach wie beim Anlegen den Spielplan bauen (Baukasten) bzw. die erste Runde auslosen (Schweizer System).
 */
export async function restartFromWizard(
  service: TournamentService,
  tid: string,
  draft: WizardDraft,
  builder: BuilderState,
  draw: DrawState,
  groups: string[][],
  publish: boolean,
): Promise<void> {
  const teamCount = activeTeams(draft).length;
  const before = service.get(tid)?.tournament.revision ?? 0;
  // Erst weiter, wenn der zurückgesetzte Stand angekommen ist (keine alten Spiele mehr).
  const fresh = (d: TournamentData) => d.tournament.revision > before && d.tournament.status === 'draft' && d.rounds.length === 0;
  if (builder.prelim === 'swiss') {
    await service.restartTournament(tid, { ...draft, id: tid, format: undefined, groupDraws: undefined });
    if (!publish) return;
    const data = await loaded(service, tid, (d) => fresh(d) && !d.tournament.format && d.matches.length === 0 && activeCount(d) >= teamCount);
    if (!data) throw new Error('Das Turnier wurde neu gestartet, aber die erste Runde fehlt noch. Bitte lade die Seite neu und lose sie unter „Live“ aus.');
    await service.publishRound(tid, service.previewNextRound(tid), data.tournament.schedule.tournamentStartISO);
    return;
  }
  const format = toFormat(builder, teamCount, draw.mode);
  if (!format) throw new Error('Diese Turnierform lässt sich so nicht speichern.');
  const teamIds = activeTeams(draft).map((t) => t.id);
  const pots = draw.mode === 'pots' ? potLists(draw, teamIds) : undefined;
  await service.restartTournament(tid, {
    ...draft,
    id: tid,
    format,
    groupDraws: [prelimDraw(format, groups, draw.mode, draw.seed, pots)],
  });
  // Firestore liefert Objekte mit sortierten Schlüsseln: deshalb nur die Abschnitte vergleichen.
  const shape = (f: TournamentFormat | undefined) => (f ? f.stages.map((x) => `${x.id}:${x.kind}`).join(',') : '');
  const wanted = shape(format);
  await planAndPublish(service, tid, format, teamCount, publish, (d) => fresh(d) && d.matches.length === 0 && shape(d.tournament.format) === wanted);
}

/** Das Turnier, sobald `ready` zutrifft; nach `ms` ohne Erfolg undefined. */
function loaded(service: TournamentService, id: string, ready: (d: TournamentData) => boolean, ms = 15000): Promise<TournamentData | undefined> {
  return new Promise((resolve) => {
    let done = false;
    const check = () => {
      const d = service.get(id);
      if (done || !d || !ready(d)) return;
      finish(d);
    };
    const finish = (d: TournamentData | undefined) => {
      done = true;
      clearTimeout(timer);
      unsubscribe();
      resolve(d);
    };
    const timer = setTimeout(() => finish(undefined), ms);
    const unsubscribe = service.subscribe(check);
    check();
  });
}
