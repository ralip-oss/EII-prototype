import React, { useEffect, useMemo, useState } from 'react';
import { DayId, Task } from '../types';
import {
  CalendarDay,
  doTimeIntervalsOverlap,
  durationToMinutes,
  expandTasksForDays,
  findNextFreeSlots,
  findOverlappingTasks,
  formatDateKey,
  getDayIdFromDateKey,
  getRealToday,
  getTaskColor,
  getTaskIntervalMinutes,
  minutesToTime,
  timeToMinutes,
} from '../utils/dateUtils';
import {
  ExtractedRuleBundle,
  MANDATORY_USER_PRIORITY_INSTRUCTION,
  UnclearInstructionItem,
  UserRuleSpec,
  extractUserRulesDeterministic,
  isDayAndTimeAllowedByRules,
} from '../utils/userRules';
import { RuleConfirmationModal } from './RuleConfirmationModal';
import { zenAudio } from '../utils/audio';

export type RecalculateChangeType =
  | 'add_fixed'
  | 'cancel_event'
  | 'move_event'
  | 'unavailable'
  | 'other';

export interface RecalculateChangeDetails {
  type: RecalculateChangeType;
  title?: string;
  dayId?: DayId;
  dateKey?: string;
  start?: string;
  end?: string;
  targetId?: string;
  targetOccurrenceDateKey?: string;
  notes?: string;
}

export interface RecalculateSlotRef {
  dayId: DayId;
  dateKey: string;
  time: string;
  endTime: string;
  label?: string;
}

export interface RecalculateMovedItem {
  id: string;
  title: string;
  occurrenceDateKey: string;
  from: RecalculateSlotRef;
  to: RecalculateSlotRef;
  reason: string;
}

export interface RecalculateRemovedItem {
  id: string;
  title: string;
  occurrenceDateKey: string;
  from?: RecalculateSlotRef;
  reason: string;
  replacedBy: string;
  alternatives: RecalculateSlotRef[];
}

export interface RecalculateUnplacedItem {
  id: string;
  title: string;
  occurrenceDateKey: string;
  from?: RecalculateSlotRef;
  reason: string;
  alternatives: RecalculateSlotRef[];
}

export interface RecalculateMoveAction {
  taskId: string;
  occurrenceDateKey: string;
  to: RecalculateSlotRef;
}

export interface RecalculateRemoveAction {
  taskId: string;
  occurrenceDateKey: string;
}

export interface RecalculateApplyPayload {
  change: RecalculateChangeDetails;
  changeApplied: string;
  confirmedRules: UserRuleSpec[];
  extraInstructions: string;
  eligibleDateKeys: string[];
  movesToApply: RecalculateMoveAction[];
  removalsToApply: RecalculateRemoveAction[];
  movedCount: number;
  removedCount: number;
  keptCount: number;
}

interface RecalculateWeekModalProps {
  isOpen: boolean;
  onClose: () => void;
  tasks: Task[];
  weekDays: CalendarDay[];
  weekOffset: number;
  onApplyRecalculation: (
    payload: RecalculateApplyPayload
  ) => Promise<{ ok: boolean; error?: string }> | { ok: boolean; error?: string };
}

type StepKey = 'q1' | 'q2' | 'q3' | 'q4' | 'q5' | 'q6' | 'q7' | 'loading' | 'report';
type PriorityLevel = 'high' | 'normal' | 'low';

interface ServerReport {
  modelUsed?: string;
  changeApplied: string;
  reasoning: string;
  moved: RecalculateMovedItem[];
  removed: RecalculateRemovedItem[];
  unplaced: RecalculateUnplacedItem[];
}

function getOccKey(id: string, dateKey?: string): string {
  return `${id}__${dateKey || ''}`;
}

function getTaskOccKey(t: Task): string {
  return getOccKey(t.id, t.occurrenceDateKey || t.dateKey || '');
}

function formatSlotShort(slot?: Partial<RecalculateSlotRef>): string {
  if (!slot) return '';
  const dayLabel = slot.dayId
    ? String(slot.dayId).toUpperCase()
    : slot.dateKey
    ? getDayIdFromDateKey(slot.dateKey).toUpperCase()
    : '';
  const range =
    slot.time && slot.endTime
      ? `${slot.time}–${slot.endTime}`
      : slot.time || '';
  return `${dayLabel}${slot.dateKey ? ` (${slot.dateKey})` : ''} ${range}`.trim();
}

