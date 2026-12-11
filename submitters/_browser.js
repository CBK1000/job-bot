// Shared browser instance + human-like helpers
// Uses puppeteer-extra + stealth plugin to defeat basic bot detection
// (Cloudflare, DataDome v1). Stealth alone fails ~70% of the time against
// modern DataDome v2 — Tier 1 hardening layered on top:
//   • headful Chrome by default (headless leaks WebGL/audio/plugin
//     fingerprints that DataDome v2 and Cloudflare key on)
//   • persistent user-data-dir so cookies + session warmth carry across
//     runs (one solved captcha keeps an ATS quiet for days)
//   • off-screen window position so the visible Chrome doesn't steal focus
//   • every page emulates the profile's timezone + Accept-Language en-US
//     to match the rest of the candidate profile
// Set JOB_BOT_HEADLESS=1 to force the old headless mode (e.g. on a server
// without a display).
const path = require('path');
const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
puppeteer.use(StealthPlugin());

const PROFILE_DIR = require('../paths').p('.chrome-profile');
const HEADLESS = process.env.JOB_BOT_HEADLESS === '1';
// Interactive mode: when a captcha is detected, pause and wait for the user
// to solve it in the Chrome window instead of bailing to manual_review.
// Implies headful + on-screen window so the user can actually see/click.
const INTERACTIVE = process.env.JOB_BOT_INTERACTIVE === '1';
const CAPTCHA_WAIT_MS = parseInt(process.env.JOB_BOT_CAPTCHA_WAIT_MS || '120000', 10);
const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

let browser = null;

