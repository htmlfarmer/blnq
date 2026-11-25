/**
 * @fileoverview Entry point for the blnq-egress-proxy CONTAINER.
 *
 * Mounted read-only into node:22-alpine alongside egressProxy.js and
 * lib/egressPolicy.js — nothing else from the api directory is visible to it
 * (in particular: not .env, not the database config).
 *
 * All policy knobs arrive as environment variables set by egressNet.js:
 *   BLNQ_EGRESS=on            the master switch (this file refuses otherwise)
 *   BLNQ_EGRESS_BIND=0.0.0.0  inside the container; no host port is published
 *   BLNQ_EGRESS_TRUST=…       job subnet + loopback — who may use the proxy
 *   BLNQ_EGRESS_ALLOW_LAN=…   exact test entries (masjid,yalla), may be empty
 *
 * It serves only from 0.0.0.0:8443 on the container's interfaces: reachable
 * from blnq-egress (the jobs — intended) and from blnq-egress-wan (peers on
 * the NAT bridge — rejected by the trust check, which is why trust is
 * enforced per client and not by bind address alone).
 */

'use strict';

const proxy = require('./egressProxy');

(async () => {
  if (!proxy.ON()) {
    console.error('[egress-proxy] refusing to start: BLNQ_EGRESS is not "on"');
    process.exit(2);
  }
  const r = await proxy.startServer({
    host: process.env.BLNQ_EGRESS_BIND || '0.0.0.0',
    port: process.env.BLNQ_EGRESS_PORT ? Number(process.env.BLNQ_EGRESS_PORT) : undefined,
  });
  console.log(`[egress-proxy] listening on ${r.address}`
    + `  trust=${process.env.BLNQ_EGRESS_TRUST || '(default loopback)'}`
    + `  allow_lan=${process.env.BLNQ_EGRESS_ALLOW_LAN || '(none)'}`
    + `  mitm=${proxy.MITM() ? 'on' : 'off'}`);

  // The proxy is a long-lived gate: log lines are the audit stream (rows are
  // also kept in memory for /api/egress/audit on the hub).
  const shutdown = () => process.exit(0);
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
})().catch(e => {
  console.error('[egress-proxy] failed to start:', e && e.message);
  process.exit(1);
});
