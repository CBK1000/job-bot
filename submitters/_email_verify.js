// Email-verification step handler.
//
// Some ATSes (Remote.com via Greenhouse v3, certain Workable / custom
// portals) gate final submission on a 6-digit code sent to the
// candidate's email address. Without retrieving that code, the bot
// fills the form, clicks submit, and dead-ends at the code-entry step.
//
// This module:
//   1. Detects a code-entry UI on the page after submit.
//   2. Connects to Gmail IMAP using the same app-password the SMTP
//      sender uses (Gmail App Passwords work for both protocols).
//   3. Polls for the most recent unread message since submit click.
//   4. Extracts a numeric code (4-8 digits) from subject/body.
//   5. Types the code into the form's code field and clicks final
//      submit/verify.
//
// Gracefully no-ops when:
//   • No code-entry UI appears (most submissions — happy path).
//   • IMAP credentials missing.
//   • Code email doesn't arrive within the timeout.

const { ImapFlow } = require('imapflow');

const IMAP_HOST = process.env.IMAP_HOST || 'imap.gmail.com';
const IMAP_PORT = parseInt(process.env.IMAP_PORT || '993', 10);
const IMAP_USER = process.env.IMAP_USER || process.env.SMTP_USER;
// Gmail App Passwords work for both SMTP and IMAP. Strip any spaces
// the user pasted ("phil tvzb esux vsit" → "philtvzbesuxvsit").
const IMAP_PASS = (process.env.IMAP_PASS || process.env.SMTP_PASS || '').replace(/\s+/g, '');

const VERIFICATION_SUBJECT_RE = /verif(?:y|ication)|confirm(?:ation)?|one[- ]time|sign[- ]?in|access code|magic.{0,5}link|your code|code.{0,15}(?:for|to)/i;

