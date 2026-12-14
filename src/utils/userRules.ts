import { DayId, Task } from '../types';

export const MANDATORY_USER_PRIORITY_INSTRUCTION =
  'The user description has the highest priority. Follow every instruction literally. Never add activities outside the dates or limits the user states. Never ignore a constraint. When an instruction is unclear, ask the user.';

export interface TimeLimitsSpec {
  earliestStart?: string; // "HH:MM" inclusive
  latestEnd?: string; // "HH:MM" inclusive
}

export interface RepeatPatternSpec {
  frequency?: 'once' | 'weekly' | 'monthly' | 'yearly';
  intervalWeeks?: number;
  maxWeeks?: number;
  onlyThisWeek?: boolean;
}

export interface UserRuleSpec {
  id: string;
  sourceText: string;
  targetActivity?: string; // 'all', 'classes', 'gym', etc.
  startDate?: string; // YYYY-MM-DD (inclusive)
  endDate?: string; // YYYY-MM-DD (inclusive)
  includedDays?: DayId[];
  excludedDays?: DayId[];
  excludedDates?: string[]; // YYYY-MM-DD
  activitiesToSkip?: string[];
  timeLimits?: TimeLimitsSpec;
  repeatPattern?: RepeatPatternSpec;
  otherConstraints?: string[];
  summary: string;
  enabled: boolean;
}

export interface UnclearInstructionItem {
  id: string;
  phrase: string;
  question: string;
}

export interface ExtractedRuleBundle {
  rules: UserRuleSpec[];
  unclearQuestions: UnclearInstructionItem[];
}

export interface RuleEnforcementReport {
  acceptedTasks: Task[];
  removedItems: { task: Task; reason: string }[];
  removedCount: number;
  cappedRecurringCount: number;
  appliedRuleCount: number;
  unfollowableInstructions: { ruleSummary: string; reason: string }[];
  summaryLine: string;
}

const ALL_DAY_IDS: DayId[] = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

const MONTH_MAP: Record<string, number> = {
  jan: 0,
  january: 0,
  feb: 1,
  february: 1,
  mar: 2,
  march: 2,
  apr: 3,
  april: 3,
  may: 4,
  jun: 5,
  june: 5,
  jul: 6,
  july: 6,
  aug: 7,
  august: 7,
  sep: 8,
  sept: 8,
  september: 8,
  oct: 9,
  october: 9,
  nov: 10,
  november: 10,
  dec: 11,
  december: 11,
};

const WORD_NUMS: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
};

const DAY_PATTERNS: [RegExp, DayId][] = [
  [/\b(mon|monday|mondays)\b/i, 'mon'],
  [/\b(tue|tues|tuesday|tuesdays)\b/i, 'tue'],
  [/\b(wed|wednesday|wednesdays)\b/i, 'wed'],
  [/\b(thu|thur|thurs|thursday|thursdays)\b/i, 'thu'],
  [/\b(fri|friday|fridays)\b/i, 'fri'],
  [/\b(sat|saturday|saturdays)\b/i, 'sat'],
  [/\b(sun|sunday|sundays)\b/i, 'sun'],
];

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function formatLocalDateKey(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function parseLocalDateKey(dateKey: string): Date {
  const [y, m, d] = dateKey.split('-').map((v) => parseInt(v, 10));
  return new Date(y || 2026, (m || 1) - 1, d || 1, 0, 0, 0, 0);
}

export function getDayIdForDate(d: Date): DayId {
  const idx = d.getDay() === 0 ? 6 : d.getDay() - 1;
  return ALL_DAY_IDS[idx];
}

export function hhmmToMins(t?: string): number {
  if (!t) return 0;
  const parts = t.trim().split(':');
  const h = parseInt(parts[0], 10) || 0;
  const m = parseInt(parts[1], 10) || 0;
  return h * 60 + m;
}

function durToMins(duration?: string, start?: string, end?: string): number {
  if (start && end) {
    const s = hhmmToMins(start);
    const e = hhmmToMins(end);
    if (e > s) return e - s;
  }
  if (!duration) return 60;
  const d = duration.toLowerCase().trim();
  const hm = d.match(/(\d+(?:\.\d+)?)\s*h\s*(\d+)(?:m)?/);
  if (hm) return Math.round(parseFloat(hm[1]) * 60) + parseInt(hm[2], 10);
  let total = 0;
  const h = d.match(/(\d+(?:\.\d+)?)\s*h/);
  if (h) total += Math.round(parseFloat(h[1]) * 60);
  const m = d.match(/(\d+)\s*m/);
  if (m) total += parseInt(m[1], 10);
  if (total === 0) {
    const num = parseInt(d, 10);
    if (!isNaN(num)) total = num;
  }
  return total > 0 ? total : 60;
}

/**
 * Resolves a month (0..11) + optional day + optional year into YYYY-MM-DD.
 * When year is missing, chooses the nearest upcoming date relative to refDate.
 */
export function resolveNearestUpcomingDate(
  monthIdx: number,
  dayNum?: number,
  explicitYear?: number,
  refDate: Date = new Date()
): string {
  const today = new Date(refDate.getFullYear(), refDate.getMonth(), refDate.getDate());
  let year = explicitYear ?? today.getFullYear();

  if (dayNum === undefined) {
    // Named month without a day ("until December") -> end of that month
    if (explicitYear === undefined) {
      const candidateEndOfMonth = new Date(year, monthIdx + 1, 0);
      if (candidateEndOfMonth < today) {
        year += 1;
      }
    }
    const lastDay = new Date(year, monthIdx + 1, 0);
    return formatLocalDateKey(lastDay);
  }

  if (explicitYear === undefined) {
    const maxDays = new Date(year, monthIdx + 1, 0).getDate();
    const clampedDay = Math.min(Math.max(1, dayNum), maxDays);
    const candidate = new Date(year, monthIdx, clampedDay);
    if (candidate < today) {
      year += 1;
    }
  }

  const maxDaysFinal = new Date(year, monthIdx + 1, 0).getDate();
  const clampedFinal = Math.min(Math.max(1, dayNum), maxDaysFinal);
  return formatLocalDateKey(new Date(year, monthIdx, clampedFinal));
}

function parseTimeToken(raw: string): string | undefined {
  const cleaned = raw.trim().toLowerCase();
  const m = cleaned.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/);
  if (!m) return undefined;
  let hour = parseInt(m[1], 10);
  const min = m[2] ? parseInt(m[2], 10) : 0;
  const mer = m[3];
  if (min < 0 || min > 59) return undefined;
  if (mer === 'pm' && hour < 12) hour += 12;
  if (mer === 'am' && hour === 12) hour = 0;
  if (!mer && hour > 23) return undefined;
  if (mer && (hour < 0 || hour > 23)) return undefined;
  return `${pad2(hour)}:${pad2(min)}`;
}

function extractDaysFromText(text: string): DayId[] {
  const found: DayId[] = [];
  for (const [regex, dayId] of DAY_PATTERNS) {
    if (regex.test(text) && !found.includes(dayId)) {
      found.push(dayId);
    }
  }
  if (/\bweekends?\b/i.test(text)) {
    (['sat', 'sun'] as DayId[]).forEach((d) => {
      if (!found.includes(d)) found.push(d);
    });
  }
  if (/\bweekdays?\b/i.test(text)) {
    (['mon', 'tue', 'wed', 'thu', 'fri'] as DayId[]).forEach((d) => {
      if (!found.includes(d)) found.push(d);
    });
  }
  return found;
}

