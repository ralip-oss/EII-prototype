import React, { useState, useEffect } from 'react';
import { DayId } from '../types';
import {
  UnclearInstructionItem,
  UserRuleSpec,
  summarizeRule,
} from '../utils/userRules';

interface RuleConfirmationModalProps {
  isOpen: boolean;
  rules: UserRuleSpec[];
  unclearQuestions: UnclearInstructionItem[];
  confirmLabel?: string;
  isSubmitting?: boolean;
  onConfirm: (
    confirmedRules: UserRuleSpec[],
    clarificationAnswers: Record<string, string>
  ) => void;
  onCancel: () => void;
}

const ALL_DAYS: { id: DayId; label: string }[] = [
  { id: 'mon', label: 'Mon' },
  { id: 'tue', label: 'Tue' },
  { id: 'wed', label: 'Wed' },
  { id: 'thu', label: 'Thu' },
  { id: 'fri', label: 'Fri' },
  { id: 'sat', label: 'Sat' },
  { id: 'sun', label: 'Sun' },
];

export const RuleConfirmationModal: React.FC<RuleConfirmationModalProps> = ({
  isOpen,
  rules,
  unclearQuestions,
  confirmLabel = 'Confirm Rules & Continue',
  isSubmitting = false,
  onConfirm,
  onCancel,
}) => {
  const [editableRules, setEditableRules] = useState<UserRuleSpec[]>([]);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [editingRuleId, setEditingRuleId] = useState<string | null>(null);

  useEffect(() => {
    if (isOpen) {
      setEditableRules(rules.map((r) => ({ ...r })));
      setAnswers({});
      setEditingRuleId(null);
    }
  }, [isOpen, rules]);

  if (!isOpen) return null;

  const updateRule = (id: string, patch: Partial<UserRuleSpec>) => {
    setEditableRules((prev) =>
      prev.map((r) => {
        if (r.id !== id) return r;
        const next = { ...r, ...patch };
        next.summary = summarizeRule(next);
        return next;
      })
    );
  };

  const toggleDayInList = (
    id: string,
    field: 'includedDays' | 'excludedDays',
    dayId: DayId
  ) => {
    const rule = editableRules.find((r) => r.id === id);
    if (!rule) return;
    const current = rule[field] || [];
    const next = current.includes(dayId)
      ? current.filter((d) => d !== dayId)
      : [...current, dayId];
    updateRule(id, { [field]: next.length > 0 ? next : undefined });
  };

  const removeRule = (id: string) => {
    setEditableRules((prev) => prev.filter((r) => r.id !== id));
  };

  const addEmptyRule = () => {
    const newRule: UserRuleSpec = {
      id: `rule-manual-${Date.now()}`,
      sourceText: 'Custom rule',
      targetActivity: 'all',
      enabled: true,
      summary: 'All activities: Custom rule',
    };
    setEditableRules((prev) => [...prev, newRule]);
    setEditingRuleId(newRule.id);
  };

  const unansweredRequired = unclearQuestions.some(
    (q) => !(answers[q.id] || '').trim()
  );

  return (
    <div className="fixed inset-0 bg-black/55 dark:bg-black/75 backdrop-blur-[10px] z-[85] flex items-center justify-center p-3 sm:p-5 overflow-y-auto animate-fadeIn">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="rule-confirm-title"
        className="relative w-full max-w-[580px] my-auto bg-white dark:bg-[#18191d] rounded-2xl p-5 sm:p-6 shadow-[0_24px_60px_-12px_rgba(27,28,25,0.3)] border border-black/[0.08] dark:border-white/[0.1] flex flex-col gap-4 max-h-[90vh]"
      >
        <div className="absolute top-0 left-0 right-0 h-1.5 rounded-t-2xl bg-[#2e4faa]" />

        {/* Header */}
        <div className="flex items-start justify-between pt-1 gap-3">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-[#2e4faa]/10 text-[#2e4faa] dark:text-[#7d9eff] flex items-center justify-center shrink-0">
              <span className="material-symbols-outlined text-[20px]">rule</span>
            </div>
            <div>
              <h2
                id="rule-confirm-title"
                className="font-headline font-semibold text-base sm:text-lg text-[#1b1c19] dark:text-white"
              >
                {unclearQuestions.length > 0 && editableRules.length === 0
                  ? 'Please clarify your instruction'
                  : 'I understood these rules. Confirm or edit.'}
              </h2>
              <p className="text-xs text-[#747878] dark:text-[#a1a1aa]">
                Your instructions always take priority over defaults, AI guesses, and uploaded files.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onCancel}
            aria-label="Close"
            className="w-8 h-8 rounded-full flex items-center justify-center text-[#444748] dark:text-[#a1a1aa] hover:bg-black/[0.05] dark:hover:bg-white/[0.06] shrink-0"
          >
            <span className="material-symbols-outlined text-[18px]">close</span>
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 overflow-y-auto flex flex-col gap-3 pr-1">
          {/* Unclear Instructions Questions (Step 4) */}
          {unclearQuestions.length > 0 && (
            <div className="p-3.5 rounded-xl bg-amber-500/10 border border-amber-500/30 flex flex-col gap-3">
              <div className="flex items-center gap-2 text-xs font-bold text-amber-800 dark:text-amber-300">
                <span className="material-symbols-outlined text-[18px]">help</span>
                <span>One short clarification needed before continuing</span>
              </div>

              {unclearQuestions.map((uq) => (
                <div key={uq.id} className="flex flex-col gap-1.5">
                  <label className="text-xs font-semibold text-[#1b1c19] dark:text-white">
                    {uq.question}
                  </label>
                  <input
                    type="text"
                    value={answers[uq.id] || ''}
                    onChange={(e) =>
                      setAnswers((prev) => ({ ...prev, [uq.id]: e.target.value }))
                    }
                    placeholder="Type exact date, time, or preference..."
                    className="w-full min-h-[44px] px-3 py-2 rounded-lg bg-white dark:bg-[#18191d] border border-black/[0.1] dark:border-white/[0.15] text-xs text-[#1b1c19] dark:text-white focus:outline-none focus:ring-1 focus:ring-[#2e4faa]"
                  />
                </div>
              ))}
            </div>
          )}

          {/* Extracted Rules List */}
          {editableRules.length > 0 && (
            <div className="flex flex-col gap-2.5">
              {editableRules.map((rule, idx) => {
                const isEditing = editingRuleId === rule.id;
                return (
                  <div
                    key={rule.id}
                    className={`p-3.5 rounded-xl border transition-all flex flex-col gap-2.5 ${
                      rule.enabled
                        ? 'bg-[#f5f3ee]/80 dark:bg-[#212328]/80 border-black/[0.06] dark:border-white/[0.08]'
                        : 'bg-[#f5f3ee]/30 dark:bg-[#212328]/30 border-black/[0.04] dark:border-white/[0.04] opacity-60'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <label className="flex items-start gap-2.5 cursor-pointer flex-1">
                        <input
                          type="checkbox"
                          checked={rule.enabled}
                          onChange={(e) =>
                            updateRule(rule.id, { enabled: e.target.checked })
                          }
                          className="mt-0.5 w-4 h-4 accent-[#2e4faa] rounded cursor-pointer shrink-0"
                        />
                        <div className="flex flex-col gap-0.5">
                          <span className="text-xs font-semibold text-[#1b1c19] dark:text-white">
                            {idx + 1}. {rule.summary}
                          </span>
                          {rule.sourceText && (
                            <span className="text-[11px] text-[#747878] dark:text-[#a1a1aa] italic">
                              From: &ldquo;{rule.sourceText}&rdquo;
                            </span>
                          )}
                        </div>
                      </label>

                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() =>
                            setEditingRuleId(isEditing ? null : rule.id)
                          }
                          className="px-2 py-1 rounded-lg text-[11px] font-semibold text-[#2e4faa] dark:text-[#7d9eff] hover:bg-[#2e4faa]/10 transition-colors"
                        >
                          {isEditing ? 'Done' : 'Edit'}
                        </button>
                        <button
                          type="button"
                          onClick={() => removeRule(rule.id)}
                          className="p-1 text-red-500 hover:bg-red-500/10 rounded-lg transition-colors"
                          title="Remove rule"
                        >
                          <span className="material-symbols-outlined text-[16px]">
                            delete
                          </span>
                        </button>
                      </div>
                    </div>

                    {isEditing && (
                      <div className="pt-2.5 border-t border-black/[0.06] dark:border-white/[0.06] grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs animate-fadeIn">
                        <div className="flex flex-col gap-1 sm:col-span-2">
                          <label className="text-[10px] font-semibold uppercase text-[#747878] dark:text-[#a1a1aa]">
                            Applies To (e.g. all, classes, gym)
                          </label>
                          <input
                            type="text"
                            value={rule.targetActivity || 'all'}
                            onChange={(e) =>
                              updateRule(rule.id, { targetActivity: e.target.value })
                            }
                            className="bg-white dark:bg-[#18191d] px-2.5 py-1.5 rounded-lg border border-black/[0.08] dark:border-white/[0.1] text-xs"
                          />
                        </div>

                        <div className="flex flex-col gap-1">
                          <label className="text-[10px] font-semibold uppercase text-[#747878] dark:text-[#a1a1aa]">
                            Start Date (inclusive)
                          </label>
                          <input
                            type="date"
                            value={rule.startDate || ''}
                            onChange={(e) =>
                              updateRule(rule.id, {
                                startDate: e.target.value || undefined,
                              })
                            }
                            className="bg-white dark:bg-[#18191d] px-2.5 py-1.5 rounded-lg border border-black/[0.08] dark:border-white/[0.1] font-mono text-xs"
                          />
                        </div>

                        <div className="flex flex-col gap-1">
                          <label className="text-[10px] font-semibold uppercase text-[#747878] dark:text-[#a1a1aa]">
                            End Date (inclusive)
                          </label>
                          <input
                            type="date"
                            value={rule.endDate || ''}
                            onChange={(e) =>
                              updateRule(rule.id, {
                                endDate: e.target.value || undefined,
                              })
                            }
                            className="bg-white dark:bg-[#18191d] px-2.5 py-1.5 rounded-lg border border-black/[0.08] dark:border-white/[0.1] font-mono text-xs"
                          />
                        </div>

                        <div className="flex flex-col gap-1">
                          <label className="text-[10px] font-semibold uppercase text-[#747878] dark:text-[#a1a1aa]">
                            Earliest Start Time
                          </label>
                          <input
                            type="time"
                            value={rule.timeLimits?.earliestStart || ''}
                            onChange={(e) =>
                              updateRule(rule.id, {
                                timeLimits: {
                                  ...(rule.timeLimits || {}),
                                  earliestStart: e.target.value || undefined,
                                },
                              })
                            }
                            className="bg-white dark:bg-[#18191d] px-2.5 py-1.5 rounded-lg border border-black/[0.08] dark:border-white/[0.1] font-mono text-xs"
                          />
                        </div>

                        <div className="flex flex-col gap-1">
                          <label className="text-[10px] font-semibold uppercase text-[#747878] dark:text-[#a1a1aa]">
                            Latest End Time
                          </label>
                          <input
                            type="time"
                            value={rule.timeLimits?.latestEnd || ''}
                            onChange={(e) =>
                              updateRule(rule.id, {
                                timeLimits: {
                                  ...(rule.timeLimits || {}),
                                  latestEnd: e.target.value || undefined,
                                },
                              })
                            }
                            className="bg-white dark:bg-[#18191d] px-2.5 py-1.5 rounded-lg border border-black/[0.08] dark:border-white/[0.1] font-mono text-xs"
                          />
                        </div>

                        <div className="flex flex-col gap-1 sm:col-span-2">
                          <label className="text-[10px] font-semibold uppercase text-[#747878] dark:text-[#a1a1aa]">
                            Included Days Only (optional)
                          </label>
                          <div className="grid grid-cols-7 gap-1">
                            {ALL_DAYS.map((d) => {
                              const active = (rule.includedDays || []).includes(d.id);
                              return (
                                <button
                                  key={d.id}
                                  type="button"
                                  onClick={() =>
                                    toggleDayInList(rule.id, 'includedDays', d.id)
                                  }
                                  className={`py-1 rounded text-[10px] font-semibold ${
                                    active
                                      ? 'bg-[#2e4faa] text-white'
                                      : 'bg-white dark:bg-[#18191d] text-[#444748] dark:text-[#a1a1aa] border border-black/[0.06] dark:border-white/[0.08]'
                                  }`}
                                >
                                  {d.label}
                                </button>
                              );
                            })}
                          </div>
                        </div>

                        <div className="flex flex-col gap-1 sm:col-span-2">
                          <label className="text-[10px] font-semibold uppercase text-[#747878] dark:text-[#a1a1aa]">
                            Excluded Days (optional)
                          </label>
                          <div className="grid grid-cols-7 gap-1">
                            {ALL_DAYS.map((d) => {
                              const active = (rule.excludedDays || []).includes(d.id);
                              return (
                                <button
                                  key={d.id}
                                  type="button"
                                  onClick={() =>
                                    toggleDayInList(rule.id, 'excludedDays', d.id)
                                  }
                                  className={`py-1 rounded text-[10px] font-semibold ${
                                    active
                                      ? 'bg-red-600 text-white'
                                      : 'bg-white dark:bg-[#18191d] text-[#444748] dark:text-[#a1a1aa] border border-black/[0.06] dark:border-white/[0.08]'
                                  }`}
                                >
                                  {d.label}
                                </button>
                              );
                            })}
                          </div>
                        </div>

                        <div className="flex flex-col gap-1 sm:col-span-2">
                          <label className="text-[10px] font-semibold uppercase text-[#747878] dark:text-[#a1a1aa]">
                            Activities to Skip (comma-separated)
                          </label>
                          <input
                            type="text"
                            value={(rule.activitiesToSkip || []).join(', ')}
                            onChange={(e) =>
                              updateRule(rule.id, {
                                activitiesToSkip: e.target.value
                                  .split(',')
                                  .map((s) => s.trim())
                                  .filter(Boolean),
                              })
                            }
                            placeholder="e.g. Physics, Lunch"
                            className="bg-white dark:bg-[#18191d] px-2.5 py-1.5 rounded-lg border border-black/[0.08] dark:border-white/[0.1] text-xs"
                          />
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          <button
            type="button"
            onClick={addEmptyRule}
            className="self-start flex items-center gap-1 text-xs font-semibold text-[#2e4faa] dark:text-[#7d9eff] hover:underline pt-1"
          >
            <span className="material-symbols-outlined text-[15px]">add</span>
            <span>Add Rule</span>
          </button>
        </div>

        {/* Footer */}
        <div className="pt-3 border-t border-black/[0.06] dark:border-white/[0.08] flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="min-h-[44px] px-4 py-2 rounded-xl text-xs font-semibold text-[#444748] dark:text-[#a1a1aa] hover:bg-black/[0.05] dark:hover:bg-white/[0.06] transition-colors"
          >
            Cancel
          </button>

          <button
            type="button"
            disabled={isSubmitting || unansweredRequired}
            onClick={() => onConfirm(editableRules.filter((r) => r.enabled), answers)}
            className="min-h-[44px] px-5 py-2.5 rounded-xl bg-[#2e4faa] hover:bg-[#25418f] text-white font-headline font-semibold text-xs transition-all shadow-xs disabled:opacity-40 disabled:cursor-not-allowed flex items-center gap-1.5"
          >
            {isSubmitting ? (
              <>
                <span className="w-3.5 h-3.5 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                <span>Applying...</span>
              </>
            ) : (
              <>
                <span className="material-symbols-outlined text-[16px]">check</span>
                <span>{confirmLabel}</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};
