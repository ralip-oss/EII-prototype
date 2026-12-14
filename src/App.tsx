import React, { useState, useEffect, useMemo, useRef } from 'react';
import { onAuthStateChanged, User } from 'firebase/auth';
import {
  collection,
  query,
  where,
  onSnapshot,
  doc,
  setDoc,
  deleteDoc,
  writeBatch,
} from 'firebase/firestore';
import { Task, DayId, HabitStick } from './types';
import { INITIAL_HABIT_STICKS } from './data/initialData';
import {
  BASE_TODAY,
  getTodayDayId,
  getWeekDays,
  formatWeekRange,
  getTaskColor,
  addDaysToDateKey,
  getDayIdFromDateKey,
  buildCalendarDayFromDateKey,
  findOverlappingTasks,
  expandTasksForDays,
  getTaskIntervalMinutes,
  doTimeIntervalsOverlap,
  stripRuntimeTaskFields,
  durationToMinutes,
  minutesToTime,
  timeToMinutes,
} from './utils/dateUtils';
import {
  auth,
  db,
  signInWithGoogle,
  logOut,
  OperationType,
  handleFirestoreError,
} from './firebase/config';
import { Header } from './components/Header';
import { WeekOverview } from './components/WeekOverview';
import { DayDetail } from './components/DayDetail';
import { WeeklyReview } from './components/WeeklyReview';
import { AddTaskModal } from './components/AddTaskModal';
import { AiBatchScheduleModal } from './components/AiBatchScheduleModal';
import { UploadScheduleModal } from './components/UploadScheduleModal';
import { HabitSticksModal } from './components/HabitSticksModal';
import { ZenFocusTimer } from './components/ZenFocusTimer';
import { SettingsModal } from './components/SettingsModal';
import { RecurringActionModal } from './components/RecurringActionModal';
import { OverlapDialog, OverlapResolutionPayload } from './components/OverlapDialog';
import { RuleConfirmationModal } from './components/RuleConfirmationModal';
import {
  RecalculateWeekModal,
  RecalculateApplyPayload,
} from './components/RecalculateWeekModal';
import { zenAudio } from './utils/audio';
import {
  UnclearInstructionItem,
  UserRuleSpec,
  extractUserRulesDeterministic,
  validateZeroRuleViolations,
} from './utils/userRules';
import { Footer } from './components/Footer';

interface PendingRecurringPrompt {
  actionType: 'edit' | 'delete';
  originalTask: Task;
  updatedTask?: Task;
  occurrenceDateKey: string;
  ruleSummary?: string;
}

interface PendingOverlapTransaction {
  newTask: Task;
  existingMutations: Task[];
  deleteIds: string[];
  ignoredIds: string[];
  hadConflict: boolean;
  lastResolutionSummary?: string;
  ruleSummary?: string;
}

interface PendingSingleClarification {
  mode: 'add' | 'edit';
  task: Task;
  unclearQuestions: UnclearInstructionItem[];
}

function sanitizeId(id: string): string {
  const cleaned = id.replace(/[^a-zA-Z0-9_-]/g, '-');
  return (cleaned || `id-${Date.now()}`).slice(0, 128);
}

function sanitizeTaskForFirestore(task: Task, userId: string): Record<string, any> {
  const base = stripRuntimeTaskFields(task);
  const payload: Record<string, any> = {
    id: sanitizeId(base.id),
    userId,
    title: (base.title || 'Untitled Activity').trim().slice(0, 200),
    dayId: base.dayId || 'mon',
    time: (base.time || '09:00').slice(0, 10),
    completed: Boolean(base.completed),
    status: base.status || 'todo',
  };

  if (base.dateKey) payload.dateKey = String(base.dateKey).slice(0, 30);
  if (base.endTime) payload.endTime = String(base.endTime).slice(0, 10);
  if (base.duration) payload.duration = String(base.duration).slice(0, 20);
  if (base.category) payload.category = String(base.category).slice(0, 50);
  if (base.color) payload.color = String(base.color).slice(0, 30);
  if (base.locked !== undefined) payload.locked = Boolean(base.locked);
  if (base.repeat) payload.repeat = base.repeat;
  if (base.notes) payload.notes = String(base.notes).slice(0, 1000);
  if (base.quietReminder !== undefined) payload.quietReminder = Boolean(base.quietReminder);
  if (base.isBatchAi !== undefined) payload.isBatchAi = Boolean(base.isBatchAi);
  if (base.isUploadedSchedule !== undefined) {
    payload.isUploadedSchedule = Boolean(base.isUploadedSchedule);
  }
  if (base.recurrenceEndDate) {
    payload.recurrenceEndDate = String(base.recurrenceEndDate).slice(0, 30);
  }
  if (Array.isArray(base.completedDates) && base.completedDates.length > 0) {
    payload.completedDates = base.completedDates.slice(0, 400).map((d) => String(d).slice(0, 30));
  }
  if (Array.isArray(base.excludedDates) && base.excludedDates.length > 0) {
    payload.excludedDates = base.excludedDates.slice(0, 400).map((d) => String(d).slice(0, 30));
  }
  if (Array.isArray(base.checklist)) payload.checklist = base.checklist;
  if (base.location) payload.location = String(base.location).slice(0, 200);
  if (base.attendees !== undefined) payload.attendees = base.attendees;
  if (base.meetLink) payload.meetLink = String(base.meetLink).slice(0, 300);
  if (base.focusPlaylist) payload.focusPlaylist = String(base.focusPlaylist).slice(0, 200);
  if (base.isArchived !== undefined) payload.isArchived = Boolean(base.isArchived);

  return payload;
}

function sanitizeHabitForFirestore(habit: HabitStick, userId: string): Record<string, any> {
  const payload: Record<string, any> = {
    id: sanitizeId(habit.id),
    userId,
    title: (habit.title || 'Habit').trim().slice(0, 100),
    category: (habit.category || 'Daily').slice(0, 50),
    completedDays: habit.completedDays || {
      mon: false,
      tue: false,
      wed: false,
      thu: false,
      fri: false,
      sat: false,
      sun: false,
    },
  };
  if (habit.color) payload.color = String(habit.color).slice(0, 30);
  return payload;
}

function applyTransactionToTasks(baseTasks: Task[], tx: PendingOverlapTransaction): Task[] {
  const deleteSet = new Set(tx.deleteIds);
  const mutationMap = new Map(tx.existingMutations.map((m) => [m.id, m]));
  const result = baseTasks
    .filter((t) => !deleteSet.has(t.id))
    .map((t) => (mutationMap.has(t.id) ? mutationMap.get(t.id)! : t));

  // Add any newly created detached overrides in existingMutations
  tx.existingMutations.forEach((m) => {
    if (!baseTasks.some((t) => t.id === m.id) && !deleteSet.has(m.id)) {
      result.push(m);
    }
  });

  return result;
}

