/**
 * LandGuard — Litigation Monitoring Scheduler
 *
 * Optional in-process scheduler for the litigation alert job.
 * Monitoring is OFF unless explicitly enabled:
 *
 *   LITIGATION_MONITORING_ENABLED=true
 *   LITIGATION_CHECK_INTERVAL_MS=86400000   (default: daily)
 *
 * Production deployments usually prefer an external scheduler
 * (cron / systemd timer) running scripts/litigationCheck.js —
 * see docs/LITIGATION_MONITORING.md. The in-process timer exists
 * for single-instance deployments and is unref'd so it never
 * keeps the server process alive on shutdown.
 */

const { runLitigationCheck } = require('./litigationAlertService');

const DEFAULT_INTERVAL_MS = 24 * 60 * 60 * 1000;

function createLitigationScheduler(options = {}) {
    const intervalMs = Number(options.intervalMs) > 0 ? Number(options.intervalMs) : DEFAULT_INTERVAL_MS;
    const runOnce = options.runOnce || (() => runLitigationCheck());
    let timer = null;
    let running = false;

    async function tick() {
        if (running) return null; // never overlap checks
        running = true;
        try {
            return await runOnce();
        } catch (err) {
            console.warn('Litigation check failed:', err.message);
            return null;
        } finally {
            running = false;
        }
    }

    return {
        intervalMs,
        isRunning() { return timer !== null; },
        start() {
            if (timer) return;
            timer = setInterval(() => { tick(); }, intervalMs);
            if (typeof timer.unref === 'function') timer.unref();
        },
        stop() {
            if (timer) { clearInterval(timer); timer = null; }
        },
        runNow() { return tick(); }
    };
}

let sharedScheduler = null;

/** Start the shared scheduler iff explicitly enabled via env. */
function maybeStartSchedulerFromEnv(env = process.env) {
    if (env.LITIGATION_MONITORING_ENABLED !== 'true') return null;
    if (!sharedScheduler) {
        sharedScheduler = createLitigationScheduler({
            intervalMs: Number(env.LITIGATION_CHECK_INTERVAL_MS) || DEFAULT_INTERVAL_MS
        });
        sharedScheduler.start();
        console.log(`Litigation monitoring scheduler started (interval ${sharedScheduler.intervalMs}ms).`);
    }
    return sharedScheduler;
}

module.exports = {
    DEFAULT_INTERVAL_MS,
    createLitigationScheduler,
    maybeStartSchedulerFromEnv
};
