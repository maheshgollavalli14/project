import rateLimit from 'express-rate-limit';
import type { Request } from 'express';
import { verifyToken, COOKIE_NAME } from '../utils/jwt.js';

function getParticipantOrIpKey(req: Request): string {
  const authedUserId = (req as any).user?.userId;
  if (authedUserId) {
    return `user:${authedUserId}`;
  }

  // Synchronously inspect Bearer/cookie token without DB query so global rate limits scope per user behind college NATs
  const token =
    req.cookies?.[COOKIE_NAME] ||
    (req.headers.authorization?.startsWith('Bearer ')
      ? req.headers.authorization.split(' ')[1]
      : undefined);

  if (token) {
    const payload = verifyToken(token);
    if (payload?.userId) {
      return `user:${payload.userId}`;
    }
  }

  return `ip:${req.ip || 'unknown'}`;
}

/**
 * Unauthenticated IP flood protection for auth endpoints.
 * Sized to accommodate large college computer labs sharing a single NAT IP (~500 participants + retries)
 * while still bounding unauthenticated DDoS floods.
 */
export const authIpBurstLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 1500,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: false, xForwardedForHeader: false },
  message: {
    success: false,
    message: 'Too many authentication attempts from this network. Please try again shortly.',
    code: 'RATE_LIMIT_EXCEEDED',
  },
});

/**
 * Per-account + IP brute-force protection for login/registration.
 * Prevents credential stuffing without blocking classmates behind the same college NAT IP.
 */
export const authAccountLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: false, xForwardedForHeader: false },
  keyGenerator: (req) => {
    const rawEmail = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const ip = req.ip || 'unknown';
    return rawEmail ? `auth:${ip}:${rawEmail}` : `auth:${ip}`;
  },
  message: {
    success: false,
    message: 'Too many authentication attempts for this account. Please try again after 15 minutes.',
    code: 'RATE_LIMIT_EXCEEDED',
  },
});

export const authLimiter = [authIpBurstLimiter, authAccountLimiter];

/**
 * Per-authenticated-participant code execution & submission rate limiter.
 * Prevents individual spam without penalizing shared college NAT networks.
 */
export const executionLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 30, // 30 runs/submits per minute per participant
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: false, xForwardedForHeader: false },
  keyGenerator: getParticipantOrIpKey,
  message: {
    success: false,
    message: 'Code execution rate limit exceeded. Please wait a moment before running again.',
    code: 'RATE_LIMIT_EXCEEDED',
  },
});

export const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 1500,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: false, xForwardedForHeader: false },
  keyGenerator: getParticipantOrIpKey,
  skip: (req) => req.path === '/health' || req.path === '/',
  message: {
    success: false,
    message: 'Too many requests. Please try again later.',
    code: 'RATE_LIMIT_EXCEEDED',
  },
});

/**
 * Rate limiters for Forgot Password / Reset Password recovery flow.
 * Limits both recovery email requests and token verification/reset submissions.
 */
export const passwordResetLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: false, xForwardedForHeader: false },
  keyGenerator: (req) => {
    const rawEmail = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const ip = req.ip || 'unknown';
    return rawEmail ? `pwd-reset:${ip}:${rawEmail}` : `pwd-reset:${ip}`;
  },
  message: {
    success: false,
    message: 'Too many password recovery attempts. Please try again after 15 minutes.',
    code: 'RATE_LIMIT_EXCEEDED',
  },
});

export const passwordResetVerifyLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: false, xForwardedForHeader: false },
  keyGenerator: (req) => `pwd-verify:${req.ip || 'unknown'}`,
  message: {
    success: false,
    message: 'Too many reset verification attempts. Please try again after 15 minutes.',
    code: 'RATE_LIMIT_EXCEEDED',
  },
});
