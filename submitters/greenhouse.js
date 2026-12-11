// Greenhouse job board form submitter
// URL shapes:
//   boards.greenhouse.io/{slug}/jobs/{token}
//   boards.greenhouse.io/embed/job_app?for={slug}&token={token}
//   job-boards.greenhouse.io/{slug}/jobs/{token}                 (v3, React)
//   job-boards.eu.greenhouse.io/{slug}/jobs/{token}              (regional)
//   {company-domain}/careers/...?gh_jid={token}                  (custom domain)
//
// v2 (boards.greenhouse.io) is the classic form with native inputs.
// v3 (job-boards.greenhouse.io) is a React rewrite that uses combobox-style
// dropdowns for nearly every demographic/custom question. The earlier version
// of this submitter only handled native <select> — every v3 form failed with
// "Form validation error" because the required dropdowns stayed empty.
//
// This rewrite delegates form filling to submitters/_filler.js which handles
// both classic and React combobox patterns.

const path = require('path');
const fs = require('fs');
const { getBrowser, randomDelay, trackApplyPost, detectCaptcha, interpretApplyResponse, interpretWithPage, waitForCaptchaClear } = require('./_browser');
const filler = require('./_filler');
const { manualReviewError } = require('./_kit');
const { ensureCvPdf } = require('./_resume');
const { fillWithLLM } = require('./_llm_answer');
const { handleEmailVerification } = require('./_email_verify');
const profile = require(require('../paths').profilePath);
const faq = require(require('../paths').faqPath);
const { currentRole } = require('../candidate');

function parseGreenhouseUrl(url, job) {
    // Format 1: boards.greenhouse.io/SLUG/jobs/TOKEN
    let m = url.match(/boards\.greenhouse\.io\/([^/]+)\/jobs\/(\d+)/);
    if (m) return { slug: m[1], token: m[2], variant: 'classic' };
    // Format 2: boards.greenhouse.io/embed/job_app?for=SLUG&token=TOKEN
    m = url.match(/boards\.greenhouse\.io.*[?&]for=([^&]+).*[?&]token=(\d+)/);
    if (m) return { slug: m[1], token: m[2], variant: 'classic' };
    // Format 3: job-boards.greenhouse.io/SLUG/jobs/TOKEN  (incl. .eu / .us)
    m = url.match(/job-boards(?:\.[a-z]{2,3})?\.greenhouse\.io\/([^/]+)\/jobs\/(\d+)/);
    if (m) return { slug: m[1], token: m[2], variant: 'v3' };
    // Format 3b: boards.eu.greenhouse.io/SLUG/jobs/TOKEN (legacy regional)
    m = url.match(/boards\.[a-z]{2,3}\.greenhouse\.io\/([^/]+)\/jobs\/(\d+)/);
    if (m) return { slug: m[1], token: m[2], variant: 'classic' };
    // Format 4: custom domain with gh_jid param
    m = url.match(/[?&]gh_jid=(\d+)/);
    if (m) {
        const token = m[1];
        if (job && job.external_id) {
            const parts = String(job.external_id).split(':');
            if (parts.length >= 2) return { slug: parts[0], token, variant: 'classic' };
        }
        if (job && job.company) {
            const slug = job.company.toLowerCase().replace(/[^a-z0-9]+/g, '');
            return { slug, token, variant: 'classic' };
        }
        return null;
    }
    return null;
}

