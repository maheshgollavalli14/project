import React, { useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { api } from '../services/api.js';
import { GlassCard } from '../components/ui/GlassCard.js';
import { GradientButton } from '../components/ui/GradientButton.js';
import { Lock, ShieldCheck, AlertTriangle, ArrowLeft, CheckCircle2 } from 'lucide-react';

export const ResetPassword: React.FC = () => {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const token = searchParams.get('token') || '';

  const [isVerifying, setIsVerifying] = useState(true);
  const [tokenValid, setTokenValid] = useState(false);
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    async function verify() {
      if (!token) {
        if (active) {
          setTokenValid(false);
          setError('Password reset token is missing.');
          setIsVerifying(false);
        }
        return;
      }

      try {
        await api.get(`/api/auth/reset-password/verify?token=${encodeURIComponent(token)}`);
        if (active) {
          setTokenValid(true);
          setError(null);
        }
      } catch (err: any) {
        if (active) {
          setTokenValid(false);
          setError(err.message || 'This password reset link is invalid or has expired.');
        }
      } finally {
        if (active) {
          setIsVerifying(false);
        }
      }
    }
    verify();
    return () => {
      active = false;
    };
  }, [token]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (newPassword.length < 6) {
      setError('Password must be at least 6 characters.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setError('Passwords do not match.');
      return;
    }

    setIsSubmitting(true);
    try {
      const res = await api.post('/api/auth/reset-password', {
        token,
        newPassword,
        confirmPassword,
      });
      setSuccessMessage(
        res.message || 'Your password has been reset successfully. Redirecting to login...'
      );
      setTimeout(() => {
        navigate('/login', { replace: true });
      }, 2200);
    } catch (err: any) {
      setError(err.message || 'Unable to reset password. The reset link may have expired.');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="min-h-[85vh] flex items-center justify-center px-4 py-12">
      <div className="max-w-md w-full space-y-6">
        <div className="text-center space-y-2">
          <div className="inline-flex items-center justify-center w-12 h-12 rounded-2xl bg-purple-600/30 border border-purple-500/40 text-purple-400 mb-2">
            <ShieldCheck className="w-6 h-6" />
          </div>
          <h2 className="text-3xl font-extrabold text-white tracking-tight">
            Set New Password
          </h2>
          <p className="text-xs text-slate-400">
            Choose a strong password for your CODEBREAK account
          </p>
        </div>

        <GlassCard className="p-8 space-y-5">
          {isVerifying ? (
            <div className="text-center py-6 space-y-3">
              <div className="w-8 h-8 border-2 border-purple-500 border-t-transparent rounded-full animate-spin mx-auto" />
              <p className="text-xs text-slate-300">Verifying reset link...</p>
            </div>
          ) : successMessage ? (
            <div className="space-y-4 text-center py-2">
              <div className="w-12 h-12 mx-auto rounded-2xl bg-emerald-950/60 border border-emerald-500/40 flex items-center justify-center text-emerald-400">
                <CheckCircle2 className="w-6 h-6" />
              </div>
              <p className="text-xs sm:text-sm text-emerald-200 leading-relaxed">{successMessage}</p>
              <Link to="/login" className="block pt-2">
                <GradientButton size="md" className="w-full">
                  Sign In Now
                </GradientButton>
              </Link>
            </div>
          ) : !tokenValid ? (
            <div className="space-y-4 text-center py-2">
              <div className="p-3.5 rounded-xl bg-rose-950/50 border border-rose-500/40 text-rose-300 text-xs flex items-center justify-center gap-2">
                <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
                <span>{error || 'Invalid or expired reset link.'}</span>
              </div>
              <div className="flex flex-col gap-2 pt-2">
                <Link to="/forgot-password">
                  <GradientButton size="md" className="w-full">
                    Request New Reset Link
                  </GradientButton>
                </Link>
                <Link to="/login">
                  <GradientButton variant="secondary" size="md" className="w-full" leftIcon={<ArrowLeft className="w-4 h-4" />}>
                    Back to Sign In
                  </GradientButton>
                </Link>
              </div>
            </div>
          ) : (
            <form onSubmit={handleSubmit} className="space-y-5">
              {error && (
                <div className="p-3.5 rounded-xl bg-rose-950/50 border border-rose-500/40 text-rose-300 text-xs text-center">
                  {error}
                </div>
              )}

              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1.5">
                  New Password
                </label>
                <div className="relative">
                  <Lock className="w-4 h-4 text-slate-400 absolute left-3.5 top-3" />
                  <input
                    type="password"
                    required
                    minLength={6}
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    placeholder="At least 6 characters"
                    className="w-full bg-[#131533] border border-purple-500/20 focus:border-purple-500 rounded-xl pl-10 pr-4 py-2.5 text-sm text-white placeholder-slate-500 focus:outline-none focus:ring-1 focus:ring-purple-500"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1.5">
                  Confirm New Password
                </label>
                <div className="relative">
                  <Lock className="w-4 h-4 text-slate-400 absolute left-3.5 top-3" />
                  <input
                    type="password"
                    required
                    minLength={6}
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="Re-enter new password"
                    className="w-full bg-[#131533] border border-purple-500/20 focus:border-purple-500 rounded-xl pl-10 pr-4 py-2.5 text-sm text-white placeholder-slate-500 focus:outline-none focus:ring-1 focus:ring-purple-500"
                  />
                </div>
              </div>

              <GradientButton type="submit" size="lg" isLoading={isSubmitting} className="w-full">
                Reset Password
              </GradientButton>
            </form>
          )}
        </GlassCard>
      </div>
    </div>
  );
};
