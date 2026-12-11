// Shared form-filling helpers for all submitters.
//
// Supports four kinds of controls:
//   - text/email/tel/url inputs and textareas (native + SPA-style)
//   - native <select> dropdowns
//   - React/Select2/combobox dropdowns (Greenhouse v3, Ashby, Workable v3,
//     SmartRecruiters all converged on the same role="combobox" pattern)
//   - radio button groups (yes/no demographic questions)
//
// Two access modes:
//   1. By selector — fillBySelector(page, sel, value)
//   2. By label text — fillByLabelText(page, /pattern/, value)
//
// The label-driven mode is what makes custom-question filling robust.
// Most ATS forms wrap each question in a container with a <label> + control;
// matching by label text covers the long tail of phrasings.
//
// REACT NOTE: setting el.value = X on a React-controlled input doesn't fire
// onChange. The trick is (a) use the native prototype setter and (b) reset
// React's internal _valueTracker so it sees the new value as "changed".
// Greenhouse v3 and Datadog's forms enforce this — without the tracker
// reset the DOM shows the value but form state stays empty.

const { randomDelay } = require('./_browser');

// Canonical identity values, used only as a LAST-RESORT fill for required
// fields the smarter layers (pattern / combobox / LLM) didn't reach. The
// cardinal rule: never inject a placeholder like "N/A" into a name or
// identity field — a real application submitted with "N/A" as the first name
// is far worse than no application. For anything we don't genuinely know, we
// skip the field and let the submitter queue the job for manual review.
const KNOWN_IDENTITY = (() => {
    let profile = {}, faq = {};
    try { profile = require(require('../paths').profilePath); } catch {}
    try { faq = require(require('../paths').faqPath); } catch {}
    const name = (profile.name || '').trim();
    const parts = name.split(/\s+/).filter(Boolean);
    // Current/most-recent employment, for "Current Company"/"Current Title"
    // required fields (common on Ashby). The current role is the one still
    // open (end == null); fall back to the first listed. These are real,
    // truthful values from the profile — far better than an "N/A" placeholder.
    const exp = Array.isArray(profile.experience) ? profile.experience : [];
    const current = exp.find(e => e && (e.end == null || e.end === '')) || exp[0] || {};
    return {
        firstName: parts[0] || '',
        lastName: parts.slice(1).join(' ') || '',
        fullName: name,
        city: profile.location || profile.city || '',
        country: profile.country || '',
        timezone: faq.time_zone || faq.timezone || 'West Africa Time (UTC+1)',
        currentCompany: current.company || '',
        currentTitle: current.title || '',
    };
})();


// ─── BY-SELECTOR FILL ────────────────────────────────────────────────────
// Picks the FIRST VISIBLE element matching the selector (or selector chain).
// Strategy (in order of preference):
//   1. For <select>: use the React-aware setter + dispatch.
//   2. For inputs/textareas: clear via the React-aware setter, then drive
//      real keystrokes via page.type on the actual ElementHandle. The
//      ElementHandle is the most stable reference — `data-jb-fill` attribute
//      tagging breaks under React re-renders that drop foreign attributes.
async function fillBySelector(page, selector, value) {
    if (value == null || value === '') return false;

    // Resolve to a single visible ElementHandle.
    const handles = await page.$$(selector);
    if (!handles.length) return false;
    let el = null;
    for (const h of handles) {
        const visible = await h.evaluate(e => e.offsetParent !== null || e.getClientRects().length > 0).catch(() => false);
        if (visible) { el = h; break; }
    }
    if (!el) el = handles[0];

    const tag = await el.evaluate(e => e.tagName.toLowerCase()).catch(() => '');

    if (tag === 'select') {
        const ok = await el.evaluate((sel, val) => {
            const opts = [...sel.options];
            const lower = String(val).toLowerCase().trim();
            const t = opts.find(o => o.text && o.text.toLowerCase().trim() === lower)
                || opts.find(o => o.text && o.text.toLowerCase().includes(lower));
            if (!t) return false;
            if (sel._valueTracker) sel._valueTracker.setValue('');
            Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(sel, t.value);
            sel.dispatchEvent(new Event('input', { bubbles: true }));
            sel.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
        }, value).catch(() => false);
        return ok;
    }

    if (tag !== 'input' && tag !== 'textarea') return false;

    try {
        await typeIntoHandle(page, el, String(value));
    } catch {}
    return true;
}

// Robust "clear + type" for a Puppeteer ElementHandle. Uses keyboard
// shortcuts (triple-click → select-all → Delete) to drop the existing value
// regardless of whether React is rejecting synthetic resets, then types the
// new value as real keystrokes so frameworks see every onChange.
async function typeIntoHandle(page, handle, value) {
    await handle.focus();
    try {
        // Select existing content via select-all, then delete.
        await handle.click({ clickCount: 3 }).catch(() => {});
        await page.keyboard.down('Control');
        await page.keyboard.press('KeyA');
        await page.keyboard.up('Control');
        await page.keyboard.press('Delete');
    } catch {}
    // Also nudge React's internal tracker so any leftover state is wiped.
    await handle.evaluate(input => {
        if (input._valueTracker) input._valueTracker.setValue('');
        if (input.tagName === 'INPUT' || input.tagName === 'TEXTAREA') {
            const proto = input.tagName === 'INPUT' ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
            Object.getOwnPropertyDescriptor(proto, 'value').set.call(input, '');
            input.dispatchEvent(new Event('input', { bubbles: true }));
        }
    }).catch(() => {});
    await handle.type(String(value), { delay: 25 });
    await handle.evaluate(input => input.dispatchEvent(new Event('blur', { bubbles: true }))).catch(() => {});
}

// ─── PATTERN-DRIVEN FILL (matches input by name/id/placeholder/aria-label) ──
// Three improvements over the naive version:
//   1) skips inputs that aren't visible (offsetParent === null) — modern
//      forms have hidden duplicates of every field for client-side validation
//   2) walks up the DOM for nearby <label>, fieldset legend, or text headings
//      and ALSO matches against that text. Datadog v3 (and other React forms)
//      separate the label from the input — they're not connected via for/id
//      so input.labels is empty, which broke the older approach.
//   3) returns the puppeteer-selector for the filled element so the caller
//      can verify the value stuck (and re-fill via keyboard if it didn't).
async function fillByPattern(page, patterns, value) {
    if (value == null || value === '') return null;
    const selectorId = await page.evaluate((pats, val) => {
        // [data-jb-skip] is set by generic.js on newsletter/alerts forms
        // so we don't accidentally subscribe the candidate to job alerts
        // instead of applying for the job.
        const inputs = [...document.querySelectorAll(
            'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="checkbox"]):not([type="radio"]):not([type="file"]):not([data-jb-skip]), textarea:not([data-jb-skip])'
        )].filter(el => el.offsetParent !== null || el.getClientRects().length > 0);

        const nearbyLabelText = (el) => {
            // 1) input.labels (works when label[for] is set)
            const lbls = el.labels ? [...el.labels] : [];
            const parts = lbls.map(l => l.textContent || '');
            // 2) walk up for a <label> ancestor
            let cursor = el.parentElement;
            for (let i = 0; i < 5 && cursor; i++) {
                if (cursor.tagName === 'LABEL') parts.push(cursor.textContent || '');
                cursor = cursor.parentElement;
            }
            // 3) walk up for a question container then look for a label-like child
            //    (Greenhouse, Datadog v3, Ashby wrap each Q in a div with the
            //     label as a sibling of the input)
            cursor = el.parentElement;
            for (let i = 0; i < 6 && cursor; i++) {
                if (cursor.matches && cursor.matches(
                    '.field, .form-group, .question, [class*="question"], [class*="field"], fieldset, [role="group"]'
                )) {
                    const lbl = cursor.querySelector('label, legend, .label, [class*="label"], [class*="Label"]');
                    if (lbl) { parts.push(lbl.textContent || ''); break; }
                }
                cursor = cursor.parentElement;
            }
            // 4) aria-labelledby indirection
            const labelledBy = el.getAttribute('aria-labelledby');
            if (labelledBy) {
                for (const id of labelledBy.split(/\s+/)) {
                    const ref = document.getElementById(id);
                    if (ref) parts.push(ref.textContent || '');
                }
            }
            return parts.join(' ');
        };

        for (const input of inputs) {
            if (input.value && String(input.value).length > 0) continue;
            const hay = (
                (input.name || '') + ' ' +
                (input.id || '') + ' ' +
                (input.placeholder || '') + ' ' +
                (input.getAttribute('aria-label') || '') + ' ' +
                (input.getAttribute('autocomplete') || '') + ' ' +
                nearbyLabelText(input)
            ).toLowerCase();
            for (const p of pats) {
                if (new RegExp(p, 'i').test(hay)) {
                    const tag = input.tagName.toLowerCase();
                    const proto = tag === 'input' ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
                    // React valueTracker reset — without this React skips the
                    // onChange callback and the form state stays empty even
                    // though the DOM value is set.
                    if (input._valueTracker) input._valueTracker.setValue('');
                    Object.getOwnPropertyDescriptor(proto, 'value').set.call(input, val);
                    input.dispatchEvent(new Event('input', { bubbles: true }));
                    input.dispatchEvent(new Event('change', { bubbles: true }));
                    input.dispatchEvent(new Event('blur', { bubbles: true }));
                    const sid = 'jb-fill-' + Math.random().toString(36).slice(2, 10);
                    input.setAttribute('data-jb-fill', sid);
                    return sid;
                }
            }
        }
        return null;
    }, patterns, value);

    if (!selectorId) return null;

    // Grab an ElementHandle immediately — the data-jb-fill attribute may be
    // stripped on the next React re-render, but the handle stays valid as
    // long as the underlying DOM node lives.
    const handle = await page.$(`[data-jb-fill="${selectorId}"]`).catch(() => null);
    if (!handle) return selectorId;

    try {
        await typeIntoHandle(page, handle, String(value));
    } catch {}
    return selectorId;
}