async function submit(job, tailored) {
    const parsed = parseGreenhouseUrl(job.url || '', job);
    const current = currentRole(profile);
    if (!parsed) throw new Error('Not a Greenhouse URL: ' + job.url);

    // Greenhouse serves two embed paths:
    //   boards.greenhouse.io/embed/job_app?for=X&token=Y    ← v2 wrapper
    //   job-boards.greenhouse.io/embed/job_app?for=X&token=Y ← v3, real form
    // Loading the v2 wrapper embeds the v3 frame as a CHILD iframe — and
    // page.evaluate / page.$ only see the outer document, so every fill was
    // silently no-oping. Going directly to the v3 URL puts the form fields
    // in the top-level document where our selectors actually reach them.
    const applyUrl = `https://job-boards.greenhouse.io/embed/job_app?for=${parsed.slug}&token=${parsed.token}`;
    const browser = await getBrowser();
    const page = await browser.newPage();
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36');

    try {
        console.log(`[greenhouse] Loading ${applyUrl}`);
        await page.goto(applyUrl, { waitUntil: 'networkidle2', timeout: 30000 });
        await randomDelay(1500, 3000);

        // Wait for form inputs to render (covers v3 React mount)
        await page.waitForSelector(
            '#first_name, input[name="job_application[first_name]"], input[name="first_name"], input[autocomplete="given-name"], input[type="email"]',
            { timeout: 15000 }
        ).catch(() => {});

        const firstName = profile.name.split(' ')[0];
        const lastName = profile.name.split(' ').slice(1).join(' ');

        // ─── STANDARD CONTACT FIELDS ─────────────────────────────────────
        // Try classic Greenhouse v2 selectors first — fast path when present.
        // For v3 (React) the selectors won't match, so fall through to the
        // pattern-driven filler which uses keyboard typing for reliable
        // onChange dispatch.
        await filler.fillBySelector(page, '#first_name, input[name="job_application[first_name]"], input[name="first_name"]', firstName);
        await filler.fillBySelector(page, '#last_name, input[name="job_application[last_name]"], input[name="last_name"]', lastName);
        await filler.fillBySelector(page, '#email, input[name="job_application[email]"], input[name="email"], input[type="email"]', profile.contact.email);
        await filler.fillBySelector(page, '#phone, input[name="job_application[phone]"], input[name="phone"], input[type="tel"]', profile.contact.phone);

        // Pattern fallback — only fires on inputs that fillBySelector didn't
        // already touch (fillByPattern skips inputs that have a value). Order
        // matters: most-specific labels first so "First Name" wins over
        // "Preferred First Name" for the canonical first-name slot.
        await filler.fillByPattern(page, ['^first.?name$|given.?name'], firstName);
        await filler.fillByPattern(page, ['preferred.{0,5}first.?name|preferred.{0,5}name|nickname'], firstName);
        await filler.fillByPattern(page, ['^last.?name$|family.?name|surname'], lastName);
        await filler.fillByPattern(page, ['^email$|email.?address'], profile.contact.email);
        await filler.fillByPattern(page, ['^phone$|mobile|^tel$'], profile.contact.phone);
        await filler.fillByPattern(page, ['linkedin'], profile.contact.linkedin);
        await filler.fillByPattern(page, ['website|portfolio|personal.?(url|site)'], profile.contact.portfolio);
        await filler.fillByPattern(page, ['^github$|github\\.com'], profile.contact.github || '');
        // Don't fill `location/city/address` directly — the QA layer handles
        // Country and Location (from profile.json) with
        // label-driven precision so "Country" doesn't get "the profile location".
        await filler.fillByPattern(page, ['current.?(company|employer)'], current.company);
        await filler.fillByPattern(page, ['current.?(title|role|position)'], current.title);

        // ─── RESUME UPLOAD ───────────────────────────────────────────────
        // PDF only — Greenhouse parses the file server-side and HTML
        // gets rejected.
        const cvPath = await ensureCvPdf(job.id);
        if (cvPath) {
            const resumeInput = await page.$('input[type="file"][name*="resume" i], input[type="file"][id*="resume" i], input[type="file"]');
            if (resumeInput) {
                console.log('[greenhouse] Uploading resume...');
                await resumeInput.uploadFile(cvPath);
                await randomDelay(1500, 3000);
            }
        }

        // ─── COVER LETTER ────────────────────────────────────────────────
        if (tailored && tailored.cover_letter) {
            const filled = await page.evaluate((text) => {
                const tas = [...document.querySelectorAll('textarea')];
                let t = tas.find(x => /cover.?letter|additional|message|introduction/i.test(
                    (x.name || '') + ' ' + (x.id || '') + ' ' + (x.placeholder || '') + ' ' +
                    (x.getAttribute('aria-label') || '')
                ));
                if (!t && tas.length === 1) t = tas[0];
                if (t) {
                    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
                    setter.call(t, text);
                    t.dispatchEvent(new Event('input', { bubbles: true }));
                    t.dispatchEvent(new Event('change', { bubbles: true }));
                    return true;
                }
                return false;
            }, tailored.cover_letter).catch(() => false);
            if (filled) console.log('[greenhouse] Filled cover letter');
            else {
                // Try a second file input for cover-letter upload
                const coverPath = path.resolve(require('../paths').p('output'), String(job.id), 'cover_letter.html');
                if (fs.existsSync(coverPath)) {
                    const fileInputs = await page.$$('input[type="file"]');
                    if (fileInputs.length >= 2) {
                        try { await fileInputs[1].uploadFile(coverPath); await randomDelay(1500, 3000); } catch {}
                    }
                }
            }
        }

        // ─── CUSTOM QUESTIONS + DEMOGRAPHICS (combobox-aware) ────────────
        await filler.fillFromQA(page, filler.defaultQAPairs(tailored?.answers, faq));

        // ─── DUPLICATE-AWARE CONTACT FIELDS ──────────────────────────────
        // Greenhouse v3 React forms render the same logical field 2-7×.
        // fillByPattern only fills the first occurrence, leaving the rest
        // required-empty. fillAllByLabel hits every visible empty match.
        const firstNameCount = await filler.fillAllByLabel(page, '^first.?name|given.?name', firstName);
        const lastNameCount = await filler.fillAllByLabel(page, '^last.?name|family.?name|surname', lastName);
        const emailCount = await filler.fillAllByLabel(page, '^email|email.{0,5}address', profile.contact.email);
        const phoneCount = await filler.fillAllByLabel(page, '^phone|mobile|telephone', profile.contact.phone);
        const linkedinCount = await filler.fillAllByLabel(page, 'linkedin', profile.contact.linkedin);
        const ghContactTotal = firstNameCount + lastNameCount + emailCount + phoneCount + linkedinCount;
        if (ghContactTotal > 0) {
            console.log(`[greenhouse] Mechanically filled ${ghContactTotal} contact field(s): firstName×${firstNameCount} lastName×${lastNameCount} email×${emailCount} phone×${phoneCount} linkedin×${linkedinCount}`);
        }

        // ─── REQUIRED CHECKBOXES ─────────────────────────────────────────
        const checked = await filler.checkRequiredCheckboxes(page);
        if (checked) console.log(`[greenhouse] Checked ${checked} required checkbox(es)`);

        // ─── LLM ANSWERER ────────────────────────────────────────────────
        // The pattern fillers cover known questions; this asks Gemini to
        // answer the long-tail required fields the patterns missed.
        // Greenhouse v3 React forms have empty `name=""` attributes, so
        // even basic fields like "First Name" fall through to here.
        try {
            const llm = await fillWithLLM(page, { job, profile });
            if (llm.asked > 0) {
                console.log(`[greenhouse] LLM answered ${llm.filled}/${llm.asked} required field(s):`);
                for (const l of llm.labels) console.log(`         • ${l}`);
            } else if (llm.labels && llm.labels.length) {
                console.log(`[greenhouse] LLM: ${llm.labels.join(' | ')}`);
            } else {
                console.log(`[greenhouse] LLM: no required-empty fields detected by snapshot (asked=0)`);
            }
        } catch (e) {
            console.log(`[greenhouse] LLM fill failed: ${e.message.slice(0, 100)}`);
        }

        // Catch-all heuristic: anything the LLM couldn't or didn't answer
        // gets a safe-default ("No"/"N/A") last-resort fill.
        const fallback = await filler.fillUnansweredRequired(page);
        if (fallback.filled) {
            console.log(`[greenhouse] Defaulted ${fallback.filled} unanswered required field(s):`);
            for (const l of fallback.labels) console.log(`         • ${l}`);
        } else if (fallback.labels && fallback.labels.length) {
            console.log(`[greenhouse] Skipped ${fallback.labels.length} suspect field(s):`);
            for (const l of fallback.labels) console.log(`         • ${l}`);
        } else {
            console.log(`[greenhouse] No additional required fields detected by fallback`);
        }

        // Final catch-all: any required combobox the QA + LLM passes missed
        // (e.g. a duplicate "I understand…" consent row that label-matching
        // filled only once) gets a sane default — consent→Yes, else No — via
        // type+Enter, which commits react-select's hidden requiredInput so the
        // form's native validation passes instead of silently blocking submit.
        const remainingCombos = await filler.fillRemainingRequiredComboboxes(page);
        if (remainingCombos.filled) {
            console.log(`[greenhouse] Filled ${remainingCombos.filled} remaining required combobox(es): ${remainingCombos.labels.join(' | ')}`);
        }

        // Education / employment dropdowns: set from profile.json (overrides junk defaults)
        try {
            const edu = await require('./_edu').fillEducationAndEmployment(page);
            if (edu.filled) console.log(`[greenhouse] Education/employment: ${edu.labels.join(' | ')}`);
        } catch (e) { console.log('[greenhouse] edu fill error: ' + e.message.slice(0, 80)); }

        // Pre-submit diagnostic — same shape as lever.js: every empty
        // visible input/textarea/select gets logged with its label and
        // required flag, plus a full-page screenshot.
        const unfilledSnapshot = await page.evaluate(() => {
            const out = [];
            const sels = [...document.querySelectorAll('input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="checkbox"]):not([type="radio"]):not([type="file"]), textarea, select')];
            for (const el of sels) {
                if (el.offsetParent === null) continue;
                const empty = el.tagName === 'SELECT' ? (!el.value || /^(select|choose|--)/i.test((el.options[el.selectedIndex]?.text || '').trim())) : (!el.value || String(el.value).trim() === '');
                if (!empty) continue;
                let lbl = '';
                if (el.labels && el.labels[0]) lbl = el.labels[0].textContent || '';
                if (!lbl) {
                    const c = el.closest('.application-question, .field, .form-group, [class*="question"], fieldset, [role="group"]');
                    const l = c && c.querySelector('label, legend, [class*="label"]');
                    if (l) lbl = l.textContent || '';
                }
                out.push({
                    label: lbl.replace(/\s+/g, ' ').trim().slice(0, 100),
                    tag: el.tagName.toLowerCase(),
                    type: el.type || '',
                    name: el.name || '',
                    id: el.id || '',
                    required: el.required || el.getAttribute('aria-required') === 'true',
                });
            }
            return out;
        }).catch(() => []);
        if (unfilledSnapshot.length > 0) {
            console.log(`[greenhouse] ${unfilledSnapshot.length} empty visible field(s) before submit:`);
            for (const f of unfilledSnapshot.slice(0, 10)) {
                console.log(`         • [${f.tag}${f.type ? '/'+f.type : ''}] "${f.label || '(no label)'}" name="${f.name}" required=${f.required}`);
            }
        }
        try {
            const preDir = path.resolve(require('../paths').p('output'), String(job.id));
            fs.mkdirSync(preDir, { recursive: true });
            await page.screenshot({ path: path.join(preDir, 'pre_submit.png'), fullPage: true });
        } catch {}

        await randomDelay(2000, 4000);

        // Pre-flight captcha check
        let captcha = await detectCaptcha(page);
        if (captcha) {
            const cleared = await waitForCaptchaClear(page, `[greenhouse] ${captcha}`);
            if (cleared) captcha = null;
        }
        if (captcha) {
            console.log(`[greenhouse] ${captcha} detected — writing manual kit`);
            throw manualReviewError(job, tailored, applyUrl, `Greenhouse blocked by ${captcha}`);
        }

        // ─── SUBMIT ──────────────────────────────────────────────────────
        // Longer timeout to accommodate Remote.com's email-code step,
        // which can take 30-60s between submit click and final apply POST.
        const trackApply = trackApplyPost(page, { timeoutMs: 180000 });
        const sub = await filler.clickSubmit(page);
        if (!sub) throw manualReviewError(job, tailored, applyUrl, 'Greenhouse: submit button not found (form may have changed)');
        console.log(`[greenhouse] Clicked submit (${sub})`);

        // Some Greenhouse v3 deployments (Remote.com, others) gate final
        // submission on a 6-digit code sent to the candidate's email.
        // If a code-entry field appears, fetch the code via IMAP and
        // type it before we wait for the apply POST.
        const verify = await handleEmailVerification(page, {
            hint: job.company || '',
            detectTimeoutMs: 15000,
            fetchTimeoutMs: 90000,
        }).catch(e => ({ handled: false, error: e.message }));
        if (verify.handled) {
            if (verify.success) console.log(`[greenhouse] Email verification complete (code: ${verify.code})`);
            else console.log(`[greenhouse] Email verification step failed: ${verify.error}`);
        }

        let applyResp = await trackApply;
        let interp = await interpretWithPage(applyResp, page);

        // Email-verification flow: the FIRST submit returns 428 (Precondition
        // Required) to force email verification, which trackApply captures
        // BEFORE the code is entered. Once handleEmailVerification has fetched +
        // entered the code, the real submission needs another click — so re-arm
        // the tracker and resubmit to capture the FINAL response (the actual
        // applied/rejected status). Safe: an unverified retry just 428s again →
        // manual_review, never a false "applied".
        if (!interp.ok && verify.handled && /\b428\b|precondition/i.test((interp.errors || []).join(' '))) {
            console.log('[greenhouse] 428 precondition (email verification) — resubmitting after code entry...');
            const trackApply2 = trackApplyPost(page, { timeoutMs: 120000 });
            await filler.clickSubmit(page).catch(() => {});
            const resp2 = await trackApply2;
            if (resp2) { applyResp = resp2; interp = await interpretWithPage(resp2, page); }
        }

        if (interp.ok) {
            console.log(`[greenhouse] Submission confirmed via response`);
            return { success: true, method: 'greenhouse', url: applyUrl };
        }
        await saveScreenshot(page, job);
        throw manualReviewError(job, tailored, applyUrl,
            `Greenhouse: ${interp.errors.slice(0, 2).join('; ').slice(0, 200)}`);

    } finally {
        await page.close();
    }
}

async function saveScreenshot(page, job) {
    try {
        const dir = path.resolve(require('../paths').p('output'), String(job.id));
        fs.mkdirSync(dir, { recursive: true });
        await page.screenshot({ path: path.join(dir, 'submit_error.png'), fullPage: true });
    } catch {}
}

function canSubmit(job) {
    if (/greenhouse\.io/i.test(job.url || '')) return true;
    if (/[?&]gh_jid=\d+/i.test(job.url || '')) return true;
    if (job.source === 'greenhouse') return true;
    return false;
}

module.exports = { submit, canSubmit, parseGreenhouseUrl };
