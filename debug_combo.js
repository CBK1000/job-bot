const { getBrowser, closeBrowser, randomDelay } = require('./submitters/_browser');

(async () => {
    const browser = await getBrowser();
    const page = await browser.newPage();
    await page.goto('https://job-boards.greenhouse.io/embed/job_app?for=datadog&token=7834547', { waitUntil: 'networkidle2', timeout: 45000 });
    await new Promise(r => setTimeout(r, 3000));

    // Find all containers and check which match "gender"
    const found = await page.evaluate(() => {
        const re = /\bgender\b/i;
        const sels = [
            '.field', '.form-group', '.question', '.application-question',
            '[class*="question"]', '[class*="field"]', '[class*="select__container"]',
            'fieldset',
        ];
        const results = [];
        for (const sel of sels) {
            const matches = [...document.querySelectorAll(sel)];
            for (const c of matches) {
                const txt = (c.textContent || '').replace(/\s+/g, ' ').trim();
                if (re.test(txt)) {
                    // Find combobox candidates inside
                    const candidates = [...c.querySelectorAll('input[role="combobox"], [role="combobox"], [aria-haspopup], div[class*="select__control"]')];
                    results.push({
                        sel,
                        cls: (c.className || '').toString().slice(0, 60),
                        textPreview: txt.slice(0, 60),
                        candidates: candidates.length,
                    });
                    break; // one per selector
                }
            }
        }
        return results;
    });
    console.log('Containers matching "gender":');
    for (const r of found) console.log(' ', JSON.stringify(r));

    await closeBrowser();
})();
