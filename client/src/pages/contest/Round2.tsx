import React, { useEffect, useState, useRef, useCallback } from 'react';
import { api } from '../../services/api.js';
import { runOnJudge } from '../../services/judge.js';
import { useRoundTimeUp } from '../../services/useRoundTimeUp.js';
import { ProblemText } from '../../components/ProblemText.js';
import { JudgeStatus } from '../../components/JudgeStatus.js';
import { useContestSocket } from '../../services/socket.js';
import { useContestStore } from '../../stores/contestStore.js';
import { Question, ContestRound, OptimizationHint } from '../../types/index.js';
import { GlassCard } from '../../components/ui/GlassCard.js';
import { Timer } from '../../components/ui/Timer.js';
import { QuestionNavigator } from '../../components/QuestionNavigator.js';
import { CodeEditor } from '../../components/CodeEditor.js';
import { AntiCheatGuard } from '../../components/AntiCheatGuard.js';
import { GradientButton } from '../../components/ui/GradientButton.js';
import { StatusBadge } from '../../components/ui/StatusBadge.js';
import { TestResultsPanel } from '../../components/TestResultsPanel.js';
import {
  Bookmark,
  Save,
  CheckCircle2,
  ArrowLeft,
  ArrowRight,
  Clock,
  ShieldAlert,
  CheckSquare,
  Gauge,
  Lightbulb,
  Lock,
  Code2,
  ChevronDown,
  ChevronUp,
  Play,
  Send,
} from 'lucide-react';
import { Link, useNavigate } from 'react-router-dom';
import { FinalSubmitModal } from '../../components/FinalSubmitModal.js';

const getAllowedLanguages = (q?: Question): string[] => {
  if (!q) return ['python'];
  if (Array.isArray(q.allowedLanguageList) && q.allowedLanguageList.length > 0) {
    return q.allowedLanguageList;
  }
  const parsed = String(q.allowedLanguages || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => ['python', 'c', 'cpp', 'java'].includes(s));
  return parsed.length > 0 ? parsed : ['python'];
};

const getStarterForLanguage = (q: Question, lang: string): string => {
  if (q.starterCodes && typeof q.starterCodes[lang] === 'string') {
    return q.starterCodes[lang];
  }
  return q.initialCode || '';
};

const initQuestionDrafts = (q: Question): Record<string, string> => {
  const langs = getAllowedLanguages(q);
  const map: Record<string, string> = {};
  for (const lang of langs) {
    if (q.languageDrafts && typeof q.languageDrafts[lang] === 'string') {
      map[lang] = q.languageDrafts[lang];
    } else if (
      q.savedState?.language?.toLowerCase() === lang &&
      typeof q.savedState?.code === 'string' &&
      q.savedState.code.length > 0
    ) {
      map[lang] = q.savedState.code;
    } else {
      map[lang] = getStarterForLanguage(q, lang);
    }
  }
  return map;
};

