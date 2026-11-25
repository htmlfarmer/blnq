/**
 * @fileoverview Feature Flags & Graceful Degradation System
 * @module lib/features
 */

const features = new Map();

// Default features - all enabled by default for backwards compatibility
const DEFAULT_FEATURES = {
  // Core features (never disable)
  '_core': true,

  // Community features
  'community_submissions': true,
  'community_voting': true,
  'community_edits': true,

  // File features
  'quick_uploads': true,
  'user_space': true,
  'ai_study': true,

  // Knowledge graph
  'knowledge_graph': true,
  'semantic_triples': true,

  // Auth
  'auth_local': true,
  'auth_google': false,
  'auth_github': false,
  'auth_facebook': false,

  // API endpoints
  'api_minimax': true,
  'api_ollama': true,

  // UI sections
  'ui_search': true,
  'ui_favorites': true,
  'ui_themes': true,
  'ui_community': true,
  'ui_graph': true
};

function initFeatures() {
  // Initialize with defaults
  for (const [key, value] of Object.entries(DEFAULT_FEATURES)) {
    features.set(key, {
      enabled: value,
      updatedAt: null,
      rollout: value ? 100 : 0
    });
  }

  // Override from environment if present
  try {
    const envFeatures = process.env.FEATURES;
    if (envFeatures) {
      const parsed = JSON.parse(envFeatures);
      for (const [key, value] of Object.entries(parsed)) {
        if (features.has(key)) {
          features.get(key).enabled = value;
          features.get(key).updatedAt = new Date().toISOString();
        }
      }
    }
  } catch (e) {
    console.warn('[features] Failed to parse FEATURES env:', e.message);
  }

  console.log('[features] Initialized with', features.size, 'features');
}

function isEnabled(feature, userId = null) {
  const f = features.get(feature);
  if (!f) return false;

  // Core features always on
  if (feature.startsWith('_')) return true;

  // Rollout percentage check
  if (f.rollout < 100 && userId) {
    const hash = hashUserId(userId);
    return hash % 100 < f.rollout;
  }

  return f.enabled;
}

function hashUserId(userId) {
  let hash = 0;
  for (let i = 0; i < userId.length; i++) {
    const char = userId.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash = hash & hash;
  }
  return Math.abs(hash);
}

function setFeature(feature, enabled, rollout = 100) {
  if (!features.has(feature)) {
    console.warn(`[features] Unknown feature: ${feature}`);
    return false;
  }

  features.get(feature).enabled = enabled;
  features.get(feature).rollout = rollout;
  features.get(feature).updatedAt = new Date().toISOString();

  console.log(`[features] ${feature} = ${enabled} (rollout: ${rollout}%)`);
  return true;
}

function getFeatures() {
  const result = {};
  for (const [key, value] of features) {
    result[key] = {
      enabled: value.enabled,
      rollout: value.rollout,
      updatedAt: value.updatedAt
    };
  }
  return result;
}

function checkFeature(feature) {
  if (!features.has(feature)) {
    return { exists: false, enabled: false };
  }
  const f = features.get(feature);
  return { exists: true, enabled: f.enabled, rollout: f.rollout };
}

function middleware(req, res, next) {
  req.features = {
    isEnabled: (feature) => isEnabled(feature, req.user?.id),
    check: checkFeature,
    list: getFeatures
  };
  next();
}

function featureGuard(feature, fallback = null) {
  return (req, res, next) => {
    if (isEnabled(feature, req.user?.id)) {
      return next();
    }

    if (fallback) {
      return fallback(req, res, next);
    }

    res.status(503).json({
      error: 'Feature temporarily unavailable',
      feature,
      retryAfter: 30
    });
  };
}

function gracefulHandler(featureName, handler, fallbackHandler = null) {
  return async (req, res, next) => {
    try {
      if (!isEnabled(featureName, req.user?.id)) {
        if (fallbackHandler) {
          return fallbackHandler(req, res, next);
        }
        return res.status(503).json({
          error: 'Feature temporarily unavailable',
          feature: featureName
        });
      }

      await handler(req, res, next);
    } catch (err) {
      console.error(`[features] Error in ${featureName}:`, err.message);

      if (fallbackHandler) {
        try {
          return fallbackHandler(req, res, next);
        } catch (fallbackErr) {
          console.error(`[features] Fallback also failed for ${featureName}:`, fallbackErr.message);
        }
      }

      res.status(500).json({
        error: 'Service temporarily unavailable',
        feature: featureName,
        message: process.env.NODE_ENV === 'development' ? err.message : 'Please try again later'
      });
    }
  };
}

initFeatures();

module.exports = {
  isEnabled,
  setFeature,
  getFeatures,
  checkFeature,
  middleware,
  featureGuard,
  gracefulHandler
};
