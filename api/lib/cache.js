/**
 * @fileoverview Simple In-Memory Cache with TTL Support
 * @module lib/cache
 */

class Cache {
  constructor(options = {}) {
    this.ttl = options.ttl || 60000;
    this.interval = options.interval || 60000;
    this.maxSize = options.maxSize || 1000;
    this.store = new Map();
    this.timers = new Map();

    if (this.interval > 0) {
      this.cleanupInterval = setInterval(() => this.cleanup(), this.interval);
    }
  }

  set(key, value, ttl = this.ttl) {
    if (this.store.size >= this.maxSize && !this.store.has(key)) {
      const firstKey = this.store.keys().next().value;
      this.delete(firstKey);
    }

    const expiresAt = Date.now() + ttl;

    this.store.set(key, {
      value,
      expiresAt,
      createdAt: Date.now()
    });

    if (this.timers.has(key)) {
      clearTimeout(this.timers.get(key));
    }

    this.timers.set(key, setTimeout(() => {
      this.delete(key);
    }, ttl));

    return true;
  }

  get(key) {
    const item = this.store.get(key);

    if (!item) return null;

    if (Date.now() > item.expiresAt) {
      this.delete(key);
      return null;
    }

    return item.value;
  }

  has(key) {
    const item = this.store.get(key);
    if (!item) return false;
    if (Date.now() > item.expiresAt) {
      this.delete(key);
      return false;
    }
    return true;
  }

  delete(key) {
    if (this.timers.has(key)) {
      clearTimeout(this.timers.get(key));
      this.timers.delete(key);
    }
    return this.store.delete(key);
  }

  clear() {
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    this.store.clear();
  }

  cleanup() {
    const now = Date.now();
    let cleaned = 0;

    for (const [key, item] of this.store.entries()) {
      if (now > item.expiresAt) {
        this.delete(key);
        cleaned++;
      }
    }

    if (cleaned > 0) {
      console.log(`[cache] Cleaned up ${cleaned} expired entries`);
    }

    return cleaned;
  }

  size() {
    return this.store.size;
  }

  keys() {
    this.cleanup();
    return Array.from(this.store.keys());
  }

  stats() {
    const now = Date.now();
    let expired = 0;
    let totalAge = 0;

    for (const item of this.store.values()) {
      if (now > item.expiresAt) expired++;
      totalAge += now - item.createdAt;
    }

    return {
      size: this.store.size,
      maxSize: this.maxSize,
      expired,
      avgAge: this.store.size > 0 ? Math.round(totalAge / this.store.size) : 0
    };
  }
}

const cache = new Cache({
  ttl: 60000,
  interval: 30000,
  maxSize: 500
});

async function cached(key, fn, ttl = 60000) {
  const cached = cache.get(key);
  if (cached !== null) {
    return cached;
  }

  const value = await fn();
  cache.set(key, value, ttl);
  return value;
}

function invalidate(key) {
  if (key.includes('*')) {
    const pattern = key.replace('*', '');
    let invalidated = 0;
    for (const k of cache.keys()) {
      if (k.includes(pattern)) {
        cache.delete(k);
        invalidated++;
      }
    }
    console.log(`[cache] Invalidated ${invalidated} keys matching "${key}"`);
    return invalidated;
  }

  cache.delete(key);
  return true;
}

function invalidatePattern(prefix) {
  let invalidated = 0;
  for (const key of cache.keys()) {
    if (key.startsWith(prefix)) {
      cache.delete(key);
      invalidated++;
    }
  }
  return invalidated;
}

function warmup(key, fn, ttl = 60000) {
  setImmediate(async () => {
    try {
      const value = await fn();
      cache.set(key, value, ttl);
      console.log(`[cache] Warmed up: ${key}`);
    } catch (err) {
      console.error(`[cache] Warmup failed for ${key}:`, err.message);
    }
  });
}

module.exports = {
  Cache,
  cache,
  cached,
  invalidate,
  invalidatePattern,
  warmup
};
