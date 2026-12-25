/**
 * LandGuard — Litigation Check (one-shot CLI for cron/systemd)
 *
 * Runs a single verification pass over all active subscriptions
 * and exits. Intended for production schedulers, e.g.:
 *
 *   # cron (daily 07:00)
 *   0 7 * * *  cd /srv/landguard && node scripts/litigationCheck.js
 *
 * See docs/LITIGATION_MONITORING.md. Exits 0 on completion
 * (including source-unavailable outcomes, which are reported,
 * never treated as "no new case").
 */

const { runLitigationCheck } = require('../backend/services/litigationAlertService');
const { getDataSourceStatus } = require('../backend/services/dataSourceStatus');

async function main() {
    const status = getDataSourceStatus();
    console.log('LandGuard litigation check');
    console.log(`Live gateways active: ${status.live_gateways_active ? 'yes' : 'no (local verified index only)'}`);
    const summary = await runLitigationCheck();
    console.log('Summary:', JSON.stringify(summary));
    process.exit(0);
}

if (require.main === module) {
    main().catch(err => {
        console.error('Litigation check failed:', err);
        process.exit(1);
    });
}

module.exports = { main };
