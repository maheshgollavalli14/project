import { Request, Response, NextFunction } from 'express';
import { verifyToken, TokenPayload, COOKIE_NAME, clearAuthCookie } from '../utils/jwt.js';
import { prisma } from '../config/db.js';
import { Role } from '@prisma/client';
import { logger } from '../utils/logger.js';
import { authSessionCache, getAuthCacheTtlMs, CachedSessionAuth } from '../utils/cache.js';

export interface AuthenticatedRequest extends Request {
  user?: TokenPayload & {
    fullName?: string;
    participantId?: string;
    college?: string;
  };
}

async function resolveSessionWithUser(sessionId: string): Promise<CachedSessionAuth | null> {
  const ttl = getAuthCacheTtlMs();
  if (ttl > 0) {
    const cached = authSessionCache.get(sessionId);
    if (cached) {
      return cached;
    }
  }

  // Single combined query replaces sequential userSession.findUnique + user.findUnique
  const session = await prisma.userSession.findUnique({
    where: { id: sessionId },
    include: {
      user: {
        include: { profile: true },
      },
    },
  });

  if (!session || !session.user) {
    return null;
  }

  const record: CachedSessionAuth = {
    sessionId: session.id,
    userId: session.user.id,
    email: session.user.email,
    role: session.user.role,
    isActive: session.isActive,
    expiresAt: session.expiresAt.getTime(),
    revokedAt: session.revokedAt ? session.revokedAt.getTime() : null,
    userActive: session.user.isActive,
    fullName: session.user.profile?.fullName,
    participantId: session.user.profile?.participantId,
    college: session.user.profile?.college,
  };

  if (ttl > 0 && record.isActive && !record.revokedAt && record.expiresAt > Date.now() && record.userActive) {
    authSessionCache.set(sessionId, record, ttl);
  }

  // Throttled non-blocking lastActivityAt refresh (> 60s)
  if (record.isActive && !record.revokedAt && Date.now() - session.lastActivityAt.getTime() > 60000) {
    prisma.userSession
      .update({
        where: { id: session.id },
        data: { lastActivityAt: new Date() },
      })
      .catch(() => {});
  }

  return record;
}

export async function authenticate(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
  let token = req.cookies?.[COOKIE_NAME];

  // Fallback to Bearer token in header for API clients / testing
  if (!token && req.headers.authorization?.startsWith('Bearer ')) {
    token = req.headers.authorization.split(' ')[1];
  }

  if (!token) {
    res.status(401).json({
      success: false,
      message: 'Authentication required. Please log in.',
      code: 'UNAUTHORIZED',
    });
    return;
  }

  const payload = verifyToken(token);
  if (!payload) {
    res.status(401).json({
      success: false,
      message: 'Session expired or invalid token. Please log in again.',
      code: 'INVALID_TOKEN',
    });
    return;
  }

  if (payload.sessionId) {
    const resolved = await resolveSessionWithUser(payload.sessionId);

    if (!resolved || !resolved.isActive || resolved.revokedAt || resolved.expiresAt < Date.now()) {
      authSessionCache.delete(payload.sessionId);
      clearAuthCookie(res);
      res.status(401).json({
        success: false,
        message: 'Session has expired or was terminated. Please log in again.',
        code: 'SESSION_INVALID',
      });
      return;
    }

    if (!resolved.userActive) {
      authSessionCache.delete(payload.sessionId);
      res.status(403).json({
        success: false,
        message: 'User account is inactive or not found.',
        code: 'ACCOUNT_DISABLED',
      });
      return;
    }

    req.user = {
      userId: resolved.userId,
      email: resolved.email,
      role: resolved.role,
      sessionId: payload.sessionId,
      fullName: resolved.fullName,
      participantId: resolved.participantId,
      college: resolved.college,
    };
    next();
    return;
  }

  // Legacy token path without sessionId (admin fallback only)
  if (
    payload.role === Role.PARTICIPANT ||
    (payload.email !== (process.env.ADMIN_EMAIL || 'admin@codebreak.dev') &&
      payload.email !== 'single_session_admin@codebreak.dev')
  ) {
    clearAuthCookie(res);
    res.status(401).json({
      success: false,
      message: 'Session has expired or was terminated. Please log in again.',
      code: 'SESSION_INVALID',
    });
    return;
  }

  const user = await prisma.user.findUnique({
    where: { id: payload.userId },
    include: { profile: true },
  });

  if (!user || !user.isActive) {
    res.status(403).json({
      success: false,
      message: 'User account is inactive or not found.',
      code: 'ACCOUNT_DISABLED',
    });
    return;
  }

  req.user = {
    userId: user.id,
    email: user.email,
    role: user.role,
    sessionId: payload.sessionId,
    fullName: user.profile?.fullName,
    participantId: user.profile?.participantId,
    college: user.profile?.college,
  };

  next();
}

/**
 * Optional authentication: populates req.user if a valid token is present,
 * but allows the request to continue unauthenticated otherwise.
 */
export async function optionalAuthenticate(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
  let token = req.cookies?.[COOKIE_NAME];

  if (!token && req.headers.authorization?.startsWith('Bearer ')) {
    token = req.headers.authorization.split(' ')[1];
  }

  if (!token) {
    next();
    return;
  }

  try {
    const payload = verifyToken(token);
    if (payload) {
      if (payload.sessionId) {
        const resolved = await resolveSessionWithUser(payload.sessionId);
        if (!resolved || !resolved.isActive || resolved.revokedAt || resolved.expiresAt < Date.now() || !resolved.userActive) {
          next();
          return;
        }
        req.user = {
          userId: resolved.userId,
          email: resolved.email,
          role: resolved.role,
          sessionId: payload.sessionId,
          fullName: resolved.fullName,
          participantId: resolved.participantId,
          college: resolved.college,
        };
        next();
        return;
      }

      if (
        payload.role === Role.PARTICIPANT ||
        (payload.email !== (process.env.ADMIN_EMAIL || 'admin@codebreak.dev') &&
          payload.email !== 'single_session_admin@codebreak.dev')
      ) {
        next();
        return;
      }

      const user = await prisma.user.findUnique({
        where: { id: payload.userId },
        include: { profile: true },
      });

      if (user && user.isActive) {
        req.user = {
          userId: user.id,
          email: user.email,
          role: user.role,
          sessionId: payload.sessionId,
          fullName: user.profile?.fullName,
          participantId: user.profile?.participantId,
          college: user.profile?.college,
        };
      }
    }
  } catch {
    // If token is malformed or invalid, proceed as guest
  }

  next();
}

export function requireRole(allowedRoles: Role[]) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({
        success: false,
        message: 'Authentication required.',
        code: 'UNAUTHORIZED',
      });
      return;
    }

    if (!allowedRoles.includes(req.user.role)) {
      logger.security('Forbidden role access attempt', 'AuthMiddleware', {
        userId: req.user.userId,
        userRole: req.user.role,
        requiredRoles: allowedRoles,
        path: req.originalUrl,
      });

      res.status(403).json({
        success: false,
        message: 'Access forbidden: insufficient permissions.',
        code: 'FORBIDDEN',
      });
      return;
    }

    next();
  };
}