// A crashed/killed run can leave a Chrome process holding .chrome-profile, which
// makes the next launch fail ("browser is already running"). Kill only Chrome
// processes whose command line points at OUR profile dir (never the user's own
// browser), then let the caller retry.
function killOrphanChrome() {
    if (process.platform !== 'win32') return;
    try {
        const marker = PROFILE_DIR.replace(/'/g, "''");
        require('child_process').execFileSync('powershell.exe', ['-NoProfile', '-Command',
            "Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | Where-Object { $_.CommandLine -like '*" + marker + "*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"],
            { stdio: 'ignore', timeout: 20000 });
    } catch {}
}

// A killed/crashed run leaves its open tabs in the profile's saved session, and the next launch
// RESTORES them all (hundreds of renderer processes, RAM gone, every page times out). Cookies and
// logins are kept; only the saved-tabs state is cleared, and the crash flag is reset.
function clearSavedSession() {
    const fs = require('fs');
    const def = path.join(PROFILE_DIR, 'Default');
    for (const n of ['Sessions', 'Session Storage', 'Current Session', 'Current Tabs', 'Last Session', 'Last Tabs']) {
        try { fs.rmSync(path.join(def, n), { recursive: true, force: true }); } catch {}
    }
    try {
        const pf = path.join(def, 'Preferences');
        if (fs.existsSync(pf)) {
            const p = JSON.parse(fs.readFileSync(pf, 'utf8'));
            p.profile = p.profile || {};
            p.profile.exit_type = 'Normal';
            p.profile.exited_cleanly = true;
            fs.writeFileSync(pf, JSON.stringify(p));
        }
    } catch {}
}

async function getBrowser() {
    if (!browser || !browser.isConnected()) {
        clearSavedSession();
        const args = [
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-blink-features=AutomationControlled',
            '--disable-features=IsolateOrigins,site-per-process,CalculateNativeWinOcclusion',
            '--lang=en-US,en',
            // The window is parked off-screen. Without these, Chrome treats it as occluded/backgrounded and
            // throttles or freezes its tabs, which shows up as "Network.setUserAgentOverride timed out" and
            // "Navigation timeout" on every page.
            '--disable-backgrounding-occluded-windows',
            '--disable-renderer-backgrounding',
            '--disable-background-timer-throttling',
            '--no-first-run',
            '--no-default-browser-check',
            '--disable-session-crashed-bubble',
            '--hide-crash-restore-bubble',
        ];
        if (!HEADLESS) {
            // Interactive mode needs the window on-screen so the user can
            // solve captchas. Non-interactive headful mode parks the window
            // off-screen so it doesn't steal focus — we still launch headful
            // for fingerprint reasons, not for the user's eyes.
            if (INTERACTIVE) {
                args.push('--window-position=50,50', '--window-size=1280,900');
            } else {
                args.push('--window-position=-3000,0', '--window-size=1280,900');
            }
        }
        const launchOpts = {
            headless: HEADLESS ? 'new' : false,
            userDataDir: PROFILE_DIR,
            args,
            defaultViewport: HEADLESS ? { width: 1280, height: 900 } : null,
            ignoreDefaultArgs: ['--enable-automation'],
            // Default is 180s; a wedged tab ("Target.createTarget timed out") then
            // stalls a whole job. Fail faster so the batch moves on.
            protocolTimeout: 90000,
        };
        try {
            browser = await puppeteer.launch(launchOpts);
        } catch (e) {
            console.log('[browser] launch failed (' + String(e.message).slice(0, 80) + ') — clearing orphan Chrome and retrying once');
            killOrphanChrome();
            await new Promise(r => setTimeout(r, 2500));
            browser = await puppeteer.launch(launchOpts);
        }

        // Auto-harden every page the submitters open: UA, timezone, locale.
        // Done here (not per-submitter) so any future submitter inherits it
        // and we can't forget to call it. Each setting is best-effort —
        // failures (e.g. about:blank pages) don't break the launch.
        const origNewPage = browser.newPage.bind(browser);
        browser.newPage = async () => {
            const page = await origNewPage();
            try { await page.setUserAgent(DEFAULT_UA); } catch {}
            try { await page.emulateTimezone(require(require('../paths').profilePath).timezone || 'UTC'); } catch {}
            try { await page.setExtraHTTPHeaders({ 'Accept-Language': 'en-US,en;q=0.9' }); } catch {}
            return page;
        };
    }
    return browser;
}

// Close politely, but never hang: a wedged Chrome can ignore close(), so after 6s
// kill the process outright. Always leaves `browser` null so the next job relaunches.
async function closeBrowser() {
    const b = browser;
    browser = null;
    if (!b) return;
    const proc = b.process && b.process();
    await Promise.race([b.close().catch(() => {}), new Promise(r => setTimeout(r, 6000))]);
    try { if (proc && !proc.killed && proc.exitCode === null) proc.kill('SIGKILL'); } catch {}
}

// Failed or timed-out jobs used to leave their tabs open. Hundreds of leaked renderer processes
// exhausted RAM/CPU and made every later page time out. Called after every job.
async function closeStrayPages() {
    if (!browser) return;
    try {
        const pages = await Promise.race([browser.pages(), new Promise(r => setTimeout(() => r([]), 8000))]);
        for (const p of pages) { try { await Promise.race([p.close({ runBeforeUnload: false }), new Promise(r => setTimeout(r, 4000))]); } catch {} }
    } catch {}
}

// ─── HUMAN-LIKE TYPING ────────────────────────────────────────────────
async function humanType(page, selector, text, opts = {}) {
    await page.waitForSelector(selector, { visible: true, timeout: 8000 });
    await page.click(selector);
    await randomDelay(200, 500);
    // Clear existing content
    await page.evaluate(s => { const el = document.querySelector(s); if (el) el.value = ''; }, selector);
    // Type character by character with variable delay
    for (const char of String(text)) {
        await page.type(selector, char, { delay: 40 + Math.random() * 80 });
    }
    await randomDelay(100, 300);
}

// ─── HUMAN-LIKE SELECT ────────────────────────────────────────────────
async function humanSelect(page, selector, value) {
    await page.waitForSelector(selector, { visible: true, timeout: 8000 });
    await randomDelay(200, 400);
    await page.select(selector, value);
    await randomDelay(100, 300);
}

// ─── FILE UPLOAD ──────────────────────────────────────────────────────
async function uploadFile(page, selector, filePath) {
    const input = await page.waitForSelector(selector, { timeout: 8000 });
    await input.uploadFile(filePath);
    await randomDelay(500, 1500);
}

// ─── RANDOM DELAY ─────────────────────────────────────────────────────
function randomDelay(min, max) {
    const ms = min + Math.random() * (max - min);
    return new Promise(r => setTimeout(r, ms));
}

// ─── SCROLL TO ELEMENT ────────────────────────────────────────────────
async function scrollTo(page, selector) {
    await page.evaluate(s => {
        const el = document.querySelector(s);
        if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, selector);
    await randomDelay(300, 600);
}

// ─── NETWORK-LEVEL SUBMISSION TRACKING ───────────────────────────────────
// Each ATS responds to the apply POST with a status code that's the only
// reliable signal of whether the application went through:
//   - 2xx → applied
//   - 4xx/5xx → server rejected (often: captcha, missing field, dedupe)
//
// Inferring success from page text is unreliable — Lever/Greenhouse/Ashby
// listings often contain "thanks for your interest" anywhere in the JD
// itself, which falsely triggered our previous regex-based detection.
//
// Returns a promise that resolves with { url, status, ok } on the NEXT
// application-related POST response received by this page, or null on
// timeout (default 45s). Captcha / widget / tracking POSTs are skipped.
function trackApplyPost(page, opts = {}) {
    // In interactive mode, extend the post-submit wait so the user has time
    // to solve a captcha that the ATS pops up *after* the submit click
    // (typical of Lever's hCaptcha and some Greenhouse v3 deployments).
    // Without this, the 45s default elapses before the user can finish the
    // puzzle and the bot times out with "no response captured" even though
    // the application is one click away from going through.
    const baseTimeoutMs = opts.timeoutMs || 45000;
    const timeoutMs = INTERACTIVE ? Math.max(baseTimeoutMs, CAPTCHA_WAIT_MS + 15000) : baseTimeoutMs;
    // Patterns: provider-specific apply endpoints. Includes Ashby's GraphQL
    // submit mutation, Lever's apply, Greenhouse boards, SmartRecruiters,
    // Workable, Recruitee.
    // Note: the Greenhouse "remix" form submits to boards.greenhouse.io/embed/
    // {slug}/jobs/{token} — confirmed by capture — which matched none of the
    // generic patterns, so successful applies were silently mis-read as "no
    // response captured" (manual_review). The /embed/.../jobs/<id> branch fixes
    // that. The form-load GET (/embed/job_app?...) doesn't match it, and we only
    // consider POSTs here, so there's no false positive on page load.
    const APPLY_RE = /\/apply\b|\/applications?\b|\/candidate(?:s|\b)|\/submit\/|\/oneclick-ui\/.+\/application|\/postings\/[^/]+\/[a-f0-9-]+\b|\/embed\/[^/]+\/jobs\/\d+|graphql|ApiSubmitApplication|ApiSubmitSingleApplicationFormAction/i;
    const SKIP_RE = /hcaptcha|recaptcha|linkedin|googleapis|googletagmanager|google-analytics|datadome\b|cloudflare|stripe|segment|amplitude|sentry|honeypot|parseResume|cdn-cgi/i;
    // For GraphQL endpoints, we only care about the actual submit operation,
    // not the dozens of setFormValue / autocomplete / fetch-job calls.
    const SUBMIT_OPS_RE = /SubmitApplication|SubmitSingleApplicationForm|CreateApplication|SubmitCandidate|ApplyForJob/i;

    return new Promise((resolve) => {
        let done = false;
        let alerted = false;
        // Captcha watcher — when running interactively, poll for a visible
        // captcha that pops up after submit. Announce it once (banner +
        // bringToFront) so the user knows to look at the Chrome window.
        // After the user solves, the ATS auto-fires the apply POST and the
        // response handler below resolves normally.
        const watcher = INTERACTIVE ? setInterval(async () => {
            if (done || alerted) return;
            const captcha = await detectCaptcha(page).catch(() => null);
            if (captcha) {
                alerted = true;
                const seconds = Math.round(timeoutMs / 1000);
                console.log(`\n${'═'.repeat(60)}`);
                console.log(`  ${captcha} appeared after submit — solve it in Chrome`);
                console.log(`  Bot will continue automatically once the site submits.`);
                console.log(`  Up to ${seconds}s remaining on this submission.`);
                console.log(`${'═'.repeat(60)}\n`);
                try { await page.bringToFront(); } catch {}
            }
        }, 1500) : null;

        const cleanup = () => {
            try { page.off('response', onResp); } catch {}
            if (watcher) clearInterval(watcher);
        };
        const onResp = async (resp) => {
            if (done) return;
            const req = resp.request();
            if (req.method() !== 'POST') return;
            const url = resp.url();
            if (SKIP_RE.test(url)) return;
            const looksApply = APPLY_RE.test(url);
            if (!looksApply) return;
            // GraphQL endpoints fire many POSTs — only treat one as the
            // submission when its body names a submit operation.
            if (/graphql/i.test(url)) {
                const postData = req.postData() || '';
                if (!SUBMIT_OPS_RE.test(postData)) return;
            }
            done = true;
            cleanup();
            const status = resp.status();
            let body = '';
            try { body = await resp.text(); } catch {}
            resolve({ url, status, body, ok: status >= 200 && status < 300 });
        };
        page.on('response', onResp);
        setTimeout(() => {
            if (done) return;
            done = true;
            cleanup();
            resolve(null);
        }, timeoutMs);
    });
}

// Provider-specific check: did the response body indicate REAL success or
// was it a 200 with embedded validation errors? Returns
// { ok, errors[] }. For unrecognized formats, ok defaults to the http-2xx.
function interpretApplyResponse(applyResp) {
    if (!applyResp) return { ok: false, errors: ['no response captured'] };
    if (!applyResp.ok) return { ok: false, errors: [`HTTP ${applyResp.status}`] };
    const body = applyResp.body || '';
    // Ashby (GraphQL): look for errorMessages or formErrors in nested data
    if (/submitApplicationFormAction|SubmitSingleApplicationFormAction/i.test(body)) {
        try {
            const j = JSON.parse(body);
            const errMsgs = j?.data?.submitApplicationFormAction?.applicationFormResult?.errorMessages
                || j?.data?.submitApplicationFormAction?.errorMessages
                || j?.errors?.map(e => e.message);
            if (Array.isArray(errMsgs) && errMsgs.length > 0) {
                return { ok: false, errors: errMsgs };
            }
            // Look for explicit success flag
            const messages = j?.data?.submitApplicationFormAction?.messages;
            return { ok: true, messages };
        } catch { /* fall through */ }
    }
    // Lever returns JSON {ok: false, error: ...} or {ok: true, applicationId}
    if (/^[\s{]*[{[]/.test(body) && /lever|applicationId|"ok"/.test(body)) {
        try {
            const j = JSON.parse(body);
            if (j.ok === false) return { ok: false, errors: [j.error || j.message || 'rejected'] };
            if (j.applicationId) return { ok: true, applicationId: j.applicationId };
        } catch {}
    }
    // SmartRecruiters / Greenhouse: usually redirect to a "thanks" URL on
    // success or return the same form HTML on failure. If the body contains
    // an obvious validation error, mark as failed.
    if (/this field is required|please (enter|fill|select|provide)|validation (error|failed)/i.test(body)) {
        // Extract a hint of which fields
        const hits = body.match(/(?:please (?:enter|fill|select|provide)[^\n.<]*|[\w ]+ is required\.?)/gi) || [];
        return { ok: false, errors: hits.slice(0, 3) };
    }
    // Default: trust the 2xx status
    return { ok: true };
}

// Detect a *visible* captcha challenge on the page. Critical: hCaptcha and
// Turnstile load an invisible background iframe on every page that uses
// them for passive fingerprinting — flagging those would (and did) cause
// false pre-flight bails on sites like Lever where the actual challenge
// only appears at submit time and only if the fingerprint looks suspicious.
//
// We require width > 50, height > 50, and offsetParent !== null to count
// an iframe as a real visible challenge. DataDome blocks pages by replacing
// the entire body with a full-screen iframe — that always passes the size
// check. Lever's passive hCaptcha iframe is 0×0 → ignored.
async function detectCaptcha(page) {
    return await page.evaluate(() => {
        const isVisible = (el) => {
            if (!el || el.offsetParent === null) return false;
            const r = el.getBoundingClientRect();
            return r.width > 50 && r.height > 50;
        };
        const iframes = [...document.querySelectorAll('iframe')];
        for (const f of iframes) {
            if (!isVisible(f)) continue;
            const src = f.src || '';
            if (/hcaptcha\.com/i.test(src)) return 'hCaptcha';
            if (/google\.com\/recaptcha/i.test(src)) return 'reCAPTCHA';
            if (/turnstile|challenges\.cloudflare/i.test(src)) return 'Cloudflare Turnstile';
            if (/captcha-delivery\.com/i.test(src)) return 'DataDome';
            if (/perimeterx|px-cdn/i.test(src)) return 'PerimeterX';
        }
        // Visible widget by class (some providers use a div wrapper)
        const w = document.querySelector('.h-captcha, .g-recaptcha, [data-sitekey]');
        if (w && isVisible(w)) return 'captcha widget';
        return null;
    }).catch(() => null);
}

// Pause and let the user solve the captcha in the Chrome window. Returns
// true if the captcha iframe disappeared within the timeout (user solved),
// false otherwise (timeout, non-interactive mode, or page closed). The
// caller decides what to do with `false` — typically write a manual kit.
//
// Detection key: every supported provider (DataDome, hCaptcha, reCAPTCHA,
// Turnstile, PerimeterX) injects its widget inside an <iframe> whose src
// names the provider. When the user passes the challenge, those iframes
// are removed from the DOM. Polling for their absence is the most reliable
// "solved" signal we can get without provider-specific SDK hooks.
async function waitForCaptchaClear(page, label) {
    if (!INTERACTIVE) return false;
    const seconds = Math.round(CAPTCHA_WAIT_MS / 1000);
    // Surface the Chrome window so the user can actually see + click.
    try { await page.bringToFront(); } catch {}
    console.log(`\n${'═'.repeat(60)}`);
    console.log(`  ${label} — solve the captcha in the Chrome window`);
    console.log(`  Waiting up to ${seconds}s, then continuing automatically.`);
    console.log(`  (After solving, the bot will resume — don't click submit.)`);
    console.log(`${'═'.repeat(60)}\n`);
    const cleared = await page.waitForFunction(() => {
        const iframes = [...document.querySelectorAll('iframe')];
        for (const f of iframes) {
            const src = f.src || '';
            if (/hcaptcha\.com|google\.com\/recaptcha|challenges\.cloudflare|turnstile|captcha-delivery\.com|perimeterx|px-cdn/i.test(src)) {
                // Iframe still present — but check if it's hidden (some
                // providers hide rather than remove after a successful solve).
                const r = f.getBoundingClientRect();
                if (r.width > 0 && r.height > 0 && f.offsetParent !== null) return false;
            }
        }
        // Also fail-fast if a visible widget container is still there
        const w = document.querySelector('.h-captcha, .g-recaptcha, [data-sitekey]');
        if (w && w.offsetParent !== null) return false;
        return true;
    }, { timeout: CAPTCHA_WAIT_MS, polling: 1000 }).then(() => true).catch(() => false);
    if (cleared) console.log(`  ✓ Captcha cleared, continuing.`);
    else console.log(`  ✗ Captcha not cleared in ${seconds}s — falling back to manual_review.`);
    return cleared;
}

// Fallback when no apply POST response was captured (it often is not, even on a real success):
// read the page itself for an explicit confirmation. Deliberately strict: it needs a confirmation
// phrase in the visible text AND no visible form validation error, so a long job description that
// says "thanks for your interest" cannot trigger it. A false negative only means manual review.
async function pageShowsSuccess(page) {
    try {
        await new Promise(r => setTimeout(r, 2500));
        const url = page.url();
        const info = await page.evaluate(() => {
            const t = (document.body && document.body.innerText || '').replace(/\s+/g, ' ');
            const alerts = Array.from(document.querySelectorAll('[role="alert"],[class*="error" i],[class*="invalid" i]'))
                .filter(e => e.offsetParent !== null).map(e => (e.innerText || '').trim()).filter(Boolean);
            return { head: t.slice(0, 1500), alerts: alerts.slice(0, 5) };
        });
        const ok = /application (was |has been )?(successfully )?(submitted|received|sent)|successfully submitted|thank(s| you) for (applying|your application|submitting)|we('| ha)ve received your application|your application (is|has been) (in|received)|application complete/i.test(info.head)
            || new RegExp(String.fromCharCode(47) + "(confirmation|thanks?|thank-you|submitted|success)(?:[/?#]|$)", "i").test(url);
        const failed = info.alerts.some(a => /required|invalid|error|please/i.test(a)) && !/successfully/i.test(info.head);
        return ok && !failed;
    } catch { return false; }
}
async function interpretWithPage(applyResp, page) {
    const interp = interpretApplyResponse(applyResp);
    if (interp.ok || applyResp) return interp; // a captured response is authoritative
    if (await pageShowsSuccess(page)) return { ok: true, via: 'success-page' };
    return interp;
}

module.exports = { pageShowsSuccess, interpretWithPage, getBrowser, closeBrowser, closeStrayPages, humanType, humanSelect, uploadFile, randomDelay, scrollTo, trackApplyPost, detectCaptcha, interpretApplyResponse, waitForCaptchaClear };
