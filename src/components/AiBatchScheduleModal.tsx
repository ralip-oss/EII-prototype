import React, { useState, useMemo, useEffect } from 'react';
import { Task, DayId } from '../types';
import {
  CalendarDay,
  expandTasksForDays,
  formatDateKey,
  getRealToday,
  getTaskColor,
  getTodayDayId,
  getWeekDays,
} from '../utils/dateUtils';
import {
  UnclearInstructionItem,
  UserRuleSpec,
  extractUserRulesDeterministic,
  validateZeroRuleViolations,
} from '../utils/userRules';
import { RuleConfirmationModal } from './RuleConfirmationModal';
import { zenAudio } from '../utils/audio';

interface UnplacedAlternative {
  dayId: string;
  dateKey?: string;
  time: string;
  endTime: string;
  label?: string;
}

interface UnplacedActivityItem {
  title: string;
  reason?: string;
  alternatives: UnplacedAlternative[];
}

interface DeferredWarningItem {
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

interface AiBatchScheduleModalProps {
  isOpen: boolean;
  onClose: () => void;
  onAddBatchActivities: (newActivities: Task[], summaryLine?: string) => void;
  onDeleteTask?: (taskId: string) => void;
  onRemoveAllBatchActivities?: () => void;
  existingActivities: Task[];
  weekDays: CalendarDay[];
}

interface ActivityConfig {
  id: string;
  title: string;
  frequency: number; // e.g. 1 to 7
  duration: string; // "1h", "45m", "15m", "1h30", "2h", "3h", or custom
  customMinutes?: number | '';
  isCustomDuration?: boolean;
  repeat?: 'once' | 'weekly' | 'monthly' | 'yearly';
  timePreference: 'anytime' | 'morning' | 'afternoon' | 'evening' | 'custom';
  earliestHour: string; // "08:00"
  latestHour: string; // "18:30"
  description: string;
}

export const AiBatchScheduleModal: React.FC<AiBatchScheduleModalProps> = ({
  isOpen,
  onClose,
  onAddBatchActivities,
  onDeleteTask,
  onRemoveAllBatchActivities,
  existingActivities,
  weekDays,
}) => {
  const [step, setStep] = useState<'input' | 'configure' | 'review'>('input');
  const [inputText, setInputText] = useState('');
  const [activities, setActivities] = useState<ActivityConfig[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [isRefining, setIsRefining] = useState(false);
  const [aiReasoning, setAiReasoning] = useState('');
  const [proposedActivities, setProposedActivities] = useState<any[]>([]);
  const [unplacedActivities, setUnplacedActivities] = useState<UnplacedActivityItem[]>([]);
  const [deferredWarnings, setDeferredWarnings] = useState<DeferredWarningItem[]>([]);
  const [reviewWeekTab, setReviewWeekTab] = useState<'this-week' | 'next-week'>('this-week');
  const [errorMsg, setErrorMsg] = useState('');
  const [reviewViewMode, setReviewViewMode] = useState<'full-week' | 'by-group'>('full-week');

  // Dropdown expansion state for grouped arranged activities
  const [expandedActivities, setExpandedActivities] = useState<Record<string, boolean>>({});

  // User refinement changes box
  const [refinementText, setRefinementText] = useState('');
  const [showActiveBatchList, setShowActiveBatchList] = useState(false);
  const [confirmRemoveAllBatch, setConfirmRemoveAllBatch] = useState(false);

  // User-priority extracted rules confirmation & enforcement state
  const [confirmedRules, setConfirmedRules] = useState<UserRuleSpec[]>([]);
  const [pendingRuleBundle, setPendingRuleBundle] = useState<{
    mode: 'initial' | 'refine';
    rules: UserRuleSpec[];
    unclearQuestions: UnclearInstructionItem[];
  } | null>(null);
  const [ruleSummaryLine, setRuleSummaryLine] = useState('');
  const [unfollowableWarnings, setUnfollowableWarnings] = useState<
    { ruleSummary: string; reason: string }[]
  >([]);

  // Validation: Check if any activity has custom duration set to 0 or blank
  const hasZeroTimeError = useMemo(() => {
    return activities.some(
      (act) =>
        act.isCustomDuration &&
        (act.customMinutes === '' ||
          act.customMinutes === 0 ||
          Number(act.customMinutes) === 0)
    );
  }, [activities]);

  // When opening batch AI again, always show the input page to add more activities
  useEffect(() => {
    if (isOpen) {
      setStep('input');
      setInputText('');
      setActivities([]);
      setProposedActivities([]);
      setUnplacedActivities([]);
      setDeferredWarnings([]);
      setReviewWeekTab('this-week');
      setRefinementText('');
      setErrorMsg('');
      setExpandedActivities({});
      setShowActiveBatchList(false);
      setConfirmRemoveAllBatch(false);
      setConfirmedRules([]);
      setPendingRuleBundle(null);
      setRuleSummaryLine('');
      setUnfollowableWarnings([]);
    }
  }, [isOpen]);

  // Always anchor Batch AI scheduling to real current day/week, never the viewed calendar week
  const realTodayDateKey = useMemo(() => formatDateKey(getRealToday()), [isOpen]);
  const realTodayId = useMemo(() => getTodayDayId(), [isOpen]);
  const currentRealWeekDays = useMemo(() => getWeekDays(getRealToday(), 0), [isOpen]);
  const nextRealWeekDays = useMemo(() => getWeekDays(getRealToday(), 1), [isOpen]);

  const existingBatchActivities = useMemo(
    () => existingActivities.filter((t) => t.isBatchAi),
    [existingActivities]
  );

  const expandedCurrentWeekExisting = useMemo(
    () => expandTasksForDays(existingActivities, currentRealWeekDays),
    [existingActivities, currentRealWeekDays]
  );

  const expandedNextWeekExisting = useMemo(
    () => expandTasksForDays(existingActivities, nextRealWeekDays),
    [existingActivities, nextRealWeekDays]
  );

  const handleAddActivityFromInput = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!inputText.trim()) return;

    // Support comma or newline separated items: "Learn guitar, study, go to the gym"
    const titles = inputText
      .split(/[,\n]/)
      .map((t) => t.trim())
      .filter((t) => t.length > 0);

    const newConfigs: ActivityConfig[] = titles.map((title) => {
      const lower = title.toLowerCase();
      let defaultFreq = 3;
      let defaultDur = '1h';
      let defaultPref: ActivityConfig['timePreference'] = 'anytime';
      let defaultDesc = '';
      let earliest = '08:00';
      let latest = '18:30';

      if (lower.includes('gym') || lower.includes('workout')) {
        defaultFreq = 3;
        defaultDur = '1h';
        defaultPref = 'custom';
        earliest = '08:00';
        latest = '18:30';
        defaultDesc = 'Prefer alternate days with rest.';
      } else if (lower.includes('guitar') || lower.includes('music') || lower.includes('piano')) {
        defaultFreq = 4;
        defaultDur = '45m';
        defaultPref = 'evening';
        defaultDesc = 'Quiet focused practice in the evening.';
      } else if (lower.includes('study') || lower.includes('read')) {
        defaultFreq = 3;
        defaultDur = '1h 30m';
        defaultPref = 'morning';
        defaultDesc = 'High focus deep work blocks.';
      }

      return {
        id: `cfg-${Date.now()}-${Math.random().toString(36).substr(2, 5)}`,
        title,
        frequency: defaultFreq,
        duration: defaultDur,
        customMinutes: 60,
        isCustomDuration: false,
        repeat: 'weekly',
        timePreference: defaultPref,
        earliestHour: earliest,
        latestHour: latest,
        description: defaultDesc,
      };
    });

    setActivities((prev) => [...prev, ...newConfigs]);
    setInputText('');
  };

  const handleRemoveConfig = (id: string) => {
    setActivities((prev) => prev.filter((a) => a.id !== id));
  };

  const handleUpdateConfig = (id: string, updates: Partial<ActivityConfig>) => {
    setActivities((prev) =>
      prev.map((act) => (act.id === id ? { ...act, ...updates } : act))
    );
  };

  const handleQuickAddPreset = (title: string) => {
    setInputText(title);
  };

  // Group proposed activities by unique title for clean collapsed display
  const groupedProposedActivities = useMemo(() => {
    const map = new Map<string, any[]>();
    proposedActivities.forEach((act) => {
      const key = (act.title || '').trim().toLowerCase();
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(act);
    });

    return Array.from(map.entries()).map(([, items]) => {
      const displayTitle = items[0].title;
      return {
        key: displayTitle.toLowerCase(),
        title: displayTitle,
        color: getTaskColor(displayTitle),
        category: items[0].category,
        count: items.length,
        items,
      };
    });
  }, [proposedActivities]);

  const toggleActivityExpand = (key: string) => {
    setExpandedActivities((prev) => ({
      ...prev,
      [key]: !prev[key],
    }));
  };

