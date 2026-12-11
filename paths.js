// paths.js: where this copy of the bot keeps its per-person data.
//
// Default (no JOBBOT_PROFILE): everything lives in this folder, exactly as before.
// JOBBOT_PROFILE=<name>: that person's data lives in profiles/<name>/
//   profile.json  their CV facts (required)
//   faq.json      their standard answers
//   .env          their own SMTP/IMAP (email for alerts and replies) and optional keys
//   jobs.db, output/, logs/, reports/, outreach/, .chrome-profile/ are created there.
// API keys in the root .env are shared by every profile unless the profile .env overrides them.
//
// Load order matters: every entry point requires this file before dotenv, so the profile .env wins.
const path = require('path');
const fs = require('fs');

const ROOT = __dirname;
const NAME = String(process.env.JOBBOT_PROFILE || '').trim();
if (NAME && !/^[A-Za-z0-9_-]+$/.test(NAME)) throw new Error('JOBBOT_PROFILE may only contain letters, digits, - and _');

const DATA = NAME ? path.join(ROOT, 'profiles', NAME) : ROOT;
if (NAME && !fs.existsSync(path.join(DATA, 'profile.json'))) {
    throw new Error(`Profile "${NAME}" not found. Create profiles/${NAME}/profile.json (see profile.example.json), or run: node new_profile.js ${NAME}`);
}
if (NAME) require('dotenv').config({ path: path.join(DATA, '.env'), override: true });

const p = (...parts) => path.join(DATA, ...parts);
module.exports = {
    ROOT, DATA, NAME,
    p,
    profilePath: p('profile.json'),
    faqPath: p('faq.json'),
    dbPath: p('jobs.db'),
};
