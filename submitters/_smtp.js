// Optional SMTP email sender for the "email-draft fallback" path.
//
// When the generic submitter can't find a fillable form, it has historically
// written an email_draft.txt to disk for the user to send manually. This
// module turns that into an actual send when SMTP credentials are configured.
//
// Configuration (env vars, all optional — if any are missing we no-op):
//   SMTP_HOST        e.g. smtp.gmail.com
//   SMTP_PORT        e.g. 465
//   SMTP_SECURE      "true" (TLS) or "false" (STARTTLS). Default: true on 465.
//   SMTP_USER        full email address of the From: account
//   SMTP_PASS        password / app-password
//   SMTP_FROM        optional override for the From: header (default: SMTP_USER)
//   SMTP_REPLY_TO    optional Reply-To header
//   SMTP_DRY_RUN     if "true", log what we'd send but don't actually send
//
// For Gmail: enable 2FA, generate an "App Password" at
//   https://myaccount.google.com/apppasswords , and put that 16-char string
//   in SMTP_PASS. Do NOT use your normal Gmail password.
//
// nodemailer is an optional dependency. If it's not installed we fall back
// to the on-disk draft and log a clear message — the bot still functions.

const fs = require('fs');
const path = require('path');

let nodemailer = null;
try { nodemailer = require('nodemailer'); } catch { /* optional */ }

function smtpConfigured() {
    return Boolean(
        process.env.SMTP_HOST &&
        process.env.SMTP_USER &&
        process.env.SMTP_PASS
    );
}

let cachedTransporter = null;
function getTransporter() {
    if (!nodemailer || !smtpConfigured()) return null;
    if (cachedTransporter) return cachedTransporter;
    const port = parseInt(process.env.SMTP_PORT || '465', 10);
    const secure = process.env.SMTP_SECURE
        ? /^true$/i.test(process.env.SMTP_SECURE)
        : (port === 465);
    cachedTransporter = nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port,
        secure,
        auth: {
            user: process.env.SMTP_USER,
            pass: process.env.SMTP_PASS,
        },
    });
    return cachedTransporter;
}

/**
 * Send an application email with the CV attached.
 * @param {Object} args
 * @param {string} args.to                  recipient email
 * @param {string} args.subject             subject line
 * @param {string} args.body                plain-text body
 * @param {string} [args.htmlBody]          optional HTML body (overrides plain)
 * @param {string[]} [args.attachments]     absolute paths to attach
 * @returns {Promise<{sent: boolean, reason?: string, messageId?: string}>}
 */
async function sendApplicationEmail({ to, subject, body, htmlBody, attachments = [] }) {
    if (!to || !/.+@.+\..+/.test(to)) return { sent: false, reason: 'no recipient' };
    if (!nodemailer) return { sent: false, reason: 'nodemailer not installed (run: npm install nodemailer)' };
    if (!smtpConfigured()) return { sent: false, reason: 'SMTP_HOST/SMTP_USER/SMTP_PASS not set in .env' };

    const from = process.env.SMTP_FROM || process.env.SMTP_USER;
    const replyTo = process.env.SMTP_REPLY_TO || undefined;

    const attachmentPayload = attachments
        .filter(p => p && fs.existsSync(p))
        .map(p => ({ filename: path.basename(p), path: p }));

    const message = {
        from,
        to,
        replyTo,
        subject,
        text: body,
        html: htmlBody,
        attachments: attachmentPayload,
    };

    if (/^true$/i.test(process.env.SMTP_DRY_RUN || '')) {
        console.log(`[smtp:dry-run] Would send to=${to}, subject="${subject}", attachments=${attachmentPayload.length}`);
        return { sent: false, reason: 'SMTP_DRY_RUN=true' };
    }

    const transporter = getTransporter();
    try {
        const info = await transporter.sendMail(message);
        return { sent: true, messageId: info.messageId };
    } catch (err) {
        return { sent: false, reason: 'send error: ' + (err.message || String(err)) };
    }
}

module.exports = { sendApplicationEmail, smtpConfigured };