  const runAiSchedulingWithRules = async (rulesToEnforce: UserRuleSpec[]) => {
    if (activities.length === 0) return;
    setIsLoading(true);
    setErrorMsg('');
    setRuleSummaryLine('');
    setUnfollowableWarnings([]);

    try {
      const payload = {
        currentDayId: realTodayId,
        todayDateKey: realTodayDateKey,
        confirmedRules: rulesToEnforce,
        activities: activities.map((a) => ({
          title: a.title,
          frequency: a.frequency,
          duration: a.isCustomDuration && a.customMinutes ? `${a.customMinutes}m` : a.duration,
          repeat: a.repeat || 'weekly',
          timeConstraint: a.timePreference,
          timePreference: a.timePreference,
          earliestHour:
            a.timePreference === 'afternoon'
              ? a.earliestHour || '12:00'
              : a.timePreference === 'morning'
              ? a.earliestHour || '00:00'
              : a.earliestHour,
          latestHour:
            a.timePreference === 'afternoon'
              ? a.latestHour || '23:30'
              : a.timePreference === 'morning'
              ? a.latestHour || '12:00'
              : a.latestHour,
          description: a.description,
        })),
        existingActivities: expandedCurrentWeekExisting.map((t) => ({
          id: t.id,
          title: t.title,
          dayId: t.dayId,
          dateKey: t.dateKey,
          time: t.time,
          duration: t.duration,
          endTime: t.endTime,
          locked: Boolean(t.locked),
          category: t.category,
        })),
        weekDays: currentRealWeekDays.map((w) => ({
          dayId: w.dayId,
          dayName: w.dayName,
          dateKey: w.dateKey,
        })),
        nextWeekDays: nextRealWeekDays.map((w) => ({
          dayId: w.dayId,
          dayName: w.dayName,
          dateKey: w.dateKey,
        })),
        nextWeekExistingActivities: expandedNextWeekExisting.map((t) => ({
          id: t.id,
          title: t.title,
          dayId: t.dayId,
          dateKey: t.dateKey,
          time: t.time,
          duration: t.duration,
          endTime: t.endTime,
          locked: Boolean(t.locked),
          category: t.category,
        })),
      };

      const res = await fetch('/api/gemini/schedule-activities', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      const data = await res.json();
      const unplaced = Array.isArray(data.unplacedActivities) ? data.unplacedActivities : [];
      const deferred: DeferredWarningItem[] = Array.isArray(data.deferredToNextWeek)
        ? data.deferredToNextWeek
        : [];
      if (
        (data.scheduledActivities && data.scheduledActivities.length > 0) ||
        unplaced.length > 0 ||
        deferred.length > 0 ||
        data.ruleReport
      ) {
        const verified = validateZeroRuleViolations(data.scheduledActivities || [], rulesToEnforce, {
          defaultAnchorDateKey: realTodayDateKey,
        });
        const currentWeekKeys = new Set(currentRealWeekDays.map((d) => d.dateKey));
        const hasThisWeek = verified.acceptedTasks.some(
          (t) => !t.dateKey || currentWeekKeys.has(t.dateKey)
        );
        const hasNextWeek = verified.acceptedTasks.some((t) =>
          Boolean(t.dateKey && !currentWeekKeys.has(t.dateKey))
        );
        setConfirmedRules(rulesToEnforce);
        setProposedActivities(verified.acceptedTasks);
        setUnplacedActivities(unplaced);
        setDeferredWarnings(deferred);
        setReviewWeekTab(!hasThisWeek && hasNextWeek ? 'next-week' : 'this-week');
        setRuleSummaryLine(data.ruleReport?.summaryLine || verified.summaryLine || '');
        setUnfollowableWarnings(
          data.ruleReport?.unfollowableInstructions || verified.unfollowableInstructions || []
        );
        setAiReasoning(
          data.reasoning ||
            'AI smartly arranged activities avoiding busy and locked hours, respecting your time limits, and pacing focus blocks across the week.'
        );
        setExpandedActivities({});
        setStep('review');
        zenAudio.playChime();
      } else {
        throw new Error(data.message || 'No schedule generated');
      }
    } catch (err: any) {
      console.error('Scheduling error:', err);
      setErrorMsg('Could not connect to scheduler. Please try again.');
    } finally {
      setIsLoading(false);
    }
  };

  const handleRunAiScheduling = async () => {
    if (activities.length === 0) return;

    const descTexts = activities
      .map((a) => (a.description && a.description.trim() ? `${a.title}: ${a.description.trim()}` : ''))
      .filter(Boolean);

    if (descTexts.length === 0) {
      await runAiSchedulingWithRules([]);
      return;
    }

    setIsLoading(true);
    setErrorMsg('');
    try {
      const res = await fetch('/api/gemini/extract-user-rules', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          texts: descTexts,
          referenceDateKey: formatDateKey(getRealToday()),
        }),
      });
      const extracted = await res.json();
      const rules: UserRuleSpec[] = Array.isArray(extracted.rules) ? extracted.rules : [];
      const unclearQuestions: UnclearInstructionItem[] = Array.isArray(extracted.unclearQuestions)
        ? extracted.unclearQuestions
        : [];

      if (rules.length > 0 || unclearQuestions.length > 0) {
        setIsLoading(false);
        setPendingRuleBundle({ mode: 'initial', rules, unclearQuestions });
        return;
      }

