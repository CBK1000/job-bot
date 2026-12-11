// One-off diagnostic: load datadog form, dump every input + label + every
// text node containing the word "required". Helps figure out which field is
// triggering the validation error.
const { getBrowser, closeBrowser } = require('./submitters/_browser');

(async () => {
    const browser = await getBrowser();
    const page = await browser.newPage();
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36');
    await page.goto('https://boards.greenhouse.io/embed/job_app?for=datadog&token=7834547', { waitUntil: 'networkidle2', timeout: 60000 });
    await new Promise(r => setTimeout(r, 3000));

    const dump = await page.evaluate(() => {
        const inputs = [...document.querySelectorAll('input:not([type="hidden"]):not([type="submit"]):not([type="button"]), textarea, select')];
        const out = inputs.map((el, i) => {
            const lbl = el.labels && el.labels[0] ? el.labels[0].textContent : '';
            let cursor = el.parentElement;
            let containerLabel = '';
            for (let j = 0; j < 6 && cursor; j++) {
                if (cursor.matches && cursor.matches('.field, .form-group, .question, .application-question, [class*="question"], [class*="field"]')) {
                    const l = cursor.querySelector('label, legend');
                    if (l) { containerLabel = l.textContent.trim().slice(0, 60); break; }
                }
                cursor = cursor.parentElement;
            }
            return {
                i, tag: el.tagName.toLowerCase(), type: el.type || '', name: el.name || '',
                id: el.id || '', ariaLabel: el.getAttribute('aria-label') || '',
                placeholder: el.placeholder || '',
                label: (lbl || '').trim().slice(0, 60),
                containerLabel,
                visible: el.offsetParent !== null,
                required: el.required || el.hasAttribute('required') || el.getAttribute('aria-required') === 'true',
            };
        });
        // Also grab any text node containing "required"
        const text = document.body.innerText || '';
        const requiredMatches = [];
        const re = /[^.\n]*required[^.\n]*/gi;
        let m;
        while ((m = re.exec(text)) !== null && requiredMatches.length < 30) {
            requiredMatches.push(m[0].trim().slice(0, 150));
        }
        return { inputs: out, requiredMatches };
    });

    require('fs').writeFileSync('debug_datadog_dump.json', JSON.stringify(dump, null, 2));
    console.log('Wrote debug_datadog_dump.json');
    console.log('\nText containing "required":');
    for (const m of dump.requiredMatches) console.log('  ' + m);
    await closeBrowser();
})();