export const RecalculateWeekModal: React.FC<RecalculateWeekModalProps> = ({
  isOpen,
  onClose,
  tasks,
  weekDays,
  weekOffset,
  onApplyRecalculation,
}) => {
  const realTodayKey = formatDateKey(getRealToday());

  const eligibleWeekDays = useMemo(() => {
    if (weekOffset > 0) return weekDays;
    return weekDays.filter((d) => d.dateKey >= realTodayKey);
  }, [weekDays, weekOffset, realTodayKey]);

  const eligibleDateKeys = useMemo(
    () => new Set(eligibleWeekDays.map((d) => d.dateKey)),
    [eligibleWeekDays]
  );

  // Required: Expand recurring activities with expandTasksForDays before sending to server
  const expandedWeekTasks = useMemo(
    () => expandTasksForDays(tasks, weekDays),
    [tasks, weekDays]
  );

  const eligibleTasks = useMemo(
    () =>
      expandedWeekTasks
        .filter((t) => eligibleDateKeys.has(t.occurrenceDateKey || t.dateKey || ''))
        .sort((a, b) => {
          const da = a.occurrenceDateKey || a.dateKey || '';
          const db = b.occurrenceDateKey || b.dateKey || '';
          if (da !== db) return da.localeCompare(db);
          return timeToMinutes(a.time) - timeToMinutes(b.time);
        }),
    [expandedWeekTasks, eligibleDateKeys]
  );

  // Wizard State (Questions 1-7)
  const [step, setStep] = useState<StepKey>('q1');
  const [changeType, setChangeType] = useState<RecalculateChangeType>('add_fixed');
  const [changeTitle, setChangeTitle] = useState('');
  const [changeDateKey, setChangeDateKey] = useState('');
  const [changeStart, setChangeStart] = useState('10:00');
  const [changeEnd, setChangeEnd] = useState('11:00');
  const [selectedTargetOccKey, setSelectedTargetOccKey] = useState<string>('');
  const [mustKeepKeys, setMustKeepKeys] = useState<string[]>([]);
  const [priorities, setPriorities] = useState<Record<string, PriorityLevel>>({});
  const [policy, setPolicy] = useState<'move_then_remove' | 'never_remove'>('move_then_remove');
  const [bufferMins, setBufferMins] = useState<0 | 10 | 15>(15);
  const [extraInstructions, setExtraInstructions] = useState('');

  // Rule extraction modal state (Q7)
  const [isExtractingRules, setIsExtractingRules] = useState(false);
  const [pendingRuleBundle, setPendingRuleBundle] = useState<ExtractedRuleBundle | null>(null);
  const [confirmedRules, setConfirmedRules] = useState<UserRuleSpec[]>([]);
  const [formError, setFormError] = useState<string | null>(null);

  // Server Report + Interactive Choices (Step 3)
  const [report, setReport] = useState<ServerReport | null>(null);
  const [keepOriginalMoves, setKeepOriginalMoves] = useState<Record<string, boolean>>({});
  const [keptOriginalAltSlots, setKeptOriginalAltSlots] = useState<Record<string, RecalculateSlotRef>>({});
  const [keptRemovedSlots, setKeptRemovedSlots] = useState<
    Record<string, RecalculateSlotRef | 'ORIGINAL_BLOCKED'>
  >({});
  const [unplacedChosenSlots, setUnplacedChosenSlots] = useState<
    Record<string, RecalculateSlotRef>
  >({});
  const [extraRemovedKeys, setExtraRemovedKeys] = useState<Record<string, boolean>>({});
  const [isApplying, setIsApplying] = useState(false);

  // Reset wizard whenever opened
  useEffect(() => {
    if (!isOpen) return;
    setStep('q1');
    setChangeType('add_fixed');
    setChangeTitle('');
    setChangeDateKey(eligibleWeekDays[0]?.dateKey || '');
    setChangeStart('10:00');
    setChangeEnd('11:00');
    setSelectedTargetOccKey('');
    const lockedKeys = eligibleTasks
      .filter((t) => Boolean(t.locked))
      .map((t) => getTaskOccKey(t));
    setMustKeepKeys(lockedKeys);
    const initialPrio: Record<string, PriorityLevel> = {};
    eligibleTasks.forEach((t) => {
      initialPrio[getTaskOccKey(t)] = t.locked ? 'high' : 'normal';
    });
    setPriorities(initialPrio);
    setPolicy('move_then_remove');
    setBufferMins(15);
    setExtraInstructions('');
    setPendingRuleBundle(null);
    setConfirmedRules([]);
    setFormError(null);
    setReport(null);
    setKeepOriginalMoves({});
    setKeptOriginalAltSlots({});
    setKeptRemovedSlots({});
    setUnplacedChosenSlots({});
    setExtraRemovedKeys({});
    setIsApplying(false);
  }, [isOpen]); // intentionally reset only on open

  const currentChangeDetails: RecalculateChangeDetails = useMemo(() => {
    const pickedTask = eligibleTasks.find((t) => getTaskOccKey(t) === selectedTargetOccKey);
    const resolvedDateKey = changeDateKey || eligibleWeekDays[0]?.dateKey || '';
    const resolvedDayId = resolvedDateKey
      ? getDayIdFromDateKey(resolvedDateKey)
      : eligibleWeekDays[0]?.dayId;

    return {
      type: changeType,
      title: changeTitle.trim() || undefined,
      dayId: resolvedDayId,
      dateKey: resolvedDateKey || undefined,
      start: changeType === 'other' ? undefined : changeStart || undefined,
      end:
        changeType === 'other' || changeType === 'cancel_event'
          ? undefined
          : changeEnd || undefined,
      targetId: pickedTask?.id,
      targetOccurrenceDateKey: pickedTask
        ? pickedTask.occurrenceDateKey || pickedTask.dateKey
        : undefined,
      notes: extraInstructions.trim() || undefined,
    };
  }, [
    changeType,
    changeTitle,
    changeDateKey,
    changeStart,
    changeEnd,
    selectedTargetOccKey,
    eligibleTasks,
    eligibleWeekDays,
    extraInstructions,
  ]);

  const nonLockedEligibleTasks = useMemo(
    () => eligibleTasks.filter((t) => !t.locked),
    [eligibleTasks]
  );

  // Filter out cancelled target in Q3 & Q4 so user doesn't mark a cancelled event as must-keep
  const activeQuestionsTasks = useMemo(() => {
    return eligibleTasks.filter((t) => {
      if (changeType === 'cancel_event') {
        const occKey = getTaskOccKey(t);
        if (selectedTargetOccKey && occKey === selectedTargetOccKey) return false;
        if (
          !selectedTargetOccKey &&
          !t.locked &&
          changeTitle.trim() &&
          t.title.trim().toLowerCase() === changeTitle.trim().toLowerCase() &&
          (!changeDateKey || (t.occurrenceDateKey || t.dateKey) === changeDateKey)
        ) {
          return false;
        }
      }
      return true;
    });
  }, [eligibleTasks, changeType, selectedTargetOccKey, changeTitle, changeDateKey]);

  const buildReportMaps = (rep: ServerReport | null) => {
    const movedMap = new Map<string, RecalculateMovedItem>();
    const removedMap = new Map<string, RecalculateRemovedItem>();
    const unplacedMap = new Map<string, RecalculateUnplacedItem>();
    if (rep) {
      rep.moved.forEach((m) =>
        movedMap.set(getOccKey(m.id, m.occurrenceDateKey || m.from?.dateKey), m)
      );
      rep.removed.forEach((r) =>
        removedMap.set(getOccKey(r.id, r.occurrenceDateKey || r.from?.dateKey), r)
      );
      rep.unplaced.forEach((u) =>
        unplacedMap.set(getOccKey(u.id, u.occurrenceDateKey || u.from?.dateKey), u)
      );
    }
    return { movedMap, removedMap, unplacedMap };
  };

  // Builds the current live eligible-day tasks list reflecting all toggles, Keep/Keep original, unplaced slot choices, and blocker removals
  const simulateEligibleTasks = (overrides?: {
    nextKeepOriginalMoves?: Record<string, boolean>;
    nextKeptOriginalAltSlots?: Record<string, RecalculateSlotRef>;
    nextKeptRemovedSlots?: Record<string, RecalculateSlotRef | 'ORIGINAL_BLOCKED'>;
    nextUnplacedChosenSlots?: Record<string, RecalculateSlotRef>;
    nextExtraRemovedKeys?: Record<string, boolean>;
    ignoreOccKey?: string;
  }): Task[] => {
    const kOrig = overrides?.nextKeepOriginalMoves ?? keepOriginalMoves;
    const kOrigAlt = overrides?.nextKeptOriginalAltSlots ?? keptOriginalAltSlots;
    const kRem = overrides?.nextKeptRemovedSlots ?? keptRemovedSlots;
    const uChosen = overrides?.nextUnplacedChosenSlots ?? unplacedChosenSlots;
    const exRem = overrides?.nextExtraRemovedKeys ?? extraRemovedKeys;
    const { movedMap, removedMap, unplacedMap } = buildReportMaps(report);

    const out: Task[] = [];
    for (const t of eligibleTasks) {
      const occKey = getTaskOccKey(t);
      if (overrides?.ignoreOccKey && occKey === overrides.ignoreOccKey) continue;
      if (exRem[occKey] && !t.locked) continue;

      // Cancel target
      if (
        changeType === 'cancel_event' &&
        !t.locked &&
        ((selectedTargetOccKey && occKey === selectedTargetOccKey) ||
          (!selectedTargetOccKey &&
            changeTitle.trim() &&
            t.title.trim().toLowerCase() === changeTitle.trim().toLowerCase() &&
            (!changeDateKey || (t.occurrenceDateKey || t.dateKey) === changeDateKey)))
      ) {
        continue;
      }

      const dKey = t.occurrenceDateKey || t.dateKey || '';

      // Direct move target when not separately overridden in report.moved
      const isDirectMoveTarget =
        changeType === 'move_event' &&
        !t.locked &&
        ((selectedTargetOccKey && occKey === selectedTargetOccKey) ||
          (!selectedTargetOccKey &&
            changeTitle.trim() &&
            t.title.trim().toLowerCase() === changeTitle.trim().toLowerCase()));

      if (removedMap.has(occKey)) {
        const keptChoice = kRem[occKey];
        if (!keptChoice) continue; // Removed and Keep is OFF
        if (keptChoice !== 'ORIGINAL_BLOCKED') {
          out.push({
            ...t,
            dayId: keptChoice.dayId,
            dateKey: keptChoice.dateKey,
            occurrenceDateKey: keptChoice.dateKey,
            time: keptChoice.time,
            endTime: keptChoice.endTime,
          });
          continue;
        }
        // ORIGINAL_BLOCKED: stays in original slot so conflicts list it
        out.push({ ...t, dateKey: dKey, occurrenceDateKey: dKey });
        continue;
      }

      if (movedMap.has(occKey)) {
        const mv = movedMap.get(occKey)!;
        if (kOrig[occKey]) {
          const altSlot = kOrigAlt[occKey];
          const slotToUse = altSlot || mv.from;
          out.push({
            ...t,
            dayId: slotToUse.dayId,
            dateKey: slotToUse.dateKey,
            occurrenceDateKey: slotToUse.dateKey,
            time: slotToUse.time,
            endTime: slotToUse.endTime,
          });
        } else {
          out.push({
            ...t,
            dayId: mv.to.dayId,
            dateKey: mv.to.dateKey,
            occurrenceDateKey: mv.to.dateKey,
            time: mv.to.time,
            endTime: mv.to.endTime,
          });
        }
        continue;
      }

      if (unplacedMap.has(occKey)) {
        const chosen = uChosen[occKey];
        if (chosen) {
          out.push({
            ...t,
            dayId: chosen.dayId,
            dateKey: chosen.dateKey,
            occurrenceDateKey: chosen.dateKey,
            time: chosen.time,
            endTime: chosen.endTime,
          });
        } else {
          // Remains in its original slot (causing visible conflict if it overlaps change)
          out.push({ ...t, dateKey: dKey, occurrenceDateKey: dKey });
        }
        continue;
      }

      if (isDirectMoveTarget && changeDateKey && changeStart) {
        const dur = durationToMinutes(t.duration, t.time, t.endTime);
        const endT = changeEnd || minutesToTime(timeToMinutes(changeStart) + dur);
        out.push({
          ...t,
          dayId: getDayIdFromDateKey(changeDateKey),
          dateKey: changeDateKey,
          occurrenceDateKey: changeDateKey,
          time: changeStart,
          endTime: endT,
        });
        continue;
      }

      out.push({ ...t, dateKey: dKey, occurrenceDateKey: dKey });
    }

    if (changeType === 'add_fixed' && changeDateKey && changeStart && changeEnd) {
      out.push({
        id: '__added_fixed__',
        title: changeTitle.trim() || 'Fixed Event',
        dayId: getDayIdFromDateKey(changeDateKey),
        dateKey: changeDateKey,
        occurrenceDateKey: changeDateKey,
        time: changeStart,
        endTime: changeEnd,
        duration: `${Math.max(5, timeToMinutes(changeEnd) - timeToMinutes(changeStart))}m`,
        locked: true,
        repeat: 'once',
        completed: false,
        status: 'todo',
      });
    }

    return out;
  };

  const detectConflictsOnSimulated = (simTasks: Task[]) => {
    const conflictingOccKeys = new Set<string>();
    const conflictDetails: { key: string; message: string; dayDateKey: string }[] = [];
    const seenPairs = new Set<string>();

    const unavailableInterval =
      changeType === 'unavailable' && changeDateKey
        ? {
            dateKey: changeDateKey,
            start: timeToMinutes(changeStart || '00:00'),
            end: timeToMinutes(changeEnd || '23:59'),
          }
        : null;

    for (const day of eligibleWeekDays) {
      const dayOccs = simTasks.filter(
        (t) => (t.occurrenceDateKey || t.dateKey) === day.dateKey
      );
      for (const t of dayOccs) {
        const tOccKey = getTaskOccKey(t);
        const tIv = getTaskIntervalMinutes(t);

        // 1. Check unavailable block conflict (non-locked items)
        if (
          unavailableInterval &&
          unavailableInterval.dateKey === day.dateKey &&
          !t.locked &&
          doTimeIntervalsOverlap(tIv.start, tIv.end, unavailableInterval.start, unavailableInterval.end)
        ) {
          conflictingOccKeys.add(tOccKey);
          const msgKey = `unavail_${tOccKey}`;
          if (!seenPairs.has(msgKey)) {
            seenPairs.add(msgKey);
            conflictDetails.push({
              key: msgKey,
              dayDateKey: day.dateKey,
              message: `"${t.title}" (${t.time}–${t.endTime || minutesToTime(tIv.end)}) overlaps unavailable block on ${day.shortName} (${changeStart || '00:00'}–${changeEnd || '23:59'}).`,
            });
          }
        }

        // 2. Check overlaps against other placed activities using findOverlappingTasks + doTimeIntervalsOverlap
        const overlaps = findOverlappingTasks(
          {
            id: t.id,
            dayId: day.dayId,
            dateKey: day.dateKey,
            time: t.time,
            endTime: t.endTime,
            duration: t.duration,
          },
          dayOccs.map((o) => ({ ...o, repeat: 'once' as const })),
          { dayId: day.dayId, dateKey: day.dateKey }
        );

        for (const ov of overlaps) {
          const ovIv = getTaskIntervalMinutes(ov);
          if (!doTimeIntervalsOverlap(tIv.start, tIv.end, ovIv.start, ovIv.end)) continue;
          const ovOccKey = getTaskOccKey(ov);
          conflictingOccKeys.add(tOccKey);
          conflictingOccKeys.add(ovOccKey);
          const pairId = [tOccKey, ovOccKey].sort().join('|');
          if (!seenPairs.has(pairId)) {
            seenPairs.add(pairId);
            conflictDetails.push({
              key: pairId,
              dayDateKey: day.dateKey,
              message: `${day.shortName} (${day.dateKey}): "${t.title}" (${t.time}) overlaps "${ov.title}" (${ov.time}).`,
            });
          }
        }
      }
    }

    return { conflictingOccKeys, conflictDetails };
  };

  // Live simulated tasks + conflicts recalculated on every toggle/selection
  const {
    simulatedTasks,
    conflictingOccKeys,
    conflictDetails,
    counts,
  } = useMemo(() => {
    if (!report) {
      return {
        simulatedTasks: eligibleTasks,
        conflictingOccKeys: new Set<string>(),
        conflictDetails: [] as { key: string; message: string; dayDateKey: string }[],
        counts: { moved: 0, removed: 0, kept: 0 },
      };
    }

    const sim = simulateEligibleTasks();
    const { conflictingOccKeys: cKeys, conflictDetails: cDetails } =
      detectConflictsOnSimulated(sim);

    const effectiveMoved = report.moved.filter((m) => {
      const k = getOccKey(m.id, m.occurrenceDateKey || m.from.dateKey);
      return !keepOriginalMoves[k] && !extraRemovedKeys[k];
    }).length;

    const effectiveRemoved =
      report.removed.filter((r) => {
        const k = getOccKey(r.id, r.occurrenceDateKey || r.from?.dateKey);
        return !keptRemovedSlots[k];
      }).length +
      Object.values(extraRemovedKeys).filter(Boolean).length;

    const effectiveKept =
      Object.values(keepOriginalMoves).filter(Boolean).length +
      Object.keys(keptRemovedSlots).filter((k) => Boolean(keptRemovedSlots[k])).length;

    return {
      simulatedTasks: sim,
      conflictingOccKeys: cKeys,
      conflictDetails: cDetails,
      counts: {
        moved: effectiveMoved,
        removed: effectiveRemoved,
        kept: effectiveKept,
      },
    };
  }, [
    report,
    eligibleTasks,
    eligibleWeekDays,
    keepOriginalMoves,
    keptOriginalAltSlots,
    keptRemovedSlots,
    unplacedChosenSlots,
    extraRemovedKeys,
    changeType,
    changeDateKey,
    changeStart,
    changeEnd,
    changeTitle,
    selectedTargetOccKey,
  ]);

  // Helper: Check whether a single candidate slot is completely free against `simTasks` + `unavailable` + `confirmedRules`
  const isSlotFreeAndAllowed = (
    task: Task,
    slot: RecalculateSlotRef,
    simTasksWithoutSelf: Task[]
  ): boolean => {
    const candIv = {
      start: timeToMinutes(slot.time),
      end: timeToMinutes(slot.endTime),
    };
    if (candIv.end <= candIv.start) return false;

    if (
      changeType === 'unavailable' &&
      changeDateKey === slot.dateKey &&
      !task.locked &&
      doTimeIntervalsOverlap(
        candIv.start,
        candIv.end,
        timeToMinutes(changeStart || '00:00'),
        timeToMinutes(changeEnd || '23:59')
      )
    ) {
      return false;
    }

    if (
      confirmedRules.length > 0 &&
      !isDayAndTimeAllowedByRules(
        task,
        { dayId: slot.dayId, dateKey: slot.dateKey },
        confirmedRules,
        candIv
      )
    ) {
      return false;
    }

    const dayOccs = simTasksWithoutSelf
      .filter((o) => (o.occurrenceDateKey || o.dateKey) === slot.dateKey)
      .map((o) => ({ ...o, repeat: 'once' as const }));

    const overlaps = findOverlappingTasks(
      {
        id: task.id,
        dayId: slot.dayId,
        dateKey: slot.dateKey,
        time: slot.time,
        endTime: slot.endTime,
        duration: task.duration,
      },
      dayOccs,
      { dayId: slot.dayId, dateKey: slot.dateKey }
    );
    return overlaps.length === 0;
  };

  // Helper: Pick first free slot from server alternatives or `findNextFreeSlots` across eligible days
  const findFirstFreeSlotForActivity = (
    task: Task,
    serverAlts: RecalculateSlotRef[],
    simTasksWithoutSelf: Task[]
  ): RecalculateSlotRef | null => {
    for (const alt of serverAlts) {
      if (!eligibleDateKeys.has(alt.dateKey)) continue;
      if (isSlotFreeAndAllowed(task, alt, simTasksWithoutSelf)) {
        return alt;
      }
    }

    const durMins = durationToMinutes(task.duration, task.time, task.endTime);
    const startAfter = timeToMinutes(task.time || '08:00');
    const orderedDays = [
      ...eligibleWeekDays.filter((d) => d.dateKey >= (task.occurrenceDateKey || task.dateKey || '')),
      ...eligibleWeekDays.filter((d) => d.dateKey < (task.occurrenceDateKey || task.dateKey || '')),
    ];

    for (const day of orderedDays) {
      const dayOccs = simTasksWithoutSelf
        .filter((o) => (o.occurrenceDateKey || o.dateKey) === day.dateKey)
        .map((o) => ({ ...o, repeat: 'once' as const }));

      if (changeType === 'unavailable' && changeDateKey === day.dateKey) {
        dayOccs.push({
          id: '__unavail__',
          title: 'Unavailable',
          dayId: day.dayId,
          dateKey: day.dateKey,
          time: changeStart || '00:00',
          endTime: changeEnd || '23:59',
          completed: false,
          status: 'todo',
          repeat: 'once',
        });
      }

      const candidates = findNextFreeSlots(
        dayOccs,
        durMins,
        startAfter,
        3,
        [task.id],
        {
          task,
          day: { dayId: day.dayId, dateKey: day.dateKey },
          extraRules: confirmedRules,
        }
      );

      for (const c of candidates) {
        const slot: RecalculateSlotRef = {
          dayId: day.dayId,
          dateKey: day.dateKey,
          time: c.time,
          endTime: c.endTime,
          label: `${day.shortName} ${c.time}–${c.endTime}`,
        };
        if (isSlotFreeAndAllowed(task, slot, simTasksWithoutSelf)) {
          return slot;
        }
      }
    }
    return null;
  };

  // Returns activities blocking a specific slot on a day
  const getBlockersForSlot = (
    task: Task,
    slot: RecalculateSlotRef,
    simTasks: Task[]
  ): Task[] => {
    const dayOccs = simTasks
      .filter(
        (o) =>
          (o.occurrenceDateKey || o.dateKey) === slot.dateKey &&
          getTaskOccKey(o) !== getTaskOccKey(task)
      )
      .map((o) => ({ ...o, repeat: 'once' as const }));

    const found = findOverlappingTasks(
      {
        id: task.id,
        dayId: slot.dayId,
        dateKey: slot.dateKey,
        time: slot.time,
        endTime: slot.endTime,
        duration: task.duration,
      },
      dayOccs,
      { dayId: slot.dayId, dateKey: slot.dateKey }
    );

    const taskIv = {
      start: timeToMinutes(slot.time),
      end: timeToMinutes(slot.endTime),
    };
    return found.filter((f) => {
      const fIv = getTaskIntervalMinutes(f);
      return doTimeIntervalsOverlap(taskIv.start, taskIv.end, fIv.start, fIv.end);
    });
  };

  // Toggle "Keep" on a Removed item
  const handleToggleKeepRemoved = (item: RecalculateRemovedItem) => {
    const occKey = getOccKey(item.id, item.occurrenceDateKey || item.from?.dateKey);
    if (keptRemovedSlots[occKey]) {
      setKeptRemovedSlots((prev) => {
        const next = { ...prev };
        delete next[occKey];
        return next;
      });
      return;
    }

    const origTask =
      eligibleTasks.find((t) => getTaskOccKey(t) === occKey) ||
      eligibleTasks.find((t) => t.id === item.id);
    if (!origTask) return;

    const simWithoutSelf = simulateEligibleTasks({ ignoreOccKey: occKey });
    const originalSlot: RecalculateSlotRef = item.from || {
      dayId: origTask.dayId,
      dateKey: origTask.occurrenceDateKey || origTask.dateKey || '',
      time: origTask.time,
      endTime: minutesToTime(
        timeToMinutes(origTask.time) + durationToMinutes(origTask.duration, origTask.time, origTask.endTime)
      ),
    };

    // 1. Check original slot, then server alternatives, then findNextFreeSlots
    let chosenSlot: RecalculateSlotRef | null = null;
    if (isSlotFreeAndAllowed(origTask, originalSlot, simWithoutSelf)) {
      chosenSlot = originalSlot;
    } else {
      chosenSlot = findFirstFreeSlotForActivity(
        origTask,
        item.alternatives || [],
        simWithoutSelf
      );
    }

    setKeptRemovedSlots((prev) => ({
      ...prev,
      [occKey]: chosenSlot || 'ORIGINAL_BLOCKED',
    }));
  };

  // Toggle "Keep original" on a Moved item
  const handleToggleKeepOriginalMove = (item: RecalculateMovedItem) => {
    const occKey = getOccKey(item.id, item.occurrenceDateKey || item.from.dateKey);
    if (keepOriginalMoves[occKey]) {
      setKeepOriginalMoves((prev) => ({ ...prev, [occKey]: false }));
      setKeptOriginalAltSlots((prev) => {
        const next = { ...prev };
        delete next[occKey];
        return next;
      });
      return;
    }

    const origTask =
      eligibleTasks.find((t) => getTaskOccKey(t) === occKey) ||
      eligibleTasks.find((t) => t.id === item.id);
    if (!origTask) return;

    const simWithoutSelf = simulateEligibleTasks({ ignoreOccKey: occKey });
    const origFree = isSlotFreeAndAllowed(origTask, item.from, simWithoutSelf);

    if (origFree) {
      setKeepOriginalMoves((prev) => ({ ...prev, [occKey]: true }));
      return;
    }

    // If original slot is blocked (e.g., by an immovable locked/unavailable change), look for first free slot from findNextFreeSlots;
    // if no free slot exists, keep at `from` so conflicting blockers are listed and removable by user!
    const nextFree = findFirstFreeSlotForActivity(origTask, [], simWithoutSelf);
    const hasOnlyImmovableBlocker = getBlockersForSlot(origTask, item.from, simWithoutSelf).every(
      (b) => b.locked || b.id === '__added_fixed__'
    );

    if (nextFree && hasOnlyImmovableBlocker && changeType !== 'unavailable') {
      setKeptOriginalAltSlots((prev) => ({ ...prev, [occKey]: nextFree }));
      setKeepOriginalMoves((prev) => ({ ...prev, [occKey]: true }));
    } else if (nextFree && changeType === 'unavailable' && changeDateKey === item.from.dateKey) {
      setKeptOriginalAltSlots((prev) => ({ ...prev, [occKey]: nextFree }));
      setKeepOriginalMoves((prev) => ({ ...prev, [occKey]: true }));
    } else {
      // Leave at original `from` slot so the blocking activities are clearly highlighted and user can choose which blocker to remove instead
      setKeepOriginalMoves((prev) => ({ ...prev, [occKey]: true }));
    }
  };

  const handleSelectAlternativeForUnplaced = (
    item: RecalculateUnplacedItem,
    alt: RecalculateSlotRef
  ) => {
    const occKey = getOccKey(item.id, item.occurrenceDateKey || item.from?.dateKey);
    setUnplacedChosenSlots((prev) => ({ ...prev, [occKey]: alt }));
  };

  const handleSelectAlternativeForRemoved = (
    item: RecalculateRemovedItem,
    alt: RecalculateSlotRef
  ) => {
    const occKey = getOccKey(item.id, item.occurrenceDateKey || item.from?.dateKey);
    setKeptRemovedSlots((prev) => ({ ...prev, [occKey]: alt }));
  };

  const handleRemoveBlockerInstead = (blocker: Task) => {
    if (blocker.locked || blocker.id === '__added_fixed__') return;
    const bKey = getTaskOccKey(blocker);
    setExtraRemovedKeys((prev) => ({ ...prev, [bKey]: true }));
    // Clean up any kept/unplaced/moved status on the removed blocker
    setKeepOriginalMoves((prev) => {
      const next = { ...prev };
      delete next[bKey];
      return next;
    });
    setKeptRemovedSlots((prev) => {
      const next = { ...prev };
      delete next[bKey];
      return next;
    });
    setUnplacedChosenSlots((prev) => {
      const next = { ...prev };
      delete next[bKey];
      return next;
    });
  };

  // Validate Q2 and advance to Q3
  const handleQ2Next = () => {
    setFormError(null);
    if (changeType === 'add_fixed') {
      if (!changeTitle.trim()) {
        setFormError('Please enter a title for the fixed event.');
        return;
      }
      if (!changeDateKey || !changeStart || !changeEnd) {
        setFormError('Please choose a day, start time, and end time.');
        return;
      }
      if (timeToMinutes(changeEnd) <= timeToMinutes(changeStart)) {
        setFormError('End time must be after start time.');
        return;
      }
    } else if (changeType === 'cancel_event') {
      if (!selectedTargetOccKey && !changeTitle.trim()) {
        setFormError('Select an activity or enter its title to cancel.');
        return;
      }
    } else if (changeType === 'move_event') {
      if (!selectedTargetOccKey && !changeTitle.trim()) {
        setFormError('Select an activity or enter its title to move.');
        return;
      }
      if (!changeDateKey || !changeStart || !changeEnd) {
        setFormError('Please choose the new day, start time, and end time.');
        return;
      }
      if (timeToMinutes(changeEnd) <= timeToMinutes(changeStart)) {
        setFormError('End time must be after start time.');
        return;
      }
    } else if (changeType === 'unavailable') {
      if (!changeDateKey || !changeStart || !changeEnd) {
        setFormError('Please pick a day and unavailable time range.');
        return;
      }
      if (timeToMinutes(changeEnd) <= timeToMinutes(changeStart)) {
        setFormError('End time must be after start time.');
        return;
      }
    } else if (changeType === 'other') {
      if (!changeTitle.trim()) {
        setFormError('Please briefly describe what changed.');
        return;
      }
    }
    setStep('q3');
  };

  const toggleMustKeep = (t: Task) => {
    if (t.locked) return;
    const key = getTaskOccKey(t);
    setMustKeepKeys((prev) => {
      const exists = prev.includes(key);
      const next = exists ? prev.filter((k) => k !== key) : [...prev, key];
      setPriorities((pPrev) => ({
        ...pPrev,
        [key]: !exists ? 'high' : pPrev[key] === 'high' ? 'normal' : pPrev[key] || 'normal',
      }));
      return next;
    });
  };

  const handleSubmitExtraInstructions = async () => {
    setFormError(null);
    const trimmed = extraInstructions.trim();
    if (!trimmed) {
      await runRecalculateApi([], '');
      return;
    }

    setIsExtractingRules(true);
    try {
      const resp = await fetch('/api/gemini/extract-user-rules', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          texts: [trimmed],
          referenceDateKey: realTodayKey,
        }),
      });
      if (!resp.ok) {
        throw new Error('Failed to extract user rules');
      }
      const bundle: ExtractedRuleBundle = await resp.json();
      setPendingRuleBundle({
        rules: bundle.rules || [],
        unclearQuestions: bundle.unclearQuestions || [],
      });
    } catch {
      const localBundle = extractUserRulesDeterministic(trimmed, {
        refDate: getRealToday(),
      });
      if (localBundle.rules.length > 0 || localBundle.unclearQuestions.length > 0) {
        setPendingRuleBundle(localBundle);
      } else {
        setPendingRuleBundle({
          rules: [
            {
              id: `rule-extra-${Date.now()}`,
              sourceText: trimmed,
              targetActivity: 'all',
              otherConstraints: [trimmed],
              summary: `All activities: ${trimmed}`,
              enabled: true,
            },
          ],
          unclearQuestions: [],
        });
      }
    } finally {
      setIsExtractingRules(false);
    }
  };

  const handleConfirmRulesModal = async (
    approvedRules: UserRuleSpec[],
    clarificationAnswers: Record<string, string>
  ) => {
    setPendingRuleBundle(null);
    const extraClarifications = Object.values(clarificationAnswers)
      .map((v) => v.trim())
      .filter(Boolean);
    const combinedNotes = [extraInstructions.trim(), ...extraClarifications]
      .filter(Boolean)
      .join('. ');

    let finalRules = [...approvedRules];
    if (extraClarifications.length > 0) {
      const fromAnswers = extractUserRulesDeterministic(extraClarifications, {
        refDate: getRealToday(),
      }).rules;
      finalRules = [...finalRules, ...fromAnswers];
    }
    setConfirmedRules(finalRules);
    await runRecalculateApi(finalRules, combinedNotes);
  };

  const runRecalculateApi = async (rulesToUse: UserRuleSpec[], combinedNotes: string) => {
    setFormError(null);
    setStep('loading');

    try {
      const payloadChange: RecalculateChangeDetails = {
        ...currentChangeDetails,
        notes: combinedNotes || undefined,
      };

      const expandedPayload = expandedWeekTasks.map((t) => ({
        id: t.id,
        title: t.title,
        dayId: t.dayId,
        dateKey: t.dateKey,
        occurrenceDateKey: t.occurrenceDateKey || t.dateKey,
        locked: Boolean(t.locked),
        repeat: t.repeat || 'once',
        time: t.time,
        endTime:
          t.endTime ||
          minutesToTime(
            timeToMinutes(t.time) + durationToMinutes(t.duration, t.time, t.endTime)
          ),
        duration: t.duration,
        category: t.category,
        notes: t.notes,
      }));

      const resp = await fetch('/api/gemini/recalculate-week', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          change: payloadChange,
          priorities,
          mustKeepIds: mustKeepKeys,
          policy,
          bufferMins,
          confirmedRules: rulesToUse,
          extraInstructions: combinedNotes,
          todayDateKey: realTodayKey,
          weekDays: weekDays.map((w) => ({
            dayId: w.dayId,
            dateKey: w.dateKey,
            dayName: w.dayName,
          })),
          expandedTasks: expandedPayload,
        }),
      });

      const data = await resp.json();
      if (!resp.ok || !data?.success) {
        throw new Error(data?.error || 'Could not recalculate week');
      }

      setReport({
        modelUsed: data.modelUsed,
        changeApplied: data.changeApplied,
        reasoning: data.reasoning,
        moved: Array.isArray(data.moved) ? data.moved : [],
        removed: Array.isArray(data.removed) ? data.removed : [],
        unplaced: Array.isArray(data.unplaced) ? data.unplaced : [],
      });
      setKeepOriginalMoves({});
      setKeptOriginalAltSlots({});
      setKeptRemovedSlots({});
      setUnplacedChosenSlots({});
      setExtraRemovedKeys({});
      setStep('report');
    } catch (err: any) {
      setFormError(err?.message || 'Failed to recalculate week. Please try again.');
      setStep('q7');
    }
  };

  const handleAcceptReport = async () => {
    if (!report || conflictDetails.length > 0) return;

    setFormError(null);
    setIsApplying(true);
    try {
      const movesToApply: RecalculateMoveAction[] = [];
      const removalsToApply: RecalculateRemoveAction[] = [];

      // 1. Direct change move_event or cancel_event (only if not superseded by report entries)
      const movedMap = new Map(
        report.moved.map((m) => [getOccKey(m.id, m.occurrenceDateKey || m.from.dateKey), m])
      );
      const removedMap = new Map(
        report.removed.map((r) => [getOccKey(r.id, r.occurrenceDateKey || r.from?.dateKey), r])
      );
      const unplacedMap = new Map(
        report.unplaced.map((u) => [getOccKey(u.id, u.occurrenceDateKey || u.from?.dateKey), u])
      );

      // Process Moved items
      for (const m of report.moved) {
        const occKey = getOccKey(m.id, m.occurrenceDateKey || m.from.dateKey);
        if (extraRemovedKeys[occKey]) continue;
        if (keepOriginalMoves[occKey]) {
          const alt = keptOriginalAltSlots[occKey];
          if (alt) {
            movesToApply.push({
              taskId: m.id,
              occurrenceDateKey: m.occurrenceDateKey || m.from.dateKey,
              to: alt,
            });
          }
          continue;
        }
        movesToApply.push({
          taskId: m.id,
          occurrenceDateKey: m.occurrenceDateKey || m.from.dateKey,
          to: m.to,
        });
      }

      // Process Removed items
      for (const r of report.removed) {
        const occKey = getOccKey(r.id, r.occurrenceDateKey || r.from?.dateKey);
        const kept = keptRemovedSlots[occKey];
        if (!kept) {
          removalsToApply.push({
            taskId: r.id,
            occurrenceDateKey: r.occurrenceDateKey || r.from?.dateKey || '',
          });
        } else if (kept !== 'ORIGINAL_BLOCKED') {
          const origDate = r.occurrenceDateKey || r.from?.dateKey || '';
          const changedSlot =
            !r.from ||
            kept.dateKey !== r.from.dateKey ||
            kept.time !== r.from.time;
          if (changedSlot) {
            movesToApply.push({
              taskId: r.id,
              occurrenceDateKey: origDate,
              to: kept,
            });
          }
        }
      }

      // Process Unplaced items that user placed via an alternative button
      for (const u of report.unplaced) {
        const occKey = getOccKey(u.id, u.occurrenceDateKey || u.from?.dateKey);
        if (extraRemovedKeys[occKey]) continue;
        const chosen = unplacedChosenSlots[occKey];
        if (chosen) {
          movesToApply.push({
            taskId: u.id,
            occurrenceDateKey: u.occurrenceDateKey || u.from?.dateKey || '',
            to: chosen,
          });
        }
      }

      // Process extra removals (blockers user chose to remove instead)
      Object.entries(extraRemovedKeys).forEach(([occKey, isRem]) => {
        if (!isRem) return;
        const [taskId, occDate] = occKey.split('__');
        if (!removedMap.has(occKey)) {
          removalsToApply.push({ taskId, occurrenceDateKey: occDate });
        }
      });

      // Handle explicit cancel_event or move_event from Q2
      if (changeType === 'cancel_event') {
        const targetTask = eligibleTasks.find((t) => {
          if (t.locked) return false;
          if (selectedTargetOccKey) return getTaskOccKey(t) === selectedTargetOccKey;
          return (
            changeTitle.trim() &&
            t.title.trim().toLowerCase() === changeTitle.trim().toLowerCase() &&
            (!changeDateKey || (t.occurrenceDateKey || t.dateKey) === changeDateKey)
          );
        });
        if (targetTask) {
          const tKey = getTaskOccKey(targetTask);
          if (!removedMap.has(tKey) && !extraRemovedKeys[tKey]) {
            removalsToApply.push({
              taskId: targetTask.id,
              occurrenceDateKey: targetTask.occurrenceDateKey || targetTask.dateKey || '',
            });
          }
        }
      } else if (changeType === 'move_event' && changeDateKey && changeStart) {
        const targetTask = eligibleTasks.find((t) => {
          if (t.locked) return false;
          if (selectedTargetOccKey) return getTaskOccKey(t) === selectedTargetOccKey;
          return (
            changeTitle.trim() &&
            t.title.trim().toLowerCase() === changeTitle.trim().toLowerCase()
          );
        });
        if (targetTask) {
          const tKey = getTaskOccKey(targetTask);
          if (
            !movedMap.has(tKey) &&
            !removedMap.has(tKey) &&
            !unplacedMap.has(tKey) &&
            !extraRemovedKeys[tKey]
          ) {
            const dur = durationToMinutes(targetTask.duration, targetTask.time, targetTask.endTime);
            const endT = changeEnd || minutesToTime(timeToMinutes(changeStart) + dur);
            movesToApply.push({
              taskId: targetTask.id,
              occurrenceDateKey: targetTask.occurrenceDateKey || targetTask.dateKey || '',
              to: {
                dayId: getDayIdFromDateKey(changeDateKey),
                dateKey: changeDateKey,
                time: changeStart,
                endTime: endT,
              },
            });
          }
        }
      }

      const result = await onApplyRecalculation({
        change: currentChangeDetails,
        changeApplied: report.changeApplied,
        confirmedRules,
        extraInstructions: extraInstructions.trim(),
        eligibleDateKeys: Array.from(eligibleDateKeys),
        movesToApply,
        removalsToApply,
        movedCount: counts.moved,
        removedCount: counts.removed,
        keptCount: counts.kept,
      });

      if (!result.ok) {
        setFormError(result.error || 'Could not apply recalculation due to a rule or overlap check.');
        return;
      }

      zenAudio.playChime();
    } finally {
      setIsApplying(false);
    }
  };

  if (!isOpen) return null;

  const wizardStepOrder: StepKey[] = ['q1', 'q2', 'q3', 'q4', 'q5', 'q6', 'q7'];
  const currentQNum = wizardStepOrder.indexOf(step) + 1;

  return (
    <div className="fixed inset-0 bg-black/50 dark:bg-black/75 backdrop-blur-[10px] z-[75] flex items-center justify-center p-2.5 sm:p-5 overflow-y-auto animate-fadeIn">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="recalc-modal-title"
        className="relative w-full max-w-[660px] my-auto bg-white dark:bg-[#18191d] rounded-2xl p-4 sm:p-6 shadow-[0_24px_60px_-12px_rgba(27,28,25,0.28)] border border-black/[0.08] dark:border-white/[0.1] flex flex-col gap-4 max-h-[92vh]"
      >
        <div className="absolute top-0 left-0 right-0 h-1.5 rounded-t-2xl bg-[#2e4faa]" />

        {/* Modal Header */}
        <div className="flex items-start justify-between gap-2 pt-1">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-[#2e4faa]/10 dark:bg-[#2e4faa]/20 text-[#2e4faa] dark:text-[#7d9eff] flex items-center justify-center shrink-0">
              <span className="material-symbols-outlined text-[20px]">autorenew</span>
            </div>
            <div className="min-w-0">
              <h2
                id="recalc-modal-title"
                className="font-headline font-semibold text-base sm:text-lg text-[#1b1c19] dark:text-white truncate"
              >
                Recalculate Week
              </h2>
              <p className="text-[11px] sm:text-xs text-[#747878] dark:text-[#a1a1aa]">
                {step === 'report'
                  ? 'Review changes and resolve any items before accepting.'
                  : step === 'loading'
                  ? 'Rebuilding eligible days around locked activities...'
                  : `Step ${currentQNum} of 7 · ${eligibleWeekDays.length} eligible day${eligibleWeekDays.length === 1 ? '' : 's'}`}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Cancel"
            className="min-h-[44px] min-w-[44px] rounded-xl flex items-center justify-center text-[#444748] dark:text-[#a1a1aa] hover:bg-black/[0.05] dark:hover:bg-white/[0.06] shrink-0 cursor-pointer"
          >
            <span className="material-symbols-outlined text-[20px]">close</span>
          </button>
        </div>

        {/* Past-week notice if 0 eligible days */}
        {eligibleWeekDays.length === 0 && step !== 'loading' && (
          <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-xs text-amber-800 dark:text-amber-200 flex items-center gap-2">
            <span className="material-symbols-outlined text-[18px] shrink-0">history</span>
            <span>
              All days in this past week stay unchanged. Switch to the current or a future week to recalculate upcoming days.
            </span>
          </div>
        )}

        {/* Validation / Server Error Banner */}
        {formError && (
          <div className="p-3 rounded-xl bg-red-500/10 border border-red-500/30 text-xs text-red-700 dark:text-red-300 flex items-start gap-2">
            <span className="material-symbols-outlined text-[18px] shrink-0">error</span>
            <span>{formError}</span>
          </div>
        )}

        {/* Scrollable Content */}
        <div className="flex-1 overflow-y-auto flex flex-col gap-3 pr-0.5">
          {/* Q1: What changed? */}
          {step === 'q1' && (
            <div className="flex flex-col gap-2.5">
              <h3 className="font-headline font-semibold text-sm sm:text-base text-[#1b1c19] dark:text-white">
                What changed?
              </h3>
              <div className="flex flex-col gap-2">
                {(
                  [
                    { id: 'add_fixed', label: 'Add a fixed event', icon: 'event' },
                    { id: 'cancel_event', label: 'Cancel an event', icon: 'event_busy' },
                    { id: 'move_event', label: 'Move an event', icon: 'drive_file_move' },
                    {
                      id: 'unavailable',
                      label: 'A day or time block is now unavailable',
                      icon: 'block',
                    },
                    { id: 'other', label: 'Other', icon: 'edit_note' },
                  ] as const
                ).map((opt) => {
                  const active = changeType === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => {
                        setChangeType(opt.id);
                        setFormError(null);
                        setStep('q2');
                      }}
                      className={`min-h-[44px] w-full px-3.5 py-2.5 rounded-xl border text-left flex items-center justify-between gap-2 transition-all cursor-pointer ${
                        active
                          ? 'bg-[#2e4faa]/10 dark:bg-[#2e4faa]/25 border-[#2e4faa] text-[#2e4faa] dark:text-[#9cb6ff] font-semibold'
                          : 'bg-[#f5f3ee]/70 dark:bg-[#22242a] border-black/[0.06] dark:border-white/[0.08] text-[#1b1c19] dark:text-[#f2f0ea] hover:border-[#2e4faa]/40'
                      }`}
                    >
                      <span className="flex items-center gap-2.5 text-xs sm:text-sm">
                        <span className="material-symbols-outlined text-[18px] shrink-0">
                          {opt.icon}
                        </span>
                        <span>{opt.label}</span>
                      </span>
                      <span className="material-symbols-outlined text-[18px] opacity-60 shrink-0">
                        chevron_right
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Q2: Details of the change (shows ONLY fields Q1 needs) */}
          {step === 'q2' && (
            <div className="flex flex-col gap-3">
              <h3 className="font-headline font-semibold text-sm sm:text-base text-[#1b1c19] dark:text-white">
                Details of the change
              </h3>

              {/* Quick picker for Cancel / Move non-locked eligible activities */}
              {(changeType === 'cancel_event' || changeType === 'move_event') &&
                nonLockedEligibleTasks.length > 0 && (
                  <div className="flex flex-col gap-1.5">
                    <span className="text-[11px] font-semibold uppercase tracking-wide text-[#747878] dark:text-[#a1a1aa]">
                      Choose from eligible activities
                    </span>
                    <div className="max-h-40 overflow-y-auto flex flex-col gap-1.5 pr-0.5">
                      {nonLockedEligibleTasks.map((t) => {
                        const occKey = getTaskOccKey(t);
                        const selected = selectedTargetOccKey === occKey;
                        const dKey = t.occurrenceDateKey || t.dateKey || '';
                        const dur = durationToMinutes(t.duration, t.time, t.endTime);
                        const endT = t.endTime || minutesToTime(timeToMinutes(t.time) + dur);
                        return (
                          <button
                            key={occKey}
                            type="button"
                            onClick={() => {
                              setSelectedTargetOccKey(occKey);
                              setChangeTitle(t.title);
                              setChangeDateKey(dKey);
                              setChangeStart(t.time);
                              setChangeEnd(endT);
                            }}
                            className={`min-h-[44px] w-full px-3 py-2 rounded-xl border text-left flex items-center justify-between gap-2 transition-all cursor-pointer ${
                              selected
                                ? 'bg-[#2e4faa]/10 dark:bg-[#2e4faa]/25 border-[#2e4faa] text-[#2e4faa] dark:text-white'
                                : 'bg-[#f5f3ee]/60 dark:bg-[#22242a] border-black/[0.06] dark:border-white/[0.08] text-[#1b1c19] dark:text-[#f2f0ea]'
                            }`}
                          >
                            <div className="flex items-center gap-2 min-w-0">
                              <span
                                className="w-2.5 h-2.5 rounded-full shrink-0"
                                style={{ backgroundColor: getTaskColor(t.title, t.color) }}
                              />
                              <span className="text-xs font-semibold truncate">{t.title}</span>
                            </div>
                            <span className="text-[11px] font-mono text-[#747878] dark:text-[#a1a1aa] shrink-0">
                              {t.dayId.toUpperCase()} {t.time}–{endT}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

              {/* Title field: shown for add_fixed, cancel_event, move_event, other (NOT unavailable) */}
              {changeType !== 'unavailable' && (
                <div className="flex flex-col gap-1.5">
                  <label className="text-xs font-semibold text-[#444748] dark:text-[#d1d5db]">
                    {changeType === 'other'
                      ? 'Describe what changed'
                      : changeType === 'move_event'
                      ? 'Activity title'
                      : changeType === 'cancel_event'
                      ? 'Activity title'
                      : 'Event title'}
                  </label>
                  {changeType === 'other' ? (
                    <textarea
                      rows={3}
                      value={changeTitle}
                      onChange={(e) => setChangeTitle(e.target.value)}
                      placeholder="e.g., I need Wednesday afternoon free for errands..."
                      className="w-full px-3 py-2.5 rounded-xl bg-[#f5f3ee] dark:bg-[#22242a] border border-black/[0.08] dark:border-white/[0.1] text-xs sm:text-sm text-[#1b1c19] dark:text-white focus:outline-none focus:ring-2 focus:ring-[#2e4faa]"
                    />
                  ) : (
                    <input
                      type="text"
                      value={changeTitle}
                      onChange={(e) => {
                        setChangeTitle(e.target.value);
                        if (selectedTargetOccKey) setSelectedTargetOccKey('');
                      }}
                      placeholder="e.g., Dentist Appointment"
                      className="min-h-[44px] w-full px-3 py-2 rounded-xl bg-[#f5f3ee] dark:bg-[#22242a] border border-black/[0.08] dark:border-white/[0.1] text-xs sm:text-sm text-[#1b1c19] dark:text-white focus:outline-none focus:ring-2 focus:ring-[#2e4faa]"
                    />
                  )}
                </div>
              )}

              {/* Day / Date selector: shown for add_fixed, cancel_event, move_event, unavailable */}
              {changeType !== 'other' && (
                <div className="flex flex-col gap-1.5">
                  <label className="text-xs font-semibold text-[#444748] dark:text-[#d1d5db]">
                    {changeType === 'move_event' ? 'New day or date' : 'Day or date'}
                  </label>
                  <div className="grid grid-cols-3 sm:grid-cols-4 gap-1.5">
                    {eligibleWeekDays.map((d) => {
                      const active = changeDateKey === d.dateKey;
                      return (
                        <button
                          key={d.dateKey}
                          type="button"
                          onClick={() => setChangeDateKey(d.dateKey)}
                          className={`min-h-[44px] px-2 py-1.5 rounded-xl border text-center transition-all cursor-pointer flex flex-col items-center justify-center ${
                            active
                              ? 'bg-[#2e4faa] text-white border-[#2e4faa] font-semibold'
                              : 'bg-[#f5f3ee] dark:bg-[#22242a] text-[#1b1c19] dark:text-[#f2f0ea] border-black/[0.06] dark:border-white/[0.08]'
                          }`}
                        >
                          <span className="text-xs font-semibold">{d.shortName}</span>
                          <span className="text-[10px] opacity-80">
                            {d.monthName} {d.dayNumber}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Start & End time fields */}
              {changeType !== 'other' && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <div className="flex flex-col gap-1">
                    <label className="text-xs font-semibold text-[#444748] dark:text-[#d1d5db]">
                      {changeType === 'move_event' ? 'New start time' : 'Start time'}
                    </label>
                    <input
                      type="time"
                      value={changeStart}
                      onChange={(e) => setChangeStart(e.target.value)}
                      className="min-h-[44px] px-3 py-2 rounded-xl bg-[#f5f3ee] dark:bg-[#22242a] border border-black/[0.08] dark:border-white/[0.1] font-mono text-xs sm:text-sm text-[#1b1c19] dark:text-white focus:outline-none focus:ring-2 focus:ring-[#2e4faa]"
                    />
                  </div>

                  {/* End time shown ONLY for add_fixed, move_event, unavailable (NOT cancel_event) */}
                  {changeType !== 'cancel_event' && (
                    <div className="flex flex-col gap-1">
                      <div className="flex items-center justify-between">
                        <label className="text-xs font-semibold text-[#444748] dark:text-[#d1d5db]">
                          {changeType === 'move_event' ? 'New end time' : 'End time'}
                        </label>
                        {changeType === 'unavailable' && (
                          <button
                            type="button"
                            onClick={() => {
                              setChangeStart('00:00');
                              setChangeEnd('23:59');
                            }}
                            className="text-[11px] font-semibold text-[#2e4faa] dark:text-[#7d9eff] hover:underline cursor-pointer"
                          >
                            All day
                          </button>
                        )}
                      </div>
                      <input
                        type="time"
                        value={changeEnd}
                        onChange={(e) => setChangeEnd(e.target.value)}
                        className="min-h-[44px] px-3 py-2 rounded-xl bg-[#f5f3ee] dark:bg-[#22242a] border border-black/[0.08] dark:border-white/[0.1] font-mono text-xs sm:text-sm text-[#1b1c19] dark:text-white focus:outline-none focus:ring-2 focus:ring-[#2e4faa]"
                      />
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Q3: Which activities stay exactly where they are? */}
          {step === 'q3' && (
            <div className="flex flex-col gap-2.5">
              <div>
                <h3 className="font-headline font-semibold text-sm sm:text-base text-[#1b1c19] dark:text-white">
                  Which activities stay exactly where they are?
                </h3>
                <p className="text-xs text-[#747878] dark:text-[#a1a1aa] mt-0.5">
                  Locked activities are always kept in place. Tap any other activity to keep it fixed too.
                </p>
              </div>

              {activeQuestionsTasks.length === 0 ? (
                <div className="p-4 rounded-xl bg-[#f5f3ee] dark:bg-[#22242a] text-xs text-[#747878] dark:text-[#a1a1aa]">
                  No existing activities on eligible days.
                </div>
              ) : (
                <div className="flex flex-col gap-1.5">
                  {activeQuestionsTasks.map((t) => {
                    const key = getTaskOccKey(t);
                    const isLocked = Boolean(t.locked);
                    const checked = isLocked || mustKeepKeys.includes(key);
                    const dur = durationToMinutes(t.duration, t.time, t.endTime);
                    const endT = t.endTime || minutesToTime(timeToMinutes(t.time) + dur);
                    return (
                      <button
                        key={key}
                        type="button"
                        disabled={isLocked}
                        onClick={() => toggleMustKeep(t)}
                        className={`min-h-[44px] w-full px-3 py-2 rounded-xl border text-left flex items-center justify-between gap-2 transition-all ${
                          isLocked
                            ? 'bg-[#f5f3ee]/80 dark:bg-[#22242a]/80 border-[#2e4faa]/30 opacity-75 cursor-not-allowed'
                            : checked
                            ? 'bg-[#2e4faa]/10 dark:bg-[#2e4faa]/25 border-[#2e4faa] cursor-pointer'
                            : 'bg-[#f5f3ee]/50 dark:bg-[#22242a]/50 border-black/[0.06] dark:border-white/[0.08] cursor-pointer'
                        }`}
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <span
                            className={`w-5 h-5 rounded-md flex items-center justify-center shrink-0 border ${
                              checked
                                ? 'bg-[#2e4faa] border-[#2e4faa] text-white'
                                : 'border-black/20 dark:border-white/20 bg-white dark:bg-[#18191d]'
                            }`}
                          >
                            {checked && (
                              <span className="material-symbols-outlined text-[14px]">check</span>
                            )}
                          </span>
                          <div className="flex flex-col min-w-0">
                            <span className="text-xs font-semibold text-[#1b1c19] dark:text-white truncate">
                              {t.title}
                            </span>
                            <span className="text-[11px] font-mono text-[#747878] dark:text-[#a1a1aa]">
                              {t.dayId.toUpperCase()} {t.time}–{endT}
                            </span>
                          </div>
                        </div>

                        {isLocked && (
                          <span className="flex items-center gap-1 text-[11px] font-semibold text-[#2e4faa] dark:text-[#7d9eff] shrink-0">
                            <span className="material-symbols-outlined text-[14px]">lock</span>
                            <span>Locked</span>
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* Q4: Which activities matter most? */}
          {step === 'q4' && (
            <div className="flex flex-col gap-2.5">
              <div>
                <h3 className="font-headline font-semibold text-sm sm:text-base text-[#1b1c19] dark:text-white">
                  Which activities matter most?
                </h3>
                <p className="text-xs text-[#747878] dark:text-[#a1a1aa] mt-0.5">
                  High-priority activities are protected first; Low-priority ones give up space first.
                </p>
              </div>

              {activeQuestionsTasks.length === 0 ? (
                <div className="p-4 rounded-xl bg-[#f5f3ee] dark:bg-[#22242a] text-xs text-[#747878] dark:text-[#a1a1aa]">
                  No existing activities on eligible days.
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  {activeQuestionsTasks.map((t) => {
                    const key = getTaskOccKey(t);
                    const isPinned = Boolean(t.locked) || mustKeepKeys.includes(key);
                    const currentPrio: PriorityLevel =
                      priorities[key] || (isPinned ? 'high' : 'normal');
                    return (
                      <div
                        key={key}
                        className="p-2.5 rounded-xl bg-[#f5f3ee]/70 dark:bg-[#22242a] border border-black/[0.06] dark:border-white/[0.08] flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <span
                            className="w-2.5 h-2.5 rounded-full shrink-0"
                            style={{ backgroundColor: getTaskColor(t.title, t.color) }}
                          />
                          <div className="flex flex-col min-w-0">
                            <span className="text-xs font-semibold text-[#1b1c19] dark:text-white truncate">
                              {t.title}
                            </span>
                            <span className="text-[10px] font-mono text-[#747878] dark:text-[#a1a1aa]">
                              {t.dayId.toUpperCase()} {t.time}
                              {t.locked ? ' · Locked' : ''}
                            </span>
                          </div>
                        </div>

                        <div className="grid grid-cols-3 gap-1.5 shrink-0">
                          {(['high', 'normal', 'low'] as const).map((lvl) => {
                            const active = currentPrio === lvl;
                            const label =
                              lvl === 'high' ? 'High' : lvl === 'normal' ? 'Normal' : 'Low';
                            return (
                              <button
                                key={lvl}
                                type="button"
                                onClick={() =>
                                  setPriorities((prev) => ({ ...prev, [key]: lvl }))
                                }
                                className={`min-h-[44px] px-3 py-1.5 rounded-lg text-xs font-semibold border transition-all cursor-pointer ${
                                  active
                                    ? lvl === 'high'
                                      ? 'bg-[#2e4faa] text-white border-[#2e4faa]'
                                      : lvl === 'low'
                                      ? 'bg-amber-600 text-white border-amber-600'
                                      : 'bg-[#1b1c19] dark:bg-white text-white dark:text-[#1b1c19] border-transparent'
                                    : 'bg-white dark:bg-[#18191d] text-[#444748] dark:text-[#a1a1aa] border-black/[0.08] dark:border-white/[0.1]'
                                }`}
                              >
                                {label}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* Q5: How should the AI free space? */}
          {step === 'q5' && (
            <div className="flex flex-col gap-2.5">
              <h3 className="font-headline font-semibold text-sm sm:text-base text-[#1b1c19] dark:text-white">
                How should the AI free space?
              </h3>
              <div className="flex flex-col gap-2">
                {(
                  [
                    {
                      id: 'move_then_remove',
                      title: 'Move activities first and remove only if nothing fits',
                      desc: 'Moves lower-priority items into open slots first, and drops the rest only when full.',
                    },
                    {
                      id: 'never_remove',
                      title: 'Never remove anything and list what does not fit',
                      desc: 'Keeps every activity in the list and offers up to 3 alternative slots for items that do not fit.',
                    },
                  ] as const
                ).map((opt) => {
                  const active = policy === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setPolicy(opt.id)}
                      className={`min-h-[44px] w-full p-3.5 rounded-xl border text-left flex flex-col gap-1 transition-all cursor-pointer ${
                        active
                          ? 'bg-[#2e4faa]/10 dark:bg-[#2e4faa]/25 border-[#2e4faa] text-[#1b1c19] dark:text-white'
                          : 'bg-[#f5f3ee]/60 dark:bg-[#22242a] border-black/[0.06] dark:border-white/[0.08] text-[#1b1c19] dark:text-[#f2f0ea]'
                      }`}
                    >
                      <span className="text-xs sm:text-sm font-semibold">{opt.title}</span>
                      <span className="text-[11px] text-[#747878] dark:text-[#a1a1aa]">
                        {opt.desc}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Q6: Buffer between activities */}
          {step === 'q6' && (
            <div className="flex flex-col gap-2.5">
              <h3 className="font-headline font-semibold text-sm sm:text-base text-[#1b1c19] dark:text-white">
                Buffer between activities
              </h3>
              <div className="grid grid-cols-3 gap-2">
                {([0, 10, 15] as const).map((mins) => {
                  const active = bufferMins === mins;
                  return (
                    <button
                      key={mins}
                      type="button"
                      onClick={() => setBufferMins(mins)}
                      className={`min-h-[44px] px-3 py-3 rounded-xl border font-semibold text-xs sm:text-sm transition-all cursor-pointer ${
                        active
                          ? 'bg-[#2e4faa] text-white border-[#2e4faa]'
                          : 'bg-[#f5f3ee]/70 dark:bg-[#22242a] text-[#1b1c19] dark:text-[#f2f0ea] border-black/[0.06] dark:border-white/[0.08]'
                      }`}
                    >
                      {mins} min
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Q7: Extra instructions (optional free text) */}
          {step === 'q7' && (
            <div className="flex flex-col gap-2.5">
              <div>
                <h3 className="font-headline font-semibold text-sm sm:text-base text-[#1b1c19] dark:text-white">
                  Extra instructions (optional)
                </h3>
                <p className="text-xs text-[#747878] dark:text-[#a1a1aa] mt-0.5" title={MANDATORY_USER_PRIORITY_INSTRUCTION}>
                  Any written instruction always outranks defaults. Leave blank to continue immediately.
                </p>
              </div>
              <textarea
                rows={4}
                value={extraInstructions}
                onChange={(e) => setExtraInstructions(e.target.value)}
                placeholder="e.g., Nothing after 18:00, keep Friday afternoon free..."
                className="w-full px-3 py-2.5 rounded-xl bg-[#f5f3ee] dark:bg-[#22242a] border border-black/[0.08] dark:border-white/[0.1] text-xs sm:text-sm text-[#1b1c19] dark:text-white focus:outline-none focus:ring-2 focus:ring-[#2e4faa]"
              />
            </div>
          )}

          {/* Loading */}
          {step === 'loading' && (
            <div className="py-12 flex flex-col items-center justify-center gap-3 text-center">
              <div className="w-9 h-9 border-3 border-[#2e4faa]/25 border-t-[#2e4faa] rounded-full animate-spin" />
              <p className="text-xs sm:text-sm font-medium text-[#444748] dark:text-[#d1d5db]">
                Rebuilding eligible days with {bufferMins}m buffers...
              </p>
            </div>
          )}

          {/* STEP 3: REPORT SCREEN */}
          {step === 'report' && report && (
            <div className="flex flex-col gap-4">
              {/* Live Counts Summary */}
              <div className="grid grid-cols-3 gap-2">
                <div className="p-2.5 rounded-xl bg-[#f5f3ee] dark:bg-[#22242a] border border-black/[0.05] dark:border-white/[0.06] text-center">
                  <div className="text-base font-bold text-[#2e4faa] dark:text-[#7d9eff]">
                    {counts.moved}
                  </div>
                  <div className="text-[11px] font-semibold text-[#747878] dark:text-[#a1a1aa]">
                    Moved
                  </div>
                </div>
                <div className="p-2.5 rounded-xl bg-[#f5f3ee] dark:bg-[#22242a] border border-black/[0.05] dark:border-white/[0.06] text-center">
                  <div className="text-base font-bold text-red-600 dark:text-red-400">
                    {counts.removed}
                  </div>
                  <div className="text-[11px] font-semibold text-[#747878] dark:text-[#a1a1aa]">
                    Removed
                  </div>
                </div>
                <div className="p-2.5 rounded-xl bg-[#f5f3ee] dark:bg-[#22242a] border border-black/[0.05] dark:border-white/[0.06] text-center">
                  <div className="text-base font-bold text-[#006b5e] dark:text-[#8df1de]">
                    {counts.kept}
                  </div>
                  <div className="text-[11px] font-semibold text-[#747878] dark:text-[#a1a1aa]">
                    Kept
                  </div>
                </div>
              </div>

              {/* Remaining Conflicts Warning (Highlighted in Red) */}
              {conflictDetails.length > 0 && (
                <div className="p-3 rounded-xl bg-red-500/10 border border-red-500/40 flex flex-col gap-1.5">
                  <div className="flex items-center gap-1.5 text-xs font-bold text-red-700 dark:text-red-300">
                    <span className="material-symbols-outlined text-[18px]">warning</span>
                    <span>
                      {conflictDetails.length} conflict{conflictDetails.length === 1 ? '' : 's'} must be resolved before accepting
                    </span>
                  </div>
                  {conflictDetails.map((c) => (
                    <p key={c.key} className="text-xs text-red-700 dark:text-red-300">
                      • {c.message}
                    </p>
                  ))}
                </div>
              )}

              {/* Section 1: Change applied. */}
              <div className="p-3.5 rounded-xl bg-[#2e4faa]/8 dark:bg-[#2e4faa]/15 border border-[#2e4faa]/25 flex flex-col gap-1">
                <span className="text-xs font-bold uppercase tracking-wide text-[#2e4faa] dark:text-[#7d9eff]">
                  Change applied.
                </span>
                <p className="text-xs sm:text-sm font-semibold text-[#1b1c19] dark:text-white">
                  {report.changeApplied}
                </p>
                {report.reasoning && (
                  <p className="text-[11px] text-[#747878] dark:text-[#a1a1aa]">
                    {report.reasoning}
                  </p>
                )}
              </div>

              {/* Section 2: Moved. */}
              <div className="flex flex-col gap-2">
                <h3 className="text-xs font-bold uppercase tracking-wide text-[#444748] dark:text-[#a1a1aa]">
                  Moved. ({report.moved.length})
                </h3>
                {report.moved.length === 0 ? (
                  <p className="text-xs text-[#747878] dark:text-[#a1a1aa]">
                    No existing activities needed to move.
                  </p>
                ) : (
                  report.moved.map((m) => {
                    const occKey = getOccKey(m.id, m.occurrenceDateKey || m.from.dateKey);
                    const isKeepingOrig = Boolean(keepOriginalMoves[occKey]);
                    const isRemovedAsBlocker = Boolean(extraRemovedKeys[occKey]);
                    const hasConflict = conflictingOccKeys.has(occKey);
                    const origTask = eligibleTasks.find((t) => getTaskOccKey(t) === occKey);
                    const blockers =
                      isKeepingOrig && hasConflict && origTask
                        ? getBlockersForSlot(origTask, m.from, simulatedTasks)
                        : [];

                    return (
                      <div
                        key={occKey}
                        className={`p-3 rounded-xl border flex flex-col gap-2 ${
                          hasConflict
                            ? 'bg-red-500/10 border-red-500/50'
                            : 'bg-[#f5f3ee]/70 dark:bg-[#22242a] border-black/[0.06] dark:border-white/[0.08]'
                        }`}
                      >
                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                          <div className="flex flex-col gap-0.5 min-w-0">
                            <span className="text-xs sm:text-sm font-semibold text-[#1b1c19] dark:text-white truncate">
                              {m.title}
                              {isRemovedAsBlocker && ' (Removed)'}
                            </span>
                            <span className="text-[11px] font-mono text-[#444748] dark:text-[#d1d5db]">
                              {formatSlotShort(m.from)} →{' '}
                              {isKeepingOrig
                                ? formatSlotShort(keptOriginalAltSlots[occKey] || m.from)
                                : formatSlotShort(m.to)}
                            </span>
                            <span className="text-[11px] text-[#747878] dark:text-[#a1a1aa]">
                              {m.reason}
                            </span>
                          </div>

                          <button
                            type="button"
                            onClick={() => handleToggleKeepOriginalMove(m)}
                            className={`min-h-[44px] px-3 py-2 rounded-xl text-xs font-semibold border transition-all shrink-0 cursor-pointer ${
                              isKeepingOrig
                                ? 'bg-[#006b5e] text-white border-[#006b5e]'
                                : 'bg-white dark:bg-[#18191d] text-[#1b1c19] dark:text-white border-black/[0.1] dark:border-white/[0.15]'
                            }`}
                          >
                            {isKeepingOrig ? 'Keeping original' : 'Keep original'}
                          </button>
                        </div>

                        {blockers.length > 0 && (
                          <div className="pt-2 border-t border-red-500/20 flex flex-col gap-1.5">
                            <span className="text-[11px] font-semibold text-red-700 dark:text-red-300">
                              Blocked in original slot by:
                            </span>
                            <div className="flex flex-wrap gap-1.5">
                              {blockers.map((b) =>
                                b.locked || b.id === '__added_fixed__' ? (
                                  <span
                                    key={getTaskOccKey(b)}
                                    className="px-2.5 py-1 rounded-lg bg-red-500/15 text-[11px] font-semibold text-red-800 dark:text-red-200"
                                  >
                                    {b.title} (Locked)
                                  </span>
                                ) : (
                                  <button
                                    key={getTaskOccKey(b)}
                                    type="button"
                                    onClick={() => handleRemoveBlockerInstead(b)}
                                    className="min-h-[44px] px-3 py-1.5 rounded-lg bg-red-600 hover:bg-red-700 text-white text-xs font-semibold cursor-pointer"
                                  >
                                    Remove &ldquo;{b.title}&rdquo; instead
                                  </button>
                                )
                              )}
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>

              {/* Section 3: Removed. */}
              <div className="flex flex-col gap-2">
                <h3 className="text-xs font-bold uppercase tracking-wide text-[#444748] dark:text-[#a1a1aa]">
                  Removed. ({report.removed.length})
                </h3>
                {report.removed.length === 0 ? (
                  <p className="text-xs text-[#747878] dark:text-[#a1a1aa]">
                    No activities removed.
                  </p>
                ) : (
                  report.removed.map((r) => {
                    const occKey = getOccKey(r.id, r.occurrenceDateKey || r.from?.dateKey);
                    const keptVal = keptRemovedSlots[occKey];
                    const isKept = Boolean(keptVal);
                    const hasConflict = conflictingOccKeys.has(occKey);
                    const origTask = eligibleTasks.find((t) => getTaskOccKey(t) === occKey);
                    const blockers =
                      keptVal === 'ORIGINAL_BLOCKED' && origTask && r.from
                        ? getBlockersForSlot(origTask, r.from, simulatedTasks)
                        : [];

                    return (
                      <div
                        key={occKey}
                        className={`p-3 rounded-xl border flex flex-col gap-2 ${
                          hasConflict || keptVal === 'ORIGINAL_BLOCKED'
                            ? 'bg-red-500/10 border-red-500/50'
                            : 'bg-[#f5f3ee]/70 dark:bg-[#22242a] border-black/[0.06] dark:border-white/[0.08]'
                        }`}
                      >
                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                          <div className="flex flex-col gap-0.5 min-w-0">
                            <span className="text-xs sm:text-sm font-semibold text-[#1b1c19] dark:text-white truncate">
                              {r.title}
                            </span>
                            {r.from && (
                              <span className="text-[11px] font-mono text-[#444748] dark:text-[#d1d5db]">
                                {keptVal && keptVal !== 'ORIGINAL_BLOCKED'
                                  ? `Kept at: ${formatSlotShort(keptVal)}`
                                  : `Slot: ${formatSlotShort(r.from)}`}
                              </span>
                            )}
                            <span className="text-[11px] text-[#747878] dark:text-[#a1a1aa]">
                              {r.reason} · Replaced by: {r.replacedBy}
                            </span>
                          </div>

                          <button
                            type="button"
                            onClick={() => handleToggleKeepRemoved(r)}
                            className={`min-h-[44px] px-3.5 py-2 rounded-xl text-xs font-semibold border transition-all shrink-0 cursor-pointer ${
                              isKept
                                ? 'bg-[#006b5e] text-white border-[#006b5e]'
                                : 'bg-white dark:bg-[#18191d] text-[#1b1c19] dark:text-white border-black/[0.1] dark:border-white/[0.15]'
                            }`}
                          >
                            {isKept ? 'Keep: ON' : 'Keep'}
                          </button>
                        </div>

                        {isKept && r.alternatives && r.alternatives.length > 0 && (
                          <div className="flex flex-wrap gap-1.5 pt-1">
                            {r.alternatives.slice(0, 3).map((alt, aIdx) => {
                              const active =
                                keptVal &&
                                keptVal !== 'ORIGINAL_BLOCKED' &&
                                keptVal.dateKey === alt.dateKey &&
                                keptVal.time === alt.time;
                              return (
                                <button
                                  key={`${occKey}-rem-alt-${aIdx}`}
                                  type="button"
                                  onClick={() => handleSelectAlternativeForRemoved(r, alt)}
                                  className={`min-h-[44px] px-2.5 py-1.5 rounded-lg text-[11px] font-mono font-semibold border cursor-pointer ${
                                    active
                                      ? 'bg-[#2e4faa] text-white border-[#2e4faa]'
                                      : 'bg-white dark:bg-[#18191d] text-[#1b1c19] dark:text-white border-black/[0.1] dark:border-white/[0.15]'
                                  }`}
                                >
                                  {alt.label || formatSlotShort(alt)}
                                </button>
                              );
                            })}
                          </div>
                        )}

                        {keptVal === 'ORIGINAL_BLOCKED' && (
                          <div className="pt-2 border-t border-red-500/20 flex flex-col gap-1.5">
                            <span className="text-[11px] font-semibold text-red-700 dark:text-red-300">
                              No free slot available. Blocking activities:
                            </span>
                            <div className="flex flex-wrap gap-1.5">
                              {blockers.map((b) =>
                                b.locked || b.id === '__added_fixed__' ? (
                                  <span
                                    key={getTaskOccKey(b)}
                                    className="px-2.5 py-1 rounded-lg bg-red-500/15 text-[11px] font-semibold text-red-800 dark:text-red-200"
                                  >
                                    {b.title} (Locked)
                                  </span>
                                ) : (
                                  <button
                                    key={getTaskOccKey(b)}
                                    type="button"
                                    onClick={() => handleRemoveBlockerInstead(b)}
                                    className="min-h-[44px] px-3 py-1.5 rounded-lg bg-red-600 hover:bg-red-700 text-white text-xs font-semibold cursor-pointer"
                                  >
                                    Remove &ldquo;{b.title}&rdquo; instead
                                  </button>
                                )
                              )}
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>

              {/* Section 4: Could not place. */}
              <div className="flex flex-col gap-2">
                <h3 className="text-xs font-bold uppercase tracking-wide text-[#444748] dark:text-[#a1a1aa]">
                  Could not place. ({report.unplaced.length})
                </h3>
                {report.unplaced.length === 0 ? (
                  <p className="text-xs text-[#747878] dark:text-[#a1a1aa]">
                    Everything fit or was handled above.
                  </p>
                ) : (
                  report.unplaced.map((u) => {
                    const occKey = getOccKey(u.id, u.occurrenceDateKey || u.from?.dateKey);
                    const chosen = unplacedChosenSlots[occKey];
                    const hasConflict = conflictingOccKeys.has(occKey);
                    const isRemovedAsBlocker = Boolean(extraRemovedKeys[occKey]);

                    return (
                      <div
                        key={occKey}
                        className={`p-3 rounded-xl border flex flex-col gap-2 ${
                          hasConflict
                            ? 'bg-red-500/10 border-red-500/50'
                            : 'bg-[#f5f3ee]/70 dark:bg-[#22242a] border-black/[0.06] dark:border-white/[0.08]'
                        }`}
                      >
                        <div className="flex flex-col gap-0.5">
                          <span className="text-xs sm:text-sm font-semibold text-[#1b1c19] dark:text-white">
                            {u.title}
                            {isRemovedAsBlocker && ' (Removed)'}
                          </span>
                          {u.from && (
                            <span className="text-[11px] font-mono text-[#444748] dark:text-[#d1d5db]">
                              {chosen
                                ? `Selected slot: ${formatSlotShort(chosen)}`
                                : `Original slot: ${formatSlotShort(u.from)}`}
                            </span>
                          )}
                          <span className="text-[11px] text-[#747878] dark:text-[#a1a1aa]">
                            {u.reason}
                          </span>
                        </div>

                        {u.alternatives && u.alternatives.length > 0 ? (
                          <div className="flex flex-wrap gap-1.5">
                            {u.alternatives.slice(0, 3).map((alt, aIdx) => {
                              const active =
                                chosen &&
                                chosen.dateKey === alt.dateKey &&
                                chosen.time === alt.time;
                              return (
                                <button
                                  key={`${occKey}-unp-alt-${aIdx}`}
                                  type="button"
                                  onClick={() => handleSelectAlternativeForUnplaced(u, alt)}
                                  className={`min-h-[44px] px-3 py-1.5 rounded-xl text-xs font-mono font-semibold border transition-all cursor-pointer ${
                                    active
                                      ? 'bg-[#2e4faa] text-white border-[#2e4faa]'
                                      : 'bg-white dark:bg-[#18191d] text-[#1b1c19] dark:text-white border-black/[0.1] dark:border-white/[0.15] hover:border-[#2e4faa]'
                                  }`}
                                >
                                  {alt.label || formatSlotShort(alt)}
                                </button>
                              );
                            })}
                          </div>
                        ) : (
                          <span className="text-[11px] text-red-600 dark:text-red-400">
                            No open slots found for this activity in the remaining week.
                          </span>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          )}
        </div>

        {/* Footer (Cancel button on EVERY screen + Back/Next or Accept) */}
        <div className="pt-3 border-t border-black/[0.06] dark:border-white/[0.08] flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="min-h-[44px] px-4 py-2 rounded-xl text-xs font-semibold text-[#444748] dark:text-[#a1a1aa] hover:bg-black/[0.05] dark:hover:bg-white/[0.06] transition-colors cursor-pointer"
            >
              Cancel
            </button>

            {step !== 'q1' && step !== 'loading' && step !== 'report' && (
              <button
                type="button"
                onClick={() => {
                  const idx = wizardStepOrder.indexOf(step);
                  if (idx > 0) setStep(wizardStepOrder[idx - 1]);
                }}
                className="min-h-[44px] px-4 py-2 rounded-xl text-xs font-semibold text-[#1b1c19] dark:text-white bg-[#f0eee9] dark:bg-[#25262c] hover:opacity-90 transition-colors cursor-pointer"
              >
                Back
              </button>
            )}

            {step === 'report' && (
              <button
                type="button"
                onClick={() => setStep('q7')}
                className="min-h-[44px] px-4 py-2 rounded-xl text-xs font-semibold text-[#1b1c19] dark:text-white bg-[#f0eee9] dark:bg-[#25262c] hover:opacity-90 transition-colors cursor-pointer"
              >
                Back
              </button>
            )}
          </div>

          {step === 'q2' && (
            <button
              type="button"
              onClick={handleQ2Next}
              className="min-h-[44px] px-5 py-2.5 rounded-xl bg-[#2e4faa] hover:bg-[#25418f] text-white font-headline font-semibold text-xs transition-all cursor-pointer"
            >
              Next
            </button>
          )}

          {(step === 'q3' || step === 'q4' || step === 'q5' || step === 'q6') && (
            <button
              type="button"
              onClick={() => {
                const idx = wizardStepOrder.indexOf(step);
                if (idx >= 0 && idx < wizardStepOrder.length - 1) {
                  setStep(wizardStepOrder[idx + 1]);
                }
              }}
              className="min-h-[44px] px-5 py-2.5 rounded-xl bg-[#2e4faa] hover:bg-[#25418f] text-white font-headline font-semibold text-xs transition-all cursor-pointer"
            >
              Next
            </button>
          )}

          {step === 'q7' && (
            <button
              type="button"
              disabled={isExtractingRules}
              onClick={handleSubmitExtraInstructions}
              className="min-h-[44px] px-5 py-2.5 rounded-xl bg-[#2e4faa] hover:bg-[#25418f] text-white font-headline font-semibold text-xs transition-all disabled:opacity-50 flex items-center gap-1.5 cursor-pointer"
            >
              {isExtractingRules ? (
                <>
                  <span className="w-3.5 h-3.5 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                  <span>Checking rules...</span>
                </>
              ) : (
                <>
                  <span className="material-symbols-outlined text-[16px]">autorenew</span>
                  <span>Recalculate Week</span>
                </>
              )}
            </button>
          )}

          {step === 'report' && (
            <button
              type="button"
              disabled={isApplying || conflictDetails.length > 0}
              onClick={handleAcceptReport}
              className="min-h-[44px] px-5 py-2.5 rounded-xl bg-[#2e4faa] hover:bg-[#25418f] text-white font-headline font-semibold text-xs transition-all disabled:opacity-40 disabled:cursor-not-allowed flex items-center gap-1.5 cursor-pointer"
            >
              {isApplying ? (
                <>
                  <span className="w-3.5 h-3.5 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                  <span>Applying...</span>
                </>
              ) : (
                <>
                  <span className="material-symbols-outlined text-[16px]">check</span>
                  <span>Accept Recalculation</span>
                </>
              )}
            </button>
          )}
        </div>
      </div>

      {/* Extra Instructions Rule Confirmation Modal (Q7) */}
      <RuleConfirmationModal
        isOpen={Boolean(pendingRuleBundle)}
        rules={pendingRuleBundle?.rules || []}
        unclearQuestions={pendingRuleBundle?.unclearQuestions || ([] as UnclearInstructionItem[])}
        confirmLabel="Confirm Rules & Recalculate"
        onConfirm={handleConfirmRulesModal}
        onCancel={() => setPendingRuleBundle(null)}
      />
    </div>
  );
};
