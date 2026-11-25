/**
 * @fileoverview Health Monitor - Tracks system component health
 * @module lib/health
 */

const components = new Map();
const history = new Map();
const intervalIds = new Map();
const MAX_HISTORY = 100;

function registerComponent(name, checkFn, options = {}) {
  if (intervalIds.has(name)) {
    clearInterval(intervalIds.get(name));
  }

  components.set(name, {
    name,
    checkFn,
    interval: options.interval || 30000,
    timeout: options.timeout || 5000,
    critical: options.critical || false,
    lastCheck: null,
    status: 'unknown',
    latency: null,
    error: null
  });

  history.set(name, []);

  if (options.interval > 0) {
    const intervalId = setInterval(() => checkComponent(name), options.interval);
    intervalIds.set(name, intervalId);
  }
}

async function checkComponent(name) {
  const component = components.get(name);
  if (!component) return null;

  const start = Date.now();

  try {
    const timeoutPromise = new Promise((_, reject) => {
      setTimeout(() => reject(new Error('Timeout')), component.timeout);
    });

    const result = await Promise.race([
      component.checkFn(),
      timeoutPromise
    ]);

    const latency = Date.now() - start;

    component.lastCheck = new Date().toISOString();
    component.status = result === false ? 'unhealthy' : 'healthy';
    component.latency = latency;
    component.error = null;

    addHistory(name, 'healthy', latency, null);

    return { status: 'healthy', latency };
  } catch (err) {
    const latency = Date.now() - start;

    component.lastCheck = new Date().toISOString();
    component.status = 'unhealthy';
    component.latency = latency;
    component.error = err.message;

    addHistory(name, 'unhealthy', latency, err.message);

    console.warn(`[health] ${name} is unhealthy: ${err.message}`);

    return { status: 'unhealthy', latency, error: err.message };
  }
}

function addHistory(name, status, latency, error) {
  const h = history.get(name);
  if (!h) return;

  h.push({
    timestamp: new Date().toISOString(),
    status,
    latency,
    error
  });

  if (h.length > MAX_HISTORY) {
    h.shift();
  }
}

async function checkAll() {
  const results = {};
  let allHealthy = true;
  let anyCritical = false;

  for (const [name] of components) {
    const result = await checkComponent(name);
    results[name] = {
      status: components.get(name).status,
      latency: components.get(name).latency,
      error: components.get(name).error,
      lastCheck: components.get(name).lastCheck
    };

    if (results[name].status !== 'healthy') {
      allHealthy = false;
      if (components.get(name).critical) {
        anyCritical = true;
      }
    }
  }

  return {
    healthy: allHealthy,
    status: anyCritical ? 'critical' : allHealthy ? 'healthy' : 'degraded',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    components: results
  };
}

function getComponent(name) {
  return components.get(name) || null;
}

function getHistory(name, limit = 20) {
  const h = history.get(name);
  if (!h) return [];
  return h.slice(-limit);
}

function getComponentStatus(name) {
  const component = components.get(name);
  if (!component) return 'unknown';
  return component.status;
}

function isHealthy(name) {
  const component = components.get(name);
  if (!component) return true;
  return component.status === 'healthy';
}

function middleware(req, res, next) {
  req.health = {
    check: checkAll,
    checkComponent: (name) => checkComponent(name),
    getComponent,
    getHistory,
    getComponentStatus,
    isHealthy
  };
  next();
}

function healthAlertHandler(req, res, next) {
  const status = checkAll();

  if (status.status === 'critical') {
    return res.status(503).json({
      error: 'Service degraded',
      status: status.status,
      components: Object.fromEntries(
        Object.entries(status.components)
          .filter(([_, v]) => v.status !== 'healthy')
          .map(([k, v]) => [k, v])
      ),
      retryAfter: 30
    });
  }

  next();
}

function initializeDefaultChecks() {
  registerComponent('api', async () => {
    return true;
  }, { interval: 0, critical: true });

  registerComponent('database', async () => {
    const { query } = require('./config');
    const result = await query('SELECT 1');
    return result.rows.length === 1;
  }, { interval: 30000, timeout: 5000, critical: true });

  registerComponent('disk_space', async () => {
    const fs = require('fs');
    const stat = fs.statfsSync('/');
    const available = stat.bsize * stat.bfree;
    return available > 100 * 1024 * 1024;
  }, { interval: 60000, timeout: 1000 });
}

setTimeout(initializeDefaultChecks, 5000);

module.exports = {
  registerComponent,
  checkComponent,
  checkAll,
  getComponent,
  getHistory,
  getComponentStatus,
  isHealthy,
  middleware,
  healthAlertHandler,
  cleanup: () => {
    for (const intervalId of intervalIds.values()) {
      clearInterval(intervalId);
    }
    intervalIds.clear();
    components.clear();
    history.clear();
  }
};
