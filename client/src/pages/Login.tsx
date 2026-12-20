import React, { useState } from 'react';
import { useNavigate, Link } from 'react-router-dom';
import { useAuthStore } from '../stores/authStore.js';
import { api } from '../services/api.js';
import { GlassCard } from '../components/ui/GlassCard.js';
import { GradientButton } from '../components/ui/GradientButton.js';
import { Terminal, Lock, Mail, ArrowRight, ShieldAlert, LogOut, X } from 'lucide-react';

export const Login: React.FC = () => {
  const navigate = useNavigate();
  const { user, isAuthenticated, setUser } = useAuthStore();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [isConfirmModalOpen, setIsConfirmModalOpen] = useState(false);
  const [isTransferring, setIsTransferring] = useState(false);
  const [transferError, setTransferError] = useState<string | null>(null);

  React.useEffect(() => {
    if (isAuthenticated && user) {
      if (user.role === 'ADMIN') {
        navigate('/admin', { replace: true });
      } else {
        navigate('/dashboard', { replace: true });
      }
    }
  }, [isAuthenticated, user, navigate]);

  const handleLogin = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    setError(null);
    setErrorCode(null);
    setIsLoading(true);

    try {
      const res = await api.post('/api/auth/login', { email, password });
      if (res.success && res.data?.user) {
        setUser(res.data.user, res.data.token, res.data.sessionId);
        if (res.data.user.role === 'ADMIN') {
          navigate('/admin');
        } else {
          navigate('/dashboard');
        }
      }
    } catch (err: any) {
      setError(err.message || 'Login failed. Please check credentials.');
      setErrorCode(err.code || null);
    } finally {
      setIsLoading(false);
    }
  };

  const handleConfirmLogoutOtherDevice = async () => {
    setTransferError(null);
    setIsTransferring(true);
    try {
      const res = await api.post('/api/auth/logout-other-device', { email, password });
      if (res.success && res.data?.user) {
        setIsConfirmModalOpen(false);
        setUser(res.data.user, res.data.token, res.data.sessionId);
        if (res.data.user.role === 'ADMIN') {
          navigate('/admin');
        } else {
          navigate('/dashboard');
        }
      }
    } catch (err: any) {
      setTransferError(err.message || 'Unable to log out the other device. Please verify your credentials and try again.');
    } finally {
      setIsTransferring(false);
    }
  };

  return (
    <div className="min-h-[85vh] flex items-center justify-center px-4 py-12">
      <div className="max-w-md w-full space-y-6">
        {/* Header */}
        <div className="text-center space-y-2">
          <div className="inline-flex items-center justify-center w-12 h-12 rounded-2xl bg-purple-600/30 border border-purple-500/40 text-purple-400 mb-2">
            <Terminal className="w-6 h-6" />
          </div>
          <h2 className="text-3xl font-extrabold text-white tracking-tight">
            Sign In to CODEBREAK
          </h2>
          <p className="text-xs text-slate-400">
            Enter your credentials to enter the contest arena
          </p>
        </div>

        {/* Login Card */}
        <GlassCard className="p-8">
          {error && (
            <div className="mb-6 p-3.5 rounded-xl bg-rose-950/50 border border-rose-500/40 text-rose-300 text-xs text-center font-medium">
              {errorCode === 'ACCOUNT_ALREADY_ACTIVE' ? (
                <div className="space-y-3">
                  <div className="space-y-1">
                    <div className="font-bold text-rose-200 text-sm">Account Already Active</div>
                    <div className="text-slate-300">This account is already logged in on another device or browser.</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setTransferError(null);
                      setIsConfirmModalOpen(true);
                    }}
                    className="inline-flex items-center justify-center gap-2 px-4 py-2 rounded-xl bg-rose-600/30 hover:bg-rose-600/45 border border-rose-400/50 text-rose-100 font-semibold text-xs transition-all cursor-pointer"
                  >
                    <LogOut className="w-3.5 h-3.5" />
                    <span>Logout from Other Device</span>
                  </button>
                </div>
              ) : (
                <div>{error}</div>
              )}
            </div>
          )}

          <form onSubmit={handleLogin} className="space-y-4">
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">
                Email Address
              </label>
              <div className="relative">
                <Mail className="w-4 h-4 text-slate-400 absolute left-3.5 top-3" />
                <input
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="name@college.edu"
                  className="w-full bg-[#141738] border border-purple-500/25 rounded-xl pl-10 pr-4 py-2.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-purple-400 font-mono"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">
                Password
              </label>
              <div className="relative">
                <Lock className="w-4 h-4 text-slate-400 absolute left-3.5 top-3" />
                <input
                  type="password"
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="••••••••"
                  className="w-full bg-[#141738] border border-purple-500/25 rounded-xl pl-10 pr-4 py-2.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-purple-400 font-mono"
                />
              </div>
            </div>

            <GradientButton
              type="submit"
              className="w-full mt-2"
              isLoading={isLoading}
              rightIcon={<ArrowRight className="w-4 h-4" />}
            >
              Sign In to Arena
            </GradientButton>
          </form>
        </GlassCard>

        {/* Footer link & Register CTA */}
        <div className="text-center space-y-3">
          <p className="text-xs text-slate-400">
            Not registered yet?{' '}
            <Link to="/register" className="text-purple-400 hover:text-purple-300 font-semibold underline">
              Enroll for CODEBREAK 2026
            </Link>
          </p>
          <Link to="/register" className="inline-block w-full">
            <GradientButton type="button" variant="secondary" size="sm" className="w-full">
              Register as Participant
            </GradientButton>
          </Link>
        </div>
      </div>

      {/* Security Confirmation Dialog for Logout From Other Device */}
      {isConfirmModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="security-confirm-title"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-md animate-fadeIn"
        >
          <div className="bg-[#101228] border border-amber-500/40 rounded-3xl p-6 max-w-md w-full shadow-[0_0_50px_rgba(245,158,11,0.25)] space-y-5">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-3">
                <div className="w-11 h-11 rounded-2xl bg-amber-950/60 border border-amber-500/50 flex items-center justify-center text-amber-400 shrink-0">
                  <ShieldAlert className="w-6 h-6" />
                </div>
                <h3 id="security-confirm-title" className="text-lg font-black text-white">
                  Security Confirmation
                </h3>
              </div>
              <button
                type="button"
                disabled={isTransferring}
                onClick={() => setIsConfirmModalOpen(false)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-purple-950/30 transition-colors cursor-pointer"
                aria-label="Close"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="bg-[#141738] p-4 rounded-xl border border-purple-500/20 text-xs text-slate-200 leading-relaxed space-y-3">
              <p>
                Your account is currently active on another device. If you continue, any active contest or program running on that device will be automatically submitted, and you will not be able to continue that attempt again.
              </p>
              <p className="font-semibold text-amber-200">
                Are you sure you want to log out from the other device and continue on this device?
              </p>
            </div>

            {transferError && (
              <div className="p-3 rounded-xl bg-rose-950/50 border border-rose-500/40 text-rose-300 text-xs">
                {transferError}
              </div>
            )}

            <div className="flex flex-col-reverse sm:flex-row items-center justify-end gap-3 pt-1">
              <GradientButton
                type="button"
                variant="secondary"
                size="sm"
                disabled={isTransferring}
                onClick={() => setIsConfirmModalOpen(false)}
                className="w-full sm:w-auto"
              >
                Cancel
              </GradientButton>
              <GradientButton
                type="button"
                variant="danger"
                size="sm"
                isLoading={isTransferring}
                onClick={handleConfirmLogoutOtherDevice}
                className="w-full sm:w-auto"
              >
                Yes, Logout Other Device &amp; Continue
              </GradientButton>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