// ─── BY-LABEL FILL ───────────────────────────────────────────────────────
// Finds a <label> matching the regex, then resolves its associated control
// (input/textarea/select/radio group/combobox) and fills it with `value`.
// Returns the kind of control that was filled, or null if nothing matched.
async function fillByLabelText(page, labelRegexSource, value, opts = {}) {
    if (value == null || value === '') return null;

    // FAST PATH for react-select / chakra-select combobox dropdowns: find a
    // <label for="X"> where the input #X has role="combobox", focus it,
    // press ArrowDown to open the listbox, click the matching option.
    // This is the canonical way to drive react-select v5 — confirmed against
    // the Greenhouse v3 / Datadog form by direct probe.
    const comboResult = await tryFillReactSelectByLabel(page, labelRegexSource, value);
    if (comboResult) return 'combobox';

    // Native input / textarea / select via label[for], nested control,
    // sibling walk, OR a deep search inside the enclosing question container.
    //
    // Greenhouse v3 / Datadog / Ashby wrap each question in a div like:
    //    <div class="application-question">
    //      <label>Gender</label>
    //      <div class="select-wrap">
    //        <div class="select__control">…</div>
    //        <select aria-hidden>…</select>     ← native, screen-reader only
    //      </div>
    //    </div>
    // The native <select> can be value-set + change-dispatched and React
    // picks it up. The previous logic walked forward siblings only and never
    // descended into the container, so these stayed empty.
    const native = await page.evaluate((reSrc, val) => {
        const re = new RegExp(reSrc, 'i');
        const labels = [...document.querySelectorAll('label, .question label, .application-question label, [role="group"] > legend, fieldset > legend')];

        const findContainer = (lbl) => {
            let c = lbl.parentElement;
            for (let i = 0; i < 8 && c; i++) {
                if (c.matches && c.matches(
                    '.field, .form-group, .question, .application-question, [class*="question"], [class*="field"], [class*="formGroup"], fieldset, [role="group"]'
                )) return c;
                c = c.parentElement;
            }
            return lbl.parentElement;
        };

        const fillSelect = (sel, valLower) => {
            const opts = [...sel.options];
            const t = opts.find(o => o.text && o.text.toLowerCase().trim() === valLower)
                || opts.find(o => o.text && o.text.toLowerCase().trim().startsWith(valLower))
                || opts.find(o => o.text && o.text.toLowerCase().includes(valLower))
                || opts.find(o => valLower.includes(o.text.toLowerCase().trim()) && o.text.trim().length > 1);
            if (!t) return false;
            if (sel._valueTracker) sel._valueTracker.setValue('');
            Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(sel, t.value);
            sel.dispatchEvent(new Event('input', { bubbles: true }));
            sel.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
        };

        const valLower = String(val).toLowerCase().trim();

        for (const lbl of labels) {
            const txt = (lbl.textContent || '').replace(/\s+/g, ' ').trim();
            if (!re.test(txt)) continue;

            const isComboboxInput = (el) => {
                if (!el || el.tagName !== 'INPUT') return false;
                if (el.getAttribute('role') === 'combobox') return true;
                if (el.getAttribute('aria-autocomplete') === 'list') return true;
                if (el.getAttribute('aria-haspopup')) return true;
                if (el.closest && el.closest('.select__container, [class*="select__"], [class*="react-select"], [class*="Autocomplete"]')) return true;
                return false;
            };

            const tryTarget = (target) => {
                if (!target) return null;
                const tag = target.tagName.toLowerCase();
                if (tag === 'input' && (target.type === 'radio' || target.type === 'checkbox' || target.type === 'hidden' || target.type === 'file')) return null;
                // React-select / Ashby combobox inputs LOOK like text inputs
                // but typing only filters the option list — the form state
                // doesn't update until an option is clicked. Return null here
                // so fillByLabelText falls through to tryFillComboboxByLabel
                // which knows how to open the menu and click options.
                if (tag === 'input' && isComboboxInput(target)) return null;
                if (tag === 'input' || tag === 'textarea') {
                    const proto = tag === 'input' ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
                    if (target._valueTracker) target._valueTracker.setValue('');
                    Object.getOwnPropertyDescriptor(proto, 'value').set.call(target, String(val).split('|')[0].trim());
                    target.dispatchEvent(new Event('input', { bubbles: true }));
                    target.dispatchEvent(new Event('change', { bubbles: true }));
                    target.dispatchEvent(new Event('blur', { bubbles: true }));
                    return tag === 'textarea' ? 'textarea' : 'input';
                }
                if (tag === 'select') {
                    return fillSelect(target, valLower) ? 'select' : null;
                }
                return null;
            };

            // 1. label[for]
            if (lbl.htmlFor) {
                const r = tryTarget(document.getElementById(lbl.htmlFor));
                if (r) return r;
            }
            // 2. nested control inside the label
            {
                const t = lbl.querySelector('input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="file"]), textarea, select');
                const r = tryTarget(t);
                if (r) return r;
            }
            // 3. forward-sibling walk (up to 4 hops)
            {
                let sib = lbl.nextElementSibling;
                let hops = 0;
                while (sib && hops < 4) {
                    const t = sib.matches?.('input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="file"]), textarea, select')
                        ? sib
                        : sib.querySelector?.('input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="file"]), textarea, select');
                    const r = tryTarget(t);
                    if (r) return r;
                    sib = sib.nextElementSibling;
                    hops++;
                }
            }
            // 4. deep search inside the enclosing question container.
            //    Prefer select over input over textarea — many ATSes have a
            //    hidden helper input next to the real select.
            {
                const container = findContainer(lbl);
                if (container) {
                    const select = container.querySelector('select');
                    if (select) {
                        const r = tryTarget(select);
                        if (r) return r;
                    }
                    const inputOrTa = container.querySelector(
                        'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="file"]):not([readonly]):not([disabled]), textarea'
                    );
                    const r = tryTarget(inputOrTa);
                    if (r) return r;
                }
            }
        }
        return null;
    }, labelRegexSource, value);

    if (native) return native;

    // Radio button group — labels in the same container as a group of radios.
    const radio = await tryFillRadioByLabel(page, labelRegexSource, value);
    if (radio) return 'radio';

    // React combobox — click to open, type/select option.
    const combo = await tryFillComboboxByLabel(page, labelRegexSource, value, opts);
    if (combo) return 'combobox';

    return null;
}

// ─── RADIO GROUP BY LABEL ────────────────────────────────────────────────
async function tryFillRadioByLabel(page, labelRegexSource, value) {
    return page.evaluate((reSrc, val) => {
        const re = new RegExp(reSrc, 'i');
        const valLower = String(val).toLowerCase().trim();

        // A "radio question" is a fieldset / div whose contained text matches
        // the question regex AND which holds 2+ radios.
        const containers = [...document.querySelectorAll('fieldset, .field, .form-group, .question, .application-question, [class*="question"], [role="radiogroup"]')];
        for (const c of containers) {
            const txt = (c.textContent || '').replace(/\s+/g, ' ').trim();
            if (!re.test(txt)) continue;
            const radios = [...c.querySelectorAll('input[type="radio"]')];
            if (radios.length < 2) continue;

            // Find the radio whose label text best matches `value`
            let best = null;
            for (const r of radios) {
                const lblText = (() => {
                    if (r.labels && r.labels[0]) return (r.labels[0].textContent || '').trim().toLowerCase();
                    const lbl = r.closest('label') || r.parentElement;
                    return (lbl ? lbl.textContent : '').trim().toLowerCase();
                })();
                if (!lblText) continue;
                if (lblText === valLower) { best = r; break; }
                if (lblText.startsWith(valLower) || valLower.startsWith(lblText)) best = best || r;
                if (lblText.includes(valLower) || valLower.includes(lblText)) best = best || r;
            }
            if (best) {
                // Ashby + many modern React forms hide the actual <input>
                // and wire onClick onto the visible <label>/wrapper.
                // Clicking the label is what fires React's onChange and
                // ultimately triggers Ashby's ApiSetFormValue mutation.
                // Falls back to clicking the input if no label exists.
                const lbl = (best.labels && best.labels[0]) || best.closest('label');
                if (lbl && typeof lbl.click === 'function') {
                    lbl.click();
                } else {
                    best.checked = true;
                    best.dispatchEvent(new Event('input', { bubbles: true }));
                    best.dispatchEvent(new Event('change', { bubbles: true }));
                    best.click();
                }
                return true;
            }
        }
        return false;
    }, labelRegexSource, value);
}