const MONTH_NAME_REGEX_PART =
  '(january|jan|february|feb|march|mar|april|apr|may|june|jun|july|jul|august|aug|september|sept|sep|october|oct|november|nov|december|dec)';

function parseDateExpression(
  text: string,
  refDate: Date
): { dateKey?: string; ambiguousPhrase?: string } {
  // 1. Explicit ISO YYYY-MM-DD
  const iso = text.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  if (iso) return { dateKey: iso[1] };

  // 2. "Month DD(, YYYY)?" or "the end of Month"
  const monthFirst = new RegExp(
    `\\b(?:the\\s+end\\s+of\\s+)?${MONTH_NAME_REGEX_PART}(?:\\s+(\\d{1,2})(?:st|nd|rd|th)?)?(?:,?\\s+(\\d{4}))?\\b`,
    'i'
  );
  const m1 = text.match(monthFirst);
  if (m1) {
    const monthIdx = MONTH_MAP[m1[1].toLowerCase()];
    const dayNum = m1[2] ? parseInt(m1[2], 10) : undefined;
    const explicitYear = m1[3] ? parseInt(m1[3], 10) : undefined;
    return {
      dateKey: resolveNearestUpcomingDate(monthIdx, dayNum, explicitYear, refDate),
    };
  }

  // 3. "DD (of) Month (YYYY)?" e.g., "15 December" or "15th of Dec"
  const dayFirst = new RegExp(
    `\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH_NAME_REGEX_PART}(?:,?\\s+(\\d{4}))?\\b`,
    'i'
  );
  const m2 = text.match(dayFirst);
  if (m2) {
    const dayNum = parseInt(m2[1], 10);
    const monthIdx = MONTH_MAP[m2[2].toLowerCase()];
    const explicitYear = m2[3] ? parseInt(m2[3], 10) : undefined;
    return {
      dateKey: resolveNearestUpcomingDate(monthIdx, dayNum, explicitYear, refDate),
    };
  }

  // 4. Numeric slash date MM/DD or DD/MM
  const slash = text.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/);
  if (slash) {
    const a = parseInt(slash[1], 10);
    const b = parseInt(slash[2], 10);
    let y: number | undefined;
    if (slash[3]) {
      const yr = parseInt(slash[3], 10);
      y = yr < 100 ? 2000 + yr : yr;
    }
    if (a > 12 && b >= 1 && b <= 12) {
      return { dateKey: resolveNearestUpcomingDate(b - 1, a, y, refDate) };
    }
    if (b > 12 && a >= 1 && a <= 12) {
      return { dateKey: resolveNearestUpcomingDate(a - 1, b, y, refDate) };
    }
    if (a >= 1 && a <= 12 && b >= 1 && b <= 12 && a !== b) {
      return { ambiguousPhrase: slash[0] };
    }
    if (a === b && a >= 1 && a <= 12) {
      return { dateKey: resolveNearestUpcomingDate(a - 1, b, y, refDate) };
    }
  }

  return {};
}

const NON_TARGET_WORDS = new Set([
  'i',
  "i'm",
  'im',
  'i am',
  'we',
  "we're",
  'you',
  'they',
  'it',
  'there',
  'please',
  'sorry',
  'note',
  'actually',
  'currently',
  'this week',
  'current week',
  'next week',
  'day',
  'days',
  'two days',
  '2 days',
  'three days',
  '3 days',
  'those days',
  'these days',
  'on',
  'in',
  'for',
  'during',
  'also',
  'and',
  'but',
  'that',
  'which',
]);

function inferTargetFromPrefix(prefixText: string, defaultTarget?: string): string | undefined {
  const cleaned = prefixText
    .trim()
    .toLowerCase()
    .replace(/^(?:and|but|so|also|please|note that|currently|for now)\s+/i, '')
    .replace(/^(all\s+of\s+|all\s+|my\s+|the\s+)/, '')
    .replace(/\b(are|is|am|were|was|will|would|should|must|can|cannot|can't|couldn't|do|does|did|have|has|aren't|isn't)\b.*$/i, '')
    .replace(/[,:;]+$/, '')
    .trim();

  if (!cleaned || NON_TARGET_WORDS.has(cleaned)) return defaultTarget;
  if (/\b(everything|anything|all activities|all events|all tasks|schedule|nothing)\b/.test(cleaned)) {
    return 'all';
  }
  if (/\b(classes?|courses?|lectures?|lessons?|school|university|uni|subjects?)\b/.test(cleaned)) {
    return 'classes';
  }
  // Short clean activity phrase (<= 4 words)
  const words = cleaned.split(/\s+/).filter(Boolean);
  if (words.length >= 1 && words.length <= 4 && !words.every((w) => NON_TARGET_WORDS.has(w))) {
    return words.join(' ');
  }
  return defaultTarget;
}

export function summarizeRule(rule: Partial<UserRuleSpec>): string {
  const scopeLabel =
    !rule.targetActivity || rule.targetActivity === 'all'
      ? 'All activities'
      : rule.targetActivity.charAt(0).toUpperCase() + rule.targetActivity.slice(1);

  const parts: string[] = [];
  if (rule.startDate) parts.push(`start on ${rule.startDate}`);
  if (rule.endDate) parts.push(`end on ${rule.endDate} (inclusive)`);
  if (rule.includedDays && rule.includedDays.length > 0) {
    parts.push(`only on ${rule.includedDays.map((d) => d.toUpperCase()).join(', ')}`);
  }
  if (rule.excludedDays && rule.excludedDays.length > 0) {
    parts.push(`not on ${rule.excludedDays.map((d) => d.toUpperCase()).join(', ')}`);
  }
  if (rule.excludedDates && rule.excludedDates.length > 0) {
    parts.push(`skip dates: ${rule.excludedDates.join(', ')}`);
  }
  if (rule.activitiesToSkip && rule.activitiesToSkip.length > 0) {
    parts.push(`skip: ${rule.activitiesToSkip.join(', ')}`);
  }
  if (rule.timeLimits?.earliestStart && rule.timeLimits?.latestEnd) {
    parts.push(`only between ${rule.timeLimits.earliestStart} and ${rule.timeLimits.latestEnd}`);
  } else if (rule.timeLimits?.earliestStart) {
    parts.push(`nothing before ${rule.timeLimits.earliestStart}`);
  } else if (rule.timeLimits?.latestEnd) {
    parts.push(`nothing after ${rule.timeLimits.latestEnd}`);
  }
  if (rule.repeatPattern?.onlyThisWeek) {
    parts.push('only this week');
  } else if (rule.repeatPattern?.maxWeeks) {
    parts.push(`for ${rule.repeatPattern.maxWeeks} weeks`);
  } else if (rule.repeatPattern?.intervalWeeks && rule.repeatPattern.intervalWeeks > 1) {
    parts.push(`every ${rule.repeatPattern.intervalWeeks} weeks`);
  } else if (rule.repeatPattern?.frequency && rule.repeatPattern.frequency !== 'weekly') {
    parts.push(`repeat ${rule.repeatPattern.frequency}`);
  }
  if (rule.otherConstraints && rule.otherConstraints.length > 0) {
    parts.push(...rule.otherConstraints);
  }

  if (parts.length === 0) return rule.summary || rule.sourceText || 'User constraint';
  return `${scopeLabel}: ${parts.join('; ')}`;
}

/**
 * Deterministic extractor for user rules across any text input.
 * Runs cleanly without network calls and backs up AI extraction.
 */
