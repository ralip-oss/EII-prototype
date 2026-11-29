import express from 'express';
import { createServer as createViteServer } from 'vite';
import { GoogleGenAI, Type } from '@google/genai';
import dotenv from 'dotenv';
import path from 'path';
import {
  MANDATORY_USER_PRIORITY_INSTRUCTION,
  UserRuleSpec,
  extractUserRulesDeterministic,
  formatLocalDateKey,
  mergeAndNormalizeExtractedRules,
  ruleAppliesToActivity,
  validateZeroRuleViolations,
} from './src/utils/userRules';

dotenv.config();

const app = express();
const port = 3000;

app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: true, limit: '25mb' }));

// Initialize Gemini client with User-Agent header for AI Studio
const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: {
    headers: {
      'User-Agent': 'aistudio-build',
    },
  },
});

function buildGeminiConfig(modelName: string, config: Record<string, any>): Record<string, any> {
  const next = { ...config };
  const existingSys = typeof next.systemInstruction === 'string' ? next.systemInstruction.trim() : '';
  next.systemInstruction = existingSys
    ? `${MANDATORY_USER_PRIORITY_INSTRUCTION}\n\n${existingSys}`
    : MANDATORY_USER_PRIORITY_INSTRUCTION;
  // Never pass temperature to Gemini 4 models (API guideline)
  if (modelName.startsWith('gemini-4') && 'temperature' in next) {
    delete next.temperature;
  }
  return next;
}

interface BatchActivityRequest {
  title: string;
  frequency: number; // e.g. 3 times a week
  duration: string; // e.g. "1h" or "15m"
  repeat?: string; // "once", "weekly", "monthly", "yearly"
  timeConstraint?: string; // e.g. "08:00 - 18:30" or "morning" or "afternoon"
  timePreference?: 'anytime' | 'morning' | 'afternoon' | 'evening' | 'custom';
  description?: string;
  earliestHour?: string; // "08:00"
  latestHour?: string; // "18:30"
}

interface ExistingActivitySummary {
  id: string;
  title: string;
  dayId: string;
  dateKey?: string;
  time: string;
  duration?: string;
  endTime?: string;
  locked?: boolean;
  category?: string;
}

interface WeekDaySummary {
  dayId: string;
  dayName: string;
  dateKey: string;
}

const ALL_DAY_IDS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

function hhmmToMinutes(t?: string): number {
  if (!t) return 0;
  const [hStr, mStr] = t.trim().split(':');
  const h = parseInt(hStr, 10) || 0;
  const m = parseInt(mStr, 10) || 0;
  return h * 60 + m;
}

function minutesToHhmm(mins: number): string {
  const clamped = Math.max(0, Math.min(1439, Math.round(mins)));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

interface ScheduleValidationResult {
  valid: boolean;
  errors: string[];
}

function validateScheduleInCode(
  proposed: any[],
  existing: ExistingActivitySummary[],
  eligibleDayIds: string[],
  activities: BatchActivityRequest[],
  confirmedRules: UserRuleSpec[] = [],
  options?: {
    currentWeekDateKeys?: Set<string>;
    nextWeekDays?: WeekDaySummary[];
    nextWeekExisting?: ExistingActivitySummary[];
    todayDateKey?: string;
  }
): ScheduleValidationResult {
  const errors: string[] = [];

  if (!Array.isArray(proposed)) {
    return { valid: false, errors: ['Empty schedule produced.'] };
  }

  const nextWeekDateKeys = new Set((options?.nextWeekDays || []).map((w) => w.dateKey));
  const currentWeekDateKeys = options?.currentWeekDateKeys || new Set<string>();

  for (let i = 0; i < proposed.length; i++) {
    const p = proposed[i];
    const inNextWeek = Boolean(p.dateKey && nextWeekDateKeys.has(p.dateKey));

    if (options?.todayDateKey && p.dateKey && p.dateKey < options.todayDateKey) {
      errors.push(`"${p.title}" was placed on past date ${p.dateKey} (before today ${options.todayDateKey}).`);
      continue;
    }

    if (!inNextWeek && !eligibleDayIds.includes(p.dayId)) {
      errors.push(`"${p.title}" was placed on past/ineligible day ${p.dayId}.`);
      continue;
    }

    const pStart = hhmmToMinutes(p.time);
    const pDur = p.endTime ? Math.max(5, hhmmToMinutes(p.endTime) - pStart) : parseDurationToMinutes(p.duration);
    const pEnd = pStart + pDur;

    const baseTitle = String(p.title || '').replace(/\s*\(Part \d+\)$/i, '').trim().toLowerCase();
    const reqAct = activities.find((a) => a.title.trim().toLowerCase() === baseTitle);
    if (reqAct) {
      if (reqAct.timePreference === 'afternoon' && pStart < 12 * 60) {
        errors.push(`Afternoon activity "${p.title}" starts before 12:00 (${p.time}).`);
      }
      if (reqAct.timePreference === 'morning' && pEnd > 12 * 60) {
        errors.push(`Morning activity "${p.title}" extends past 12:00 (${p.endTime}).`);
      }
      if (reqAct.timePreference === 'custom' && reqAct.earliestHour && reqAct.latestHour) {
        const minM = hhmmToMinutes(reqAct.earliestHour);
        const maxM = hhmmToMinutes(reqAct.latestHour);
        if (pStart < minM || pEnd > maxM) {
          errors.push(`"${p.title}" (${p.time}-${p.endTime}) outside custom window ${reqAct.earliestHour}-${reqAct.latestHour}.`);
        }
      }
    }

    // Check against extracted/confirmed user rules in code
    if (confirmedRules.length > 0) {
      const ruleCheck = validateZeroRuleViolations([p], confirmedRules);
      if (ruleCheck.removedItems.length > 0) {
        errors.push(`"${p.title}" violates user rule: ${ruleCheck.removedItems[0].reason}`);
      }
    }

    // Check collision with existing & locked activities on same day
    const relevantExisting = inNextWeek
      ? options?.nextWeekExisting || existing
      : existing;
    for (const ex of relevantExisting) {
      const sameDay = p.dateKey && ex.dateKey ? p.dateKey === ex.dateKey : ex.dayId === p.dayId;
      if (!sameDay) continue;
      const exStart = hhmmToMinutes(ex.time || '09:00');
      const exDur =
        ex.endTime && hhmmToMinutes(ex.endTime) > exStart
          ? hhmmToMinutes(ex.endTime) - exStart
          : parseDurationToMinutes(ex.duration);
      const exEnd = exStart + exDur;

      if (pStart < exEnd && exStart < pEnd) {
        errors.push(
          `"${p.title}" (${p.time}–${minutesToHhmm(pEnd)}) overlaps ${ex.locked ? 'LOCKED ' : ''}activity "${ex.title}" (${ex.time}–${minutesToHhmm(exEnd)}) on ${p.dayId}.`
        );
      }
    }

    // Check collision with other newly proposed items on same day
    for (let j = i + 1; j < proposed.length; j++) {
      const q = proposed[j];
      const sameDay = p.dateKey && q.dateKey ? p.dateKey === q.dateKey : p.dayId === q.dayId;
      if (!sameDay) continue;
      const qStart = hhmmToMinutes(q.time);
      const qDur = q.endTime ? Math.max(5, hhmmToMinutes(q.endTime) - qStart) : parseDurationToMinutes(q.duration);
      const qEnd = qStart + qDur;

      if (pStart < qEnd && qStart < pEnd) {
        errors.push(`"${p.title}" (${p.time}) overlaps with "${q.title}" (${q.time}) on ${p.dayId}.`);
      }
    }
  }

  // Enforce NO partial placement in the current week: if an activity wants N times/week,
  // either all N sessions fit in the current week OR 0 sessions go into the current week.
  if (currentWeekDateKeys.size > 0) {
    const curWeekSessionsByTitle = new Map<string, Set<string>>();
    proposed.forEach((p) => {
      if (p.dateKey && !currentWeekDateKeys.has(p.dateKey)) return;
      const baseTitle = String(p.title || '').replace(/\s*\(Part \d+\)$/i, '').trim().toLowerCase();
      if (!curWeekSessionsByTitle.has(baseTitle)) {
        curWeekSessionsByTitle.set(baseTitle, new Set());
      }
      curWeekSessionsByTitle.get(baseTitle)!.add(`${p.dayId}_${p.dateKey || ''}`);
    });

    activities.forEach((act) => {
      const key = act.title.trim().toLowerCase();
      const placedCount = curWeekSessionsByTitle.get(key)?.size || 0;
      const expected = Math.max(1, act.frequency || 1);
      if (placedCount > 0 && placedCount < expected) {
        errors.push(
          `"${act.title}" requested ${expected}x/week, but only ${placedCount} sessions were placed in the current week. Never add a partial week—omit from current week and place starting next week or report unplaced.`
        );
      }
    });
  }

  return { valid: errors.length === 0, errors };
}

// Step 2 Shared Endpoint: Extract structured user rules before AI acts (temperature 0.1 + JSON Schema)
app.post('/api/gemini/extract-user-rules', async (req, res) => {
  try {
    const {
      texts = [],
      contextTitle,
      referenceDateKey,
    }: {
      texts?: string[] | string;
      contextTitle?: string;
      referenceDateKey?: string;
    } = req.body || {};

    const textList = (Array.isArray(texts) ? texts : [texts])
      .map((t) => String(t || '').trim())
      .filter(Boolean);

    if (textList.length === 0) {
      return res.json({ rules: [], unclearQuestions: [] });
    }

    const refDate = referenceDateKey
      ? new Date(`${referenceDateKey}T00:00:00`)
      : new Date();
    const todayIso = formatLocalDateKey(refDate);

    // Deterministic baseline extraction first (zero network latency, guaranteed coverage)
    const deterministicBundle = extractUserRulesDeterministic(textList, {
      targetHint: contextTitle,
      refDate,
    });

    let aiBundle: any = null;
    const EXTRACTION_MODELS = ['gemini-3.1-flash-lite', 'gemini-3.8-flash', 'gemini-flash-latest'];

    const extractionSchema = {
      type: Type.OBJECT,
      properties: {
        rules: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              sourceText: { type: Type.STRING },
              targetActivity: { type: Type.STRING },
              startDate: { type: Type.STRING },
              endDate: { type: Type.STRING },
              includedDays: { type: Type.ARRAY, items: { type: Type.STRING } },
              excludedDays: { type: Type.ARRAY, items: { type: Type.STRING } },
              excludedDates: { type: Type.ARRAY, items: { type: Type.STRING } },
              activitiesToSkip: { type: Type.ARRAY, items: { type: Type.STRING } },
              timeLimits: {
                type: Type.OBJECT,
                properties: {
                  earliestStart: { type: Type.STRING },
                  latestEnd: { type: Type.STRING },
                },
              },
              repeatPattern: {
                type: Type.OBJECT,
                properties: {
                  frequency: { type: Type.STRING },
                  intervalWeeks: { type: Type.NUMBER },
                  maxWeeks: { type: Type.NUMBER },
                  onlyThisWeek: { type: Type.BOOLEAN },
                },
              },
              otherConstraints: { type: Type.ARRAY, items: { type: Type.STRING } },
            },
          },
        },
        unclearQuestions: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              phrase: { type: Type.STRING },
              question: { type: Type.STRING },
            },
          },
        },
      },
      required: ['rules', 'unclearQuestions'],
    };

    const extractionPrompt = `Read all user-provided text and extract EVERY explicit scheduling rule into structured JSON.
Reference date (today): ${todayIso}.
${contextTitle ? `Context scope: "${contextTitle}"` : ''}

INSTRUCTIONS:
1. Extract exact fields:
   - targetActivity: activity name/group (use "all" for global rules, "classes" for class/course rules, or specific name like "gym"). Do NOT duplicate a global "all" rule onto individual activity names.
   - startDate: YYYY-MM-DD (inclusive). If year is missing (e.g. "December 15"), ALWAYS pick the nearest upcoming date on or after ${todayIso} and NEVER mark it unclear.
   - endDate: YYYY-MM-DD (inclusive). Example: "my classes finish on December 15" -> endDate = nearest upcoming Dec 15 (inclusive), targetActivity = "classes".
   - includedDays: array of 'mon','tue','wed','thu','fri','sat','sun' (e.g. "gym only on Tuesdays and Thursdays" -> ["tue","thu"]).
   - excludedDays: array of 'mon'..'sun' (e.g. "Friday and Saturday aren't available" or "can't do Fri and Sat" -> ["fri","sat"]).
   - excludedDates: array of YYYY-MM-DD dates to skip.
   - activitiesToSkip: array of activity names to exclude/omit.
   - timeLimits: { earliestStart?: "HH:MM", latestEnd?: "HH:MM" } (e.g. "nothing before 10:00" -> earliestStart: "10:00" ONLY; do NOT set latestEnd).
   - repeatPattern: { frequency?: "once"|"weekly"|"monthly"|"yearly", intervalWeeks?: number, maxWeeks?: number, onlyThisWeek?: boolean }.
   - otherConstraints: any explicit rule that doesn't fit above.
2. unclearQuestions:
   - Only add a question when an instruction is genuinely vague/ambiguous (e.g., "finish sometime next month", "maybe mornings or afternoons", "03/04" ambiguous numeric slash date) or self-contradictory.
   - Do NOT ask which year when a month+day is given (use nearest upcoming date >= ${todayIso}).
   - Do NOT ask for unstated start/end dates on recurring/day/time rules like "gym only on Tuesdays and Thursdays" or "nothing before 10:00".

USER TEXTS:
${textList.map((t, i) => `${i + 1}. "${t}"`).join('\n')}`;

    if (process.env.GEMINI_API_KEY) {
      for (const modelName of EXTRACTION_MODELS) {
        try {
          const response = await ai.models.generateContent({
            model: modelName,
            contents: extractionPrompt,
            config: buildGeminiConfig(modelName, {
              temperature: 0.1,
              responseMimeType: 'application/json',
              responseSchema: extractionSchema,
            }),
          });
          aiBundle = JSON.parse(response.text || '{}');
          break;
        } catch (err: any) {
          console.warn(`[Rule Extraction] ${modelName} failed (${err?.message || err}). Retrying...`);
        }
      }
    }

    const merged = mergeAndNormalizeExtractedRules(aiBundle, deterministicBundle);
    return res.json(merged);
  } catch (error: any) {
    console.error('Error extracting user rules:', error);
    return res.status(500).json({ error: 'Failed to extract user rules' });
  }
});