      await runAiSchedulingWithRules([]);
    } catch {
      const local = extractUserRulesDeterministic(descTexts);
      if (local.rules.length > 0 || local.unclearQuestions.length > 0) {
        setIsLoading(false);
        setPendingRuleBundle({ mode: 'initial', ...local });
        return;
      }
      await runAiSchedulingWithRules([]);
    }
  };

  const runRefinementWithRules = async (rulesToEnforce: UserRuleSpec[]) => {
    if (!refinementText.trim()) return;
    setIsRefining(true);
    setErrorMsg('');

    try {
      const payload = {
        currentDayId: realTodayId,
        todayDateKey: realTodayDateKey,
        confirmedRules: rulesToEnforce,
        activities: activities.map((a) => ({
          title: a.title,
          frequency: a.frequency,
          duration: a.isCustomDuration && a.customMinutes ? `${a.customMinutes}m` : a.duration,
          repeat: a.repeat || 'weekly',
          timeConstraint: a.timePreference,
          timePreference: a.timePreference,
          earliestHour:
            a.timePreference === 'afternoon'
              ? a.earliestHour || '12:00'
              : a.timePreference === 'morning'
              ? a.earliestHour || '00:00'
              : a.earliestHour,
          latestHour:
            a.timePreference === 'afternoon'
              ? a.latestHour || '23:30'
              : a.timePreference === 'morning'
              ? a.latestHour || '12:00'
              : a.latestHour,
          description: a.description,
        })),
        existingActivities: expandedCurrentWeekExisting.map((t) => ({
          id: t.id,
          title: t.title,
          dayId: t.dayId,
          dateKey: t.dateKey,
          time: t.time,
          duration: t.duration,
          endTime: t.endTime,
          locked: Boolean(t.locked),
          category: t.category,
        })),
        weekDays: currentRealWeekDays.map((w) => ({
          dayId: w.dayId,
          dayName: w.dayName,
          dateKey: w.dateKey,
        })),
        nextWeekDays: nextRealWeekDays.map((w) => ({
          dayId: w.dayId,
          dayName: w.dayName,
          dateKey: w.dateKey,
        })),
        nextWeekExistingActivities: expandedNextWeekExisting.map((t) => ({
          id: t.id,
          title: t.title,
          dayId: t.dayId,
          dateKey: t.dateKey,
          time: t.time,
          duration: t.duration,
          endTime: t.endTime,
          locked: Boolean(t.locked),
          category: t.category,
        })),
        refinementFeedback: refinementText,
        previousProposal: proposedActivities,
      };

      const res = await fetch('/api/gemini/schedule-activities', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      const data = await res.json();
      const unplaced = Array.isArray(data.unplacedActivities) ? data.unplacedActivities : [];
      const deferred: DeferredWarningItem[] = Array.isArray(data.deferredToNextWeek)
        ? data.deferredToNextWeek
        : [];
      if (
        (data.scheduledActivities && data.scheduledActivities.length > 0) ||
        unplaced.length > 0 ||
        deferred.length > 0 ||
        data.ruleReport
      ) {
        const verified = validateZeroRuleViolations(data.scheduledActivities || [], rulesToEnforce, {
          defaultAnchorDateKey: realTodayDateKey,
        });
        const currentWeekKeys = new Set(currentRealWeekDays.map((d) => d.dateKey));
        const hasThisWeek = verified.acceptedTasks.some(
          (t) => !t.dateKey || currentWeekKeys.has(t.dateKey)
        );
        const hasNextWeek = verified.acceptedTasks.some((t) =>
          Boolean(t.dateKey && !currentWeekKeys.has(t.dateKey))
        );
        setConfirmedRules(rulesToEnforce);
        setProposedActivities(verified.acceptedTasks);
        setUnplacedActivities(unplaced);
        setDeferredWarnings(deferred);
        setReviewWeekTab(!hasThisWeek && hasNextWeek ? 'next-week' : 'this-week');
        setRuleSummaryLine(data.ruleReport?.summaryLine || verified.summaryLine || '');
        setUnfollowableWarnings(
          data.ruleReport?.unfollowableInstructions || verified.unfollowableInstructions || []
        );
        setAiReasoning(
          data.reasoning ||
            'Adjusted weekly plan incorporating your requested modifications.'
        );
        setRefinementText('');
        zenAudio.playChime();
      } else {
        throw new Error(data.message || 'Could not apply refinements');
      }
    } catch (err: any) {
      console.error('Refinement error:', err);
      setErrorMsg('Could not apply adjustments. Please try again.');
    } finally {
      setIsRefining(false);
    }
  };

  // User requested plan refinement with changes text box
  const handleRefineSchedule = async () => {
    if (!refinementText.trim()) return;
    setIsRefining(true);
    setErrorMsg('');

    try {
      const res = await fetch('/api/gemini/extract-user-rules', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          texts: [refinementText.trim()],
          referenceDateKey: formatDateKey(getRealToday()),
        }),
      });
      const extracted = await res.json();
      const newRules: UserRuleSpec[] = Array.isArray(extracted.rules) ? extracted.rules : [];
      const unclearQuestions: UnclearInstructionItem[] = Array.isArray(extracted.unclearQuestions)
        ? extracted.unclearQuestions
        : [];

      if (newRules.length > 0 || unclearQuestions.length > 0) {
        setIsRefining(false);
        setPendingRuleBundle({
          mode: 'refine',
          rules: [...confirmedRules, ...newRules],
          unclearQuestions,
        });
        return;
      }

      await runRefinementWithRules(confirmedRules);
    } catch {
      const local = extractUserRulesDeterministic(refinementText.trim());
      if (local.rules.length > 0 || local.unclearQuestions.length > 0) {
        setIsRefining(false);
        setPendingRuleBundle({
          mode: 'refine',
          rules: [...confirmedRules, ...local.rules],
          unclearQuestions: local.unclearQuestions,
        });
        return;
      }
      await runRefinementWithRules(confirmedRules);
    }
  };

  const handleConfirmPendingRules = async (
    userConfirmedRules: UserRuleSpec[],
    clarificationAnswers: Record<string, string>
  ) => {
    const mode = pendingRuleBundle?.mode || 'initial';
    let finalRules = [...userConfirmedRules];
    const extraTexts = Object.values(clarificationAnswers)
      .map((v) => v.trim())
      .filter(Boolean);

    if (extraTexts.length > 0) {
      try {
        const res = await fetch('/api/gemini/extract-user-rules', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            texts: extraTexts,
            referenceDateKey: formatDateKey(getRealToday()),
          }),
        });
        const extraExtracted = await res.json();
        if (Array.isArray(extraExtracted.rules)) {
          finalRules = [...finalRules, ...extraExtracted.rules];
        }
      } catch {
        const localExtra = extractUserRulesDeterministic(extraTexts);
        finalRules = [...finalRules, ...localExtra.rules];
      }
    }

    setPendingRuleBundle(null);
    if (mode === 'refine') {
      await runRefinementWithRules(finalRules);
    } else {
      await runAiSchedulingWithRules(finalRules);
    }
  };

  const handleSelectUnplacedAlternative = (unplacedIdx: number, alt: UnplacedAlternative) => {
    const item = unplacedActivities[unplacedIdx];
    if (!item) return;
    const matchingCfg = activities.find(
      (a) => a.title.trim().toLowerCase() === item.title.trim().toLowerCase()
    );
    const matchedDay = [...currentRealWeekDays, ...nextRealWeekDays].find((d) =>
      alt.dateKey ? d.dateKey === alt.dateKey : d.dayId === alt.dayId
    );

    setProposedActivities((prev) => [
      ...prev,
      {
        title: item.title,
        dayId: alt.dayId,
        dateKey: alt.dateKey || matchedDay?.dateKey,
        time: alt.time,
        endTime: alt.endTime,
        duration: matchingCfg?.isCustomDuration && matchingCfg?.customMinutes
          ? `${matchingCfg.customMinutes}m`
          : matchingCfg?.duration || '1h',
        repeat: matchingCfg?.repeat || 'weekly',
        category: 'Focus',
        notes: matchingCfg?.description || 'Placed using closest free slot alternative',
      },
    ]);
    setUnplacedActivities((prev) => prev.filter((_, idx) => idx !== unplacedIdx));
    zenAudio.playChime();
  };

  const handleRemoveProposedSession = (index: number) => {
    setProposedActivities((prev) => prev.filter((_, i) => i !== index));
    zenAudio.playChime();
  };

  const handleRemoveProposedGroup = (groupKey: string) => {
    setProposedActivities((prev) =>
      prev.filter((act) => (act.title || '').trim().toLowerCase() !== groupKey)
    );
    zenAudio.playChime();
  };

  const handleDiscardAllProposed = () => {
    setProposedActivities([]);
    setStep('input');
    zenAudio.playChime();
  };

  const handleAcceptSchedule = () => {
    const rawNewActivities: Task[] = proposedActivities.map((act) => {
      const matchingCfg = activities.find(
        (a) => a.title.trim().toLowerCase() === (act.title || '').trim().toLowerCase()
      );
      return {
        id: `act-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`,
        title: act.title,
        color: getTaskColor(act.title),
        dayId: act.dayId as DayId,
        dateKey: act.dateKey,
        time: act.time,
        endTime: act.endTime,
        duration: act.duration,
        repeat: act.repeat || matchingCfg?.repeat || 'weekly',
        recurrenceEndDate: act.recurrenceEndDate,
        excludedDates: act.excludedDates,
        category: act.category || 'Focus',
        completed: false,
        status: 'todo' as const,
        notes: act.notes,
        isBatchAi: true,
      };
    });

    const verified = validateZeroRuleViolations(rawNewActivities, confirmedRules, {
      defaultAnchorDateKey: realTodayDateKey,
    });

    const baseSummary = verified.summaryLine || ruleSummaryLine;
    const deferNotice =
      deferredWarnings.length > 0
        ? deferredWarnings.map((d) => d.warningMessage).join(' ')
        : '';
    const combinedSummary = [deferNotice, baseSummary].filter(Boolean).join(' ');

    onAddBatchActivities(verified.acceptedTasks, combinedSummary || undefined);
    zenAudio.playChime();
    onClose();
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 bg-black/50 dark:bg-black/70 backdrop-blur-[12px] z-50 flex items-center justify-center p-3 sm:p-6 overflow-y-auto animate-fadeIn">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="ai-modal-title"
        className="relative w-full max-w-[760px] my-auto bg-white dark:bg-[#18191d] rounded-2xl shadow-[0_24px_60px_-12px_rgba(27,28,25,0.25)] border border-black/[0.06] dark:border-white/[0.08] transition-all flex flex-col overflow-hidden max-h-[92vh]"
      >
        {/* Top glowing ambient gradient banner with secondary #2e4faa accent */}
        <div className="h-1.5 w-full bg-gradient-to-r from-[#2e4faa] via-[#5978dd] to-[#2e4faa]" />

        {/* Modal Header */}
        <div className="p-5 sm:p-6 pb-4 flex items-center justify-between border-b border-black/[0.05] dark:border-white/[0.06]">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-xl bg-[#2e4faa]/10 text-[#2e4faa] dark:text-[#7d9eff] flex items-center justify-center">
              <span className="material-symbols-outlined text-[20px]">auto_awesome</span>
            </div>
            <div>
              <h2
                id="ai-modal-title"
                className="font-headline font-semibold text-lg sm:text-xl text-[#1b1c19] dark:text-white"
              >
                AI Smart Batch Scheduler
              </h2>
              <p className="text-xs text-[#444748] dark:text-[#a1a1aa]">
                Add multiple activities at once — AI arranges them with zero conflicts
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close dialog"
            className="w-8 h-8 rounded-full flex items-center justify-center text-[#444748] dark:text-[#a1a1aa] hover:text-[#1b1c19] dark:hover:text-white hover:bg-[#f0eee9] dark:hover:bg-[#25262c] transition-colors"
          >
            <span className="material-symbols-outlined text-[18px]">close</span>
          </button>
        </div>

        {/* Modal Body */}
        <div className="p-5 sm:p-6 overflow-y-auto flex flex-col gap-5 flex-1">
          {/* STEP 1: INPUT ACTIVITIES */}
          {step === 'input' && (
            <div className="flex flex-col gap-4">
              {/* CURRENTLY SCHEDULED BATCH AI ACTIVITIES BANNER */}
              {existingBatchActivities.length > 0 && (
                <div className="p-3.5 rounded-xl bg-[#2e4faa]/5 dark:bg-[#2e4faa]/10 border border-[#2e4faa]/20 flex flex-col gap-2.5">
                  <div className="flex items-center justify-between flex-wrap gap-2">
                    <div className="flex items-center gap-2">
                      <span className="material-symbols-outlined text-[18px] text-[#2e4faa] dark:text-[#7d9eff]">
                        auto_awesome
                      </span>
                      <span className="text-xs font-semibold text-[#1b1c19] dark:text-white">
                        {existingBatchActivities.length} batch AI {existingBatchActivities.length === 1 ? 'activity' : 'activities'} on schedule
                      </span>
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setShowActiveBatchList(!showActiveBatchList)}
                        className="text-xs text-[#2e4faa] dark:text-[#7d9eff] font-semibold hover:underline flex items-center gap-0.5"
                      >
                        <span>{showActiveBatchList ? 'Hide List' : 'View / Remove Individual'}</span>
                        <span className="material-symbols-outlined text-[14px]">
                          {showActiveBatchList ? 'expand_less' : 'expand_more'}
                        </span>
                      </button>

                      {onRemoveAllBatchActivities && !confirmRemoveAllBatch && (
                        <button
                          type="button"
                          onClick={() => setConfirmRemoveAllBatch(true)}
                          className="px-2.5 py-1 rounded-lg text-xs font-semibold text-red-600 dark:text-red-400 bg-red-500/10 hover:bg-red-500/20 transition-colors flex items-center gap-1 cursor-pointer"
                        >
                          <span className="material-symbols-outlined text-[14px]">delete_sweep</span>
                          <span>Remove All</span>
                        </button>
                      )}
                      {onRemoveAllBatchActivities && confirmRemoveAllBatch && (
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => {
                              onRemoveAllBatchActivities();
                              setConfirmRemoveAllBatch(false);
                              zenAudio.playChime();
                            }}
                            className="px-2.5 py-1 rounded-lg text-xs font-bold bg-red-600 hover:bg-red-700 text-white transition-colors cursor-pointer"
                          >
                            Confirm Remove All
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmRemoveAllBatch(false)}
                            className="px-2.5 py-1 rounded-lg text-xs font-semibold bg-black/[0.06] dark:bg-white/[0.08] text-[#444748] dark:text-[#d1d5db] hover:bg-black/[0.1] transition-colors cursor-pointer"
                          >
                            Cancel
                          </button>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Expandable list of existing batch AI activities with individual delete */}
                  {showActiveBatchList && (
                    <div className="max-h-44 overflow-y-auto flex flex-col gap-1.5 pt-1 border-t border-[#2e4faa]/15">
                      {existingBatchActivities.map((act) => (
                        <div
                          key={act.id}
                          className="p-2 rounded-lg bg-white dark:bg-[#18191d] border border-black/[0.04] dark:border-white/[0.05] flex items-center justify-between text-xs"
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <span
                              className="w-2 h-2 rounded-full shrink-0"
                              style={{ backgroundColor: act.color || getTaskColor(act.title) }}
                            />
                            <span className="font-semibold text-[#1b1c19] dark:text-white truncate">
                              {act.title}
                            </span>
                            <span className="text-[10px] text-[#747878] dark:text-[#a1a1aa] font-mono shrink-0">
                              ({act.dayId.toUpperCase()} {act.time}–{act.endTime || ''})
                            </span>
                          </div>
                          {onDeleteTask && (
                            <button
                              type="button"
                              onClick={() => {
                                onDeleteTask(act.id);
                                zenAudio.playChime();
                              }}
                              className="p-1 text-red-500 hover:bg-red-500/10 rounded transition-colors shrink-0"
                              title="Remove individual activity"
                            >
                              <span className="material-symbols-outlined text-[15px]">delete</span>
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              <div className="flex flex-col gap-1.5">
                <label className="text-xs font-semibold text-[#1b1c19] dark:text-[#f2f0ea]">
                  What activities would you like to add?
                </label>
                <p className="text-[11px] text-[#444748] dark:text-[#a1a1aa]">
                  Enter multiple items separated by commas or newlines (e.g., “Learn how to play guitar, study, go to the gym”).
                </p>
                <form onSubmit={handleAddActivityFromInput} className="flex gap-2 mt-1">
                  <input
                    type="text"
                    value={inputText}
                    onChange={(e) => setInputText(e.target.value)}
                    placeholder="e.g. Learn guitar, Study, Go to the gym..."
                    className="flex-1 bg-[#f5f3ee] dark:bg-[#212328] px-3.5 py-2.5 rounded-xl text-xs sm:text-sm font-semibold text-[#1b1c19] dark:text-white border border-black/[0.05] dark:border-white/[0.06] focus:outline-none"
                    autoFocus
                  />
                  <button
                    type="submit"
                    className="px-4 py-2.5 rounded-xl bg-[#2e4faa] hover:bg-[#25418f] text-white font-headline font-semibold text-xs transition-all shrink-0 shadow-xs"
                  >
                    + Add
                  </button>
                </form>
              </div>

              {/* Quick Preset Pills */}
              <div className="flex flex-col gap-1.5 pt-1">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-[#747878] dark:text-[#a1a1aa]">
                  Quick Inspiration
                </span>
                <div className="flex flex-wrap gap-1.5">
                  {[
                    'Learn guitar',
                    'Go to the gym',
                    'Deep study',
                    'Morning yoga',
                    'Book reading',
                    '5K Run',
                    'Language practice',
                  ].map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => handleQuickAddPreset(preset)}
                      className="px-2.5 py-1 rounded-full bg-[#f0eee9] dark:bg-[#25262c] text-[11px] text-[#444748] dark:text-[#d1d5db] hover:text-[#2e4faa] dark:hover:text-[#7d9eff] hover:border-[#2e4faa]/30 transition-colors border border-transparent"
                    >
                      + {preset}
                    </button>
                  ))}
                </div>
              </div>

              {/* Added Activities Badges */}
              {activities.length > 0 && (
                <div className="flex flex-col gap-2 pt-2 border-t border-black/[0.04] dark:border-white/[0.05]">
                  <span className="text-xs font-semibold text-[#1b1c19] dark:text-white">
                    Activities to schedule ({activities.length}):
                  </span>
                  <div className="flex flex-wrap gap-2">
                    {activities.map((act) => (
                      <div
                        key={act.id}
                        className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#f5f3ee] dark:bg-[#212328] border border-black/[0.04] dark:border-white/[0.05] text-xs font-semibold text-[#1b1c19] dark:text-white"
                      >
                        <span
                          className="w-2 h-2 rounded-full"
                          style={{ backgroundColor: getTaskColor(act.title) }}
                        />
                        <span>{act.title}</span>
                        <button
                          type="button"
                          onClick={() => handleRemoveConfig(act.id)}
                          className="text-[#747878] hover:text-red-500 ml-1"
                        >
                          ×
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* STEP 2: CONFIGURE FREQUENCY, CUSTOM DURATION & SPECIFIC HOURS */}
          {step === 'configure' && (
            <div className="flex flex-col gap-5">
              <div className="bg-[#2e4faa]/10 p-3 rounded-xl border border-[#2e4faa]/20 text-xs text-[#2e4faa] dark:text-[#7d9eff] flex items-center justify-between gap-2">
                <span>
                  Activities are scheduled from real today ({realTodayDateKey}) forward, regardless of which calendar week you are viewing.
                </span>
                <span className="font-semibold uppercase text-[10px] tracking-wider bg-[#2e4faa]/20 px-2 py-0.5 rounded shrink-0">
                  Today: {realTodayId.toUpperCase()} ({realTodayDateKey})
                </span>
              </div>

              <div className="flex flex-col gap-4">
                {activities.map((act, index) => (
                  <div
                    key={act.id}
                    className="p-4 rounded-xl bg-[#f5f3ee]/60 dark:bg-[#202126]/60 border border-black/[0.05] dark:border-white/[0.06] flex flex-col gap-3"
                  >
                    {/* Header */}
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <span
                          className="w-2.5 h-2.5 rounded-full"
                          style={{ backgroundColor: getTaskColor(act.title) }}
                        />
                        <span className="font-headline font-semibold text-sm text-[#1b1c19] dark:text-white">
                          {index + 1}. {act.title}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleRemoveConfig(act.id)}
                        className="text-xs text-red-500 hover:underline"
                      >
                        Remove
                      </button>
                    </div>

                    {/* Frequency & Duration row: Compact vertical slider 1 to 7 + generous space for session durations */}
                    <div className="flex flex-col sm:flex-row gap-3.5 items-stretch">
                      {/* Compact Vertical Frequency Slider: 1 to 7 */}
                      <div className="flex flex-col items-center justify-between p-2.5 rounded-xl bg-white dark:bg-[#18191d] border border-black/[0.05] dark:border-white/[0.06] shrink-0 w-full sm:w-24">
                        <div className="flex flex-col items-center text-center pb-1">
                          <label className="text-[10px] font-bold uppercase tracking-wider text-[#444748] dark:text-[#a1a1aa]">
                            Repeats
                          </label>
                          <span className="text-xs font-mono font-bold text-[#2e4faa] dark:text-[#7d9eff]">
                            {act.frequency}x / wk
                          </span>
                        </div>

                        {/* Compact vertical step control from 7 down to 1 */}
                        <div className="grid grid-cols-7 sm:grid-cols-1 gap-1 w-full py-1">
                          {[7, 6, 5, 4, 3, 2, 1].map((num) => (
                            <button
                              key={num}
                              type="button"
                              onClick={() => handleUpdateConfig(act.id, { frequency: num })}
                              className={`py-1 rounded-md text-[11px] font-mono font-bold transition-all flex items-center justify-center ${
                                act.frequency === num
                                  ? 'bg-[#2e4faa] text-white shadow-xs scale-102'
                                  : 'text-[#444748] dark:text-[#a1a1aa] hover:bg-black/[0.04] dark:hover:bg-white/[0.05]'
                              }`}
                              title={`${num} times this week`}
                            >
                              <span>{num}x</span>
                            </button>
                          ))}
                        </div>
                      </div>

                      {/* Duration per session with generous space */}
                      <div className="flex-1 flex flex-col gap-2">
                        <div className="flex items-center justify-between">
                          <label className="text-[11px] font-semibold uppercase tracking-wider text-[#444748] dark:text-[#a1a1aa]">
                            Duration per session
                          </label>
                          <span className="text-[10px] text-[#747878] dark:text-[#a1a1aa]">
                            Pre-given or custom
                          </span>
                        </div>

                        {/* Pre-given times: 15m, 30m, 45m, 1h, 1h30, 2h, 3h + Set Custom Time */}
                        <div className="grid grid-cols-4 gap-1.5">
                          {['15m', '30m', '45m', '1h', '1h30', '2h', '3h'].map((d) => (
                            <button
                              key={d}
                              type="button"
                              onClick={() => {
                                handleUpdateConfig(act.id, {
                                  isCustomDuration: false,
                                  duration: d,
                                });
                              }}
                              className={`py-1.5 px-1.5 rounded-lg text-xs font-semibold font-mono transition-all text-center ${
                                !act.isCustomDuration && act.duration === d
                                  ? 'bg-[#1b1c19] dark:bg-white text-white dark:text-[#1b1c19] shadow-xs'
                                  : 'bg-white dark:bg-[#18191d] text-[#444748] dark:text-[#a1a1aa] border border-black/[0.04] dark:border-white/[0.05] hover:text-[#1b1c19] dark:hover:text-white'
                              }`}
                            >
                              {d}
                            </button>
                          ))}
                          <button
                            type="button"
                            onClick={() => {
                              handleUpdateConfig(act.id, {
                                isCustomDuration: true,
                                customMinutes: act.customMinutes !== undefined ? act.customMinutes : 25,
                                duration: `${act.customMinutes !== undefined ? act.customMinutes : 25}m`,
                              });
                            }}
                            className={`py-1.5 px-1.5 rounded-lg text-xs font-semibold transition-all flex items-center justify-center gap-1 ${
                              act.isCustomDuration
                                ? 'bg-[#2e4faa] text-white shadow-xs'
                                : 'bg-white dark:bg-[#18191d] text-[#444748] dark:text-[#a1a1aa] border border-black/[0.04] dark:border-white/[0.05] hover:text-[#1b1c19] dark:hover:text-white'
                            }`}
                          >
                            <span className="material-symbols-outlined text-[13px]">tune</span>
                            <span>Custom</span>
                          </button>
                        </div>

                        {/* Custom Time Details: Allows blank, displays warning if 0 */}
                        {act.isCustomDuration && (
                          <div className="p-3 rounded-xl bg-white dark:bg-[#18191d] border border-black/[0.05] dark:border-white/[0.06] flex flex-col gap-2.5 animate-fadeIn">
                            <div className="flex items-center justify-between text-xs">
                              <span className="text-[11px] font-semibold text-[#1b1c19] dark:text-white flex items-center gap-1">
                                <span className="material-symbols-outlined text-[14px] text-[#2e4faa]">timer</span>
                                Custom Duration (Minutes):
                              </span>
                              {act.customMinutes !== '' && act.customMinutes !== undefined && Number(act.customMinutes) > 0 && (
                                <span className="font-mono text-xs font-bold text-[#2e4faa] dark:text-[#7d9eff]">
                                  {act.customMinutes} min ({Math.floor(Number(act.customMinutes) / 60) > 0 ? `${Math.floor(Number(act.customMinutes) / 60)}h ` : ''}{Number(act.customMinutes) % 60 > 0 ? `${Number(act.customMinutes) % 60}m` : ''})
                                </span>
                              )}
                            </div>

                            <div className="flex items-center gap-2">
                              <div className="flex items-center gap-2 flex-1 bg-[#f5f3ee] dark:bg-[#25262c] px-3 py-1.5 rounded-lg border border-black/[0.04] dark:border-white/[0.05]">
                                <span className="text-[11px] text-[#444748] dark:text-[#a1a1aa] font-medium shrink-0">Duration:</span>
                                <input
                                  type="text"
                                  inputMode="numeric"
                                  value={act.customMinutes === '' ? '' : (act.customMinutes ?? '')}
                                  placeholder="0"
                                  onChange={(e) => {
                                    const raw = e.target.value;
                                    if (raw === '') {
                                      handleUpdateConfig(act.id, {
                                        customMinutes: '',
                                        duration: '0m',
                                      });
                                      return;
                                    }
                                    if (/^\d*$/.test(raw)) {
                                      const num = parseInt(raw, 10);
                                      handleUpdateConfig(act.id, {
                                        customMinutes: isNaN(num) ? '' : num,
                                        duration: isNaN(num) || num === 0 ? '0m' : `${num}m`,
                                      });
                                    }
                                  }}
                                  className="w-full bg-transparent text-xs font-mono font-bold text-center focus:outline-none text-[#1b1c19] dark:text-white"
                                />
                                <span className="text-[11px] text-[#444748] dark:text-[#a1a1aa] font-medium shrink-0">mins</span>
                              </div>

                              {/* Steppers */}
                              <div className="flex items-center gap-1">
                                <button
                                  type="button"
                                  onClick={() => {
                                    const current = typeof act.customMinutes === 'number' ? act.customMinutes : 0;
                                    const next = Math.max(0, current - 5);
                                    handleUpdateConfig(act.id, {
                                      customMinutes: next,
                                      duration: `${next}m`,
                                    });
                                  }}
                                  className="px-2.5 h-8 rounded-lg bg-[#f5f3ee] dark:bg-[#25262c] flex items-center justify-center text-xs font-bold text-[#444748] dark:text-[#a1a1aa] hover:bg-black/[0.08]"
                                  title="-5 min"
                                >
                                  -5m
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    const current = typeof act.customMinutes === 'number' ? act.customMinutes : 0;
                                    const next = current + 5;
                                    handleUpdateConfig(act.id, {
                                      customMinutes: next,
                                      duration: `${next}m`,
                                    });
                                  }}
                                  className="px-2.5 h-8 rounded-lg bg-[#f5f3ee] dark:bg-[#25262c] flex items-center justify-center text-xs font-bold text-[#444748] dark:text-[#a1a1aa] hover:bg-black/[0.08]"
                                  title="+5 min"
                                >
                                  +5m
                                </button>
                              </div>
                            </div>

                            {/* Warning message if time is 0 or blank */}
                            {(act.customMinutes === '' || act.customMinutes === 0 || Number(act.customMinutes) === 0) && (
                              <div className="p-2.5 rounded-lg bg-red-500/10 border border-red-500/25 flex items-center gap-2 text-xs text-red-600 dark:text-red-400 font-semibold animate-fadeIn">
                                <span className="material-symbols-outlined text-[16px] shrink-0">error</span>
                                <span>Activity time can not be set to 0</span>
                              </div>
                            )}

                            {/* Preset chips including short durations */}
                            <div className="flex items-center gap-1 flex-wrap pt-0.5">
                              {[10, 15, 20, 25, 30, 45, 60, 90, 120].map((mins) => (
                                <button
                                  key={mins}
                                  type="button"
                                  onClick={() => {
                                    handleUpdateConfig(act.id, {
                                      customMinutes: mins,
                                      duration: `${mins}m`,
                                    });
                                  }}
                                  className={`px-2 py-0.5 rounded text-[10px] font-mono font-semibold transition-all ${
                                    act.customMinutes === mins
                                      ? 'bg-[#2e4faa] text-white'
                                      : 'bg-[#f5f3ee] dark:bg-[#25262c] text-[#444748] dark:text-[#a1a1aa] hover:text-[#1b1c19] dark:hover:text-white'
                                  }`}
                                >
                                  {mins}m
                                </button>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    </div>

                    {/* Time Window Constraints */}
                    <div className="flex flex-col gap-1.5 pt-1">
                      <label className="text-[11px] font-semibold uppercase tracking-wider text-[#444748] dark:text-[#a1a1aa]">
                        Specific Hours / Time Window
                      </label>
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
                        {(['anytime', 'morning', 'afternoon', 'custom'] as const).map((pref) => (
                          <button
                            key={pref}
                            type="button"
                            onClick={() => {
                              if (pref === 'afternoon') {
                                handleUpdateConfig(act.id, {
                                  timePreference: 'afternoon',
                                  earliestHour: '12:00',
                                  latestHour: '23:30',
                                });
                              } else if (pref === 'morning') {
                                handleUpdateConfig(act.id, {
                                  timePreference: 'morning',
                                  earliestHour: '00:00',
                                  latestHour: '12:00',
                                });
                              } else {
                                handleUpdateConfig(act.id, { timePreference: pref });
                              }
                            }}
                            className={`py-1 rounded-lg text-xs font-semibold capitalize transition-all ${
                              act.timePreference === pref
                                ? 'bg-[#1b1c19] dark:bg-white text-white dark:text-[#1b1c19] shadow-xs'
                                : 'bg-white dark:bg-[#18191d] text-[#444748] dark:text-[#a1a1aa] border border-black/[0.04] dark:border-white/[0.05]'
                            }`}
                          >
                            {pref === 'custom' ? 'Custom Hours' : pref}
                          </button>
                        ))}
                      </div>

                      {/* Afternoon strict window display */}
                      {act.timePreference === 'afternoon' && (
                        <div className="flex items-center justify-between text-[11px] px-3 py-2 rounded-lg bg-white dark:bg-[#18191d] border border-black/[0.04] dark:border-white/[0.05] text-[#444748] dark:text-[#a1a1aa] animate-fadeIn">
                          <span className="flex items-center gap-1.5">
                            <span className="material-symbols-outlined text-[15px] text-[#2e4faa]">wb_twilight</span>
                            <span>Afternoon: strictly after 12:00 ({act.earliestHour || '12:00'} – {act.latestHour || '23:30'})</span>
                          </span>
                          <div className="flex items-center gap-1.5">
                            <span className="text-[10px]">End by:</span>
                            <input
                              type="time"
                              value={act.latestHour || '23:30'}
                              onChange={(e) => handleUpdateConfig(act.id, { latestHour: e.target.value })}
                              className="bg-[#f5f3ee] dark:bg-[#25262c] px-2 py-0.5 rounded text-[11px] font-mono font-semibold"
                            />
                          </div>
                        </div>
                      )}

                      {/* Morning window display */}
                      {act.timePreference === 'morning' && (
                        <div className="flex items-center justify-between text-[11px] px-3 py-2 rounded-lg bg-white dark:bg-[#18191d] border border-black/[0.04] dark:border-white/[0.05] text-[#444748] dark:text-[#a1a1aa] animate-fadeIn">
                          <span className="flex items-center gap-1.5">
                            <span className="material-symbols-outlined text-[15px] text-amber-500">wb_sunny</span>
                            <span>Morning: between 00:00 – 12:00</span>
                          </span>
                          <div className="flex items-center gap-1.5">
                            <span className="text-[10px]">Start after:</span>
                            <input
                              type="time"
                              value={act.earliestHour || '08:00'}
                              onChange={(e) => handleUpdateConfig(act.id, { earliestHour: e.target.value })}
                              className="bg-[#f5f3ee] dark:bg-[#25262c] px-2 py-0.5 rounded text-[11px] font-mono font-semibold"
                            />
                          </div>
                        </div>
                      )}

                      {/* Custom Hours Input */}
                      {act.timePreference === 'custom' && (
                        <div className="flex items-center gap-2 mt-1 p-2 bg-white dark:bg-[#18191d] rounded-lg border border-black/[0.04] dark:border-white/[0.05] animate-fadeIn">
                          <span className="text-[11px] text-[#444748] dark:text-[#a1a1aa]">Between:</span>
                          <input
                            type="time"
                            step="1800"
                            value={act.earliestHour}
                            onChange={(e) => handleUpdateConfig(act.id, { earliestHour: e.target.value })}
                            className="bg-[#f5f3ee] dark:bg-[#25262c] px-2 py-1 rounded text-xs font-mono font-semibold"
                          />
                          <span className="text-[11px] text-[#444748] dark:text-[#a1a1aa]">and:</span>
                          <input
                            type="time"
                            step="1800"
                            value={act.latestHour}
                            onChange={(e) => handleUpdateConfig(act.id, { latestHour: e.target.value })}
                            className="bg-[#f5f3ee] dark:bg-[#25262c] px-2 py-1 rounded text-xs font-mono font-semibold"
                          />
                        </div>
                      )}
                    </div>

                    {/* Repeat Cadence Selector */}
                    <div className="flex flex-col gap-1 pt-1">
                      <div className="flex items-center justify-between">
                        <label className="text-[11px] font-semibold uppercase tracking-wider text-[#444748] dark:text-[#a1a1aa]">
                          Repeat
                        </label>
                        <span className="text-[10px] text-[#747878] dark:text-[#a1a1aa]">
                          Recurring frequency
                        </span>
                      </div>
                      <div className="grid grid-cols-4 gap-1.5">
                        {(['once', 'weekly', 'monthly', 'yearly'] as const).map((rep) => (
                          <button
                            key={rep}
                            type="button"
                            onClick={() => handleUpdateConfig(act.id, { repeat: rep })}
                            className={`py-1.5 rounded-lg text-xs font-semibold capitalize transition-all ${
                              (act.repeat || 'weekly') === rep
                                ? 'bg-[#2e4faa] text-white shadow-xs'
                                : 'bg-white dark:bg-[#18191d] text-[#444748] dark:text-[#a1a1aa] border border-black/[0.04] dark:border-white/[0.05] hover:text-[#1b1c19] dark:hover:text-white'
                            }`}
                          >
                            {rep}
                          </button>
                        ))}
                      </div>
                    </div>

                    {/* Description Text Box for AI */}
                    <div className="flex flex-col gap-1 pt-1">
                      <label className="text-[11px] font-semibold uppercase tracking-wider text-[#444748] dark:text-[#a1a1aa]">
                        Description & Notes for AI
                      </label>
                      <textarea
                        value={act.description}
                        onChange={(e) => handleUpdateConfig(act.id, { description: e.target.value })}
                        placeholder="Add details, specific goals, preferred days, or instructions..."
                        rows={2}
                        className="w-full bg-white dark:bg-[#18191d] p-2.5 rounded-lg text-xs text-[#1b1c19] dark:text-white border border-black/[0.04] dark:border-white/[0.05] focus:outline-none resize-none leading-relaxed"
                      />
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* STEP 3: REVIEW AI SCHEDULE (GROUPED ACCORDION + WEEK MOCKUP + REFINEMENT BOX) */}
          {step === 'review' && (
            <div className="flex flex-col gap-5">
              {/* AI Reasoning Callout */}
              <div className="p-4 rounded-xl bg-[#2e4faa]/10 border border-[#2e4faa]/20 flex items-start gap-3">
                <span className="material-symbols-outlined text-[20px] text-[#2e4faa] dark:text-[#7d9eff] shrink-0 mt-0.5">
                  psychology
                </span>
                <div className="flex flex-col gap-1">
                  <span className="text-xs font-bold text-[#2e4faa] dark:text-[#7d9eff]">
                    AI Scheduling Rationale:
                  </span>
                  <p className="text-xs text-[#1b1c19] dark:text-[#e4e2dd] leading-relaxed">
                    {aiReasoning}
                  </p>
                </div>
              </div>

              {ruleSummaryLine && (
                <div className="p-3 rounded-xl bg-[#006b5e]/10 border border-[#006b5e]/25 flex items-center gap-2 text-xs font-semibold text-[#006b5e] dark:text-[#8df1de]">
                  <span className="material-symbols-outlined text-[16px] shrink-0">rule</span>
                  <span>{ruleSummaryLine}</span>
                </div>
              )}

              {unfollowableWarnings.length > 0 && (
                <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 flex flex-col gap-1 text-xs text-amber-900 dark:text-amber-200">
                  <span className="font-bold">Some user rules could not be applied:</span>
                  {unfollowableWarnings.map((w, idx) => (
                    <span key={idx}>• {w.ruleSummary}: {w.reason}</span>
                  ))}
                </div>
              )}

              {/* Deferred to Next Week Warning Banner (when current week cannot fit full requested frequency) */}
              {deferredWarnings.length > 0 && (
                <div className="p-4 rounded-xl bg-amber-500/10 border border-amber-500/35 flex flex-col gap-2.5">
                  <div className="flex items-start gap-2.5">
                    <span className="material-symbols-outlined text-[20px] text-amber-600 dark:text-amber-400 shrink-0 mt-0.5">
                      event_upcoming
                    </span>
                    <div className="flex flex-col gap-0.5">
                      <span className="text-xs font-bold text-amber-900 dark:text-amber-200">
                        {deferredWarnings.length === 1
                          ? '1 activity could not fit completely in the current week — arranged starting next week'
                          : `${deferredWarnings.length} activities could not fit completely in the current week — arranged starting next week`}
                      </span>
                      <span className="text-[11px] text-amber-800 dark:text-amber-300">
                        Nothing was added to the current week for partial sessions. Next week holds the full frequency cleanly:
                      </span>
                    </div>
                  </div>
                  <div className="flex flex-col gap-2">
                    {deferredWarnings.map((dw, idx) => (
                      <div
                        key={`${dw.title}-${idx}`}
                        className="p-3 rounded-lg bg-white dark:bg-[#18191d] border border-amber-500/25 flex flex-col gap-1.5"
                      >
                        <p className="text-xs font-semibold text-[#1b1c19] dark:text-white leading-relaxed">
                          {dw.warningMessage}
                        </p>
                        {dw.nextWeekSessions && dw.nextWeekSessions.length > 0 && (
                          <div className="flex flex-wrap gap-1.5 pt-0.5">
                            {dw.nextWeekSessions.map((ns, nIdx) => (
                              <span
                                key={nIdx}
                                className="px-2 py-0.5 rounded bg-[#2e4faa]/10 text-[#2e4faa] dark:text-[#7d9eff] text-[10px] font-mono font-semibold"
                              >
                                {ns.dayId.toUpperCase()} ({ns.dateKey}) {ns.time}–{ns.endTime}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Unplaced Activities Warning + 3 Closest Alternatives */}
              {unplacedActivities.length > 0 && (
                <div className="p-4 rounded-xl bg-amber-500/10 border border-amber-500/30 flex flex-col gap-3">
                  <div className="flex items-start gap-2.5">
                    <span className="material-symbols-outlined text-[20px] text-amber-600 dark:text-amber-400 shrink-0 mt-0.5">
                      warning
                    </span>
                    <div className="flex flex-col gap-0.5">
                      <span className="text-xs font-bold text-amber-900 dark:text-amber-200">
                        {unplacedActivities.length === 1
                          ? '1 activity could not fit in free slots'
                          : `${unplacedActivities.length} activities could not fit in free slots`}
                      </span>
                      <span className="text-[11px] text-amber-800 dark:text-amber-300">
                        Pick one of the closest available slots below to place it without overlapping locked activities.
                      </span>
                    </div>
                  </div>

                  <div className="flex flex-col gap-2.5">
                    {unplacedActivities.map((uItem, uIdx) => (
                      <div
                        key={`${uItem.title}-${uIdx}`}
                        className="p-3 rounded-lg bg-white dark:bg-[#18191d] border border-amber-500/20 flex flex-col gap-2"
                      >
                        <div className="flex flex-col gap-0.5">
                          <span className="text-xs font-bold text-[#1b1c19] dark:text-white">
                            {uItem.title}
                          </span>
                          {uItem.reason && (
                            <span className="text-[11px] text-[#444748] dark:text-[#a1a1aa]">
                              {uItem.reason}
                            </span>
                          )}
                        </div>
                        {uItem.alternatives && uItem.alternatives.length > 0 ? (
                          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                            {uItem.alternatives.slice(0, 3).map((alt, aIdx) => (
                              <button
                                key={`${alt.dayId}-${alt.time}-${aIdx}`}
                                type="button"
                                onClick={() => handleSelectUnplacedAlternative(uIdx, alt)}
                                className="min-h-[44px] px-3 py-2 rounded-lg bg-[#2e4faa]/10 hover:bg-[#2e4faa] text-[#2e4faa] dark:text-[#7d9eff] hover:text-white border border-[#2e4faa]/25 text-xs font-semibold transition-colors cursor-pointer flex items-center justify-center text-center"
                              >
                                {alt.label || `${alt.dayId.toUpperCase()} ${alt.time} – ${alt.endTime}`}
                              </button>
                            ))}
                          </div>
                        ) : (
                          <span className="text-[11px] italic text-[#747878] dark:text-[#a1a1aa]">
                            No open slots remaining this week.
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* WEEKLY PLAN VISUAL MOCKUP */}
              {(() => {
                const currentWeekDateSet = new Set(currentRealWeekDays.map((d) => d.dateKey));
                const nextWeekDateSet = new Set(nextRealWeekDays.map((d) => d.dateKey));
                const thisWeekCount = proposedActivities.filter(
                  (a) => !a.dateKey || currentWeekDateSet.has(a.dateKey)
                ).length;
                const nextWeekCount = proposedActivities.filter((a) =>
                  Boolean(a.dateKey && nextWeekDateSet.has(a.dateKey))
                ).length;
                const displayedWeekDays =
                  reviewWeekTab === 'next-week' ? nextRealWeekDays : currentRealWeekDays;
                const displayedExisting =
                  reviewWeekTab === 'next-week'
                    ? expandedNextWeekExisting
                    : expandedCurrentWeekExisting;

                return (
                  <div className="flex flex-col gap-2">
                    <div className="flex items-center justify-between flex-wrap gap-2">
                      <span className="text-xs font-semibold text-[#1b1c19] dark:text-white flex items-center gap-1.5">
                        <span className="material-symbols-outlined text-[16px] text-[#2e4faa]">calendar_view_week</span>
                        Weekly Plan Mockup ({reviewWeekTab === 'next-week' ? 'Next Week' : 'This Week'})
                      </span>
                      <div className="flex items-center gap-2">
                        <div className="flex items-center gap-1 p-0.5 rounded-lg bg-black/[0.04] dark:bg-white/[0.06]">
                          <button
                            type="button"
                            onClick={() => setReviewWeekTab('this-week')}
                            className={`px-2 py-1 rounded-md text-[10px] font-semibold transition-all ${
                              reviewWeekTab === 'this-week'
                                ? 'bg-white dark:bg-[#18191d] text-[#1b1c19] dark:text-white shadow-2xs'
                                : 'text-[#444748] dark:text-[#a1a1aa]'
                            }`}
                          >
                            This Week ({thisWeekCount})
                          </button>
                          <button
                            type="button"
                            onClick={() => setReviewWeekTab('next-week')}
                            className={`px-2 py-1 rounded-md text-[10px] font-semibold transition-all ${
                              reviewWeekTab === 'next-week'
                                ? 'bg-white dark:bg-[#18191d] text-[#1b1c19] dark:text-white shadow-2xs'
                                : 'text-[#444748] dark:text-[#a1a1aa]'
                            }`}
                          >
                            Next Week ({nextWeekCount})
                          </button>
                        </div>
                        <span className="text-[11px] text-[#747878] dark:text-[#a1a1aa]">
                          {proposedActivities.length} total arranged
                        </span>
                      </div>
                    </div>

                    <div className="p-3 bg-[#f5f3ee]/80 dark:bg-[#202126]/80 rounded-xl border border-black/[0.05] dark:border-white/[0.06] overflow-x-auto">
                      <div className="grid grid-cols-7 gap-2 min-w-[620px]">
                        {displayedWeekDays.map((day) => {
                          const isPast = day.dateKey < realTodayDateKey;
                          const isToday = day.dateKey === realTodayDateKey;

                          const dayProposed = proposedActivities.filter((a) =>
                            a.dateKey ? a.dateKey === day.dateKey : a.dayId === day.dayId
                          );
                          const dayExisting = displayedExisting.filter(
                            (a) => a.dateKey === day.dateKey
                          );

                      return (
                        <div
                          key={day.dayId}
                          className={`flex flex-col gap-1.5 rounded-lg p-2 border min-h-[140px] transition-all ${
                            isToday
                              ? 'bg-white dark:bg-[#18191d] border-[#2e4faa]/40 ring-1 ring-[#2e4faa]/20 shadow-xs'
                              : isPast
                              ? 'bg-[#f0eee9]/60 dark:bg-[#1a1b20]/60 border-black/[0.04] dark:border-white/[0.04]'
                              : 'bg-white dark:bg-[#18191d] border-black/[0.04] dark:border-white/[0.05]'
                          }`}
                        >
                          <div className="flex items-center justify-between pb-1 border-b border-black/[0.04] dark:border-white/[0.05]">
                            <div className="flex items-center gap-1">
                              <span className="text-[10px] font-bold uppercase tracking-wider text-[#1b1c19] dark:text-white">
                                {day.shortName}
                              </span>
                              {isToday && (
                                <span className="text-[7px] px-1 py-0.2 rounded bg-[#2e4faa] text-white font-bold">
                                  Today
                                </span>
                              )}
                              {isPast && (
                                <span className="text-[7px] px-1 py-0.2 rounded bg-black/[0.06] dark:bg-white/[0.08] text-[#747878] dark:text-[#a1a1aa] font-semibold">
                                  Past
                                </span>
                              )}
                            </div>
                            <span className="text-[9px] font-mono text-[#747878] dark:text-[#a1a1aa]">
                              {day.dayNumber}
                            </span>
                          </div>

                          <div className="flex flex-col gap-1 flex-1">
                            {/* Existing activities clearly styled with their real colors */}
                            {dayExisting.map((act, exIdx) => (
                              <div
                                key={`${act.id}-${exIdx}`}
                                className="px-1.5 py-1 rounded text-[9px] font-medium text-[#1b1c19] dark:text-white flex flex-col gap-0.5 border-l-2 bg-black/[0.03] dark:bg-white/[0.04] shadow-2xs"
                                style={{ borderLeftColor: act.color || getTaskColor(act.title) }}
                                title={`Existing: ${act.title} (${act.time} - ${act.endTime || ''})`}
                              >
                                <div className="flex items-center justify-between gap-1">
                                  <span className="font-semibold truncate flex items-center gap-0.5">
                                    {act.locked && (
                                      <span className="material-symbols-outlined text-[9px] text-[#2e4faa] dark:text-[#7d9eff] shrink-0">
                                        lock
                                      </span>
                                    )}
                                    <span className="truncate">{act.title}</span>
                                  </span>
                                  <span className="text-[7px] uppercase px-1 rounded bg-black/[0.06] dark:bg-white/[0.08] text-[#747878] dark:text-[#a1a1aa] shrink-0 font-bold">
                                    {act.locked ? 'Locked' : 'Existing'}
                                  </span>
                                </div>
                                <span className="font-mono text-[8px] text-[#747878] dark:text-[#a1a1aa]">
                                  {act.time}{act.endTime ? `–${act.endTime}` : ''}
                                </span>
                              </div>
                            ))}

                            {/* Proposed vibrant activity badges */}
                            {dayProposed.map((act, idx) => (
                              <div
                                key={idx}
                                className="px-1.5 py-1 rounded text-[9px] font-semibold text-[#1b1c19] dark:text-white flex flex-col gap-0.5 border-l-2 shadow-2xs"
                                style={{
                                  borderLeftColor: getTaskColor(act.title),
                                  backgroundColor: `${getTaskColor(act.title)}18`,
                                }}
                                title={`${act.title} (${act.time} - ${act.endTime})`}
                              >
                                <div className="flex items-center justify-between gap-1">
                                  <span className="font-bold truncate">{act.title}</span>
                                  <span className="text-[7px] uppercase px-1 rounded bg-[#2e4faa] text-white shrink-0 font-bold">
                                    New AI
                                  </span>
                                </div>
                                <span className="font-mono text-[8px] opacity-75">
                                  {act.time}–{act.endTime}
                                </span>
                              </div>
                            ))}

                            {dayProposed.length === 0 && dayExisting.length === 0 && (
                              <span className="text-[8px] text-[#a1a1aa] dark:text-[#52525b] italic text-center py-4">
                                {isPast ? 'No activities' : 'Free'}
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                      </div>
                    </div>
                  </div>
                );
              })()}

              {/* View Switcher: Complete 7-Day Week vs Grouped by Activity */}
              <div className="flex flex-col gap-3">
                <div className="flex items-center justify-between flex-wrap gap-2 pt-2 border-t border-black/[0.05] dark:border-white/[0.06]">
                  <div className="flex items-center gap-1 p-1 bg-black/[0.04] dark:bg-white/[0.05] rounded-xl">
                    <button
                      type="button"
                      onClick={() => setReviewViewMode('full-week')}
                      className={`px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-all ${
                        reviewViewMode === 'full-week'
                          ? 'bg-white dark:bg-[#18191d] text-[#1b1c19] dark:text-white shadow-xs'
                          : 'text-[#444748] dark:text-[#a1a1aa] hover:text-[#1b1c19] dark:hover:text-white'
                      }`}
                    >
                      <span className="material-symbols-outlined text-[15px]">calendar_view_week</span>
                      <span>Complete 7-Day Week Breakdown</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setReviewViewMode('by-group')}
                      className={`px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-all ${
                        reviewViewMode === 'by-group'
                          ? 'bg-white dark:bg-[#18191d] text-[#1b1c19] dark:text-white shadow-xs'
                          : 'text-[#444748] dark:text-[#a1a1aa] hover:text-[#1b1c19] dark:hover:text-white'
                      }`}
                    >
                      <span className="material-symbols-outlined text-[15px]">category</span>
                      <span>By Activity Group ({groupedProposedActivities.length})</span>
                    </button>
                  </div>

                  <button
                    type="button"
                    onClick={handleDiscardAllProposed}
                    className="text-xs text-red-500 hover:text-red-600 font-semibold hover:underline flex items-center gap-1"
                  >
                    <span className="material-symbols-outlined text-[14px]">delete_sweep</span>
                    <span>Remove All Proposed</span>
                  </button>
                </div>

                {/* VIEW 1: COMPLETE 7-DAY WEEK BREAKDOWN (Shows Mon to Sun so user knows exactly what each day looks like) */}
                {reviewViewMode === 'full-week' && (
                  <div className="flex flex-col gap-2.5">
                    <div className="p-3 rounded-xl bg-[#2e4faa]/5 dark:bg-[#2e4faa]/10 border border-[#2e4faa]/15 text-xs text-[#2e4faa] dark:text-[#7d9eff] flex items-center justify-between">
                      <span className="flex items-center gap-1.5">
                        <span className="material-symbols-outlined text-[16px]">info</span>
                        <span>Complete view of all 7 days: earlier days show existing activities; days from today onward include new AI sessions.</span>
                      </span>
                    </div>

                    <div className="flex flex-col gap-2">
                      {(reviewWeekTab === 'next-week' ? nextRealWeekDays : currentRealWeekDays).map((day) => {
                        const isPast = day.dateKey < realTodayDateKey;
                        const isToday = day.dateKey === realTodayDateKey;
                        const activeExisting =
                          reviewWeekTab === 'next-week'
                            ? expandedNextWeekExisting
                            : expandedCurrentWeekExisting;

                        const dayExisting = activeExisting.filter((a) => a.dateKey === day.dateKey);
                        const dayProposed = proposedActivities.filter((a) =>
                          a.dateKey ? a.dateKey === day.dateKey : a.dayId === day.dayId
                        );

                        // Combine and sort chronologically by time
                        const combined = [
                          ...dayExisting.map((a) => ({ ...a, isProposed: false })),
                          ...dayProposed.map((a, pIdx) => ({ ...a, isProposed: true, pIndex: pIdx })),
                        ].sort((a, b) => {
                          const aTime = a.time || '00:00';
                          const bTime = b.time || '00:00';
                          return aTime.localeCompare(bTime);
                        });

                        return (
                          <div
                            key={day.dayId}
                            className={`p-3.5 rounded-xl border transition-all ${
                              isToday
                                ? 'bg-[#2e4faa]/5 dark:bg-[#2e4faa]/10 border-[#2e4faa]/30 shadow-xs'
                                : isPast
                                ? 'bg-[#fbf9f4]/60 dark:bg-[#1a1b20]/60 border-black/[0.04] dark:border-white/[0.05]'
                                : 'bg-white dark:bg-[#18191d] border-black/[0.05] dark:border-white/[0.06] shadow-xs'
                            }`}
                          >
                            <div className="flex items-center justify-between pb-2 mb-2 border-b border-black/[0.04] dark:border-white/[0.05]">
                              <div className="flex items-center gap-2">
                                <span className="font-headline font-semibold text-xs sm:text-sm text-[#1b1c19] dark:text-white">
                                  {day.dayName}, {day.monthName} {day.dayNumber}
                                </span>
                                {isToday && (
                                  <span className="px-2 py-0.5 rounded-md bg-[#2e4faa] text-white text-[10px] font-bold">
                                    TODAY
                                  </span>
                                )}
                                {isPast && (
                                  <span className="px-2 py-0.5 rounded-md bg-black/[0.05] dark:bg-white/[0.06] text-[#747878] dark:text-[#a1a1aa] text-[10px] font-semibold">
                                    Past / Unchanged
                                  </span>
                                )}
                                {!isToday && !isPast && (
                                  <span className="px-2 py-0.5 rounded-md bg-[#006b5e]/15 text-[#006b5e] dark:text-[#8df1de] text-[10px] font-semibold">
                                    Scheduled
                                  </span>
                                )}
                              </div>
                              <span className="text-[11px] text-[#747878] dark:text-[#a1a1aa] font-mono">
                                {combined.length} {combined.length === 1 ? 'activity' : 'activities'}
                              </span>
                            </div>

                            {combined.length === 0 ? (
                              <p className="text-xs text-[#a1a1aa] dark:text-[#52525b] italic py-1">
                                {isPast ? 'No activities were scheduled on this day' : 'Free day — no activities scheduled'}
                              </p>
                            ) : (
                              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                                {combined.map((item: any, i: number) => {
                                  const color = item.color || getTaskColor(item.title);
                                  return (
                                    <div
                                      key={i}
                                      className={`p-2.5 rounded-lg flex items-center justify-between gap-2 border text-xs ${
                                        item.isProposed
                                          ? 'bg-white dark:bg-[#202126] border-[#2e4faa]/30 shadow-2xs'
                                          : 'bg-[#f5f3ee]/60 dark:bg-[#22242a]/60 border-black/[0.04] dark:border-white/[0.05]'
                                      }`}
                                    >
                                      <div className="flex items-center gap-2 min-w-0">
                                        <span
                                          className="w-2.5 h-2.5 rounded-full shrink-0"
                                          style={{ backgroundColor: color }}
                                        />
                                        <div className="flex flex-col min-w-0">
                                          <div className="flex items-center gap-1.5 min-w-0">
                                            <span className="font-semibold text-[#1b1c19] dark:text-white truncate">
                                              {item.title}
                                            </span>
                                            {item.isProposed ? (
                                              <span className="px-1.5 py-0.2 rounded text-[8px] font-bold bg-[#2e4faa]/15 text-[#2e4faa] dark:text-[#7d9eff] uppercase tracking-wider shrink-0">
                                                New AI
                                              </span>
                                            ) : (
                                              <span className="px-1.5 py-0.2 rounded text-[8px] font-semibold bg-black/[0.05] dark:bg-white/[0.06] text-[#747878] dark:text-[#a1a1aa] uppercase tracking-wider shrink-0">
                                                Existing
                                              </span>
                                            )}
                                          </div>
                                          <span className="text-[10px] font-mono text-[#747878] dark:text-[#a1a1aa]">
                                            {item.time} – {item.endTime || 'end'} {item.duration ? `(${item.duration})` : ''}
                                          </span>
                                        </div>
                                      </div>

                                      {item.isProposed && (
                                        <button
                                          type="button"
                                          onClick={() => {
                                            const matchIdx = proposedActivities.findIndex(
                                              (p) =>
                                                (p.dateKey || '') === (item.dateKey || '') &&
                                                p.dayId === item.dayId &&
                                                p.time === item.time &&
                                                p.title === item.title
                                            );
                                            if (matchIdx !== -1) {
                                              handleRemoveProposedSession(matchIdx);
                                            }
                                          }}
                                          className="w-5 h-5 rounded flex items-center justify-center text-red-500 hover:bg-red-500/10 text-xs shrink-0"
                                          title="Remove this proposed session"
                                        >
                                          ✕
                                        </button>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* VIEW 2: GROUPED BY ACTIVITY ACCORDION */}
                {reviewViewMode === 'by-group' && (
                  <div className="flex flex-col gap-2">
                    {groupedProposedActivities.map((group) => {
                      const isExpanded = !!expandedActivities[group.key];

                      return (
                        <div
                          key={group.key}
                          className="rounded-xl border border-black/[0.06] dark:border-white/[0.08] bg-[#fbf9f4] dark:bg-[#1f2025] overflow-hidden transition-all shadow-xs"
                        >
                          {/* Header card button */}
                          <button
                            type="button"
                            onClick={() => toggleActivityExpand(group.key)}
                            className="w-full p-3.5 flex items-center justify-between text-left hover:bg-black/[0.02] dark:hover:bg-white/[0.02] transition-colors"
                          >
                            <div className="flex items-center gap-3">
                              <span
                                className="w-3 h-3 rounded-full shrink-0 shadow-2xs"
                                style={{ backgroundColor: group.color }}
                              />
                              <div className="flex flex-col">
                                <span className="font-headline font-semibold text-xs sm:text-sm text-[#1b1c19] dark:text-white">
                                  {group.title}
                                </span>
                                <span className="text-[11px] text-[#747878] dark:text-[#a1a1aa]">
                                  {group.count} {group.count === 1 ? 'session' : 'sessions'} scheduled across the week
                                </span>
                              </div>
                            </div>

                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleRemoveProposedGroup(group.key);
                                }}
                                className="text-xs text-red-500 hover:text-red-600 font-semibold px-2 py-1 rounded hover:bg-red-500/10 transition-colors"
                                title="Remove all sessions of this activity"
                              >
                                Remove
                              </button>
                              <span className="px-2 py-0.5 rounded-full bg-black/[0.04] dark:bg-white/[0.06] text-[10px] font-mono text-[#444748] dark:text-[#a1a1aa]">
                                {isExpanded ? 'Hide schedule' : 'View schedule'}
                              </span>
                              <span
                                className={`material-symbols-outlined text-[20px] text-[#747878] transition-transform duration-200 ${
                                  isExpanded ? 'rotate-180' : ''
                                }`}
                              >
                                keyboard_arrow_down
                              </span>
                            </div>
                          </button>

                          {/* Collapsible Dropdown Menu with Scheduled Dates & Times */}
                          {isExpanded && (
                            <div className="p-3 pt-0 border-t border-black/[0.04] dark:border-white/[0.05] bg-white dark:bg-[#18191d] flex flex-col gap-2 animate-fadeIn">
                              <div className="text-[10px] font-semibold uppercase tracking-wider text-[#747878] dark:text-[#a1a1aa] pt-2 px-1">
                                Scheduled Dates & Times:
                              </div>
                              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                                {group.items.map((session, sIdx) => {
                                  const matchedDay = [...currentRealWeekDays, ...nextRealWeekDays].find((d) =>
                                    session.dateKey ? d.dateKey === session.dateKey : d.dayId === session.dayId
                                  );
                                  const dayStr = matchedDay ? matchedDay.fullDateStr : session.dayId.toUpperCase();

                                  return (
                                    <div
                                      key={sIdx}
                                      className="p-2.5 rounded-lg bg-[#fbf9f4] dark:bg-[#202126] border border-black/[0.04] dark:border-white/[0.05] flex items-center justify-between text-xs"
                                    >
                                      <div className="flex flex-col gap-0.5">
                                        <span className="font-semibold text-[#1b1c19] dark:text-white">
                                          {dayStr}
                                        </span>
                                        <span className="text-[11px] font-mono text-[#747878] dark:text-[#a1a1aa]">
                                          {session.time} – {session.endTime}
                                        </span>
                                      </div>
                                      <div className="flex items-center gap-2">
                                        <span className="px-2 py-0.5 rounded bg-black/[0.04] dark:bg-white/[0.06] text-[10px] font-mono text-[#444748] dark:text-[#d1d5db]">
                                          {session.duration}
                                        </span>
                                        <button
                                          type="button"
                                          onClick={() => {
                                            const actualIdx = proposedActivities.findIndex((p) => p === session);
                                            if (actualIdx !== -1) handleRemoveProposedSession(actualIdx);
                                          }}
                                          className="p-1 text-red-500 hover:bg-red-500/10 rounded transition-colors"
                                          title="Remove this session"
                                        >
                                          <span className="material-symbols-outlined text-[15px]">delete</span>
                                        </button>
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* USER REFINEMENT / REQUESTED CHANGES BOX */}
              <div className="p-4 rounded-xl bg-[#f5f3ee]/60 dark:bg-[#202126]/60 border border-black/[0.05] dark:border-white/[0.06] flex flex-col gap-2.5">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-semibold text-[#1b1c19] dark:text-white flex items-center gap-1.5">
                    <span className="material-symbols-outlined text-[16px] text-[#2e4faa]">edit_note</span>
                    Want to make changes to this plan?
                  </label>
                  <span className="text-[10px] text-[#747878] dark:text-[#a1a1aa]">
                    AI will adjust the schedule
                  </span>
                </div>
                <div className="flex flex-col sm:flex-row gap-2">
                  <textarea
                    value={refinementText}
                    onChange={(e) => setRefinementText(e.target.value)}
                    placeholder="e.g., Space gym workouts on Mon/Wed/Fri, move guitar to 19:00, make study session 45m..."
                    rows={2}
                    className="flex-1 bg-white dark:bg-[#18191d] p-2.5 rounded-lg text-xs text-[#1b1c19] dark:text-white border border-black/[0.05] dark:border-white/[0.06] focus:outline-none resize-none leading-relaxed"
                  />
                  <button
                    type="button"
                    disabled={!refinementText.trim() || isRefining}
                    onClick={handleRefineSchedule}
                    className="px-4 py-2 rounded-lg bg-[#2e4faa] hover:bg-[#25418f] text-white font-headline font-semibold text-xs disabled:opacity-40 disabled:cursor-not-allowed transition-all shrink-0 self-end sm:self-stretch flex items-center justify-center gap-1.5 shadow-xs"
                  >
                    {isRefining ? (
                      <>
                        <span className="inline-block w-3 h-3 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                        <span>Refining...</span>
                      </>
                    ) : (
                      <>
                        <span className="material-symbols-outlined text-[15px]">auto_awesome</span>
                        <span>Refine Plan</span>
                      </>
                    )}
                  </button>
                </div>
              </div>
            </div>
          )}

          {errorMsg && (
            <div className="p-3 rounded-xl bg-red-500/10 text-red-600 dark:text-red-400 text-xs">
              {errorMsg}
            </div>
          )}
        </div>

        {/* Modal Footer Controls */}
        <div className="p-4 sm:p-6 pt-3 border-t border-black/[0.05] dark:border-white/[0.06] flex items-center justify-between bg-[#fbf9f4] dark:bg-[#151619]">
          {step === 'input' && (
            <>
              <span className="text-xs text-[#747878] dark:text-[#a1a1aa]">
                {activities.length} {activities.length === 1 ? 'activity' : 'activities'} added
              </span>
              <button
                type="button"
                disabled={activities.length === 0}
                onClick={() => setStep('configure')}
                className="px-5 py-2.5 rounded-xl bg-[#2e4faa] hover:bg-[#25418f] text-white font-headline font-semibold text-xs hover:opacity-95 active:scale-95 transition-all shadow-xs disabled:opacity-40 disabled:cursor-not-allowed flex items-center gap-1.5"
              >
                <span>Set Preferences</span>
                <span>→</span>
              </button>
            </>
          )}

          {step === 'configure' && (
            <>
              <button
                type="button"
                onClick={() => setStep('input')}
                className="px-4 py-2 text-xs font-semibold text-[#444748] dark:text-[#a1a1aa] hover:text-[#1b1c19] dark:hover:text-white"
              >
                ← Back
              </button>

              <div className="flex items-center gap-3">
                {hasZeroTimeError && (
                  <span className="text-xs font-semibold text-red-600 dark:text-red-400 flex items-center gap-1.5 animate-fadeIn">
                    <span className="material-symbols-outlined text-[16px]">error</span>
                    <span>Activity time can not be set to 0</span>
                  </span>
                )}
                <button
                  type="button"
                  disabled={isLoading || hasZeroTimeError}
                  onClick={handleRunAiScheduling}
                  className={`px-5 py-2.5 rounded-xl font-headline font-semibold text-xs transition-all shadow-xs flex items-center gap-2 ${
                    hasZeroTimeError
                      ? 'bg-neutral-300 dark:bg-neutral-700 text-neutral-500 cursor-not-allowed opacity-60'
                      : 'bg-[#2e4faa] hover:bg-[#25418f] text-white hover:opacity-95 active:scale-95 cursor-pointer'
                  }`}
                  title={hasZeroTimeError ? 'Fix 0-minute activity durations before proceeding' : 'Arrange with AI'}
                >
                  {isLoading ? (
                    <>
                      <span className="inline-block w-3.5 h-3.5 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                      <span>AI Arranging Schedule...</span>
                    </>
                  ) : (
                    <>
                      <span className="material-symbols-outlined text-[16px]">auto_awesome</span>
                      <span>Arrange with AI</span>
                    </>
                  )}
                </button>
              </div>
            </>
          )}

          {step === 'review' && (
            <>
              <button
                type="button"
                onClick={() => setStep('configure')}
                className="px-4 py-2 text-xs font-semibold text-[#444748] dark:text-[#a1a1aa] hover:text-[#1b1c19] dark:hover:text-white"
              >
                ← Adjust Settings
              </button>
              <button
                type="button"
                disabled={proposedActivities.length === 0}
                onClick={handleAcceptSchedule}
                className="px-5 py-2.5 rounded-xl bg-[#1b1c19] dark:bg-white text-white dark:text-[#1b1c19] font-headline font-semibold text-xs hover:opacity-90 active:scale-95 transition-all shadow-xs flex items-center gap-1.5 disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <span className="material-symbols-outlined text-[16px]">check</span>
                <span>Confirm & Add All to Schedule</span>
              </button>
            </>
          )}
        </div>
      </div>

      <RuleConfirmationModal
        isOpen={Boolean(pendingRuleBundle)}
        rules={pendingRuleBundle?.rules || []}
        unclearQuestions={pendingRuleBundle?.unclearQuestions || []}
        confirmLabel={
          pendingRuleBundle?.mode === 'refine'
            ? 'Confirm Rules & Refine'
            : 'Confirm Rules & Arrange'
        }
        isSubmitting={isLoading || isRefining}
        onConfirm={handleConfirmPendingRules}
        onCancel={() => setPendingRuleBundle(null)}
      />
    </div>
  );
};
