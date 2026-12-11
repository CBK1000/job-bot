// Lever job board form submitter
// Standard form at: https://jobs.lever.co/COMPANY/JOB_ID/apply
const path = require('path');
const { getBrowser, humanType, humanSelect, uploadFile, randomDelay, scrollTo, trackApplyPost, detectCaptcha, interpretApplyResponse, interpretWithPage, waitForCaptchaClear } = require('./_browser');
const { manualReviewError } = require('./_kit');
const { ensureCvPdf } = require('./_resume');
const { fillWithLLM } = require('./_llm_answer');
const filler = require('./_filler');
const profile = require(require('../paths').profilePath);
const faq = require(require('../paths').faqPath);
const { currentRole, yearsExperience } = require('../candidate');

function parseLeverUrl(url) {
    // Format: https://jobs.lever.co/COMPANY/UUID
    const m = url.match(/jobs\.lever\.co\/([^/]+)\/([a-f0-9-]+)/i);
    if (m) return { company: m[1], jobId: m[2] };
    return null;
}

async function submit(job, tailored) {
    const parsed = parseLeverUrl(job.url || '');
    const current = currentRole(profile);
    if (!parsed) throw new Error('Not a Lever URL: ' + job.url);

    const applyUrl = `https://jobs.lever.co/${parsed.company}/${parsed.jobId}/apply`;
    const browser = await getBrowser();
    const page = await browser.newPage();

    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36');

    try {
        console.log(`[lever] Loading ${applyUrl}`);
        await page.goto(applyUrl, { waitUntil: 'networkidle2', timeout: 30000 });
        await randomDelay(1500, 3000);

        // Pre-flight captcha check — lever often gates with hCaptcha
        let captcha = await detectCaptcha(page);
        if (captcha) {
            const cleared = await waitForCaptchaClear(page, `[lever] ${captcha}`);
            if (cleared) captcha = null;
        }
        if (captcha) {
            console.log(`[lever] ${captcha} detected — writing manual kit`);
            throw manualReviewError(job, tailored, applyUrl, `Lever blocked by ${captcha}`);
        }

        // ─── FILL STANDARD FIELDS ─────────────────────────────────────
        // Lever uses a fairly consistent form layout
        console.log('[lever] Filling contact fields...');
        await tryFill(page, 'input[name="name"]', profile.name);
        await tryFill(page, 'input[name="email"]', profile.contact.email);
        await tryFill(page, 'input[name="phone"]', profile.contact.phone);
        await tryFill(page, 'input[name="org"], input[name="current_company"]', current.company);
        await tryFill(page, 'input[name="urls[LinkedIn]"], input[name*="linkedin"], input[placeholder*="LinkedIn"]', profile.contact.linkedin);
        await tryFill(page, 'input[name="urls[Portfolio]"], input[name*="portfolio"], input[name*="website"], input[placeholder*="Website"]', profile.contact.portfolio);
        await tryFill(page, 'input[name="urls[GitHub]"], input[name*="github"], input[placeholder*="GitHub"]', profile.contact.github || '');
        await tryFill(page, 'input[name="urls[Twitter]"], input[name*="twitter"]', '');

        // ─── RESUME UPLOAD ────────────────────────────────────────────
        // Must be PDF — Lever rejects HTML with a misleading
        // "exceeds 100MB" error that blocks the entire submit.
        const cvPath = await ensureCvPdf(job.id);
        if (!cvPath) throw manualReviewError(job, tailored, applyUrl, 'Lever: no CV available to upload');
        const resumeInput = await page.$('input[type="file"][name="resume"], input[type="file"].resume-upload, input.application-file-input');
        if (resumeInput) {
            console.log('[lever] Uploading resume...');
            await resumeInput.uploadFile(cvPath);
            await randomDelay(1500, 3000);
        } else {
            // Lever sometimes uses a button-triggered file input
            const fileInputs = await page.$$('input[type="file"]');
            if (fileInputs.length > 0) {
                await fileInputs[0].uploadFile(cvPath);
                await randomDelay(1500, 3000);
            }
        }

        // ─── COVER LETTER (Additional info textarea) ──────────────────
        const additionalTextarea = await page.$('textarea[name="comments"], textarea[name="additional"], textarea.application-additional');
        if (additionalTextarea && tailored.cover_letter) {
            console.log('[lever] Filling additional info / cover letter...');
            await page.evaluate((el, text) => { el.value = text; el.dispatchEvent(new Event('input', { bubbles: true })); }, additionalTextarea, tailored.cover_letter);
            await randomDelay(500, 1000);
        }

        // ─── CUSTOM QUESTIONS ─────────────────────────────────────────
        // First pass: Lever-specific patterns (legacy, kept for its radio
        // group logic). Second pass: the shared label-driven filler with
        // the richer defaultQAPairs (covers Country, Location, referrals,
        // "what excites you", consent, demographics, etc.).
        console.log('[lever] Filling custom questions...');
        await fillLeverCustomQuestions(page, tailored.answers || {});
        await filler.fillFromQA(page, filler.defaultQAPairs(tailored?.answers, faq));

        // ─── CONSENT / DIVERSITY / REQUIRED CHECKBOXES ────────────────
        // Modern Lever forms (React) mark required boxes via aria-required
        // or data-required rather than the HTML5 `required` attribute.
        // Also catch consent/agree/confirm patterns by adjacent label text,
        // which covers boxes that have no required-flag at all but are
        // gated by React validation. Click via JS to bypass overlay issues
        // (a hidden styled-label intercepts pointer events on many sites).
        const tickedCount = await page.evaluate(() => {
            const all = [...document.querySelectorAll('input[type="checkbox"]')];
            const consentRe = /\b(agree|consent|accept|confirm|acknowledge|certify|opt[- ]?in|terms|privacy|gdpr|process(?:ing)? (?:my|of) data)\b/i;
            let n = 0;
            for (const cb of all) {
                if (cb.checked) continue;
                const required = cb.required
                    || cb.getAttribute('aria-required') === 'true'
                    || cb.getAttribute('data-required') === 'true'
                    || cb.hasAttribute('data-required');
                const labelEl = cb.closest('label') || (cb.id && document.querySelector(`label[for="${cb.id}"]`));
                const labelText = (labelEl?.textContent || cb.parentElement?.textContent || '').trim();
                const isConsent = consentRe.test(labelText);
                if (!required && !isConsent) continue;
                cb.checked = true;
                cb.dispatchEvent(new Event('input', { bubbles: true }));
                cb.dispatchEvent(new Event('change', { bubbles: true }));
                if (labelEl && typeof labelEl.click === 'function') {
                    // Some React forms only track state via the label click
                    // — but only fire it if the box isn't already checked
                    // after our programmatic set, to avoid toggling it off.
                    if (!cb.checked) labelEl.click();
                }
                n++;
            }
            return n;
        }).catch(() => 0);
        if (tickedCount) console.log(`[lever] Ticked ${tickedCount} required/consent checkbox(es)`);

        // ─── LLM ANSWERER ────────────────────────────────────────────────
        // Gemini-powered answerer for the long-tail required questions
        // (anything the pattern fillers above missed). Runs before the
        // dumb heuristic so we get real, contextual answers, not "N/A".
        try {
            const llm = await fillWithLLM(page, { job, profile });
            if (llm.asked > 0) {
                console.log(`[lever] LLM answered ${llm.filled}/${llm.asked} required field(s):`);
                for (const l of llm.labels) console.log(`         • ${l}`);
            }
        } catch (e) {
            console.log(`[lever] LLM fill failed: ${e.message.slice(0, 100)}`);
        }

        // Catch-all heuristic: anything still empty after the LLM pass
        // gets a safe-default ("No"/"N/A") fill.
        const fallback = await filler.fillUnansweredRequired(page);
        if (fallback.filled) {
            console.log(`[lever] Defaulted ${fallback.filled} unanswered required field(s):`);
            for (const l of fallback.labels) console.log(`         • ${l}`);
        } else if (fallback.labels && fallback.labels.length) {
            console.log(`[lever] Skipped ${fallback.labels.length} suspect field(s):`);
            for (const l of fallback.labels) console.log(`         • ${l}`);
        } else {
            console.log(`[lever] No additional required fields detected by fallback`);
        }

        // Final catch-all: select a sane default in any required combobox the
        // QA + LLM passes left empty (type+Enter commits react-select's hidden
        // requiredInput so native validation passes instead of blocking submit).
        const remainingCombos = await filler.fillRemainingRequiredComboboxes(page);
        if (remainingCombos.filled) {
            console.log(`[lever] Filled ${remainingCombos.filled} remaining required combobox(es): ${remainingCombos.labels.join(' | ')}`);
        }

        // Pre-submit diagnostic — capture page state and a snapshot of every
        // visible empty input/textarea/select so we can see what's actually
        // missing when a submit silently fails.
        const unfilledSnapshot = await page.evaluate(() => {
            const out = [];
            const sels = [...document.querySelectorAll('input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="checkbox"]):not([type="radio"]):not([type="file"]), textarea, select')];
            for (const el of sels) {
                if (el.offsetParent === null) continue;
                const empty = el.tagName === 'SELECT' ? (!el.value || /^(select|choose|--)/i.test((el.options[el.selectedIndex]?.text || '').trim())) : (!el.value || String(el.value).trim() === '');
                if (!empty) continue;
                // Find nearest label-ish text
                let lbl = '';
                if (el.labels && el.labels[0]) lbl = el.labels[0].textContent || '';
                if (!lbl) {
                    const c = el.closest('.application-question, .field, .form-group, [class*="question"], fieldset, [role="group"]');
                    const l = c && c.querySelector('label, legend, [class*="label"]');
                    if (l) lbl = l.textContent || '';
                }
                const containerHTML = (() => {
                    const c = el.closest('.application-question, .field, .form-group, [class*="question"]');
                    return c ? c.outerHTML.slice(0, 300).replace(/\s+/g, ' ') : '';
                })();
                out.push({
                    label: lbl.replace(/\s+/g, ' ').trim().slice(0, 100),
                    tag: el.tagName.toLowerCase(),
                    type: el.type || '',
                    name: el.name || '',
                    id: el.id || '',
                    required: el.required || el.getAttribute('aria-required') === 'true',
                    container: containerHTML,
                });
            }
            return out;
        }).catch(() => []);
        if (unfilledSnapshot.length > 0) {
            console.log(`[lever] ${unfilledSnapshot.length} empty visible field(s) before submit:`);
            for (const f of unfilledSnapshot.slice(0, 8)) {
                console.log(`         • [${f.tag}${f.type ? '/'+f.type : ''}] "${f.label || '(no label)'}" name="${f.name}" required=${f.required}`);
            }
        }
        try {
            const preDir = path.resolve(require('../paths').p('output'), String(job.id));
            require('fs').mkdirSync(preDir, { recursive: true });
            await page.screenshot({ path: path.join(preDir, 'pre_submit.png'), fullPage: true });
        } catch {}

        await randomDelay(2000, 4000);

        // ─── SUBMIT ───────────────────────────────────────────────────
        const submitBtn = await page.$('button[type="submit"], button.postings-btn-submit, button[data-qa="btn-submit"]');
        if (!submitBtn) throw manualReviewError(job, tailored, applyUrl, 'Lever: submit button not found');

        try { await scrollTo(page, 'button[type="submit"], button.postings-btn-submit'); } catch {}
        await randomDelay(500, 1000);

        // Start tracking the apply POST BEFORE clicking submit, so we catch
        // the response. The actual application status comes from this
        // network call — page text is unreliable.
        const trackApply = trackApplyPost(page, { timeoutMs: 45000 });

        try {
            await submitBtn.click();
        } catch (e) {
            await page.evaluate(() => {
                const b = document.querySelector('button[type="submit"], button.postings-btn-submit, button[data-qa="btn-submit"]');
                if (b) b.click();
            });
        }
        console.log('[lever] Clicked submit');

        const applyResp = await trackApply;
        const interp = await interpretWithPage(applyResp, page);
        if (interp.ok) {
            console.log(`[lever] Apply confirmed (applicationId=${interp.applicationId || 'n/a'})`);
            return { success: true, method: 'lever', url: applyUrl, applicationId: interp.applicationId };
        }
        // No apply POST captured — figure out why. If the form is showing
        // visible "required" error messages, the submit was swallowed by
        // client-side validation and the user/code needs to fix fields,
        // not a captcha or network issue.
        const validationErrors = await page.evaluate(() => {
            const errs = [...document.querySelectorAll(
                '.application-field-error, .form-error, [class*="error"][class*="message"], [role="alert"], .invalid-feedback, [aria-invalid="true"]'
            )];
            // Require visibility — Lever keeps hidden error-message templates
            // in the DOM (e.g. "exceeds 100MB") that would otherwise fire
            // false positives. offsetParent === null catches display:none
            // and ancestor-hidden elements alike.
            const visible = errs.filter(e => {
                if (e.offsetParent === null) return false;
                const r = e.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
            });
            return visible.map(e => (e.textContent || '').trim()).filter(t => t && t.length < 200).slice(0, 5);
        }).catch(() => []);
        if (validationErrors.length > 0) {
            console.log(`[lever] Client-side validation blocked submit:`);
            for (const e of validationErrors) console.log(`         • ${e}`);
        }
        const ssPath = path.resolve(require('../paths').p('output'), String(job.id), 'submit_error.png');
        await page.screenshot({ path: ssPath, fullPage: true }).catch(() => {});
        const detail = validationErrors.length > 0
            ? `client-side validation: ${validationErrors.slice(0, 2).join('; ').slice(0, 200)}`
            : interp.errors.slice(0, 2).join('; ').slice(0, 200);
        throw manualReviewError(job, tailored, applyUrl, `Lever: ${detail}`);

    } finally {
        await page.close();
    }
}