export function extractUserRulesDeterministic(
  texts: string | string[],
  context?: { targetHint?: string; refDate?: Date }
): ExtractedRuleBundle {
  const refDate = context?.refDate || new Date();
  const textArray = Array.isArray(texts) ? texts : [texts];
  const rules: UserRuleSpec[] = [];
  const unclearQuestions: UnclearInstructionItem[] = [];

  const rawJoined = textArray.map((t) => (t || '').trim()).filter(Boolean);
  if (rawJoined.length === 0) return { rules: [], unclearQuestions: [] };

  // Split into sentence-level clauses, plus commas introducing a new rule trigger
  const clauses: string[] = [];
  rawJoined.forEach((txt) => {
    txt
      .split(/(?<=[.!?\n;])\s+|\n+|;+/)
      .flatMap((seg) =>
        seg.split(
          /,\s+(?=(?:not\s|never\s|no\s|nothing\s|skip\s|avoid\s|except\s|only\s|until\s|finish|end|start|from\s|after\s|before\s|between\s|for\s|every\s|unavailable|can'?t\s|cannot\s|don'?t\s|do\s+not\s|should\s+not\s))/i
        )
      )
      .map((s) => s.trim().replace(/[.!?]+$/, '').trim())
      .filter(Boolean)
      .forEach((c) => clauses.push(c));
  });

  clauses.forEach((clause, idx) => {
    const lower = clause.toLowerCase();
    let matchedAnything = false;
    let matchedExcludedDate = false;
    let matchedIncludedDays = false;

    // 0. Detect explicit vague/ambiguous phrases first (Step 4: Ask, never guess)
    if (
      /\b(finish|end|stop|until|start|from)\s+(next month|soon|later|sometime|eventually|next year|a bit|the holidays?)\b/i.test(
        lower
      )
    ) {
      unclearQuestions.push({
        id: `unclear-date-${idx}-${Date.now()}`,
        phrase: clause,
        question: `What exact date did you mean in "${clause}"?`,
      });
      return;
    }
    if (/\b(maybe|perhaps|not sure|possibly|either\s+\w+\s+or\s+\w+)\b/i.test(lower)) {
      unclearQuestions.push({
        id: `unclear-vague-${idx}-${Date.now()}`,
        phrase: clause,
        question: `Please clarify what rule to apply for "${clause}".`,
      });
      return;
    }

    // 1. Check End Date clauses ("finish on/by Dec 15", "until December 15", "stop after Dec 15", "no classes after Dec 15")
    const endTrigger = clause.match(
      /^(.*?)\b(?:finish(?:es|ed)?(?:\s+on|\s+by)?|end(?:s|ed)?(?:\s+on|\s+by)?|stop(?:s|ped)?(?:\s+on|\s+at|\s+after)?|until|through|thru|last\s+day\s+(?:is\s+)?|no\s+more\s+.*?\s+after|not\s+after)\s+(.+)$/i
    );
    if (endTrigger) {
      const rightSide = endTrigger[2].trim();
      const parsed = parseDateExpression(rightSide, refDate);
      if (parsed.ambiguousPhrase) {
        unclearQuestions.push({
          id: `unclear-slash-${idx}`,
          phrase: clause,
          question: `In "${clause}", is "${parsed.ambiguousPhrase}" Month/Day or Day/Month? Please write the month name.`,
        });
        return;
      }
      if (parsed.dateKey) {
        const target = inferTargetFromPrefix(endTrigger[1], context?.targetHint || 'all');
        const rule: UserRuleSpec = {
          id: `rule-end-${idx}-${rules.length}`,
          sourceText: clause,
          targetActivity: target,
          endDate: parsed.dateKey,
          enabled: true,
          summary: '',
        };
        rule.summary = summarizeRule(rule);
        rules.push(rule);
        matchedAnything = true;
      }
    }

    // 2. Check Start Date clauses ("start on Jan 5", "from December 1")
    const startTrigger = clause.match(
      /^(.*?)\b(?:start(?:s|ing)?(?:\s+on|\s+from)?|begin(?:s|ning)?(?:\s+on|\s+from)?|from)\s+(.+)$/i
    );
    if (startTrigger) {
      const rightSide = startTrigger[2].trim();
      // Make sure rightSide starts with/contains a date rather than a time ("from 10:00")
      const looksLikeTimeOnly = /^\d{1,2}(:\d{2})?\s*(am|pm)?\b/i.test(rightSide);
      if (!looksLikeTimeOnly) {
        const parsed = parseDateExpression(rightSide, refDate);
        if (parsed.ambiguousPhrase) {
          unclearQuestions.push({
            id: `unclear-start-slash-${idx}`,
            phrase: clause,
            question: `In "${clause}", please clarify the exact date for "${parsed.ambiguousPhrase}".`,
          });
          return;
        }
        if (parsed.dateKey) {
          const target = inferTargetFromPrefix(startTrigger[1], context?.targetHint || 'all');
          const rule: UserRuleSpec = {
            id: `rule-start-${idx}-${rules.length}`,
            sourceText: clause,
            targetActivity: target,
            startDate: parsed.dateKey,
            enabled: true,
            summary: '',
          };
          rule.summary = summarizeRule(rule);
          rules.push(rule);
          matchedAnything = true;
        }
      }
    }

    // 3. Check Excluded Dates ("not on Dec 10", "skip Dec 12", "off on 2026-12-25")
    const exclDateMatch = clause.match(
      /^(.*?)\b(?:not\s+on|skip|off\s+on|except(?:\s+on)?|no\s+.*?\s+on|holiday\s+on)\s+(.+)$/i
    );
    if (exclDateMatch) {
      const parsed = parseDateExpression(exclDateMatch[2], refDate);
      if (parsed.dateKey) {
        const target = inferTargetFromPrefix(exclDateMatch[1], context?.targetHint || 'all');
        const rule: UserRuleSpec = {
          id: `rule-exdate-${idx}-${rules.length}`,
          sourceText: clause,
          targetActivity: target,
          excludedDates: [parsed.dateKey],
          enabled: true,
          summary: '',
        };
        rule.summary = summarizeRule(rule);
        rules.push(rule);
        matchedAnything = true;
        matchedExcludedDate = true;
      }
    }

    // 4. Check Included Days ("gym only on Tuesdays and Thursdays")
    const onlyDaysMatch = clause.match(
      /^(.*?)\b(?:only(?:\s+on)?|strictly(?:\s+on)?)\s+(.+)$/i
    );
    if (onlyDaysMatch && !/\bonly\s+this\s+week\b/i.test(clause)) {
      const days = extractDaysFromText(onlyDaysMatch[2]);
      if (days.length > 0) {
        const target = inferTargetFromPrefix(onlyDaysMatch[1], context?.targetHint || 'all');
        const rule: UserRuleSpec = {
          id: `rule-incdays-${idx}-${rules.length}`,
          sourceText: clause,
          targetActivity: target,
          includedDays: days,
          enabled: true,
          summary: '',
        };
        rule.summary = summarizeRule(rule);
        rules.push(rule);
        matchedAnything = true;
        matchedIncludedDays = true;
      }
    } else if (/\bonly\b/i.test(lower) && !/\bonly\s+this\s+week\b/i.test(lower)) {
      // e.g. "on Tuesdays and Thursdays only"
      const days = extractDaysFromText(clause);
      if (days.length > 0) {
        const beforeDays = clause.split(/\b(?:on\s+)?(?:mon|tue|wed|thu|fri|sat|sun|weekend|weekday)/i)[0];
        const target = inferTargetFromPrefix(beforeDays, context?.targetHint || 'all');
        const rule: UserRuleSpec = {
          id: `rule-incdays2-${idx}-${rules.length}`,
          sourceText: clause,
          targetActivity: target,
          includedDays: days,
          enabled: true,
          summary: '',
        };
        rule.summary = summarizeRule(rule);
        rules.push(rule);
        matchedAnything = true;
        matchedIncludedDays = true;
      }
    }

    // 5. Check Excluded Days (forward: "not on Fridays", "can't do Fri/Sat", "no gym on Friday", "unavailable on Mon",
    //    or backward: "Friday and Saturday aren't available" / "Fri and Sat not available")
    const exclDaysTrigger = clause.match(
      /^(.*?)\b(?:not\s+available(?:\s+on)?|unavailable(?:\s+on)?|can'?t\s+(?:do|add|be\s+added)?(?:\s+on)?|cannot\s+(?:do|add|be\s+added)?(?:\s+on)?|don'?t\s+(?:add|schedule|put|include)(?:\s+([a-z0-9\s&-]{1,30}?))?\s+on|don'?t\s+(?:add|schedule|put|include)|do\s+not\s+(?:add|schedule|put|include)(?:\s+([a-z0-9\s&-]{1,30}?))?\s+on|do\s+not\s+(?:add|schedule|put|include)|should\s+not\s+(?:be\s+added|add)(?:\s+on)?|not\s+on|never\s+on|avoid|except(?:\s+on)?|off\s+on|no\s+([a-z0-9\s&-]{1,30}?)\s+on|nothing\s+on|busy(?:\s+on)?|blocked(?:\s+on)?|skip)\s+(.+)$/i
    );
    const exclDaysBackward = !exclDaysTrigger
      ? clause.match(
          /^(.*?\b(?:mon|monday|tue|tues|tuesday|wed|wednesday|thu|thur|thurs|thursday|fri|friday|sat|saturday|sun|sunday|weekends?|weekdays?)\b.*?)\s+(?:is|are|am|'re|'m)?\s*(?:not\s+available|aren't\s+available|isn't\s+available|unavailable|blocked|busy|not\s+possible|off|excluded|cannot(?:\s+be\s+added)?|can't(?:\s+be\s+added)?)\b/i
        )
      : null;

    if (!matchedExcludedDate && !matchedIncludedDays && (exclDaysTrigger || exclDaysBackward)) {
      const daysSource = exclDaysTrigger ? exclDaysTrigger[5] : exclDaysBackward![1];
      const days = extractDaysFromText(daysSource);
      if (days.length > 0) {
        let prefix = exclDaysTrigger
          ? exclDaysTrigger[1] || exclDaysTrigger[2] || exclDaysTrigger[3] || exclDaysTrigger[4] || ''
          : '';
        if (!exclDaysTrigger && exclDaysBackward) {
          prefix = exclDaysBackward[1].split(
            /\b(?:mon|tue|wed|thu|fri|sat|sun|weekend|weekday)/i
          )[0];
        }
        const target = inferTargetFromPrefix(prefix, context?.targetHint || 'all');
        const rule: UserRuleSpec = {
          id: `rule-exdays-${idx}-${rules.length}`,
          sourceText: clause,
          targetActivity: target,
          excludedDays: days,
          enabled: true,
          summary: '',
        };
        rule.summary = summarizeRule(rule);
        rules.push(rule);
        matchedAnything = true;
      }
    }

    // 6. Time Limits ("nothing before 10:00", "nothing after 18:00", "between 09:00 and 17:00", "no classes before 10am")
    const betweenMatch = clause.match(
      /^(.*?)\bbetween\s+(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\s+(?:and|to|-|–)\s+(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\b/i
    );
    if (betweenMatch) {
      const t1 = parseTimeToken(betweenMatch[2]);
      const t2 = parseTimeToken(betweenMatch[3]);
      if (t1 && t2) {
        const target = inferTargetFromPrefix(betweenMatch[1], context?.targetHint || 'all');
        const rule: UserRuleSpec = {
          id: `rule-tlim-bt-${idx}-${rules.length}`,
          sourceText: clause,
          targetActivity: target,
          timeLimits: { earliestStart: t1, latestEnd: t2 },
          enabled: true,
          summary: '',
        };
        rule.summary = summarizeRule(rule);
        rules.push(rule);
        matchedAnything = true;
      }
    } else {
      let earliestStart: string | undefined;
      let latestEnd: string | undefined;

      const negBeforeMatch = clause.match(
        /^(.*?)\b(?:nothing\s+before|not\s+before|never\s+before|no\s+[^,.;]*?\s+before|start\s+(?:at\s+or\s+)?after|only\s+after)\s+(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\b/i
      );
      if (negBeforeMatch) {
        const t1 = parseTimeToken(negBeforeMatch[2]);
        if (t1 && (negBeforeMatch[2].includes(':') || /am|pm/i.test(negBeforeMatch[2]))) {
          earliestStart = t1;
        }
      }

      const negAfterMatch = clause.match(
        /^(.*?)\b(?:nothing\s+after|not\s+after|never\s+after|no\s+[^,.;]*?\s+after|finish\s+(?:by|before)|end\s+(?:by|before)|done\s+(?:by|before))\s+(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\b/i
      );
      if (negAfterMatch) {
        const t2 = parseTimeToken(negAfterMatch[2]);
        if (t2 && (negAfterMatch[2].includes(':') || /am|pm/i.test(negAfterMatch[2]))) {
          latestEnd = t2;
        }
      }

      // Only check bare positive "after X" / "from X" or "before X" if negated forms didn't match
      if (!negBeforeMatch && !negAfterMatch) {
        const posAfter = clause.match(
          /^(.*?)\b(?:after|from)\s+(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\b/i
        );
        if (posAfter) {
          const t1 = parseTimeToken(posAfter[2]);
          if (t1 && (posAfter[2].includes(':') || /am|pm/i.test(posAfter[2]))) {
            earliestStart = t1;
          }
        }
        const posBefore = clause.match(
          /^(.*?)\bbefore\s+(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\b/i
        );
        if (posBefore) {
          const t2 = parseTimeToken(posBefore[2]);
          if (t2 && (posBefore[2].includes(':') || /am|pm/i.test(posBefore[2]))) {
            latestEnd = t2;
          }
        }
      }

      if (earliestStart || latestEnd) {
        const prefixForTarget =
          (negBeforeMatch && negBeforeMatch[1]) ||
          (negAfterMatch && negAfterMatch[1]) ||
          clause.split(/\b(?:nothing|not|never|no|after|from|before|finish|end|done|start|only)\b/i)[0] ||
          '';
        const target = inferTargetFromPrefix(prefixForTarget, context?.targetHint || 'all');
        const rule: UserRuleSpec = {
          id: `rule-tlim-${idx}-${rules.length}`,
          sourceText: clause,
          targetActivity: target,
          timeLimits: {
            ...(earliestStart ? { earliestStart } : {}),
            ...(latestEnd ? { latestEnd } : {}),
          },
          enabled: true,
          summary: '',
        };
        rule.summary = summarizeRule(rule);
        rules.push(rule);
        matchedAnything = true;
      }
    }

    // 7. Activities to skip ("skip Physics", "do not include Lunch", "remove Cardio", "ignore Art")
    const skipActMatch = clause.match(
      /\b(?:skip|ignore|exclude|omit|remove|cancel|don't\s+(?:add|include|schedule)|do\s+not\s+(?:add|include|schedule))\s+(?:the\s+)?([a-z0-9][a-z0-9\s&-]{1,40})$/i
    );
    if (skipActMatch && !matchedAnything) {
      const candidate = skipActMatch[1].trim();
      const parsedD = parseDateExpression(candidate, refDate);
      const parsedDays = extractDaysFromText(candidate);
      if (!parsedD.dateKey && parsedDays.length === 0) {
        const rule: UserRuleSpec = {
          id: `rule-skip-${idx}-${rules.length}`,
          sourceText: clause,
          targetActivity: candidate.toLowerCase(),
          activitiesToSkip: [candidate],
          enabled: true,
          summary: '',
        };
        rule.summary = summarizeRule(rule);
        rules.push(rule);
        matchedAnything = true;
      }
    }

    // 8. Repeat patterns ("only this week", "for 4 weeks", "every other week", "every 2 weeks")
    const rp: RepeatPatternSpec = {};
    let hasRepeatRule = false;
    if (/\b(only this week|this week only|just this week)\b/i.test(lower)) {
      rp.onlyThisWeek = true;
      rp.frequency = 'once';
      hasRepeatRule = true;
    }
    if (/\b(every other week|bi[-\s]?weekly|every\s+two\s+weeks|every\s+2\s+weeks)\b/i.test(lower)) {
      rp.intervalWeeks = 2;
      rp.frequency = 'weekly';
      hasRepeatRule = true;
    } else {
      const evN = lower.match(/\bevery\s+(\d+)\s+weeks?\b/);
      if (evN) {
        const n = parseInt(evN[1], 10);
        if (n >= 2) {
          rp.intervalWeeks = n;
          rp.frequency = 'weekly';
          hasRepeatRule = true;
        }
      }
    }
    const forWNum = lower.match(/\bfor\s+(\d+)\s+weeks?\b/);
    if (forWNum) {
      rp.maxWeeks = Math.max(1, parseInt(forWNum[1], 10));
      hasRepeatRule = true;
    } else {
      const forWWord = lower.match(
        /\bfor\s+(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s+weeks?\b/
      );
      if (forWWord) {
        rp.maxWeeks = WORD_NUMS[forWWord[1]];
        hasRepeatRule = true;
      }
    }

    if (hasRepeatRule) {
      const rule: UserRuleSpec = {
        id: `rule-repeat-${idx}-${rules.length}`,
        sourceText: clause,
        targetActivity: context?.targetHint || 'all',
        repeatPattern: rp,
        enabled: true,
        summary: '',
      };
      rule.summary = summarizeRule(rule);
      rules.push(rule);
      matchedAnything = true;
    }
  });

  // 9. Conflict detection inside user text itself (Step 4: Ask, never guess)
  const endRules = rules.filter((r) => Boolean(r.endDate));
  if (endRules.length > 1) {
    const uniqueEnds = Array.from(new Set(endRules.map((r) => r.endDate!)));
    const sameScope = endRules.every(
      (r) => (r.targetActivity || 'all') === (endRules[0].targetActivity || 'all')
    );
    if (uniqueEnds.length > 1 && sameScope) {
      unclearQuestions.push({
        id: `unclear-conflict-end-${Date.now()}`,
        phrase: endRules.map((r) => r.sourceText).join(' / '),
        question: `You gave conflicting end dates (${uniqueEnds.join(' and ')}). Which single end date should I use?`,
      });
    }
  }

  return { rules, unclearQuestions };
}

/**
 * Merges AI-extracted rules with deterministic rules so no explicit constraint is dropped.
 */
export function mergeAndNormalizeExtractedRules(
  aiBundle: Partial<ExtractedRuleBundle> | null | undefined,
  deterministicBundle: ExtractedRuleBundle
): ExtractedRuleBundle {
  const mergedRules: UserRuleSpec[] = [];
  const seenSignatures = new Set<string>();

  const signatureFor = (r: UserRuleSpec) =>
    JSON.stringify({
      t: (r.targetActivity || 'all').toLowerCase(),
      s: r.startDate || '',
      e: r.endDate || '',
      id: (r.includedDays || []).slice().sort(),
      ed: (r.excludedDays || []).slice().sort(),
      exd: (r.excludedDates || []).slice().sort(),
      sk: (r.activitiesToSkip || []).map((x) => x.toLowerCase()).sort(),
      tl: r.timeLimits || {},
      rp: r.repeatPattern || {},
      oc: r.otherConstraints || [],
    });

  const addRule = (raw: Partial<UserRuleSpec>, idx: number) => {
    let cleanTimeLimits: TimeLimitsSpec | undefined;
    if (raw.timeLimits && (raw.timeLimits.earliestStart || raw.timeLimits.latestEnd)) {
      const srcLow = (raw.sourceText || raw.summary || '').toLowerCase();
      const es =
        raw.timeLimits.earliestStart &&
        !(raw.timeLimits.earliestStart === '00:00' && !/00:00|midnight/.test(srcLow))
          ? raw.timeLimits.earliestStart
          : undefined;
      const le =
        raw.timeLimits.latestEnd &&
        !((raw.timeLimits.latestEnd === '23:59' || raw.timeLimits.latestEnd === '24:00') &&
          !/23:59|24:00|midnight|11:59/.test(srcLow))
          ? raw.timeLimits.latestEnd
          : undefined;
      if (es || le) {
        cleanTimeLimits = {
          ...(es ? { earliestStart: es } : {}),
          ...(le ? { latestEnd: le } : {}),
        };
      }
    }

    const clean: UserRuleSpec = {
      id: raw.id || `rule-${Date.now()}-${idx}`,
      sourceText: raw.sourceText || raw.summary || '',
      targetActivity: raw.targetActivity ? raw.targetActivity.toLowerCase().trim() : 'all',
      startDate: raw.startDate || undefined,
      endDate: raw.endDate || undefined,
      includedDays:
        Array.isArray(raw.includedDays) && raw.includedDays.length > 0
          ? raw.includedDays.filter((d): d is DayId => ALL_DAY_IDS.includes(d))
          : undefined,
      excludedDays:
        Array.isArray(raw.excludedDays) && raw.excludedDays.length > 0
          ? raw.excludedDays.filter((d): d is DayId => ALL_DAY_IDS.includes(d))
          : undefined,
      excludedDates:
        Array.isArray(raw.excludedDates) && raw.excludedDates.length > 0
          ? Array.from(new Set(raw.excludedDates.filter(Boolean)))
          : undefined,
      activitiesToSkip:
        Array.isArray(raw.activitiesToSkip) && raw.activitiesToSkip.length > 0
          ? raw.activitiesToSkip.filter(Boolean)
          : undefined,
      timeLimits: cleanTimeLimits,
      repeatPattern:
        raw.repeatPattern &&
        (raw.repeatPattern.frequency ||
          raw.repeatPattern.intervalWeeks ||
          raw.repeatPattern.maxWeeks ||
          raw.repeatPattern.onlyThisWeek)
          ? raw.repeatPattern
          : undefined,
      otherConstraints:
        Array.isArray(raw.otherConstraints) && raw.otherConstraints.length > 0
          ? raw.otherConstraints.filter(Boolean)
          : undefined,
      summary: '',
      enabled: raw.enabled !== false,
    };
    clean.summary = summarizeRule(clean);

    // Must have at least one structured effect
    const hasEffect = Boolean(
      clean.startDate ||
        clean.endDate ||
        clean.includedDays ||
        clean.excludedDays ||
        clean.excludedDates ||
        clean.activitiesToSkip ||
        clean.timeLimits ||
        clean.repeatPattern ||
        (clean.otherConstraints && clean.otherConstraints.length > 0)
    );
    if (!hasEffect) return;

    const sig = signatureFor(clean);
    if (!seenSignatures.has(sig)) {
      seenSignatures.add(sig);
      mergedRules.push(clean);
    }
  };

  const signatureWithoutTarget = (r: UserRuleSpec) =>
    JSON.stringify({
      s: r.startDate || '',
      e: r.endDate || '',
      id: (r.includedDays || []).slice().sort(),
      ed: (r.excludedDays || []).slice().sort(),
      exd: (r.excludedDates || []).slice().sort(),
      sk: (r.activitiesToSkip || []).map((x) => x.toLowerCase()).sort(),
      tl: r.timeLimits || {},
      rp: r.repeatPattern || {},
      oc: r.otherConstraints || [],
    });

  // Deterministic rules ALWAYS go first so explicit bounds cannot be dropped
  deterministicBundle.rules.forEach((r, i) => addRule(r, i));
  const globalEffectSigs = new Set(
    mergedRules
      .filter((r) => (r.targetActivity || 'all') === 'all')
      .map((r) => signatureWithoutTarget(r))
  );
  if (aiBundle && Array.isArray(aiBundle.rules)) {
    aiBundle.rules.forEach((r, i) => {
      const candidateTarget = (r.targetActivity || 'all').toLowerCase().trim();
      const normalizedPreview: UserRuleSpec = {
        id: 'tmp',
        sourceText: '',
        summary: '',
        enabled: true,
        targetActivity: candidateTarget,
        startDate: r.startDate || undefined,
        endDate: r.endDate || undefined,
        includedDays: r.includedDays as any,
        excludedDays: r.excludedDays as any,
        excludedDates: r.excludedDates,
        activitiesToSkip: r.activitiesToSkip,
        timeLimits: r.timeLimits,
        repeatPattern: r.repeatPattern,
        otherConstraints: r.otherConstraints,
      };
      // Skip AI-duplicated narrower rule if an identical global ('all') rule already covers it
      if (candidateTarget !== 'all' && globalEffectSigs.has(signatureWithoutTarget(normalizedPreview))) {
        return;
      }
      addRule(r, i + 100);
    });
  }

  const unclearMap = new Map<string, UnclearInstructionItem>();
  deterministicBundle.unclearQuestions.forEach((u) => {
    unclearMap.set(u.phrase.replace(/[.!?]+$/, '').trim().toLowerCase(), u);
  });
  const resolvedSourcePhrases = new Set(
    deterministicBundle.rules
      .map((r) => r.sourceText.replace(/[.!?]+$/, '').trim().toLowerCase())
      .filter(Boolean)
  );
  const resolvedHasMonthYearDate = deterministicBundle.rules.some((r) => Boolean(r.startDate || r.endDate));
  if (aiBundle && Array.isArray(aiBundle.unclearQuestions)) {
    aiBundle.unclearQuestions.forEach((u) => {
      if (!u?.question) return;
      const phraseLow = (u.phrase || '').replace(/[.!?]+$/, '').trim().toLowerCase();
      const qLow = u.question.toLowerCase();
      // Step 4: Missing year on named date uses nearest upcoming date (do not ask user for year)
      if (resolvedHasMonthYearDate && /\bwhich year\b|\bwhat year\b/.test(qLow)) {
        return;
      }
      // Do not second-guess crystal-clear clauses that deterministic extraction already handled without ambiguity
      if (
        phraseLow &&
        resolvedSourcePhrases.has(phraseLow) &&
        !deterministicBundle.unclearQuestions.some(
          (du) => du.phrase.replace(/[.!?]+$/, '').trim().toLowerCase() === phraseLow
        )
      ) {
        return;
      }
      // Do not duplicate deterministic unclear question for the same phrase
      const key = phraseLow || qLow;
      if (!unclearMap.has(key)) {
        unclearMap.set(key, {
          id: u.id || `unclear-ai-${unclearMap.size}`,
          phrase: u.phrase || '',
          question: u.question,
        });
      }
    });
  }

  return {
    rules: mergedRules,
    unclearQuestions: Array.from(unclearMap.values()),
  };
}

/**
 * Checks whether a given rule applies to a specific activity.
 */
export function ruleAppliesToActivity(
  rule: UserRuleSpec,
  activity: {
    title?: string;
    category?: string;
    notes?: string;
    isUploadedSchedule?: boolean;
  },
  context?: { treatAllAsClassSchedule?: boolean }
): boolean {
  if (!rule.enabled) return false;
  const target = (rule.targetActivity || 'all').trim().toLowerCase();
  if (!target || target === 'all' || target === 'everything' || target === 'schedule') {
    return true;
  }

  const titleLower = (activity.title || '').toLowerCase();
  const catLower = (activity.category || '').toLowerCase();
  const notesLower = (activity.notes || '').toLowerCase();
  const combined = `${titleLower} ${catLower} ${notesLower}`;

  // "classes" / "courses" / "school" target
  if (/^(class|classes|course|courses|school|lecture|lectures|lessons?|subjects?)$/.test(target)) {
    if (catLower === 'class' || catLower === 'study' || catLower === 'school') return true;
    if (
      /\b(class|lecture|lab|seminar|tutorial|course|math|calculus|physics|chemistry|biology|history|english|literature|science|CS|programming|engineering|economics|algebra)\b/i.test(
        combined
      )
    ) {
      return true;
    }
    if (activity.isUploadedSchedule || context?.treatAllAsClassSchedule) {
      // Treat uploaded schedule timetable entries as classes unless clearly non-class like gym/sleep/dinner
      if (!/\b(gym|workout|sleep|nap|lunch|dinner|breakfast)\b/i.test(titleLower)) {
        return true;
      }
    }
    return false;
  }

  // Exact or substring match against activity title or notes
  const cleanTarget = target.replace(/s$/, '');
  return titleLower.includes(target) || (cleanTarget.length >= 3 && titleLower.includes(cleanTarget));
}

function resolveTaskInterval(task: {
  time?: string;
  endTime?: string;
  duration?: string;
}): { start: number; end: number } {
  const start = hhmmToMins(task.time || '09:00');
  const dur = durToMins(task.duration, task.time, task.endTime);
  const end = Math.min(1440, start + dur);
  return { start, end };
}

function advanceDateKeyToRules(
  dateKey: string,
  dayId: DayId,
  repeat: Task['repeat'],
  startDate?: string,
  includedDays?: DayId[],
  excludedDays?: DayId[]
): { dateKey: string; dayId: DayId } | null {
  let cursor = parseLocalDateKey(dateKey);
  const minDate = startDate ? parseLocalDateKey(startDate) : null;
  if (minDate && cursor < minDate) {
    cursor = new Date(minDate);
  }

  for (let i = 0; i < 60; i++) {
    const dId = getDayIdForDate(cursor);
    const dayMatches =
      repeat === 'weekly' || !includedDays || includedDays.includes(dId)
        ? (!includedDays || includedDays.includes(dId)) && (!excludedDays || !excludedDays.includes(dId))
        : false;
    if (dayMatches && (repeat !== 'weekly' || dId === dayId || (includedDays && includedDays.includes(dId)))) {
      return { dateKey: formatLocalDateKey(cursor), dayId: dId };
    }
    cursor.setDate(cursor.getDate() + 1);
  }
  return null;
}

/**
 * Step 6: Enforces all confirmed rules in deterministic code.
 * Removes violating items/occurrences, applies inclusive endDate / startDate / excludedDates,
 * respects locked state of existing tasks, and flags any unfollowable rules.
 */
export function enforceUserRulesOnTasks(
  tasks: Task[],
  rules: UserRuleSpec[],
  options?: {
    treatAllAsClassSchedule?: boolean;
    respectPreExistingLocked?: boolean;
    defaultAnchorDateKey?: string;
  }
): RuleEnforcementReport {
  const activeRules = (rules || []).filter((r) => r.enabled);
  if (activeRules.length === 0) {
    return {
      acceptedTasks: tasks.map((t) => ({ ...t })),
      removedItems: [],
      removedCount: 0,
      cappedRecurringCount: 0,
      appliedRuleCount: 0,
      unfollowableInstructions: [],
      summaryLine: '',
    };
  }

  const unfollowableInstructions: { ruleSummary: string; reason: string }[] = [];
  const acceptedTasks: Task[] = [];
  const removedItems: { task: Task; reason: string }[] = [];
  let cappedRecurringCount = 0;

  // Validate rule internal consistency first
  for (const r of activeRules) {
    if (r.startDate && r.endDate && r.startDate > r.endDate) {
      unfollowableInstructions.push({
        ruleSummary: r.summary,
        reason: `Start date (${r.startDate}) is after end date (${r.endDate}).`,
      });
    }
    if (
      r.timeLimits?.earliestStart &&
      r.timeLimits?.latestEnd &&
      hhmmToMins(r.timeLimits.earliestStart) >= hhmmToMins(r.timeLimits.latestEnd)
    ) {
      unfollowableInstructions.push({
        ruleSummary: r.summary,
        reason: `Earliest start (${r.timeLimits.earliestStart}) is at or after latest end (${r.timeLimits.latestEnd}).`,
      });
    }
    if (r.includedDays && r.excludedDays) {
      const remaining = r.includedDays.filter((d) => !r.excludedDays!.includes(d));
      if (remaining.length === 0) {
        unfollowableInstructions.push({
          ruleSummary: r.summary,
          reason: `Included days and excluded days cancel each other out with zero allowed days.`,
        });
      }
    }
  }

  for (const rawTask of tasks) {
    const task: Task = { ...rawTask };

    // Extract per-task inline rules from task.notes too so single/task rules always stack safely
    const taskSpecific = task.notes
      ? extractUserRulesDeterministic(task.notes, { targetHint: task.title.toLowerCase() }).rules
      : [];
    const combinedRules = [...activeRules, ...taskSpecific];

    const matchingRules = combinedRules.filter((r) =>
      ruleAppliesToActivity(r, task, { treatAllAsClassSchedule: options?.treatAllAsClassSchedule })
    );

    if (matchingRules.length === 0) {
      acceptedTasks.push(task);
      continue;
    }

    // Aggregate effective bounds from matching rules
    let effectiveStart: string | undefined;
    let effectiveEnd: string | undefined = task.recurrenceEndDate;
    let effectiveIncludedDays: DayId[] | undefined;
    const effectiveExcludedDays = new Set<DayId>();
    const effectiveExcludedDates = new Set<string>(task.excludedDates || []);
    let earliestMin: number | undefined;
    let latestMax: number | undefined;
    let skipReason: string | null = null;
    let repeatOverride: RepeatPatternSpec | undefined;

    for (const r of matchingRules) {
      // Skip activities
      if (r.activitiesToSkip && r.activitiesToSkip.length > 0) {
        const titleLow = task.title.toLowerCase();
        const hit = r.activitiesToSkip.find((s) => {
          const sl = s.trim().toLowerCase();
          return sl.length >= 2 && (titleLow.includes(sl) || sl.includes(titleLow));
        });
        if (hit) {
          skipReason = `Skipped per user rule ("${r.summary}")`;
          break;
        }
      }

      if (r.startDate) {
        effectiveStart = !effectiveStart || r.startDate > effectiveStart ? r.startDate : effectiveStart;
      }
      if (r.endDate) {
        effectiveEnd = !effectiveEnd || r.endDate < effectiveEnd ? r.endDate : effectiveEnd;
      }
      if (r.includedDays && r.includedDays.length > 0) {
        if (!effectiveIncludedDays) {
          effectiveIncludedDays = [...r.includedDays];
        } else {
          effectiveIncludedDays = effectiveIncludedDays.filter((d) => r.includedDays!.includes(d));
        }
      }
      if (r.excludedDays) {
        r.excludedDays.forEach((d) => effectiveExcludedDays.add(d));
      }
      if (r.excludedDates) {
        r.excludedDates.forEach((d) => effectiveExcludedDates.add(d));
      }
      if (r.timeLimits?.earliestStart) {
        const m = hhmmToMins(r.timeLimits.earliestStart);
        earliestMin = earliestMin === undefined ? m : Math.max(earliestMin, m);
      }
      if (r.timeLimits?.latestEnd) {
        const m = hhmmToMins(r.timeLimits.latestEnd);
        latestMax = latestMax === undefined ? m : Math.min(latestMax, m);
      }
      if (r.repeatPattern) {
        repeatOverride = { ...(repeatOverride || {}), ...r.repeatPattern };
      }
    }

    if (skipReason) {
      if (options?.respectPreExistingLocked && task.locked) {
        acceptedTasks.push(task);
        unfollowableInstructions.push({
          ruleSummary: skipReason,
          reason: `Activity "${task.title}" is locked in place; unlock it to remove.`,
        });
      } else {
        removedItems.push({ task, reason: skipReason });
      }
      continue;
    }

    // Apply repeat pattern override if specified
    if (repeatOverride) {
      if (repeatOverride.onlyThisWeek) {
        task.repeat = 'once';
      } else if (repeatOverride.frequency) {
        task.repeat = repeatOverride.frequency;
      }
      if (repeatOverride.maxWeeks && task.dateKey) {
        const anchor = parseLocalDateKey(task.dateKey);
        anchor.setDate(anchor.getDate() + repeatOverride.maxWeeks * 7 - 1);
        const maxWeeksEnd = formatLocalDateKey(anchor);
        effectiveEnd = !effectiveEnd || maxWeeksEnd < effectiveEnd ? maxWeeksEnd : effectiveEnd;
      }
    }

    // Validate time limits
    const interval = resolveTaskInterval(task);
    if (earliestMin !== undefined && interval.start < earliestMin) {
      if (options?.respectPreExistingLocked && task.locked) {
        acceptedTasks.push(task);
        unfollowableInstructions.push({
          ruleSummary: `Nothing before ${pad2(Math.floor(earliestMin / 60))}:${pad2(earliestMin % 60)}`,
          reason: `Locked activity "${task.title}" starts at ${task.time}.`,
        });
      } else {
        removedItems.push({
          task,
          reason: `Outside time limit (starts at ${task.time}, before allowed start)`,
        });
      }
      continue;
    }
    if (latestMax !== undefined && interval.end > latestMax) {
      if (options?.respectPreExistingLocked && task.locked) {
        acceptedTasks.push(task);
        unfollowableInstructions.push({
          ruleSummary: `Nothing after ${pad2(Math.floor(latestMax / 60))}:${pad2(latestMax % 60)}`,
          reason: `Locked activity "${task.title}" ends after allowed limit.`,
        });
      } else {
        removedItems.push({
          task,
          reason: `Outside time limit (ends after allowed end)`,
        });
      }
      continue;
    }

    // Validate day inclusions / exclusions
    if (effectiveExcludedDays.has(task.dayId)) {
      removedItems.push({ task, reason: `On excluded day ${task.dayId.toUpperCase()}` });
      continue;
    }
    if (effectiveIncludedDays && !effectiveIncludedDays.includes(task.dayId)) {
      removedItems.push({
        task,
        reason: `Outside allowed days (${effectiveIncludedDays.map((d) => d.toUpperCase()).join(', ')})`,
      });
      continue;
    }

    const anchorKey = task.dateKey || options?.defaultAnchorDateKey;
    const isRecurring = Boolean(task.repeat && task.repeat !== 'once');

    if (!isRecurring) {
      // Single occurrence date checks (endDate is INCLUSIVE)
      if (anchorKey && effectiveEnd && anchorKey > effectiveEnd) {
        removedItems.push({ task, reason: `After end date ${effectiveEnd}` });
        continue;
      }
      if (anchorKey && effectiveStart && anchorKey < effectiveStart) {
        removedItems.push({ task, reason: `Before start date ${effectiveStart}` });
        continue;
      }
      if (anchorKey && effectiveExcludedDates.has(anchorKey)) {
        removedItems.push({ task, reason: `On excluded date ${anchorKey}` });
        continue;
      }
    } else {
      // Recurring rule checks
      if (anchorKey && effectiveStart && anchorKey < effectiveStart) {
        const advanced = advanceDateKeyToRules(
          anchorKey,
          task.dayId,
          task.repeat,
          effectiveStart,
          effectiveIncludedDays,
          Array.from(effectiveExcludedDays)
        );
        if (!advanced || (effectiveEnd && advanced.dateKey > effectiveEnd)) {
          removedItems.push({
            task,
            reason: `No valid recurring dates between ${effectiveStart} and ${effectiveEnd || '∞'}`,
          });
          continue;
        }
        task.dateKey = advanced.dateKey;
        task.dayId = advanced.dayId;
      }

      if (task.dateKey && effectiveEnd && task.dateKey > effectiveEnd) {
        removedItems.push({ task, reason: `Starts after end date ${effectiveEnd}` });
        continue;
      }

      if (effectiveEnd) {
        if (!task.recurrenceEndDate || effectiveEnd < task.recurrenceEndDate) {
          cappedRecurringCount++;
        }
        task.recurrenceEndDate = effectiveEnd;
      }

      if (effectiveExcludedDates.size > 0) {
        task.excludedDates = Array.from(effectiveExcludedDates).sort();
      }
    }

    acceptedTasks.push(task);
  }

  const removedCount = removedItems.length;
  const appliedRuleCount = activeRules.length;
  const parts: string[] = [];
  parts.push(`${appliedRuleCount} ${appliedRuleCount === 1 ? 'rule' : 'rules'} applied.`);
  if (removedCount > 0) {
    parts.push(`${removedCount} violating ${removedCount === 1 ? 'item' : 'items'} removed.`);
  }
  if (cappedRecurringCount > 0) {
    const endSample = activeRules.find((r) => r.endDate)?.endDate;
    parts.push(
      endSample
        ? `${cappedRecurringCount} recurring ${cappedRecurringCount === 1 ? 'schedule' : 'schedules'} stopped after ${endSample} (inclusive).`
        : `${cappedRecurringCount} recurring ${cappedRecurringCount === 1 ? 'schedule' : 'schedules'} bounded.`
    );
  }
  if (unfollowableInstructions.length > 0) {
    parts.push(`${unfollowableInstructions.length} instruction(s) could not be applied.`);
  }

  return {
    acceptedTasks,
    removedItems,
    removedCount,
    cappedRecurringCount,
    appliedRuleCount,
    unfollowableInstructions,
    summaryLine: parts.join(' '),
  };
}

/**
 * Step 7: Final deterministic verification pass confirming zero rule violations remain.
 * Re-runs enforcement in a cleanup loop until zero violations remain.
 */
export function validateZeroRuleViolations(
  tasks: Task[],
  rules: UserRuleSpec[],
  options?: {
    treatAllAsClassSchedule?: boolean;
    defaultAnchorDateKey?: string;
    respectPreExistingLocked?: boolean;
  }
): RuleEnforcementReport {
  let current = tasks;
  let totalRemoved: { task: Task; reason: string }[] = [];
  let totalCapped = 0;
  let unfollowables: { ruleSummary: string; reason: string }[] = [];

  for (let pass = 0; pass < 3; pass++) {
    const res = enforceUserRulesOnTasks(current, rules, options);
    current = res.acceptedTasks;
    totalRemoved = [...totalRemoved, ...res.removedItems];
    totalCapped = Math.max(totalCapped, res.cappedRecurringCount);
    unfollowables = res.unfollowableInstructions;
    if (res.removedItems.length === 0) break;
  }

  const activeCount = (rules || []).filter((r) => r.enabled).length;
  const summaryParts: string[] = [];
  if (activeCount > 0) {
    summaryParts.push(`${activeCount} ${activeCount === 1 ? 'rule' : 'rules'} applied.`);
  }
  if (totalRemoved.length > 0) {
    summaryParts.push(
      `${totalRemoved.length} violating ${totalRemoved.length === 1 ? 'occurrence' : 'occurrences'} removed.`
    );
  }
  if (totalCapped > 0) {
    const endSample = rules.find((r) => r.enabled && r.endDate)?.endDate;
    summaryParts.push(
      endSample
        ? `${totalCapped} recurring ${totalCapped === 1 ? 'series' : 'series'} end on ${endSample} (inclusive).`
        : `${totalCapped} recurring ${totalCapped === 1 ? 'series' : 'series'} constrained.`
    );
  }
  if (unfollowables.length > 0) {
    summaryParts.push(`${unfollowables.length} rule(s) blocked: ${unfollowables[0].reason}`);
  }

  return {
    acceptedTasks: current,
    removedItems: totalRemoved,
    removedCount: totalRemoved.length,
    cappedRecurringCount: totalCapped,
    appliedRuleCount: activeCount,
    unfollowableInstructions: unfollowables,
    summaryLine: summaryParts.join(' '),
  };
}

/**
 * Checks whether a single calendar day + time interval satisfies all rules applicable to a task.
 * Used by both dynamic recurrence display (`dateUtils.ts`) and Overlap Resolution free slot finder.
 */
export function isDayAndTimeAllowedByRules(
  task: { title?: string; category?: string; notes?: string; isUploadedSchedule?: boolean },
  day: { dayId: DayId; dateKey: string },
  rules: UserRuleSpec[],
  intervalMins?: { start: number; end: number }
): boolean {
  const activeRules = rules.filter((r) =>
    ruleAppliesToActivity(r, task, { treatAllAsClassSchedule: task.isUploadedSchedule })
  );
  for (const r of activeRules) {
    if (r.startDate && day.dateKey < r.startDate) return false;
    if (r.endDate && day.dateKey > r.endDate) return false; // inclusive endDate
    if (r.excludedDates && r.excludedDates.includes(day.dateKey)) return false;
    if (r.excludedDays && r.excludedDays.includes(day.dayId)) return false;
    if (r.includedDays && r.includedDays.length > 0 && !r.includedDays.includes(day.dayId)) {
      return false;
    }
    if (intervalMins && r.timeLimits) {
      if (r.timeLimits.earliestStart && intervalMins.start < hhmmToMins(r.timeLimits.earliestStart)) {
        return false;
      }
      if (r.timeLimits.latestEnd && intervalMins.end > hhmmToMins(r.timeLimits.latestEnd)) {
        return false;
      }
    }
  }
  return true;
}
