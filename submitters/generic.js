// Generic last-resort submitter.
//
// Reaches: We Work Remotely, RemoteOK, Remotive, custom company career pages,
// and anything not picked up by a dedicated provider submitter
// (greenhouse / lever / ashby / smartrecruiters / workable / recruitee).
//
// Strategy:
//   1. Load the job URL.
//   2. If it's a job-board listing (WWR / RemoteOK / Remotive), follow the
//      external apply link to the real ATS or company page.
//   3. If the destination is bot-gated (DataDome / Cloudflare Turnstile / etc),
//      write a manual-submit kit and return manualReview = true.
//   4. Otherwise try the heuristic field filler.
//   5. If still no fillable form, try to send an application email via SMTP
//      (when SMTP_* env vars are configured + nodemailer is installed); else
//      write an email_draft.txt to disk for the user to send manually.

const path = require('path');
const fs = require('fs');
const { getBrowser, randomDelay, trackApplyPost, detectCaptcha, interpretApplyResponse, interpretWithPage, waitForCaptchaClear } = require('./_browser');
const { ensureCvPdf } = require('./_resume');
const filler = require('./_filler');
const profile = require(require('../paths').profilePath);
const faq = require(require('../paths').faqPath);
const { currentRole, yearsExperience } = require('../candidate');
const { sendApplicationEmail, smtpConfigured } = require('./_smtp');
const { fillWithVision } = require('./_vision');

// ─── ENTRY ───────────────────────────────────────────────────────────────
async function submit(job, tailored) {
    const current = currentRole(profile);
    const browser = await getBrowser();
    const page = await browser.newPage();
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36');

    try {
        console.log(`[generic] Loading ${job.url}`);
        await page.goto(job.url, { waitUntil: 'networkidle2', timeout: 45000 });
        await randomDelay(1500, 3000);

        // Step 1 — follow the apply link off a job-board listing.
        const followed = await followApplyLink(page, job);
        if (followed) {
            console.log(`[generic] Followed apply link → ${followed}`);
            await randomDelay(1500, 3000);
        }

        const finalUrl = page.url();

        // Step 1.5 — affiliate-aggregator detection. Check BOTH the URL we
        // followed to AND the current page URL — aiok.co is a 302 hop that
        // disappears from page.url() by the time we read it, but the
        // intermediate `followed` value still contains the signature.
        // These aggregator pages have no application form at all.
        const AFFILIATE_HOSTS = /\b(?:aiok\.co|indeed\.com\/(?:viewjob|cmp|company|job)|ziprecruiter\.com\/jobs|monster\.com|glassdoor\.com\/(?:job-listing|partner)|simplyhired\.com|careerbuilder\.com|jobright\.ai|snagajob\.com|jora\.com|jobsearcher\.com)\b/i;
        const affiliateHit = [followed, finalUrl].find(u => u && AFFILIATE_HOSTS.test(u));
        if (affiliateHit) {
            const host = (() => { try { return new URL(affiliateHit).host; } catch { return String(affiliateHit).slice(0, 80); } })();
            console.log(`[generic] Aggregator redirect → ${host} — marking can't_apply (no form to submit)`);
            const err = new Error(`Aggregator redirect to ${host}; no submittable form. Apply manually via the original posting if interested.`);
            err.cantApply = true;
            err.applyUrl = finalUrl;
            throw err;
        }

        // Step 2 — bot-gate check (interactive solve if JOB_BOT_INTERACTIVE=1)
        let blocked = await detectBotGate(page);
        if (blocked) {
            const cleared = await waitForCaptchaClear(page, `[generic] ${blocked.reason}`);
            if (cleared) {
                await randomDelay(2000, 3500);
                blocked = await detectBotGate(page);
            }
        }
        if (blocked) {
            console.log(`[generic] ${blocked.reason} — writing manual-submit kit`);
            const kitPath = writeManualSubmitKit(job, tailored, finalUrl, blocked.reason);
            const err = new Error(`Manual review required (${blocked.reason}). Apply via real browser: ${finalUrl}`);
            err.manualReview = true;
            err.manualKitPath = kitPath;
            err.applyUrl = finalUrl;
            throw err;
        }

        // Step 3 — heuristic fill
        const result = await fillHeuristic(page, job, tailored);
        if (result.success) {
            return { success: true, method: 'generic:heuristic', url: finalUrl };
        }

        // Step 4 — email fallback (try SMTP first, then write a draft)
        const emailResult = await tryEmailApplication(page, job, tailored);
        if (emailResult && emailResult.sent) {
            return { success: true, method: 'generic:email', url: finalUrl, to: emailResult.to };
        }
        // Step 5 — last resort: write a manual-submit kit so the user has
        // a paste-ready document to apply by hand. Mark as manualReview
        // (not submit_failed) so it stays in the review queue.
        const kitPath = writeManualSubmitKit(job, tailored, finalUrl,
            emailResult && emailResult.draftPath
                ? `Form not auto-fillable; email draft at ${emailResult.draftPath}`
                : 'No fillable form found on destination page');
        const err = new Error(`Manual review: no auto-fillable form. Kit: ${kitPath}`);
        err.manualReview = true;
        err.manualKitPath = kitPath;
        err.applyUrl = finalUrl;
        throw err;

    } finally {
        await page.close().catch(() => {});
    }
}

