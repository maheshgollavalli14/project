import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { GradientButton } from '../components/ui/GradientButton.js';
import { GlassCard } from '../components/ui/GlassCard.js';
import { useAuthStore } from '../stores/authStore.js';
import { useContestStore } from '../stores/contestStore.js';
import { api } from '../services/api.js';
import { Terminal, User, Users, Trophy, Award, ArrowRight, Shield, Zap, Code, Sparkles, CheckCircle } from 'lucide-react';

export const Home: React.FC = () => {
  const { isAuthenticated, user } = useAuthStore();
  const { contest, setContest } = useContestStore();
  const [userQualification, setUserQualification] = useState<any>(null);

  const isParticipant = Boolean(isAuthenticated && user && user.role !== 'ADMIN');
  const isAdmin = Boolean(isAuthenticated && user?.role === 'ADMIN');

  useEffect(() => {
    if (!isParticipant) return;
    let active = true;
    api
      .get('/api/contests/current')
      .then((res) => {
        if (!active) return;
        if (res.success && res.data?.contest) {
          setContest(res.data.contest);
          if (res.data.userQualification) {
            setUserQualification(res.data.userQualification);
          }
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [isParticipant, setContest]);

  const activeRound =
    contest?.rounds?.find((r) => r.status === 'ACTIVE' && !r.isFinalized && !(r as any).isLocked) ||
    contest?.rounds?.find((r) => r.status === 'ACTIVE');
  const canEnterRound3 = isAdmin || Boolean(userQualification?.canAccessRound3);

  const getParticipantCta = (): { to: string; label: string } => {
    if (activeRound && !(activeRound.isFinalized || (activeRound as any).isLocked)) {
      if (activeRound.roundNumber === 1) {
        return { to: '/contest/round-1', label: 'Enter Round 1 Arena' };
      }
      if (activeRound.roundNumber === 2) {
        return { to: '/contest/round-2', label: 'Enter Round 2 Arena' };
      }
      if (activeRound.roundNumber === 3 && canEnterRound3) {
        return { to: '/contest/round-3', label: 'Enter Round 3 (Grand Finale)' };
      }
    }
    return { to: '/dashboard', label: 'Go to Dashboard' };
  };

  const participantCta = getParticipantCta();

  return (
    <div className="relative overflow-hidden">
      {/* Radial purple glow background */}
      <div className="absolute top-0 left-1/2 -translate-x-1/2 w-[1000px] h-[600px] bg-gradient-radial from-purple-700/25 via-indigo-900/10 to-transparent blur-3xl pointer-events-none -z-10" />

      {/* Hero Section */}
      <section className="relative pt-24 pb-20 md:pt-32 md:pb-28">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 text-center">
          {/* Badge */}
          <div className="inline-flex items-center gap-2 px-4 py-1.5 rounded-full bg-purple-900/30 border border-purple-500/30 text-purple-300 text-xs font-mono font-semibold tracking-wider uppercase mb-8 shadow-[0_0_20px_rgba(139,92,246,0.2)] animate-pulse">
            <Sparkles className="w-3.5 h-3.5 text-purple-400" />
            <span>Collegiate Programming Championship 2026</span>
          </div>

          {/* Main Title */}
          <h1 className="text-5xl sm:text-7xl lg:text-8xl font-black tracking-tight mb-6">
            <span className="block text-white drop-shadow-[0_0_40px_rgba(139,92,246,0.3)]">
              CODEBREAK
            </span>
            <span className="text-3xl sm:text-5xl lg:text-6xl font-extrabold bg-gradient-to-r from-purple-400 via-indigo-300 to-purple-500 bg-clip-text text-transparent mt-2 block tracking-normal">
              BREAK THE CODE WITHIN YOU
            </span>
          </h1>

          {/* Tagline description */}
          <p className="max-w-3xl mx-auto text-base sm:text-lg text-slate-300 font-normal leading-relaxed mb-10">
            A high-intensity one-day collegiate programming competition where students compete individually across three escalating rounds of algorithmic warfare.
          </p>

          <p className="text-xs sm:text-sm text-purple-400 font-mono tracking-widest uppercase mb-10 font-bold">
            Compete. Code. Conquer.
          </p>

          {/* Call to Actions */}
          <div className="flex flex-col sm:flex-row items-center justify-center gap-4">
            {isParticipant ? (
              <Link to={participantCta.to}>
                <GradientButton size="lg" rightIcon={<ArrowRight className="w-5 h-5" />}>
                  {participantCta.label}
                </GradientButton>
              </Link>
            ) : isAdmin ? (
              <Link to="/admin">
                <GradientButton size="lg" rightIcon={<ArrowRight className="w-5 h-5" />}>
                  Open Admin Panel
                </GradientButton>
              </Link>
            ) : (
              <Link to="/register">
                <GradientButton size="lg" rightIcon={<ArrowRight className="w-5 h-5" />}>
                  REGISTER NOW
                </GradientButton>
              </Link>
            )}
            <Link to="/about">
              <GradientButton size="lg" variant="secondary">
                LEARN MORE
              </GradientButton>
            </Link>
          </div>

          {/* Cyber stats banner */}
          <div className="mt-16 grid grid-cols-2 md:grid-cols-4 gap-4 max-w-4xl mx-auto">
            <div className="p-4 rounded-2xl bg-[#0d0f22]/70 border border-purple-500/15">
              <div className="text-2xl sm:text-3xl font-black text-white font-mono">3</div>
              <div className="text-xs text-purple-300 uppercase tracking-wider font-semibold mt-1">Escalating Rounds</div>
            </div>
            <div className="p-4 rounded-2xl bg-[#0d0f22]/70 border border-purple-500/15">
              <div className="text-2xl sm:text-3xl font-black text-white font-mono">Solo</div>
              <div className="text-xs text-purple-300 uppercase tracking-wider font-semibold mt-1">Individual Track</div>
            </div>
            <div className="p-4 rounded-2xl bg-[#0d0f22]/70 border border-purple-500/15">
              <div className="text-2xl sm:text-3xl font-black text-white font-mono">Live</div>
              <div className="text-xs text-purple-300 uppercase tracking-wider font-semibold mt-1">Anti-Cheat Guard</div>
            </div>
            <div className="p-4 rounded-2xl bg-[#0d0f22]/70 border border-purple-500/15">
              <div className="text-2xl sm:text-3xl font-black text-white font-mono">100%</div>
              <div className="text-xs text-purple-300 uppercase tracking-wider font-semibold mt-1">Server Authoritative</div>
            </div>
          </div>
        </div>
      </section>

      {/* Feature Information Cards */}
      <section className="py-16 relative">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="text-center mb-12">
            <h2 className="text-3xl sm:text-4xl font-extrabold text-white tracking-tight">
              Competition Structure & Pillars
            </h2>
            <p className="text-sm text-slate-400 mt-2">
              Designed specifically for intense one-day competitive programming
            </p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-8">
            {/* Card 1: 3 Rounds */}
            <GlassCard glow className="space-y-4">
              <div className="w-12 h-12 rounded-xl bg-purple-600/20 border border-purple-500/40 flex items-center justify-center text-purple-400">
                <Terminal className="w-6 h-6" />
              </div>
              <h3 className="text-xl font-bold text-white">3 PROGRESSIVE ROUNDS</h3>
              <p className="text-xs text-slate-300 leading-relaxed">
                Advance through structured competitive tiers: scrambled algorithmic debugging, multi-language code optimization, and the grand competitive finale.
              </p>
              <div className="pt-2 flex flex-col gap-2 text-xs font-mono text-purple-300">
                <div className="flex items-center gap-2">
                  <CheckCircle className="w-3.5 h-3.5 text-purple-400" />
                  <span>R1: Jumbled Code & Debugging</span>
                </div>
                <div className="flex items-center gap-2">
                  <CheckCircle className="w-3.5 h-3.5 text-purple-400" />
                  <span>R2: Algorithmic Optimization</span>
                </div>
                <div className="flex items-center gap-2">
                  <CheckCircle className="w-3.5 h-3.5 text-purple-400" />
                  <span>R3: Grand Algorithmic Arena</span>
                </div>
              </div>
            </GlassCard>

            {/* Card 2: Individual Championship Track */}
            <GlassCard glow className="space-y-4">
              <div className="w-12 h-12 rounded-xl bg-indigo-600/20 border border-indigo-500/40 flex items-center justify-center text-indigo-400">
                <User className="w-6 h-6" />
              </div>
              <h3 className="text-xl font-bold text-white">INDIVIDUAL COMPETITOR TRACK</h3>
              <p className="text-xs text-slate-300 leading-relaxed">
                Compete as a solo programmer across 3 rigorous rounds. Every line of code, score calculation, and ranking is evaluated authoritatively.
              </p>
              <div className="pt-2 flex flex-col gap-2 text-xs font-mono text-indigo-300">
                <div className="flex items-center gap-2">
                  <CheckCircle className="w-3.5 h-3.5 text-indigo-400" />
                  <span>Solo participant championship</span>
                </div>
                <div className="flex items-center gap-2">
                  <CheckCircle className="w-3.5 h-3.5 text-indigo-400" />
                  <span>Real-time code evaluation</span>
                </div>
                <div className="flex items-center gap-2">
                  <CheckCircle className="w-3.5 h-3.5 text-indigo-400" />
                  <span>Server-authoritative scoring</span>
                </div>
              </div>
            </GlassCard>

            {/* Card 3: Recognition & Prizes */}
            <GlassCard glow className="space-y-4">
              <div className="w-12 h-12 rounded-xl bg-purple-600/20 border border-purple-500/40 flex items-center justify-center text-purple-400">
                <Trophy className="w-6 h-6" />
              </div>
              <h3 className="text-xl font-bold text-white">REWARDS & RECOGNITION</h3>
              <p className="text-xs text-slate-300 leading-relaxed">
                Stand out among peers and secure collegiate prestige, configurable cash prizes, trophies, and verifiable certificates.
              </p>
              <div className="pt-2 flex flex-col gap-2 text-xs font-mono text-purple-300">
                <div className="flex items-center gap-2">
                  <CheckCircle className="w-3.5 h-3.5 text-purple-400" />
                  <span>Official verified certificates</span>
                </div>
                <div className="flex items-center gap-2">
                  <CheckCircle className="w-3.5 h-3.5 text-purple-400" />
                  <span>Grand Winner & Runner-up awards</span>
                </div>
                <div className="flex items-center gap-2">
                  <CheckCircle className="w-3.5 h-3.5 text-purple-400" />
                  <span>Public Hall of Fame leaderboard</span>
                </div>
              </div>
            </GlassCard>
          </div>
        </div>
      </section>

      {/* Real-time Architecture Highlight */}
      <section className="py-16 bg-[#060712] border-y border-purple-500/10">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-12 items-center">
            <div>
              <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-purple-950/40 border border-purple-500/30 text-purple-300 text-xs font-mono mb-4">
                <Zap className="w-3.5 h-3.5 text-purple-400" />
                <span>Next-Gen Architecture</span>
              </div>
              <h2 className="text-3xl sm:text-4xl font-extrabold text-white tracking-tight leading-tight mb-6">
                Authoritative Anti-Cheat & Timed Arenas
              </h2>
              <p className="text-slate-300 text-sm leading-relaxed mb-6">
                CODEBREAK enforces real-time browser integrity guards, fullscreen lock, and authoritative server-side round timing across all three tournament stages.
              </p>

              <div className="space-y-4 text-xs text-slate-300">
                <div className="flex items-start gap-3">
                  <div className="p-2 rounded-lg bg-purple-600/20 text-purple-400 mt-0.5">
                    <Shield className="w-4 h-4" />
                  </div>
                  <div>
                    <strong className="text-white block">Anti-Cheating Guard</strong>
                    <span>Continuous audit logging of window blurs, tab switches, and fullscreen exits.</span>
                  </div>
                </div>

                <div className="flex items-start gap-3">
                  <div className="p-2 rounded-lg bg-purple-600/20 text-purple-400 mt-0.5">
                    <Code className="w-4 h-4" />
                  </div>
                  <div>
                    <strong className="text-white block">Isolated Sandbox Execution</strong>
                    <span>Participant code runs in restricted execution workers with memory caps and strict timeouts.</span>
                  </div>
                </div>
              </div>
            </div>

            {/* Mock contest preview card */}
            <div className="bg-[#0e1026] border border-purple-500/30 rounded-3xl p-6 shadow-[0_0_50px_rgba(139,92,246,0.2)]">
              <div className="flex items-center justify-between pb-4 border-b border-purple-500/20 mb-4">
                <div className="flex items-center gap-2">
                  <span className="w-3 h-3 rounded-full bg-rose-500" />
                  <span className="w-3 h-3 rounded-full bg-amber-500" />
                  <span className="w-3 h-3 rounded-full bg-emerald-500" />
                  <span className="text-xs font-mono text-purple-300 ml-2">CODEBREAK Arena</span>
                </div>
                <span className="px-2.5 py-0.5 rounded-full text-[10px] font-mono bg-emerald-500/20 text-emerald-300 border border-emerald-500/40">
                  LIVE SOCKET ACTIVE
                </span>
              </div>

              <div className="space-y-3 font-mono text-xs">
                <div className="bg-[#141738] p-3 rounded-xl border border-purple-500/20 text-purple-200">
                  <span className="text-slate-400">01</span> Anti-Cheat Guard: <span className="text-emerald-400">Active</span> (Fullscreen Secured)
                </div>
                <div className="bg-[#181a42] p-3 rounded-xl border border-indigo-500/30 text-indigo-300 flex items-center justify-between">
                  <div>
                    <span className="text-slate-400">02</span> Problem 3: <span className="text-purple-300 font-bold">In Progress</span>
                  </div>
                  <span className="text-[10px] uppercase tracking-wider bg-purple-500/20 text-purple-300 px-2 py-0.5 rounded border border-purple-500/30">
                    Subarray Harmony
                  </span>
                </div>
                <div className="bg-[#141738] p-3 rounded-xl border border-purple-500/20 text-purple-200">
                  <span className="text-slate-400">03</span> Server Countdown: <span className="text-amber-400 font-bold">00:44:12</span> (Authoritative)
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* CTA Bottom Banner */}
      <section className="py-20 text-center relative">
        <div className="max-w-4xl mx-auto px-4">
          <h2 className="text-3xl sm:text-5xl font-black text-white mb-6">
            Ready to Prove Your Coding Mastery?
          </h2>
          <p className="text-slate-300 text-sm sm:text-base max-w-2xl mx-auto mb-8">
            Enter the competition arena as an individual competitor and test your algorithmic speed and precision.
          </p>
          {isParticipant ? (
            <Link to={participantCta.to}>
              <GradientButton size="lg" className="px-10 py-4 text-lg">
                {participantCta.label}
              </GradientButton>
            </Link>
          ) : isAdmin ? (
            <Link to="/admin">
              <GradientButton size="lg" className="px-10 py-4 text-lg">
                Open Admin Panel
              </GradientButton>
            </Link>
          ) : (
            <Link to="/register">
              <GradientButton size="lg" className="px-10 py-4 text-lg">
                ENTER CODEBREAK 2026
              </GradientButton>
            </Link>
          )}
        </div>
      </section>
    </div>
  );
};
