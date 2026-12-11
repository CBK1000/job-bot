// Verify a single submission by hooking browser.newPage so we see every
// POST request the submitter fires. Run with a fresh job ID that has
// tailored output on disk.
require('dotenv').config();
const { getBrowser, closeBrowser } = require('./submitters/_browser');
const greenhouse = require('./submitters/greenhouse');
const lever = require('./submitters/lever');
const ashby = require('./submitters/ashby');
const workable = require('./submitters/workable');
const recruitee = require('./submitters/recruitee');
const generic = require('./submitters/generic');
const { loadOutputs } = require('./tailor');
const {DatabaseSync} = require('node:sqlite');

(async () => {
    const targetId = parseInt(process.argv[2] || '0', 10);
    if (!targetId) {
        console.error('Usage: node verify_submission.js <jobId>');
        process.exit(1);
    }
    const db = new DatabaseSync(require('./paths').dbPath);
    const job = db.prepare("SELECT * FROM jobs WHERE id = ?").get(targetId);
    if (!job) { console.error('No job', targetId); process.exit(1); }
    const tailored = loadOutputs(job.id);
    if (!tailored || !tailored.cv) { console.error('No tailored output for', targetId); process.exit(1); }

    const browser = await getBrowser();
    // Hook newPage so we attach a listener to every page the submitter creates.
    const responses = [];
    const origNewPage = browser.newPage.bind(browser);
    browser.newPage = async () => {
        const page = await origNewPage();
        page.on('response', async (resp) => {
            const req = resp.request();
            const method = req.method();
            const url = resp.url();
            if (method !== 'POST') return;
            if (!/application|apply|candidate|submit|jobs|posting|formData/i.test(url)) return;
            let body = '';
            try { body = (await resp.text()).slice(0, 1500); } catch {}
            // Also capture the request payload (form-data field names)
            let reqBody = '';
            try {
                const post = req.postData();
                if (post) reqBody = String(post).slice(0, 1500);
            } catch {}
            responses.push({ url, status: resp.status(), body, reqBody });
        });
        return page;
    };

    const submitters = [greenhouse, lever, ashby, workable, recruitee, generic];
    const subNames = ['greenhouse','lever','ashby','workable','recruitee','generic'];
    let chosen = -1;
    for (let i = 0; i < submitters.length; i++) {
        if (submitters[i].canSubmit(job)) { chosen = i; break; }
    }
    if (chosen < 0) { console.error('No matching submitter'); process.exit(1); }
    console.log('Using submitter:', subNames[chosen], 'for', job.url);

    let result, err;
    try { result = await submitters[chosen].submit(job, tailored); }
    catch (e) { err = e; }

    console.log('\nResult:', result || (err && err.message));
    console.log('\nPOST responses captured during submit:');
    if (responses.length === 0) console.log('  (none — no application POST hit the network)');
    for (const r of responses) {
        console.log('  ['+r.status+']', r.url);
        if (r.reqBody) console.log('    REQUEST POST DATA:', r.reqBody.slice(0, 800).replace(/\s+/g, ' '));
        console.log('    RESPONSE:', r.body.slice(0, 400).replace(/\s+/g, ' '));
    }

    await new Promise(r => setTimeout(r, 1000));
    await closeBrowser();
})();
