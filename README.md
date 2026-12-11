# Job Bot — remote cybersecurity job finder

This project collects remote openings (cybersecurity first, then adjacent engineering, leadership, solutions/support, IT, and risk/compliance/fraud roles at every level), scores them against the candidate profile, tailors a CV and cover letter per job, and submits applications through supported ATS boards. Windows Task Scheduler starts it at 9:00 a.m. and at logon, then re-checks every 30 minutes, so a crashed or interrupted run resumes until the day's work is finished.

## Setup

```bash
cd "<path to the Job Bot folder>"
npm install
```

## Daily use

```bash
npm run ingest       # fetch, score, and save cybersecurity listings
npm run dashboard    # open http://localhost:3737
npm run auto:dry     # inspect the application pipeline without submitting
```

The scheduled task runs `daily.bat`, which runs `node daily_run.js`: rounds of `run_auto.js --limit 40` up to `DAILY_CAP` (120) applications a day, then `run_lowskill.js` for flexible/clerical remote roles. Progress is kept in `logs/daily-state.json`; at most `MAX_APPS_PER_COMPANY` (2) applications go to any one employer. Tunables (`DAILY_CAP`, `ROUND_LIMIT`, `MAX_ROUNDS`, `LOWSKILL_LIMIT`, `MAX_APPS_PER_COMPANY`) can be set in `.env`. Supported ATS submitters can send applications automatically; unsupported or blocked forms are left for manual review.

To install or refresh the schedule, run `install_daily_schedule.bat`. To disable it, remove `JobBotDailyRun` in Windows Task Scheduler.

## Candidate files

| File | Purpose |
| --- | --- |
| `profile.json` | Structured, factual candidate profile used by tailoring and form fillers |
| `faq.json` | Candidate-specific application answers; blank fields require review |
| `CV_TODO.md` / your CV file | Your own CV source (personal, not shared) |
| `config.js` | Cybersecurity role filters, sources, scoring, and boards |

## Matching

A listing must be clearly remote and either contain a cybersecurity target keyword (Security Engineer, Application Security, Penetration Testing, DevSecOps, Incident Response) or have an adjacent-field title listed in `config.adjacentTitleKeywords` (software/backend/platform/DevOps engineering, engineering leadership, solutions/support engineering, IT, product/program management, compliance/risk/fraud/KYC). Supporting terms such as OSCP, PCI DSS, NIST, cloud security, and API security increase its score.

Jobs that are explicitly onsite, unrelated engineering roles, gambling, or adult-content work are excluded.

## Safety

- `.env`, `jobs.db`, generated `output/`, and the Chrome profile contain private data. Keep them local.
- The daily scheduler can submit applications automatically. Review `profile.json`, `faq.json`, and the baseline CV before leaving the task enabled.
- Review dates, employment authorization, salary, and any job-specific question before submitting an application.

## Added 2026-12-10
- `auto_reply.js`: replies to a recruiter's interview/scheduling email within minutes (human senders only, max 8/day, `AUTO_REPLY=0` disables).
- `outreach_digest.js`: builds `outreach/TODAY.html`, a 5-minute daily list of one-click LinkedIn searches and copy-ready messages. Messaging is manual on purpose (LinkedIn bans automation).
- `mailer.js`: shared SMTP sender (works around the DNS timeout nodemailer had here).
- `_yesno.js`, `_edu.js`: Ashby Yes/No buttons and Greenhouse education dropdowns.
