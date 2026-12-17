interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

class MemoryTTLCache<T> {
  private store = new Map<string, CacheEntry<T>>();
  private maxEntries: number;

  constructor(maxEntries = 2000) {
    this.maxEntries = maxEntries;
  }

  get(key: string): T | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
      this.store.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: T, ttlMs: number): void {
    if (ttlMs <= 0) return;
    if (this.store.size >= this.maxEntries) {
      // Evict oldest key (Map preserves insertion order)
      const firstKey = this.store.keys().next().value;
      if (firstKey !== undefined) {
        this.store.delete(firstKey);
      }
    }
    this.store.set(key, {
      value,
      expiresAt: Date.now() + ttlMs,
    });
  }

  delete(key: string): void {
    this.store.delete(key);
  }

  deleteByPrefix(prefix: string): void {
    for (const key of this.store.keys()) {
      if (key.startsWith(prefix)) {
        this.store.delete(key);
      }
    }
  }

  clear(): void {
    this.store.clear();
  }

  deleteWhere(predicate: (value: T) => boolean): void {
    for (const [key, entry] of this.store.entries()) {
      if (predicate(entry.value)) {
        this.store.delete(key);
      }
    }
  }
}

export interface CachedSessionAuth {
  sessionId: string;
  userId: string;
  email: string;
  role: any;
  isActive: boolean;
  expiresAt: number;
  revokedAt: number | null;
  userActive: boolean;
  fullName?: string;
  participantId?: string;
  college?: string;
}

const isTestEnv = () => process.env.NODE_ENV === 'test';

export const CONTEST_META_TTL_MS = 5000;
export const AUTH_SESSION_TTL_MS = 10000;

export const contestMetaCache = new MemoryTTLCache<any>(256);
export const authSessionCache = new MemoryTTLCache<CachedSessionAuth>(4000);

export function getAuthCacheTtlMs(): number {
  // Keep test runs directly coupled to DB mutations (e.g. direct prisma.userSession.updateMany in specs)
  return isTestEnv() ? 0 : AUTH_SESSION_TTL_MS;
}

export function getContestCacheTtlMs(): number {
  return isTestEnv() ? 0 : CONTEST_META_TTL_MS;
}

export function invalidateContestCache(): void {
  contestMetaCache.clear();
}

export function invalidateAuthSession(sessionId?: string | null): void {
  if (sessionId) {
    authSessionCache.delete(sessionId);
  }
}

export function invalidateAuthUser(userId?: string | null): void {
  if (!userId) return;
  authSessionCache.deleteWhere((value) => value.userId === userId);
}
