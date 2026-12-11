// Yes/No toggle-button questions (Ashby renders these as two <button>s, not radios/selects, so the
// input-based fillers never see them and the form fails with "Missing entry for required field").
// Answers follow the same truthful policy as the rest of the bot: the candidate is a
// remote contractor who needs no sponsorship, cannot attend an office, has no criminal record and no
// government ties. Anything unrecognised is left alone for the LLM pass or manual review.

function decide(q) {
    const s = (q || '').toLowerCase();
    // "No" answers (checked first, they are the specific ones)
    if (/sponsor|visa|work permit|immigration/.test(s) && /(require|need|will you|do you)/.test(s)) return 'No';
    if (/criminal|felony|convict|misdemeanor|terminated for|non-?compete|restrictive covenant/.test(s)) return 'No';
    if (/government (official|employee)|public official|relative.{0,40}(government|official|employee)|currently employed by|(previously|ever) (been )?(employed|worked|employed by)|ever (been )?(employed|worked)|former employee|worked (for|at) .{0,30}before/.test(s)) return 'No';
    if (/(work|working).{0,40}(from|in).{0,25}(office|on-?site)|commit.{0,30}office|in-?person|on-?site|anchor days|hybrid|commute|relocat/.test(s)) return 'No';
    // "Yes" answers
    if (/(18|eighteen) years|over the age|at least 18|legal age/.test(s)) return 'Yes';
    if (/authori[sz]ed to work|legally (able|eligible|permitted)|eligible to work|right to work/.test(s)) return 'Yes';
    if (/(agree|consent|acknowledge|confirm|certify|understand)/.test(s)) return 'Yes';
    if (/willing|able to|available|comfortable|open to/.test(s)) return 'Yes';
    return null;
}

async function fillYesNoButtons(page) {
    const found = await page.evaluate(() => {
        const out = [];
        const norm = (t) => (t || '').replace(/\s+/g, ' ').trim();
        const yesBtns = [...document.querySelectorAll('button')].filter(b => /^yes$/i.test(norm(b.textContent)) && b.offsetParent !== null);
        let i = 0;
        for (const yes of yesBtns) {
            const group = yes.parentElement;
            if (!group) continue;
            const no = [...group.querySelectorAll('button')].find(b => /^no$/i.test(norm(b.textContent)));
            if (!no) continue;
            const pressed = (b) => b.getAttribute('aria-pressed') === 'true' || /\b(active|selected|checked)\b/i.test(b.className || '');
            if (pressed(yes) || pressed(no)) continue;
            let c = group.parentElement, q = '';
            for (let d = 0; d < 4 && c; d++, c = c.parentElement) {
                const t = norm(c.innerText || '').replace(/\byes\b\s*\bno\b/i, '').trim();
                if (t.length > 8) { q = t.slice(0, 400); break; }
            }
            yes.setAttribute('data-jb-yn', 'y' + i); no.setAttribute('data-jb-yn', 'n' + i);
            out.push({ i, q });
            i++;
        }
        return out;
    });
    const labels = [];
    for (const f of found) {
        const choice = decide(f.q);
        if (!choice) continue;
        const sel = `[data-jb-yn="${choice === 'Yes' ? 'y' : 'n'}${f.i}"]`;
        try { await page.click(sel); labels.push(`${choice}: ${f.q.slice(0, 70)}`); } catch {}
    }
    return { asked: found.length, filled: labels.length, labels };
}

module.exports = { fillYesNoButtons, decide };