export default function App() {
  // Navigation View State
  const [currentView, setCurrentView] = useState<
    'week-overview' | 'day-detail' | 'weekly-review' | 'habits'
  >('week-overview');
  const [selectedDayId, setSelectedDayId] = useState<DayId>(getTodayDayId());

  // Modals
  const [isAddTaskOpen, setIsAddTaskOpen] = useState(false);
  const [addTaskDefaultDay, setAddTaskDefaultDay] = useState<DayId>(getTodayDayId());
  const [isAiBatchOpen, setIsAiBatchOpen] = useState(false);
  const [isRecalculateOpen, setIsRecalculateOpen] = useState(false);
  const [isUploadScheduleOpen, setIsUploadScheduleOpen] = useState(false);
  const [isFocusTimerOpen, setIsFocusTimerOpen] = useState(false);
  const [isHabitsModalOpen, setIsHabitsModalOpen] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);

  // Task 1 & Task 3 Interactive Prompts
  const [recurringPrompt, setRecurringPrompt] = useState<PendingRecurringPrompt | null>(null);
  const [pendingOverlapTx, setPendingOverlapTx] = useState<PendingOverlapTransaction | null>(null);
  const [pendingSingleClarification, setPendingSingleClarification] =
    useState<PendingSingleClarification | null>(null);
  const [statusBanner, setStatusBanner] = useState<string | null>(null);

  // Firebase Auth User
  const [user, setUser] = useState<User | null>(null);
  const migratedUidsRef = useRef<Set<string>>(new Set());

  // Theme State (Default to Light Canvas, fully toggleable)
  const [isDark, setIsDark] = useState<boolean>(() => {
    if (typeof window !== 'undefined') {
      const saved = localStorage.getItem('weekly_theme');
      if (saved) return saved === 'dark';
      return false;
    }
    return false;
  });

  // Week offset (0 = current week based on real today)
  const [weekOffset, setWeekOffset] = useState(0);

  // Real calendar days for the active week
  const weekDays = getWeekDays(BASE_TODAY, weekOffset);
  const weekRangeText = formatWeekRange(weekDays);

  // Activity & Habit State (loaded from localStorage for signed-out sessions, synced with Firestore when signed in)
  const [tasks, setTasks] = useState<Task[]>(() => {
    if (typeof window !== 'undefined') {
      const saved = localStorage.getItem('weekly_activities_v6');
      if (saved) {
        try {
          return JSON.parse(saved);
        } catch {
          // fallback
        }
      }
    }
    return [];
  });

  const [habitSticks, setHabitSticks] = useState<HabitStick[]>(() => {
    if (typeof window !== 'undefined') {
      const saved = localStorage.getItem('weekly_habits_v4');
      if (saved) {
        try {
          return JSON.parse(saved);
        } catch {
          // fallback
        }
      }
    }
    return [];
  });

  const [anchorIntention, setAnchorIntention] = useState<string>(() => {
    if (typeof window !== 'undefined') {
      const saved = localStorage.getItem('weekly_anchor_intention_v3');
      if (saved) return saved;
    }
    return 'Protect mid-morning hours for uninterrupted architectural decisions. Let Thursday research inform the sprint launch without rushing.';
  });

  // Keep a ref of latest local tasks/habits for optional first-sign-in cloud migration
  const localTasksRef = useRef<Task[]>(tasks);
  localTasksRef.current = tasks;
  const localHabitsRef = useRef<HabitStick[]>(habitSticks);
  localHabitsRef.current = habitSticks;

  // Auto-dismiss single-line status confirmation banner
  useEffect(() => {
    if (!statusBanner) return;
    const timer = setTimeout(() => setStatusBanner(null), 4500);
    return () => clearTimeout(timer);
  }, [statusBanner]);

  // Listen to Firebase Auth state
  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (firebaseUser) => {
      setUser(firebaseUser);
    });
    return () => unsub();
  }, []);

  // Real-time Firestore Listeners when signed in
  useEffect(() => {
    if (!user) return;

    const activitiesQuery = query(
      collection(db, 'activities'),
      where('userId', '==', user.uid)
    );
    const habitsQuery = query(
      collection(db, 'habits'),
      where('userId', '==', user.uid)
    );

    const unsubActivities = onSnapshot(
      activitiesQuery,
      async (snapshot) => {
        if (snapshot.empty && !migratedUidsRef.current.has(user.uid)) {
          migratedUidsRef.current.add(user.uid);
          const guestTasks = localTasksRef.current;
          if (guestTasks.length > 0) {
            try {
              const batch = writeBatch(db);
              guestTasks.forEach((gt) => {
                const docId = sanitizeId(gt.id);
                const payload = sanitizeTaskForFirestore({ ...gt, id: docId }, user.uid);
                batch.set(doc(db, 'activities', docId), payload);
              });
              await batch.commit();
              return;
            } catch (err) {
              handleFirestoreError(err, OperationType.WRITE, 'activities');
            }
          }
        }
        migratedUidsRef.current.add(user.uid);
        const cloudTasks = snapshot.docs.map((d) => d.data() as Task);
        setTasks(cloudTasks);
      },
      (error) => {
        handleFirestoreError(error, OperationType.LIST, 'activities');
      }
    );

    const unsubHabits = onSnapshot(
      habitsQuery,
      async (snapshot) => {
        if (snapshot.empty) {
          const guestHabits = localHabitsRef.current;
          if (guestHabits.length > 0) {
            try {
              const batch = writeBatch(db);
              guestHabits.forEach((gh) => {
                const docId = sanitizeId(gh.id);
                batch.set(doc(db, 'habits', docId), sanitizeHabitForFirestore({ ...gh, id: docId }, user.uid));
              });
              await batch.commit();
              return;
            } catch (err) {
              handleFirestoreError(err, OperationType.WRITE, 'habits');
            }
          }
        }
        const cloudHabits = snapshot.docs.map((d) => d.data() as HabitStick);
        setHabitSticks(cloudHabits);
      },
      (error) => {
        handleFirestoreError(error, OperationType.LIST, 'habits');
      }
    );

    return () => {
      unsubActivities();
      unsubHabits();
    };
  }, [user]);

  // Sync Theme with DOM
  useEffect(() => {
    if (isDark) {
      document.documentElement.classList.add('dark');
      localStorage.setItem('weekly_theme', 'dark');
    } else {
      document.documentElement.classList.remove('dark');
      localStorage.setItem('weekly_theme', 'light');
    }
  }, [isDark]);

  // Sync Activities to LocalStorage
  useEffect(() => {
    localStorage.setItem('weekly_activities_v6', JSON.stringify(tasks));
  }, [tasks]);

  // Sync Habit Sticks to LocalStorage
  useEffect(() => {
    localStorage.setItem('weekly_habits_v4', JSON.stringify(habitSticks));
  }, [habitSticks]);

  // Sync Anchor Intention
  useEffect(() => {
    localStorage.setItem('weekly_anchor_intention_v3', anchorIntention);
  }, [anchorIntention]);

  // Handle URL hash changes
  useEffect(() => {
    const handleHash = () => {
      const hash = window.location.hash.replace('#', '');
      if (hash === 'week-overview' || hash === 'day-detail' || hash === 'weekly-review') {
        setCurrentView(hash as typeof currentView);
      } else if (hash === 'add-task') {
        setIsAddTaskOpen(true);
      } else if (hash === 'habits') {
        setCurrentView('habits');
      }
    };

    window.addEventListener('hashchange', handleHash);
    handleHash();

    return () => window.removeEventListener('hashchange', handleHash);
  }, []);

  // Global Keyboard Shortcuts (Cmd+K / Ctrl+K for Add Task, Esc for Close)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setIsAddTaskOpen(true);
      }
      if (e.key === 'Escape') {
        setIsAddTaskOpen(false);
        setIsAiBatchOpen(false);
        setIsRecalculateOpen(false);
        setIsUploadScheduleOpen(false);
        setIsFocusTimerOpen(false);
        setIsHabitsModalOpen(false);
        setIsSettingsOpen(false);
        setRecurringPrompt(null);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  // Persistence helpers
  const persistActivityChanges = async (upserts: Task[], deleteIds: string[] = []) => {
    if (!user) return;
    try {
      const batch = writeBatch(db);
      upserts.forEach((t) => {
        const cleanId = sanitizeId(t.id);
        batch.set(doc(db, 'activities', cleanId), sanitizeTaskForFirestore({ ...t, id: cleanId }, user.uid));
      });
      deleteIds.forEach((id) => {
        batch.delete(doc(db, 'activities', sanitizeId(id)));
      });
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'activities');
    }
  };

  // Auth handlers
  const handleSignIn = async () => {
    try {
      await signInWithGoogle();
      setStatusBanner('Signed in with Google. Your schedule syncs across devices.');
    } catch {
      setStatusBanner('Sign-in was cancelled or could not be completed.');
    }
  };

  const handleSignOut = async () => {
    try {
      await logOut();
      setStatusBanner('Signed out.');
    } catch {
      setStatusBanner('Could not sign out right now.');
    }
  };

  // Active overlaps computation for Task 3 OverlapDialog
  const { activeProjectedTasks, activeOverlaps } = useMemo(() => {
    if (!pendingOverlapTx) {
      return { activeProjectedTasks: tasks, activeOverlaps: [] as Task[] };
    }
    const projected = applyTransactionToTasks(tasks, pendingOverlapTx);
    const baseDateKey =
      pendingOverlapTx.newTask.dateKey ||
      weekDays.find((d) => d.dayId === pendingOverlapTx.newTask.dayId)?.dateKey ||
      weekDays[0]?.dateKey;

    let foundOverlaps: Task[] = [];
    if (baseDateKey) {
      const targetDay = buildCalendarDayFromDateKey(baseDateKey);
      foundOverlaps = findOverlappingTasks(
        pendingOverlapTx.newTask,
        projected,
        targetDay,
        pendingOverlapTx.ignoredIds
      );

      // For recurring tasks, also check next 3 weeks in case a one-off future occurrence overlaps
      if (
        foundOverlaps.length === 0 &&
        pendingOverlapTx.newTask.repeat &&
        pendingOverlapTx.newTask.repeat !== 'once'
      ) {
        const anchorDayId = pendingOverlapTx.newTask.dayId;
        for (let w = 1; w <= 3; w++) {
          const checkDays = getWeekDays(BASE_TODAY, weekOffset + w);
          const checkDay = checkDays.find((d) => d.dayId === anchorDayId);
          if (checkDay && (!pendingOverlapTx.newTask.dateKey || checkDay.dateKey >= pendingOverlapTx.newTask.dateKey)) {
            const occ = findOverlappingTasks(
              pendingOverlapTx.newTask,
              projected,
              checkDay,
              pendingOverlapTx.ignoredIds
            );
            if (occ.length > 0) {
              foundOverlaps = occ;
              break;
            }
          }
        }
      }
    }

    return { activeProjectedTasks: projected, activeOverlaps: foundOverlaps };
  }, [pendingOverlapTx, tasks, weekDays, weekOffset]);

  // Finalize and commit a staged transaction cleanly
  const commitOverlapTransaction = (tx: PendingOverlapTransaction, message?: string) => {
    const projected = applyTransactionToTasks(tasks, tx);
    const cleanNewTask = stripRuntimeTaskFields(tx.newTask);
    const existsInProjected = projected.some((t) => t.id === cleanNewTask.id);
    const newNormTitle = cleanNewTask.title.trim().toLowerCase();

    const finalTasks = (
      existsInProjected
        ? projected.map((t) => (t.id === cleanNewTask.id ? cleanNewTask : t))
        : [...projected, cleanNewTask]
    ).map((t) => {
      if (t.id !== cleanNewTask.id && t.title.trim().toLowerCase() === newNormTitle && cleanNewTask.color) {
        return { ...t, color: cleanNewTask.color };
      }
      return t;
    });

    setTasks(finalTasks);
    setPendingOverlapTx(null);

    // Sync changed records to Firestore
    const changedToUpsert: Task[] = [cleanNewTask, ...tx.existingMutations];
    finalTasks.forEach((t) => {
      if (
        t.id !== cleanNewTask.id &&
        t.title.trim().toLowerCase() === newNormTitle &&
        cleanNewTask.color &&
        !changedToUpsert.some((u) => u.id === t.id)
      ) {
        changedToUpsert.push(t);
      }
    });
    persistActivityChanges(changedToUpsert, tx.deleteIds);

    if (tx.hadConflict) {
      setStatusBanner(
        message ||
          tx.lastResolutionSummary ||
          `Saved "${cleanNewTask.title}" (${cleanNewTask.time}${cleanNewTask.endTime ? `–${cleanNewTask.endTime}` : ''}).`
      );
    } else if (tx.ruleSummary) {
      setStatusBanner(tx.ruleSummary);
    }
  };

  // Start or commit a transaction checking Task 3 overlaps first
  const initiateSaveWithOverlapCheck = (
    candidateTask: Task,
    existingMutations: Task[] = [],
    deleteIds: string[] = [],
    ruleSummary?: string
  ) => {
    const cleanCandidate = stripRuntimeTaskFields(candidateTask);
    const tx: PendingOverlapTransaction = {
      newTask: cleanCandidate,
      existingMutations: existingMutations.map(stripRuntimeTaskFields),
      deleteIds,
      ignoredIds: [],
      hadConflict: false,
      ruleSummary,
    };

    const projected = applyTransactionToTasks(tasks, tx);
    const baseDateKey =
      cleanCandidate.dateKey ||
      weekDays.find((d) => d.dayId === cleanCandidate.dayId)?.dateKey ||
      weekDays[0]?.dateKey;

    let overlaps: Task[] = [];
    if (baseDateKey) {
      const targetDay = buildCalendarDayFromDateKey(baseDateKey);
      overlaps = findOverlappingTasks(cleanCandidate, projected, targetDay, []);
      if (overlaps.length === 0 && cleanCandidate.repeat && cleanCandidate.repeat !== 'once') {
        for (let w = 1; w <= 3; w++) {
          const checkDays = getWeekDays(BASE_TODAY, weekOffset + w);
          const checkDay = checkDays.find((d) => d.dayId === cleanCandidate.dayId);
          if (checkDay && (!cleanCandidate.dateKey || checkDay.dateKey >= cleanCandidate.dateKey)) {
            const occ = findOverlappingTasks(cleanCandidate, projected, checkDay, []);
            if (occ.length > 0) {
              overlaps = occ;
              break;
            }
          }
        }
      }
    }

    if (overlaps.length === 0) {
      commitOverlapTransaction(tx);
    } else {
      setPendingOverlapTx({ ...tx, hadConflict: true });
    }
  };

  // Handle user choice inside Task 3 OverlapDialog
  const handleResolveOverlap = (action: OverlapResolutionPayload) => {
    if (!pendingOverlapTx) return;

    if (action.type === 'cancel') {
      const cancelledTitle = pendingOverlapTx.newTask.title;
      setPendingOverlapTx(null);
      setStatusBanner(`Cancelled saving "${cancelledTitle}".`);
      return;
    }

    let nextTx: PendingOverlapTransaction = { ...pendingOverlapTx, hadConflict: true };
    const currentOverlap = action.targetExistingTask || activeOverlaps[0];

    if (action.type === 'keep-both' && currentOverlap) {
      nextTx = {
        ...nextTx,
        ignoredIds: Array.from(new Set([...nextTx.ignoredIds, currentOverlap.id])),
        lastResolutionSummary: `Kept both "${nextTx.newTask.title}" and "${currentOverlap.title}".`,
      };
    } else if (action.type === 'move-new' && action.newSlot) {
      const updatedNewTask: Task = {
        ...nextTx.newTask,
        dayId: action.newSlot.dayId,
        dateKey: action.newSlot.dateKey,
        time: action.newSlot.time,
        endTime: action.newSlot.endTime,
      };
      nextTx = {
        ...nextTx,
        newTask: updatedNewTask,
        ignoredIds: [],
        lastResolutionSummary: `Moved "${updatedNewTask.title}" to ${action.newSlot.dayId.toUpperCase()} ${action.newSlot.time}–${action.newSlot.endTime}.`,
      };
    } else if (action.type === 'move-existing' && action.newSlot && currentOverlap && !currentOverlap.locked) {
      const isRecurringExisting = Boolean(currentOverlap.repeat && currentOverlap.repeat !== 'once');
      const sourceTask =
        activeProjectedTasks.find((t) => t.id === currentOverlap.id) || currentOverlap;

      if (isRecurringExisting) {
        const occKey = currentOverlap.occurrenceDateKey || currentOverlap.dateKey;
        const excludedRule: Task = {
          ...stripRuntimeTaskFields(sourceTask),
          excludedDates: occKey
            ? Array.from(new Set([...(sourceTask.excludedDates || []), occKey]))
            : sourceTask.excludedDates,
        };
        const detachedMoved: Task = {
          ...stripRuntimeTaskFields(sourceTask),
          id: `task-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          repeat: 'once',
          excludedDates: undefined,
          recurrenceEndDate: undefined,
          completedDates: undefined,
          dayId: action.newSlot.dayId,
          dateKey: action.newSlot.dateKey,
          time: action.newSlot.time,
          endTime: action.newSlot.endTime,
        };
        const filteredMutations = nextTx.existingMutations.filter((m) => m.id !== sourceTask.id);
        nextTx = {
          ...nextTx,
          existingMutations: [...filteredMutations, excludedRule, detachedMoved],
          lastResolutionSummary: `Moved "${currentOverlap.title}" to ${action.newSlot.dayId.toUpperCase()} ${action.newSlot.time}–${action.newSlot.endTime} and saved "${nextTx.newTask.title}".`,
        };
      } else {
        const movedExisting: Task = {
          ...stripRuntimeTaskFields(sourceTask),
          dayId: action.newSlot.dayId,
          dateKey: action.newSlot.dateKey,
          time: action.newSlot.time,
          endTime: action.newSlot.endTime,
        };
        const filteredMutations = nextTx.existingMutations.filter((m) => m.id !== sourceTask.id);
        nextTx = {
          ...nextTx,
          existingMutations: [...filteredMutations, movedExisting],
          lastResolutionSummary: `Moved "${currentOverlap.title}" to ${action.newSlot.dayId.toUpperCase()} ${action.newSlot.time}–${action.newSlot.endTime} and saved "${nextTx.newTask.title}".`,
        };
      }
    } else if (action.type === 'replace' && currentOverlap && !currentOverlap.locked) {
      const isRecurringExisting = Boolean(currentOverlap.repeat && currentOverlap.repeat !== 'once');
      const sourceTask =
        activeProjectedTasks.find((t) => t.id === currentOverlap.id) || currentOverlap;

      if (isRecurringExisting) {
        const occKey = currentOverlap.occurrenceDateKey || currentOverlap.dateKey;
        const excludedRule: Task = {
          ...stripRuntimeTaskFields(sourceTask),
          excludedDates: occKey
            ? Array.from(new Set([...(sourceTask.excludedDates || []), occKey]))
            : sourceTask.excludedDates,
        };
        const filteredMutations = nextTx.existingMutations.filter((m) => m.id !== sourceTask.id);
        nextTx = {
          ...nextTx,
          existingMutations: [...filteredMutations, excludedRule],
          lastResolutionSummary: `Replaced "${currentOverlap.title}" with "${nextTx.newTask.title}".`,
        };
      } else {
        nextTx = {
          ...nextTx,
          deleteIds: Array.from(new Set([...nextTx.deleteIds, currentOverlap.id])),
          existingMutations: nextTx.existingMutations.filter((m) => m.id !== currentOverlap.id),
          lastResolutionSummary: `Replaced "${currentOverlap.title}" with "${nextTx.newTask.title}".`,
        };
      }
    }

    // Re-check for overlaps after applying user's choice
    const projectedAfterChoice = applyTransactionToTasks(tasks, nextTx);
    const baseDateKey =
      nextTx.newTask.dateKey ||
      weekDays.find((d) => d.dayId === nextTx.newTask.dayId)?.dateKey ||
      weekDays[0]?.dateKey;

    let remainingOverlaps: Task[] = [];
    if (baseDateKey) {
      const targetDay = buildCalendarDayFromDateKey(baseDateKey);
      remainingOverlaps = findOverlappingTasks(
        nextTx.newTask,
        projectedAfterChoice,
        targetDay,
        nextTx.ignoredIds
      );
    }

    if (remainingOverlaps.length === 0) {
      commitOverlapTransaction(nextTx, nextTx.lastResolutionSummary);
    } else {
      setPendingOverlapTx(nextTx);
    }
  };

  // Handle user choice inside Task 1 RecurringActionModal
  const handleRecurringScopeChoice = (scope: 'this' | 'future') => {
    if (!recurringPrompt) return;
    const { actionType, originalTask, updatedTask, occurrenceDateKey, ruleSummary } = recurringPrompt;
    setRecurringPrompt(null);

    if (actionType === 'delete') {
      if (scope === 'this') {
        const updatedRule: Task = {
          ...stripRuntimeTaskFields(originalTask),
          excludedDates: occurrenceDateKey
            ? Array.from(new Set([...(originalTask.excludedDates || []), occurrenceDateKey]))
            : originalTask.excludedDates,
        };
        setTasks((prev) => prev.map((t) => (t.id === originalTask.id ? updatedRule : t)));
        persistActivityChanges([updatedRule]);
        setStatusBanner(`Removed this occurrence of "${originalTask.title}".`);
      } else {
        if (!originalTask.dateKey || occurrenceDateKey <= originalTask.dateKey) {
          setTasks((prev) => prev.filter((t) => t.id !== originalTask.id));
          persistActivityChanges([], [originalTask.id]);
        } else {
          const cappedRule: Task = {
            ...stripRuntimeTaskFields(originalTask),
            recurrenceEndDate: addDaysToDateKey(occurrenceDateKey, -1),
          };
          setTasks((prev) => prev.map((t) => (t.id === originalTask.id ? cappedRule : t)));
          persistActivityChanges([cappedRule]);
        }
        setStatusBanner(`Removed future occurrences of "${originalTask.title}".`);
      }
      return;
    }

    if (actionType === 'edit' && updatedTask) {
      if (scope === 'this') {
        const excludedRule: Task = {
          ...stripRuntimeTaskFields(originalTask),
          excludedDates: occurrenceDateKey
            ? Array.from(new Set([...(originalTask.excludedDates || []), occurrenceDateKey]))
            : originalTask.excludedDates,
        };
        const resolvedDateKey = updatedTask.dateKey || occurrenceDateKey;
        const detachedSingle: Task = {
          ...stripRuntimeTaskFields(updatedTask),
          id: `task-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          repeat: 'once',
          excludedDates: undefined,
          recurrenceEndDate: undefined,
          completedDates: undefined,
          dateKey: resolvedDateKey,
          dayId: resolvedDateKey ? getDayIdFromDateKey(resolvedDateKey) : updatedTask.dayId,
        };
        initiateSaveWithOverlapCheck(detachedSingle, [excludedRule], [], ruleSummary);
      } else {
        if (!originalTask.dateKey || occurrenceDateKey <= originalTask.dateKey) {
          const cleanUpdated: Task = stripRuntimeTaskFields({
            ...updatedTask,
            id: originalTask.id,
          });
          initiateSaveWithOverlapCheck(cleanUpdated, [], [], ruleSummary);
        } else {
          const cappedRule: Task = {
            ...stripRuntimeTaskFields(originalTask),
            recurrenceEndDate: addDaysToDateKey(occurrenceDateKey, -1),
          };
          const newStartKey = updatedTask.dateKey || occurrenceDateKey;
          const futureRule: Task = {
            ...stripRuntimeTaskFields(updatedTask),
            id: `task-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            dateKey: newStartKey,
            dayId: getDayIdFromDateKey(newStartKey),
            excludedDates: undefined,
            recurrenceEndDate: undefined,
            completedDates: undefined,
          };
          initiateSaveWithOverlapCheck(futureRule, [cappedRule], [], ruleSummary);
        }
      }
    }
  };

  // Handlers
  const handleToggleTheme = () => {
    setIsDark((prev) => !prev);
  };

  const handleToggleTask = (taskId: string, occurrenceDateKey?: string) => {
    const target = tasks.find((t) => t.id === taskId);
    if (!target) return;

    let updated: Task;
    if (target.repeat && target.repeat !== 'once' && occurrenceDateKey) {
      const existingCompletedDates = target.completedDates || [];
      const alreadyDone = existingCompletedDates.includes(occurrenceDateKey);
      const nextDates = alreadyDone
        ? existingCompletedDates.filter((d) => d !== occurrenceDateKey)
        : [...existingCompletedDates, occurrenceDateKey];
      updated = {
        ...target,
        completedDates: nextDates,
      };
    } else {
      const nextCompleted = !target.completed;
      updated = {
        ...target,
        completed: nextCompleted,
        status: nextCompleted ? 'completed' : 'todo',
      };
    }

    setTasks((prev) => prev.map((t) => (t.id === taskId ? updated : t)));
    persistActivityChanges([updated]);
  };

  const handleToggleChecklistItem = (taskId: string, itemId: string) => {
    let changedTask: Task | null = null;
    setTasks((prev) =>
      prev.map((t) => {
        if (t.id === taskId && t.checklist) {
          const updatedChecklist = t.checklist.map((item) =>
            item.id === itemId ? { ...item, done: !item.done } : item
          );
          changedTask = { ...t, checklist: updatedChecklist };
          return changedTask;
        }
        return t;
      })
    );
    if (changedTask) persistActivityChanges([changedTask]);
  };

  const applySingleTaskRulesAndProceed = (
    mode: 'add' | 'edit',
    candidateTask: Task,
    skipClarificationCheck = false
  ): { ok: boolean; task?: Task; summaryLine?: string } => {
    if (!candidateTask.notes || !candidateTask.notes.trim()) {
      return { ok: true, task: candidateTask };
    }

    const extracted = extractUserRulesDeterministic(candidateTask.notes, {
      targetHint: candidateTask.title.toLowerCase(),
      refDate: BASE_TODAY,
    });

    if (!skipClarificationCheck && extracted.unclearQuestions.length > 0) {
      setPendingSingleClarification({
        mode,
        task: candidateTask,
        unclearQuestions: extracted.unclearQuestions,
      });
      return { ok: false };
    }

    if (extracted.rules.length === 0) {
      return { ok: true, task: candidateTask };
    }

    const report = validateZeroRuleViolations([candidateTask], extracted.rules, {
      defaultAnchorDateKey: candidateTask.dateKey,
    });

    if (report.unfollowableInstructions.length > 0) {
      setStatusBanner(
        `Could not apply rule: ${report.unfollowableInstructions[0].reason}`
      );
      return { ok: false };
    }

    if (report.removedItems.length > 0 || report.acceptedTasks.length === 0) {
      const why = report.removedItems[0]?.reason || 'violates your note constraint';
      setStatusBanner(`Blocked "${candidateTask.title}": ${why}.`);
      return { ok: false };
    }

    return {
      ok: true,
      task: report.acceptedTasks[0],
      summaryLine: report.summaryLine,
    };
  };

  const handleConfirmSingleClarification = (
    editedRules: UserRuleSpec[],
    answers: Record<string, string>
  ) => {
    if (!pendingSingleClarification) return;
    const { mode, task } = pendingSingleClarification;
    setPendingSingleClarification(null);

    const extraNotes = Object.values(answers)
      .map((v) => v.trim())
      .filter(Boolean);
    const mergedNotes = [task.notes || '', ...extraNotes].filter(Boolean).join('. ');
    const clarifiedTask: Task = { ...task, notes: mergedNotes };

    const extraRules =
      editedRules.length > 0
        ? editedRules
        : extractUserRulesDeterministic(mergedNotes, {
            targetHint: clarifiedTask.title.toLowerCase(),
            refDate: BASE_TODAY,
          }).rules;

    const report = validateZeroRuleViolations([clarifiedTask], extraRules, {
      defaultAnchorDateKey: clarifiedTask.dateKey,
    });
    if (report.removedItems.length > 0 || report.acceptedTasks.length === 0) {
      setStatusBanner(
        `Blocked "${clarifiedTask.title}": ${report.removedItems[0]?.reason || 'violates rule'}.`
      );
      return;
    }

    const finalTask = report.acceptedTasks[0];
    if (mode === 'add') {
      initiateSaveWithOverlapCheck(finalTask, [], [], report.summaryLine);
    } else {
      handleUpdateTaskWithClarified(finalTask, report.summaryLine);
    }
  };

  const handleUpdateTaskWithClarified = (cleanUpdated: Task, ruleSummary?: string) => {
    const orig = tasks.find((t) => t.id === cleanUpdated.id);
    if (!orig) return;

    if (orig.repeat && orig.repeat !== 'once') {
      const occKey =
        cleanUpdated.occurrenceDateKey || cleanUpdated.dateKey || orig.dateKey || weekDays[0]?.dateKey || '';
      setRecurringPrompt({
        actionType: 'edit',
        originalTask: orig,
        updatedTask: cleanUpdated,
        occurrenceDateKey: occKey,
        ruleSummary,
      });
      return;
    }

    initiateSaveWithOverlapCheck(cleanUpdated, [], [], ruleSummary);
  };

  const handleAddTask = (newTask: Partial<Task>) => {
    const dayId = newTask.dayId || selectedDayId;
    const matchedDay = weekDays.find((d) => d.dayId === dayId);
    const title = (newTask.title || 'Untitled Activity').trim();
    const normTitle = title.toLowerCase();
    const existingSameTitle = tasks.find((t) => t.title.trim().toLowerCase() === normTitle);
    const color = existingSameTitle?.color || newTask.color || getTaskColor(title);

    const startTime = newTask.time || '14:00';
    const durMins = durationToMinutes(newTask.duration, startTime, newTask.endTime);
    const endTime = newTask.endTime || minutesToTime(timeToMinutes(startTime) + durMins);

    const taskToAdd: Task = {
      id: `task-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      title,
      color,
      dayId,
      dateKey: newTask.dateKey || matchedDay?.dateKey,
      time: startTime,
      duration: newTask.duration || '1h',
      endTime,
      repeat: newTask.repeat || 'once',
      locked: Boolean(newTask.locked),
      category: newTask.category || 'Focus',
      completed: false,
      status: 'todo',
      notes: newTask.notes,
      quietReminder: newTask.quietReminder,
    };

    const ruleCheck = applySingleTaskRulesAndProceed('add', taskToAdd);
    if (!ruleCheck.ok || !ruleCheck.task) return;

    initiateSaveWithOverlapCheck(ruleCheck.task, [], [], ruleCheck.summaryLine);
  };

  const handleUpdateTask = (updatedTask: Task) => {
    const orig = tasks.find((t) => t.id === updatedTask.id);
    if (!orig) return;

    const cleanUpdated = stripRuntimeTaskFields(updatedTask);
    const ruleCheck = applySingleTaskRulesAndProceed('edit', cleanUpdated);
    if (!ruleCheck.ok || !ruleCheck.task) return;

    const enforcedUpdated = ruleCheck.task;

    if (orig.repeat && orig.repeat !== 'once') {
      const occKey =
        updatedTask.occurrenceDateKey || updatedTask.dateKey || orig.dateKey || weekDays[0]?.dateKey || '';
      setRecurringPrompt({
        actionType: 'edit',
        originalTask: orig,
        updatedTask: enforcedUpdated,
        occurrenceDateKey: occKey,
        ruleSummary: ruleCheck.summaryLine,
      });
      return;
    }

    initiateSaveWithOverlapCheck(enforcedUpdated, [], [], ruleCheck.summaryLine);
  };

  const handleDeleteTask = (taskId: string, occurrenceDateKey?: string) => {
    const orig = tasks.find((t) => t.id === taskId);
    if (!orig) return;

    if (orig.repeat && orig.repeat !== 'once') {
      const occKey = occurrenceDateKey || orig.dateKey || weekDays[0]?.dateKey || '';
      setRecurringPrompt({
        actionType: 'delete',
        originalTask: orig,
        occurrenceDateKey: occKey,
      });
      return;
    }

    setTasks((prev) => prev.filter((t) => t.id !== taskId));
    persistActivityChanges([], [taskId]);
  };

  const handleOpenAddTask = (dayId?: DayId) => {
    setAddTaskDefaultDay(dayId || selectedDayId);
    setIsAddTaskOpen(true);
  };

  const handleSelectDay = (dayId: DayId) => {
    setSelectedDayId(dayId);
    setCurrentView('day-detail');
  };

  const handleToggleHabitDay = (habitId: string, dayId: DayId) => {
    const target = habitSticks.find((h) => h.id === habitId);
    if (!target) return;
    const updated: HabitStick = {
      ...target,
      completedDays: {
        ...target.completedDays,
        [dayId]: !target.completedDays[dayId],
      },
    };
    setHabitSticks((prev) => prev.map((h) => (h.id === habitId ? updated : h)));
    if (user) {
      setDoc(
        doc(db, 'habits', sanitizeId(updated.id)),
        sanitizeHabitForFirestore(updated, user.uid)
      ).catch((err) => handleFirestoreError(err, OperationType.UPDATE, `habits/${updated.id}`));
    }
  };

  const handleAddHabit = (title: string, category: string, color: string) => {
    const newStick: HabitStick = {
      id: `hab-${Date.now()}`,
      title,
      category,
      color,
      completedDays: {
        mon: false,
        tue: false,
        wed: false,
        thu: false,
        fri: false,
        sat: false,
        sun: false,
      },
    };
    setHabitSticks((prev) => [...prev, newStick]);
    if (user) {
      setDoc(
        doc(db, 'habits', sanitizeId(newStick.id)),
        sanitizeHabitForFirestore(newStick, user.uid)
      ).catch((err) => handleFirestoreError(err, OperationType.CREATE, `habits/${newStick.id}`));
    }
  };

  const handleDeleteHabit = (habitId: string) => {
    setHabitSticks((prev) => prev.filter((h) => h.id !== habitId));
    if (user) {
      deleteDoc(doc(db, 'habits', sanitizeId(habitId))).catch((err) =>
        handleFirestoreError(err, OperationType.DELETE, `habits/${habitId}`)
      );
    }
  };

  const handleBatchAddActivities = (newActivities: Task[], summaryLine?: string) => {
    const toPersist: Task[] = [];
    setTasks((prev) => {
      const updated = [...prev];
      newActivities.forEach((newAct) => {
        const normTitle = newAct.title.trim().toLowerCase();
        const existingSameTitle = updated.find(
          (t) => t.title.trim().toLowerCase() === normTitle
        );
        const color = existingSameTitle?.color || newAct.color || getTaskColor(newAct.title);
        const cleanAct = stripRuntimeTaskFields({
          ...newAct,
          isBatchAi: true,
          color,
        });
        updated.push(cleanAct);
        toPersist.push(cleanAct);
      });
      return updated;
    });
    persistActivityChanges(toPersist);
    if (summaryLine) setStatusBanner(summaryLine);
  };

  const handleUploadScheduleActivities = (newActivities: Task[], summaryLine?: string) => {
    const toPersist: Task[] = [];
    setTasks((prev) => {
      const updated = [...prev];
      newActivities.forEach((newAct) => {
        const normTitle = newAct.title.trim().toLowerCase();
        const existingSameTitle = updated.find(
          (t) => t.title.trim().toLowerCase() === normTitle
        );
        const color = existingSameTitle?.color || newAct.color || getTaskColor(newAct.title);
        const cleanAct = stripRuntimeTaskFields({
          ...newAct,
          isBatchAi: false,
          isUploadedSchedule: true,
          color,
        });
        updated.push(cleanAct);
        toPersist.push(cleanAct);
      });
      return updated;
    });
    persistActivityChanges(toPersist);
    if (summaryLine) setStatusBanner(summaryLine);
  };

  const handleRemoveAllBatchActivities = () => {
    const idsToDelete = tasks.filter((t) => t.isBatchAi).map((t) => t.id);
    setTasks((prev) => prev.filter((t) => !t.isBatchAi));
    if (idsToDelete.length > 0) {
      persistActivityChanges([], idsToDelete);
      setStatusBanner(
        `Removed all ${idsToDelete.length} batch AI ${idsToDelete.length === 1 ? 'activity' : 'activities'}.`
      );
    }
  };

  const handleApplyRecalculation = async (
    payload: RecalculateApplyPayload
  ): Promise<{ ok: boolean; error?: string }> => {
    const taskMap = new Map<string, Task>(tasks.map((t) => [t.id, { ...t }]));
    const upsertsMap = new Map<string, Task>();
    const deleteIds = new Set<string>();

    // 1. Apply removals (single-occurrence exclusion on recurring, full delete on one-off)
    for (const rem of payload.removalsToApply) {
      const orig = taskMap.get(rem.taskId);
      if (!orig || orig.locked) continue;

      const isRecurring = Boolean(orig.repeat && orig.repeat !== 'once');
      if (isRecurring) {
        const updatedSeries: Task = {
          ...stripRuntimeTaskFields(orig),
          excludedDates: rem.occurrenceDateKey
            ? Array.from(new Set([...(orig.excludedDates || []), rem.occurrenceDateKey]))
            : orig.excludedDates,
        };
        taskMap.set(updatedSeries.id, updatedSeries);
        upsertsMap.set(updatedSeries.id, updatedSeries);
      } else {
        taskMap.delete(orig.id);
        upsertsMap.delete(orig.id);
        deleteIds.add(orig.id);
      }
    }

    // 2. Apply moves (recurring -> exclude occurrence + create detached repeat:'once' with new id)
    for (const mv of payload.movesToApply) {
      const orig = taskMap.get(mv.taskId);
      if (!orig || orig.locked) continue;

      const isRecurring = Boolean(orig.repeat && orig.repeat !== 'once');
      if (isRecurring) {
        const excludedSeries: Task = {
          ...stripRuntimeTaskFields(orig),
          excludedDates: mv.occurrenceDateKey
            ? Array.from(new Set([...(orig.excludedDates || []), mv.occurrenceDateKey]))
            : orig.excludedDates,
        };
        taskMap.set(excludedSeries.id, excludedSeries);
        upsertsMap.set(excludedSeries.id, excludedSeries);

        const detachedMoved: Task = {
          ...stripRuntimeTaskFields(orig),
          id: `task-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          repeat: 'once',
          excludedDates: undefined,
          recurrenceEndDate: undefined,
          completedDates: undefined,
          dayId: mv.to.dayId,
          dateKey: mv.to.dateKey,
          time: mv.to.time,
          endTime: mv.to.endTime,
        };
        taskMap.set(detachedMoved.id, detachedMoved);
        upsertsMap.set(detachedMoved.id, detachedMoved);
      } else {
        const movedTask: Task = {
          ...stripRuntimeTaskFields(orig),
          dayId: mv.to.dayId,
          dateKey: mv.to.dateKey,
          time: mv.to.time,
          endTime: mv.to.endTime,
        };
        taskMap.set(movedTask.id, movedTask);
        upsertsMap.set(movedTask.id, movedTask);
      }
    }

    // 3. Apply added fixed event if change type is add_fixed
    if (payload.change.type === 'add_fixed' && payload.change.dateKey && payload.change.start) {
      const fixedDateKey = payload.change.dateKey;
      const fixedDayId = payload.change.dayId || getDayIdFromDateKey(fixedDateKey);
      const startT = payload.change.start;
      const endT = payload.change.end || minutesToTime(timeToMinutes(startT) + 60);
      const durMins = Math.max(5, timeToMinutes(endT) - timeToMinutes(startT));
      const title = (payload.change.title || 'Fixed Event').trim();
      const existingSame = Array.from(taskMap.values()).find(
        (t) => t.title.trim().toLowerCase() === title.toLowerCase()
      );
      const fixedTask: Task = {
        id: `task-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        title,
        color: existingSame?.color || getTaskColor(title),
        dayId: fixedDayId,
        dateKey: fixedDateKey,
        time: startT,
        endTime: endT,
        duration: `${durMins}m`,
        repeat: 'once',
        locked: true,
        category: 'Focus',
        completed: false,
        status: 'todo',
      };
      taskMap.set(fixedTask.id, fixedTask);
      upsertsMap.set(fixedTask.id, fixedTask);
    }

    const candidateTasks = Array.from(taskMap.values());
    const eligibleCalendarDays = payload.eligibleDateKeys.map((dk) =>
      buildCalendarDayFromDateKey(dk)
    );
    const expandedEligible = expandTasksForDays(candidateTasks, eligibleCalendarDays);

    // 4. Validate confirmed user rules via validateZeroRuleViolations
    if (payload.confirmedRules.length > 0) {
      const ruleReport = validateZeroRuleViolations(expandedEligible, payload.confirmedRules, {
        respectPreExistingLocked: true,
        defaultAnchorDateKey: payload.eligibleDateKeys[0],
      });
      if (ruleReport.removedItems.length > 0) {
        const firstErr = ruleReport.removedItems[0];
        return {
          ok: false,
          error: `Rule check blocked "${firstErr.task.title}": ${firstErr.reason}`,
        };
      }
    }

    // 5. Unavailable block check if change was unavailable
    if (
      payload.change.type === 'unavailable' &&
      payload.change.dateKey &&
      payload.change.start &&
      payload.change.end
    ) {
      const uStart = timeToMinutes(payload.change.start);
      const uEnd = timeToMinutes(payload.change.end);
      for (const occ of expandedEligible) {
        if ((occ.occurrenceDateKey || occ.dateKey) !== payload.change.dateKey) continue;
        if (occ.locked) continue;
        const iv = getTaskIntervalMinutes(occ);
        if (doTimeIntervalsOverlap(iv.start, iv.end, uStart, uEnd)) {
          return {
            ok: false,
            error: `"${occ.title}" (${occ.time}) overlaps the unavailable block.`,
          };
        }
      }
    }

    // 6. Final overlap check on all eligible days
    for (const day of eligibleCalendarDays) {
      const dayOccs = expandedEligible.filter(
        (t) => (t.occurrenceDateKey || t.dateKey) === day.dateKey
      );
      for (let i = 0; i < dayOccs.length; i++) {
        const a = dayOccs[i];
        const aIv = getTaskIntervalMinutes(a);
        for (let j = i + 1; j < dayOccs.length; j++) {
          const b = dayOccs[j];
          const bIv = getTaskIntervalMinutes(b);
          if (doTimeIntervalsOverlap(aIv.start, aIv.end, bIv.start, bIv.end)) {
            return {
              ok: false,
              error: `Overlap on ${day.shortName} (${day.dateKey}): "${a.title}" and "${b.title}".`,
            };
          }
        }
      }
    }

    setTasks(candidateTasks);
    persistActivityChanges(Array.from(upsertsMap.values()), Array.from(deleteIds));
    zenAudio.playChime();
    setStatusBanner(
      `Week recalculated: ${payload.movedCount} moved, ${payload.removedCount} removed, ${payload.keptCount} kept.`
    );
    setIsRecalculateOpen(false);
    return { ok: true };
  };

  const handleResetData = () => {
    const oldTaskIds = tasks.map((t) => t.id);
    const oldHabitIds = habitSticks.map((h) => h.id);
    setTasks([]);
    setHabitSticks(INITIAL_HABIT_STICKS);
    setAnchorIntention(
      'Protect mid-morning hours for uninterrupted architectural decisions. Let Thursday research inform the sprint launch without rushing.'
    );
    setWeekOffset(0);
    localStorage.removeItem('weekly_activities_v6');
    localStorage.removeItem('weekly_habits_v4');
    localStorage.removeItem('weekly_habits_v3');
    localStorage.removeItem('weekly_anchor_intention_v3');
    if (user) {
      persistActivityChanges([], oldTaskIds);
      const batch = writeBatch(db);
      oldHabitIds.forEach((hid) => batch.delete(doc(db, 'habits', sanitizeId(hid))));
      INITIAL_HABIT_STICKS.forEach((h) => {
        const hid = sanitizeId(h.id);
        batch.set(doc(db, 'habits', hid), sanitizeHabitForFirestore({ ...h, id: hid }, user.uid));
      });
      batch.commit().catch((err) => handleFirestoreError(err, OperationType.WRITE, 'habits'));
    }
  };

  return (
    <div className="min-h-screen flex flex-col bg-[#fbf9f4] dark:bg-[#0f0f12] text-[#1b1c19] dark:text-[#f2f0ea] transition-colors duration-300 overflow-x-hidden">
      {/* Top Fixed Header */}
      <Header
        currentView={currentView}
        onNavigate={(v) => {
          if (v === 'habits') {
            setIsHabitsModalOpen(true);
          } else {
            setCurrentView(v);
          }
        }}
        onOpenAddTask={() => handleOpenAddTask()}
        onOpenAiBatch={() => setIsAiBatchOpen(true)}
        onOpenRecalculateWeek={() => setIsRecalculateOpen(true)}
        onOpenUploadSchedule={() => setIsUploadScheduleOpen(true)}
        onOpenFocusTimer={() => setIsFocusTimerOpen(true)}
        onOpenSettings={() => setIsSettingsOpen(true)}
        isDark={isDark}
        onToggleTheme={handleToggleTheme}
        weekRangeText={weekRangeText}
        onPrevWeek={() => setWeekOffset((prev) => prev - 1)}
        onNextWeek={() => setWeekOffset((prev) => prev + 1)}
        onResetToday={() => {
          setWeekOffset(0);
          setSelectedDayId(getTodayDayId());
        }}
        user={
          user
            ? {
                uid: user.uid,
                displayName: user.displayName,
                email: user.email,
                photoURL: user.photoURL,
              }
            : null
        }
        onSignIn={handleSignIn}
        onSignOut={handleSignOut}
      />

      {/* Main Content Area */}
      <main className="flex-1 w-full pt-24 lg:pt-20">
        {currentView === 'week-overview' && (
          <WeekOverview
            tasks={tasks}
            onToggleTask={handleToggleTask}
            onUpdateTask={handleUpdateTask}
            onDeleteTask={handleDeleteTask}
            onSelectDay={handleSelectDay}
            onOpenAddTask={handleOpenAddTask}
            onOpenAiBatch={() => setIsAiBatchOpen(true)}
            onOpenUploadSchedule={() => setIsUploadScheduleOpen(true)}
            onOpenRecalculateWeek={() => setIsRecalculateOpen(true)}
            onRemoveAllBatchActivities={handleRemoveAllBatchActivities}
            weekDays={weekDays}
            weekOffset={weekOffset}
            onPrevWeek={() => setWeekOffset((prev) => prev - 1)}
            onNextWeek={() => setWeekOffset((prev) => prev + 1)}
            onResetToday={() => {
              setWeekOffset(0);
              setSelectedDayId(getTodayDayId());
            }}
            anchorIntention={anchorIntention}
            onUpdateAnchorIntention={setAnchorIntention}
            habitSticks={habitSticks}
          />
        )}

        {currentView === 'day-detail' && (
          <DayDetail
            selectedDayId={selectedDayId}
            onSelectDay={setSelectedDayId}
            tasks={tasks}
            onToggleTask={handleToggleTask}
            onToggleChecklistItem={handleToggleChecklistItem}
            onAddTask={handleAddTask}
            onOpenFocusTimer={() => setIsFocusTimerOpen(true)}
            onNavigateToOverview={() => setCurrentView('week-overview')}
            weekDays={weekDays}
          />
        )}

        {currentView === 'weekly-review' && (
          <WeeklyReview tasks={tasks} weekDays={weekDays} habitSticks={habitSticks} />
        )}

        {currentView === 'habits' && (
          <div className="max-w-[1340px] mx-auto px-4 sm:px-6 md:px-8 py-8">
            <div className="mb-6 flex items-center justify-between">
              <div>
                <h1 className="font-headline font-semibold text-3xl text-[#1b1c19] dark:text-white">
                  Tactile Habit Sticks
                </h1>
                <p className="text-sm text-[#444748] dark:text-[#a1a1aa] mt-1">
                  Gentle physical-feeling ritual tracking for serene momentum.
                </p>
              </div>
              <button
                onClick={() => setIsHabitsModalOpen(true)}
                className="px-4 py-2 bg-[#006b5e] text-white rounded-xl text-xs font-semibold shadow-xs"
              >
                + Add Habit Stick
              </button>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {habitSticks.map((habit) => (
                <div
                  key={habit.id}
                  className="p-5 rounded-2xl bg-white dark:bg-[#18191d] border border-black/[0.04] dark:border-white/[0.06] shadow-xs flex flex-col gap-4"
                >
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-3">
                      <div
                        className="w-3 h-8 rounded-sm shadow-xs"
                        style={{ backgroundColor: habit.color }}
                      />
                      <div className="flex flex-col">
                        <span className="font-semibold text-base text-[#1b1c19] dark:text-white">
                          {habit.title}
                        </span>
                        <span className="text-xs text-[#444748] dark:text-[#a1a1aa]">
                          {habit.category}
                        </span>
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center justify-between pt-2 border-t border-black/[0.03] dark:border-white/[0.04]">
                    <div className="flex items-center gap-2">
                      {weekDays.map((d) => {
                        const isChecked = !!habit.completedDays[d.dayId];
                        return (
                          <button
                            key={d.dayId}
                            type="button"
                            onClick={() => handleToggleHabitDay(habit.id, d.dayId)}
                            className={`w-8 h-8 rounded-lg flex flex-col items-center justify-center transition-all ${
                              isChecked
                                ? 'text-white shadow-xs'
                                : 'bg-[#f5f3ee] dark:bg-[#25262c] text-[#444748] dark:text-[#a1a1aa]'
                            }`}
                            style={isChecked ? { backgroundColor: habit.color } : {}}
                          >
                            <span className="text-[10px] font-bold">{d.shortName[0]}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </main>

      {/* Single-line Result Confirmation Toast */}
      {statusBanner && (
        <div
          role="status"
          className="fixed bottom-4 left-1/2 -translate-x-1/2 z-[90] max-w-[92vw] sm:max-w-lg px-4 py-2.5 rounded-full bg-[#1b1c19] dark:bg-white text-white dark:text-[#1b1c19] text-xs font-semibold shadow-lg flex items-center gap-2 animate-fadeIn"
        >
          <span className="material-symbols-outlined text-[16px] text-[#8df1de] dark:text-[#006b5e]">
            check_circle
          </span>
          <span className="truncate">{statusBanner}</span>
        </div>
      )}

      {/* Footer */}
      <Footer />

      {/* Add Activity Modal */}
      <AddTaskModal
        isOpen={isAddTaskOpen}
        onClose={() => setIsAddTaskOpen(false)}
        onAddTask={handleAddTask}
        defaultDayId={addTaskDefaultDay}
        weekDays={weekDays}
      />

      {/* AI Batch Scheduling Modal */}
      <AiBatchScheduleModal
        isOpen={isAiBatchOpen}
        onClose={() => setIsAiBatchOpen(false)}
        onAddBatchActivities={handleBatchAddActivities}
        onDeleteTask={(id) => handleDeleteTask(id)}
        onRemoveAllBatchActivities={handleRemoveAllBatchActivities}
        existingActivities={tasks}
        weekDays={weekDays}
      />

      {/* Upload Schedule via Image Modal */}
      <UploadScheduleModal
        isOpen={isUploadScheduleOpen}
        onClose={() => setIsUploadScheduleOpen(false)}
        onAddBatchActivities={handleUploadScheduleActivities}
        weekDays={weekDays}
      />

      {/* Recalculate Week Modal */}
      <RecalculateWeekModal
        isOpen={isRecalculateOpen}
        onClose={() => setIsRecalculateOpen(false)}
        tasks={tasks}
        weekDays={weekDays}
        weekOffset={weekOffset}
        onApplyRecalculation={handleApplyRecalculation}
      />

      {/* Recurring Action Scope Modal (Task 1: This occurrence only vs All future occurrences) */}
      <RecurringActionModal
        isOpen={Boolean(recurringPrompt)}
        actionType={recurringPrompt?.actionType || 'edit'}
        task={recurringPrompt?.originalTask || null}
        occurrenceDateKey={recurringPrompt?.occurrenceDateKey || ''}
        onSelectScope={handleRecurringScopeChoice}
        onCancel={() => setRecurringPrompt(null)}
      />

      {/* Overlap Warning Q&A Dialog (Task 3) */}
      <OverlapDialog
        isOpen={Boolean(pendingOverlapTx) && activeOverlaps.length > 0}
        newTask={pendingOverlapTx?.newTask || null}
        overlaps={activeOverlaps}
        allTasks={activeProjectedTasks}
        weekDays={weekDays}
        onResolve={handleResolveOverlap}
      />

      {/* Single-Activity Unclear Rule Clarification (Step 4) */}
      <RuleConfirmationModal
        isOpen={Boolean(pendingSingleClarification)}
        rules={[]}
        unclearQuestions={pendingSingleClarification?.unclearQuestions || []}
        confirmLabel="Apply & Save Activity"
        onConfirm={handleConfirmSingleClarification}
        onCancel={() => setPendingSingleClarification(null)}
      />

      {/* Habit Sticks Modal */}
      <HabitSticksModal
        isOpen={isHabitsModalOpen}
        onClose={() => setIsHabitsModalOpen(false)}
        habitSticks={habitSticks}
        onToggleHabitDay={handleToggleHabitDay}
        onAddHabit={handleAddHabit}
        onDeleteHabit={handleDeleteHabit}
      />

      {/* Zen Focus & Soundscape Timer */}
      <ZenFocusTimer
        isOpen={isFocusTimerOpen}
        onClose={() => setIsFocusTimerOpen(false)}
      />

      {/* Settings Modal */}
      <SettingsModal
        isOpen={isSettingsOpen}
        onClose={() => setIsSettingsOpen(false)}
        onResetData={handleResetData}
        isDark={isDark}
        onToggleTheme={handleToggleTheme}
      />
    </div>
  );
}
