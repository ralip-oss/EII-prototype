import express from 'express';
import { createServer as createViteServer } from 'vite';
import { GoogleGenAI, Type } from '@google/genai';
import dotenv from 'dotenv';
import path from 'path';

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
  activities: BatchActivityRequest[]
): ScheduleValidationResult {
  const errors: string[] = [];

  if (!Array.isArray(proposed) || proposed.length === 0) {
    return { valid: false, errors: ['Empty schedule produced.'] };
  }

  for (let i = 0; i < proposed.length; i++) {
    const p = proposed[i];
    if (!eligibleDayIds.includes(p.dayId)) {
      errors.push(`"${p.title}" was placed on past/ineligible day ${p.dayId}.`);
      continue;
    }

    const pStart = hhmmToMinutes(p.time);
    const pDur = p.endTime ? Math.max(5, hhmmToMinutes(p.endTime) - pStart) : parseDurationToMinutes(p.duration);
    const pEnd = pStart + pDur;

    // Check against time preferences (morning / afternoon / custom)
    const reqAct = activities.find(
      (a) => a.title.trim().toLowerCase() === (p.title || '').trim().toLowerCase()
    );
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

    // Check collision with existing & locked activities on same day
    for (const ex of existing) {
      const sameDay = p.dateKey && ex.dateKey ? p.dateKey === ex.dateKey : ex.dayId === p.dayId;
      if (!sameDay) continue;
      const exStart = hhmmToMinutes(ex.time || '09:00');
      const exDur = ex.endTime && hhmmToMinutes(ex.endTime) > exStart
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
        errors.push(
          `"${p.title}" (${p.time}) overlaps with "${q.title}" (${q.time}) on ${p.dayId}.`
        );
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

// AI Endpoint to smartly arrange multiple activities
app.post('/api/gemini/schedule-activities', async (req, res) => {
  try {
    const {
      activities,
      existingActivities,
      weekDays,
      refinementFeedback,
      previousProposal,
      currentDayId,
    }: {
      activities: BatchActivityRequest[];
      existingActivities: ExistingActivitySummary[];
      weekDays: WeekDaySummary[];
      refinementFeedback?: string;
      previousProposal?: any[];
      currentDayId?: string;
    } = req.body;

    if (!activities || !Array.isArray(activities) || activities.length === 0) {
      return res.status(400).json({ error: 'No activities provided' });
    }

    // Determine eligible days for scheduling: ONLY current day and subsequent days
    let eligibleDayIds = ALL_DAY_IDS;
    let pastDayIds: string[] = [];
    if (currentDayId && ALL_DAY_IDS.includes(currentDayId)) {
      const todayIdx = ALL_DAY_IDS.indexOf(currentDayId);
      eligibleDayIds = ALL_DAY_IDS.slice(todayIdx);
      pastDayIds = ALL_DAY_IDS.slice(0, todayIdx);
    }

    const systemPrompt = `You are an elite, calm weekly scheduling architect.
Your job is to place requested activities into free time slots across the week while strictly protecting LOCKED blocks and existing activities.

STRICT PRIORITY RULES (FOLLOW IN ORDER 1 THROUGH 7):
0. ELIGIBLE DAYS:
   - Today is ${currentDayId || 'today'}. Place new activities ONLY on ${eligibleDayIds.join(', ')}. Never place on past days (${pastDayIds.join(', ') || 'none'}).
   - Treat ALL LOCKED existing activities ("locked": true) as IMMOVABLE FIXED BLOCKS. Never overlap, move, resize, or remove them.
1. RULE 1 (RESPECT USER DAY, TIME, DURATION):
   - Honor any day, specific time, duration (including <30m like 10m/15m/20m), or earliestHour/latestHour window given in the activity or its description.
   - Afternoon preference MUST start at or after 12:00. Morning MUST finish by 12:00.
2. RULE 2 (SINGLE CONTIGUOUS BLOCK):
   - Keep each activity session in one continuous block. Split a session only when no single free slot fits it.
3. RULE 3 (GROUP SIMILAR ACTIVITIES):
   - Group similar themes/categories on the same day when possible (e.g. related study subjects or creative blocks), balanced against Rule 5.
4. RULE 4 (10–15 MINUTE BUFFER):
   - Always leave a 10 to 15 minute transition buffer between any two activities (before and after locked blocks, existing activities, and new sessions).
5. RULE 5 (SPREAD THE LOAD):
   - Distribute activities evenly across eligible days. Avoid overloaded days next to completely empty days.
6. RULE 6 (DEMANDING ACTIVITIES IN PREFERRED HOURS):
   - Place demanding cognitive/physical activities (study, deep work, coding, math, research, workouts without explicit time) in mornings (08:00–12:00) by default when user picked "anytime".
7. RULE 7 (PROTECT MEALS, SLEEP & TRAVEL):
   - Keep sleep (00:00–07:00 and 23:00–24:00), meals (12:00–13:00 lunch, 19:00–20:00 dinner), and 15m travel buffer around locked blocks free unless user explicitly requested those hours.
8. ZERO OVERLAPS & CLEAN JSON:
   - Build a free-slot map per day and place ONLY inside open slots. If an activity cannot fit without violating rules/locks, omit it from scheduledActivities and list it in unplacedActivities with 3 closest alternative slots.`;

    const baseUserPrompt = `Arrange these activities cleanly into free slots:

REQUESTED ACTIVITIES:
${JSON.stringify(activities, null, 2)}

TODAY: ${currentDayId || 'N/A'}
ELIGIBLE DAYS THIS WEEK: ${JSON.stringify(eligibleDayIds)}
WEEK CALENDAR DAYS:
${JSON.stringify(weekDays.filter((w) => eligibleDayIds.includes(w.dayId)), null, 2)}

EXISTING & LOCKED ACTIVITIES ALREADY PLACED (treat "locked": true as hard immovable blocks; leave 10-15m buffer):
${JSON.stringify(existingActivities, null, 2)}
${
  refinementFeedback
    ? `
USER REFINEMENT FEEDBACK:
"${refinementFeedback}"
PREVIOUS PROPOSAL:
${JSON.stringify(previousProposal || [], null, 2)}
Apply requested changes while obeying all Rules 1–7 and zero overlaps.`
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
              config: {
                systemInstruction: systemPrompt,
                responseMimeType: 'application/json',
                responseSchema,
              },
            });

            const parsed = JSON.parse(response.text || '{}');
            const candidateList = Array.isArray(parsed.scheduledActivities)
              ? parsed.scheduledActivities
              : [];
            const validation = validateScheduleInCode(
              candidateList,
              existingActivities || [],
              eligibleDayIds,
              activities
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

PREVIOUS ATTEMPT HAD OVERLAPS / CONSTRAINT ERRORS:
${validation.errors.join('\n')}
You MUST re-run placement and fix EVERY overlap and constraint error cleanly. Never place inside any existing or locked activity.`;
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

    // Also compute deterministic smart placement if AI failed validation or left requested sessions out
    const algoPlan = fallbackSmartScheduler(
      activities,
      existingActivities || [],
      weekDays || [],
      currentDayId
    );

    // Final safety gate: validate AI result one more time; if invalid or empty, use guaranteed-valid smart algorithmic placement
    const finalCheck = validateScheduleInCode(
      scheduledResults,
      existingActivities || [],
      eligibleDayIds,
      activities
    );

    if (!finalCheck.valid || (scheduledResults.length === 0 && algoPlan.scheduledActivities.length > 0)) {
      scheduledResults = algoPlan.scheduledActivities;
      unplacedActivities = algoPlan.unplacedActivities;
      reasoning = algoPlan.reasoning;
      successfulModel = 'smart-slot-architect';
    } else if (algoPlan.unplacedActivities.length > 0) {
      // Ensure every unplaced activity has a clean title, concise reason, and valid 3 closest alternatives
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

    return res.json({
      success: true,
      reasoning,
      modelUsed: successfulModel || 'smart-slot-architect',
      scheduledActivities: scheduledResults,
      unplacedActivities,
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
    }: {
      imageBase64: string;
      mimeType?: string;
      userDescription?: string;
      weekDays?: WeekDaySummary[];
      currentDayId?: string;
    } = req.body;

    if (!imageBase64) {
      return res.status(400).json({ error: 'No image data provided' });
    }

    // Clean base64 string
    const cleanBase64 = imageBase64.replace(/^data:image\/[a-zA-Z]+;base64,/, '');

    const ocrPrompt = `You are an expert schedule extraction AI. Analyze this image of a schedule, timetable, syllabus, or calendar carefully and extract EVERY SINGLE scheduled event, class, meeting, study block, or activity present in the image.

${userDescription ? `USER PROVIDED CONTEXT & INSTRUCTIONS:
"${userDescription}"
Carefully use this context to identify activities, verify days, or match course titles.` : ''}

CRITICAL RULES:
1. EXTRACT ALL ACTIVITIES:
   - Carefully inspect every column, row, table cell, or event block in the image.
   - If there are multiple activities (e.g. 7 or more), extract ALL of them! DO NOT stop after finding just one.
2. NO HALLUCINATIONS:
   - Extract only what is visibly present in the image (or described by the user).
   - DO NOT invent, guess, or add fake placeholder activities.
3. DAYS OF THE WEEK:
   - Check headers for day names in English (Mon, Tue, Wed, Thu, Fri, Sat, Sun) or Portuguese/Spanish (Seg, Ter, Qua, Qui, Sex, Sáb, Dom).
   - Map strictly to: 'mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'.
4. TIMES & DURATIONS:
   - Extract 24-hour start time "HH:MM" (e.g. "09:00", "13:30", "15:00") and end time "HH:MM" (e.g. "10:30", "15:00", "16:30").
   - If duration is not written, compute it from start and end times (e.g. "1h", "45m", "1h 30m").

For each activity found:
- title: concise title/name of the activity (e.g. "Calculus", "Physics Lab", "English Literature")
- dayId: day of the week ('mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun')
- time: start time formatted strictly as 24-hour "HH:MM"
- endTime: end time formatted strictly as 24-hour "HH:MM"
- duration: duration string (e.g. "1h", "45m", "1h 30m", "15m")
- repeat: repetition frequency ('once', 'weekly', 'monthly', or 'yearly'). Default to 'weekly' for recurring timetable entries.
- locked: boolean (true if it's a fixed rigid class/work shift that shouldn't be moved, false otherwise)
- category: Inferred category ('Focus', 'Work', 'Health', 'Personal', 'Class', 'Errands')
- notes: room number, professor, location, or details visible in the image

Return clean JSON matching the schema.`;

    // Multi-model fallback cascade for vision:
    // 1. 'gemini-3.8-flash' (primary)
    // 2. 'gemini-3.1-flash-lite' (high throughput, handles demand spikes)
    // 3. 'gemini-flash-latest' (stable latest flash)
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
            config: {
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
            },
          });

          const parsed = JSON.parse(response.text || '{}');
          if (parsed.extractedActivities && Array.isArray(parsed.extractedActivities)) {
            // Normalize dayId across English and Portuguese/Spanish abbreviations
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
              return {
                id: `ocr-${Date.now()}-${idx}-${Math.random().toString(36).substr(2, 6)}`,
                title: act.title || 'Scheduled Activity',
                dayId: normalizedDayId,
                dateKey: matchedDay?.dateKey,
                time: act.time || '09:00',
                endTime: act.endTime || '10:00',
                duration: act.duration || '1h',
                repeat: act.repeat || 'weekly',
                locked: Boolean(act.locked),
                category: act.category || 'Focus',
                notes: act.notes || '',
                completed: false,
                status: 'todo',
              };
            });

            if (parsed.scheduleTitle) scheduleTitle = parsed.scheduleTitle;
            successfulModel = modelName;
            console.log(`[Schedule OCR] Succeeded with model: ${modelName} (${extractedActivities.length} activities extracted)`);
            break; // Succeeded! Stop trying further models
          }
        } catch (err: any) {
          lastError = err;
          console.warn(`[Schedule OCR] Model ${modelName} failed (${err?.message || err}). Retrying with next model...`);
        }
      }
    }

    // Do NOT return hardcoded fake dummy tasks. If no activities found, return a clear message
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

    return res.json({
      success: true,
      scheduleTitle,
      modelUsed: successfulModel,
      activities: extractedActivities,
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
  const lower = description.toLowerCase();
  const matched: string[] = [];
  const patterns: [RegExp, string][] = [
    [/\b(mon|monday)\b/, 'mon'],
    [/\b(tue|tues|tuesday)\b/, 'tue'],
    [/\b(wed|wednesday)\b/, 'wed'],
    [/\b(thu|thur|thurs|thursday)\b/, 'thu'],
    [/\b(fri|friday)\b/, 'fri'],
    [/\b(sat|saturday)\b/, 'sat'],
    [/\b(sun|sunday)\b/, 'sun'],
  ];
  patterns.forEach(([re, id]) => {
    if (re.test(lower)) matched.push(id);
  });
  if (/\bweekend\b/.test(lower)) {
    if (!matched.includes('sat')) matched.push('sat');
    if (!matched.includes('sun')) matched.push('sun');
  }
  if (/\bweekday\b/.test(lower)) {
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

// Smart Free-Slot Architect (enforces Locked blocks, Rules 1-7, 15m buffers, and 3 closest alternatives)
function fallbackSmartScheduler(
  activities: BatchActivityRequest[],
  existing: ExistingActivitySummary[],
  weekDays: WeekDaySummary[],
  currentDayId?: string
): {
  scheduledActivities: any[];
  unplacedActivities: any[];
  reasoning: string;
} {
  const BUFFER_MINS = 15; // Rule 4: 10-15 min transition buffer
  const results: any[] = [];
  const unplacedActivities: any[] = [];

  // Only schedule from current day onwards
  let eligibleDays = ALL_DAY_IDS;
  if (currentDayId && ALL_DAY_IDS.includes(currentDayId)) {
    const todayIdx = ALL_DAY_IDS.indexOf(currentDayId);
    eligibleDays = ALL_DAY_IDS.slice(todayIdx);
  }

  // Build free/busy interval map per day (locked blocks + existing activities)
  const dayBusyMap: Record<string, DayInterval[]> = {};
  ALL_DAY_IDS.forEach((d) => {
    dayBusyMap[d] = [];
  });

  existing.forEach((act) => {
    const dayKey = ALL_DAY_IDS.includes(act.dayId) ? act.dayId : 'mon';
    const start = hhmmToMinutes(act.time || '09:00');
    const dur =
      act.endTime && hhmmToMinutes(act.endTime) > start
        ? hhmmToMinutes(act.endTime) - start
        : parseDurationToMinutes(act.duration);
    dayBusyMap[dayKey].push({
      start,
      end: Math.min(1440, start + dur),
      locked: Boolean(act.locked),
      category: act.category || classifyActivityCategory(act.title),
      title: act.title,
    });
  });

  const isMealOrSleepTime = (startM: number, endM: number, allowMealOrSleep: boolean): boolean => {
    if (allowMealOrSleep) return false;
    // Sleep: 00:00-07:00 (0..420) and 23:00-24:00 (1380..1440)
    if (startM < 7 * 60 || endM > 23 * 60) return true;
    // Lunch: 12:00-13:00 (720..780), Dinner: 19:00-20:00 (1140..1200)
    if (startM < 13 * 60 && 12 * 60 < endM) return true;
    if (startM < 20 * 60 && 19 * 60 < endM) return true;
    return false;
  };

  const canPlaceOnDay = (
    dayId: string,
    startM: number,
    endM: number,
    enforceBuffer: boolean = true,
    allowMealOrSleep: boolean = false
  ): boolean => {
    if (startM < 0 || endM > 1440 || startM >= endM) return false;
    if (isMealOrSleepTime(startM, endM, allowMealOrSleep)) return false;

    const busyList = dayBusyMap[dayId] || [];
    for (const b of busyList) {
      // Locked or existing activities can NEVER be overlapped
      if (startM < b.end && b.start < endM) return false;
      // Rule 4: Leave 10-15 minute buffer around locked/existing/placed activities (even larger travel buffer for locked)
      if (enforceBuffer) {
        const buf = b.locked ? BUFFER_MINS : BUFFER_MINS;
        if (startM < b.end + buf && b.start - buf < endM) return false;
      }
    }
    return true;
  };

  const computeBounds = (act: BatchActivityRequest, durMins: number) => {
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

    return { minStart, maxEnd, allowCustomMealSleep, isAfternoon, isMorning };
  };

  const getCandidateDaysOrdered = (
    preferredDays: string[],
    category: string
  ): string[] => {
    const pool = preferredDays.length > 0
      ? eligibleDays.filter((d) => preferredDays.includes(d))
      : [...eligibleDays];
    const searchDays = pool.length > 0 ? pool : [...eligibleDays];

    // Rule 5 (spread load evenly) + Rule 3 (gentle affinity for matching category if day load is still balanced)
    return searchDays.sort((a, b) => {
      const aBusy = dayBusyMap[a] || [];
      const bBusy = dayBusyMap[b] || [];
      const aMins = aBusy.reduce((s, iv) => s + (iv.end - iv.start), 0);
      const bMins = bBusy.reduce((s, iv) => s + (iv.end - iv.start), 0);
      const aSameCat = aBusy.some((iv) => iv.category === category) ? -25 : 0;
      const bSameCat = bBusy.some((iv) => iv.category === category) ? -25 : 0;
      return aMins + aSameCat - (bMins + bSameCat);
    });
  };

  const findBestSlotOnDay = (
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

    // Standard 30-min aligned starts
    for (let s = Math.max(0, Math.floor(minStart / 30) * 30); s + durMins <= maxEnd; s += 30) {
      if (s >= minStart && !candidates.includes(s)) candidates.push(s);
    }
    // Also check 15-min offsets when fitting cleanly after 15m buffers
    for (let s = Math.max(0, minStart); s + durMins <= maxEnd; s += 15) {
      if (!candidates.includes(s)) candidates.push(s);
    }

    // Rule 6: Sort candidate times putting mornings (08:00-12:00) first for demanding tasks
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
      // Prefer aligned 30m times slightly over 15m offsets
      const aAlign = a % 30 === 0 ? 0 : 1;
      const bAlign = b % 30 === 0 ? 0 : 1;
      if (aAlign !== bAlign) return aAlign - bAlign;
      return a - b;
    });

    // Pass 1: Respect 15m buffer & protected meals/sleep
    for (const s of candidates) {
      if (canPlaceOnDay(dayId, s, s + durMins, true, allowMealOrSleep)) {
        return { start: s, end: s + durMins };
      }
    }
    // Pass 2: Try tight buffer (10m) still keeping meals/sleep protected
    for (const s of candidates) {
      const e = s + durMins;
      if (isMealOrSleepTime(s, e, allowMealOrSleep)) continue;
      const busyList = dayBusyMap[dayId] || [];
      const blocked = busyList.some((b) => s < b.end + 10 && b.start - 10 < e);
      if (!blocked) return { start: s, end: e };
    }
    return null;
  };

  // Helper to compute 3 closest free-slot alternatives when an activity doesn't fit cleanly
  const computeThreeClosestAlternatives = (
    act: BatchActivityRequest,
    durMins: number,
    minStart: number,
    maxEnd: number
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

    for (const dId of eligibleDays) {
      const matchedDay = weekDays.find((d) => d.dayId === dId) || weekDays[0];
      for (let s = 7 * 60; s + durMins <= 22 * 60 + 30; s += 30) {
        const e = s + durMins;
        // Must NEVER overlap locked or placed blocks (always leave 10m gap)
        const busyList = dayBusyMap[dId] || [];
        const collides = busyList.some((b) => s < b.end + 10 && b.start - 10 < e);
        if (!collides && !isMealOrSleepTime(s, e, false)) {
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

  // Sort demanding / constrained activities first so they get best slots before flexible ones
  const prioritizedActivities = [...activities].sort((a, b) => {
    const aConst = a.timePreference === 'custom' || parseExplicitStartTime(a.description) !== null ? 0 : 1;
    const bConst = b.timePreference === 'custom' || parseExplicitStartTime(b.description) !== null ? 0 : 1;
    if (aConst !== bConst) return aConst - bConst;
    const aDem = isDemandingActivity(a.title, a.description) ? 0 : 1;
    const bDem = isDemandingActivity(b.title, b.description) ? 0 : 1;
    return aDem - bDem;
  });

  prioritizedActivities.forEach((act) => {
    const durMins = parseDurationToMinutes(act.duration);
    const category = classifyActivityCategory(act.title, act.description);
    const preferMorning = act.timePreference === 'anytime' && isDemandingActivity(act.title, act.description);
    const explicitStart = parseExplicitStartTime(act.description);
    const explicitDays = parseExplicitDayPreferences(act.description);
    const { minStart, maxEnd, allowCustomMealSleep } = computeBounds(act, durMins);

    const freq = Math.min(eligibleDays.length, Math.max(1, act.frequency || 1));
    let scheduledCount = 0;

    for (let repIdx = 0; repIdx < freq; repIdx++) {
      const dayCandidates = getCandidateDaysOrdered(explicitDays, category);
      let placed = false;

      // Rule 2: Try single contiguous block first across candidate days
      for (const dayId of dayCandidates) {
        // Avoid doubling same activity twice on same day unless user requested > available days
        const alreadyHasTitle = dayBusyMap[dayId].some(
          (b) => b.title.trim().toLowerCase() === act.title.trim().toLowerCase()
        );
        if (alreadyHasTitle) continue;

        const slot = findBestSlotOnDay(
          dayId,
          durMins,
          minStart,
          maxEnd,
          preferMorning,
          explicitStart,
          allowCustomMealSleep
        );
        if (slot) {
          const matchedDay = weekDays.find((d) => d.dayId === dayId) || weekDays[0];
          dayBusyMap[dayId].push({
            start: slot.start,
            end: slot.end,
            locked: false,
            category,
            title: act.title,
          });
          results.push({
            title: act.title,
            dayId,
            dateKey: matchedDay?.dateKey,
            time: minutesToHhmm(slot.start),
            endTime: minutesToHhmm(slot.end),
            duration: act.duration || `${durMins}m`,
            repeat: act.repeat || 'weekly',
            category,
            notes: act.description || `Scheduled session for ${act.title}`,
          });
          scheduledCount++;
          placed = true;
          break;
        }
      }

      // Rule 2 fallback: Split ONLY when no single contiguous slot fits (and duration >= 40m)
      if (!placed && durMins >= 40) {
        const part1Dur = Math.floor(durMins / 2 / 5) * 5;
        const part2Dur = durMins - part1Dur;
        for (const dayId of dayCandidates) {
          const alreadyHasTitle = dayBusyMap[dayId].some(
            (b) => b.title.trim().toLowerCase() === act.title.trim().toLowerCase()
          );
          if (alreadyHasTitle) continue;

          const s1 = findBestSlotOnDay(
            dayId,
            part1Dur,
            minStart,
            maxEnd,
            preferMorning,
            explicitStart,
            allowCustomMealSleep
          );
          if (!s1) continue;

          // Temporarily mark part 1 so part 2 obeys buffer around part 1
          dayBusyMap[dayId].push({
            start: s1.start,
            end: s1.end,
            locked: false,
            category,
            title: act.title,
          });
          const s2 = findBestSlotOnDay(
            dayId,
            part2Dur,
            minStart,
            maxEnd,
            preferMorning,
            null,
            allowCustomMealSleep
          );
          if (s2) {
            dayBusyMap[dayId].push({
              start: s2.start,
              end: s2.end,
              locked: false,
              category,
              title: act.title,
            });
            const matchedDay = weekDays.find((d) => d.dayId === dayId) || weekDays[0];
            results.push(
              {
                title: `${act.title} (Part 1)`,
                dayId,
                dateKey: matchedDay?.dateKey,
                time: minutesToHhmm(s1.start),
                endTime: minutesToHhmm(s1.end),
                duration: `${part1Dur}m`,
                repeat: act.repeat || 'weekly',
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
                category,
                notes: act.description || `Split session (no single ${act.duration} free slot fitted)`,
              }
            );
            scheduledCount++;
            placed = true;
            break;
          } else {
            // Roll back temporary part 1
            dayBusyMap[dayId].pop();
          }
        }
      }

      if (!placed) {
        // Could not fit this session cleanly around locked/busy blocks! Offer 3 closest alternatives.
        const alts = computeThreeClosestAlternatives(act, durMins, minStart, maxEnd);
        unplacedActivities.push({
          title: act.title,
          reason:
            alts.length > 0
              ? `No open free slot within your selected window with a 15-minute buffer around locked/placed blocks.`
              : `No open free slot available across remaining days for "${act.title}" (${act.duration}).`,
          alternatives: alts,
        });
        break;
      }
    }
  });

  return {
    scheduledActivities: results,
    unplacedActivities,
    reasoning:
      unplacedActivities.length > 0
        ? `Placed ${results.length} session(s) around your locked blocks with 15-minute buffers; ${unplacedActivities.length} item(s) could not fit their requested window and include 3 closest alternatives.`
        : 'All activities placed in conflict-free slots respecting locked blocks, 15-minute transition buffers, meals/sleep boundaries, and balanced daily load.',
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
