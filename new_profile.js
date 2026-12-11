// new_profile.js: create a separate, fully independent copy of the bot for one more person.
//   node new_profile.js <name>
// Creates profiles/<name>/ with a blank profile.json and faq.json (fill both in with that person's
// own facts) and a .env template for their own email. Nothing is shared with other profiles except
// the API keys in the root .env. Then run the bot for them with:
//   set JOBBOT_PROFILE=<name>   (Windows cmd)   or   $env:JOBBOT_PROFILE="<name>"  (PowerShell)
// and the usual commands, e.g. node run_auto.js --limit 10
const fs = require('fs');
const path = require('path');

const name = process.argv[2];
if (!name || !/^[A-Za-z0-9_-]+$/.test(name)) { console.error('Usage: node new_profile.js <name>   (letters, digits, - and _ only)'); process.exit(1); }
const dir = path.join(__dirname, 'profiles', name);
if (fs.existsSync(path.join(dir, 'profile.json'))) { console.error(`profiles/${name}/profile.json already exists; not overwriting.`); process.exit(1); }

fs.mkdirSync(dir, { recursive: true });
fs.copyFileSync(path.join(__dirname, 'profile.example.json'), path.join(dir, 'profile.json'));
const faq = {
    _instructions: 'Replace each answer with this person\'s own, confirmed answer. Leave a field blank when it is unknown; the bot must not invent it.',
};
for (const k of ['why_this_role', 'why_this_company', 'salary_expectation_usd_yearly', 'salary_expectation_contract_daily_usd', 'work_authorization', 'location', 'notice_period', 'availability']) faq[k] = '';
fs.writeFileSync(path.join(dir, 'faq.json'), JSON.stringify(faq, null, 2) + '\n');
fs.writeFileSync(path.join(dir, '.env'), [
    '# Identity and email for THIS profile only. Keys (Gemini, NVIDIA, ...) come from the root .env.',
    'SMTP_HOST=smtp.gmail.com',
    'SMTP_PORT=465',
    'SMTP_USER=',
    'SMTP_PASS=',
    'SMTP_FROM=',
    'ALERT_EMAIL_TO=',
    'IMAP_USER=',
    'IMAP_PASS=',
    '',
].join('\n'));
console.log(`Created profiles/${name}/ with profile.json, faq.json and .env.`);
console.log(`Next: edit profiles/${name}/profile.json and faq.json with that person's own facts,`);
console.log(`fill in their email in profiles/${name}/.env (an app password, not their normal password),`);
console.log(`then run the bot for them with JOBBOT_PROFILE=${name}.`);
