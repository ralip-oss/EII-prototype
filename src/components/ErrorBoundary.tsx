import React, { Component, ErrorInfo, ReactNode } from 'react';

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
  errorMessage: string;
}

export class ErrorBoundary extends Component<Props, State> {
  public state: State = {
    hasError: false,
    errorMessage: '',
  };

  public static getDerivedStateFromError(error: Error): State {
    return { hasError: true, errorMessage: error.message || 'An unexpected error occurred.' };
  }

  public componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error('Application ErrorBoundary caught:', error, errorInfo);
  }

  public render() {
    if (this.state.hasError) {
      let friendly = 'Something went wrong while syncing your schedule.';
      try {
        const parsed = JSON.parse(this.state.errorMessage);
        if (parsed?.error) {
          friendly = `Sync error (${parsed.operationType || 'operation'}): ${parsed.error}`;
        }
      } catch {
        if (this.state.errorMessage) {
          friendly = this.state.errorMessage;
        }
      }

      return (
        <div className="min-h-screen flex items-center justify-center bg-[#fbf9f4] dark:bg-[#0f0f12] p-6">
          <div className="max-w-md w-full bg-white dark:bg-[#18191d] rounded-2xl p-6 border border-black/[0.08] dark:border-white/[0.1] shadow-lg flex flex-col gap-4">
            <h2 className="font-headline font-semibold text-lg text-[#1b1c19] dark:text-white">
              Unable to complete action
            </h2>
            <p className="text-xs text-[#444748] dark:text-[#a1a1aa] leading-relaxed">
              {friendly}
            </p>
            <button
              type="button"
              onClick={() => this.setState({ hasError: false, errorMessage: '' })}
              className="min-h-[44px] px-4 py-2 rounded-xl bg-[#2e4faa] text-white text-xs font-semibold hover:opacity-90 transition-opacity"
            >
              Try Again
            </button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