// ─── REACT-SELECT VIA LABEL[FOR] ─────────────────────────────────────────
// Greenhouse v3 / Datadog / Ashby / Workable v3 dropdowns ARE all
// react-select v5 in practice. The pattern:
//
//   <label for="gender">Gender</label>
//   <input id="gender" role="combobox" aria-controls="react-select-gender-listbox" ...>
//
// To select an option we MUST:
//   1. focus the input
//   2. press ArrowDown — this is the only reliable way to open the listbox
//      (clicking the input does nothing; clicking the wrapper sometimes
//      works but is provider-specific)
//   3. find the visible option in the listbox referenced by aria-controls
//   4. click it
//
// This bypasses the container-textContent matching that was unreliable
// because Greenhouse v3 concatenates "Gender" + "Select..." (no word
// boundary) into the container's textContent.
async function tryFillReactSelectByLabel(page, labelRegexSource, value) {
    const re = new RegExp(labelRegexSource, 'i');
    const valLower = String(value).toLowerCase().trim();

    // Find a label whose immediate text matches AND points to a combobox input.
    const target = await page.evaluate((reSrc) => {
        const re = new RegExp(reSrc, 'i');
        const labels = [...document.querySelectorAll('label, [class*="label"]')];
        for (const lbl of labels) {
            const txt = (lbl.textContent || '').replace(/\s+/g, ' ').trim();
            if (!re.test(txt)) continue;
            const forId = lbl.getAttribute('for');
            if (!forId) continue;
            const input = document.getElementById(forId);
            if (!input) continue;
            if (input.tagName !== 'INPUT') continue;
            const role = (input.getAttribute('role') || '').toLowerCase();
            const aac = input.getAttribute('aria-autocomplete') || '';
            const haspopup = input.getAttribute('aria-haspopup');
            if (role !== 'combobox' && aac !== 'list' && !haspopup) continue;
            const listboxId = input.getAttribute('aria-controls');
            return { inputId: forId, listboxId };
        }
        return null;
    }, labelRegexSource).catch(() => null);

    if (!target) return false;

    // Step 1+2: focus, open, optionally TYPE to filter the option list.
    // For long lists (countries, languages, ~200+ options) clicking the
    // first ArrowDown-revealed option is wrong — we need to filter first.
    // Typing the first significant token narrows the listbox to relevant
    // options, then we pick from that filtered set.
    const filterText = String(value).split(/[,\s]+/).filter(s => s.length > 1).slice(0, 1).join(' ').slice(0, 12);
    try {
        await page.focus(`#${cssEscape(target.inputId)}`);
        await page.keyboard.press('ArrowDown');
        await randomDelay(200, 400);
        if (filterText) {
            await page.keyboard.type(filterText, { delay: 25 });
            await randomDelay(300, 550);
        }
    } catch { return false; }

    // Step 3+4: pick the BEST matching option from the listbox.
    const picked = await page.evaluate((listboxIdArg, valArg) => {
        const valLower = String(valArg).toLowerCase().trim();
        const norm = s => (s || '').replace(/\s+/g, ' ').toLowerCase().trim();
        const firstWord = (s) => (s || '').split(/[\s,]+/)[0];

        let opts = [];
        if (listboxIdArg) {
            const lb = document.getElementById(listboxIdArg);
            if (lb) opts = [...lb.querySelectorAll('[role="option"], [class*="select__option"], li')];
        }
        if (!opts.length) {
            opts = [...document.querySelectorAll('[role="option"], [class*="select__option"]')];
        }
        opts = opts.filter(o => o.offsetParent !== null && o.getAttribute('aria-disabled') !== 'true');
        if (!opts.length) return false;

        // Sentiment guard: if our value starts with "No" or "Yes" or "I",
        // do not pick an option whose first word is the opposite. Prevents
        // matching "I have a disability" when the value is
        // "No, I do not have a disability".
        const valFirst = firstWord(valLower);
        const opposites = { no: 'yes', yes: 'no' };
        const banned = opposites[valFirst];

        const score = (opt) => {
            const t = norm(opt.textContent);
            if (!t) return -1;
            if (banned && firstWord(t) === banned) return -1;
            if (t === valLower) return 1000;
            if (t.startsWith(valLower)) return 800 - (t.length - valLower.length);
            if (valLower.startsWith(t) && t.length > 2) return 700 - (valLower.length - t.length);
            if (t.includes(valLower)) return 600 - (t.length - valLower.length);
            // Same first-word sentiment — strong hint for binary questions
            const sameFirst = valFirst && firstWord(t) === valFirst;
            // Token overlap
            const ow = new Set(t.split(/\s+/));
            const vw = new Set(valLower.split(/\s+/));
            const overlap = [...ow].filter(w => vw.has(w) && w.length > 2).length;
            let s = overlap * 50;
            if (sameFirst) s += 200;
            return s;
        };

        let bestScore = 0;
        let pick = null;
        for (const o of opts) {
            const s = score(o);
            if (s > bestScore) { bestScore = s; pick = o; }
        }
        if (!pick) return false;
        const fire = (type) => pick.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
        fire('mousedown');
        fire('mouseup');
        fire('click');
        return { text: norm(pick.textContent).slice(0, 80), score: bestScore };
    }, target.listboxId, value).catch(() => false);

    if (!picked) {
        await page.keyboard.press('Escape').catch(() => {});
        return false;
    }
    await randomDelay(150, 300);
    return true;
}

