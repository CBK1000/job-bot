// Render the tailored HTML CV / cover-letter into PDFs that ATS upload
// fields will actually accept. Lever, Greenhouse, Ashby, Workable,
// Recruitee and SmartRecruiters all reject .html as a resume — Lever in
// particular fires a misleading "exceeds 100MB" error when it's actually
// just a wrong-file-type rejection.
//
// Renders lazily: if cv.pdf already exists for a job, returns its path
// without re-rendering. The render uses the shared puppeteer browser so
// we don't pay a launch cost.
const path = require('path');
const fs = require('fs');
const { getBrowser } = require('./_browser');

async function htmlToPdf(htmlPath, pdfPath) {
    const browser = await getBrowser();
    const page = await browser.newPage();
    try {
        const fileUrl = 'file:///' + path.resolve(htmlPath).replace(/\\/g, '/');
        // 'networkidle0' would hang on local files with no network; load
        // is enough for a static HTML CV with inline styles.
        await page.goto(fileUrl, { waitUntil: 'load', timeout: 15000 });
        await page.pdf({
            path: pdfPath,
            format: 'Letter',
            printBackground: true,
            margin: { top: '0.5in', right: '0.5in', bottom: '0.5in', left: '0.5in' },
        });
    } finally {
        await page.close().catch(() => {});
    }
}

// Returns an absolute path to a PDF resume for this job, rendering it
// from cv.html on first call. Returns null if no source HTML exists.
async function ensureCvPdf(jobId) {
    const dir = path.resolve(require('../paths').p('output'), String(jobId));
    const pdfPath = path.join(dir, 'cv.pdf');
    const htmlPath = path.join(dir, 'cv.html');
    if (fs.existsSync(pdfPath)) return pdfPath;
    if (!fs.existsSync(htmlPath)) return null;
    console.log(`[resume] Rendering cv.pdf for job ${jobId}...`);
    await htmlToPdf(htmlPath, pdfPath);
    return pdfPath;
}

// Same for cover letter — some sites accept it as a file upload.
async function ensureCoverLetterPdf(jobId) {
    const dir = path.resolve(require('../paths').p('output'), String(jobId));
    const pdfPath = path.join(dir, 'cover_letter.pdf');
    const htmlPath = path.join(dir, 'cover_letter.html');
    if (fs.existsSync(pdfPath)) return pdfPath;
    if (!fs.existsSync(htmlPath)) return null;
    await htmlToPdf(htmlPath, pdfPath);
    return pdfPath;
}

module.exports = { ensureCvPdf, ensureCoverLetterPdf };