// Extract a verification code from an email. Codes are frequently ALPHANUMERIC
// (Greenhouse: "RFWYKON2") and live in the VISIBLE text — a digit-only regex
// both missed those AND grabbed digits out of CSS hex colors like "#15372C"
// (which is what kept Greenhouse email-gated submits stuck at HTTP 428). Strip
// the HTML/CSS, then anchor on the code keyword.
const CODE_STOPWORDS = /^(field|code|your|into|this|that|enter|email|application|security|verification|please|after|paste|copy)$/i;
function extractVerificationCode(subject, rawBody) {
    const visible = String(rawBody || '')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/=\r?\n/g, '')                 // quoted-printable soft line breaks
        .replace(/=3D/g, '=').replace(/=C2=A9/gi, ' ')
        .replace(/&[a-z#0-9]+;/gi, ' ')
        .replace(/\s+/g, ' ').trim();
    const hay = (subject || '') + '  ' + visible;
    const patterns = [
        /code (?:in)?to the (?:security |verification )?code field[^:]*:\s*([A-Za-z0-9]{4,12})/i,
        /(?:your )?(?:security|verification|confirmation|access|one[- ]time)\s+code(?: is)?\s*[:\-]?\s*([A-Za-z0-9]{4,12})/i,
        /\b(?:enter(?: this| the)? code|code)\s*[:\-]\s*([A-Za-z0-9]{4,12})/i,
    ];
    for (const re of patterns) {
        const m = hay.match(re);
        if (m && m[1] && !/^20\d\d$/.test(m[1]) && !CODE_STOPWORDS.test(m[1])) return m[1];
    }
    // Fallback: a mixed-alphanumeric token (has BOTH a letter and a digit),
    // 5-10 chars — typical of OTP/verification codes; excludes words and years.
    const mixed = visible.match(/\b(?=[A-Za-z0-9]{5,10}\b)(?=[A-Za-z]*[0-9])(?=[0-9]*[A-Za-z])[A-Za-z0-9]{5,10}\b/g) || [];
    if (mixed.length) return mixed[0];
    // Last resort: a 6-digit numeric code, not a year, not part of a hex color.
    const six = (visible.match(/(?<![\d#A-Za-z])\d{6}(?!\d)/g) || []).filter(t => !/^20\d\d$/.test(t));
    return six[0] || null;
}

// ─── PAGE-SIDE: DETECT CODE-ENTRY UI ─────────────────────────────────────
// Returns a CSS selector for the code input (tagged in DOM with data-jb-otp)
// or null if no verification step is visible.
async function detectCodeInput(page) {
    const id = await page.evaluate(() => {
        const isVisible = (el) => {
            if (!el || el.offsetParent === null) return false;
            const r = el.getBoundingClientRect();
            return r.width > 10 && r.height > 10;
        };
        const labelOf = (el) => {
            if (el.labels && el.labels[0]) return (el.labels[0].textContent || '').trim();
            const lbl = el.closest('label');
            if (lbl) return (lbl.textContent || '').trim();
            const c = el.closest('.field, .form-group, .question, [class*="field"], [class*="question"], fieldset');
            if (c) {
                const l = c.querySelector('label, legend, [class*="label"]');
                if (l) return (l.textContent || '').trim();
            }
            return (el.getAttribute('aria-label') || el.getAttribute('placeholder') || '').trim();
        };
        // Candidates: standard text/number/tel inputs with hints in
        // name/id/placeholder/label of "code", "otp", "pin", "verify".
        const inputs = [...document.querySelectorAll(
            'input[type="text"], input[type="number"], input[type="tel"], input:not([type])'
        )];
        const CODE_RE = /\b(?:otp|code|pin|verif|confirm|2fa|two[- ]?factor|six[- ]?digit)\b/i;
        let candidate = null;
        for (const el of inputs) {
            if (!isVisible(el) || el.disabled || el.readOnly) continue;
            if (el.value && String(el.value).trim()) continue;
            const meta = ((el.name || '') + ' ' + (el.id || '') + ' ' + (el.placeholder || '') + ' ' +
                (el.getAttribute('autocomplete') || '') + ' ' + labelOf(el)).trim();
            // Skip newsletter/search forms tagged earlier
            if (el.getAttribute('data-jb-skip')) continue;
            if (CODE_RE.test(meta) || /one[- ]?time/i.test(meta)) {
                candidate = el;
                break;
            }
            // Last-resort signal: a small numeric input with maxlength
            // 4-8 alone on the page (typical OTP widget).
            const ml = parseInt(el.getAttribute('maxlength') || '0', 10);
            if (ml >= 4 && ml <= 8 && (el.getAttribute('inputmode') === 'numeric' || el.type === 'tel' || el.type === 'number')) {
                // Also require the page body to mention verification.
                const bodyTxt = (document.body?.innerText || '').slice(0, 4000);
                if (/verif|confirm.{0,5}email|code.{0,20}email|enter.{0,15}code|sent.{0,15}code|check.{0,15}email/i.test(bodyTxt)) {
                    candidate = el;
                    break;
                }
            }
        }
        if (!candidate) return null;
        const tag = 'jb-otp-' + Math.random().toString(36).slice(2, 10);
        candidate.setAttribute('data-jb-otp', tag);
        return tag;
    }).catch(() => null);
    return id ? `[data-jb-otp="${id}"]` : null;
}

// ─── IMAP: FETCH RECENT VERIFICATION CODE ────────────────────────────────
// Polls Gmail every `pollIntervalMs` for new messages since `sinceTs`.
// Returns the first 4-8 digit code found in a verification-flavored
// subject or body. Timeouts cleanly.
async function fetchVerificationCode({ sinceTs, timeoutMs = 60000, hint = '' }) {
    if (!IMAP_USER || !IMAP_PASS) {
        return { code: null, error: 'IMAP_USER / IMAP_PASS not configured (set SMTP_USER + SMTP_PASS in .env)' };
    }
    const deadline = Date.now() + timeoutMs;
    const pollIntervalMs = 3000;
    const hintRe = hint ? new RegExp(hint.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&'), 'i') : null;

    let client;
    try {
        client = new ImapFlow({
            host: IMAP_HOST,
            port: IMAP_PORT,
            secure: true,
            auth: { user: IMAP_USER, pass: IMAP_PASS },
            logger: false,
        });
        await client.connect();
    } catch (e) {
        return { code: null, error: `IMAP connect failed: ${e.message.slice(0, 120)}` };
    }

    let foundCode = null;
    let attempts = 0;
    try {
        while (Date.now() < deadline && !foundCode) {
            attempts++;
            const lock = await client.getMailboxLock('INBOX');
            try {
                // Search for messages received after submit click. Gmail's
                // IMAP supports SINCE with a date but not down-to-the-second,
                // so we widen to "today" and then filter by internalDate.
                const sinceDate = new Date(sinceTs - 5 * 60 * 1000);  // 5min slack
                const uids = await client.search({ since: sinceDate }, { uid: true });
                // Walk newest first
                uids.sort((a, b) => b - a);
                for (const uid of uids.slice(0, 20)) {
                    const msg = await client.fetchOne(uid, {
                        envelope: true,
                        bodyParts: ['1', 'TEXT'],
                        source: false,
                        flags: true,
                    }).catch(() => null);
                    if (!msg) continue;
                    if (msg.envelope?.date && new Date(msg.envelope.date).getTime() < sinceTs - 60000) continue;
                    const subject = msg.envelope?.subject || '';
                    const from = (msg.envelope?.from || []).map(a => a.address || '').join(' ');
                    let body = '';
                    try {
                        if (msg.bodyParts instanceof Map) {
                            const part1 = msg.bodyParts.get('TEXT') || msg.bodyParts.get('1');
                            if (part1) body = part1.toString('utf8');
                        }
                    } catch {}
                    const haystack = subject + ' ' + body;
                    // Must look like a verification message AND, if we
                    // have a company hint, mention it.
                    if (!VERIFICATION_SUBJECT_RE.test(subject) && !VERIFICATION_SUBJECT_RE.test(body.slice(0, 1000))) continue;
                    if (hintRe && !hintRe.test(haystack)) {
                        // Still allow if subject screams verification — recruiter
                        // emails often come from third-party domains (Auth0, Twilio).
                        if (!VERIFICATION_SUBJECT_RE.test(subject)) continue;
                    }
                    // Extract the code from the VISIBLE email text (alphanumeric-
                    // aware, HTML-stripped) — not a digit-only match that grabbed
                    // "15372" out of the "#15372C" hex color.
                    const extracted = extractVerificationCode(subject, body);
                    if (extracted) {
                        foundCode = extracted;
                        console.log(`[verify] Found code ${foundCode} in email from ${from} (subject: "${subject.slice(0, 60)}")`);
                        // Mark as seen so we don't re-process it on a later run.
                        try { await client.messageFlagsAdd(uid, ['\\Seen'], { uid: true }); } catch {}
                        break;
                    }
                }
            } finally {
                lock.release();
            }
            if (!foundCode) {
                await new Promise(r => setTimeout(r, pollIntervalMs));
            }
        }
    } catch (e) {
        return { code: null, error: `IMAP poll failed: ${e.message.slice(0, 120)}` };
    } finally {
        try { await client.logout(); } catch {}
    }
    if (!foundCode) {
        return { code: null, error: `No verification code received within ${Math.round(timeoutMs/1000)}s (${attempts} polls)` };
    }
    return { code: foundCode, error: null };
}

// ─── ORCHESTRATOR ────────────────────────────────────────────────────────
// Call AFTER clickSubmit. Returns:
//   { handled: false }                       — no code step present
//   { handled: true, success: true, code }   — code fetched + typed + verify clicked
//   { handled: true, success: false, error } — code step appeared but couldn't complete
//
// `hint` is a substring (typically job.company) used to disambiguate
// when multiple verification emails are in the inbox.
async function handleEmailVerification(page, { hint = '', detectTimeoutMs = 15000, fetchTimeoutMs = 60000 } = {}) {
    // Snapshot the submit timestamp BEFORE waiting — Gmail's internalDate
    // is in seconds, so we want to match emails arriving after this moment.
    const sinceTs = Date.now();

    // Step 1 — wait up to detectTimeoutMs for a code-entry UI to appear.
    let codeSel = null;
    const detectDeadline = Date.now() + detectTimeoutMs;
    while (Date.now() < detectDeadline && !codeSel) {
        codeSel = await detectCodeInput(page);
        if (codeSel) break;
        await new Promise(r => setTimeout(r, 1200));
    }
    if (!codeSel) return { handled: false };

    console.log(`[verify] Code-entry field detected (${codeSel}) — fetching from inbox...`);

    // Step 2 — poll IMAP for the verification email.
    const { code, error } = await fetchVerificationCode({ sinceTs, timeoutMs: fetchTimeoutMs, hint });
    if (!code) {
        console.log(`[verify] ${error}`);
        return { handled: true, success: false, error };
    }

    // Step 3 — type code into the field. Keyboard typing rather than
    // value-set so React-controlled inputs see the change.
    try {
        await page.focus(codeSel);
        // Clear any existing content.
        await page.evaluate((s) => {
            const el = document.querySelector(s);
            if (el && 'value' in el) {
                const proto = el.tagName === 'INPUT' ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
                if (el._valueTracker) el._valueTracker.setValue('');
                Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, '');
            }
        }, codeSel).catch(() => {});
        await page.type(codeSel, code, { delay: 60 });
        await new Promise(r => setTimeout(r, 500));
    } catch (e) {
        return { handled: true, success: false, error: `Type failed: ${e.message.slice(0, 100)}` };
    }

    // Step 4 — click the verify/submit button. Many forms auto-submit on
    // the last digit, but we click to be safe. Find by visible text:
    // "Verify" / "Submit" / "Confirm" / "Continue".
    // Click a verify/confirm button SPECIFIC to the code step. Deliberately do
    // NOT match the main "Submit application" button or press Enter — the caller
    // re-submits the form itself (Greenhouse's email literally says "enter the
    // code, resubmit your application"), and submitting here too would risk a
    // duplicate application.
    const clicked = await page.evaluate(() => {
        const btns = [...document.querySelectorAll('button, input[type="submit"], a[role="button"]')]
            .filter(b => !b.disabled && b.offsetParent !== null);
        const t = btns.find(b => /^(verify|confirm)( code| email)?$/i.test(
            (b.value || b.textContent || '').replace(/\s+/g, ' ').trim()
        ));
        if (t) { t.click(); return true; }
        return false;
    }).catch(() => false);

    console.log(`[verify] Code typed${clicked ? ' + verify button clicked' : ' (caller will resubmit)'}`);
    await new Promise(r => setTimeout(r, 800));
    return { handled: true, success: true, code };
}

module.exports = { handleEmailVerification, detectCodeInput, fetchVerificationCode };