function cssEscape(s) {
    // Minimal CSS.escape — escape #, ., :, /, [, ], (, ), brackets, etc.
    return String(s).replace(/([!"#$%&'()*+,./:;<=>?@[\\\]^`{|}~])/g, '\\$1');
}

// ─── REACT/SELECT2 COMBOBOX BY LABEL ─────────────────────────────────────
// Greenhouse v3, Ashby, react-select, Workable v3, etc. all share the same
// pattern: a clickable wrapper (.select__control / [role="combobox"] / etc.)
// opens a listbox of options. Selecting an option fires the form state
// update — typing into the input alone only filters and leaves state empty.
async function tryFillComboboxByLabel(page, labelRegexSource, value, opts = {}) {
    const re = new RegExp(labelRegexSource, 'i');
    const valLower = String(value).toLowerCase().trim();

    // Step 1 — find the question container whose visible text matches AND
    // contains a combobox-like trigger element.
    const triggerInfo = await page.evaluate((reSrc, valLowerArg) => {
        const re = new RegExp(reSrc, 'i');
        // Greenhouse v3 wraps each select in .select__container. Older forms
        // use .field / .form-group / .question / .application-question / etc.
        const containers = [...document.querySelectorAll(
            '.field, .form-group, .question, .application-question, [class*="question"], [class*="field"], [class*="select__container"], [class*="formGroup"], [data-qa*="question"], [data-testid*="question"], fieldset, [role="group"]'
        )];

        const isComboTrigger = el => {
            if (!el) return false;
            const role = (el.getAttribute('role') || '').toLowerCase();
            const cls = (el.className || '').toString().toLowerCase();
            if (role === 'combobox') return true;
            if (el.getAttribute('aria-haspopup')) return true;
            if (el.getAttribute('aria-expanded') !== null) return true;
            if (el.getAttribute('aria-autocomplete') === 'list') return true;
            return /select__control|react-select|combobox|chakra-select|MuiAutocomplete|select-shell/i.test(cls);
        };

        const markCandidate = el => {
            const id = 'jb-combo-' + Math.random().toString(36).slice(2, 10);
            el.setAttribute('data-jb-combo', id);
            return id;
        };

        for (const c of containers) {
            const txt = (c.textContent || '').replace(/\s+/g, ' ').trim();
            if (!re.test(txt)) continue;
            // Find a combobox-style trigger within this container. Greenhouse
            // v3 puts the role="combobox" on a real <input>; the visible
            // clickable area is .select__control which contains it.
            const candidates = [...c.querySelectorAll(
                'input[role="combobox"], [role="combobox"], [aria-haspopup], button[aria-expanded], div[class*="select__control"], div[class*="react-select__control"], .chakra-select__field, input[aria-controls][aria-expanded]'
            )];
            // Prefer .select__control over the inner input — clicking the
            // wrapper opens the menu reliably whereas focusing the input may
            // only open it if the menu is configured to do so on focus.
            const wrapper = candidates.find(el => /select__control|react-select__control/i.test(String(el.className || '')));
            const trigger = wrapper || candidates.find(isComboTrigger) || candidates[0];
            if (!trigger) continue;
            return { id: markCandidate(trigger), questionText: txt.slice(0, 200) };
        }
        return null;
    }, labelRegexSource, valLower);

    if (!triggerInfo) return false;

    // Step 2 — open the listbox. Greenhouse v3 react-select doesn't open on
    // a click of the inner input — it opens on `focus + ArrowDown` or on a
    // mouse-down dispatched to the .select__control wrapper. Try ArrowDown
    // first since it works reliably across react-select / chakra / ashby.
    const triggerSel = `[data-jb-combo="${triggerInfo.id}"]`;
    try {
        // Click to focus the wrapper (open via mouse on some providers).
        await page.click(triggerSel).catch(() => {});
    } catch {}
    // For react-select v5+ the surest way to open the menu is to focus the
    // internal input then press ArrowDown.
    const innerInputSel = await page.evaluate((sel) => {
        const trigger = document.querySelector(sel);
        if (!trigger) return null;
        const input = trigger.matches('input') ? trigger : (trigger.querySelector('input') || trigger.parentElement?.querySelector('input[role="combobox"], input[aria-controls]'));
        if (!input) return null;
        const id = 'jb-combo-input-' + Math.random().toString(36).slice(2, 10);
        input.setAttribute('data-jb-combo-input', id);
        return id;
    }, triggerSel);

    let listboxId = null;
    if (innerInputSel) {
        try {
            await page.focus(`[data-jb-combo-input="${innerInputSel}"]`);
            await page.keyboard.press('ArrowDown');
            await randomDelay(250, 500);
            // Capture the listbox id from aria-controls so we can scope the
            // option search to this combobox's menu (and not stray options
            // from other comboboxes — e.g. the phone country-code menu).
            listboxId = await page.evaluate((sid) => {
                const el = document.querySelector(`[data-jb-combo-input="${sid}"]`);
                return el ? el.getAttribute('aria-controls') : null;
            }, innerInputSel);
        } catch {}
    }
    await randomDelay(200, 400);

    // Step 3 — pick the matching option. Scope by listbox id when known so
    // we don't accidentally select an option from a different combobox.
    let picked = await page.evaluate((valuesArg, listboxIdArg) => {
        const norm = s => (s || '').replace(/\s+/g, ' ').toLowerCase().trim();

        let opts = [];
        if (listboxIdArg) {
            const lb = document.getElementById(listboxIdArg);
            if (lb) opts = [...lb.querySelectorAll('[role="option"], [class*="select__option"], li, .chakra-menu__menuitem')];
        }
        if (!opts.length) {
            opts = [...document.querySelectorAll(
                '[role="option"], [role="listbox"] li, [class*="select__option"], [class*="react-select__option"], [class*="-option"], li[data-value], .chakra-menu__menuitem'
            )];
        }
        opts = opts.filter(o => o.offsetParent !== null && o.getAttribute('aria-disabled') !== 'true');

        // Try each acceptable value in priority order — `value` may be a
        // pipe-separated list of alternatives (e.g. "LinkedIn|Job Board|Other"
        // for "How did you hear?") so we land on whichever option this
        // particular dropdown actually offers.
        const matchOne = (valLower) => {
            let pick = opts.find(o => norm(o.textContent) === valLower)
                || opts.find(o => norm(o.textContent).startsWith(valLower))
                || opts.find(o => norm(o.textContent).includes(valLower));
            if (!pick && valLower.length > 1) {
                // value-contained-in-option-text (e.g. "No" → "No, I do not have a disability")
                pick = opts.find(o => o.textContent && norm(o.textContent).startsWith(valLower.split(' ')[0]));
            }
            if (!pick && valLower.length > 4) {
                const tokens = valLower.split(/\s+/).filter(t => t.length > 2).slice(0, 2);
                if (tokens.length) pick = opts.find(o => { const t = norm(o.textContent); return tokens.every(tok => t.includes(tok)); });
            }
            return pick;
        };
        let pick = null;
        for (const v of valuesArg) { pick = matchOne(String(v).toLowerCase().trim()); if (pick) break; }
        if (pick) {
            pick.click();
            return { text: norm(pick.textContent).slice(0, 80), optsCount: opts.length };
        }
        return { text: null, optsCount: opts.length };
    }, String(value).split('|').map(s => s.trim()).filter(Boolean), listboxId);

    await randomDelay(200, 400);

    // Autocomplete fallback (e.g. Greenhouse "Location (City)" backed by Google
    // Places): no static options exist until you type. Re-locate the control
    // FRESH by its label and focus its live input — react-select drops foreign
    // data-* tags on re-render, so the earlier `data-jb-combo-input` handle is
    // often stale by now. Type the city token (Places ranks a bare city name better than
    // "City, Country"), wait for async suggestions, then press Enter to commit
    // react-select's auto-focused best match (more reliable than a synthetic
    // .click(), which its mousedown-driven option handler frequently ignores).
    if (!picked.text) {
        try {
            // Try each acceptable alternative in priority order. `value` may be a
            // pipe-list ("LinkedIn|Job Board|Other" for "How did you hear?"); for
            // each, refocus + CLEAR the live input, type the term (first
            // comma-part, so "City, Country" → "City"), wait for async/filtered
            // options, then Enter to commit react-select's auto-focused match.
            // Stop at the first that sticks.
            // Type the first acceptable alternative (pipe-list "LinkedIn|…" → its
            // first entry; "City, Country" → "City"), wait for async/filtered
            // options, Enter to commit react-select's focused match, else click
            // the best option. (Multi-option robustness for "How did you hear?"
            // is handled by the static-option picker above trying each pipe
            // alternative; this fallback just needs a single clean query.)
            const query = String(value).split('|')[0].split(',')[0].trim() || String(value);
            const refocused = await page.evaluate((reSrc) => {
                const re = new RegExp(reSrc, 'i');
                for (const c of document.querySelectorAll('[class*="select__control"]')) {
                    let p = c.parentElement, lbl = '';
                    for (let i = 0; i < 8 && p; i++) { const l = p.querySelector('label,legend,[class*="label"]'); if (l && (l.textContent || '').trim()) { lbl = l.textContent; break; } p = p.parentElement; }
                    if (re.test((lbl || '').replace(/\s+/g, ' '))) { const inp = c.querySelector('input'); if (inp) { inp.focus(); return true; } }
                }
                return false;
            }, labelRegexSource);
            if (refocused) {
                await page.keyboard.type(query, { delay: 70 });
                await randomDelay(1300, 1900); // wait for async (Places / filtered) options
                await page.keyboard.press('Enter').catch(() => {});
                await randomDelay(250, 500);
                picked = await page.evaluate((qArg) => {
                    const norm = s => (s || '').replace(/\s+/g, ' ').toLowerCase().trim();
                    const qLower = norm(qArg);
                    const sv = [...document.querySelectorAll('[class*="single-value"]')].find(x => x.offsetParent !== null && norm(x.textContent));
                    if (sv) return { text: norm(sv.textContent).slice(0, 80), optsCount: 0 };
                    const opts = [...document.querySelectorAll('[role="option"], [class*="select__option"]')].filter(o => o.offsetParent !== null && o.getAttribute('aria-disabled') !== 'true');
                    const firstTok = qLower.split(/[,\s]+/)[0];
                    const pick = opts.find(o => norm(o.textContent) === qLower)
                        || opts.find(o => norm(o.textContent).includes(qLower))
                        || opts.find(o => firstTok && norm(o.textContent).includes(firstTok))
                        || opts[0];
                    if (pick) { pick.click(); return { text: norm(pick.textContent).slice(0, 80), optsCount: opts.length }; }
                    return { text: null, optsCount: opts.length };
                }, query);
                await randomDelay(200, 400);
            }
        } catch {}
    }

    if (!picked.text) {
        // Close the listbox so the next field's combobox can open cleanly.
        await page.keyboard.press('Escape').catch(() => {});
    }

    return Boolean(picked.text);
}

// Last-resort sweep: any REQUIRED combobox still empty after the QA + LLM
// passes (a duplicate consent row that label-matching filled only once, or a
// niche question nothing mapped) gets a sane default so the form can actually
// submit. Detection is authoritative — a hidden `requiredInput` with an empty
// value is exactly what the browser's native validation rejects. Consent /
// acknowledgment rows → "Yes"; everything else → conservative "No". This is the
// safety net that turns "looks filled but still blocked" into "submittable".
async function fillRemainingRequiredComboboxes(page) {
    const targets = await page.evaluate(() => {
        const lblOf = (el) => {
            let p = el.parentElement;
            for (let i = 0; i < 8 && p; i++) { const l = p.querySelector('label,legend,[class*="label"]'); if (l && (l.textContent || '').trim()) return l.textContent.replace(/\s+/g, ' ').trim(); p = p.parentElement; }
            return '';
        };
        const out = [], seen = new Set();
        const reqInputs = [...document.querySelectorAll('input[class*="requiredInput"], [class*="select__control"] input[required]')];
        for (const ri of reqInputs) {
            if (ri.value && ri.value.trim()) continue; // already has a committed value
            const lbl = lblOf(ri);
            if (!lbl || seen.has(lbl)) continue;
            seen.add(lbl);
            out.push(lbl.slice(0, 80));
        }
        return out;
    }).catch(() => []);

    let filled = 0;
    for (const lbl of targets) {
        const low = lbl.toLowerCase();
        // Guardrail: never auto-"Yes" a harmful FACTUAL question (these aren't
        // agreements — a wrong Yes sinks the application). Everything else, per
        // the user's preference, we AGREE to — including unusually-worded
        // consents/terms/authorizations — defaulting residual required fields to
        // "Yes" (non-yes/no fields simply find no "Yes" option and go to manual).
        const isNegativeFactual = /criminal|felony|misdemean|convict|require.{0,12}(visa|sponsor)|(visa|sponsor).{0,12}(requir|need)|need.{0,12}(visa|sponsor)|do you have a disab|are you (a |an )?(protected )?veteran|hispanic|latino|terminated|been fired|dismissed for (cause|misconduct)|non.?compete|conflict of interest|debarred|on a sanction/.test(low);
        const isAgreement = /\bi (understand|acknowledge|certify|consent|agree|confirm|accept|authoriz|declare|attest|permit|allow|grant)\b|do you (understand|acknowledge|consent|agree|accept|authoriz|permit)|have you read|i have read|by (submitting|checking|clicking|applying|continuing)|agree.{0,15}(terms|policy|conditions|privacy|process|data)|accept.{0,15}(terms|policy|conditions)|terms (and|&) conditions|privacy (policy|notice)|code of conduct|consent to|authoriz.{0,15}(background|reference|contact|verify|check|process)|background.{0,5}check|reference.{0,5}check/.test(low);
        // Voluntary EEO/self-identification questions that a form marks required: decline to answer.
        const isEeo = /^(sex|gender|gender identity|race|ethnicity|race.{0,5}ethnicity|hispanic|latino|veteran|disabilit|sexual orientation|transgender|pronouns?)|veteran status|disability status|are you hispanic|protected veteran/.test(low);
        const value = isEeo ? "Decline|Prefer not|I do not wish|do not wish|Not declared|Choose not|Rather not|don't wish|don’t wish|not wish|prefer not to|Decline to self"
            : isNegativeFactual ? 'No'
            : isAgreement ? 'Yes|I agree|I acknowledge|Acknowledge|I consent|I understand|I have read|I accept|Accept|I confirm|Confirm|I certify|Certify|Agree|Acknowledged|Confirmed'
            : /eligible.{0,8}(to )?work|authoriz.{0,8}(to )?work|right to work|legally (eligible|allowed|able|entitled|permitted)|permitted to work|entitled to work|work.{0,5}eligib/.test(low) ? 'Yes'
            : /hear about|how did you (hear|find|learn|discover)|referral source|^source\b/.test(low) ? 'LinkedIn|Job Board|Job board|Online|Social Media|Website|Company Website|Indeed|Glassdoor|Referral|Search Engine|Google|Other|Friend'
            : 'No'; // factual residuals stay safe — "agree" applies to consents, not facts
        try {
            // Re-locate the control by exact label and focus its live input, then
            // type + Enter. This commits react-select's value to the hidden
            // requiredInput (clears native :invalid); a synthetic option .click()
            // updates the visible display but often does NOT commit the shim.
            const focused = await page.evaluate((target) => {
                const norm = s => (s || '').replace(/\s+/g, ' ').trim();
                const lblOf = (el) => { let p = el.parentElement; for (let i = 0; i < 8 && p; i++) { const l = p.querySelector('label,legend,[class*="label"]'); if (l && norm(l.textContent)) return norm(l.textContent); p = p.parentElement; } return ''; };
                for (const c of document.querySelectorAll('[class*="select__control"]')) {
                    if (lblOf(c).slice(0, 55) === target.slice(0, 55)) {
                        const inp = c.querySelector('input');
                        if (inp) { c.scrollIntoView({ block: 'center' }); inp.focus(); return true; }
                    }
                }
                return false;
            }, lbl);
            if (!focused) continue;
            await randomDelay(150, 300);
            // Open the menu and click the first option matching our priority list
            // for this field's category (agreement dropdowns vary: "Yes", "I
            // acknowledge", "I have read"…; factual → "No"). Reading the real
            // options handles varied wording without typing/clearing gymnastics.
            const prefs = String(value).split('|').map(s => s.trim().toLowerCase()).filter(Boolean);
            await page.keyboard.press('ArrowDown').catch(() => {});
            await randomDelay(350, 650);
            const ok = await page.evaluate((prefsArg) => {
                const norm = s => (s || '').replace(/\s+/g, ' ').toLowerCase().trim();
                const opts = [...document.querySelectorAll('[role="option"], [class*="select__option"]')].filter(o => o.offsetParent !== null && o.getAttribute('aria-disabled') !== 'true');
                if (!opts.length) return false;
                let pick = null;
                for (const p of prefsArg) { pick = opts.find(o => norm(o.textContent) === p) || opts.find(o => norm(o.textContent).startsWith(p)) || opts.find(o => norm(o.textContent).includes(p)); if (pick) break; }
                if (!pick) return false;
                pick.click();
                return true;
            }, prefs);
            if (ok) filled++; else await page.keyboard.press('Escape').catch(() => {});
        } catch {}
    }
    return { filled, labels: targets };
}

// ─── FILL ALL VISIBLE EMPTY INPUTS WHOSE LABEL MATCHES ───────────────────
// Unlike fillByPattern (returns after the first match), this fills EVERY
// visible empty text/textarea input whose nearby label matches the regex.
// Greenhouse v3 renders the same logical field (LinkedIn, First Name, etc.)
// 2-7× as separate DOM nodes — only filling the first one leaves the rest
// required-empty and silently blocks submit.
async function fillAllByLabel(page, labelRegexSrc, value) {
    if (value == null || value === '') return 0;
    return page.evaluate((reSrc, val) => {
        const re = new RegExp(reSrc, 'i');
        const inputs = [...document.querySelectorAll(
            'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="checkbox"]):not([type="radio"]):not([type="file"]):not([data-jb-skip]), textarea:not([data-jb-skip])'
        )];
        const labelFor = (el) => {
            if (el.labels && el.labels[0]) return (el.labels[0].textContent || '').trim();
            // closest() starting from parentElement so the INPUT itself
            // (whose class often contains "field" / "input") never matches
            // the selector and short-circuits the ancestor walk. Greenhouse
            // v3 inputs have classes like "application__form__field__input"
            // that previously made closest match the input instead of its
            // enclosing question container.
            const base = el.parentElement;
            if (base) {
                // Prefer question-level containers (always have a label child)
                let c = base.closest('.application-question, .question, [class*="question" i]');
                if (!c) c = base.closest('.field, .form-group, .form-field, [class*="field"], [class*="formGroup"], fieldset, [role="group"]');
                if (c) {
                    const l = c.querySelector('label, legend, .label, [class*="label"]');
                    if (l) return (l.textContent || '').trim();
                }
            }
            const lb = el.getAttribute('aria-labelledby');
            if (lb) {
                const refs = lb.split(/\s+/).map(id => document.getElementById(id)).filter(Boolean);
                if (refs.length) return refs.map(r => r.textContent || '').join(' ').trim();
            }
            return (el.getAttribute('aria-label') || el.getAttribute('placeholder') || '').trim();
        };
        let count = 0;
        for (const el of inputs) {
            if (el.offsetParent === null) continue;
            if (el.disabled || el.readOnly) continue;
            if (el.value && String(el.value).trim()) continue;
            const lbl = labelFor(el);
            if (!lbl || !re.test(lbl)) continue;
            const proto = el.tagName === 'INPUT' ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
            if (el._valueTracker) el._valueTracker.setValue('');
            Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, val);
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            el.dispatchEvent(new Event('blur', { bubbles: true }));
            count++;
        }
        return count;
    }, labelRegexSrc, String(value));
}

// ─── CATCH-ALL REQUIRED FIELD FILLER ─────────────────────────────────────
// Final pass before submit: any required field that the pattern-based
// fillers missed gets a safe default. This is the difference between "the
// bot's curated FAQ knew this exact question" and "the form will accept the
// submit". Without it, a single niche required question (e.g. "Were you
// referred by an employee of XYZ?") silently blocks every submit.
//
// Required detection (any of):
//   • HTML `required` or `aria-required="true"` on the element
//   • Associated label text contains "*" or "(required)" or word "required"
//
// Default value selection by control type and label semantics:
//   • Yes/No radios → the "No" option (safest for referral / prior-employment /
//     consent-to-extra-data style questions; rarely wrong)
//   • Radio group without a "No" option → "Prefer not to say" if present,
//     else the first option
//   • <select> → first non-placeholder option (skip "Select…", "Choose…")
//   • Text input / textarea → "No" if label looks like yes/no, else "N/A"
//   • Email/phone/url inputs → SKIPPED (don't invent contact info)
//
// Returns { filled: N, labels: [...] } so the caller can log what got touched.
async function fillUnansweredRequired(page, known = KNOWN_IDENTITY) {
    return page.evaluate((known) => {
        const getLabel = (el) => {
            if (el.labels && el.labels[0]) return (el.labels[0].textContent || '').trim();
            const lbl = el.closest('label');
            if (lbl) return (lbl.textContent || '').trim();
            // Start from parentElement so the INPUT itself doesn't match
            // a "field"/"input" class selector and short-circuit the walk.
            const base = el.parentElement;
            if (base) {
                let c = base.closest('.application-question, .question, [class*="question" i]');
                if (!c) c = base.closest('.field, .form-group, .form-field, [class*="field"], [class*="formGroup"], fieldset, [role="group"]');
                if (c) {
                    const l = c.querySelector('label, legend, .label, [class*="label"]');
                    if (l) return (l.textContent || '').trim();
                }
            }
            const lb = el.getAttribute('aria-labelledby');
            if (lb) {
                const refs = lb.split(/\s+/).map(id => document.getElementById(id)).filter(Boolean);
                if (refs.length) return refs.map(r => r.textContent || '').join(' ').trim();
            }
            return '';
        };

        const isRequired = (el) => {
            // Direct HTML attributes
            if (el.required || el.hasAttribute('required')) return true;
            if (el.getAttribute('aria-required') === 'true') return true;
            if (el.dataset && el.dataset.required) return true;
            // Asterisk or "(required)" anywhere in the label text
            const label = getLabel(el);
            if (/\*|\(required\)/i.test(label)) return true;
            // Class-based required marker on associated label
            const lbls = el.labels ? [...el.labels] : [];
            for (const lbl of lbls) {
                if (lbl.className && /required/i.test(lbl.className)) return true;
                if (lbl.querySelector && lbl.querySelector('[class*="required" i], [class*="Required"]')) return true;
            }
            // Look for an asterisk or "required" class anywhere inside the
            // enclosing question container. Lever and many React forms
            // render the asterisk as a styled <span> sibling of the label.
            let c = el.parentElement;
            for (let i = 0; i < 6 && c; i++) {
                if (c.matches && c.matches(
                    '.field, .form-group, .question, .application-question, [class*="question"], [class*="field"], fieldset, [role="group"]'
                )) {
                    // Asterisk inside the container's own label/legend area
                    const lbl = c.querySelector('label, legend, .label, [class*="label"]');
                    if (lbl && /\*|\(required\)/i.test(lbl.textContent || '')) return true;
                    // CSS class signal
                    if (c.querySelector(':scope [class*="required" i]')) return true;
                    break;
                }
                c = c.parentElement;
            }
            return false;
        };

        // Use offsetParent alone — matches the working diagnostic in
        // greenhouse.js. The stricter checks I had before were rejecting
        // Greenhouse v3 React inputs (35 of 36 fields) that the user can
        // see and we can fill. Honeypot guard moved to hasIdentifier.
        const isVisible = (el) => el.offsetParent !== null;

        // Honeypot guard: real form fields almost always have at least one
        // of {label, placeholder, semantic name/id}. Fields with none of
        // those are either honeypots (silent bot traps) or so mis-labelled
        // we can't safely default them. Filling a honeypot is what tags
        // the request as bot traffic and causes the captcha verifier to
        // reject the apply POST with "error verifying your application".
        const hasIdentifier = (el) => {
            if (getLabel(el).trim()) return true;
            const placeholder = (el.getAttribute('placeholder') || '').trim();
            if (placeholder) return true;
            const ariaLabel = (el.getAttribute('aria-label') || '').trim();
            if (ariaLabel) return true;
            const ident = ((el.name || '') + ' ' + (el.id || '')).toLowerCase();
            // Semantic name = at least 3 contiguous letters, not a generic
            // catch-all like "field42" or "input_3".
            if (/[a-z]{3,}/.test(ident) && !/^(field|input|text|hidden|undefined|null|null)\d*\s*$/.test(ident.trim())) {
                // Common honeypot names (also called "bot traps").
                if (/honey ?pot|trap|fax|website2|email2|phone2|url2|address2/.test(ident)) return false;
                return true;
            }
            return false;
        };

        // Tabindex=-1 alone isn't a honeypot signal (some real fields use
        // it for keyboard-flow reasons), but combined with no label it's a
        // strong hint. Used only in the diagnostic log so callers can see
        // when something looks suspicious.
        const suspicionNote = (el) => {
            const bits = [];
            if (el.tabIndex === -1) bits.push('tabindex=-1');
            if ((el.getAttribute('autocomplete') || '').toLowerCase() === 'off') bits.push('autocomplete=off');
            return bits.length ? ` [${bits.join(', ')}]` : '';
        };

        const isEmpty = (el) => {
            if (el.tagName === 'SELECT') {
                if (!el.value) return true;
                const opt = el.options[el.selectedIndex];
                if (!opt) return true;
                return /^(select|choose|please|--|pick)/i.test((opt.text || '').trim());
            }
            return !el.value || String(el.value).trim() === '';
        };

        const setText = (el, val) => {
            const tag = el.tagName;
            const proto = tag === 'INPUT' ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
            if (el._valueTracker) el._valueTracker.setValue('');
            Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, val);
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            el.dispatchEvent(new Event('blur', { bubbles: true }));
        };

        const setSelect = (sel, val) => {
            if (sel._valueTracker) sel._valueTracker.setValue('');
            Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(sel, val);
            sel.dispatchEvent(new Event('input', { bubbles: true }));
            sel.dispatchEvent(new Event('change', { bubbles: true }));
        };

        let filled = 0;
        const log = [];

        // ── 1. Text inputs + textareas
        const txtSel = 'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="checkbox"]):not([type="radio"]):not([type="file"]):not([data-jb-skip]), textarea:not([data-jb-skip])';
        for (const el of [...document.querySelectorAll(txtSel)]) {
            if (!isVisible(el) || el.disabled || el.readOnly) continue;
            if (!isRequired(el) || !isEmpty(el)) continue;
            // Skip combobox machinery (Greenhouse remix `select__input` + its
            // hidden `requiredInput` shim, react-select, role=combobox).
            // Typing free text here never commits a value — the combobox layer
            // owns these — and a placeholder like "N/A" just pollutes the UI.
            const cboxCls = (el.className || '').toString().toLowerCase();
            if (el.getAttribute('role') === 'combobox'
                || el.getAttribute('aria-autocomplete') === 'list'
                || el.getAttribute('aria-haspopup') === 'listbox'
                || /select__input|select__control|react-select|requiredinput|combobox/.test(cboxCls)) continue;
            const type = (el.type || '').toLowerCase();
            // Don't invent email/phone/url — better to fail loudly than
            // submit fake contact info on a real application.
            if (/^(email|tel|url)$/.test(type)) continue;
            // Honeypot guard: skip only when MULTIPLE honeypot signals
            // are present — pure "no identifier" turned out to over-reject
            // real required fields (Lever has a referral text input with
            // no label and a generic name). Require the field to ALSO have
            // tabindex=-1 or autocomplete=off before treating it as a trap.
            if (!hasIdentifier(el)) {
                const tabSkip = el.tabIndex === -1;
                const acSkip = (el.getAttribute('autocomplete') || '').toLowerCase() === 'off';
                if (tabSkip || acSkip) {
                    log.push(`(SKIPPED suspected honeypot: name="${el.name || ''}" id="${el.id || ''}"${suspicionNote(el)})`);
                    continue;
                }
                // Unidentified but not flagged — fill anyway, with explicit
                // note in the log so the user can spot anomalies.
                log.push(`(filling unidentified required field — no label/placeholder: name="${el.name || ''}" id="${el.id || ''}" type="${type || el.tagName}")`);
            }
            const label = getLabel(el).toLowerCase();
            const placeholder = (el.getAttribute('placeholder') || '').toLowerCase();
            const combined = label || placeholder || ((el.name || '') + ' ' + (el.id || '')).toLowerCase();
            if (/email|phone|mobile|website|url|linkedin|github|portfolio/.test(combined)) continue;

            // Is this a person-name field? If so it must NEVER receive a
            // placeholder — exclude company/employer/referrer/file/user names.
            const isNameField = (/\b(first|last|given|family|sur|full|legal|preferred|middle)[\s_-]*name\b|^name$|your name/.test(combined))
                && !/company|employer|refer|referen|file ?name|user ?name|screen ?name|account/.test(combined);

            // Pick a value by label semantics. Order matters: referral and
            // yes/no checks run BEFORE the country mapping so a question like
            // "Are you authorized to work in the country…?" is answered as a
            // yes/no, not stuffed with a country name. val === null ⇒ skip.
            let val = null;
            if (/refer(red|ral)|employee.{0,15}name|name.{0,5}of.{0,15}(referrer|employee)/.test(combined)) {
                val = 'No';
            } else if (/^(do |are |have |will |can |were )you\b|^(is|does)\s/.test(combined) || /\byes\s*\/\s*no\b/.test(combined)) {
                val = 'No';
            } else if (/\b(first|given)[\s_-]*name\b/.test(combined)) {
                val = known.firstName;
            } else if (/\b(last|family|sur)[\s_-]*name\b/.test(combined)) {
                val = known.lastName;
            } else if (/\b(full|legal)[\s_-]*name\b|^name$|your name/.test(combined)) {
                val = known.fullName;
            } else if (/(current|recent|present|previous|prior)[\s\S]{0,15}(employer|company)|\b(company|employer)[\s_-]*name\b|^(company|employer)$/.test(combined)) {
                // "Current/Most Recent Company Name" → real employer, not N/A.
                // (Empty string falls through to the skip below if unknown.)
                val = known.currentCompany;
            } else if (/\bjob[\s_-]*title\b|(current|recent|present|previous|prior)[\s\S]{0,15}(title|role|position)/.test(combined)) {
                val = known.currentTitle;
            } else if (/time[\s_-]*zone/.test(combined)) {
                val = known.timezone;
            } else if (/\b(country|nationalit|residen)/.test(combined)) {
                val = known.country;
            } else if (/\b(city|town|location)\b/.test(combined)) {
                val = known.city;
            } else if (!isNameField) {
                // Genuinely unknown free-text question → safe placeholder.
                val = 'N/A';
            }

            // Identity guard: a name field with no real value to offer is
            // left empty for manual completion — never faked with "N/A".
            if (isNameField && (!val || /^n\/?a$/i.test(String(val)))) {
                log.push(`(SKIPPED name field — no safe value to fill: "${(label || placeholder || el.name || el.id).slice(0, 60)}")`);
                continue;
            }
            if (val == null || String(val).trim() === '') continue;

            setText(el, val);
            const ident = (label || placeholder || `${el.name || el.id || el.tagName}`).slice(0, 70);
            log.push(`${ident} [${type || el.tagName}] → "${val}"`);
            filled++;
        }

        // ── 2. <select> dropdowns
        for (const sel of [...document.querySelectorAll('select')]) {
            if (!isVisible(sel) || sel.disabled) continue;
            if (!isRequired(sel) || !isEmpty(sel)) continue;
            if (!hasIdentifier(sel)) {
                log.push(`(SKIPPED unidentified select — possible honeypot: name="${sel.name || ''}" id="${sel.id || ''}")`);
                continue;
            }
            // Prefer "No" / "Prefer not to say" / "Not applicable" if present
            const opts = [...sel.options];
            const labelLower = (getLabel(sel) || sel.name || sel.id || '').toLowerCase();
            let pick = null;
            if (/refer/.test(labelLower)) pick = opts.find(o => /^no\b/i.test((o.text || '').trim()));
            if (!pick) pick = opts.find(o => /prefer not to (say|answer)/i.test(o.text || ''));
            if (!pick) pick = opts.find(o => o.value && o.text && !/^(select|choose|please|--|pick)/i.test((o.text || '').trim()));
            if (!pick) continue;
            setSelect(sel, pick.value);
            log.push(`${labelLower.slice(0, 70)} [select] → "${pick.text.trim()}"`);
            filled++;
        }

        // ── 3. Radio groups
        const groups = {};
        for (const r of document.querySelectorAll('input[type="radio"]')) {
            if (!isVisible(r) || r.disabled) continue;
            const name = r.name;
            if (!name) continue;
            (groups[name] = groups[name] || []).push(r);
        }
        const radioLabel = (r) => {
            if (r.labels && r.labels[0]) return (r.labels[0].textContent || '').trim();
            const lbl = r.closest('label') || r.parentElement;
            return ((lbl ? lbl.textContent : '') || '').trim();
        };
        for (const [name, radios] of Object.entries(groups)) {
            if (radios.some(r => r.checked)) continue;
            if (!radios.some(r => isRequired(r))) continue;
            // Prefer "No" → "Prefer not" → first
            const ll = (r) => radioLabel(r).toLowerCase();
            const pick = radios.find(r => ll(r) === 'no' || /^no\b/.test(ll(r)))
                || radios.find(r => /prefer not (to (say|answer))?/i.test(ll(r)))
                || radios[0];
            // Click the LABEL (visible wrapper) — Ashby/modern React forms
            // wire onClick onto the label, not the hidden input. DOM-clicking
            // the input doesn't reach React's onChange handler and the form
            // state never updates (the server-side submit then rejects with
            // "Missing entry for required field").
            const pickLbl = (pick.labels && pick.labels[0]) || pick.closest('label');
            if (pickLbl && typeof pickLbl.click === 'function') {
                pickLbl.click();
            } else {
                pick.checked = true;
                pick.dispatchEvent(new Event('input', { bubbles: true }));
                pick.dispatchEvent(new Event('change', { bubbles: true }));
                try { pick.click(); } catch {}
            }
            log.push(`(radio) ${name} → "${radioLabel(pick).slice(0, 50)}"`);
            filled++;
        }

        return { filled, labels: log };
    }, known).catch(() => ({ filled: 0, labels: [] }));
}

// "Best available" location preference for multiselect/checkbox location groups.
// The candidate's location comes from profile.json; remote-only, EMEA/Africa-
// friendly. Priority: a Remote option → a region/timezone-compatible location
// (Africa first, then Europe/EMEA) → first option. Never left blank.
const LOC_REMOTE = ['remote', 'anywhere', 'worldwide', 'fully remote', 'work from home', 'wfh'];
const LOC_COMPAT = [
    // Africa (home region)
    'africa', 'nigeria', 'lagos', 'abuja', 'kenya', 'nairobi', 'ghana', 'accra', 'egypt', 'cairo',
    'south africa', 'johannesburg', 'cape town', 'morocco', 'casablanca', 'rwanda', 'kigali', 'emea', 'mea',
    // Europe / EMEA (UTC-1..+3, closest to the candidate's timezone)
    'europe', 'united kingdom', 'london', 'ireland', 'dublin', 'germany', 'berlin', 'munich', 'hamburg',
    'netherlands', 'amsterdam', 'france', 'paris', 'spain', 'madrid', 'barcelona', 'portugal', 'lisbon',
    'italy', 'rome', 'milan', 'belgium', 'brussels', 'austria', 'vienna', 'switzerland', 'zurich',
    'sweden', 'stockholm', 'denmark', 'copenhagen', 'norway', 'oslo', 'finland', 'helsinki',
    'poland', 'warsaw', 'krakow', 'czech', 'prague', 'hungary', 'budapest', 'romania', 'bucharest',
    'serbia', 'belgrade', 'greece', 'athens', 'cyprus', 'limassol', 'paphos', 'bulgaria', 'sofia',
    'croatia', 'estonia', 'tallinn', 'lithuania', 'latvia', 'turkey', 'istanbul', 'israel', 'tel aviv',
    'uae', 'dubai', 'abu dhabi',
];

// ─── REQUIRED CHECKBOXES (terms, GDPR consent) + LOCATION MULTISELECT ─────
async function checkRequiredCheckboxes(page) {
    return page.evaluate((LOC_REMOTE, LOC_COMPAT) => {
        const cbs = [...document.querySelectorAll('input[type="checkbox"]')].filter(cb => !cb.disabled && cb.offsetParent !== null);
        let n = 0;
        const labelEl = (cb) => {
            if (cb.labels && cb.labels[0]) return cb.labels[0];
            const l = cb.closest('label'); if (l) return l;
            const c = cb.closest('.field,.form-group,[class*="field"],[class*="question"],[class*="checkbox"]');
            return (c && c.querySelector('label,[class*="label"]')) || null;
        };
        const textOf = (cb) => { const l = labelEl(cb); return ((l && l.textContent) || cb.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim(); };
        const tick = (cb) => {
            const l = (cb.labels && cb.labels[0]) || cb.closest('label');
            try { if (l && typeof l.click === 'function') l.click(); else cb.click(); } catch {}
            if (!cb.checked) { try { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'checked').set.call(cb, true); cb.dispatchEvent(new Event('input', { bubbles: true })); cb.dispatchEvent(new Event('change', { bubbles: true })); } catch {} }
            return cb.checked;
        };
        const untick = (cb) => { if (cb.checked) { const l = (cb.labels && cb.labels[0]) || cb.closest('label'); try { if (l && typeof l.click === 'function') l.click(); else cb.click(); } catch {} } };

        // ── Location-preference multiselect. A SHORT "City, Country" / "Remote, X"
        // label is a location pick, not a consent — tightly detected so consent
        // sentences (which may contain commas) aren't misread. When ≥3 appear,
        // tick ONLY the best-suited one (these widgets reject "select all").
        const isLocation = (t) => {
            if (!t) return false;
            const low = t.toLowerCase().trim();
            if (t.length < 30 && /^(remote|anywhere|worldwide|fully remote|hybrid)\b/.test(low)) return true;
            if (LOC_COMPAT.includes(low)) return true;
            const words = t.trim().split(/\s+/);
            if (words.length <= 5 && t.length <= 45
                && /^[a-z .'’\/&()-]+(,\s*[a-z .'’\/&()-]+)+$/i.test(t.trim())
                && !/\b(i|you|we|the|to|and|of|my|your|that|this|will|have|by|please|hereby|agree|consent|acknowledge|understand|terms|policy|privacy|data|application|receive)\b/i.test(t)) return true;
            return false;
        };
        const locCbs = cbs.filter(cb => isLocation(textOf(cb)));
        const handled = new Set();
        const reqOf = cb => cb.required || cb.hasAttribute('required') || cb.getAttribute('aria-required') === 'true';
        // Pick a SINGLE best location only for an OPTIONAL "select the ones you
        // want" group. If the checkboxes are individually REQUIRED (some forms
        // mis-mark every location required), they must ALL be ticked to submit —
        // leave those to the required-checkbox loop below.
        if (locCbs.length >= 3 && !locCbs.some(reqOf)) {
            for (const cb of locCbs) { untick(cb); handled.add(cb); }
            const low = cb => textOf(cb).toLowerCase();
            const best = locCbs.find(cb => LOC_REMOTE.some(k => low(cb).includes(k)))
                || locCbs.find(cb => LOC_COMPAT.some(k => low(cb).includes(k)))
                || locCbs[0];
            if (best && tick(best)) n++;
        }

        // ── Required + consent checkboxes (agree even unusual; never marketing).
        for (const cb of cbs) {
            if (handled.has(cb) || cb.checked) continue;
            const required = cb.required || cb.hasAttribute('required') || cb.getAttribute('aria-required') === 'true';
            const t = textOf(cb).toLowerCase();
            const consentLike = /\b(agree|consent|acknowledge|authoriz|certify|understand|accept|confirm|declare|permit|terms|policy|conditions|privacy|gdpr|background check|reference check|by submitting|by checking|code of conduct|i have read)\b/.test(t);
            const marketing = /market|newsletter|subscribe|promotion|mailing list|opt.?in|receive.{0,18}(email|sms|text|communication|update)/.test(t);
            if (!required && !(consentLike && !marketing)) continue;
            if (tick(cb)) n++;
        }
        return n;
    }, LOC_REMOTE, LOC_COMPAT);
}

