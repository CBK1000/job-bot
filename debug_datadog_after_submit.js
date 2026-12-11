// Fire one greenhouse submit pass, then dump the page text AFTER the
// validation runs so we can see what error indicators are actually showing.
const { getBrowser, closeBrowser } = require('./submitters/_browser');
const greenhouse = require('./submitters/greenhouse');
const { loadOutputs } = require('./tailor');

(async () => {
    try {
        const job = {
            id: 12784,
            external_id: 'datadog:7834547',
            url: 'https://careers.datadoghq.com/detail/7834547/?gh_jid=7834547',
            company: 'datadog',
            title: 'Technical Account Manager 2 - NYC',
            source: 'greenhouse',
        };
        const tailored = loadOutputs(job.id);
        await greenhouse.submit(job, tailored).catch(e => {
            console.log('Submit threw (expected if validation fails):');
            console.log(e.message);
        });
    } finally {
        // give a moment for the page to render errors
        await new Promise(r => setTimeout(r, 1500));
        // Re-open the last page state — we can't because submit closes the page.
        // So we re-run a shorter version below that keeps the page open.
        await closeBrowser();
    }

    // Round 2: open the form fresh, click submit immediately so the empty-form
    // validation fires, and capture text.
    const browser = await getBrowser();
    const page = await browser.newPage();
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36');
    await page.goto('https://boards.greenhouse.io/embed/job_app?for=datadog&token=7834547', { waitUntil: 'networkidle2', timeout: 60000 });
    await new Promise(r => setTimeout(r, 2000));
    // Click submit on empty form to see what required-field messages appear
    await page.evaluate(() => {
        const b = document.querySelector('button[type="submit"], input[type="submit"]');
        if (b) b.click();
    });
    await new Promise(r => setTimeout(r, 3500));
    const text = await page.evaluate(() => document.body.innerText || '');
    require('fs').writeFileSync('debug_datadog_after_submit_text.txt', text);
    console.log('\nWrote debug_datadog_after_submit_text.txt (length=' + text.length + ')');
    // Pull every line containing "required" or "fill" or "invalid"
    const lines = text.split('\n').map(l => l.trim()).filter(l => /required|please fill|invalid|please enter|please select|missing/i.test(l));
    console.log('\nLines containing error keywords:');
    for (const l of lines) console.log('  ' + l);
    await closeBrowser();
})();
