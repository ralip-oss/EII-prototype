import React from 'react';
import { Task } from '../types';
import { buildCalendarDayFromDateKey } from '../utils/dateUtils';

interface RecurringActionModalProps {
  isOpen: boolean;
  actionType: 'edit' | 'delete';
  task: Task | null;
  occurrenceDateKey: string;
  onSelectScope: (scope: 'this' | 'future') => void;
  onCancel: () => void;
}

export const RecurringActionModal: React.FC<RecurringActionModalProps> = ({
  isOpen,
  actionType,
  task,
  occurrenceDateKey,
  onSelectScope,
  onCancel,
}) => {
  if (!isOpen || !task) return null;

  const dayInfo = occurrenceDateKey ? buildCalendarDayFromDateKey(occurrenceDateKey) : null;
  const dateLabel = dayInfo ? `${dayInfo.dayName}, ${dayInfo.monthName} ${dayInfo.dayNumber}` : '';

  return (
    <div className="fixed inset-0 bg-black/50 dark:bg-black/70 backdrop-blur-[10px] z-[70] flex items-center justify-center p-4 animate-fadeIn">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="recurring-action-title"
        className="relative w-full max-w-[440px] bg-white dark:bg-[#18191d] rounded-2xl p-6 shadow-[0_24px_60px_-12px_rgba(27,28,25,0.28)] border border-black/[0.06] dark:border-white/[0.08] flex flex-col gap-4"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-[#2e4faa]/10 text-[#2e4faa] dark:text-[#7d9eff] flex items-center justify-center shrink-0">
              <span className="material-symbols-outlined text-[20px]">repeat</span>
            </div>
            <div>
              <h2
                id="recurring-action-title"
                className="font-headline font-semibold text-base sm:text-lg text-[#1b1c19] dark:text-white leading-snug"
              >
                {actionType === 'delete'
                  ? `Delete recurring "${task.title}"?`
                  : `Edit recurring "${task.title}"?`}
              </h2>
              {dateLabel && (
                <p className="text-xs text-[#444748] dark:text-[#a1a1aa] mt-0.5">
                  {dateLabel} · {task.time}
                </p>
              )}
            </div>
          </div>

          <button
            type="button"
            onClick={onCancel}
            aria-label="Cancel"
            className="w-9 h-9 rounded-full flex items-center justify-center text-[#444748] dark:text-[#a1a1aa] hover:bg-[#f0eee9] dark:hover:bg-[#25262c] transition-colors shrink-0"
          >
            <span className="material-symbols-outlined text-[18px]">close</span>
          </button>
        </div>

        <p className="text-xs sm:text-sm text-[#444748] dark:text-[#d1d5db] leading-relaxed">
          {actionType === 'delete'
            ? 'Do you want to remove only this occurrence or stop all future occurrences?'
            : 'Should this change apply to this occurrence only or to this and all future occurrences?'}
        </p>

        <div className="flex flex-col gap-2.5 pt-1">
          <button
            type="button"
            onClick={() => onSelectScope('this')}
            className="w-full min-h-[44px] px-4 py-3 rounded-xl bg-[#f5f3ee] dark:bg-[#212328] hover:bg-[#eae8e3] dark:hover:bg-[#2a2c33] border border-black/[0.06] dark:border-white/[0.08] text-left text-xs sm:text-sm font-semibold text-[#1b1c19] dark:text-white flex items-center justify-between transition-colors cursor-pointer"
          >
            <span>This occurrence only</span>
            <span className="material-symbols-outlined text-[18px] text-[#444748] dark:text-[#a1a1aa]">
              today
            </span>
          </button>

          <button
            type="button"
            onClick={() => onSelectScope('future')}
            className={`w-full min-h-[44px] px-4 py-3 rounded-xl text-left text-xs sm:text-sm font-semibold flex items-center justify-between transition-colors cursor-pointer ${
              actionType === 'delete'
                ? 'bg-red-600 hover:bg-red-700 text-white shadow-xs'
                : 'bg-[#2e4faa] hover:bg-[#25418f] text-white shadow-xs'
            }`}
          >
            <span>All future occurrences</span>
            <span className="material-symbols-outlined text-[18px]">event_repeat</span>
          </button>
        </div>
      </div>
    </div>
  );
};
