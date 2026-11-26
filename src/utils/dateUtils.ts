import { DayId, Task } from '../types';
import {
  UserRuleSpec,
  extractUserRulesDeterministic,
  isDayAndTimeAllowedByRules,
  resolveNearestUpcomingDate,
} from './userRules';

export interface CalendarDay {
  date: Date;
  dateKey: string; // "YYYY-MM-DD"
  dayId: DayId;
  dayName: string; // "Monday", etc.
  shortName: string; // "Mon", etc.
  monthName: string; // "Oct", etc.
  dayNumber: number; // 12, etc.
  year: number; // 2026
  fullDateStr: string; // "Monday, Oct 12"
  isToday: boolean;
  color: string;
}

export const DAY_COLORS: Record<DayId, string> = {
  mon: '#E8735A',
  tue: '#E9A23B',
  wed: '#8DB255',
  thu: '#3FA796',
  fri: '#4F86E8',
  sat: '#8B6FE0',
  sun: '#D9669A',
};

export const DAY_IDS: DayId[] = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

const MONTH_NAMES = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'
];

const FULL_MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
];

const FULL_DAY_NAMES = [
  'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'
];

const SHORT_DAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

/**
 * Returns the actual real current date in local time
 */
export function getRealToday(): Date {
  const d = new Date();
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

export const BASE_TODAY = getRealToday();

export function getTodayDayId(): DayId {
  const today = getRealToday();
  const day = today.getDay(); // 0 is Sun, 1 is Mon, ... 6 is Sat
  const idx = day === 0 ? 6 : day - 1; // 0 for Mon, 6 for Sun
  return DAY_IDS[idx];
}

/**
 * Returns the Monday date for the week containing the given date + offset in weeks
 */
export function getMondayOfWeek(referenceDate: Date = getRealToday(), weekOffset: number = 0): Date {
  const d = new Date(referenceDate);
  // In JS, getDay(): 0 is Sunday, 1 is Monday, ..., 6 is Saturday
  const day = d.getDay();
  const diffToMonday = day === 0 ? -6 : 1 - day; // Distance to previous/current Monday
  d.setDate(d.getDate() + diffToMonday + weekOffset * 7);
  d.setHours(0, 0, 0, 0);
  return d;
}

/**
 * Returns the 7 days of the week starting from the Monday calculated with weekOffset
 */
export function getWeekDays(referenceDate: Date = getRealToday(), weekOffset: number = 0): CalendarDay[] {
  const realToday = getRealToday();
  const monday = getMondayOfWeek(referenceDate, weekOffset);
  const days: CalendarDay[] = [];

  for (let i = 0; i < 7; i++) {
    const curDate = new Date(monday);
    curDate.setDate(monday.getDate() + i);

    const isToday =
      curDate.getFullYear() === realToday.getFullYear() &&
      curDate.getMonth() === realToday.getMonth() &&
      curDate.getDate() === realToday.getDate();

    const dayId = DAY_IDS[i];
    const yyyy = curDate.getFullYear();
    const mm = String(curDate.getMonth() + 1).padStart(2, '0');
    const dd = String(curDate.getDate()).padStart(2, '0');
    const dateKey = `${yyyy}-${mm}-${dd}`;

    days.push({
      date: curDate,
      dateKey,
      dayId,
      dayName: FULL_DAY_NAMES[i],
      shortName: SHORT_DAY_NAMES[i],
      monthName: MONTH_NAMES[curDate.getMonth()],
      dayNumber: curDate.getDate(),
      year: curDate.getFullYear(),
      fullDateStr: `${FULL_DAY_NAMES[i]}, ${MONTH_NAMES[curDate.getMonth()]} ${curDate.getDate()}`,
      isToday,
      color: DAY_COLORS[dayId],
    });
  }

  return days;
}

/**
 * Format week header range string cleanly:
 * e.g. "Oct 12 – 18, 2026", "Oct 26 – Nov 1, 2026", "Dec 28, 2026 – Jan 3, 2027"
 */
export function formatWeekRange(weekDays: CalendarDay[]): string {
  if (!weekDays || weekDays.length < 7) return '';

  const firstDay = weekDays[0];
  const lastDay = weekDays[6];

  const firstMonth = firstDay.monthName;
  const lastMonth = lastDay.monthName;
  const firstYear = firstDay.year;
  const lastYear = lastDay.year;

  if (firstYear !== lastYear) {
    return `${firstMonth} ${firstDay.dayNumber}, ${firstYear} – ${lastMonth} ${lastDay.dayNumber}, ${lastYear}`;
  }

  if (firstMonth !== lastMonth) {
    return `${firstMonth} ${firstDay.dayNumber} – ${lastMonth} ${lastDay.dayNumber}, ${firstYear}`;
  }

  return `${firstMonth} ${firstDay.dayNumber} – ${lastDay.dayNumber}, ${firstYear}`;
}

/**
 * Returns month calendar grid for a given year and month (0-indexed)
 */
export interface MonthGridDay {
  date: Date;
  dateKey: string;
  dayNumber: number;
  isCurrentMonth: boolean;
  isToday: boolean;
  dayId: DayId;
  color: string;
}

export function getMonthGrid(year: number, month: number): {
  monthName: string;
  year: number;
  days: MonthGridDay[];
} {
  const firstDayOfMonth = new Date(year, month, 1);
  const lastDayOfMonth = new Date(year, month + 1, 0);

  // Day of week for first day (0=Sun, 1=Mon, ..., 6=Sat)
  const startDay = firstDayOfMonth.getDay();
  // We want Monday=0, Sun=6
  const mondayOffset = startDay === 0 ? 6 : startDay - 1;

  const days: MonthGridDay[] = [];

  const realToday = getRealToday();
  // Previous month padding days
  for (let i = mondayOffset; i > 0; i--) {
    const d = new Date(year, month, 1 - i);
    const dayOfWeekIdx = (d.getDay() + 6) % 7;
    const dayId = DAY_IDS[dayOfWeekIdx];
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');

    days.push({
      date: d,
      dateKey: `${yyyy}-${mm}-${dd}`,
      dayNumber: d.getDate(),
      isCurrentMonth: false,
      isToday:
        d.getFullYear() === realToday.getFullYear() &&
        d.getMonth() === realToday.getMonth() &&
        d.getDate() === realToday.getDate(),
      dayId,
      color: DAY_COLORS[dayId],
    });
  }

  // Current month days
  for (let i = 1; i <= lastDayOfMonth.getDate(); i++) {
    const d = new Date(year, month, i);
    const dayOfWeekIdx = (d.getDay() + 6) % 7;
    const dayId = DAY_IDS[dayOfWeekIdx];
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');

    days.push({
      date: d,
      dateKey: `${yyyy}-${mm}-${dd}`,
      dayNumber: i,
      isCurrentMonth: true,
      isToday:
        d.getFullYear() === realToday.getFullYear() &&
        d.getMonth() === realToday.getMonth() &&
        d.getDate() === realToday.getDate(),
      dayId,
      color: DAY_COLORS[dayId],
    });
  }

  // Next month padding days to complete 7-day grid rows (multiples of 7, up to 35 or 42)
  const remaining = (7 - (days.length % 7)) % 7;
  for (let i = 1; i <= remaining; i++) {
    const d = new Date(year, month + 1, i);
    const dayOfWeekIdx = (d.getDay() + 6) % 7;
    const dayId = DAY_IDS[dayOfWeekIdx];
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');

    days.push({
      date: d,
      dateKey: `${yyyy}-${mm}-${dd}`,
      dayNumber: d.getDate(),
      isCurrentMonth: false,
      isToday:
        d.getFullYear() === realToday.getFullYear() &&
        d.getMonth() === realToday.getMonth() &&
        d.getDate() === realToday.getDate(),
      dayId,
      color: DAY_COLORS[dayId],
    });
  }

  return {
    monthName: FULL_MONTH_NAMES[month],
    year,
    days,
  };
}

/**
 * 48 30-minute intervals from 00:00 to 23:30
 */
export const HALF_HOUR_SLOTS: string[] = [];
for (let h = 0; h < 24; h++) {
  const hh = String(h).padStart(2, '0');
  HALF_HOUR_SLOTS.push(`${hh}:00`);
  HALF_HOUR_SLOTS.push(`${hh}:30`);
}

/**
 * Parse "HH:MM" to total minutes from midnight (0 to 1439)
 */
export function timeToMinutes(timeStr: string): number {
  if (!timeStr) return 0;
  const parts = timeStr.trim().split(':');
  const hours = parseInt(parts[0], 10) || 0;
  const minutes = parseInt(parts[1], 10) || 0;
  return hours * 60 + minutes;
}

/**
 * Convert minutes from midnight back to "HH:MM"
 */
export function minutesToTime(mins: number): string {
  const bounded = Math.max(0, Math.min(mins, 1439));
  const h = Math.floor(bounded / 60);
  const m = Math.floor(bounded % 60);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/**
 * Convert duration string or start/end times into duration minutes
 */
export function durationToMinutes(duration?: string, startTime?: string, endTime?: string): number {
  if (startTime && endTime) {
    const startM = timeToMinutes(startTime);
    const endM = timeToMinutes(endTime);
    if (endM > startM) {
      return endM - startM;
    }
  }

  if (!duration) return 60; // default 1 hour

  const d = duration.toLowerCase().trim();

  // match "1h30", "1h30m", "1h 30m"
  const hmMatch = d.match(/(\d+(?:\.\d+)?)\s*h\s*(\d+)(?:m)?/);
  if (hmMatch) {
    return Math.round(parseFloat(hmMatch[1]) * 60) + parseInt(hmMatch[2], 10);
  }

  let total = 0;

  // match "2h", "1.5h", "1h"
  const hMatch = d.match(/(\d+(?:\.\d+)?)\s*h/);
  if (hMatch) {
    total += Math.round(parseFloat(hMatch[1]) * 60);
  }
  const mMatch = d.match(/(\d+)\s*m/);
  if (mMatch) {
    total += parseInt(mMatch[1], 10);
  }

  if (total === 0) {
    const rawNum = parseInt(d, 10);
    if (!isNaN(rawNum)) total = rawNum;
  }

  return total > 0 ? total : 60;
}

/**
 * Curated harmonic palette for tasks (anti-slop, balanced, high legibility)
 */
export const TASK_COLOR_PALETTE = [
  '#006b5e', // Pine / Deep Teal
  '#d97706', // Warm Amber
  '#2563eb', // Royal Blue
  '#7c3aed', // Soft Purple
  '#d2624a', // Terracotta
  '#059669', // Emerald
  '#be185d', // Dusty Rose
  '#0284c7', // Sky Cyan
  '#475569', // Slate Steel
  '#ea580c', // Tangerine
  '#4f46e5', // Indigo
  '#4338ca', // Deep Violet
];

/**
 * Deterministically get the task color based on the task's title (case-insensitive)
 * or return the custom color if explicitly set on the task.
 */
export function getTaskColor(title?: string, customColor?: string): string {
  if (customColor) return customColor;
  if (!title) return TASK_COLOR_PALETTE[0];

  const normalized = title.trim().toLowerCase();
  let hash = 0;
  for (let i = 0; i < normalized.length; i++) {
    hash = (hash * 31 + normalized.charCodeAt(i)) >>> 0;
  }
  return TASK_COLOR_PALETTE[hash % TASK_COLOR_PALETTE.length];
}

/**
 * Parse a YYYY-MM-DD dateKey into a local Date (00:00:00)
 */
export function parseDateKey(dateKey: string): Date {
  const [y, m, d] = dateKey.split('-').map((v) => parseInt(v, 10));
  return new Date(y || 2026, (m || 1) - 1, d || 1, 0, 0, 0, 0);
}

/**
 * Format a local Date into YYYY-MM-DD
 */
export function formatDateKey(date: Date): string {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * Add signed days to a YYYY-MM-DD string safely
 */
export function addDaysToDateKey(dateKey: string, deltaDays: number): string {
  const d = parseDateKey(dateKey);
  d.setDate(d.getDate() + deltaDays);
  return formatDateKey(d);
}

/**
 * Get the DayId ('mon'..'sun') for any YYYY-MM-DD dateKey
 */
export function getDayIdFromDateKey(dateKey: string): DayId {
  const d = parseDateKey(dateKey);
  const idx = d.getDay() === 0 ? 6 : d.getDay() - 1;
  return DAY_IDS[idx];
}

/**
 * Compute full CalendarDay info from a YYYY-MM-DD dateKey
 */
export function buildCalendarDayFromDateKey(dateKey: string): CalendarDay {
  const realToday = getRealToday();
  const curDate = parseDateKey(dateKey);
  const idx = curDate.getDay() === 0 ? 6 : curDate.getDay() - 1;
  const dayId = DAY_IDS[idx];
  return {
    date: curDate,
    dateKey,
    dayId,
    dayName: FULL_DAY_NAMES[idx],
    shortName: SHORT_DAY_NAMES[idx],
    monthName: MONTH_NAMES[curDate.getMonth()],
    dayNumber: curDate.getDate(),
    year: curDate.getFullYear(),
    fullDateStr: `${FULL_DAY_NAMES[idx]}, ${MONTH_NAMES[curDate.getMonth()]} ${curDate.getDate()}`,
    isToday:
      curDate.getFullYear() === realToday.getFullYear() &&
      curDate.getMonth() === realToday.getMonth() &&
      curDate.getDate() === realToday.getDate(),
    color: DAY_COLORS[dayId],
  };
}

export interface ParsedRecurrenceSpec {
  onlyThisWeek: boolean;
  maxWeeks?: number;
  weekInterval: number;
  untilDateKey?: string;
}

const MONTH_LOOKUP: Record<string, number> = {
  jan: 0, january: 0,
  feb: 1, february: 1,
  mar: 2, march: 2,
  apr: 3, april: 3,
  may: 4,
  jun: 5, june: 5,
  jul: 6, july: 6,
  aug: 7, august: 7,
  sep: 8, sept: 8, september: 8,
  oct: 9, october: 9,
  nov: 10, november: 10,
  dec: 11, december: 11,
};

const WORD_NUMBERS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
  seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
};

/**
 * Parse natural language recurrence phrases from the user's description/notes:
 * Supports:
 * - "only this week" / "this week only" / "just this week"
 * - "for 4 weeks" / "for four weeks"
 * - "until December" / "until Dec 15" / "until 2026-12-31"
 * - "every other week" / "biweekly" / "bi-weekly" / "every 2 weeks"
 */
export function parseRecurrenceSpec(notes?: string, anchorDateKey?: string): ParsedRecurrenceSpec {
  const spec: ParsedRecurrenceSpec = {
    onlyThisWeek: false,
    weekInterval: 1,
  };
  if (!notes) return spec;

  const lower = notes.toLowerCase();

  // "only this week" / "this week only"
  if (/\b(only this week|this week only|just this week)\b/.test(lower)) {
    spec.onlyThisWeek = true;
  }

  // "every other week" / "biweekly" / "every N weeks"
  if (/\b(every other week|bi[-\s]?weekly|every\s+two\s+weeks|every\s+2\s+weeks)\b/.test(lower)) {
    spec.weekInterval = 2;
  } else {
    const everyNMatch = lower.match(/\bevery\s+(\d+)\s+weeks?\b/);
    if (everyNMatch) {
      const n = parseInt(everyNMatch[1], 10);
      if (n >= 2) spec.weekInterval = n;
    }
  }

  // "for 4 weeks" / "for four weeks"
  const forWeeksNum = lower.match(/\bfor\s+(\d+)\s+weeks?\b/);
  if (forWeeksNum) {
    spec.maxWeeks = Math.max(1, parseInt(forWeeksNum[1], 10));
  } else {
    const forWeeksWord = lower.match(
      /\bfor\s+(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s+weeks?\b/
    );
    if (forWeeksWord) {
      spec.maxWeeks = WORD_NUMBERS[forWeeksWord[1]];
    }
  }

  // "until YYYY-MM-DD"
  const isoUntil = lower.match(/\buntil\s+(\d{4}-\d{2}-\d{2})\b/);
  if (isoUntil) {
    spec.untilDateKey = isoUntil[1];
  } else {
    // "until December", "until Dec 15", "until December 2027", "until the end of December"
    const monthUntil = lower.match(
      /\buntil\s+(?:the\s+end\s+of\s+)?(january|jan|february|feb|march|mar|april|apr|may|june|jun|july|jul|august|aug|september|sept|sep|october|oct|november|nov|december|dec)(?:\s+(\d{1,2}))?(?:,?\s+(\d{4}))?\b/
    );
    if (monthUntil) {
      const targetMonth = MONTH_LOOKUP[monthUntil[1]];
      const anchor = anchorDateKey ? parseDateKey(anchorDateKey) : getRealToday();
      const dayNum = monthUntil[2] ? parseInt(monthUntil[2], 10) : undefined;
      const explicitYear = monthUntil[3] ? parseInt(monthUntil[3], 10) : undefined;
      spec.untilDateKey = resolveNearestUpcomingDate(targetMonth, dayNum, explicitYear, anchor);
    }
  }

  return spec;
}

/**
 * Compute whole-week delta between two Monday-aligned weeks for two YYYY-MM-DD dateKeys
 */
function getWeekDiff(anchorDateKey: string, targetDateKey: string): number {
  const anchorMon = getMondayOfWeek(parseDateKey(anchorDateKey), 0);
  const targetMon = getMondayOfWeek(parseDateKey(targetDateKey), 0);
  const msPerWeek = 7 * 24 * 60 * 60 * 1000;
  return Math.round((targetMon.getTime() - anchorMon.getTime()) / msPerWeek);
}

/**
 * Determines whether a task occurs on a specific calendar day.
 * Recurring activities appear automatically in all future weeks/months/years unless ended
 * by `recurrenceEndDate`, `excludedDates`, or natural-language phrases in `notes`.
 */
export function isTaskScheduledForDay(
  task: Task,
  day: { dayId: DayId; dateKey: string; dayNumber?: number }
): boolean {
  if (!task || !day) return false;

  // Check single-occurrence exclusions (from "This occurrence only" delete/override)
  if (task.excludedDates && task.excludedDates.includes(day.dateKey)) {
    return false;
  }

  // Check explicit recurrence cutoff ("All future occurrences" delete/split)
  if (task.recurrenceEndDate && day.dateKey > task.recurrenceEndDate) {
    return false;
  }

  const repeatMode = task.repeat || 'once';

  // Anchor check: occurrences start on or after anchor dateKey
  if (task.dateKey && day.dateKey < task.dateKey) {
    return false;
  }

  if (repeatMode === 'once') {
    return task.dateKey ? task.dateKey === day.dateKey : task.dayId === day.dayId;
  }

  // Parse natural-language rules from notes via the shared userRules module
  const noteRules = task.notes
    ? extractUserRulesDeterministic(task.notes, { targetHint: task.title?.toLowerCase() }).rules
    : [];
  if (noteRules.length > 0 && !isDayAndTimeAllowedByRules(task, day, noteRules)) {
    return false;
  }

  // Parse natural-language bounds from notes ("for 4 weeks", "until December", "only this week", "every other week")
  const spec = parseRecurrenceSpec(task.notes, task.dateKey || day.dateKey);

  if (spec.untilDateKey && day.dateKey > spec.untilDateKey) {
    return false;
  }

  if (task.dateKey) {
    const weekDiff = getWeekDiff(task.dateKey, day.dateKey);
    if (spec.onlyThisWeek && weekDiff !== 0) {
      return false;
    }
    if (spec.maxWeeks !== undefined && weekDiff >= spec.maxWeeks) {
      return false;
    }
    if (repeatMode === 'weekly' && spec.weekInterval > 1 && weekDiff % spec.weekInterval !== 0) {
      return false;
    }
  }

  if (repeatMode === 'weekly') {
    return task.dayId === day.dayId;
  }

  if (repeatMode === 'monthly') {
    if (task.dateKey) {
      const anchorDayNum = parseInt(task.dateKey.split('-')[2], 10);
      const targetDate = parseDateKey(day.dateKey);
      const daysInTargetMonth = new Date(
        targetDate.getFullYear(),
        targetDate.getMonth() + 1,
        0
      ).getDate();
      const effectiveTargetDay = Math.min(anchorDayNum, daysInTargetMonth);
      return targetDate.getDate() === effectiveTargetDay;
    }
    return task.dayId === day.dayId;
  }

  if (repeatMode === 'yearly') {
    if (task.dateKey) {
      const taskMonthDay = task.dateKey.slice(5); // "MM-DD"
      const targetMonthDay = day.dateKey.slice(5);
      return taskMonthDay === targetMonthDay;
    }
    return task.dayId === day.dayId;
  }

  return false;
}

/**
 * Checks if a task is completed on a specific day / dateKey
 */
export function isTaskCompletedOnDay(task: Task, dateKey?: string): boolean {
  if (!task) return false;
  if (dateKey && task.completedDates && task.completedDates.includes(dateKey)) {
    return true;
  }
  if (!task.repeat || task.repeat === 'once') {
    return Boolean(task.completed);
  }
  // For recurring tasks, only completedDates or legacy initial dateKey match
  if (dateKey && task.dateKey === dateKey && task.completed && (!task.completedDates || task.completedDates.length === 0)) {
    return true;
  }
  return false;
}

/**
 * Dynamically expands tasks (including recurring rules) into display occurrences for a set of days.
 * Keeps stored recurrence rules single-instance in state/DB while generating display items per view.
 */
export function expandTasksForDays(
  tasks: Task[],
  days: { dayId: DayId; dateKey: string; dayNumber?: number }[]
): Task[] {
  const expanded: Task[] = [];
  for (const day of days) {
    for (const task of tasks) {
      if (isTaskScheduledForDay(task, day)) {
        const completedOnDay = isTaskCompletedOnDay(task, day.dateKey);
        const isRecurring = Boolean(task.repeat && task.repeat !== 'once');
        expanded.push({
          ...task,
          dayId: day.dayId,
          dateKey: day.dateKey,
          occurrenceDateKey: day.dateKey,
          isRecurringInstance: isRecurring,
          completed: completedOnDay,
          status: completedOnDay ? 'completed' : task.status === 'active' ? 'active' : 'todo',
        });
      }
    }
  }
  return expanded;
}

/**
 * Strips runtime-only occurrence fields and undefined values prior to saving or persisting.
 */
export function stripRuntimeTaskFields(task: Task): Task {
  const clone: Record<string, any> = { ...task };
  delete clone.occurrenceDateKey;
  delete clone.isRecurringInstance;
  Object.keys(clone).forEach((k) => {
    if (clone[k] === undefined) {
      delete clone[k];
    }
  });
  return clone as Task;
}

/**
 * Get normalized [start, end] minute bounds for a task within a 24h day.
 */
export function getTaskIntervalMinutes(task: {
  time?: string;
  endTime?: string;
  duration?: string;
}): { start: number; end: number } {
  const start = timeToMinutes(task.time || '09:00');
  const dur = durationToMinutes(task.duration, task.time, task.endTime);
  const end = Math.min(1440, start + Math.max(5, dur));
  return { start, end };
}

/**
 * Returns true if [s1, e1) and [s2, e2) overlap cleanly.
 */
export function doTimeIntervalsOverlap(s1: number, e1: number, s2: number, e2: number): boolean {
  return s1 < e2 && s2 < e1;
}

/**
 * Find all placed activities (including recurring occurrences) on a target date that overlap
 * with a candidate task's [start, end) window.
 */
export function findOverlappingTasks(
  candidate: {
    id?: string;
    dayId: DayId;
    dateKey?: string;
    time: string;
    endTime?: string;
    duration?: string;
  },
  allTasks: Task[],
  targetDay: { dayId: DayId; dateKey: string },
  ignoreTaskIds: string[] = []
): Task[] {
  const dayOccurrences = expandTasksForDays(allTasks, [targetDay]);
  const candInterval = getTaskIntervalMinutes(candidate);

  return dayOccurrences
    .filter((occ) => {
      if (candidate.id && occ.id === candidate.id) return false;
      if (ignoreTaskIds.includes(occ.id)) return false;
      const occInterval = getTaskIntervalMinutes(occ);
      return doTimeIntervalsOverlap(candInterval.start, candInterval.end, occInterval.start, occInterval.end);
    })
    .sort((a, b) => timeToMinutes(a.time) - timeToMinutes(b.time));
}

export interface FreeSlotOption {
  start: number;
  end: number;
  time: string;
  endTime: string;
}

/**
 * Find the next N free slots on a day that fit `durationMinutes` cleanly around all placed tasks.
 */
export function findNextFreeSlots(
  dayOccurrences: Task[],
  durationMinutes: number,
  afterMinutes: number = 7 * 60,
  count: number = 3,
  ignoreTaskIds: string[] = [],
  ruleConstraints?: {
    task?: Task;
    day?: { dayId: DayId; dateKey: string };
    extraRules?: UserRuleSpec[];
  }
): FreeSlotOption[] {
  const activeTaskRules: UserRuleSpec[] = [];
  if (ruleConstraints?.extraRules) {
    activeTaskRules.push(...ruleConstraints.extraRules);
  }
  if (ruleConstraints?.task?.notes) {
    activeTaskRules.push(
      ...extractUserRulesDeterministic(ruleConstraints.task.notes, {
        targetHint: ruleConstraints.task.title?.toLowerCase(),
      }).rules
    );
  }

  if (
    ruleConstraints?.task &&
    ruleConstraints?.day &&
    activeTaskRules.length > 0 &&
    !isDayAndTimeAllowedByRules(ruleConstraints.task, ruleConstraints.day, activeTaskRules)
  ) {
    return [];
  }

  const intervals = dayOccurrences
    .filter((t) => !ignoreTaskIds.includes(t.id))
    .map((t) => getTaskIntervalMinutes(t));

  const results: FreeSlotOption[] = [];
  const startCursor = Math.max(0, Math.floor(afterMinutes / 30) * 30);
  const seenTimes = new Set<string>();

  // Search from afterMinutes up to end of day, then wrap from 07:00 earlier in the day
  const candidateStarts: number[] = [];
  for (let m = startCursor; m + durationMinutes <= 23 * 60 + 30; m += 30) {
    candidateStarts.push(m);
  }
  for (let m = 7 * 60; m < startCursor && m + durationMinutes <= 23 * 60 + 30; m += 30) {
    candidateStarts.push(m);
  }
  // If still fewer than needed, try early hours 00:00-07:00
  for (let m = 0; m < 7 * 60 && m + durationMinutes <= 23 * 60 + 30; m += 30) {
    candidateStarts.push(m);
  }

  for (const s of candidateStarts) {
    const e = s + durationMinutes;
    if (
      ruleConstraints?.task &&
      ruleConstraints?.day &&
      activeTaskRules.length > 0 &&
      !isDayAndTimeAllowedByRules(ruleConstraints.task, ruleConstraints.day, activeTaskRules, {
        start: s,
        end: e,
      })
    ) {
      continue;
    }
    const conflicts = intervals.some((iv) => doTimeIntervalsOverlap(s, e, iv.start, iv.end));
    if (!conflicts) {
      const tStr = minutesToTime(s);
      if (!seenTimes.has(tStr)) {
        seenTimes.add(tStr);
        results.push({
          start: s,
          end: e,
          time: tStr,
          endTime: minutesToTime(e),
        });
        if (results.length >= count) break;
      }
    }
  }

  return results;
}