// ─── FAQ-DRIVEN BULK FILL ────────────────────────────────────────────────
// Walk a list of {labelRegex, value} pairs against every question on the page.
// Returns a map of regex source → result kind for diagnostic logging.
async function fillFromQA(page, qaPairs) {
    const results = {};
    for (const { labelRegex, value } of qaPairs) {
        if (!value) continue;
        const kind = await fillByLabelText(page, labelRegex, value);
        results[labelRegex] = kind;
        if (kind) await randomDelay(150, 350);
    }
    return results;
}

// Standard FAQ → form-field mapping. Pass `answers` (the tailored.answers
// object) and any extra demographics. Patterns are deliberately broad — the
// label matcher's positional logic still pairs each question to its own
// control even when multiple labels contain similar words.
function defaultQAPairs(answers = {}, faq = {}) {
    // Order matters: highly-specific labels first. Work authorisation is
    // checked BEFORE location because "legally authorised to work" questions
    // sometimes include "based on your current location" in the label text,
    // and the location pattern would otherwise win the race.
    return [
        // Work authorization (catch these first — many include "location"
        // hints in the helper text that would mis-match the location pattern)
        { labelRegex: 'authoriz|right.{0,5}to.{0,5}work|legally.{0,5}(work|allowed|able|authoris|eligible|entitled|permitted)|able.{0,5}to.{0,5}work|eligible.{0,8}(to.{0,5})?work|work.{0,5}eligib|permitted.{0,5}to.{0,5}work', value: 'Yes' },
        // Sponsorship → No: a candidate working remotely from home needs
        // no visa/work sponsorship (user-confirmed). Kept off the "Yes" mapping
        // above so "Will you require sponsorship?" isn't answered "Yes".
        { labelRegex: 'will.{0,8}(require|need).{0,8}(visa|sponsor)|require.{0,8}(visa|sponsor)|need.{0,8}(visa|sponsor)|sponsor.{0,10}(requir|need)|visa.{0,10}(requir|need)|do you (require|need).{0,10}(visa|sponsor)', value: 'No' },
        // Work-authorization STATUS dropdown (e.g. Remote.com: "select the status
        // that allows you to work and live in that country"). For a remote role
        // worked from one's home country the truthful answer is citizen/PR of the
        // country you work from (user-confirmed). "Citizen" uniquely matches.
        { labelRegex: 'status.{0,20}(that |which )?allow.{0,15}(work|live)|select.{0,10}(the |your )?status|work.{0,10}(authoriz|eligibility).{0,10}status|immigration status|residenc[ey] status', value: 'Citizen/Permanent Resident|Citizen|Permanent Resident' },
        // Common yes/no gates seen on Ashby/Greenhouse forms.
        { labelRegex: 'at least 18|18 years (of age|or older)|over 18|are you.{0,8}18\\b|age of majority|legally an adult', value: 'Yes' },
        { labelRegex: 'willing and able|are you (willing|able) to (work|commit|travel|perform|start|join|adhere|comply)', value: 'Yes' },
        // Country of residence — MUST be its own pattern, listed first: the
        // phone widget also renders a bare "Country*" combobox, and a single
        // broad pattern fills only the first DOM match (the phone one), leaving
        // residence empty. Residence options are full country names.
        { labelRegex: 'country.{0,5}of.{0,5}residen|country.{0,8}(you|in which you).{0,12}(reside|located|based|currently live|live)|residence.{0,8}country|country of residence|country.{0,10}(located|based)|where.{0,15}located', value: 'Nigeria' },
        // Bare "Country" (the phone widget's selector; options look like "Country +code")
        { labelRegex: '^\\s*country[\\s*:\\?-]*$|country.{0,5}of.{0,5}(origin|location)|nationality', value: require(require('../paths').profilePath).country || '' },
        // Location / City. Matches "Location", "City", and "Location (City)".
        // Greenhouse renders this as a type-to-search (Google Places) combobox,
        // which the combobox filler now handles via its autocomplete fallback.
        { labelRegex: '^\\s*location\\b|^\\s*city\\b|location.{0,6}\\(?city|^current.{0,5}(city|location)|where (do |are )?you.{0,5}(located|based|live|reside)|home.{0,5}city', value: KNOWN_IDENTITY.city },

        // Cities you're available to work in (multi-select on Greenhouse)
        { labelRegex: 'cities.{0,15}available|available.{0,15}cities|in what cities|preferred.{0,10}cit', value: 'Remote' },
        // Languages
        { labelRegex: 'language(s)?.{0,30}(do you|speak|fluent)|what.{0,10}language|select.{0,10}language', value: 'English' },

        // Money / timing
        { labelRegex: 'salary|compensation|expected.{0,5}(pay|rate|salary)|target.{0,5}(salary|comp)', value: answers.salary_expectation || faq.salary_expectation_usd_yearly },
        { labelRegex: 'notice|earliest.{0,5}(start|available)|when.{0,15}start|availability', value: answers.notice_period || faq.notice_period },

        // Timezone / remote. "What is your time zone?" is frequently a SELECT
        // whose options are offsets like "UTC+1: West Africa, Central Europe";
        // match the offset so the combobox picker lands on the right row. The
        // long overlap sentence stays below for free-text "hours of overlap".
        { labelRegex: 'what.{0,5}is.{0,8}your.{0,5}time.?zone|^\\s*time.?zone[\\s*:\\?-]*$|select.{0,10}time.?zone|your.{0,5}current.{0,5}time.?zone', value: 'UTC+1:' },
        { labelRegex: 'time.?zone|overlap.{0,10}hours|working.{0,10}hours', value: answers.timezone_overlap || faq.timezone_overlap },
        { labelRegex: 'remote.{0,10}work|work.{0,5}remote|fully.{0,5}remote', value: 'Yes' },
        { labelRegex: 'relocate|relocation|willing.{0,10}relocat', value: 'No, I am applying for a remote role' },

        // ─── Auto-proposed baseline patterns (2026-05-19) ─────────────
        // Approved subset from `node propose_patterns.js`. Skipped:
        //   • education/degree (would mask the real LL.B detail)
        //   • overtime (regex too coarse; LLM-context is safer)
        // These cover common ATS questions the bot was defaulting to "N/A".
        { labelRegex: 'require.{0,10}(visa|sponsor)|need.{0,10}(visa|sponsor)|visa.{0,10}status|visa.{0,15}required', value: '' },
        { labelRegex: 'willing.{0,10}to.{0,5}travel|travel.{0,10}required|able.{0,5}to.{0,10}travel', value: 'Yes' },
        { labelRegex: 'essential.{0,10}functions|reasonable.{0,10}accommodation|perform.{0,15}duties.{0,15}(with|without)', value: 'Yes' },
        { labelRegex: 'earliest.{0,15}(start|available)|when.{0,10}(can.{0,5})?(you|able to)\\s*start|start.{0,10}date', value: faq.earliest_start_date },
        { labelRegex: 'preferred.{0,10}(employment|job).{0,10}type|type.{0,10}of.{0,10}employment|employment.{0,10}type', value: 'Full-time' },
        { labelRegex: 'restrictions.{0,15}work.{0,10}hours|commitments.{0,15}full[- ]?time|prevent.{0,15}full[- ]?time', value: 'No' },

        // "What got you interested" / "What excites you" / "What made you" —
        // very common required free-text questions across Lever/Greenhouse/
        // Ashby that don't start with the word "why" and were being missed.
        { labelRegex: '(what.{0,15}got you (interested|excited)|what.{0,10}(interested|excites|attracts|attracted|drew) you|what made you (want to )?(apply|join)|what.{0,10}interest.{0,5}you (about|in))', value: answers.why_this_company || faq.why_this_company || answers.why_this_role },
        // Referrals — required on most ATS; default "No" + a name field that
        // expects "N/A" if blank. The text-input fill catches the "If yes,
        // employee name" follow-up; the leading yes/no gets handled here.
        { labelRegex: 'were you referred|referred by|referral.{0,15}(from|by)|employee.{0,15}refer', value: 'No' },

        // How did you hear / language (Datadog v3 has these as required selects)
        // "How did you hear about us?" is usually a SELECT with fixed options
        // (LinkedIn, Job board, Company website…). "LinkedIn" matches the most
        // common option and is a fine free-text answer too. The longer FAQ
        // sentence never matched a dropdown option, leaving this required field
        // empty and blocking submit on many Greenhouse forms.
        { labelRegex: 'hear.{0,5}about|how.{0,10}(did you )?(find|learn|discover|hear).{0,10}(this|us|role|position|job|about|of)|referral source|^\\s*source\\b', value: 'LinkedIn|Job Board|Job board|Online|Social Media|Website|Company Website|Indeed|Glassdoor|Referral|Search Engine|Google|Other|Friend' },
        { labelRegex: 'language(s)?.{0,10}(do|you|speak|fluent)|what.{0,10}language', value: 'English' },

        // Confirmation / consent (Datadog "I confirm that my submission...",
        // "I understand my application will be processed...") — Greenhouse v3
        // renders these as select dropdowns with options like "I certify",
        // "I confirm", "I understand", "Yes", "I agree". The match-by-include
        // logic in fillSelect will pick whichever option exists.
        // Consent/acknowledgment rows rendered as Yes/No selects (Greenhouse
        // remix "I understand that…"). Answer "Yes" first — these are mandatory
        // acknowledgments. If the options are instead "I certify"/"I agree",
        // "Yes" finds no match and the entry below handles them.
        { labelRegex: 'i understand that|i acknowledge that|i consent to|i agree that|i accept|i authoriz|do you (understand|acknowledge|consent|agree|accept|authoriz)|i confirm that|by (submitting|checking|clicking|applying)|authoriz.{0,15}(background|reference|contact|verify|check)|background.{0,5}check|reference.{0,5}check|terms (and|&) conditions|code of conduct', value: 'Yes|I agree|I acknowledge|Acknowledge|I consent|I understand|I have read|I accept|Accept|I confirm|Confirm|I certify|Certify|Agree|Acknowledged|Confirmed' },
        { labelRegex: '^\\s*i certify|^\\s*i confirm|^\\s*i understand|^\\s*i acknowledge|^\\s*i agree|certify that|confirm that|acknowledge that|agree.{0,15}(terms|process|policy)', value: 'I certify' },
        { labelRegex: 'consent.{0,30}(process|data|use)', value: 'Yes' },

        // Why / accomplishment / strength
        { labelRegex: 'why.{0,40}(company|us|brand|join.{0,5}us)', value: answers.why_this_company || faq.why_this_company },
        { labelRegex: 'why.{0,40}(role|position|opportunity|interested|applying)', value: answers.why_this_role || faq.why_this_role },
        { labelRegex: 'greatest.{0,10}strength|biggest.{0,10}strength', value: answers.greatest_strength || faq.greatest_strength },
        { labelRegex: 'greatest.{0,15}accomplishment|proud.{0,10}of', value: faq.greatest_accomplishment },
        { labelRegex: 'why.{0,5}should.{0,5}we.{0,5}hire|why.{0,15}you|fit.{0,5}for.{0,5}this', value: faq.why_should_we_hire_you },

        // Current role
        { labelRegex: 'current.{0,5}company|present.{0,5}employer|current.{0,5}employer', value: KNOWN_IDENTITY.currentCompany },
        { labelRegex: 'current.{0,5}(title|role|position)', value: KNOWN_IDENTITY.currentTitle },

        // Years of experience
        { labelRegex: 'years.{0,10}(of.{0,5})?(cyber|security|infosec)', value: faq.years_experience_cybersecurity },
        { labelRegex: 'years.{0,10}(of.{0,5})?(pen.?test|offensive|red.?team)', value: faq.years_experience_penetration_testing },
        { labelRegex: 'years.{0,10}(of.{0,5})?(application.?security|appsec)', value: faq.years_experience_application_security },
        { labelRegex: 'years.{0,10}(of.{0,5})?(cloud.?security|aws)', value: faq.years_experience_cloud_security },
        { labelRegex: 'years.{0,10}(of.{0,5})?(python)', value: faq.years_experience_python },
        { labelRegex: 'years.{0,10}(of.{0,5})?(linux)', value: faq.years_experience_linux },
        { labelRegex: 'years.{0,10}(of.{0,5})?(ci.?cd|continuous.{0,5}(integration|delivery))', value: faq.years_experience_ci_cd },
        { labelRegex: 'years.{0,10}(of.{0,5})?(experience|working)|how.{0,5}many.{0,5}years', value: faq.years_experience_cybersecurity },

        // Yes/No general
        { labelRegex: 'currently.{0,15}employed', value: faq.are_you_currently_employed },
        { labelRegex: 'reason.{0,15}leaving|why.{0,15}leaving', value: faq.reason_for_leaving_current_role },
        { labelRegex: 'references.{0,15}available', value: faq.references_available || 'Yes' },
        { labelRegex: 'sign.{0,5}nda|non.?disclosure', value: 'Yes' },
        { labelRegex: 'background.{0,5}check', value: faq.willing_to_undergo_background_check },
        { labelRegex: 'drug.{0,5}(test|screen)', value: '' },
        { labelRegex: 'criminal.{0,5}record|been.{0,5}convicted|convict', value: faq.criminal_record },
        { labelRegex: 'felony|misdemean', value: faq.criminal_record },

        // Demographics — values chosen to match standard EEO option text on
        // Greenhouse v3 / Datadog / common ATS forms. Partial-match in the
        // option-finder picks the closest variant ("I am not a protected
        // veteran" matches "I am not a protected veteran (as defined ...").
        { labelRegex: '\\bpronoun', value: faq.pronouns },
        { labelRegex: '\\bgender\\b|gender.{0,15}identity', value: faq.gender_optional },
        { labelRegex: 'race|ethnic', value: faq.race_ethnicity_optional },
        { labelRegex: 'veteran|protected.{0,5}veteran|military.{0,10}service', value: faq.veteran_status_optional },
        { labelRegex: 'disabilit', value: faq.disability_status_optional },

        // Links
        { labelRegex: 'linkedin', value: faq.linkedin_url },
        { labelRegex: 'portfolio|personal.{0,5}(site|website)', value: faq.portfolio_url },
        { labelRegex: '\\bgithub\\b', value: faq.github_url },
    ].filter(p => p.value);
}

