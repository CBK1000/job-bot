// Greenhouse "Employment" / "Education" blocks use react-select dropdowns. The generic fallbacks
// picked junk for them (e.g. Discipline "North American Studies", start year "Within 1 week of
// offer"). This sets them from profile.json, and only touches a dropdown whose label we recognise.
// The profile has no degree discipline, so Discipline gets the neutral "Other" rather than a guess.
// End dates are left alone when the profile has no end date, so none is invented.
const profile = require(require('../paths').profilePath);

function plan() {
    const ed = (profile.education || [])[0] || {};
    const job = (profile.experience || [])[0] || {};
    const [sy, sm] = String(job.start || '2022-01').split('-');
    const months = ['January','February','March','April','May','June','July','August','September','October','November','December'];
    const degree = /bachelor|b\.?sc|b\.?s\b/i.test(ed.degree || '') ? "Bachelor's Degree|Bachelor|B.S.|BS|Bachelors" : (ed.degree || 'Other');
    return [
        { re: /^degree\b/i, prefs: degree },
        { re: /^school\b|university|college/i, prefs: `${(ed.institution || '').split(',')[0]}|Other|Not Applicable` },
        { re: /discipline|field of study|major/i, prefs: 'Other|Not Applicable' },
        { re: /^start date month|start month/i, prefs: months[Number(sm) - 1] || 'January' },
        { re: /^start date year|start year/i, prefs: sy || '2022' },
    ];
}

async function fillEducationAndEmployment(page) {
    const rules = plan();
    const targets = await page.evaluate(() => {
        const norm = s => (s || '').replace(/\s+/g, ' ').replace(/\*/g, '').trim();
        const lblOf = (el) => { let p = el.parentElement; for (let i = 0; i < 6 && p; i++) { const l = p.querySelector('label,legend,[class*="label"]'); if (l && norm(l.textContent)) return norm(l.textContent); p = p.parentElement; } return ''; };
        const out = [];
        [...document.querySelectorAll('[class*="select__control"]')].forEach((c, i) => {
            if (c.offsetParent === null) return;
            c.setAttribute('data-jb-sel', String(i));
            out.push({ i, label: lblOf(c).slice(0, 80) });
        });
        return out;
    }).catch(() => []);
    const done = [];
    for (const t of targets) {
        const rule = rules.find(r => r.re.test(t.label));
        if (!rule) continue;
        try {
            const sel = `[data-jb-sel="${t.i}"]`;
            await page.evaluate((s) => { const c = document.querySelector(s); c.scrollIntoView({ block: 'center' }); const inp = c.querySelector('input'); if (inp) inp.focus(); }, sel);
            await new Promise(r => setTimeout(r, 200));
            await page.keyboard.press('ArrowDown');
            await new Promise(r => setTimeout(r, 500));
            const prefs = rule.prefs.split('|').map(s => s.trim().toLowerCase()).filter(Boolean);
            const picked = await page.evaluate((prefsArg) => {
                const norm = s => (s || '').replace(/\s+/g, ' ').toLowerCase().trim();
                const opts = [...document.querySelectorAll('[role="option"], [class*="select__option"]')].filter(o => o.offsetParent !== null);
                for (const p of prefsArg) {
                    const o = opts.find(o => norm(o.textContent) === p) || opts.find(o => norm(o.textContent).startsWith(p)) || opts.find(o => norm(o.textContent).includes(p));
                    if (o) { o.click(); return o.textContent.trim(); }
                }
                return null;
            }, prefs);
            if (picked) done.push(`${t.label} = ${picked}`); else await page.keyboard.press('Escape').catch(() => {});
        } catch {}
    }
    return { filled: done.length, labels: done };
}

module.exports = { fillEducationAndEmployment };