// AI Endpoint to smartly arrange multiple activities
app.post('/api/gemini/schedule-activities', async (req, res) => {
  try {
    const {
      activities,
      existingActivities,
      weekDays,
      nextWeekDays = [],
      nextWeekExistingActivities = [],
      refinementFeedback,
      previousProposal,
      currentDayId,
      todayDateKey,
      confirmedRules,
    }: {
      activities: BatchActivityRequest[];
      existingActivities: ExistingActivitySummary[];
      weekDays: WeekDaySummary[];
      nextWeekDays?: WeekDaySummary[];
      nextWeekExistingActivities?: ExistingActivitySummary[];
      refinementFeedback?: string;
      previousProposal?: any[];
      currentDayId?: string;
      todayDateKey?: string;
      confirmedRules?: UserRuleSpec[];
    } = req.body;

    if (!activities || !Array.isArray(activities) || activities.length === 0) {
      return res.status(400).json({ error: 'No activities provided' });
    }

    // Build active user rules: combine confirmedRules + deterministic extraction from activity descriptions & refinementFeedback
    const fallbackTexts = [
      ...activities.map((a) => (a.description ? `${a.title}: ${a.description}` : '')).filter(Boolean),
      refinementFeedback || '',
    ].filter(Boolean);
    const autoExtracted = extractUserRulesDeterministic(fallbackTexts, {
      refDate: todayDateKey ? new Date(`${todayDateKey}T00:00:00`) : new Date(),
    }).rules;
    const activeRules: UserRuleSpec[] =
      Array.isArray(confirmedRules) && confirmedRules.length > 0
        ? [
            ...confirmedRules.filter((r) => r.enabled !== false),
            ...autoExtracted.filter(
              (ar) =>
                !confirmedRules.some(
                  (cr) =>
                    cr.sourceText.trim().toLowerCase() === ar.sourceText.trim().toLowerCase() ||
                    cr.summary.trim().toLowerCase() === ar.summary.trim().toLowerCase()
                )
            ),
          ]
        : autoExtracted;

    // Determine eligible days for scheduling: ONLY current real day and subsequent days
    let eligibleDayIds = ALL_DAY_IDS;
    let pastDayIds: string[] = [];
    if (currentDayId && ALL_DAY_IDS.includes(currentDayId)) {
      const todayIdx = ALL_DAY_IDS.indexOf(currentDayId);
      eligibleDayIds = ALL_DAY_IDS.slice(todayIdx);
      pastDayIds = ALL_DAY_IDS.slice(0, todayIdx);
    }

    const currentWeekDateKeys = new Set((weekDays || []).map((w) => w.dateKey));

    const systemPrompt = `${MANDATORY_USER_PRIORITY_INSTRUCTION}

You are an elite, calm weekly scheduling architect.
Your job is to place requested activities into free time slots across the week while strictly obeying EVERY user rule and protecting LOCKED blocks.

PRIORITY ORDER:
1. User instructions & confirmed rules (HIGHEST PRIORITY)
2. App scheduling rules 1-7
3. Uploaded/existing items
4. AI assumptions

${activeRules.length > 0 ? `CONFIRMED USER RULES (MUST NEVER BE VIOLATED):\n${activeRules.map((r, i) => `${i + 1}. ${r.summary}`).join('\n')}\n` : ''}
STRICT PRIORITY RULES (FOLLOW IN ORDER 1 THROUGH 7):
0. ELIGIBLE DAYS & FULL-WEEK COMPLETENESS:
   - Real today is ${currentDayId || 'today'} (${todayDateKey || 'today'}). Current week eligible days are ONLY ${eligibleDayIds.join(', ')}. Never place on past days (${pastDayIds.join(', ') || 'none'}) or dates before ${todayDateKey || 'today'}.
   - Treat ALL LOCKED existing activities ("locked": true) as IMMOVABLE FIXED BLOCKS. Never overlap, move, resize, or remove them.
   - CRITICAL COMPLETENESS RULE: If an activity requests N times per week (frequency = N), NEVER add partial sessions (e.g., 1 or 2 out of 3) to the current week when unavailable/excluded/locked days prevent placing ALL N sessions in the current week. Instead, omit it from the current week completely and either schedule ALL N sessions starting next week (if recurring and next week fits all N) or list it in unplacedActivities with the exact reason.
1. RULE 1 (RESPECT USER DAY, TIME, DURATION & LIMITS):
   - Honor any day, specific time, duration (including <30m like 10m/15m/20m), earliestHour/latestHour, start/end dates, excluded days/dates, or skip requests given by the user.
   - Afternoon preference MUST start at or after 12:00. Morning MUST finish by 12:00.
2. RULE 2 (SINGLE CONTIGUOUS BLOCK):
   - Keep each activity session in one continuous block. Split a session only when no single free slot fits it.
3. RULE 3 (GROUP SIMILAR ACTIVITIES):
   - Group similar themes/categories on the same day when possible, balanced against Rule 5.
4. RULE 4 (10–15 MINUTE BUFFER):
   - Always leave a 10 to 15 minute transition buffer between any two activities.
5. RULE 5 (SPREAD THE LOAD):
   - Distribute activities evenly across eligible days. Avoid overloaded days next to completely empty days.
6. RULE 6 (DEMANDING ACTIVITIES IN PREFERRED HOURS):
   - Place demanding cognitive/physical activities in mornings (08:00–12:00) by default when user picked "anytime" — UNLESS a user time-limit rule forbids it.
7. RULE 7 (PROTECT MEALS, SLEEP & TRAVEL):
   - Keep sleep (00:00–07:00 and 23:00–24:00), meals (12:00–13:00 lunch, 19:00–20:00 dinner), and 15m travel buffer free unless user explicitly requested those hours.
8. ZERO OVERLAPS & CLEAN JSON:
   - Build a free-slot map per day and place ONLY inside open slots. Never place on excluded/unavailable days.`;

    const baseUserPrompt = `Arrange these activities cleanly into free slots:

REQUESTED ACTIVITIES:
${JSON.stringify(activities, null, 2)}

${activeRules.length > 0 ? `CONFIRMED USER RULES (STRUCTURED):\n${JSON.stringify(activeRules, null, 2)}\n` : ''}
TODAY: ${currentDayId || 'N/A'} (${todayDateKey || 'N/A'})
ELIGIBLE DAYS THIS WEEK: ${JSON.stringify(eligibleDayIds)}
CURRENT WEEK CALENDAR DAYS:
${JSON.stringify(weekDays.filter((w) => eligibleDayIds.includes(w.dayId)), null, 2)}
${nextWeekDays.length > 0 ? `NEXT WEEK CALENDAR DAYS (use ONLY if full requested frequency cannot fit in current week):\n${JSON.stringify(nextWeekDays, null, 2)}` : ''}

EXISTING & LOCKED ACTIVITIES IN CURRENT WEEK:
${JSON.stringify(existingActivities, null, 2)}
${nextWeekExistingActivities.length > 0 ? `EXISTING & LOCKED ACTIVITIES IN NEXT WEEK:\n${JSON.stringify(nextWeekExistingActivities, null, 2)}` : ''}
${
  refinementFeedback
    ? `
USER REFINEMENT FEEDBACK:
"${refinementFeedback}"
PREVIOUS PROPOSAL:
${JSON.stringify(previousProposal || [], null, 2)}
Apply requested changes while obeying all user rules, completeness, Rules 1–7, and zero overlaps.`
    : ''
}`;

    const SCHEDULING_MODELS = ['gemini-3.8-flash', 'gemini-3.1-flash-lite', 'gemini-flash-latest'];
    let scheduledResults: any[] = [];
    let unplacedActivities: any[] = [];
    let reasoning = 'Activities arranged in free slots around locked blocks with transition buffers and balanced daily load.';
    let successfulModel = '';

    const responseSchema = {
      type: Type.OBJECT,
      properties: {
        reasoning: { type: Type.STRING },
        scheduledActivities: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              title: { type: Type.STRING },
              dayId: { type: Type.STRING },
              dateKey: { type: Type.STRING },
              time: { type: Type.STRING },
              endTime: { type: Type.STRING },
              duration: { type: Type.STRING },
              repeat: { type: Type.STRING },
              category: { type: Type.STRING },
              notes: { type: Type.STRING },
            },
            required: ['title', 'dayId', 'dateKey', 'time', 'endTime', 'duration'],
          },
        },
        unplacedActivities: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              title: { type: Type.STRING },
              reason: { type: Type.STRING },
              alternatives: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    dayId: { type: Type.STRING },
                    dateKey: { type: Type.STRING },
                    time: { type: Type.STRING },
                    endTime: { type: Type.STRING },
                    duration: { type: Type.STRING },
                    label: { type: Type.STRING },
                  },
                },
              },
            },
          },
        },
      },
      required: ['reasoning', 'scheduledActivities'],
    };

    if (process.env.GEMINI_API_KEY) {
      for (const modelName of SCHEDULING_MODELS) {
        try {
          console.log(`[Batch AI] Attempting scheduling with model: ${modelName}...`);
          let attemptPrompt = baseUserPrompt;
          let acceptedFromModel = false;

          // Up to 2 passes if validation detects an overlap
          for (let pass = 0; pass < 2; pass++) {
            const response = await ai.models.generateContent({
              model: modelName,
              contents: attemptPrompt,
              config: buildGeminiConfig(modelName, {
                systemInstruction: systemPrompt,
                responseMimeType: 'application/json',
                responseSchema,
              }),
            });

            const parsed = JSON.parse(response.text || '{}');
            const candidateList = Array.isArray(parsed.scheduledActivities)
              ? parsed.scheduledActivities
              : [];
            const validation = validateScheduleInCode(
              candidateList,
              existingActivities || [],
              eligibleDayIds,
              activities,
              activeRules,
              {
                currentWeekDateKeys,
                nextWeekDays,
                nextWeekExisting: nextWeekExistingActivities,
                todayDateKey,
              }
            );

            if (validation.valid) {
              scheduledResults = candidateList;
              unplacedActivities = Array.isArray(parsed.unplacedActivities)
                ? parsed.unplacedActivities
                : [];
              if (parsed.reasoning) reasoning = parsed.reasoning;
              successfulModel = modelName;
              acceptedFromModel = true;
              console.log(
                `[Batch AI] Model ${modelName} passed validation (${scheduledResults.length} sessions, pass ${pass + 1}).`
              );
              break;
            } else {
              console.warn(
                `[Batch AI] Validation failed on ${modelName} (pass ${pass + 1}):`,
                validation.errors
              );
              attemptPrompt = `${baseUserPrompt}

PREVIOUS ATTEMPT HAD OVERLAPS / INCOMPLETE CURRENT WEEK / USER RULE VIOLATIONS:
${validation.errors.join('\n')}
You MUST re-run placement and fix EVERY overlap, incomplete current-week placement, and rule violation cleanly.`;
            }
          }

          if (acceptedFromModel) break;
        } catch (geminiErr: any) {
          console.warn(
            `[Batch AI] Model ${modelName} failed (${geminiErr?.message || geminiErr}). Retrying with next model...`
          );
        }
      }
    }

    // Compute deterministic smart placement (current week all-or-nothing + next week deferral)
    const algoPlan = fallbackSmartScheduler(
      activities,
      existingActivities || [],
      weekDays || [],
      currentDayId,
      activeRules,
      nextWeekDays || [],
      nextWeekExistingActivities || [],
      todayDateKey
    );

    // Final safety gate: validate AI result one more time; if invalid, empty when algoPlan succeeded,
    // or if algoPlan detected deferred/unplaced constraints AI overlooked, enforce algoPlan cleanly.
    const finalCheck = validateScheduleInCode(
      scheduledResults,
      existingActivities || [],
      eligibleDayIds,
      activities,
      activeRules,
      {
        currentWeekDateKeys,
        nextWeekDays,
        nextWeekExisting: nextWeekExistingActivities,
        todayDateKey,
      }
    );

    const hasAlgoDeferredOrBlocked =
      algoPlan.deferredToNextWeek.length > 0 || algoPlan.unplacedActivities.length > 0;
    const aiMissedNextWeekPlacement = algoPlan.deferredToNextWeek.some((def) => {
      const norm = def.title.trim().toLowerCase();
      return !scheduledResults.some(
        (s) =>
          s.title.trim().toLowerCase() === norm &&
          s.dateKey &&
          !currentWeekDateKeys.has(s.dateKey)
      );
    });

    if (
      !finalCheck.valid ||
      (scheduledResults.length === 0 &&
        (algoPlan.scheduledActivities.length > 0 || hasAlgoDeferredOrBlocked)) ||
      aiMissedNextWeekPlacement
    ) {
      scheduledResults = algoPlan.scheduledActivities;
      unplacedActivities = algoPlan.unplacedActivities;
      reasoning = algoPlan.reasoning;
      successfulModel = 'smart-slot-architect';
    } else if (algoPlan.unplacedActivities.length > 0) {
      const placedCounts = new Map<string, number>();
      scheduledResults.forEach((s) => {
        const key = String(s.title || '').replace(/\s*\(Part \d+\)$/i, '').trim().toLowerCase();
        placedCounts.set(key, (placedCounts.get(key) || 0) + 1);
      });

      const missingFromResults = algoPlan.unplacedActivities.filter((u) => {
        const reqAct = activities.find(
          (a) => a.title.trim().toLowerCase() === u.title.trim().toLowerCase()
        );
        const expected = reqAct ? Math.max(1, reqAct.frequency || 1) : 1;
        return (placedCounts.get(u.title.trim().toLowerCase()) || 0) < expected;
      });

      if (missingFromResults.length > 0) {
        unplacedActivities = missingFromResults.map((fallbackItem) => {
          const matchedAi = unplacedActivities.find(
            (aiItem) =>
              aiItem?.title &&
              aiItem.title.toLowerCase().includes(fallbackItem.title.trim().toLowerCase())
          );
          const aiAltsValid =
            Array.isArray(matchedAi?.alternatives) &&
            matchedAi.alternatives.length > 0 &&
            matchedAi.alternatives.every((alt: any) => alt.dayId && alt.time && alt.endTime);

          return {
            title: fallbackItem.title,
            reason:
              (matchedAi?.reason && matchedAi.reason.length <= 220
                ? matchedAi.reason
                : fallbackItem.reason) || fallbackItem.reason,
            alternatives: aiAltsValid ? matchedAi.alternatives.slice(0, 3) : fallbackItem.alternatives,
          };
        });
      }
    }

    // Step 6 & 7: Final deterministic enforcement + zero-violation check on all scheduled items
    const ruleVerification = validateZeroRuleViolations(
      scheduledResults.map((item: any, idx: number) => ({
        id: item.id || `batch-prop-${idx}`,
        title: item.title,
        dayId: item.dayId,
        dateKey: item.dateKey || weekDays.find((w) => w.dayId === item.dayId)?.dateKey,
        time: item.time,
        endTime: item.endTime,
        duration: item.duration,
        repeat: item.repeat || 'weekly',
        recurrenceEndDate: item.recurrenceEndDate,
        excludedDates: item.excludedDates,
        category: item.category || 'Focus',
        notes: item.notes,
        completed: false,
        status: 'todo',
      })),
      activeRules,
      { defaultAnchorDateKey: todayDateKey || weekDays[0]?.dateKey }
    );

    return res.json({
      success: true,
      reasoning,
      modelUsed: successfulModel || 'smart-slot-architect',
      scheduledActivities: ruleVerification.acceptedTasks,
      unplacedActivities,
      deferredToNextWeek: algoPlan.deferredToNextWeek,
      ruleReport: {
        removedCount: ruleVerification.removedCount,
        cappedRecurringCount: ruleVerification.cappedRecurringCount,
        appliedRuleCount: ruleVerification.appliedRuleCount,
        unfollowableInstructions: ruleVerification.unfollowableInstructions,
        summaryLine: ruleVerification.summaryLine,
      },
    });
  } catch (error: any) {
    console.error('Error scheduling activities:', error);
    return res.status(500).json({
      error: 'Failed to schedule activities',
      message: error?.message,
    });
  }
});