// ─── HELPERS ──────────────────────────────────────────────────────────
async function tryFill(page, selector, value) {
    if (!value) return;
    try {
        const el = await page.$(selector);
        if (el) {
            await humanType(page, selector, value);
        }
    } catch { /* field not present, skip */ }
}

async function fillLeverCustomQuestions(page, answers) {
    const mappings = [
        { pattern: /salary|compensation|pay/i, answer: answers.salary_expectation || faq.salary_expectation_usd_yearly },
        { pattern: /notice|start date|earliest|how soon|when can you (join|start)|availability|notice period/i, answer: answers.notice_period || faq.notice_period },
        { pattern: /authorized|visa|right to work|work auth|legally/i, answer: answers.work_authorization || faq.work_authorization },
        { pattern: /timezone|time zone|overlap/i, answer: answers.timezone_overlap || 'I can overlap with US/EU/Africa working hours' },
        { pattern: /hear about|find.*position|source|how did you/i, answer: answers.how_did_you_hear_about_us || 'Company website' },
        // Referrals — required on most ATS, answer "No" by default.
        { pattern: /refer(red|ral)|employee.{0,15}(refer|name)|were you referred/i, answer: 'No' },
        // "What got you interested" / "What excites you about" / "What made
        // you apply" — distinct from "why this company" because they don't
        // start with "why". Catches Tala-style and many other Lever cards.
        { pattern: /what.{0,15}(got|made|excit|interest|attract|drew|drove).{0,25}(you|interest|join|apply|here)|what.{0,10}interest.{0,5}you (about|in)/i, answer: answers.why_this_company || 'I am excited about the role and the impact this team is having.' },
        { pattern: /why.*company|why.*us|why.*interest/i, answer: answers.why_this_company },
        { pattern: /why.*role|why.*position|why.*apply/i, answer: answers.why_this_role },
        { pattern: /strength|best quality/i, answer: answers.greatest_strength },
        { pattern: /gender/i, answer: faq.gender_optional },
        { pattern: /race|ethnicity/i, answer: faq.race_ethnicity_optional },
        { pattern: /veteran/i, answer: faq.veteran_status_optional },
        { pattern: /disability/i, answer: faq.disability_status_optional },
        { pattern: /where are you (located|based)/i, answer: profile.location },
        { pattern: /years.*(experience|working)/i, answer: yearsExperience(profile) },
    ];

    // Lever custom questions are in .application-question divs or similar containers
    const questions = await page.$$('.application-question, .custom-question, [class*="question"], .application-field, .additional-field');
    for (const q of questions) {
        const text = await q.evaluate(el => el.textContent || '');
        for (const { pattern, answer } of mappings) {
            if (pattern.test(text) && answer) {
                const textarea = await q.$('textarea');
                if (textarea) {
                    await page.evaluate((el, val) => { el.value = val; el.dispatchEvent(new Event('input', { bubbles: true })); }, textarea, answer);
                    break;
                }
                const input = await q.$('input[type="text"], input:not([type])');
                if (input) {
                    await page.evaluate((el, val) => { el.value = val; el.dispatchEvent(new Event('input', { bubbles: true })); }, input, answer);
                    break;
                }
                const select = await q.$('select');
                if (select) {
                    const options = await select.$$eval('option', (opts, ans) =>
                        opts.map(o => ({ value: o.value, text: o.textContent.toLowerCase() }))
                            .filter(o => ans.toLowerCase().includes(o.text) || o.text.includes(ans.toLowerCase().slice(0, 10)))
                    , answer);
                    if (options.length > 0) {
                        await page.evaluate((el, val) => { el.value = val; el.dispatchEvent(new Event('change', { bubbles: true })); }, select, options[0].value);
                    }
                    break;
                }
                // Radio buttons (yes/no type questions). Match on whole-word
                // equality, not substring — substring matching caused "Male"
                // to be selected when the label was "Female" (which literally
                // contains "male").
                const radios = await q.$$('input[type="radio"]');
                if (radios.length > 0) {
                    const ansLower = answer.toLowerCase().trim();
                    const ansWords = ansLower.split(/\s+/);
                    let matched = false;
                    for (const radio of radios) {
                        try {
                            const label = await radio.evaluate(el => {
                                const lbl = el.closest('label') || el.parentElement;
                                return (lbl ? lbl.textContent : '').toLowerCase().trim();
                            });
                            const labelWords = label.split(/\s+/);
                            // Exact label match, or every word of the answer
                            // appears as a whole word in the label.
                            const exact = label === ansLower;
                            const wordSubset = ansWords.length > 0 && ansWords.every(w => labelWords.includes(w));
                            if (exact || wordSubset) {
                                try { await radio.click(); } catch {
                                    await radio.evaluate(el => { el.checked = true; el.dispatchEvent(new Event('change', { bubbles: true })); });
                                }
                                matched = true;
                                break;
                            }
                        } catch {}
                    }
                    if (matched) break;
                }
            }
        }
    }
}

function canSubmit(job) {
    return /lever\.co/i.test(job.url || '');
}

module.exports = { submit, canSubmit, parseLeverUrl };