// ─── SUBMIT BUTTON CLICK (shared) ────────────────────────────────────────
async function clickSubmit(page) {
    const selectors = [
        'button[type="submit"]:not([disabled])',
        'input[type="submit"]:not([disabled])',
        'button[data-qa*="submit"]',
        'button[id*="submit"]',
        'button[class*="submit"]',
        '#submit_app',
    ];
    for (const sel of selectors) {
        const el = await page.$(sel);
        if (el) {
            try {
                await page.evaluate(s => {
                    const e = document.querySelector(s);
                    if (e) e.scrollIntoView({ behavior: 'instant', block: 'center' });
                }, sel);
                await randomDelay(300, 700);
                await el.click();
                return sel;
            } catch {}
        }
    }
    // Text-fallback
    const ok = await page.evaluate(() => {
        const btns = [...document.querySelectorAll('button, input[type="submit"], a[role="button"]')];
        const t = btns.find(b => /^(submit|send( application)?|apply|finish|continue)$/i.test(
            (b.value || b.textContent || '').trim()
        ));
        if (t) { t.scrollIntoView({ block: 'center' }); t.click(); return true; }
        return false;
    });
    return ok ? 'text-match' : null;
}

// ─── DETECT SUCCESS / ERROR AFTER SUBMIT ─────────────────────────────────
async function detectOutcome(page) {
    await randomDelay(2500, 4500);
    const url = page.url();
    const text = await page.evaluate(() => (document.body?.innerText || '').slice(0, 4000)).catch(() => '');
    const successRe = /thank you|thanks for( your)? (application|interest)|application (received|submitted|sent|complete)|we (received|got) your|successfully (applied|submitted)|application has been|confirmation/i;
    // Error patterns must be specific to per-field validation errors, not
    // the generic "* indicates a required field" legend that's printed on
    // every Greenhouse / ATS form even before a submit attempt.
    const errorRe = /please (fill|enter|complete|select|provide|correct)|this field is required|\bis required\b|invalid email|invalid phone|incorrect format|please correct/i;
    const success = successRe.test(text) || /confirmation|thank/i.test(url);
    const error = !success && errorRe.test(text);
    return { success, error, url, snippet: text.slice(0, 300) };
}

module.exports = {
    fillBySelector,
    fillByPattern,
    fillByLabelText,
    fillAllByLabel,
    fillFromQA,
    defaultQAPairs,
    tryFillRadioByLabel,
    tryFillComboboxByLabel,
    checkRequiredCheckboxes,
    fillUnansweredRequired,
    fillRemainingRequiredComboboxes,
    clickSubmit,
    detectOutcome,
};
