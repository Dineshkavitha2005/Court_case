/**
 * LandGuard — Litigation Alert Email Notifier
 *
 * Email delivery architecture:
 *  - Delivery happens ONLY when SMTP credentials are configured
 *    via environment (SMTP_HOST + SMTP_FROM, plus SMTP_USER/SMTP_PASS).
 *  - When credentials are absent, alerts are still recorded in the
 *    database with delivery_status='skipped_no_credentials' — the
 *    alert itself is never lost, and no email is attempted.
 *  - `nodemailer` is loaded lazily: if the package is not installed
 *    the alert is recorded as skipped, never an exception.
 *  - sendAlertEmail never throws; failures are reported as data so
 *    the scheduler job can continue with remaining subscriptions.
 *
 * Environment:
 *   SMTP_HOST, SMTP_PORT (default 587), SMTP_SECURE (true/false),
 *   SMTP_USER, SMTP_PASS, SMTP_FROM (defaults to SMTP_USER)
 */

function isEmailConfigured(env = process.env) {
    return Boolean(env.SMTP_HOST && (env.SMTP_FROM || env.SMTP_USER));
}

function describeConfigMissing(env = process.env) {
    const missing = [];
    if (!env.SMTP_HOST) missing.push('SMTP_HOST');
    if (!env.SMTP_FROM && !env.SMTP_USER) missing.push('SMTP_FROM/SMTP_USER');
    return missing;
}

function buildAlertEmail(alert, subscription) {
    const scope = [subscription.district, subscription.taluk, subscription.village, subscription.surveyNumber]
        .filter(Boolean)
        .join(' → ');
    return {
        subject: `LandGuard litigation alert: ${alert.caseReference} (${scope})`,
        text: [
            'A new verified legal record was detected for a parcel you monitor.',
            '',
            `Scope: ${scope}`,
            `Case reference: ${alert.caseReference}`,
            `Source: ${alert.source}`,
            `Detected at: ${alert.detectedAt}`,
            alert.caseSummary ? `Summary: ${alert.caseSummary}` : null,
            '',
            'This alert is based solely on a verified record from an authorized source.',
            'It is preliminary due diligence information, not legal advice.',
            'Open LandGuard and re-run the search to view the full report.'
        ].filter(Boolean).join('\n')
    };
}

/**
 * Attempt to deliver one alert.
 * Returns { delivered: boolean, status, detail } — never throws.
 * status: 'sent' | 'skipped_no_credentials' | 'skipped_no_recipient' | 'failed'
 */
async function sendAlertEmail(alert, subscription, env = process.env) {
    const recipient = (subscription && subscription.contactEmail) || null;
    if (!recipient) {
        return { delivered: false, status: 'skipped_no_recipient', detail: 'Subscription has no contact email.' };
    }
    if (!isEmailConfigured(env)) {
        return {
            delivered: false,
            status: 'skipped_no_credentials',
            detail: `Email not configured (missing: ${describeConfigMissing(env).join(', ')}).`
        };
    }

    let nodemailer;
    try {
        nodemailer = require('nodemailer');
    } catch (_) {
        return {
            delivered: false,
            status: 'skipped_no_credentials',
            detail: 'nodemailer package is not installed; alert recorded in database only.'
        };
    }

    try {
        const transport = nodemailer.createTransport({
            host: env.SMTP_HOST,
            port: Number(env.SMTP_PORT) || 587,
            secure: env.SMTP_SECURE === 'true',
            auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASS || '' } : undefined
        });
        const { subject, text } = buildAlertEmail(alert, subscription);
        await transport.sendMail({
            from: env.SMTP_FROM || env.SMTP_USER,
            to: recipient,
            subject,
            text
        });
        return { delivered: true, status: 'sent', detail: `Emailed to ${recipient}.` };
    } catch (err) {
        return { delivered: false, status: 'failed', detail: String((err && err.message) || err).slice(0, 300) };
    }
}

module.exports = {
    isEmailConfigured,
    describeConfigMissing,
    buildAlertEmail,
    sendAlertEmail
};