// ─── FOLLOW APPLY LINK FROM LISTING PAGES ────────────────────────────────
async function followApplyLink(page, job) {
    const url = page.url();

    // We Work Remotely: scrape the description body for outbound apply
    // URL / mailto before clicking the on-page Apply button (which routes
    // unauthenticated users to a Cloudflare-protected register page).
    if (/weworkremotely\.com/i.test(url)) {
        const target = await page.evaluate(() => {
            const root = document.querySelector(
                '#job-listing-show-container, .listing-container, .listing-content, [class*="listing"]'
            ) || document.body;

            const links = [...root.querySelectorAll('a[href]')];

            // Prefer outbound apply-like links
            for (const a of links) {
                const href = a.href || '';
                if (!href || href.startsWith('javascript:')) continue;
                if (href.startsWith('mailto:')) return { type: 'mailto', href };
                if (/weworkremotely\.com/i.test(href)) continue;
                if (/(twitter|facebook|linkedin\.com\/share|reddit)/i.test(href)) continue;
                const txt = (a.textContent || '').trim().toLowerCase();
                if (/apply|application|careers?|jobs?/i.test(txt) || /apply|career|jobs?/i.test(href)) {
                    return { type: 'url', href };
                }
            }
            // Any non-share external link
            for (const a of links) {
                const href = a.href || '';
                if (!href || href.startsWith('javascript:')) continue;
                if (/weworkremotely\.com/i.test(href)) continue;
                if (href.startsWith('mailto:')) continue;
                if (/(twitter|facebook|linkedin\.com\/share|reddit)/i.test(href)) continue;
                return { type: 'url', href };
            }
            // Raw email in description
            const text = root.innerText || '';
            const m = text.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
            if (m) return { type: 'mailto', href: 'mailto:' + m[0] };
            return null;
        }).catch(() => null);

        if (target) {
            if (target.type === 'mailto') {
                // Park a data: URL holding the mailto so writeEmailDraft can pick it up.
                await page.goto('data:text/html,<a href="' + target.href + '">apply</a>', { waitUntil: 'load' }).catch(() => {});
                return target.href;
            }
            if (!/__cf_chl|sign[-_]?up|register|account\/login/i.test(target.href)) {
                await page.goto(target.href, { waitUntil: 'networkidle2', timeout: 45000 }).catch(() => {});
                return target.href;
            }
        }

        // Inline Apply button — only as a last resort. Bounce back if CF page.
        const before = page.url();
        const inlineClicked = await clickApplyButton(page);
        if (inlineClicked) {
            const after = page.url();
            if (/__cf_chl|sign[-_]?up|register|account\/login/i.test(after)) {
                console.log('[generic] WWR bounced to register/CF — going back');
                await page.goto(before, { waitUntil: 'networkidle2', timeout: 30000 }).catch(() => {});
                return before;
            }
            return after;
        }
    }

    // RemoteOK: the "Apply" CTA is a 302-redirect link off of remoteok.com.
    // page.goto on the /l/{id} URL works *sometimes* — but on jobs that don't
    // have a direct apply URL set, that link points back to the same listing
    // page, leaving us stuck. Strategy: click the CTA in-page and wait for
    // the navigation. If the post-click URL is still on remoteok.com, look
    // for any outbound link inside the description as a fallback.
    if (/remoteok\.com|remoteok\.io/i.test(url)) {
        const before = page.url();
        const clicked = await page.evaluate(() => {
            const a = document.querySelector(
                'a.button.action-apply, a.action-apply, a.preventLink'
            );
            if (a) { a.click(); return a.href || true; }
            return null;
        }).catch(() => null);

        if (clicked) {
            await page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 30000 }).catch(() => {});
            const after = page.url();
            if (after !== before && !/remoteok\.com|remoteok\.io/i.test(after)) {
                return after;
            }
            // We stayed on remoteok — look inside the job description for an
            // explicit company URL or mailto.
            const fallback = await page.evaluate(() => {
                const body = document.querySelector('.description, [class*="description"], main, body');
                const links = body ? [...body.querySelectorAll('a[href]')] : [];
                for (const a of links) {
                    const href = a.href || '';
                    if (!href || href.startsWith('javascript:')) continue;
                    if (/remoteok\.com|remoteok\.io/i.test(href)) continue;
                    if (href.startsWith('mailto:')) return { type: 'mailto', href };
                    if (/(twitter|facebook|linkedin\.com\/share|reddit|share)/i.test(href)) continue;
                    return { type: 'url', href };
                }
                const txt = body ? body.innerText : '';
                const m = txt.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
                if (m) return { type: 'mailto', href: 'mailto:' + m[0] };
                return null;
            }).catch(() => null);
            if (fallback) {
                if (fallback.type === 'mailto') {
                    await page.goto('data:text/html,<a href="' + fallback.href + '">apply</a>', { waitUntil: 'load' }).catch(() => {});
                    return fallback.href;
                }
                await page.goto(fallback.href, { waitUntil: 'networkidle2', timeout: 45000 }).catch(() => {});
                return fallback.href;
            }
        }
    }

    // Remotive: prefer the actual "Apply for this position" button by
    // visible text — the page also has a "Get similar jobs" newsletter
    // signup that an href-only matcher used to mis-target. If the button
    // navigates internally (Remotive's interstitial apply page), follow
    // it and harvest the external apply URL from there.
    if (/remotive\.com/i.test(url)) {
        const applyHref = await page.evaluate(() => {
            // Prefer text-based match on "Apply for this position" /
            // "Apply now" — these are the actual apply CTAs.
            const candidates = [...document.querySelectorAll('a[href]')];
            const applyBtn = candidates.find(a => {
                const t = (a.textContent || '').replace(/\s+/g, ' ').trim();
                return /^apply (for this position|now|to this job)\b/i.test(t);
            });
            if (applyBtn) return applyBtn.href;
            // Fallback: anchor href that contains '/apply' but is NOT a
            // newsletter/subscribe link (which sometimes use /signup, /list)
            const a = [...document.querySelectorAll('a[href*="apply"]')]
                .find(el => !/subscribe|signup|alert|newsletter|list-build/i.test((el.textContent || '') + ' ' + (el.href || '')));
            return a ? a.href : null;
        });
        if (applyHref) {
            console.log(`[generic] Remotive apply button → ${applyHref}`);
            await page.goto(applyHref, { waitUntil: 'networkidle2', timeout: 45000 }).catch(() => {});
            // If we ended up on Remotive's interstitial apply confirmation
            // page, dig for the real external URL it links to.
            if (/remotive\.com/i.test(page.url())) {
                const external = await page.evaluate(() => {
                    const a = [...document.querySelectorAll('a[href]')]
                        .find(el => {
                            const href = el.href || '';
                            const txt = (el.textContent || '').trim();
                            return href && !/remotive\.com|^javascript:|^mailto:|^tel:/i.test(href)
                                && /apply|continue|company.{0,20}(site|page)/i.test(txt);
                        });
                    return a ? a.href : null;
                });
                if (external) {
                    console.log(`[generic] Remotive interstitial → ${external}`);
                    await page.goto(external, { waitUntil: 'networkidle2', timeout: 45000 }).catch(() => {});
                    return external;
                }
            }
            return applyHref;
        }
    }

    return null;
}

