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
  timePreference?: 'anytime' | 'morning' | 'afternoon' | 'custom';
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
}

interface WeekDaySummary {
  dayId: string;
  dayName: string;
  dateKey: string;
}

const ALL_DAY_IDS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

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

    const systemPrompt = `You are a calm, elite weekly scheduling architect.
Your job is to smartly and effectively place multiple requested recurring activities across the days of the week, seamlessly integrating with any existing activities already on the schedule.

CRITICAL SCHEDULING RULES:
1. ONLY SCHEDULE FROM TODAY ONWARD:
   - Today is ${currentDayId || 'today'}.
   - You MUST ONLY schedule new activities on the current day (${currentDayId}) and subsequent days of the week (${eligibleDayIds.join(', ')}).
   - UNDER NO CIRCUMSTANCES should any activity be placed on past days of this week (${pastDayIds.join(', ') || 'none'}). If today is Wednesday, only place sessions on Wednesday, Thursday, Friday, Saturday, or Sunday!
2. NO OVERLAPPING: Never schedule an activity to overlap with any existing activity or another newly scheduled activity.
3. 30-MINUTE INTERVALS: All activity start times must be aligned to 30-minute intervals (e.g. "08:00", "08:30", "09:00", "12:30", "14:00", etc.).
4. DURATION & SHORT SESSIONS SUPPORT:
   - Respect the specified duration for each activity. Durations can be shorter than 30 minutes (e.g. "10m", "15m", "20m", "25m") or longer (e.g. "45m", "1h", "2h").
   - Calculate endTime precisely based on startTime + duration (e.g. 14:00 with 15m duration ends at 14:15; 10:30 with 45m ends at 11:15).
5. STRICT TIME WINDOW RULES (MORNING VS AFTERNOON):
   - AFTERNOON: If an activity specifies "afternoon", it MUST ALWAYS be scheduled AFTER 12:00 (i.e. between 12:00 and 23:59), unless the user specified a narrower custom window like 12:00 to 18:00. An afternoon activity MUST NEVER start before 12:00!
   - MORNING: If an activity specifies "morning", it must be scheduled between 00:00 and 12:00 (unless user specified a custom window like 08:00 to 12:00).
   - CUSTOM WINDOW: If earliestHour and latestHour are provided, stay strictly within [earliestHour, latestHour].
6. FREQUENCY & REPEAT:
   - Schedule occurrences spread across the eligible days (${eligibleDayIds.join(', ')}).
   - Retain the repeat property ("once", "weekly", "monthly", "yearly").
7. Return clean JSON matching the schema.`;

    const userPrompt = `Please arrange the following requested activities for the week:

REQUESTED ACTIVITIES TO SCHEDULE:
${JSON.stringify(activities, null, 2)}

TODAY: ${currentDayId || 'N/A'}
ELIGIBLE DAYS FOR THIS WEEK (DO NOT SCHEDULE ON ANY DAYS OUTSIDE THIS LIST):
${JSON.stringify(eligibleDayIds, null, 2)}

WEEK DAYS CALENDAR (Use these exact dayIds and dateKeys):
${JSON.stringify(
  weekDays.filter((w) => eligibleDayIds.includes(w.dayId)),
  null,
  2
)}

EXISTING ACTIVITIES ALREADY SCHEDULED (DO NOT OVERLAP WITH THESE):
${JSON.stringify(existingActivities, null, 2)}
${
  refinementFeedback
    ? `