export const Round2: React.FC = () => {
  const navigate = useNavigate();
  const { contest, setContest, setActiveRound, setRemainingSeconds } = useContestStore();

  const [round, setRound] = useState<ContestRound | null>(null);
  const [questions, setQuestions] = useState<Question[]>([]);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [draftsByQuestion, setDraftsByQuestion] = useState<Record<string, Record<string, string>>>({});
  const [languageByQuestion, setLanguageByQuestion] = useState<Record<string, string>>({});
  const [markedByQuestion, setMarkedByQuestion] = useState<Record<string, boolean>>({});
  const [showInitialCodeRef, setShowInitialCodeRef] = useState(false);
  const [hintsPanelOpen, setHintsPanelOpen] = useState(false);
  const [collapsedUnlockedHints, setCollapsedUnlockedHints] = useState<Record<string, boolean>>({});

  const [isSaving, setIsSaving] = useState(false);
  const [isRunning, setIsRunning] = useState(false);
  const [judgeStatus, setJudgeStatus] = useState<string | null>(null);
  const [timeIsUp, setTimeIsUp] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [unlockingHintOrder, setUnlockingHintOrder] = useState<number | null>(null);
  const [runResults, setRunResults] = useState<any>(null);
  const [submissionFeedback, setSubmissionFeedback] = useState<any>(null);
  const [isFinalModalOpen, setIsFinalModalOpen] = useState(false);
  const [isFinalSubmitting, setIsFinalSubmitting] = useState(false);
  const [submissionComplete, setSubmissionComplete] = useState(false);

  const lastSavedRef = useRef<Map<string, string>>(new Map());
  const [accessError, setAccessError] = useState<{
    code: string;
    message: string;
    startTime?: string;
    endTime?: string;
  } | null>(null);

  useContestSocket(round?.contestId || contest?.id);

  useEffect(() => {
    return () => {
      setActiveRound(null);
    };
  }, [setActiveRound]);

  // Load Round 2 (Algorithmic Optimization Arena) questions & restore saved per-language drafts
  useEffect(() => {
    async function loadRound() {
      try {
        const contestRes = await api.get('/api/contests/current');
        if (contestRes.success && contestRes.data?.contest?.rounds) {
          setContest(contestRes.data.contest);
          const r2 = contestRes.data.contest.rounds.find((r: any) => r.roundNumber === 2);
          if (r2) {
            try {
              const roundDetails = await api.get(`/api/rounds/${r2.id}`);
              if (roundDetails.success && roundDetails.data?.round) {
                setRound(roundDetails.data.round);
                setActiveRound(roundDetails.data.round);
                setRemainingSeconds(roundDetails.data.round.remainingSeconds || 0);
                const qList: Question[] = roundDetails.data.round.questions || [];
                setQuestions(qList);

                const initialDrafts: Record<string, Record<string, string>> = {};
                const initialLangs: Record<string, string> = {};
                const initialMarked: Record<string, boolean> = {};

                for (const q of qList) {
                  const langs = getAllowedLanguages(q);
                  const langDrafts = initQuestionDrafts(q);
                  initialDrafts[q.id] = langDrafts;

                  const savedLang = q.savedState?.language?.toLowerCase();
                  const chosenLang =
                    q.isQuestionSubmitted && q.submittedLanguage && langs.includes(q.submittedLanguage)
                      ? q.submittedLanguage
                      : savedLang && langs.includes(savedLang)
                      ? savedLang
                      : langs[0];

                  initialLangs[q.id] = chosenLang;
                  initialMarked[q.id] = Boolean(q.savedState?.markedForReview);

                  for (const lang of langs) {
                    lastSavedRef.current.set(
                      `${q.id}:${lang}`,
                      JSON.stringify({
                        code: langDrafts[lang] ?? '',
                        language: lang,
                        markedForReview: Boolean(q.savedState?.markedForReview),
                      })
                    );
                  }
                }

                setDraftsByQuestion(initialDrafts);
                setLanguageByQuestion(initialLangs);
                setMarkedByQuestion(initialMarked);
              }
            } catch (err: any) {
              setAccessError({
                code: err.code || (err.statusCode === 403 ? 'FORBIDDEN' : 'ERROR'),
                message: err.message || 'Access to Round 2 is currently restricted.',
                startTime: err.startTime || r2.startTime,
                endTime: err.endTime || r2.endTime,
              });
            }
          }
        }
      } catch (e) {
        console.error('Failed to load Round 2:', e);
      }
    }
    loadRound();
  }, []);

  const currentQ = questions[currentIndex];
  const allowedLangs = getAllowedLanguages(currentQ);
  const currentLanguage = currentQ
    ? languageByQuestion[currentQ.id] || allowedLangs[0]
    : 'python';
  const currentCode = currentQ
    ? draftsByQuestion[currentQ.id]?.[currentLanguage] ?? getStarterForLanguage(currentQ, currentLanguage)
    : '';
  const isMarked = currentQ ? Boolean(markedByQuestion[currentQ.id]) : false;
  const isQuestionLocked = Boolean(currentQ?.isQuestionSubmitted || round?.isFinalized);

  // Debounced autosave for active (questionId, language) buffer
  useEffect(() => {
    if (!currentQ || isQuestionLocked) return;
    const key = `${currentQ.id}:${currentLanguage}`;
    const payload = {
      code: currentCode,
      language: currentLanguage,
      markedForReview: isMarked,
    };
    const serialized = JSON.stringify(payload);
    if (lastSavedRef.current.get(key) === serialized) return;

    const timer = setTimeout(() => {
      if (lastSavedRef.current.get(key) === serialized) return;
      api
        .post(`/api/questions/${currentQ.id}/save`, payload)
        .then(() => {
          lastSavedRef.current.set(key, serialized);
        })
        .catch(() => {});
    }, 1500);

    return () => clearTimeout(timer);
  }, [currentCode, currentLanguage, isMarked, currentQ?.id, isQuestionLocked]);

  const persistDraftNow = async (
    q: Question,
    lang: string,
    codeVal: string,
    markedVal: boolean,
    force = false
  ) => {
    if (q.isQuestionSubmitted || round?.isFinalized) return;
    const key = `${q.id}:${lang}`;
    const payload = {
      code: codeVal,
      language: lang,
      markedForReview: markedVal,
    };
    const serialized = JSON.stringify(payload);
    if (!force && lastSavedRef.current.get(key) === serialized) return;
    await api.post(`/api/questions/${q.id}/save`, payload);
    lastSavedRef.current.set(key, serialized);
  };

  // Keep latest state in ref so AntiCheatGuard callbacks stay referentially stable across renders
  const saveStateRef = useRef({ currentQ, currentLanguage, currentCode, isMarked, isQuestionLocked, round });
  saveStateRef.current = { currentQ, currentLanguage, currentCode, isMarked, isQuestionLocked, round };

  const handleBeforeFullscreenExit = useCallback(async () => {
    const { currentQ: q, currentLanguage: lang, currentCode: codeVal, isMarked: markedVal, isQuestionLocked: locked, round: r } = saveStateRef.current;
    if (!q || locked || r?.isFinalized) return;
    const key = `${q.id}:${lang}`;
    const payload = { code: codeVal, language: lang, markedForReview: markedVal };
    try {
      await api.post(`/api/questions/${q.id}/save`, payload);
      lastSavedRef.current.set(key, JSON.stringify(payload));
    } catch {
      // Non-blocking save before fullscreen exit
    }
  }, []);

  const handleAutoSubmit = useCallback(() => {
    setSubmissionComplete(true);
    setTimeout(() => navigate('/dashboard'), 2500);
  }, [navigate]);

  // When the clock hits zero, save the last edits; the server then grades all saved work
  useRoundTimeUp(round?.id, async () => {
    await handleBeforeFullscreenExit();
    setTimeIsUp(true);
    setSubmissionComplete(true);
    setTimeout(() => navigate('/dashboard'), 5000);
  });

  const handleLanguageSwitch = async (nextLang: string) => {
    if (!currentQ || isQuestionLocked) return;
    if (!allowedLangs.includes(nextLang) || nextLang === currentLanguage) return;

    const prevLang = currentLanguage;
    const prevCode = currentCode;
    const markedVal = isMarked;

    // Update active language immediately & preserve independent buffer for prevLang
    setLanguageByQuestion((prev) => ({ ...prev, [currentQ.id]: nextLang }));
    setRunResults(null);

    try {
      await persistDraftNow(currentQ, prevLang, prevCode, markedVal);
      const nextCode =
        draftsByQuestion[currentQ.id]?.[nextLang] ?? getStarterForLanguage(currentQ, nextLang);
      await persistDraftNow(currentQ, nextLang, nextCode, markedVal, true);
    } catch {
      // Non-blocking save; local state stays intact
    }
  };

  const handleCodeChange = (newVal: string) => {
    if (!currentQ || isQuestionLocked) return;
    setDraftsByQuestion((prev) => ({
      ...prev,
      [currentQ.id]: {
        ...(prev[currentQ.id] || {}),
        [currentLanguage]: newVal,
      },
    }));
  };

  const handleSelectQuestion = (idx: number) => {
    if (idx === currentIndex || idx < 0 || idx >= questions.length) return;
    if (currentQ && !isQuestionLocked) {
      persistDraftNow(currentQ, currentLanguage, currentCode, isMarked).catch(() => {});
    }
    setCurrentIndex(idx);
    setRunResults(null);
    setSubmissionFeedback(null);
    setShowInitialCodeRef(false);
    setHintsPanelOpen(false);
  };

  const handleSaveState = async () => {
    if (!currentQ || isQuestionLocked) return;
    setIsSaving(true);
    try {
      await persistDraftNow(currentQ, currentLanguage, currentCode, isMarked, true);
    } catch (e) {
      console.error('Autosave error:', e);
    } finally {
      setIsSaving(false);
    }
  };

  const handleUnlockHint = async (order: number) => {
    if (!currentQ || isQuestionLocked || unlockingHintOrder !== null) return;
    setUnlockingHintOrder(order);
    try {
      const res = await api.post(`/api/questions/${currentQ.id}/hints/${order}/unlock`);
      if (res.success && res.data?.hint) {
        const unlockedHint = res.data.hint as OptimizationHint;
        const nextTotalPenalty = Number(res.data.totalHintPenalty ?? currentQ.totalHintPenalty ?? 0);
        setQuestions((prev) =>
          prev.map((q) => {
            if (q.id !== currentQ.id) return q;
            const currentHints = Array.isArray(q.hints) ? (q.hints as OptimizationHint[]) : [];
            const updatedHints = currentHints.map((h) =>
              h.order === unlockedHint.order
                ? { ...h, unlocked: true, text: unlockedHint.text }
                : h
            );
            return {
              ...q,
              hints: updatedHints,
              totalHintPenalty: nextTotalPenalty,
            };
          })
        );
      }
    } catch (err: any) {
      setSubmissionFeedback({ error: err.message || 'Unable to unlock hint' });
    } finally {
      setUnlockingHintOrder(null);
    }
  };

  const handleRunCode = async (editorCode: string, lang: string) => {
    if (!currentQ || isQuestionLocked) return;
    setIsRunning(true);
    setRunResults(null);
    setSubmissionFeedback(null);
    try {
      await persistDraftNow(currentQ, lang, editorCode, isMarked).catch(() => {});
      const res = await runOnJudge(currentQ.id, 'run', {
        language: lang,
        code: editorCode,
      }, setJudgeStatus);
      if (res.success && res.data) {
        setRunResults(res.data);
      }
    } catch (err: any) {
      setRunResults({ error: err.message || 'Execution failed' });
    } finally {
      setIsRunning(false);
    }
  };

  const handleSubmitQuestion = async (editorCode: string, lang: string) => {
    if (!currentQ || isQuestionLocked) return;
    setIsSubmitting(true);
    setSubmissionFeedback(null);
    try {
      await persistDraftNow(currentQ, lang, editorCode, isMarked, true).catch(() => {});
      const res = await runOnJudge(currentQ.id, 'submit', {
        language: lang,
        code: editorCode,
      }, setJudgeStatus);
      if (res.success) {
        setQuestions((prev) =>
          prev.map((q) =>
            q.id === currentQ.id
              ? {
                  ...q,
                  isQuestionSubmitted: true,
                  submittedLanguage: lang,
                }
              : q
          )
        );
        setSubmissionFeedback({
          submitted: true,
          language: lang,
        });
      }
    } catch (err: any) {
      setSubmissionFeedback({ error: err.message || 'Submission failed' });
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleFinalSubmit = async () => {
    if (!round) return;
    setIsFinalSubmitting(true);
    try {
      if (currentQ && !isQuestionLocked) {
        await persistDraftNow(currentQ, currentLanguage, currentCode, isMarked, true).catch(() => {});
      }
      const res = await api.post(`/api/rounds/${round.id}/finalize`);
      if (res.success) {
        setSubmissionComplete(true);
        setTimeout(() => {
          navigate('/dashboard');
        }, 2200);
      }
    } catch (err: any) {
      alert(err.message || 'Failed to finalize round');
    } finally {
      setIsFinalSubmitting(false);
      setIsFinalModalOpen(false);
    }
  };

  const isQuestionAttempted = (q: Question): boolean => {
    if (q.isQuestionSubmitted) return true;
    const drafts = draftsByQuestion[q.id];
    const langs = getAllowedLanguages(q);
    if (drafts) {
      return langs.some((lang) => {
        const current = (drafts[lang] || '').trim();
        const starter = getStarterForLanguage(q, lang).trim();
        return current.length > 0 && current !== starter;
      });
    }
    return Boolean(q.savedState?.code && q.savedState.code.trim().length > 0);
  };

  const submittedIndices: number[] = [];
  const unsubmittedIndices: number[] = [];
  questions.forEach((q, idx) => {
    if (isQuestionAttempted(q)) {
      submittedIndices.push(idx + 1);
    } else {
      unsubmittedIndices.push(idx + 1);
    }
  });

  if (submissionComplete) {
    return (
      <div className="min-h-[80vh] flex items-center justify-center px-4">
        <GlassCard glow className="max-w-xl w-full p-8 text-center space-y-6 border border-emerald-500/40">
          <div className="mx-auto w-16 h-16 rounded-2xl flex items-center justify-center bg-emerald-950/60 border border-emerald-500/40">
            <CheckCircle2 className="w-8 h-8 text-emerald-400" />
          </div>
          <div className="space-y-2">
            <span className="text-xs font-mono font-bold uppercase tracking-wider text-emerald-400">
              Submission Confirmed
            </span>
            <h2 className="text-2xl font-black text-white">
              {timeIsUp ? "Time's up. Your work is saved" : 'Round 2 Submitted Successfully'}
            </h2>
            <p className="text-sm font-medium text-slate-200">
              {timeIsUp
                ? 'Everything you saved is being graded now. You do not need to do anything.'
                : 'This round is now locked and cannot be reopened.'}
            </p>
            <p className="text-xs text-slate-400 pt-2">
              Redirecting you to the dashboard...
            </p>
          </div>
          <div className="pt-4 border-t border-purple-500/15 flex items-center justify-center">
            <Link to="/dashboard">
              <GradientButton size="md" variant="primary" leftIcon={<ArrowLeft className="w-4 h-4" />}>
                Go to Dashboard
              </GradientButton>
            </Link>
          </div>
        </GlassCard>
      </div>
    );
  }

  if (accessError) {
    const isLocked = accessError.code === 'ROUND_LOCKED' || accessError.code === 'ROUND_SUBMITTED';
    const isNotStarted = accessError.code === 'ROUND_NOT_STARTED';
    const isCompleted = accessError.code === 'ROUND_COMPLETED';

    return (
      <div className="min-h-[80vh] flex items-center justify-center px-4">
        <GlassCard glow className="max-w-xl w-full p-8 text-center space-y-6 border border-purple-500/30">
          <div className="mx-auto w-16 h-16 rounded-2xl flex items-center justify-center bg-purple-950/60 border border-purple-500/30">
            {isLocked ? (
              <CheckCircle2 className="w-8 h-8 text-emerald-400" />
            ) : isNotStarted ? (
              <Clock className="w-8 h-8 text-purple-400" />
            ) : isCompleted ? (
              <CheckCircle2 className="w-8 h-8 text-slate-400" />
            ) : (
              <ShieldAlert className="w-8 h-8 text-rose-400" />
            )}
          </div>

          <div className="space-y-2">
            <span className="text-xs font-mono font-bold uppercase tracking-wider text-purple-400">
              Round 2 • Algorithmic Optimization Arena
            </span>
            <h2 className="text-2xl font-black text-white">
              {isLocked
                ? 'Round 2 Submitted & Locked'
                : isNotStarted
                ? 'Round 2 Has Not Started Yet'
                : isCompleted
                ? 'Round 2 Has Concluded'
                : 'Arena Unavailable'}
            </h2>
            <p className="text-xs text-slate-300 leading-relaxed max-w-md mx-auto">
              {isLocked
                ? 'This round has already been submitted and is locked. You cannot reopen or view questions from this round.'
                : accessError.message}
            </p>
          </div>

          <div className="pt-4 border-t border-purple-500/15 flex items-center justify-center gap-3">
            <Link to="/dashboard">
              <GradientButton size="md" variant="secondary" leftIcon={<ArrowLeft className="w-4 h-4" />}>
                Return to Dashboard
              </GradientButton>
            </Link>
          </div>
        </GlassCard>
      </div>
    );
  }

  const hintsList: OptimizationHint[] = Array.isArray(currentQ?.hints)
    ? (currentQ.hints as OptimizationHint[]).slice().sort((a, b) => a.order - b.order)
    : [];
  const starterReference = currentQ ? getStarterForLanguage(currentQ, currentLanguage) : '';

  return (
    <div className="max-w-[1440px] mx-auto px-4 sm:px-6 lg:px-8 py-6 space-y-5">
      <JudgeStatus text={judgeStatus} />
      {round && (
        <AntiCheatGuard
          contestId={round.contestId}
          roundId={round.id}
          questionId={currentQ?.id}
          allowEditorPaste={false}
          initialExitCount={(round as any).fullscreenExitCount || 0}
          onBeforeFullscreenExit={handleBeforeFullscreenExit}
          onAutoSubmit={handleAutoSubmit}
        />
      )}

      {/* Top Header Bar */}
      <div className="flex flex-col sm:flex-row items-center justify-between gap-4 bg-[#0a0c20] p-4 rounded-2xl border border-purple-500/20 shadow-xl">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-purple-600/30 border border-purple-500/40 flex items-center justify-center text-purple-300 font-mono font-bold">
            R2
          </div>
          <div>
            <h2 className="text-base font-bold text-white leading-tight flex items-center gap-2">
              <span>{round?.title || 'Round 2: Algorithmic Optimization Arena'}</span>
            </h2>
            <span className="text-xs font-mono text-purple-400">
              Question {questions.length > 0 ? currentIndex + 1 : 0} of {questions.length} • {currentQ?.points || 0} Max Points
            </span>
          </div>
        </div>

        {/* Timer & Actions */}
        <div className="flex flex-wrap items-center gap-2.5">
          <Timer />

          {currentQ && !isQuestionLocked && (
            <button
              onClick={() => {
                const nextMarked = !isMarked;
                setMarkedByQuestion((prev) => ({ ...prev, [currentQ.id]: nextMarked }));
                persistDraftNow(currentQ, currentLanguage, currentCode, nextMarked, true).catch(() => {});
              }}
              className={`flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-semibold border transition-colors ${
                isMarked
                  ? 'bg-amber-500/20 text-amber-300 border-amber-500/40'
                  : 'bg-[#141635] text-slate-400 border-purple-500/20 hover:text-white'
              }`}
            >
              <Bookmark className="w-3.5 h-3.5" />
              <span>{isMarked ? 'Marked' : 'Mark'}</span>
            </button>
          )}

          {currentQ && !isQuestionLocked && (
            <button
              onClick={handleSaveState}
              disabled={isSaving}
              className="flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-semibold border border-purple-500/25 bg-[#141635] text-purple-200 hover:bg-purple-900/40 transition-colors disabled:opacity-50"
            >
              <Save className="w-3.5 h-3.5" />
              <span>{isSaving ? 'Saving...' : 'Save Draft'}</span>
            </button>
          )}

          {round?.isFinalized ? (
            <div className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-bold text-emerald-300 bg-emerald-950/60 border border-emerald-500/40 font-mono">
              <CheckCircle2 className="w-3.5 h-3.5" />
              <span>Answers Sealed &amp; Finalized</span>
            </div>
          ) : (
            <button
              onClick={() => setIsFinalModalOpen(true)}
              className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-bold text-white bg-gradient-to-r from-rose-600 to-purple-600 hover:from-rose-500 hover:to-purple-500 border border-rose-500/30 shadow-md shadow-rose-950/50 transition-all"
            >
              <CheckSquare className="w-3.5 h-3.5" />
              <span>Final Submit</span>
            </button>
          )}
        </div>
      </div>

      {/* Main Split Optimization Workspace */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        {/* Left Column: Problem Statement, Complexity Target, Starter Reference, Hints, Navigator */}
        <div className="lg:col-span-5 space-y-4">
          {currentQ ? (
            <GlassCard className="p-5 space-y-4">
              {/* Title & Meta */}
              <div className="flex items-start justify-between gap-3 border-b border-purple-500/15 pb-3">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[11px] font-mono font-bold uppercase tracking-wider text-purple-400">
                      Question {currentIndex + 1}
                    </span>
                    {currentQ.isQuestionSubmitted && (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-950/60 border border-emerald-500/40 text-emerald-300 text-[10px] font-mono font-bold">
                        <Lock className="w-3 h-3" />
                        Submitted ({(currentQ.submittedLanguage || currentLanguage).toUpperCase()})
                      </span>
                    )}
                  </div>
                  <h3 className="text-lg font-bold text-white">{currentQ.title}</h3>
                </div>
                <StatusBadge status={currentQ.difficulty} size="sm" />
              </div>

              {/* Complexity & Execution Constraints Strip */}
              <div className="grid grid-cols-2 gap-2.5 text-xs">
                {currentQ.initialTimeComplexity && (
                  <div className="p-2.5 rounded-xl bg-[#0d0f24] border border-amber-500/20">
                    <div className="text-[10px] font-mono uppercase text-slate-400">Initial Complexity</div>
                    <div className="font-mono font-bold text-amber-300 mt-0.5">
                      {currentQ.initialTimeComplexity}
                      {currentQ.initialSpaceComplexity ? ` / ${currentQ.initialSpaceComplexity}` : ''}
                    </div>
                  </div>
                )}
                {currentQ.targetTimeComplexity && (
                  <div className="p-2.5 rounded-xl bg-[#0d0f24] border border-emerald-500/20">
                    <div className="text-[10px] font-mono uppercase text-slate-400">Target Complexity</div>
                    <div className="font-mono font-bold text-emerald-300 mt-0.5">
                      {currentQ.targetTimeComplexity}
                      {currentQ.targetSpaceComplexity ? ` / ${currentQ.targetSpaceComplexity}` : ''}
                    </div>
                  </div>
                )}
                <div className="p-2.5 rounded-xl bg-[#0d0f24] border border-purple-500/20">
                  <div className="text-[10px] font-mono uppercase text-slate-400">Time Limit</div>
                  <div className="font-mono font-semibold text-purple-200 mt-0.5">
                    {currentQ.timeLimitMs} ms
                  </div>
                </div>
                <div className="p-2.5 rounded-xl bg-[#0d0f24] border border-purple-500/20">
                  <div className="text-[10px] font-mono uppercase text-slate-400">Memory Limit</div>
                  <div className="font-mono font-semibold text-purple-200 mt-0.5">
                    {currentQ.memoryLimitMb} MB
                  </div>
                </div>
              </div>

              {/* Problem Description */}
              <div className="space-y-3 text-xs text-slate-200 leading-relaxed whitespace-pre-wrap select-none">
                <div><ProblemText text={currentQ.description} /></div>

                {currentQ.inputFormat && (
                  <div className="p-3 rounded-xl bg-[#101228] border border-purple-500/15 space-y-1">
                    <div className="font-mono font-bold text-purple-300 text-[11px] uppercase">Input Format</div>
                    <div className="text-slate-300">{currentQ.inputFormat}</div>
                  </div>
                )}

                {currentQ.outputFormat && (
                  <div className="p-3 rounded-xl bg-[#101228] border border-purple-500/15 space-y-1">
                    <div className="font-mono font-bold text-purple-300 text-[11px] uppercase">Output Format</div>
                    <div className="text-slate-300">{currentQ.outputFormat}</div>
                  </div>
                )}

                {currentQ.constraints && (
                  <div className="p-3 rounded-xl bg-[#101228] border border-purple-500/15 space-y-1">
                    <div className="font-mono font-bold text-purple-300 text-[11px] uppercase">Constraints</div>
                    <div className="font-mono text-slate-300">{currentQ.constraints}</div>
                  </div>
                )}
              </div>

              {/* Initial Inefficient Code Reference Toggle */}
              {starterReference && (
                <div className="rounded-xl bg-[#0d0f24] border border-purple-500/20 overflow-hidden">
                  <button
                    type="button"
                    onClick={() => setShowInitialCodeRef((v) => !v)}
                    className="w-full px-3.5 py-2.5 flex items-center justify-between text-xs font-semibold text-purple-200 hover:bg-purple-950/30 transition-colors"
                  >
                    <span className="flex items-center gap-2">
                      <Code2 className="w-4 h-4 text-purple-400" />
                      Initial Inefficient Program ({currentLanguage.toUpperCase()})
                    </span>
                    {showInitialCodeRef ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
                  </button>
                  {showInitialCodeRef && (
                    <pre className="p-3 border-t border-purple-500/15 text-[11px] font-mono text-slate-300 overflow-x-auto max-h-56 select-none bg-[#080918]">
                      <code>{starterReference}</code>
                    </pre>
                  )}
                </div>
              )}

              {/* Collapsible Optimization Hints Panel (Independent Unlock, Hidden Until Clicked) */}
              {hintsList.length > 0 && (
                <div className="rounded-2xl bg-[#0d0f24] border border-amber-500/25 overflow-hidden">
                  <button
                    type="button"
                    onClick={() => setHintsPanelOpen((v) => !v)}
                    className="w-full px-3.5 py-2.5 flex items-center justify-between text-xs hover:bg-amber-950/20 transition-colors cursor-pointer"
                  >
                    <span className="font-bold text-amber-300 flex items-center gap-1.5">
                      <Lightbulb className="w-4 h-4" />
                      Optimization Hints
                    </span>
                    <div className="flex items-center gap-2.5">
                      <span className="text-[11px] font-mono text-amber-400">
                        Penalty Used: {currentQ.totalHintPenalty ?? 0} pts
                      </span>
                      {hintsPanelOpen ? (
                        <ChevronUp className="w-4 h-4 text-amber-300" />
                      ) : (
                        <ChevronDown className="w-4 h-4 text-amber-300" />
                      )}
                    </div>
                  </button>

                  {hintsPanelOpen && (
                    <div className="px-3.5 pb-3.5 pt-1 space-y-2 border-t border-amber-500/15">
                      {hintsList.map((hint) => {
                        const hintKey = `${currentQ.id}:${hint.order}`;
                        const isUnlockedCollapsed = Boolean(collapsedUnlockedHints[hintKey]);
                        const canUnlock = !hint.unlocked && !isQuestionLocked;

                        if (hint.unlocked) {
                          return (
                            <div
                              key={hint.order}
                              className="rounded-xl border text-xs bg-amber-950/20 border-amber-500/30 text-amber-100"
                            >
                              <button
                                type="button"
                                onClick={() =>
                                  setCollapsedUnlockedHints((prev) => ({
                                    ...prev,
                                    [hintKey]: !prev[hintKey],
                                  }))
                                }
                                className="w-full p-2.5 flex items-center justify-between gap-2 text-left cursor-pointer"
                              >
                                <span className="font-mono font-bold text-amber-300">
                                  Hint {hint.order} (-{hint.penalty} pts) – UNLOCKED
                                </span>
                                <div className="flex items-center gap-1.5">
                                  <span className="text-[10px] font-mono uppercase text-emerald-400 font-bold">
                                    {isUnlockedCollapsed ? 'Show' : 'Hide'}
                                  </span>
                                  {isUnlockedCollapsed ? (
                                    <ChevronDown className="w-3.5 h-3.5 text-amber-300" />
                                  ) : (
                                    <ChevronUp className="w-3.5 h-3.5 text-amber-300" />
                                  )}
                                </div>
                              </button>
                              {!isUnlockedCollapsed && hint.text && (
                                <p className="px-2.5 pb-2.5 pt-1 border-t border-amber-500/15 text-slate-200 leading-relaxed">
                                  {hint.text}
                                </p>
                              )}
                            </div>
                          );
                        }

                        return (
                          <button
                            key={hint.order}
                            type="button"
                            disabled={!canUnlock || unlockingHintOrder !== null}
                            onClick={() => handleUnlockHint(hint.order)}
                            className="w-full p-2.5 rounded-xl border text-xs bg-[#12142f] border-purple-500/15 hover:border-amber-500/40 text-slate-300 flex items-center justify-between gap-2 disabled:opacity-45 disabled:cursor-not-allowed transition-colors cursor-pointer"
                          >
                            <span className="font-mono font-bold text-amber-300">
                              [ Hint {hint.order} (-{hint.penalty} pts) ]
                            </span>
                            <span className="text-[11px] font-mono text-amber-200">
                              {unlockingHintOrder === hint.order
                                ? 'Unlocking...'
                                : '🔒 Click to reveal'}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* Previous / Next Navigation */}
              <div className="pt-2 border-t border-purple-500/15 flex items-center justify-between gap-2">
                <button
                  type="button"
                  disabled={currentIndex === 0}
                  onClick={() => handleSelectQuestion(currentIndex - 1)}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#141635] border border-purple-500/20 text-xs text-slate-300 hover:text-white disabled:opacity-40"
                >
                  <ArrowLeft className="w-3.5 h-3.5" />
                  <span>Previous</span>
                </button>
                <span className="text-[11px] font-mono text-slate-400">
                  {currentIndex + 1} / {questions.length}
                </span>
                <button
                  type="button"
                  disabled={currentIndex >= questions.length - 1}
                  onClick={() => handleSelectQuestion(currentIndex + 1)}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#141635] border border-purple-500/20 text-xs text-slate-300 hover:text-white disabled:opacity-40"
                >
                  <span>Next</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              </div>
            </GlassCard>
          ) : (
            <GlassCard className="p-8 text-center text-sm text-slate-400">
              Loading Round 2 Optimization questions...
            </GlassCard>
          )}

          <QuestionNavigator
            questions={questions}
            currentQuestionIndex={currentIndex}
            onSelectQuestion={handleSelectQuestion}
            isAttempted={isQuestionAttempted}
          />
        </div>

        {/* Right Column: Language-Restricted Monaco CodeEditor & Sample Console */}
        <div className="lg:col-span-7 space-y-4">
          {currentQ && (
            <>
              <div className="h-[580px]">
                <CodeEditor
                  key={`${currentQ.id}-${currentLanguage}`}
                  initialCode={currentCode}
                  language={currentLanguage}
                  allowedLanguages={allowedLangs}
                  onLanguageChange={handleLanguageSwitch}
                  onChange={handleCodeChange}
                  onRun={isQuestionLocked ? undefined : handleRunCode}
                  onSubmit={isQuestionLocked ? undefined : handleSubmitQuestion}
                  isRunning={isRunning}
                  isSubmitting={isSubmitting}
                  readOnly={isQuestionLocked}
                  allowPaste={false}
                />
              </div>

              {/* Action Fallback Strip & Locked Info */}
              <div className="flex flex-wrap items-center justify-between gap-3 bg-[#0a0c20] px-4 py-3 rounded-2xl border border-purple-500/20 text-xs">
                <div className="flex items-center gap-2 text-slate-300 font-mono">
                  <Gauge className="w-4 h-4 text-purple-400" />
                  <span>
                    Enabled Languages:{' '}
                    <strong className="text-purple-200">{allowedLangs.map((l) => l.toUpperCase()).join(', ')}</strong>
                  </span>
                </div>
                {!isQuestionLocked ? (
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={isRunning || isSubmitting}
                      onClick={() => handleRunCode(currentCode, currentLanguage)}
                      className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#141635] hover:bg-purple-900/40 text-purple-200 border border-purple-500/30 font-semibold disabled:opacity-50"
                    >
                      <Play className="w-3.5 h-3.5 text-emerald-400" />
                      <span>{isRunning ? 'Running...' : 'Run Code'}</span>
                    </button>
                    <button
                      type="button"
                      disabled={isRunning || isSubmitting}
                      onClick={() => handleSubmitQuestion(currentCode, currentLanguage)}
                      className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-gradient-to-r from-purple-600 to-indigo-600 hover:from-purple-500 hover:to-indigo-500 text-white font-semibold disabled:opacity-50"
                    >
                      <Send className="w-3.5 h-3.5" />
                      <span>{isSubmitting ? 'Submitting...' : 'Submit Solution'}</span>
                    </button>
                  </div>
                ) : (
                  <div className="flex items-center gap-1.5 text-emerald-300 font-mono font-semibold">
                    <Lock className="w-3.5 h-3.5" />
                    <span>Question locked in {(currentQ.submittedLanguage || currentLanguage).toUpperCase()}</span>
                  </div>
                )}
              </div>

              {/* Submission Confirmation / Error */}
              {submissionFeedback && (
                <GlassCard className="p-4 border border-purple-500/30">
                  {submissionFeedback.submitted && (
                    <div className="flex items-center gap-2.5 text-xs text-emerald-300 font-medium">
                      <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                      <span>
                        Solution submitted and locked in{' '}
                        <strong className="font-mono uppercase">{submissionFeedback.language}</strong>. Your submission has been recorded for evaluation.
                      </span>
                    </div>
                  )}
                  {submissionFeedback.error && (
                    <div className="text-xs font-mono text-rose-300 bg-rose-950/30 p-2.5 rounded-lg border border-rose-500/30">
                      {submissionFeedback.error}
                    </div>
                  )}
                </GlassCard>
              )}

              {/* Public Sample Test Results Drawer */}
              {runResults && (
                <GlassCard className="p-4 space-y-3 border border-purple-500/25">
                  {runResults.optimizationMessage && (
                    <div
                      data-testid="optimization-status-banner"
                      className={`p-3 rounded-xl border text-xs font-mono font-semibold ${
                        runResults.optimizationStatus === 'OPTIMIZATION_SUCCESSFUL'
                          ? 'bg-emerald-950/35 border-emerald-500/45 text-emerald-200'
                          : runResults.optimizationStatus === 'OPTIMIZATION_NOT_SATISFIED'
                          ? 'bg-amber-950/40 border-amber-500/45 text-amber-200'
                          : 'bg-rose-950/35 border-rose-500/45 text-rose-200'
                      }`}
                    >
                      {runResults.optimizationMessage}
                    </div>
                  )}
                  <TestResultsPanel results={runResults} title="Public Sample Test Results" />
                </GlassCard>
              )}
            </>
          )}
        </div>
      </div>

      {/* Final Round Submission Confirmation Modal */}
      <FinalSubmitModal
        isOpen={isFinalModalOpen}
        onClose={() => setIsFinalModalOpen(false)}
        onConfirm={handleFinalSubmit}
        roundTitle={round?.title || 'Round 2: Algorithmic Optimization Arena'}
        roundNumber={2}
        totalQuestions={questions.length}
        submittedIndices={submittedIndices}
        unsubmittedIndices={unsubmittedIndices}
        isSubmitting={isFinalSubmitting}
      />
    </div>
  );
};