async function clickApplyButton(page) {
    try {
        const handle = await page.evaluateHandle(() => {
            const candidates = [...document.querySelectorAll('a, button')];
            return candidates.find(el => /^\s*apply\b/i.test(el.textContent || '')) || null;
        });
        const isNull = await handle.evaluate(el => el === null).catch(() => true);
        if (isNull) return false;
        await handle.asElement().click();
        await page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 15000 }).catch(() => {});
        return true;
    } catch { return false; }
}

// ─── HEURISTIC FIELD FILLER ──────────────────────────────────────────────
async function fillHeuristic(page, job, tailored) {
    // PDF only — career-page upload widgets reject .html the same way
    // ATS-native flows do.
    const cvPath = await ensureCvPdf(job.id);
    const cvExists = !!cvPath;

    await page.waitForSelector(
        'form, input[type="email"], input[name*="name" i], input[name*="email" i]',
        { timeout: 12000 }
    ).catch(() => {});

    // Form-skip guard — every job-board listing page has at least two
    // forms that are NOT the application form and that would otherwise
    // silently swallow our fills:
    //   1. Newsletter/alerts signups ("Get similar jobs by email")
    //   2. Search/filter forms (WWR's "Salary range" filter — bot was
    //      cramming the salary FAQ into chosen-salary_range and "applying"
    //      to a search query)
    // We tag those forms + every input inside with data-jb-skip so every
    // downstream fill selector excludes them via :not([data-jb-skip]).
    const formsTagged = await page.evaluate(() => {
        const NEWSLETTER_RE = /subscribe|sign[- ]?up|notify|alerts?|newsletter|stay updated|similar jobs?|job alerts?|weekly digest|get notified|email me jobs?|stay in (touch|the loop)/i;
        const SEARCH_RE = /\bsearch jobs?\b|\bfilter\b|browse jobs?|find a job|find your next|narrow (your |the )?search|by category|by location|salary range|skills.{0,15}chosen|countries.{0,15}chosen|categories.{0,15}chosen/i;
        const tagInputs = (form, kind) => {
            form.setAttribute('data-jb-skip', kind);
            for (const el of form.querySelectorAll('input, textarea, select, button')) {
                el.setAttribute('data-jb-skip', kind);
            }
        };
        const isApplicationForm = (form) => {
            // Heuristic: real apply forms have a file upload OR contain
            // input names matching first_name/last_name/resume. Don't tag
            // those even if they happen to contain the word "search".
            if (form.querySelector('input[type="file"]')) return true;
            const names = [...form.querySelectorAll('input, textarea, select')]
                .map(el => ((el.name || '') + ' ' + (el.id || '')).toLowerCase()).join(' ');
            if (/resume|cover.?letter|first.?name|last.?name|application/.test(names)) return true;
            return false;
        };
        const forms = [...document.querySelectorAll('form')];
        let newsletter = 0, search = 0;
        for (const f of forms) {
            if (isApplicationForm(f)) continue;  // never skip a real apply form
            const txt = (f.textContent || '').slice(0, 800);
            const meta = (f.getAttribute('data-action') || '') + ' ' + (f.action || '') + ' ' + (f.id || '') + ' ' + (f.className || '') + ' ' +
                [...f.querySelectorAll('input, select, textarea')].map(el => (el.name || el.id || '')).join(' ');
            const isNews = NEWSLETTER_RE.test(txt) || /subscribe|newsletter|signup|alerts?/i.test(meta);
            const isSearch = SEARCH_RE.test(txt) || /\/search(\?|$|\/)|\bsearch\b.{0,20}form|chosen[\-_]|_chosen\b|filters?\[|filter[\-_]/i.test(meta);
            if (isNews) { tagInputs(f, 'newsletter'); newsletter++; }
            else if (isSearch) { tagInputs(f, 'search'); search++; }
        }
        return { newsletter, search };
    }).catch(() => ({ newsletter: 0, search: 0 }));
    if (formsTagged.newsletter > 0 || formsTagged.search > 0) {
        const parts = [];
        if (formsTagged.newsletter) parts.push(`${formsTagged.newsletter} newsletter`);
        if (formsTagged.search) parts.push(`${formsTagged.search} search/filter`);
        console.log(`[generic] Skipping ${parts.join(' + ')} form(s) on this page`);
    }

    const counts = await page.evaluate(() => ({
        forms: document.querySelectorAll('form:not([data-jb-skip])').length,
        inputs: document.querySelectorAll('input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([data-jb-skip])').length,
    })).catch(() => ({ forms: 0, inputs: 0 }));

    if (counts.forms === 0 && counts.inputs === 0) {
        console.log('[generic] No form and no inputs on destination page');
        return { success: false };
    }
    if (counts.forms === 0) {
        console.log(`[generic] ${counts.inputs} inputs found outside a <form> — proceeding`);
    }

    const firstName = profile.name.split(' ')[0];
    const lastName = profile.name.split(' ').slice(1).join(' ');

    await filler.fillByPattern(page, ['first.?name', 'firstname'], firstName);
    await filler.fillByPattern(page, ['last.?name', 'lastname', 'surname'], lastName);
    await filler.fillByPattern(page, ['^name$', 'full.?name'], profile.name);
    await filler.fillByPattern(page, ['email'], profile.contact.email);
    await filler.fillByPattern(page, ['phone', 'mobile', 'tel'], profile.contact.phone);
    await filler.fillByPattern(page, ['linkedin'], profile.contact.linkedin);
    await filler.fillByPattern(page, ['portfolio', 'website', 'personal.?(site|url)'], profile.contact.portfolio);
    await filler.fillByPattern(page, ['^github', 'github\\.com'], profile.contact.github || '');
    await filler.fillByPattern(page, ['location', 'city', 'address'], profile.location || '');
    await filler.fillByPattern(page, ['^country$'], profile.country || '');
    await filler.fillByPattern(page, ['current.?(company|employer)'], current.company);
    await filler.fillByPattern(page, ['current.?(title|role|position)'], current.title);

    if (cvExists) {
        const fileInputs = await page.$$('input[type="file"]');
        for (const fi of fileInputs) {
            try {
                const accept = await fi.evaluate(el => (el.getAttribute('accept') || '').toLowerCase());
                const name = await fi.evaluate(el => (el.getAttribute('name') || el.id || '').toLowerCase());
                if (/cover/.test(name)) continue;
                if (!accept || /pdf|doc|html|resume|cv|application/.test(accept) || /resume|cv/.test(name)) {
                    await fi.uploadFile(cvPath);
                    console.log('[generic] Uploaded CV');
                    await randomDelay(1000, 2000);
                    break;
                }
            } catch {}
        }
    }

    if (tailored && tailored.cover_letter) {
        await page.evaluate((text) => {
            const tas = [...document.querySelectorAll('textarea')];
            let t = tas.find(x => /cover|letter|message|about|why|tell|additional|introduction/i.test(
                (x.name || '') + ' ' + (x.placeholder || '') + ' ' + (x.id || '') + ' ' +
                (x.getAttribute('aria-label') || '')
            ));
            if (!t && tas.length === 1) t = tas[0];
            if (t) {
                const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
                setter.call(t, text);
                t.dispatchEvent(new Event('input', { bubbles: true }));
                t.dispatchEvent(new Event('change', { bubbles: true }));
            }
        }, tailored.cover_letter);
    }

    await filler.fillFromQA(page, filler.defaultQAPairs(tailored?.answers, faq));
    await filler.checkRequiredCheckboxes(page);
    const fallback = await filler.fillUnansweredRequired(page);
    if (fallback.filled) {
        console.log(`[generic] Defaulted ${fallback.filled} unanswered required field(s):`);
        for (const l of fallback.labels) console.log(`         • ${l}`);
    }
    await randomDelay(1500, 3000);

    const trackApply = trackApplyPost(page, { timeoutMs: 30000 });
    const sub = await filler.clickSubmit(page);
    if (!sub) {
        console.log('[generic] No submit button');
        return { success: false };
    }
    const applyResp = await trackApply;
    const interp = await interpretWithPage(applyResp, page);
    if (interp.ok) {
        console.log(`[generic] Submission confirmed via response`);
        return { success: true };
    }
    console.log('[generic] Submission unconfirmed:', interp.errors.slice(0, 1).join('; '));

    // Vision gap-filler (Phase 1) — the heuristic submit didn't confirm, so
    // SEE the form: screenshot with numbered tags, let Gemini read whatever is
    // still empty/required, fill by number, and resubmit ONCE. No-ops without
    // GEMINI_API_KEY or when nothing is empty, so it only costs a vision call
    // on a genuine failure.
    try {
        const vis = await fillWithVision(page, { profile, job });
        if (vis.filled) {
            console.log(`[generic] Vision filled ${vis.filled}/${vis.asked} field(s):`);
            for (const l of vis.labels) console.log(`         • ${l}`);
            await randomDelay(1200, 2200);
            const trackApply2 = trackApplyPost(page, { timeoutMs: 30000 });
            const sub2 = await filler.clickSubmit(page);
            if (sub2) {
                const interp2 = await interpretWithPage(await trackApply2, page);
                if (interp2.ok) { console.log('[generic] Submission confirmed after vision fill'); return { success: true }; }
                console.log('[generic] Still unconfirmed after vision fill:', interp2.errors.slice(0, 1).join('; '));
            }
        } else {
            console.log(`[generic] Vision pass: ${vis.labels[0] || 'nothing to fill'}`);
        }
    } catch (e) {
        console.log(`[generic] Vision fill error: ${e.message.slice(0, 80)}`);
    }

    await saveScreenshot(page, job);
    return { success: false };
}

// ─── BOT-GATE DETECTION ──────────────────────────────────────────────────
async function detectBotGate(page) {
    return page.evaluate(() => {
        // Require visible iframes — DataDome leaves its iframe in the DOM
        // after a successful solve, just hidden. Without this check, the
        // post-clearance re-check still flags as blocked.
        const isVisible = (el) => {
            if (!el) return false;
            if (el.offsetParent === null) return false;
            const r = el.getBoundingClientRect();
            return r.width > 30 && r.height > 30;
        };
        const bodyText = (document.body?.innerText || '').trim();
        if (bodyText.length > 200) return null;
        const iframes = [...document.querySelectorAll('iframe')];
        for (const f of iframes) {
            if (!isVisible(f)) continue;
            const src = f.src || '';
            if (/captcha-delivery\.com/i.test(src)) return { reason: 'DataDome captcha' };
            if (/challenges\.cloudflare\.com|turnstile/i.test(src)) return { reason: 'Cloudflare Turnstile' };
            if (/akamai|aks-?bot/i.test(src)) return { reason: 'Akamai bot manager' };
            if (/perimeterx|px-cdn/i.test(src)) return { reason: 'PerimeterX' };
        }
        const inputs = document.querySelectorAll('input:not([type="hidden"])').length;
        if (bodyText.length < 50 && inputs === 0 && iframes.length > 0) {
            return { reason: 'Bot detection (empty render + iframe gate)' };
        }
        return null;
    }).catch(() => null);
}

// ─── EMAIL FALLBACK (send via SMTP if configured, else write draft) ──────
// Hard blacklist of contact addresses that are NOT application channels.
// Sending repeated unsolicited mails to support@weworkremotely.com etc.
// looks like spam, gets the SMTP sender flagged, and is rude on top of
// useless. Three layers:
//   1) Explicit whitelist for known-good aggregator pipelines (Remotive
//      forwards hello@ submissions to recruiters — keep that working).
//   2) Block whole job-board / aggregator / mega-corp domains (these
//      never accept an apply by email; their support inboxes are not it).
//   3) Block generic-purpose local-parts on ANY domain (support/help/
//      abuse/legal/admin/etc.) — safe to reject because no real recruiter
//      uses these for applications.
const APPLICATION_EMAIL_WHITELIST = /^(?:hello|apply|applications?|jobs?)@(?:remotive\.com)$/i;
const BANNED_EMAIL_DOMAINS = /@(?:weworkremotely\.com|remoteok\.com|remoteok\.io|indeed\.com|ziprecruiter\.com|glassdoor\.com|linkedin\.com|monster\.com|simplyhired\.com|careerbuilder\.com|aiok\.co|jobright\.ai)$/i;
const BANNED_EMAIL_LOCAL = /^(?:support|help|noreply|no-reply|donotreply|do-not-reply|abuse|webmaster|postmaster|legal|privacy|admin|administrator|root|security|spam|info|enquiries|enquiry|inquiries|customer.?service|press|media|billing|accounts|sales)@/i;

function isApplicationEmail(email) {
    if (!email) return false;
    if (APPLICATION_EMAIL_WHITELIST.test(email)) return true;
    if (BANNED_EMAIL_DOMAINS.test(email)) return false;
    if (BANNED_EMAIL_LOCAL.test(email)) return false;
    return true;
}

async function tryEmailApplication(page, job, tailored) {
    const email = await page.evaluate(({ banDomain, banLocal, whitelist }) => {
        const isValid = (e) => {
            if (!e) return false;
            if (new RegExp(whitelist, 'i').test(e)) return true;
            if (new RegExp(banDomain, 'i').test(e)) return false;
            if (new RegExp(banLocal, 'i').test(e)) return false;
            return true;
        };
        // Prefer mailto links, but skip ones pointing at support/info/etc.
        const mailtos = [...document.querySelectorAll('a[href^="mailto:"]')]
            .map(a => a.href.replace(/^mailto:/, '').split('?')[0])
            .filter(isValid);
        if (mailtos.length) return mailtos[0];
        // Fallback: scan body text but apply the same filter.
        const text = document.body ? document.body.innerText : '';
        const matches = text.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [];
        const good = matches.find(isValid);
        return good || null;
    }, {
        banDomain: BANNED_EMAIL_DOMAINS.source,
        banLocal: BANNED_EMAIL_LOCAL.source,
        whitelist: APPLICATION_EMAIL_WHITELIST.source,
    }).catch(() => null);

    if (!email) {
        console.log('[generic] No applicable contact email on page (support/info addresses skipped)');
        return null;
    }
    if (!isApplicationEmail(email)) {
        // Defense in depth — shouldn't happen given the in-page filter, but
        // if it does, refuse to send.
        console.log(`[generic] Refusing to email ${email} (blacklisted as non-application address)`);
        return null;
    }

    const dir = path.resolve(require('../paths').p('output'), String(job.id));
    fs.mkdirSync(dir, { recursive: true });
    const draftPath = path.join(dir, 'email_draft.txt');
    const subject = `Application — ${job.title} — ${profile.name}`;
    const body = [
        (tailored && tailored.cover_letter) || `Hello,\n\nI'm applying for the ${job.title} role at ${job.company}. My CV is attached.\n\nKind regards,\n${profile.name}`,
        '',
        'Contact:',
        `  ${profile.contact.email}`,
        `  ${profile.contact.phone}`,
        `  ${profile.contact.linkedin}`,
        `  ${profile.contact.portfolio}`,
    ].join('\n');
    fs.writeFileSync(
        draftPath,
        `To: ${email}\nSubject: ${subject}\n\n${body}\n\nResume: output/${job.id}/cv.html\n`,
        'utf8'
    );

    // Try SMTP send. If SMTP isn't configured, return the draft path
    // so run_auto.js still records submit_failed with a useful pointer.
    if (smtpConfigured()) {
        // Attach the PDF, not the raw HTML — recruiters can't easily open
        // an HTML attachment, and many mail clients render it inline.
        const cvPath = await ensureCvPdf(job.id) || path.join(dir, 'cv.html');
        const result = await sendApplicationEmail({
            to: email,
            subject,
            body,
            attachments: [cvPath],
        });
        if (result.sent) {
            console.log(`[generic] Application emailed to ${email} (messageId=${result.messageId})`);
            return { sent: true, to: email };
        }
        console.log(`[generic] SMTP send failed: ${result.reason}`);
    } else {
        console.log('[generic] SMTP not configured (SMTP_* env vars missing); leaving draft on disk');
    }

    return { sent: false, draftPath };
}

// ─── MANUAL-SUBMIT KIT WRITER ────────────────────────────────────────────
function writeManualSubmitKit(job, tailored, applyUrl, blockReason) {
    const dir = path.resolve(require('../paths').p('output'), String(job.id));
    fs.mkdirSync(dir, { recursive: true });
    const kitPath = path.join(dir, 'manual_submit.txt');
    const a = (tailored && tailored.answers) || {};
    const current = currentRole(profile);

    const lines = [
        '═══════════════════════════════════════════════════════════════════',
        `  MANUAL SUBMIT KIT — apply this one yourself`,
        `  Reason: ${blockReason} blocked the headless browser`,
        '═══════════════════════════════════════════════════════════════════',
        '',
        `Job:      ${job.title}`,
        `Company:  ${job.company}`,
        `Source:   ${job.source}`,
        `Score:    ${job.score}`,
        '',
        `APPLY URL (open this in your real browser):`,
        `  ${applyUrl}`,
        '',
        '─── PASTE-READY ANSWERS ───────────────────────────────────────────',
        `Full name:               ${profile.name}`,
        `Email:                   ${profile.contact.email}`,
        `Phone:                   ${profile.contact.phone}`,
        `LinkedIn:                ${profile.contact.linkedin}`,
        `Portfolio:               ${profile.contact.portfolio}`,
        `Location:                ${profile.location || ''}`,
        `Country:                 ${profile.country || ''}`,
        `Current company:         ${current.company}`,
        `Current title:           ${current.title}`,
        `Years of experience:     ${yearsExperience(profile)}`,
        '',
        `Why this company:        ${a.why_this_company || '(see faq.json)'}`,
        '',
        `Why this role:           ${a.why_this_role || '(see faq.json)'}`,
        '',
        `Greatest strength:       ${a.greatest_strength || '(see faq.json)'}`,
        '',
        `Salary expectation:      ${a.salary_expectation || faq.salary_expectation_usd_yearly}`,
        `Notice period:           ${a.notice_period || faq.notice_period}`,
        `Work authorization:      ${a.work_authorization || faq.work_authorization}`,
        '',
        '─── COVER LETTER ──────────────────────────────────────────────────',
        '',
        (tailored && tailored.cover_letter) || '(no cover letter generated)',
        '',
        '─── FILES TO ATTACH ───────────────────────────────────────────────',
        `CV (HTML — Ctrl+P → Save as PDF first):`,
        `  ${path.join(dir, 'cv.html')}`,
        `Cover letter (Markdown):`,
        `  ${path.join(dir, 'cover_letter.md')}`,
        '',
    ].join('\n');

    fs.writeFileSync(kitPath, lines, 'utf8');
    return kitPath;
}

async function saveScreenshot(page, job) {
    try {
        const dir = path.resolve(require('../paths').p('output'), String(job.id));
        fs.mkdirSync(dir, { recursive: true });
        await page.screenshot({ path: path.join(dir, 'submit_error.png'), fullPage: true });
    } catch {}
}

function canSubmit(job) {
    return Boolean(job && job.url && /^https?:/i.test(job.url));
}

module.exports = { submit, canSubmit };
