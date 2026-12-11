// Shared manual-submit-kit writer.
// When a submitter has done all the work it can but the form still fails
// validation, write a paste-ready text kit so the user can complete the
// application manually in ~30 seconds. Throwing `err.manualReview = true`
// makes run_auto.js mark the job `manual_review` instead of `submit_failed`.
const path = require('path');
const fs = require('fs');
const profile = require(require('../paths').profilePath);
const faq = require(require('../paths').faqPath);
const { currentRole, yearsExperience } = require('../candidate');

function writeManualSubmitKit(job, tailored, applyUrl, blockReason) {
    const dir = path.resolve(require('../paths').p('output'), String(job.id));
    fs.mkdirSync(dir, { recursive: true });
    const kitPath = path.join(dir, 'manual_submit.txt');
    const a = (tailored && tailored.answers) || {};
    const current = currentRole(profile);

    const lines = [
        '═══════════════════════════════════════════════════════════════════',
        `  MANUAL SUBMIT KIT — apply this one yourself`,
        `  Reason: ${blockReason}`,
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
        `Why this company:        ${a.why_this_company || faq.why_this_company || '(not generated)'}`,
        '',
        `Why this role:           ${a.why_this_role || faq.why_this_role || '(not generated)'}`,
        '',
        `Greatest strength:       ${a.greatest_strength || faq.greatest_strength}`,
        '',
        `Salary expectation:      ${a.salary_expectation || faq.salary_expectation_usd_yearly}`,
        `Notice period:           ${a.notice_period || faq.notice_period}`,
        `Work authorization:      ${a.work_authorization || faq.work_authorization}`,
        `Timezone overlap:        ${a.timezone_overlap || faq.timezone_overlap}`,
        `How did you hear:        ${a.how_did_you_hear_about_us || faq.how_did_you_hear_about_us}`,
        '',
        '─── COVER LETTER (paste into "additional info" / cover textarea) ──',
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

// Throw this from a submitter to mark the job manual_review (not failed).
function manualReviewError(job, tailored, applyUrl, reason) {
    const kitPath = writeManualSubmitKit(job, tailored, applyUrl, reason);
    const err = new Error(`Manual review (${reason}). Apply manually: ${applyUrl}`);
    err.manualReview = true;
    err.manualKitPath = kitPath;
    err.applyUrl = applyUrl;
    return err;
}

module.exports = { writeManualSubmitKit, manualReviewError };
