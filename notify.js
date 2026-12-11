// notify.js — alerts that reach you without opening a terminal.
//   * Windows toast (shows up in the notification centre)
//   * Email to ALERT_EMAIL_TO (defaults to SMTP_USER) when SMTP_* is configured
//   * Always appended to logs/alerts.log
// Never throws: an alert failure must not break the pipeline.
//   node notify.js --test
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const ALERT_LOG = require('./paths').p('logs', 'alerts.log');

function toast(title, body) {
    if (process.platform !== 'win32') return Promise.resolve();
    const ps = [
        "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null",
        "$x = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)",
        "$n = $x.GetElementsByTagName('text')",
        "$n.Item(0).AppendChild($x.CreateTextNode($env:JB_TITLE)) > $null",
        "$n.Item(1).AppendChild($x.CreateTextNode($env:JB_BODY)) > $null",
        "$app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'",
        "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show([Windows.UI.Notifications.ToastNotification]::new($x))",
    ].join('; ');
    return new Promise(resolve => {
        execFile('powershell.exe', ['-NoProfile', '-Command', ps],
            { env: { ...process.env, JB_TITLE: String(title).slice(0, 80), JB_BODY: String(body).slice(0, 200) }, timeout: 15000, windowsHide: true },
            () => resolve());
    });
}

async function email(title, body) {
    try {
        const mailer = require('./mailer');
        if (!mailer.configured()) return;
        await mailer.sendMail({ to: process.env.ALERT_EMAIL_TO || process.env.SMTP_USER, subject: `[Job Bot] ${title}`, text: body });
    } catch (e) { log(`email alert failed: ${String(e.message).slice(0, 100)}`); }
}

function log(line) {
    try { fs.mkdirSync(path.dirname(ALERT_LOG), { recursive: true }); fs.appendFileSync(ALERT_LOG, `[${new Date().toISOString()}] ${line}\n`); } catch {}
}

async function notify(title, body = '') {
    try {
        log(`${title} :: ${String(body).replace(/\s+/g, ' ').slice(0, 300)}`);
        await Promise.all([toast(title, body), email(title, body)]);
    } catch (e) { log('notify error ' + e.message); }
}

module.exports = { notify };

if (require.main === module && process.argv.includes('--test')) {
    notify('Job Bot test alert', 'If you can read this, alerts work.').then(() => { console.log('sent (check toast + email + logs/alerts.log)'); });
}