// AI Endpoint: Parse Schedule from Uploaded Image with multi-model fallback & userDescription
app.post('/api/gemini/parse-schedule-image', async (req, res) => {
  try {
    const {
      imageBase64,
      mimeType = 'image/jpeg',
      userDescription = '',
      weekDays = [],
      currentDayId,
      confirmedRules,
    }: {
      imageBase64: string;
      mimeType?: string;
      userDescription?: string;
      weekDays?: WeekDaySummary[];
      currentDayId?: string;
      confirmedRules?: UserRuleSpec[];
    } = req.body;

    if (!imageBase64) {
      return res.status(400).json({ error: 'No image data provided' });
    }

    // Active user rules (highest priority over uploaded image content)
    const activeRules: UserRuleSpec[] =
      Array.isArray(confirmedRules) && confirmedRules.length > 0
        ? confirmedRules.filter((r) => r.enabled !== false)
        : userDescription.trim()
        ? extractUserRulesDeterministic(userDescription.trim()).rules
        : [];

    // Clean base64 string
    const cleanBase64 = imageBase64.replace(/^data:image\/[a-zA-Z]+;base64,/, '');

    const ocrPrompt = `You are an expert schedule extraction AI. Analyze this image of a schedule, timetable, syllabus, or calendar carefully and extract scheduled events matching EVERY user rule below.

${userDescription ? `USER PROVIDED DESCRIPTION & INSTRUCTIONS (HIGHEST PRIORITY):
"${userDescription}"
Follow every constraint literally. If the image conflicts with the user's description (for example, image lists classes through January while user says classes finish on December 15), follow the user and omit/cap items outside user limits.` : ''}

${activeRules.length > 0 ? `CONFIRMED STRUCTURED USER RULES (MUST ENFORCE STRICTLY):
${activeRules.map((r, i) => `${i + 1}. ${r.summary}`).join('\n')}` : ''}

CRITICAL RULES:
1. EXTRACT ALL VALID ACTIVITIES:
   - Carefully inspect every column, row, table cell, or event block in the image.
   - Extract all valid activities (e.g. 7 or more) unless excluded/skipped or outside dates stated by the user.
2. NO HALLUCINATIONS:
   - Extract only what is visibly present in the image (or explicitly specified by the user).
   - DO NOT invent, guess, or add fake placeholder activities or dates outside user limits.
3. DAYS OF THE WEEK & DATES:
   - Check headers for day names in English (Mon..Sun) or Portuguese/Spanish (Seg..Dom).
   - Map strictly to: 'mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'.
   - If the image shows an explicit calendar date for an entry (e.g. "2027-01-12" or "Jan 12"), include "dateKey" as "YYYY-MM-DD".
4. TIMES & DURATIONS:
   - Extract 24-hour start time "HH:MM" (e.g. "09:00", "13:30", "15:00") and end time "HH:MM" (e.g. "10:30", "15:00", "16:30").
   - If duration is not written, compute it from start and end times (e.g. "1h", "45m", "1h 30m").

For each activity found:
- title: concise title/name of the activity
- dayId: day of the week ('mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun')
- dateKey: optional explicit YYYY-MM-DD date if printed on the image
- time: start time formatted strictly as 24-hour "HH:MM"
- endTime: end time formatted strictly as 24-hour "HH:MM"
- duration: duration string (e.g. "1h", "45m", "1h 30m", "15m")
- repeat: repetition frequency ('once', 'weekly', 'monthly', or 'yearly'). Default to 'weekly' for recurring timetable entries.
- locked: boolean (true if fixed class/work shift, false otherwise)
- category: Inferred category ('Focus', 'Work', 'Health', 'Personal', 'Class', 'Errands')
- notes: room number, professor, location, or details visible in the image

Return clean JSON matching the schema.`;

    const VISION_MODELS = ['gemini-3.8-flash', 'gemini-3.1-flash-lite', 'gemini-flash-latest'];
    let extractedActivities: any[] = [];
    let scheduleTitle = 'Extracted Weekly Schedule';
    let successfulModel = '';
    let lastError: any = null;

    if (process.env.GEMINI_API_KEY) {
      for (const modelName of VISION_MODELS) {
        try {
          console.log(`[Schedule OCR] Attempting image analysis with model: ${modelName}...`);
          const response = await ai.models.generateContent({
            model: modelName,
            contents: [
              {
                role: 'user',
                parts: [
                  { text: ocrPrompt },
                  {
                    inlineData: {
                      data: cleanBase64,
                      mimeType: mimeType || 'image/jpeg',
                    },
                  },
                ],
              },
            ],
            config: buildGeminiConfig(modelName, {
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  scheduleTitle: { type: Type.STRING },
                  extractedActivities: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        title: { type: Type.STRING },
                        dayId: { type: Type.STRING },
                        dateKey: { type: Type.STRING },
                        time: { type: Type.STRING },
                        endTime: { type: Type.STRING },
                        duration: { type: Type.STRING },
                        repeat: { type: Type.STRING },
                        locked: { type: Type.BOOLEAN },
                        category: { type: Type.STRING },
                        notes: { type: Type.STRING },
                      },
                      required: ['title', 'dayId', 'time'],
                    },
                  },
                },
                required: ['extractedActivities'],
              },
            }),
          });

          const parsed = JSON.parse(response.text || '{}');
          if (parsed.extractedActivities && Array.isArray(parsed.extractedActivities)) {
            const normalizeDay = (val: string): string => {
              if (!val) return currentDayId || 'mon';
              const s = val.toLowerCase().trim();
              if (s.startsWith('mon') || s.startsWith('seg')) return 'mon';
              if (s.startsWith('tue') || s.startsWith('ter')) return 'tue';
              if (s.startsWith('wed') || s.startsWith('qua')) return 'wed';
              if (s.startsWith('thu') || s.startsWith('qui')) return 'thu';
              if (s.startsWith('fri') || s.startsWith('sex')) return 'fri';
              if (s.startsWith('sat') || s.startsWith('sab') || s.startsWith('sáb')) return 'sat';
              if (s.startsWith('sun') || s.startsWith('dom')) return 'sun';
              return ALL_DAY_IDS.includes(s) ? s : (currentDayId || 'mon');
            };

            extractedActivities = parsed.extractedActivities.map((act: any, idx: number) => {
              const normalizedDayId = normalizeDay(act.dayId);
              const matchedDay = weekDays.find((w: any) => w.dayId === normalizedDayId);
              const explicitIso =
                typeof act.dateKey === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(act.dateKey.trim())
                  ? act.dateKey.trim()
                  : undefined;
              return {
                id: `ocr-${Date.now()}-${idx}-${Math.random().toString(36).substr(2, 6)}`,
                title: act.title || 'Scheduled Activity',
                dayId: normalizedDayId,
                dateKey: explicitIso || matchedDay?.dateKey,
                time: act.time || '09:00',
                endTime: act.endTime || '10:00',
                duration: act.duration || '1h',
                repeat: act.repeat || 'weekly',
                locked: Boolean(act.locked),
                category: act.category || 'Focus',
                notes: act.notes || '',
                isUploadedSchedule: true,
                completed: false,
                status: 'todo',
              };
            });

            if (parsed.scheduleTitle) scheduleTitle = parsed.scheduleTitle;
            successfulModel = modelName;
            console.log(`[Schedule OCR] Succeeded with model: ${modelName} (${extractedActivities.length} activities extracted)`);
            break;
          }
        } catch (err: any) {
          lastError = err;
          console.warn(`[Schedule OCR] Model ${modelName} failed (${err?.message || err}). Retrying with next model...`);
        }
      }
    }

    if (extractedActivities.length === 0) {
      const isDemandError =
        lastError?.message?.includes('demand') ||
        lastError?.message?.includes('503') ||
        lastError?.message?.includes('RESOURCE_EXHAUSTED') ||
        lastError?.status === 503 ||
        lastError?.status === 429;

      return res.status(422).json({
        error: 'No activities detected',
        message: isDemandError
          ? 'AI services are experiencing high demand right now. Please try again in a few moments, or write a description in the text box below to help.'
          : 'Could not clearly identify activities in this image. Please ensure times and activity names are legible, or provide details in the description box below.',
      });
    }

    // Step 6 & 7: Enforce all confirmed user rules in code + zero-violation validation pass
    const ruleEnforcement = validateZeroRuleViolations(extractedActivities, activeRules, {
      treatAllAsClassSchedule: true,
      defaultAnchorDateKey: weekDays[0]?.dateKey,
    });

    return res.json({
      success: true,
      scheduleTitle,
      modelUsed: successfulModel,
      activities: ruleEnforcement.acceptedTasks,
      ruleReport: {
        removedCount: ruleEnforcement.removedCount,
        cappedRecurringCount: ruleEnforcement.cappedRecurringCount,
        appliedRuleCount: ruleEnforcement.appliedRuleCount,
        unfollowableInstructions: ruleEnforcement.unfollowableInstructions,
        summaryLine: ruleEnforcement.summaryLine,
      },
    });
  } catch (error: any) {
    console.error('Error parsing schedule image:', error);
    return res.status(500).json({
      error: 'Failed to parse schedule image',
      message: error?.message,
    });
  }
});

function parseDurationToMinutes(dur?: string): number {
  if (!dur) return 60;
  const str = dur.toLowerCase().trim();
  const hmMatch = str.match(/(\d+(?:\.\d+)?)\s*h\s*(\d+)(?:m)?/);
  if (hmMatch) return Math.round(parseFloat(hmMatch[1]) * 60) + parseInt(hmMatch[2], 10);
  let total = 0;
  const hMatch = str.match(/(\d+(?:\.\d+)?)\s*h/);
  if (hMatch) total += Math.round(parseFloat(hMatch[1]) * 60);
  const mMatch = str.match(/(\d+)\s*m/);
  if (mMatch) total += parseInt(mMatch[1], 10);
  if (total === 0) {
    const rawNum = parseInt(str, 10);
    if (!isNaN(rawNum)) total = rawNum;
  }
  // Support durations as short as 5 minutes
  return Math.max(5, total || 30);
}

interface DayInterval {
  start: number;
  end: number;
  locked: boolean;
  category: string;
  title: string;
}

function classifyActivityCategory(title: string, notes?: string): string {
  const s = `${title} ${notes || ''}`.toLowerCase();
  if (/(gym|workout|run|yoga|swim|exercise|sport|fitness)/.test(s)) return 'Health';
  if (/(study|read|exam|research|math|physics|code|programming|deep|learn|language|course)/.test(s)) return 'Focus';
  if (/(meeting|work|sprint|client|email|standup|project|architecture|office)/.test(s)) return 'Work';
  if (/(grocery|errand|shop|clean|laundry|bank|chores)/.test(s)) return 'Errands';
  return 'Personal';
}

function isDemandingActivity(title: string, notes?: string): boolean {
  const s = `${title} ${notes || ''}`.toLowerCase();
  return /(study|deep|work|code|programming|math|physics|chemistry|exam|research|write|writing|architecture|project|learn|focus)/.test(s);
}

function parseExplicitDayPreferences(description?: string): string[] {
  if (!description) return [];
  // Strip clauses that express exclusions/unavailability so "not on Friday" never reads as preferring Friday
  const bundle = extractUserRulesDeterministic(description);
  const excludedClauses = new Set(
    bundle.rules
      .filter((r) => (r.excludedDays && r.excludedDays.length > 0) || (r.excludedDates && r.excludedDates.length > 0))
      .map((r) => r.sourceText.trim().toLowerCase())
  );

  // If user stated explicit includedDays rules ("only on Tue/Thu"), honor those directly
  const explicitIncluded = bundle.rules.flatMap((r) => r.includedDays || []);
  if (explicitIncluded.length > 0) {
    return Array.from(new Set(explicitIncluded));
  }

  const positiveText = description
    .split(/(?<=[.!?\n;])\s+|\n+|;+/)
    .map((s) => s.trim())
    .filter((s) => {
      const clean = s.replace(/[.!?]+$/, '').trim().toLowerCase();
      if (excludedClauses.has(clean)) return false;
      if (
        /\b(not\s+available|unavailable|not\s+on|never\s+on|avoid|skip|except|off\s+on|can'?t|cannot|don'?t|do\s+not|busy|blocked|aren't\s+available|isn't\s+available)\b/i.test(
          clean
        )
      ) {
        return false;
      }
      return true;
    })
    .join(' ');

  if (!positiveText.trim()) return [];
  const lower = positiveText.toLowerCase();
  const matched: string[] = [];
  const patterns: [RegExp, string][] = [
    [/\b(mon|monday|mondays)\b/, 'mon'],
    [/\b(tue|tues|tuesday|tuesdays)\b/, 'tue'],
    [/\b(wed|wednesday|wednesdays)\b/, 'wed'],
    [/\b(thu|thur|thurs|thursday|thursdays)\b/, 'thu'],
    [/\b(fri|friday|fridays)\b/, 'fri'],
    [/\b(sat|saturday|saturdays)\b/, 'sat'],
    [/\b(sun|sunday|sundays)\b/, 'sun'],
  ];
  patterns.forEach(([re, id]) => {
    if (re.test(lower)) matched.push(id);
  });
  if (/\bweekends?\b/.test(lower)) {
    if (!matched.includes('sat')) matched.push('sat');
    if (!matched.includes('sun')) matched.push('sun');
  }
  if (/\bweekdays?\b/.test(lower)) {
    ['mon', 'tue', 'wed', 'thu', 'fri'].forEach((id) => {
      if (!matched.includes(id)) matched.push(id);
    });
  }
  return matched;
}

function parseExplicitStartTime(description?: string): number | null {
  if (!description) return null;
  const match = description.match(/\b(?:at\s+)?(\d{1,2}):(\d{2})\b/);
  if (match) {
    const h = parseInt(match[1], 10);
    const m = parseInt(match[2], 10);
    if (h >= 0 && h < 24 && m >= 0 && m < 60) {
      return h * 60 + m;
    }
  }
  return null;
}

interface DeferredActivityNotice {
  title: string;
  requestedFrequency: number;
  currentWeekFitCount: number;
  reason: string;
  warningMessage: string;
  nextWeekSessions: {
    dayId: string;
    dateKey: string;
    time: string;
    endTime: string;
  }[];
}

// Smart Free-Slot Architect (enforces User Rules FIRST, Locked blocks, full-week frequency completeness, next-week deferral, and 3 closest alternatives)
function fallbackSmartScheduler(
  activities: BatchActivityRequest[],
  existing: ExistingActivitySummary[],
  weekDays: WeekDaySummary[],
  currentDayId?: string,
  confirmedRules: UserRuleSpec[] = [],
  nextWeekDays: WeekDaySummary[] = [],
  nextWeekExisting: ExistingActivitySummary[] = [],
  todayDateKey?: string
): {
  scheduledActivities: any[];
  unplacedActivities: any[];
  deferredToNextWeek: DeferredActivityNotice[];
  reasoning: string;
} {
  const BUFFER_MINS = 15; // Rule 4: 10-15 min transition buffer
  const results: any[] = [];
  const unplacedActivities: any[] = [];
  const deferredToNextWeek: DeferredActivityNotice[] = [];

  // Only schedule current week from current real day onwards
  let eligibleCurrentDays = ALL_DAY_IDS;
  if (currentDayId && ALL_DAY_IDS.includes(currentDayId)) {
    const todayIdx = ALL_DAY_IDS.indexOf(currentDayId);
    eligibleCurrentDays = ALL_DAY_IDS.slice(todayIdx);
  }

  const buildBusyMap = (items: ExistingActivitySummary[]): Record<string, DayInterval[]> => {
    const map: Record<string, DayInterval[]> = {};
    ALL_DAY_IDS.forEach((d) => {
      map[d] = [];
    });
    items.forEach((act) => {
      const dayKey = ALL_DAY_IDS.includes(act.dayId) ? act.dayId : 'mon';
      const start = hhmmToMinutes(act.time || '09:00');
      const dur =
        act.endTime && hhmmToMinutes(act.endTime) > start
          ? hhmmToMinutes(act.endTime) - start
          : parseDurationToMinutes(act.duration);
      map[dayKey].push({
        start,
        end: Math.min(1440, start + dur),
        locked: Boolean(act.locked),
        category: act.category || classifyActivityCategory(act.title),
        title: act.title,
      });
    });
    return map;
  };

  const cloneBusyMap = (m: Record<string, DayInterval[]>): Record<string, DayInterval[]> => {
    const copy: Record<string, DayInterval[]> = {};
    ALL_DAY_IDS.forEach((d) => {
      copy[d] = [...(m[d] || [])];
    });
    return copy;
  };

  let curBusyMap = buildBusyMap(existing);
  let nextBusyMap = buildBusyMap(
    nextWeekExisting.length > 0 ? nextWeekExisting : existing.filter((e) => e.locked)
  );

  const isMealOrSleepTime = (startM: number, endM: number, allowMealOrSleep: boolean): boolean => {
    if (allowMealOrSleep) return false;
    if (startM < 7 * 60 || endM > 23 * 60) return true;
    if (startM < 13 * 60 && 12 * 60 < endM) return true;
    if (startM < 20 * 60 && 19 * 60 < endM) return true;
    return false;
  };

  const canPlaceOnDayMap = (
    busyMap: Record<string, DayInterval[]>,
    dayId: string,
    startM: number,
    endM: number,
    enforceBuffer: boolean = true,
    allowMealOrSleep: boolean = false
  ): boolean => {
    if (startM < 0 || endM > 1440 || startM >= endM) return false;
    if (isMealOrSleepTime(startM, endM, allowMealOrSleep)) return false;

    const busyList = busyMap[dayId] || [];
    for (const b of busyList) {
      if (startM < b.end && b.start < endM) return false;
      if (enforceBuffer) {
        const buf = BUFFER_MINS;
        if (startM < b.end + buf && b.start - buf < endM) return false;
      }
    }
    return true;
  };

  const computeBounds = (act: BatchActivityRequest, durMins: number, matchingRules: UserRuleSpec[]) => {
    const isAfternoon =
      act.timePreference === 'afternoon' || act.timeConstraint?.toLowerCase() === 'afternoon';
    const isMorning =
      act.timePreference === 'morning' || act.timeConstraint?.toLowerCase() === 'morning';
    const isEvening =
      act.timePreference === 'evening' || act.timeConstraint?.toLowerCase() === 'evening';

    let minStart = 7 * 60;
    let maxEnd = 22 * 60 + 30;
    let allowCustomMealSleep = false;

    if (isAfternoon) {
      minStart = 12 * 60;
      maxEnd = 23 * 60;
      if (act.earliestHour) minStart = Math.max(12 * 60, hhmmToMinutes(act.earliestHour));
      if (act.latestHour) maxEnd = Math.max(minStart + durMins, hhmmToMinutes(act.latestHour));
    } else if (isMorning) {
      minStart = 7 * 60;
      maxEnd = 12 * 60;
      if (act.earliestHour) {
        minStart = hhmmToMinutes(act.earliestHour);
        if (minStart < 7 * 60) allowCustomMealSleep = true;
      }
      if (act.latestHour) maxEnd = Math.min(12 * 60, hhmmToMinutes(act.latestHour));
    } else if (isEvening) {
      minStart = 17 * 60;
      maxEnd = 22 * 60 + 30;
    } else if (act.timePreference === 'custom' || (act.earliestHour && act.latestHour)) {
      if (act.earliestHour) minStart = hhmmToMinutes(act.earliestHour);
      if (act.latestHour) maxEnd = hhmmToMinutes(act.latestHour);
      allowCustomMealSleep = true;
    }

    matchingRules.forEach((r) => {
      if (r.timeLimits?.earliestStart) {
        minStart = Math.max(minStart, hhmmToMinutes(r.timeLimits.earliestStart));
        allowCustomMealSleep = true;
      }
      if (r.timeLimits?.latestEnd) {
        maxEnd = Math.min(maxEnd, hhmmToMinutes(r.timeLimits.latestEnd));
        allowCustomMealSleep = true;
      }
    });

    return { minStart, maxEnd, allowCustomMealSleep, isAfternoon, isMorning };
  };

  const getCandidateDaysOrdered = (
    busyMap: Record<string, DayInterval[]>,
    targetWeekDays: WeekDaySummary[],
    baseEligibleDays: string[],
    preferredDays: string[],
    category: string,
    matchingRules: UserRuleSpec[]
  ): string[] => {
    let allowedDays = [...baseEligibleDays];

    matchingRules.forEach((r) => {
      if (r.includedDays && r.includedDays.length > 0) {
        allowedDays = allowedDays.filter((d) => r.includedDays!.includes(d as any));
      }
      if (r.excludedDays && r.excludedDays.length > 0) {
        allowedDays = allowedDays.filter((d) => !r.excludedDays!.includes(d as any));
      }
      if (r.startDate) {
        allowedDays = allowedDays.filter((d) => {
          const wd = targetWeekDays.find((w) => w.dayId === d);
          return !wd || wd.dateKey >= r.startDate!;
        });
      }
      if (r.endDate) {
        allowedDays = allowedDays.filter((d) => {
          const wd = targetWeekDays.find((w) => w.dayId === d);
          return !wd || wd.dateKey <= r.endDate!;
        });
      }
      if (r.excludedDates && r.excludedDates.length > 0) {
        allowedDays = allowedDays.filter((d) => {
          const wd = targetWeekDays.find((w) => w.dayId === d);
          return !wd || !r.excludedDates!.includes(wd.dateKey);
        });
      }
    });

    // STRICT: if user gave preferred/included days, NEVER fall back to disallowed days when pool is empty
    const searchDays =
      preferredDays.length > 0 ? allowedDays.filter((d) => preferredDays.includes(d)) : allowedDays;

    return searchDays.sort((a, b) => {
      const aBusy = busyMap[a] || [];
      const bBusy = busyMap[b] || [];
      const aMins = aBusy.reduce((s, iv) => s + (iv.end - iv.start), 0);
      const bMins = bBusy.reduce((s, iv) => s + (iv.end - iv.start), 0);
      const aSameCat = aBusy.some((iv) => iv.category === category) ? -25 : 0;
      const bSameCat = bBusy.some((iv) => iv.category === category) ? -25 : 0;
      return aMins + aSameCat - (bMins + bSameCat);
    });
  };

  const findBestSlotOnDayMap = (
    busyMap: Record<string, DayInterval[]>,
    dayId: string,
    durMins: number,
    minStart: number,
    maxEnd: number,
    preferMorning: boolean,
    explicitStart: number | null,
    allowMealOrSleep: boolean
  ): { start: number; end: number } | null => {
    const candidates: number[] = [];

    if (explicitStart !== null && explicitStart >= minStart && explicitStart + durMins <= maxEnd) {
      candidates.push(explicitStart);
    }

    for (let s = Math.max(0, Math.floor(minStart / 30) * 30); s + durMins <= maxEnd; s += 30) {
      if (s >= minStart && !candidates.includes(s)) candidates.push(s);
    }
    for (let s = Math.max(0, minStart); s + durMins <= maxEnd; s += 15) {
      if (!candidates.includes(s)) candidates.push(s);
    }

    candidates.sort((a, b) => {
      if (explicitStart !== null) {
        const da = Math.abs(a - explicitStart);
        const db = Math.abs(b - explicitStart);
        if (da !== db) return da - db;
      }
      if (preferMorning) {
        const aMorn = a >= 8 * 60 && a + durMins <= 12 * 60 ? 0 : 1;
        const bMorn = b >= 8 * 60 && b + durMins <= 12 * 60 ? 0 : 1;
        if (aMorn !== bMorn) return aMorn - bMorn;
      }
      const aAlign = a % 30 === 0 ? 0 : 1;
      const bAlign = b % 30 === 0 ? 0 : 1;
      if (aAlign !== bAlign) return aAlign - bAlign;
      return a - b;
    });

    for (const s of candidates) {
      if (canPlaceOnDayMap(busyMap, dayId, s, s + durMins, true, allowMealOrSleep)) {
        return { start: s, end: s + durMins };
      }
    }
    for (const s of candidates) {
      const e = s + durMins;
      if (isMealOrSleepTime(s, e, allowMealOrSleep)) continue;
      const busyList = busyMap[dayId] || [];
      const blocked = busyList.some((b) => s < b.end + 10 && b.start - 10 < e);
      if (!blocked) return { start: s, end: e };
    }
    return null;
  };

  const tryPlaceFullFrequencyOnWeek = (
    act: BatchActivityRequest,
    baseBusyMap: Record<string, DayInterval[]>,
    targetWeekDays: WeekDaySummary[],
    baseEligibleDays: string[],
    category: string,
    durMins: number,
    minStart: number,
    maxEnd: number,
    preferMorning: boolean,
    explicitStart: number | null,
    explicitDays: string[],
    allowCustomMealSleep: boolean,
    matchingRules: UserRuleSpec[],
    endRuleDate?: string
  ): {
    allFitted: boolean;
    placedItems: any[];
    nextBusyMap: Record<string, DayInterval[]>;
  } => {
    const requestedFreq = Math.max(1, act.frequency || 1);
    const trialMap = cloneBusyMap(baseBusyMap);
    const placedItems: any[] = [];

    for (let repIdx = 0; repIdx < requestedFreq; repIdx++) {
      const dayCandidates = getCandidateDaysOrdered(
        trialMap,
        targetWeekDays,
        baseEligibleDays,
        explicitDays,
        category,
        matchingRules
      );
      let placed = false;

      for (const dayId of dayCandidates) {
        const alreadyHasTitle = trialMap[dayId].some(
          (b) => b.title.trim().toLowerCase() === act.title.trim().toLowerCase()
        );
        if (alreadyHasTitle) continue;

        const slot = findBestSlotOnDayMap(
          trialMap,
          dayId,
          durMins,
          minStart,
          maxEnd,
          preferMorning,
          explicitStart,
          allowCustomMealSleep
        );
        if (slot) {
          const matchedDay = targetWeekDays.find((d) => d.dayId === dayId) || targetWeekDays[0];
          trialMap[dayId].push({
            start: slot.start,
            end: slot.end,
            locked: false,
            category,
            title: act.title,
          });
          placedItems.push({
            title: act.title,
            dayId,
            dateKey: matchedDay?.dateKey,
            time: minutesToHhmm(slot.start),
            endTime: minutesToHhmm(slot.end),
            duration: act.duration || `${durMins}m`,
            repeat: act.repeat || 'weekly',
            recurrenceEndDate: endRuleDate,
            category,
            notes: act.description || `Scheduled session for ${act.title}`,
          });
          placed = true;
          break;
        }
      }

      if (!placed && durMins >= 40) {
        const part1Dur = Math.floor(durMins / 2 / 5) * 5;
        const part2Dur = durMins - part1Dur;
        for (const dayId of dayCandidates) {
          const alreadyHasTitle = trialMap[dayId].some(
            (b) => b.title.trim().toLowerCase() === act.title.trim().toLowerCase()
          );
          if (alreadyHasTitle) continue;

          const s1 = findBestSlotOnDayMap(
            trialMap,
            dayId,
            part1Dur,
            minStart,
            maxEnd,
            preferMorning,
            explicitStart,
            allowCustomMealSleep
          );
          if (!s1) continue;

          trialMap[dayId].push({
            start: s1.start,
            end: s1.end,
            locked: false,
            category,
            title: act.title,
          });
          const s2 = findBestSlotOnDayMap(
            trialMap,
            dayId,
            part2Dur,
            minStart,
            maxEnd,
            preferMorning,
            null,
            allowCustomMealSleep
          );
          if (s2) {
            trialMap[dayId].push({
              start: s2.start,
              end: s2.end,
              locked: false,
              category,
              title: act.title,
            });
            const matchedDay = targetWeekDays.find((d) => d.dayId === dayId) || targetWeekDays[0];
            placedItems.push(
              {
                title: `${act.title} (Part 1)`,
                dayId,
                dateKey: matchedDay?.dateKey,
                time: minutesToHhmm(s1.start),
                endTime: minutesToHhmm(s1.end),
                duration: `${part1Dur}m`,
                repeat: act.repeat || 'weekly',
                recurrenceEndDate: endRuleDate,
                category,
                notes: act.description || `Split session (no single ${act.duration} free slot fitted)`,
              },
              {
                title: `${act.title} (Part 2)`,
                dayId,
                dateKey: matchedDay?.dateKey,
                time: minutesToHhmm(s2.start),
                endTime: minutesToHhmm(s2.end),
                duration: `${part2Dur}m`,
                repeat: act.repeat || 'weekly',
                recurrenceEndDate: endRuleDate,
                category,
                notes: act.description || `Split session (no single ${act.duration} free slot fitted)`,
              }
            );
            placed = true;
            break;
          } else {
            trialMap[dayId].pop();
          }
        }
      }

      if (!placed) {
        return { allFitted: false, placedItems, nextBusyMap: baseBusyMap };
      }
    }

    return { allFitted: true, placedItems, nextBusyMap: trialMap };
  };

  const computeThreeClosestAlternatives = (
    act: BatchActivityRequest,
    busyMap: Record<string, DayInterval[]>,
    targetWeekDays: WeekDaySummary[],
    durMins: number,
    minStart: number,
    maxEnd: number,
    allowedDays: string[]
  ) => {
    const alts: {
      dayId: string;
      dateKey: string;
      time: string;
      endTime: string;
      duration: string;
      label: string;
    }[] = [];

    const desiredMid = Math.round((minStart + maxEnd) / 2);
    const rankedSlots: { dayId: string; dateKey: string; start: number; end: number; score: number }[] = [];

    for (const dId of allowedDays) {
      const matchedDay = targetWeekDays.find((d) => d.dayId === dId) || targetWeekDays[0];
      for (let s = Math.max(0, minStart); s + durMins <= Math.min(1440, maxEnd); s += 30) {
        const e = s + durMins;
        const busyList = busyMap[dId] || [];
        const collides = busyList.some((b) => s < b.end + 10 && b.start - 10 < e);
        if (!collides && !isMealOrSleepTime(s, e, minStart < 7 * 60 || maxEnd > 23 * 60)) {
          const mid = Math.round((s + e) / 2);
          rankedSlots.push({
            dayId: dId,
            dateKey: matchedDay?.dateKey || '',
            start: s,
            end: e,
            score: Math.abs(mid - desiredMid),
          });
        }
      }
    }

    rankedSlots.sort((a, b) => a.score - b.score);
    const seen = new Set<string>();
    for (const slot of rankedSlots) {
      const key = `${slot.dayId}_${slot.start}`;
      if (seen.has(key)) continue;
      seen.add(key);
      alts.push({
        dayId: slot.dayId,
        dateKey: slot.dateKey,
        time: minutesToHhmm(slot.start),
        endTime: minutesToHhmm(slot.end),
        duration: act.duration || `${durMins}m`,
        label: `${slot.dayId.toUpperCase()} ${minutesToHhmm(slot.start)}–${minutesToHhmm(slot.end)}`,
      });
      if (alts.length >= 3) break;
    }

    return alts;
  };

  const buildUnavailabilityReason = (
    act: BatchActivityRequest,
    matchingRules: UserRuleSpec[],
    explicitDays: string[],
    currentAllowedDays: string[],
    currentFittedSessions: number
  ): string => {
    const requestedFreq = Math.max(1, act.frequency || 1);
    const reasons: string[] = [];

    const ruleSummaries = matchingRules.map((r) => r.summary).filter(Boolean);
    if (ruleSummaries.length > 0) {
      reasons.push(`your rules (${ruleSummaries.join('; ')})`);
    } else if (explicitDays.length > 0) {
      reasons.push(`your day selection (${explicitDays.map((d) => d.toUpperCase()).join(', ')})`);
    }

    if (eligibleCurrentDays.length < ALL_DAY_IDS.length) {
      reasons.push(
        `only ${eligibleCurrentDays.length} days remain in this week from today (${(currentDayId || 'today').toUpperCase()}${todayDateKey ? ` ${todayDateKey}` : ''})`
      );
    }

    if (currentAllowedDays.length >= requestedFreq && currentFittedSessions < requestedFreq) {
      reasons.push('locked or existing activities occupy the remaining free time slots');
    }

    if (reasons.length === 0) {
      reasons.push(
        `only ${currentFittedSessions} of ${requestedFreq} requested slots are free this week`
      );
    }

    return reasons.join(' and ');
  };

  const prioritizedActivities = [...activities].sort((a, b) => {
    const aConst = a.timePreference === 'custom' || parseExplicitStartTime(a.description) !== null ? 0 : 1;
    const bConst = b.timePreference === 'custom' || parseExplicitStartTime(b.description) !== null ? 0 : 1;
    if (aConst !== bConst) return aConst - bConst;
    const aDem = isDemandingActivity(a.title, a.description) ? 0 : 1;
    const bDem = isDemandingActivity(b.title, b.description) ? 0 : 1;
    return aDem - bDem;
  });

  prioritizedActivities.forEach((act) => {
    const category = classifyActivityCategory(act.title, act.description);
    const matchingRules = confirmedRules.filter((r) =>
      ruleAppliesToActivity(r, { title: act.title, category, notes: act.description })
    );

    // Check if user rule explicitly skips this activity
    const skippedByRule = matchingRules.some(
      (r) =>
        r.activitiesToSkip &&
        r.activitiesToSkip.some((s) => {
          const sl = s.trim().toLowerCase();
          return sl.length >= 2 && (act.title.toLowerCase().includes(sl) || sl.includes(act.title.toLowerCase()));
        })
    );
    if (skippedByRule) {
      return;
    }

    const durMins = parseDurationToMinutes(act.duration);
    const preferMorning = act.timePreference === 'anytime' && isDemandingActivity(act.title, act.description);
    const explicitStart = parseExplicitStartTime(act.description);
    const explicitDays = parseExplicitDayPreferences(act.description);
    const { minStart, maxEnd, allowCustomMealSleep } = computeBounds(act, durMins, matchingRules);

    const endRuleDate = matchingRules.reduce<string | undefined>((acc, r) => {
      if (!r.endDate) return acc;
      return !acc || r.endDate < acc ? r.endDate : acc;
    }, undefined);

    const requestedFreq = Math.max(1, act.frequency || 1);
    const currentAllowedDays = getCandidateDaysOrdered(
      curBusyMap,
      weekDays,
      eligibleCurrentDays,
      explicitDays,
      category,
      matchingRules
    );

    // Try fitting ALL requestedFreq sessions in the current week
    const currentAttempt = tryPlaceFullFrequencyOnWeek(
      act,
      curBusyMap,
      weekDays,
      eligibleCurrentDays,
      category,
      durMins,
      minStart,
      maxEnd,
      preferMorning,
      explicitStart,
      explicitDays,
      allowCustomMealSleep,
      matchingRules,
      endRuleDate
    );

    if (currentAttempt.allFitted) {
      curBusyMap = currentAttempt.nextBusyMap;
      results.push(...currentAttempt.placedItems);
      return;
    }

    // Current week could NOT hold the full requested frequency:
    // NEVER add partial sessions to the current week.
    const fittedSessionsCount = new Set(
      currentAttempt.placedItems.map((it) => `${it.dayId}_${it.dateKey || ''}`)
    ).size;
    const reasonText = buildUnavailabilityReason(
      act,
      matchingRules,
      explicitDays,
      currentAllowedDays,
      fittedSessionsCount
    );

    const isRecurring = (act.repeat || 'weekly') !== 'once';
    if (isRecurring && nextWeekDays.length > 0) {
      const nextAttempt = tryPlaceFullFrequencyOnWeek(
        act,
        nextBusyMap,
        nextWeekDays,
        ALL_DAY_IDS,
        category,
        durMins,
        minStart,
        maxEnd,
        preferMorning,
        explicitStart,
        explicitDays,
        allowCustomMealSleep,
        matchingRules,
        endRuleDate
      );

      if (nextAttempt.allFitted) {
        nextBusyMap = nextAttempt.nextBusyMap;
        results.push(...nextAttempt.placedItems);
        deferredToNextWeek.push({
          title: act.title,
          requestedFrequency: requestedFreq,
          currentWeekFitCount: fittedSessionsCount,
          reason: reasonText,
          warningMessage: `In the current week, "${act.title}" (${requestedFreq}x/week) could not be added because ${reasonText}. It was NOT added to this week, and next week it will be correctly added and arranged.`,
          nextWeekSessions: nextAttempt.placedItems.map((it) => ({
            dayId: it.dayId,
            dateKey: it.dateKey,
            time: it.time,
            endTime: it.endTime,
          })),
        });
        return;
      }
    }

    // Even next week cannot fit full requested frequency (or repeat === 'once') -> keep unplaced, ZERO partial placement
    const nextAllowedDays =
      nextWeekDays.length > 0
        ? getCandidateDaysOrdered(
            nextBusyMap,
            nextWeekDays,
            ALL_DAY_IDS,
            explicitDays,
            category,
            matchingRules
          )
        : currentAllowedDays;

    const alts =
      currentAllowedDays.length > 0
        ? computeThreeClosestAlternatives(
            act,
            curBusyMap,
            weekDays,
            durMins,
            minStart,
            maxEnd,
            currentAllowedDays
          )
        : computeThreeClosestAlternatives(
            act,
            nextBusyMap,
            nextWeekDays.length > 0 ? nextWeekDays : weekDays,
            durMins,
            minStart,
            maxEnd,
            nextAllowedDays
          );

    unplacedActivities.push({
      title: act.title,
      reason: `Could not schedule all ${requestedFreq}x/week because ${reasonText}.`,
      alternatives: alts,
    });
  });

  const reasoningParts: string[] = [];
  if (results.length > 0 && deferredToNextWeek.length === 0) {
    reasoningParts.push(
      'All activities placed in conflict-free slots from today forward, respecting locked blocks, your rules, 15-minute buffers, and balanced load.'
    );
  } else if (deferredToNextWeek.length > 0) {
    reasoningParts.push(
      `${deferredToNextWeek.map((d) => `"${d.title}"`).join(', ')} could not fit all requested sessions in the current week and ${deferredToNextWeek.length === 1 ? 'was' : 'were'} arranged starting next week instead.`
    );
  }
  if (unplacedActivities.length > 0) {
    reasoningParts.push(
      `${unplacedActivities.length} activity(ies) could not fit their full requested frequency under current rules/slots.`
    );
  }

  return {
    scheduledActivities: results,
    unplacedActivities,
    deferredToNextWeek,
    reasoning: reasoningParts.join(' '),
  };
}

// In development, mount Vite middleware for full-stack SPA experience
async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(port, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${port}`);
  });
}

startServer();
