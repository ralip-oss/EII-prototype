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

const SCHEDULING_MODELS = ['gemini-3.8-flash', 'gemini-4-hydrogen', 'gemini-3.1-flash-lite', 'gemini-flash-latest'];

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
    skipFrequencyCheck?: boolean;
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
  if (!options?.skipFrequencyCheck && currentWeekDateKeys.size > 0) {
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
  todayDateKey?: string,
  options?: { bufferMins?: number }
): {
  scheduledActivities: any[];
  unplacedActivities: any[];
  deferredToNextWeek: DeferredActivityNotice[];
  reasoning: string;
} {
  const BUFFER_MINS = options?.bufferMins !== undefined ? Math.max(0, options.bufferMins) : 15; // Rule 4: 10-15 min transition buffer (or custom)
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
      if (canPlaceOnDayMap(busyMap, dayId, s, s + durMins, BUFFER_MINS > 0, allowMealOrSleep)) {
        return { start: s, end: s + durMins };
      }
    }
    if (BUFFER_MINS > 0) {
      const minRelaxedBuf = Math.min(10, BUFFER_MINS);
      for (const s of candidates) {
        const e = s + durMins;
        if (isMealOrSleepTime(s, e, allowMealOrSleep)) continue;
        const busyList = busyMap[dayId] || [];
        const blocked = busyList.some((b) => s < b.end + minRelaxedBuf && b.start - minRelaxedBuf < e);
        if (!blocked) return { start: s, end: e };
      }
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

// ============================================================
// RECALCULATE WEEK FEATURE (STEP 2 SERVER ENDPOINT)
// ============================================================

interface RecalculateChangeInput {
  type: 'add_fixed' | 'cancel_event' | 'move_event' | 'unavailable' | 'other';
  title?: string;
  dayId?: string;
  dateKey?: string;
  start?: string;
  end?: string;
  targetId?: string;
  targetOccurrenceDateKey?: string;
  notes?: string;
}

interface RecalculateTaskInput {
  id: string;
  title?: string;
  dayId: string;
  dateKey?: string;
  occurrenceDateKey?: string;
  locked?: boolean;
  repeat?: string;
  time: string;
  endTime?: string;
  duration?: string;
  category?: string;
  notes?: string;
}

interface RecalculateSlotRef {
  dayId: string;
  dateKey: string;
  time: string;
  endTime: string;
  label?: string;
}

function occKeyForTask(t: { id: string; occurrenceDateKey?: string; dateKey?: string }): string {
  return `${t.id}__${t.occurrenceDateKey || t.dateKey || ''}`;
}

function getTaskEndHhmm(t: { time: string; endTime?: string; duration?: string }): string {
  if (t.endTime && hhmmToMinutes(t.endTime) > hhmmToMinutes(t.time)) {
    return t.endTime;
  }
  const s = hhmmToMinutes(t.time || '09:00');
  const dur = parseDurationToMinutes(t.duration);
  return minutesToHhmm(Math.min(1439, s + dur));
}

function formatChangeOneLine(change: RecalculateChangeInput): string {
  const dayLabel = change.dateKey || (change.dayId ? change.dayId.toUpperCase() : '');
  const timeRange = change.start && change.end ? `${change.start}–${change.end}` : change.start || '';
  switch (change.type) {
    case 'add_fixed':
      return `Added fixed event "${change.title || 'New Event'}" on ${dayLabel}${timeRange ? ` (${timeRange})` : ''}.`;
    case 'cancel_event':
      return `Cancelled "${change.title || 'Event'}"${dayLabel ? ` on ${dayLabel}` : ''}${change.start ? ` (${change.start})` : ''}.`;
    case 'move_event':
      return `Moved "${change.title || 'Event'}" to ${dayLabel}${timeRange ? ` (${timeRange})` : ''}.`;
    case 'unavailable':
      return `Marked ${dayLabel}${timeRange ? ` (${timeRange})` : ''} as unavailable.`;
    case 'other':
    default:
      return change.title ? `Schedule change: ${change.title}.` : 'Recalculated schedule around your update.';
  }
}

function runDeterministicRecalculation(params: {
  change: RecalculateChangeInput;
  priorities: Record<string, 'high' | 'normal' | 'low'>;
  mustKeepSet: Set<string>;
  policy: 'move_then_remove' | 'never_remove';
  bufferMins: number;
  activeRules: UserRuleSpec[];
  eligibleWeekDays: WeekDaySummary[];
  eligibleStartDayId: string;
  eligibleStartDateKey: string;
  eligibleTasks: RecalculateTaskInput[];
}): {
  reasoning: string;
  moved: any[];
  removed: any[];
  unplaced: any[];
} {
  const {
    change,
    priorities,
    mustKeepSet,
    policy,
    bufferMins,
    activeRules,
    eligibleWeekDays,
    eligibleStartDayId,
    eligibleStartDateKey,
    eligibleTasks,
  } = params;

  const isMustKeep = (t: RecalculateTaskInput) =>
    Boolean(t.locked) || mustKeepSet.has(t.id) || mustKeepSet.has(occKeyForTask(t));

  const getPrioRank = (t: RecalculateTaskInput): number => {
    const p = priorities[occKeyForTask(t)] || priorities[t.id] || (isMustKeep(t) ? 'high' : 'normal');
    return p === 'high' ? 0 : p === 'normal' ? 1 : 2;
  };

  // Clone eligible tasks as working occurrences
  let working: RecalculateTaskInput[] = eligibleTasks.map((t) => ({
    ...t,
    dateKey: t.occurrenceDateKey || t.dateKey || eligibleWeekDays.find((w) => w.dayId === t.dayId)?.dateKey || '',
    endTime: getTaskEndHhmm(t),
  }));

  const unavailableBlocks: ExistingActivitySummary[] = [];
  let primaryChangeTitle = change.title || 'Schedule change';
  let changeAnchorId = '';
  let changeAnchorDateKey = '';

  const matchesChangeTarget = (t: RecalculateTaskInput): boolean => {
    if (change.targetId && t.id === change.targetId) {
      if (change.targetOccurrenceDateKey && (t.occurrenceDateKey || t.dateKey) !== change.targetOccurrenceDateKey) {
        return false;
      }
      return true;
    }
    const normTitle = (change.title || '').trim().toLowerCase();
    if (!normTitle) return false;
    const sameTitle = (t.title || '').trim().toLowerCase() === normTitle;
    const sameDay = !change.dateKey || (t.occurrenceDateKey || t.dateKey) === change.dateKey;
    const sameStart = !change.start || t.time === change.start;
    return sameTitle && sameDay && sameStart;
  };

  if (change.type === 'cancel_event') {
    const targetIdx = working.findIndex((t) => !t.locked && matchesChangeTarget(t));
    if (targetIdx !== -1) {
      working.splice(targetIdx, 1);
    }
  } else if (change.type === 'move_event') {
    const targetIdx = working.findIndex((t) => !t.locked && matchesChangeTarget(t));
    if (targetIdx !== -1) {
      const orig = working[targetIdx];
      const targetDay =
        eligibleWeekDays.find((w) => w.dateKey === change.dateKey) ||
        eligibleWeekDays.find((w) => w.dayId === change.dayId) ||
        eligibleWeekDays[0];
      const dur = parseDurationToMinutes(orig.duration);
      const newStart = change.start || orig.time;
      const newEnd = change.end || minutesToHhmm(hhmmToMinutes(newStart) + dur);
      working[targetIdx] = {
        ...orig,
        dayId: targetDay?.dayId || change.dayId || orig.dayId,
        dateKey: targetDay?.dateKey || change.dateKey || orig.dateKey,
        time: newStart,
        endTime: newEnd,
      };
      changeAnchorId = orig.id;
      changeAnchorDateKey = targetDay?.dateKey || change.dateKey || '';
      primaryChangeTitle = orig.title || primaryChangeTitle;
    }
  } else if (change.type === 'add_fixed') {
    const targetDay =
      eligibleWeekDays.find((w) => w.dateKey === change.dateKey) ||
      eligibleWeekDays.find((w) => w.dayId === change.dayId) ||
      eligibleWeekDays[0];
    if (targetDay) {
      const fixedId = `recalc-fixed-${Date.now()}`;
      const newStart = change.start || '09:00';
      const newEnd = change.end || minutesToHhmm(hhmmToMinutes(newStart) + 60);
      working.push({
        id: fixedId,
        title: change.title || 'Fixed Event',
        dayId: targetDay.dayId,
        dateKey: targetDay.dateKey,
        occurrenceDateKey: targetDay.dateKey,
        locked: true,
        repeat: 'once',
        time: newStart,
        endTime: newEnd,
        duration: `${Math.max(5, hhmmToMinutes(newEnd) - hhmmToMinutes(newStart))}m`,
        category: 'Focus',
      });
      changeAnchorId = fixedId;
      changeAnchorDateKey = targetDay.dateKey;
      primaryChangeTitle = change.title || 'Fixed Event';
    }
  } else if (change.type === 'unavailable') {
    const targetDay =
      eligibleWeekDays.find((w) => w.dateKey === change.dateKey) ||
      eligibleWeekDays.find((w) => w.dayId === change.dayId);
    if (targetDay) {
      unavailableBlocks.push({
        id: '__unavailable_block__',
        title: change.title || 'Unavailable Block',
        dayId: targetDay.dayId,
        dateKey: targetDay.dateKey,
        time: change.start || '00:00',
        endTime: change.end || '23:59',
        locked: true,
        category: 'Blocked',
      });
      primaryChangeTitle = change.title || `Unavailable (${targetDay.dayId.toUpperCase()} ${change.start || '00:00'}–${change.end || '23:59'})`;
    }
  }

  const isChangeAnchor = (t: RecalculateTaskInput) =>
    Boolean(changeAnchorId && t.id === changeAnchorId && (t.dateKey || '') === changeAnchorDateKey);

  // Identify conflicts against fixed anchors, unavailable blocks, or new user rules
  const anchorItems = [
    ...working.filter((t) => isMustKeep(t) || isChangeAnchor(t)),
    ...unavailableBlocks.map((u) => ({
      ...u,
      occurrenceDateKey: u.dateKey,
    })),
  ];

  const conflicts: { task: RecalculateTaskInput; blockerTitle: string }[] = [];
  const untouchedNonConflicting: RecalculateTaskInput[] = [];

  for (const t of working) {
    if (isMustKeep(t) || isChangeAnchor(t)) {
      untouchedNonConflicting.push(t);
      continue;
    }

    const tDate = t.dateKey || t.occurrenceDateKey || '';
    const tStart = hhmmToMinutes(t.time);
    const tEnd = hhmmToMinutes(getTaskEndHhmm(t));

    // Check overlap or missed buffer with any anchor / unavailable block on same day
    let blockerTitle = '';
    for (const anch of anchorItems) {
      const aDate = (anch as any).dateKey || '';
      if (aDate && tDate ? aDate !== tDate : anch.dayId !== t.dayId) continue;
      const aStart = hhmmToMinutes(anch.time);
      const aEnd = hhmmToMinutes(getTaskEndHhmm(anch));
      if (tStart < aEnd + bufferMins && aStart - bufferMins < tEnd) {
        blockerTitle = anch.title || primaryChangeTitle;
        break;
      }
    }

    // Check active user rules (e.g. extra instructions from Q7)
    if (!blockerTitle && activeRules.length > 0) {
      const ruleCheck = validateZeroRuleViolations(
        [
          {
            id: t.id,
            title: t.title || 'Activity',
            dayId: t.dayId as any,
            dateKey: tDate,
            time: t.time,
            endTime: getTaskEndHhmm(t),
            duration: t.duration,
            repeat: (t.repeat as any) || 'once',
            category: t.category,
            notes: t.notes,
            completed: false,
            status: 'todo',
          },
        ],
        activeRules,
        { defaultAnchorDateKey: eligibleStartDateKey }
      );
      if (ruleCheck.removedItems.length > 0) {
        blockerTitle = activeRules[0]?.summary || 'Extra instruction constraint';
      }
    }

    if (blockerTitle) {
      conflicts.push({ task: t, blockerTitle });
    } else {
      untouchedNonConflicting.push(t);
    }
  }

  // Sort conflicts by priority: High (0) -> Normal (1) -> Low (2)
  conflicts.sort((a, b) => getPrioRank(a.task) - getPrioRank(b.task));

  const moved: any[] = [];
  const removed: any[] = [];
  const unplaced: any[] = [];

  // Current placed schedule starts with untouchedNonConflicting + unavailableBlocks
  let occupiedTasks: RecalculateTaskInput[] = [...untouchedNonConflicting];

  const toExistingSummary = (items: RecalculateTaskInput[]): ExistingActivitySummary[] => [
    ...items.map((it) => ({
      id: it.id,
      title: it.title || 'Activity',
      dayId: it.dayId,
      dateKey: it.dateKey || it.occurrenceDateKey,
      time: it.time,
      endTime: getTaskEndHhmm(it),
      duration: it.duration,
      locked: isMustKeep(it) || isChangeAnchor(it),
      category: it.category,
    })),
    ...unavailableBlocks,
  ];

  const getAlternativesForTask = (
    task: RecalculateTaskInput,
    curOccupied: RecalculateTaskInput[]
  ): RecalculateSlotRef[] => {
    const durMins = Math.max(5, hhmmToMinutes(getTaskEndHhmm(task)) - hhmmToMinutes(task.time));
    const singleReq: BatchActivityRequest = {
      title: task.title || 'Activity',
      frequency: 1,
      duration: task.duration || `${durMins}m`,
      repeat: 'once',
      timePreference: 'anytime',
    };
    const busy = toExistingSummary(curOccupied);
    const tryAlts = (buf: number, relaxRules: UserRuleSpec[]) => {
      const attempt = fallbackSmartScheduler(
        [singleReq],
        busy,
        eligibleWeekDays,
        eligibleStartDayId,
        relaxRules,
        [],
        [],
        eligibleStartDateKey,
        { bufferMins: buf }
      );
      const out: RecalculateSlotRef[] = [];
      if (attempt.scheduledActivities.length > 0) {
        const s = attempt.scheduledActivities[0];
        out.push({
          dayId: s.dayId,
          dateKey: s.dateKey,
          time: s.time,
          endTime: s.endTime,
          label: `${String(s.dayId).toUpperCase()} ${s.time}–${s.endTime}`,
        });
      }
      if (attempt.unplacedActivities.length > 0 && Array.isArray(attempt.unplacedActivities[0].alternatives)) {
        attempt.unplacedActivities[0].alternatives.forEach((a: any) => {
          out.push({
            dayId: a.dayId,
            dateKey: a.dateKey,
            time: a.time,
            endTime: a.endTime,
            label: a.label || `${String(a.dayId).toUpperCase()} ${a.time}–${a.endTime}`,
          });
        });
      }
      return out;
    };

    const collected: RecalculateSlotRef[] = [
      ...tryAlts(bufferMins, activeRules),
      ...tryAlts(0, activeRules),
    ];
    const seen = new Set<string>();
    const unique: RecalculateSlotRef[] = [];
    for (const s of collected) {
      const k = `${s.dateKey || s.dayId}_${s.time}`;
      if (!seen.has(k)) {
        seen.add(k);
        unique.push(s);
        if (unique.length >= 3) break;
      }
    }
    return unique;
  };

  for (const conflict of conflicts) {
    const t = conflict.task;
    const durMins = Math.max(5, hhmmToMinutes(getTaskEndHhmm(t)) - hhmmToMinutes(t.time));
    const singleReq: BatchActivityRequest = {
      title: t.title || 'Activity',
      frequency: 1,
      duration: t.duration || `${durMins}m`,
      repeat: 'once',
      timePreference: 'anytime',
      description: t.notes,
    };

    const attempt = fallbackSmartScheduler(
      [singleReq],
      toExistingSummary(occupiedTasks),
      eligibleWeekDays,
      eligibleStartDayId,
      activeRules,
      [],
      [],
      eligibleStartDateKey,
      { bufferMins }
    );

    if (attempt.scheduledActivities.length > 0) {
      const placed = attempt.scheduledActivities[0];
      occupiedTasks.push({
        ...t,
        dayId: placed.dayId,
        dateKey: placed.dateKey,
        time: placed.time,
        endTime: placed.endTime,
      });
      moved.push({
        id: t.id,
        title: t.title,
        occurrenceDateKey: t.occurrenceDateKey || t.dateKey || '',
        from: {
          dayId: t.dayId,
          dateKey: t.dateKey || t.occurrenceDateKey || '',
          time: t.time,
          endTime: getTaskEndHhmm(t),
        },
        to: {
          dayId: placed.dayId,
          dateKey: placed.dateKey,
          time: placed.time,
          endTime: placed.endTime,
        },
        reason: `Moved around ${conflict.blockerTitle} to avoid overlap.`,
      });
      continue;
    }

    // If could not place and policy is move_then_remove, try evicting lower-priority movable tasks (Low before Normal, Normal before High)
    let resolvedViaEviction = false;
    if (policy === 'move_then_remove') {
      const tPrio = getPrioRank(t);
      const evictCandidates = occupiedTasks
        .filter((occ) => !isMustKeep(occ) && !isChangeAnchor(occ) && getPrioRank(occ) > tPrio)
        .sort((a, b) => getPrioRank(b) - getPrioRank(a)); // Lowest priority (rank 2) removed first

      for (const victim of evictCandidates) {
        const withoutVictim = occupiedTasks.filter(
          (o) => !(o.id === victim.id && (o.dateKey || '') === (victim.dateKey || ''))
        );
        const retryAttempt = fallbackSmartScheduler(
          [singleReq],
          toExistingSummary(withoutVictim),
          eligibleWeekDays,
          eligibleStartDayId,
          activeRules,
          [],
          [],
          eligibleStartDateKey,
          { bufferMins }
        );
        if (retryAttempt.scheduledActivities.length > 0) {
          const placed = retryAttempt.scheduledActivities[0];
          occupiedTasks = [
            ...withoutVictim,
            {
              ...t,
              dayId: placed.dayId,
              dateKey: placed.dateKey,
              time: placed.time,
              endTime: placed.endTime,
            },
          ];
          moved.push({
            id: t.id,
            title: t.title,
            occurrenceDateKey: t.occurrenceDateKey || t.dateKey || '',
            from: {
              dayId: t.dayId,
              dateKey: t.dateKey || t.occurrenceDateKey || '',
              time: t.time,
              endTime: getTaskEndHhmm(t),
            },
            to: {
              dayId: placed.dayId,
              dateKey: placed.dateKey,
              time: placed.time,
              endTime: placed.endTime,
            },
            reason: `Prioritized over lower-priority "${victim.title || 'Activity'}".`,
          });
          // Remove any previous moved record if victim had been moved earlier
          const prevMovedIdx = moved.findIndex(
            (m) => m.id === victim.id && m.occurrenceDateKey === (victim.occurrenceDateKey || victim.dateKey || '')
          );
          if (prevMovedIdx !== -1) moved.splice(prevMovedIdx, 1);

          removed.push({
            id: victim.id,
            title: victim.title,
            occurrenceDateKey: victim.occurrenceDateKey || victim.dateKey || '',
            from: {
              dayId: victim.dayId,
              dateKey: victim.dateKey || victim.occurrenceDateKey || '',
              time: victim.time,
              endTime: getTaskEndHhmm(victim),
            },
            reason: `Removed lower-priority session so "${t.title}" could fit without overlap.`,
            replacedBy: t.title || primaryChangeTitle,
            alternatives: getAlternativesForTask(victim, occupiedTasks),
          });
          resolvedViaEviction = true;
          break;
        }
      }
    }

    if (resolvedViaEviction) continue;

    const alts = getAlternativesForTask(t, occupiedTasks);
    if (policy === 'move_then_remove') {
      removed.push({
        id: t.id,
        title: t.title,
        occurrenceDateKey: t.occurrenceDateKey || t.dateKey || '',
        from: {
          dayId: t.dayId,
          dateKey: t.dateKey || t.occurrenceDateKey || '',
          time: t.time,
          endTime: getTaskEndHhmm(t),
        },
        reason: `No free ${t.duration || `${durMins}m`} slot with ${bufferMins}m buffer available.`,
        replacedBy: conflict.blockerTitle,
        alternatives: alts,
      });
    } else {
      unplaced.push({
        id: t.id,
        title: t.title,
        occurrenceDateKey: t.occurrenceDateKey || t.dateKey || '',
        from: {
          dayId: t.dayId,
          dateKey: t.dateKey || t.occurrenceDateKey || '',
          time: t.time,
          endTime: getTaskEndHhmm(t),
        },
        reason: `Could not move "${t.title}" around ${conflict.blockerTitle} without removing another activity.`,
        alternatives: alts,
      });
    }
  }

  const reasoning =
    moved.length === 0 && removed.length === 0 && unplaced.length === 0
      ? 'No existing activities conflicted with your change.'
      : `Recalculated around "${primaryChangeTitle}" across eligible days with ${bufferMins}m buffers (${moved.length} moved, ${removed.length} removed, ${unplaced.length} unplaced).`;

  return { reasoning, moved, removed, unplaced };
}

function validateRecalculationInCode(params: {
  candidate: any;
  change: RecalculateChangeInput;
  mustKeepSet: Set<string>;
  policy: 'move_then_remove' | 'never_remove';
  bufferMins: number;
  activeRules: UserRuleSpec[];
  eligibleWeekDays: WeekDaySummary[];
  eligibleStartDateKey: string;
  eligibleTasks: RecalculateTaskInput[];
}): { valid: boolean; errors: string[] } {
  const {
    candidate,
    change,
    mustKeepSet,
    policy,
    bufferMins,
    activeRules,
    eligibleWeekDays,
    eligibleStartDateKey,
    eligibleTasks,
  } = params;

  const errors: string[] = [];
  if (!candidate || typeof candidate !== 'object') {
    return { valid: false, errors: ['Missing JSON object response.'] };
  }

  const movedList = Array.isArray(candidate.moved) ? candidate.moved : [];
  const removedList = Array.isArray(candidate.removed) ? candidate.removed : [];
  const eligibleDateKeys = new Set(eligibleWeekDays.map((d) => d.dateKey));
  const eligibleDayIds = eligibleWeekDays.map((d) => d.dayId);

  if (policy === 'never_remove' && removedList.length > 0) {
    errors.push('Policy is "never_remove", so the "removed" array MUST be empty.');
  }

  const taskByKey = new Map<string, RecalculateTaskInput>();
  eligibleTasks.forEach((t) => {
    const k = occKeyForTask(t);
    taskByKey.set(k, t);
    if (!taskByKey.has(t.id)) taskByKey.set(t.id, t);
  });

  const findOrigTask = (id: string, occDate?: string): RecalculateTaskInput | undefined =>
    (occDate ? taskByKey.get(`${id}__${occDate}`) : undefined) || taskByKey.get(id);

  // Check moved items
  for (const m of movedList) {
    if (!m?.id || !m?.to) {
      errors.push('Every moved entry must include id and to slot.');
      continue;
    }
    const orig = findOrigTask(m.id, m.occurrenceDateKey);
    if (!orig) {
      errors.push(`Moved id "${m.id}" is not an eligible activity in this week.`);
      continue;
    }
    if (orig.locked) {
      errors.push(`Locked activity "${orig.title || orig.id}" was moved. Locked activities NEVER move.`);
    }
    if (mustKeepSet.has(orig.id) || mustKeepSet.has(occKeyForTask(orig))) {
      errors.push(`Must-keep activity "${orig.title || orig.id}" was moved.`);
    }
    const toDate = m.to.dateKey || eligibleWeekDays.find((w) => w.dayId === m.to.dayId)?.dateKey || '';
    if (!toDate || toDate < eligibleStartDateKey || !eligibleDateKeys.has(toDate)) {
      errors.push(`Moved activity "${orig.title || orig.id}" was placed on past or out-of-scope date "${toDate}".`);
    }
  }

  // Check removed items
  for (const r of removedList) {
    if (!r?.id) {
      errors.push('Every removed entry must include id.');
      continue;
    }
    const orig = findOrigTask(r.id, r.occurrenceDateKey);
    if (!orig) continue;
    if (orig.locked) {
      errors.push(`Locked activity "${orig.title || orig.id}" was removed. Locked activities NEVER get removed.`);
    }
    if (mustKeepSet.has(orig.id) || mustKeepSet.has(occKeyForTask(orig))) {
      errors.push(`Must-keep activity "${orig.title || orig.id}" was removed.`);
    }
  }

  // Reconstruct resulting eligible-day tasks after change + moved + removed
  const movedKeys = new Map<string, any>();
  movedList.forEach((m: any) => {
    const orig = findOrigTask(m.id, m.occurrenceDateKey);
    if (orig) movedKeys.set(occKeyForTask(orig), m);
  });
  const removedKeys = new Set<string>();
  removedList.forEach((r: any) => {
    const orig = findOrigTask(r.id, r.occurrenceDateKey);
    if (orig) removedKeys.add(occKeyForTask(orig));
  });

  const unplacedList = Array.isArray(candidate.unplaced) ? candidate.unplaced : [];
  const unplacedKeys = new Set<string>();
  unplacedList.forEach((u: any) => {
    const orig = findOrigTask(u?.id, u?.occurrenceDateKey);
    if (orig) unplacedKeys.add(occKeyForTask(orig));
  });

  const resulting: {
    id: string;
    title: string;
    dayId: string;
    dateKey: string;
    time: string;
    endTime: string;
    duration?: string;
    locked: boolean;
    notes?: string;
    category?: string;
    isMovedOrChanged: boolean;
  }[] = [];

  for (const t of eligibleTasks) {
    const ok = occKeyForTask(t);
    if (removedKeys.has(ok)) continue;
    if (policy === 'never_remove' && unplacedKeys.has(ok)) continue;

    // Handle explicit cancel_event or move_event from change
    const isCancelTarget =
      change.type === 'cancel_event' &&
      !t.locked &&
      ((change.targetId && t.id === change.targetId && (!change.targetOccurrenceDateKey || (t.occurrenceDateKey || t.dateKey) === change.targetOccurrenceDateKey)) ||
        (change.title && (t.title || '').trim().toLowerCase() === change.title.trim().toLowerCase() && (!change.dateKey || (t.occurrenceDateKey || t.dateKey) === change.dateKey)));
    if (isCancelTarget) continue;

    const m = movedKeys.get(ok);
    if (m) {
      const toDate = m.to.dateKey || eligibleWeekDays.find((w) => w.dayId === m.to.dayId)?.dateKey || '';
      const dur = parseDurationToMinutes(t.duration);
      const endT = m.to.endTime || minutesToHhmm(hhmmToMinutes(m.to.time) + dur);
      resulting.push({
        id: t.id,
        title: t.title || 'Activity',
        dayId: m.to.dayId,
        dateKey: toDate,
        time: m.to.time,
        endTime: endT,
        duration: t.duration,
        locked: Boolean(t.locked),
        notes: t.notes,
        category: t.category,
        isMovedOrChanged: true,
      });
    } else {
      const tDate = t.occurrenceDateKey || t.dateKey || eligibleWeekDays.find((w) => w.dayId === t.dayId)?.dateKey || '';
      resulting.push({
        id: t.id,
        title: t.title || 'Activity',
        dayId: t.dayId,
        dateKey: tDate,
        time: t.time,
        endTime: getTaskEndHhmm(t),
        duration: t.duration,
        locked: Boolean(t.locked),
        notes: t.notes,
        category: t.category,
        isMovedOrChanged:
          change.type === 'move_event' &&
          Boolean(change.targetId && t.id === change.targetId),
      });
    }
  }

  // Add fixed event or unavailable block if applicable
  const changeBlocks: { dayId: string; dateKey: string; time: string; endTime: string; title: string }[] = [];
  if (change.type === 'add_fixed') {
    const td = eligibleWeekDays.find((w) => w.dateKey === change.dateKey) || eligibleWeekDays.find((w) => w.dayId === change.dayId);
    if (td && change.start && change.end) {
      resulting.push({
        id: '__added_fixed__',
        title: change.title || 'Fixed Event',
        dayId: td.dayId,
        dateKey: td.dateKey,
        time: change.start,
        endTime: change.end,
        locked: true,
        isMovedOrChanged: true,
      });
    }
  } else if (change.type === 'unavailable') {
    const td = eligibleWeekDays.find((w) => w.dateKey === change.dateKey) || eligibleWeekDays.find((w) => w.dayId === change.dayId);
    if (td) {
      changeBlocks.push({
        dayId: td.dayId,
        dateKey: td.dateKey,
        time: change.start || '00:00',
        endTime: change.end || '23:59',
        title: change.title || 'Unavailable',
      });
    }
  }

  // Reuse validateScheduleInCode on moved/changed items against remaining fixed items
  const movedAsProposed = resulting.filter((r) => r.isMovedOrChanged);
  const unchangedAsExisting: ExistingActivitySummary[] = [
    ...resulting
      .filter((r) => !r.isMovedOrChanged)
      .map((r) => ({
        id: r.id,
        title: r.title,
        dayId: r.dayId,
        dateKey: r.dateKey,
        time: r.time,
        endTime: r.endTime,
        duration: r.duration,
        locked: r.locked,
        category: r.category,
      })),
    ...changeBlocks.map((b, idx) => ({
      id: `__unavail_${idx}`,
      title: b.title,
      dayId: b.dayId,
      dateKey: b.dateKey,
      time: b.time,
      endTime: b.endTime,
      locked: true,
      category: 'Blocked',
    })),
  ];

  const coreValidation = validateScheduleInCode(
    movedAsProposed,
    unchangedAsExisting,
    eligibleDayIds,
    [],
    activeRules,
    {
      currentWeekDateKeys: eligibleDateKeys,
      todayDateKey: eligibleStartDateKey,
      skipFrequencyCheck: true,
    }
  );
  if (!coreValidation.valid) {
    errors.push(...coreValidation.errors);
  }

  // Check pairwise overlaps and bufferMins on every day for resulting items + unavailable blocks
  for (let i = 0; i < resulting.length; i++) {
    const a = resulting[i];
    const aStart = hhmmToMinutes(a.time);
    const aEnd = hhmmToMinutes(a.endTime);

    for (const blk of changeBlocks) {
      if (a.locked) continue;
      if (a.dateKey !== blk.dateKey) continue;
      const bStart = hhmmToMinutes(blk.time);
      const bEnd = hhmmToMinutes(blk.endTime);
      if (aStart < bEnd && bStart < aEnd) {
        errors.push(`"${a.title}" (${a.time}–${a.endTime}) overlaps unavailable block (${blk.time}–${blk.endTime}) on ${a.dateKey}.`);
      }
    }

    for (let j = i + 1; j < resulting.length; j++) {
      const b = resulting[j];
      if (a.dateKey !== b.dateKey) continue;
      const bStart = hhmmToMinutes(b.time);
      const bEnd = hhmmToMinutes(b.endTime);
      if (aStart < bEnd && bStart < aEnd) {
        errors.push(`Overlap on ${a.dateKey}: "${a.title}" (${a.time}–${a.endTime}) and "${b.title}" (${b.time}–${b.endTime}).`);
      } else if ((a.isMovedOrChanged || b.isMovedOrChanged) && bufferMins > 0) {
        if (aStart < bEnd + bufferMins && bStart - bufferMins < aEnd) {
          errors.push(`Missed ${bufferMins}m buffer on ${a.dateKey} between "${a.title}" (${a.time}–${a.endTime}) and "${b.title}" (${b.time}–${b.endTime}).`);
        }
      }
    }
  }

  // Enforce active user rules in code across resulting items
  if (activeRules.length > 0) {
    const ruleReport = validateZeroRuleViolations(
      resulting.map((r) => ({
        id: r.id,
        title: r.title,
        dayId: r.dayId as any,
        dateKey: r.dateKey,
        time: r.time,
        endTime: r.endTime,
        duration: r.duration,
        repeat: 'once',
        locked: r.locked,
        notes: r.notes,
        category: r.category,
        completed: false,
        status: 'todo',
      })),
      activeRules,
      { respectPreExistingLocked: true, defaultAnchorDateKey: eligibleStartDateKey }
    );
    if (ruleReport.removedItems.length > 0) {
      ruleReport.removedItems.forEach((ri) => {
        errors.push(`User rule violation on "${ri.task.title}": ${ri.reason}`);
      });
    }
  }

  return { valid: errors.length === 0, errors };
}

app.post('/api/gemini/recalculate-week', async (req, res) => {
  try {
    const {
      change,
      priorities = {},
      mustKeepIds = [],
      policy = 'move_then_remove',
      bufferMins = 15,
      confirmedRules = [],
      extraInstructions = '',
      currentDayId,
      todayDateKey,
      weekDays = [],
      expandedTasks = [],
    }: {
      change: RecalculateChangeInput;
      priorities?: Record<string, 'high' | 'normal' | 'low'>;
      mustKeepIds?: string[];
      policy?: 'move_then_remove' | 'never_remove';
      bufferMins?: number;
      confirmedRules?: UserRuleSpec[];
      extraInstructions?: string;
      currentDayId?: string;
      todayDateKey?: string;
      weekDays?: WeekDaySummary[];
      expandedTasks?: RecalculateTaskInput[];
    } = req.body || {};

    if (!change || !weekDays || weekDays.length === 0) {
      return res.status(400).json({ error: 'Missing change or weekDays payload' });
    }

    const effectiveTodayKey =
      todayDateKey || formatLocalDateKey(new Date());
    const eligibleWeekDays = weekDays.filter((w) => w.dateKey >= effectiveTodayKey);
    const changeApplied = formatChangeOneLine(change);

    if (eligibleWeekDays.length === 0) {
      return res.json({
        success: true,
        modelUsed: 'deterministic-scope',
        changeApplied,
        reasoning: 'All days in this past week are unchanged.',
        moved: [],
        removed: [],
        unplaced: [],
      });
    }

    const eligibleDateKeySet = new Set(eligibleWeekDays.map((w) => w.dateKey));
    const eligibleStartDayId = eligibleWeekDays[0].dayId;
    const eligibleStartDateKey = eligibleWeekDays[0].dateKey;

    const eligibleTasks = (expandedTasks || []).filter((t) => {
      const dKey = t.occurrenceDateKey || t.dateKey || weekDays.find((w) => w.dayId === t.dayId)?.dateKey || '';
      return eligibleDateKeySet.has(dKey);
    });

    const mustKeepSet = new Set<string>(mustKeepIds || []);

    const autoExtra = extractUserRulesDeterministic(
      [extraInstructions || '', change.notes || '', change.type === 'other' ? change.title || '' : ''].filter(Boolean),
      { refDate: new Date(`${effectiveTodayKey}T00:00:00`) }
    ).rules;
    const activeRules: UserRuleSpec[] = [
      ...(confirmedRules || []).filter((r) => r.enabled !== false),
      ...autoExtra.filter(
        (ar) =>
          !(confirmedRules || []).some(
            (cr) =>
              cr.sourceText.trim().toLowerCase() === ar.sourceText.trim().toLowerCase() ||
              cr.summary.trim().toLowerCase() === ar.summary.trim().toLowerCase()
          )
      ),
    ];

    const fallbackPlan = runDeterministicRecalculation({
      change,
      priorities,
      mustKeepSet,
      policy,
      bufferMins,
      activeRules,
      eligibleWeekDays,
      eligibleStartDayId,
      eligibleStartDateKey,
      eligibleTasks,
    });

    let finalPlan = fallbackPlan;
    let successfulModel = 'deterministic-recalculator';

    const recalcSchema = {
      type: Type.OBJECT,
      properties: {
        reasoning: { type: Type.STRING },
        moved: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              id: { type: Type.STRING },
              occurrenceDateKey: { type: Type.STRING },
              from: {
                type: Type.OBJECT,
                properties: {
                  dayId: { type: Type.STRING },
                  dateKey: { type: Type.STRING },
                  time: { type: Type.STRING },
                  endTime: { type: Type.STRING },
                },
                required: ['dayId', 'dateKey', 'time', 'endTime'],
              },
              to: {
                type: Type.OBJECT,
                properties: {
                  dayId: { type: Type.STRING },
                  dateKey: { type: Type.STRING },
                  time: { type: Type.STRING },
                  endTime: { type: Type.STRING },
                },
                required: ['dayId', 'dateKey', 'time', 'endTime'],
              },
              reason: { type: Type.STRING },
            },
            required: ['id', 'from', 'to', 'reason'],
          },
        },
        removed: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              id: { type: Type.STRING },
              occurrenceDateKey: { type: Type.STRING },
              from: {
                type: Type.OBJECT,
                properties: {
                  dayId: { type: Type.STRING },
                  dateKey: { type: Type.STRING },
                  time: { type: Type.STRING },
                  endTime: { type: Type.STRING },
                },
              },
              reason: { type: Type.STRING },
              replacedBy: { type: Type.STRING },
            },
            required: ['id', 'reason', 'replacedBy'],
          },
        },
        unplaced: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              id: { type: Type.STRING },
              occurrenceDateKey: { type: Type.STRING },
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
                    label: { type: Type.STRING },
                  },
                },
              },
            },
            required: ['id', 'reason'],
          },
        },
      },
      required: ['reasoning', 'moved', 'removed', 'unplaced'],
    };

    const sysInstruction = `${MANDATORY_USER_PRIORITY_INSTRUCTION}

You are rebuilding the remaining eligible days of the user's week around a schedule change.
RULES:
1. Eligible days ONLY: ${eligibleWeekDays.map((w) => `${w.dayId}(${w.dateKey})`).join(', ')}. Never place anything on past days (< ${eligibleStartDateKey}).
2. Locked activities (locked=true) and must-keep ids (${Array.from(mustKeepSet).join(', ') || 'none'}) NEVER move and NEVER get removed.
3. Policy: "${policy}". ${policy === 'never_remove' ? 'You MUST return removed=[] and put any conflicting item that does not fit into unplaced with up to 3 free alternative slots.' : 'Move conflicting activities into free slots first; remove ONLY if nothing fits (remove Low before Normal, Normal before High).'}
4. Leave at least ${bufferMins} minutes buffer around moved/new events. Zero overlaps anywhere.
5. Respect EVERY confirmed user rule strictly.`;

    const baseRecalcPrompt = `SCHEDULE CHANGE:
${JSON.stringify(change, null, 2)}

ELIGIBLE DAYS:
${JSON.stringify(eligibleWeekDays, null, 2)}

ELIGIBLE EXPANDED ACTIVITIES:
${JSON.stringify(eligibleTasks, null, 2)}

PRIORITIES (high > normal > low):
${JSON.stringify(priorities, null, 2)}

MUST-KEEP IDS:
${JSON.stringify(Array.from(mustKeepSet), null, 2)}

CONFIRMED USER RULES (HIGHEST PRIORITY):
${JSON.stringify(activeRules, null, 2)}

EXTRA USER INSTRUCTIONS:
"${extraInstructions || ''}"

Return JSON { reasoning, moved, removed, unplaced }.`;

    if (process.env.GEMINI_API_KEY) {
      const aiStartMs = Date.now();
      const callWithTimeout = <T,>(p: Promise<T>, ms: number): Promise<T> =>
        Promise.race([
          p,
          new Promise<T>((_, rej) =>
            setTimeout(() => rej(new Error(`Gemini timeout after ${ms}ms`)), ms)
          ),
        ]);

      for (const modelName of SCHEDULING_MODELS) {
        if (Date.now() - aiStartMs > 24000) break;
        let attemptPrompt = baseRecalcPrompt;
        let acceptedFromModel = false;
        try {
          for (let pass = 0; pass < 2; pass++) {
            if (Date.now() - aiStartMs > 24000) break;
            const response = await callWithTimeout(
              ai.models.generateContent({
                model: modelName,
                contents: attemptPrompt,
                config: buildGeminiConfig(modelName, {
                  systemInstruction: sysInstruction,
                  responseMimeType: 'application/json',
                  responseSchema: recalcSchema,
                }),
              }),
              12000
            );

            const parsed = JSON.parse(response.text || '{}');
            const validation = validateRecalculationInCode({
              candidate: parsed,
              change,
              mustKeepSet,
              policy,
              bufferMins,
              activeRules,
              eligibleWeekDays,
              eligibleStartDateKey,
              eligibleTasks,
            });

            if (validation.valid) {
              // Ensure every moved/removed/unplaced item includes title and 3 alternative slots for removed items
              const enrichTask = (id: string, occKey?: string) =>
                eligibleTasks.find(
                  (t) => t.id === id && (!occKey || (t.occurrenceDateKey || t.dateKey) === occKey)
                ) || eligibleTasks.find((t) => t.id === id);

              const enrichedMoved = (parsed.moved || []).map((m: any) => {
                const orig = enrichTask(m.id, m.occurrenceDateKey);
                return {
                  ...m,
                  title: orig?.title || 'Activity',
                  occurrenceDateKey: m.occurrenceDateKey || orig?.occurrenceDateKey || orig?.dateKey || '',
                };
              });

              const enrichedRemoved = (parsed.removed || []).map((r: any) => {
                const orig = enrichTask(r.id, r.occurrenceDateKey);
                const fbMatch = fallbackPlan.removed.find((f) => f.id === r.id);
                return {
                  ...r,
                  title: orig?.title || 'Activity',
                  occurrenceDateKey: r.occurrenceDateKey || orig?.occurrenceDateKey || orig?.dateKey || '',
                  from: r.from || (orig ? {
                    dayId: orig.dayId,
                    dateKey: orig.occurrenceDateKey || orig.dateKey || '',
                    time: orig.time,
                    endTime: getTaskEndHhmm(orig),
                  } : undefined),
                  alternatives: Array.isArray(r.alternatives) && r.alternatives.length > 0
                    ? r.alternatives.slice(0, 3)
                    : fbMatch?.alternatives || [],
                };
              });

              const enrichedUnplaced = (parsed.unplaced || []).map((u: any) => {
                const orig = enrichTask(u.id, u.occurrenceDateKey);
                const fbMatch = fallbackPlan.unplaced.find((f) => f.id === u.id);
                return {
                  ...u,
                  title: orig?.title || 'Activity',
                  occurrenceDateKey: u.occurrenceDateKey || orig?.occurrenceDateKey || orig?.dateKey || '',
                  from: orig ? {
                    dayId: orig.dayId,
                    dateKey: orig.occurrenceDateKey || orig.dateKey || '',
                    time: orig.time,
                    endTime: getTaskEndHhmm(orig),
                  } : undefined,
                  alternatives:
                    Array.isArray(u.alternatives) && u.alternatives.length > 0
                      ? u.alternatives.slice(0, 3)
                      : fbMatch?.alternatives || [],
                };
              });

              finalPlan = {
                reasoning: parsed.reasoning || fallbackPlan.reasoning,
                moved: enrichedMoved,
                removed: enrichedRemoved,
                unplaced: enrichedUnplaced,
              };
              successfulModel = modelName;
              acceptedFromModel = true;
              break;
            } else {
              console.warn(`[Recalculate Week] Validation failed on ${modelName} (pass ${pass + 1}):`, validation.errors);
              attemptPrompt = `${baseRecalcPrompt}\n\nPREVIOUS ATTEMPT FAILED VALIDATION:\n${validation.errors.join('\n')}\nFix every listed error strictly.`;
            }
          }
          if (acceptedFromModel) break;
        } catch (err: any) {
          console.warn(`[Recalculate Week] Model ${modelName} error (${err?.message || err}), trying next...`);
        }
      }
    }

    return res.json({
      success: true,
      modelUsed: successfulModel,
      changeApplied,
      reasoning: finalPlan.reasoning,
      moved: finalPlan.moved,
      removed: finalPlan.removed,
      unplaced: finalPlan.unplaced,
    });
  } catch (error: any) {
    console.error('Error recalculating week:', error);
    return res.status(500).json({
      error: 'Failed to recalculate week',
      message: error?.message,
    });
  }
});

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
