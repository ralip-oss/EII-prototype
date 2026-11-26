import React, { useState, useMemo, useEffect } from 'react';
import { DayId, Task } from '../types';
import {
  CalendarDay,
  buildCalendarDayFromDateKey,
  durationToMinutes,
  expandTasksForDays,
  findNextFreeSlots,
  getTaskIntervalMinutes,
  minutesToTime,
  timeToMinutes,
} from '../utils/dateUtils';

export interface OverlapResolutionPayload {
  type: 'keep-both' | 'move-new' | 'move-existing' | 'replace' | 'cancel';
  newSlot?: { dayId: DayId; dateKey: string; time: string; endTime: string };
  targetExistingTask?: Task;
}

interface OverlapDialogProps {
  isOpen: boolean;
  newTask: Task | null;
  overlaps: Task[];
  allTasks: Task[];
  weekDays: CalendarDay[];
  onResolve: (action: OverlapResolutionPayload) => void;
}

export const OverlapDialog: React.FC<OverlapDialogProps> = ({
  isOpen,
  newTask,
  overlaps,
  allTasks,
  weekDays,
  onResolve,
}) => {
  const [expandedPicker, setExpandedPicker] = useState<'none' | 'move-new' | 'move-existing'>('none');
  const [selectedDayKey, setSelectedDayKey] = useState<string>('');

  const currentOverlap = overlaps[0] || null;
  const conflictDateKey = currentOverlap?.dateKey || newTask?.dateKey || weekDays[0]?.dateKey || '';

  useEffect(() => {
    setExpandedPicker('none');
    setSelectedDayKey(conflictDateKey);
  }, [isOpen, currentOverlap?.id, conflictDateKey]);

  const conflictDayInfo = useMemo(
    () => (conflictDateKey ? buildCalendarDayFromDateKey(conflictDateKey) : null),
    [conflictDateKey]
  );

  // Day picker options based on conflict week
  const dayOptions = useMemo(() => {
    if (weekDays.length > 0 && conflictDateKey) {
      const matched = weekDays.find((d) => d.dateKey === conflictDateKey);
      if (matched) return weekDays;
    }
    if (conflictDateKey) {
      // Build 7 days around conflictDateKey
      const d = buildCalendarDayFromDateKey(conflictDateKey).date;
      const dow = d.getDay();
      const diffToMon = dow === 0 ? -6 : 1 - dow;
      const mon = new Date(d);
      mon.setDate(d.getDate() + diffToMon);
      const list: CalendarDay[] = [];
      for (let i = 0; i < 7; i++) {
        const cur = new Date(mon);
        cur.setDate(mon.getDate() + i);
        const yyyy = cur.getFullYear();
        const mm = String(cur.getMonth() + 1).padStart(2, '0');
        const dd = String(cur.getDate()).padStart(2, '0');
        list.push(buildCalendarDayFromDateKey(`${yyyy}-${mm}-${dd}`));
      }
      return list;
    }
    return weekDays;
  }, [weekDays, conflictDateKey]);

  const activePickerDay = useMemo(() => {
    return (
      dayOptions.find((d) => d.dateKey === selectedDayKey) ||
      dayOptions[0] ||
      (conflictDateKey ? buildCalendarDayFromDateKey(conflictDateKey) : null)
    );
  }, [dayOptions, selectedDayKey, conflictDateKey]);

  const nextFreeSlotsForMoveNew = useMemo(() => {
    if (!newTask || !activePickerDay) return [];
    const dayOccs = expandTasksForDays(allTasks, [activePickerDay]);
    const durMins = durationToMinutes(newTask.duration, newTask.time, newTask.endTime);
    const startSearch =
      activePickerDay.dateKey === conflictDateKey ? timeToMinutes(newTask.time || '07:00') + 30 : 7 * 60;
    return findNextFreeSlots(
      dayOccs,
      durMins,
      startSearch,
      3,
      newTask.id ? [newTask.id] : [],
      { task: newTask, day: activePickerDay }
    );
  }, [newTask, activePickerDay, allTasks, conflictDateKey]);

  const nextFreeSlotsForMoveExisting = useMemo(() => {
    if (!currentOverlap || !activePickerDay) return [];
    // Include candidate newTask as blocked too so moving existing doesn't collide with newTask
    const candidateBlocked: Task[] = newTask
      ? [
          {
            ...newTask,
            id: newTask.id || '__pending_new__',
          },
        ]
      : [];
    const combinedTasks = [
      ...allTasks.filter((t) => !newTask?.id || t.id !== newTask.id),
      ...candidateBlocked,
    ];
    const dayOccs = expandTasksForDays(combinedTasks, [activePickerDay]);
    const durMins = durationToMinutes(
      currentOverlap.duration,
      currentOverlap.time,
      currentOverlap.endTime
    );
    const startSearch =
      activePickerDay.dateKey === conflictDateKey
        ? timeToMinutes(currentOverlap.time || '07:00') + 30
        : 7 * 60;
    return findNextFreeSlots(
      dayOccs,
      durMins,
      startSearch,
      3,
      [currentOverlap.id],
      { task: currentOverlap, day: activePickerDay }
    );
  }, [currentOverlap, newTask, activePickerDay, allTasks, conflictDateKey]);

  if (!isOpen || !newTask || !currentOverlap) return null;

  const newInt = getTaskIntervalMinutes(newTask);
  const newStartStr = newTask.time || minutesToTime(newInt.start);
  const newEndStr = newTask.endTime || minutesToTime(newInt.end);

  const exInt = getTaskIntervalMinutes(currentOverlap);
  const exStartStr = currentOverlap.time || minutesToTime(exInt.start);
  const exEndStr = currentOverlap.endTime || minutesToTime(exInt.end);

  const dayName = conflictDayInfo?.dayName || currentOverlap.dayId;
  const isExistingLocked = Boolean(currentOverlap.locked);

  return (
    <div className="fixed inset-0 bg-black/55 dark:bg-black/75 backdrop-blur-[10px] z-[80] flex items-center justify-center p-3 sm:p-5 overflow-y-auto animate-fadeIn">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="overlap-dialog-title"
        className="relative w-full max-w-[520px] my-auto bg-white dark:bg-[#18191d] rounded-2xl p-5 sm:p-6 shadow-[0_24px_60px_-12px_rgba(27,28,25,0.3)] border border-black/[0.08] dark:border-white/[0.1] flex flex-col gap-4"
      >
        <div className="absolute top-0 left-0 right-0 h-1.5 rounded-t-2xl bg-amber-500" />

        {/* Header & Overlap count badge */}
        <div className="flex items-center justify-between pt-1 gap-2">
          <div className="flex items-center gap-2">
            <span className="material-symbols-outlined text-[22px] text-amber-600 dark:text-amber-400">
              warning
            </span>
            <h2
              id="overlap-dialog-title"
              className="font-headline font-semibold text-base sm:text-lg text-[#1b1c19] dark:text-white"
            >
              Schedule Overlap
            </h2>
          </div>

          {overlaps.length > 1 && (
            <span className="px-2.5 py-1 rounded-full bg-amber-500/15 text-amber-700 dark:text-amber-300 text-xs font-bold font-mono">
              1 of {overlaps.length} conflicts
            </span>
          )}
        </div>

        {/* If multiple activities overlap, list each one */}
        {overlaps.length > 1 && (
          <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/20 flex flex-col gap-1.5">
            <span className="text-[11px] font-bold uppercase tracking-wider text-amber-800 dark:text-amber-300">
              All overlapping activities ({overlaps.length}):
            </span>
            <ul className="flex flex-col gap-1 text-xs text-[#1b1c19] dark:text-[#f2f0ea]">
              {overlaps.map((ov, idx) => {
                const iv = getTaskIntervalMinutes(ov);
                return (
                  <li key={`${ov.id}-${idx}`} className="flex items-center gap-1.5">
                    <span className="font-mono text-[11px] text-amber-700 dark:text-amber-300">
                      {idx === 0 ? '▶' : '•'}
                    </span>
                    <span className="font-semibold flex items-center gap-1">
                      {ov.title}
                      {ov.locked && (
                        <span
                          className="material-symbols-outlined text-[14px] text-[#2e4faa] dark:text-[#7d9eff]"
                          title="Locked"
                        >
                          lock
                        </span>
                      )}
                    </span>
                    <span className="font-mono text-[11px] text-[#444748] dark:text-[#a1a1aa]">
                      ({ov.time || minutesToTime(iv.start)} to {ov.endTime || minutesToTime(iv.end)})
                    </span>
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        {/* Required 2-Line Dialog Message */}
        <div className="flex flex-col gap-2 bg-[#f5f3ee] dark:bg-[#212328] p-4 rounded-xl border border-black/[0.05] dark:border-white/[0.06]">
          <p className="text-sm font-semibold text-[#1b1c19] dark:text-white leading-relaxed">
            {newTask.title} ({newStartStr} to {newEndStr}) overlaps with{' '}
            <span className="inline-flex items-center gap-1 font-bold text-[#2e4faa] dark:text-[#7d9eff]">
              {currentOverlap.title}
              {isExistingLocked && (
                <span
                  className="material-symbols-outlined text-[16px] text-amber-600 dark:text-amber-400"
                  title="Locked activity"
                  aria-label="Locked activity"
                >
                  lock
                </span>
              )}
            </span>{' '}
            ({exStartStr} to {exEndStr}) on {dayName}.
          </p>
          <p className="text-sm font-medium text-[#444748] dark:text-[#d1d5db]">
            What do you want to do?
          </p>
        </div>

        {/* Decision Buttons (every button >= 44px tall for phone use) */}
        <div className="flex flex-col gap-2.5">
          {/* Option A: Keep both */}
          <button
            type="button"
            onClick={() => onResolve({ type: 'keep-both', targetExistingTask: currentOverlap })}
            className="w-full min-h-[44px] px-4 py-3 rounded-xl bg-[#f5f3ee] dark:bg-[#212328] hover:bg-[#eae8e3] dark:hover:bg-[#2a2c33] border border-black/[0.06] dark:border-white/[0.08] text-left text-xs sm:text-sm font-semibold text-[#1b1c19] dark:text-white flex items-center justify-between transition-colors cursor-pointer"
          >
            <span>Option A. Keep both.</span>
            <span className="material-symbols-outlined text-[18px] text-[#444748] dark:text-[#a1a1aa]">
              layers
            </span>
          </button>

          {/* Option B: Move the new activity */}
          <div className="flex flex-col gap-2">
            <button
              type="button"
              onClick={() =>
                setExpandedPicker(expandedPicker === 'move-new' ? 'none' : 'move-new')
              }
              className={`w-full min-h-[44px] px-4 py-3 rounded-xl border text-left text-xs sm:text-sm font-semibold flex items-center justify-between transition-colors cursor-pointer ${
                expandedPicker === 'move-new'
                  ? 'bg-[#2e4faa] text-white border-[#2e4faa]'
                  : 'bg-[#2e4faa]/10 hover:bg-[#2e4faa]/20 text-[#2e4faa] dark:text-[#7d9eff] border-[#2e4faa]/25'
              }`}
            >
              <span>Option B. Move the new activity.</span>
              <span className="material-symbols-outlined text-[18px]">
                {expandedPicker === 'move-new' ? 'expand_less' : 'schedule'}
              </span>
            </button>

            {expandedPicker === 'move-new' && (
              <div className="p-3 rounded-xl bg-[#f5f3ee] dark:bg-[#212328] border border-black/[0.06] dark:border-white/[0.08] flex flex-col gap-2.5 animate-fadeIn">
                <div className="flex flex-col gap-1">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-[#444748] dark:text-[#a1a1aa]">
                    Pick Day
                  </span>
                  <div className="grid grid-cols-7 gap-1">
                    {dayOptions.map((d) => (
                      <button
                        key={d.dateKey}
                        type="button"
                        onClick={() => setSelectedDayKey(d.dateKey)}
                        className={`min-w-0 px-0.5 min-h-[44px] rounded-lg text-[10px] sm:text-[11px] font-semibold flex flex-col items-center justify-center transition-colors cursor-pointer ${
                          activePickerDay?.dateKey === d.dateKey
                            ? 'bg-[#2e4faa] text-white'
                            : 'bg-white dark:bg-[#18191d] text-[#1b1c19] dark:text-white border border-black/[0.05] dark:border-white/[0.06]'
                        }`}
                      >
                        <span>{d.shortName}</span>
                        <span className="font-mono text-[10px] opacity-80">{d.dayNumber}</span>
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex flex-col gap-1.5">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-[#444748] dark:text-[#a1a1aa]">
                    Next 3 Free Slots ({activePickerDay?.dayName})
                  </span>
                  {nextFreeSlotsForMoveNew.length === 0 ? (
                    <span className="text-xs text-[#747878] dark:text-[#a1a1aa] italic py-1">
                      No free slots available on {activePickerDay?.dayName}. Pick another day.
                    </span>
                  ) : (
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                      {nextFreeSlotsForMoveNew.map((slot) => (
                        <button
                          key={slot.time}
                          type="button"
                          onClick={() =>
                            activePickerDay &&
                            onResolve({
                              type: 'move-new',
                              newSlot: {
                                dayId: activePickerDay.dayId,
                                dateKey: activePickerDay.dateKey,
                                time: slot.time,
                                endTime: slot.endTime,
                              },
                            })
                          }
                          className="min-h-[44px] px-3 py-2 rounded-xl bg-white dark:bg-[#18191d] hover:bg-[#2e4faa] hover:text-white border border-black/[0.08] dark:border-white/[0.1] text-xs font-mono font-bold text-[#1b1c19] dark:text-white transition-colors cursor-pointer"
                        >
                          {slot.time} – {slot.endTime}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Option C & Option D: Hidden if existing activity is locked */}
          {!isExistingLocked && (
            <>
              {/* Option C: Move the existing activity */}
              <div className="flex flex-col gap-2">
                <button
                  type="button"
                  onClick={() =>
                    setExpandedPicker(expandedPicker === 'move-existing' ? 'none' : 'move-existing')
                  }
                  className={`w-full min-h-[44px] px-4 py-3 rounded-xl border text-left text-xs sm:text-sm font-semibold flex items-center justify-between transition-colors cursor-pointer ${
                    expandedPicker === 'move-existing'
                      ? 'bg-[#006b5e] text-white border-[#006b5e]'
                      : 'bg-[#f5f3ee] dark:bg-[#212328] hover:bg-[#eae8e3] dark:hover:bg-[#2a2c33] border-black/[0.06] dark:border-white/[0.08] text-[#1b1c19] dark:text-white'
                  }`}
                >
                  <span>Option C. Move the existing activity.</span>
                  <span className="material-symbols-outlined text-[18px]">
                    {expandedPicker === 'move-existing' ? 'expand_less' : 'drive_file_move'}
                  </span>
                </button>

                {expandedPicker === 'move-existing' && (
                  <div className="p-3 rounded-xl bg-[#f5f3ee] dark:bg-[#212328] border border-black/[0.06] dark:border-white/[0.08] flex flex-col gap-2.5 animate-fadeIn">
                    <div className="flex flex-col gap-1">
                      <span className="text-[11px] font-semibold uppercase tracking-wider text-[#444748] dark:text-[#a1a1aa]">
                        Pick Day for "{currentOverlap.title}"
                      </span>
                      <div className="grid grid-cols-7 gap-1">
                        {dayOptions.map((d) => (
                          <button
                            key={d.dateKey}
                            type="button"
                            onClick={() => setSelectedDayKey(d.dateKey)}
                            className={`min-w-0 px-0.5 min-h-[44px] rounded-lg text-[10px] sm:text-[11px] font-semibold flex flex-col items-center justify-center transition-colors cursor-pointer ${
                              activePickerDay?.dateKey === d.dateKey
                                ? 'bg-[#006b5e] text-white'
                                : 'bg-white dark:bg-[#18191d] text-[#1b1c19] dark:text-white border border-black/[0.05] dark:border-white/[0.06]'
                            }`}
                          >
                            <span>{d.shortName}</span>
                            <span className="font-mono text-[10px] opacity-80">{d.dayNumber}</span>
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="flex flex-col gap-1.5">
                      <span className="text-[11px] font-semibold uppercase tracking-wider text-[#444748] dark:text-[#a1a1aa]">
                        Next 3 Free Slots ({activePickerDay?.dayName})
                      </span>
                      {nextFreeSlotsForMoveExisting.length === 0 ? (
                        <span className="text-xs text-[#747878] dark:text-[#a1a1aa] italic py-1">
                          No free slots available on {activePickerDay?.dayName}. Pick another day.
                        </span>
                      ) : (
                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                          {nextFreeSlotsForMoveExisting.map((slot) => (
                            <button
                              key={slot.time}
                              type="button"
                              onClick={() =>
                                activePickerDay &&
                                onResolve({
                                  type: 'move-existing',
                                  targetExistingTask: currentOverlap,
                                  newSlot: {
                                    dayId: activePickerDay.dayId,
                                    dateKey: activePickerDay.dateKey,
                                    time: slot.time,
                                    endTime: slot.endTime,
                                  },
                                })
                              }
                              className="min-h-[44px] px-3 py-2 rounded-xl bg-white dark:bg-[#18191d] hover:bg-[#006b5e] hover:text-white border border-black/[0.08] dark:border-white/[0.1] text-xs font-mono font-bold text-[#1b1c19] dark:text-white transition-colors cursor-pointer"
                            >
                              {slot.time} – {slot.endTime}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>

              {/* Option D: Replace the existing activity with the new one */}
              <button
                type="button"
                onClick={() =>
                  onResolve({ type: 'replace', targetExistingTask: currentOverlap })
                }
                className="w-full min-h-[44px] px-4 py-3 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/30 text-left text-xs sm:text-sm font-semibold text-amber-900 dark:text-amber-200 flex items-center justify-between transition-colors cursor-pointer"
              >
                <span>Option D. Replace the existing activity with the new one.</span>
                <span className="material-symbols-outlined text-[18px]">swap_horiz</span>
              </button>
            </>
          )}

          {/* Option E: Cancel the new activity */}
          <button
            type="button"
            onClick={() => onResolve({ type: 'cancel' })}
            className="w-full min-h-[44px] px-4 py-3 rounded-xl bg-red-500/10 hover:bg-red-500/20 border border-red-500/25 text-left text-xs sm:text-sm font-semibold text-red-700 dark:text-red-300 flex items-center justify-between transition-colors cursor-pointer"
          >
            <span>Option E. Cancel the new activity.</span>
            <span className="material-symbols-outlined text-[18px]">cancel</span>
          </button>
        </div>
      </div>
    </div>
  );
};