CRITICAL USER REQUESTED ADJUSTMENTS / FEEDBACK:
"${refinementFeedback}"
PREVIOUS PROPOSED SCHEDULE TO MODIFY:
${JSON.stringify(previousProposal || [], null, 2)}
Please make the requested adjustments to the schedule while keeping unchanged activities harmonious.
`
    : ''
}
Produce a balanced, optimal weekly plan with start time ("HH:MM") and end time ("HH:MM"). Remember: afternoon activities MUST be at or after 12:00!`;

    // Multi-model fallback cascade: starts with gemini-3.8-flash; if busy/overloaded, retries with gemini-3.1-flash-lite then gemini-flash-latest
    const SCHEDULING_MODELS = ['gemini-3.8-flash', 'gemini-3.1-flash-lite', 'gemini-flash-latest'];
    let scheduledResults: any[] = [];
    let reasoning = 'Activities balanced mindfully from current day onwards with no overlapping blocks.';
    let successfulModel = '';

    if (process.env.GEMINI_API_KEY) {
      for (const modelName of SCHEDULING_MODELS) {
        try {
          console.log(`[Batch AI] Attempting scheduling with model: ${modelName}...`);
          const response = await ai.models.generateContent({
            model: modelName,
            contents: userPrompt,
            config: {
              systemInstruction: systemPrompt,
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  reasoning: {
                    type: Type.STRING,
                    description: 'Brief explanation of how activities were scheduled from today forward.',
                  },
                  scheduledActivities: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        title: { type: Type.STRING },
                        dayId: { type: Type.STRING },
                        dateKey: { type: Type.STRING },
                        time: { type: Type.STRING, description: 'Start time in HH:MM format' },
                        endTime: { type: Type.STRING, description: 'End time in HH:MM format' },
                        duration: { type: Type.STRING, description: 'e.g. 15m, 30m, 45m, 1h' },
                        repeat: { type: Type.STRING, description: 'once, weekly, monthly, or yearly' },
                        category: { type: Type.STRING, description: 'Work, Focus, Health, Personal, or Errands' },
                        notes: { type: Type.STRING, description: 'Helpful details or session focus' },
                      },
                      required: ['title', 'dayId', 'dateKey', 'time', 'endTime', 'duration'],
                    },
                  },
                },
                required: ['reasoning', 'scheduledActivities'],
              },
            },
          });

          const parsed = JSON.parse(response.text || '{}');
          if (parsed.scheduledActivities && Array.isArray(parsed.scheduledActivities) && parsed.scheduledActivities.length > 0) {
            // Filter to make 100% sure only eligible days are accepted
            scheduledResults = parsed.scheduledActivities.filter((act: any) =>
              eligibleDayIds.includes(act.dayId)
            );
            if (parsed.reasoning) reasoning = parsed.reasoning;
            successfulModel = modelName;
            console.log(`[Batch AI] Succeeded with model: ${modelName} (${scheduledResults.length} sessions)`);
            break;
          }
        } catch (geminiErr: any) {
          console.warn(`[Batch AI] Model ${modelName} failed (${geminiErr?.message || geminiErr}). Retrying with next model...`);
        }
      }
    }

    // Fallback algorithmic scheduler if Gemini was not available or produced empty
    if (!scheduledResults || scheduledResults.length === 0) {
      scheduledResults = fallbackSmartScheduler(
        activities,
        existingActivities,
        weekDays,
        currentDayId
      );
      reasoning = 'Smart algorithmic scheduler optimized spacing from current day forward.';
    }

    return res.json({
      success: true,
      reasoning,
      modelUsed: successfulModel || 'algorithmic-fallback',
      scheduledActivities: scheduledResults,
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

// Algorithmic scheduler fallback to ensure 100% reliability
function fallbackSmartScheduler(
  activities: BatchActivityRequest[],
  existing: ExistingActivitySummary[],
  weekDays: WeekDaySummary[],
  currentDayId?: string
) {
  const results: any[] = [];
  const occupiedSlots = new Set<string>();

  // Helper to convert HH:MM to slot index (0 to 47)
  const timeToSlot = (t: string) => {
    const [h, m] = t.split(':').map(Number);
    return Math.min(47, Math.max(0, h * 2 + (m >= 30 ? 1 : 0)));
  };
  const slotToTime = (slot: number) => {
    const clamped = Math.min(47, Math.max(0, slot));
    const h = Math.floor(clamped / 2);
    const m = (clamped % 2) * 30;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  };

  // Mark existing occupied slots
  existing.forEach((act) => {
    const startSlot = timeToSlot(act.time || '09:00');
    const durMins = parseDurationToMinutes(act.duration);
    const slotsCount = Math.max(1, Math.ceil(durMins / 30));
    for (let s = startSlot; s < Math.min(48, startSlot + slotsCount); s++) {
      occupiedSlots.add(`${act.dayId}_${s}`);
    }
  });

  // Only schedule from current day onwards!
  let eligibleDays = ALL_DAY_IDS;
  if (currentDayId && ALL_DAY_IDS.includes(currentDayId)) {
    const todayIdx = ALL_DAY_IDS.indexOf(currentDayId);
    eligibleDays = ALL_DAY_IDS.slice(todayIdx);
  }

  // Balanced day order restricted strictly to eligible days
  const balancedPriority = ['wed', 'fri', 'mon', 'thu', 'tue', 'sat', 'sun'];
  const dayOrder = balancedPriority.filter((d) => eligibleDays.includes(d));

  activities.forEach((act) => {
    const freq = Math.min(dayOrder.length, Math.max(1, act.frequency || 1));
    const durMins = parseDurationToMinutes(act.duration);
    const slotsCount = Math.max(1, Math.ceil(durMins / 30));

    // Default slot range: 00:00 to 23:30 (slots 0 to 47)
    let earliestSlot = 16; // 08:00
    let latestSlot = 42; // 21:00

    // Strict Afternoon Rule: MUST ALWAYS BE AFTER 12:00 (slot 24)
    const isAfternoon =
      act.timePreference === 'afternoon' ||
      act.timeConstraint?.toLowerCase() === 'afternoon';
    const isMorning =
      act.timePreference === 'morning' ||
      act.timeConstraint?.toLowerCase() === 'morning';

    if (isAfternoon) {
      // Slot 24 is 12:00
      earliestSlot = 24;
      latestSlot = Math.min(47, 47 - slotsCount + 1);
      if (act.latestHour) {
        latestSlot = Math.max(24, timeToSlot(act.latestHour) - slotsCount);
      }
      if (act.earliestHour) {
        // Must stay >= 12:00 unless custom
        earliestSlot = Math.max(24, timeToSlot(act.earliestHour));
      }
    } else if (isMorning) {
      earliestSlot = 0; // 00:00
      latestSlot = Math.max(0, 24 - slotsCount); // Up to 12:00
      if (act.earliestHour) earliestSlot = timeToSlot(act.earliestHour);
      if (act.latestHour) latestSlot = Math.min(24 - slotsCount, timeToSlot(act.latestHour) - slotsCount);
    } else if (act.timePreference === 'custom' || act.earliestHour || act.latestHour) {
      if (act.earliestHour) earliestSlot = timeToSlot(act.earliestHour);
      if (act.latestHour) latestSlot = Math.max(earliestSlot, timeToSlot(act.latestHour) - slotsCount);
    }

    let scheduledForAct = 0;
    for (const dayId of dayOrder) {
      if (scheduledForAct >= freq) break;
      const matchedDay = weekDays.find((d) => d.dayId === dayId) || weekDays[0];

      // Try slots in the window
      for (let s = earliestSlot; s <= latestSlot; s++) {
        let isFree = true;
        for (let check = s; check < s + slotsCount; check++) {
          if (occupiedSlots.has(`${dayId}_${check}`)) {
            isFree = false;
            break;
          }
        }

        if (isFree) {
          for (let fill = s; fill < s + slotsCount; fill++) {
            occupiedSlots.add(`${dayId}_${fill}`);
          }
          const startTimeStr = slotToTime(s);

          // Calculate precise end time using exact durMins
          const startMins = s * 30;
          const endTotalMins = startMins + durMins;
          const endH = Math.floor(endTotalMins / 60) % 24;
          const endM = endTotalMins % 60;
          const endTimeStr = `${String(endH).padStart(2, '0')}:${String(endM).padStart(2, '0')}`;

          results.push({
            title: act.title,
            dayId,
            dateKey: matchedDay?.dateKey,
            time: startTimeStr,
            endTime: endTimeStr,
            duration: act.duration || `${durMins}m`,
            repeat: act.repeat || 'weekly',
            category: act.title.toLowerCase().includes('gym')
              ? 'Health'
              : act.title.toLowerCase().includes('study')
              ? 'Focus'
              : 'Personal',
            notes: act.description || `Scheduled focus session for ${act.title}`,
          });
          scheduledForAct++;
          break;
        }
      }
    }
  });

  return results;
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
