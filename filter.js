// filter.js — score and classify a raw job against config
const config = require('./config');
// Self-optimizing layer: a bounded, learned nudge on top of the static score
// based on what actually converts (see learn.js). Returns 0 until the first
// `node learn.js` run, so this is a no-op until there's data to learn from.
const learn = require('./learn');

function toLower(s) { return String(s || '').toLowerCase(); }

// Whole-word / whole-phrase match. A plain substring test made the exclude term
// "intern" fire on "internal", "international" and "internet", which silently
// dropped a large share of legitimate jobs.
const _reCache = new Map();
function hasTerm(haystackLower, term) {
    let re = _reCache.get(term);
    if (!re) {
        const esc = toLower(term).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        re = new RegExp('(^|[^a-z0-9])' + esc + '($|[^a-z0-9])');
        _reCache.set(term, re);
    }
    return re.test(haystackLower);
}

// ─── REMOTE DETECTION ──────────────────────────────────────────────────
// A job is considered remote if ANY of:
//   1. Source explicitly flagged it (RemoteOK / Remotive / WWR)
//   2. Location field contains a remote keyword
//   3. Title or first chunk of description contains a clear remote phrase
// Jobs whose location lists only specific on-site cities are rejected.
const REMOTE_RE = /\b(remote|worldwide|anywhere|global|distributed|work from home|wfh)\b/i;
const ONSITE_CITIES_RE = /^(austin|san francisco|seattle|new york|nyc|london|berlin|paris|amsterdam|toronto|boston|chicago|los angeles|denver|atlanta|dublin|singapore|tokyo|sydney|mumbai|bangalore|bengaluru|san jose|palo alto|hybrid)/i;
const HARD_ONSITE_RE = /\b(on-?site only|must be located in|must reside in|relocation required|hybrid in office)\b/i;

// Detect US-only remote jobs (e.g. "Remote - USA", "Remote, United States")
const US_ONLY_RE = /\bremote[\s\-,]+(usa|us|united states|u\.s\.)\b/i;
const US_LOCATION_RE = /\b(usa|united states|u\.s\.|u\.s\.a)\b/i;

function isRemote(job) {
    if (job.remote) return true;
    const loc = String(job.location || '').trim();
    const title = String(job.title || '');
    const descHead = String(job.description || '').slice(0, 600);

    // Hard on-site signals in description
    if (HARD_ONSITE_RE.test(descHead)) return false;

    // Location-based checks
    if (loc) {
        if (REMOTE_RE.test(loc)) return true;
        // Location lists only specific cities? Not remote.
        if (ONSITE_CITIES_RE.test(loc)) return false;
    }

    // Fallback: check title + description head
    if (REMOTE_RE.test(title)) return true;
    if (REMOTE_RE.test(descHead)) return true;

    // If we had a location and it didn't look remote, reject
    if (loc && loc.length > 0) return false;

    // No location at all → assume remote (common for WWR/RemoteOK style feeds)
    return true;
}

function isUSOnly(job) {
    const loc = String(job.location || '');
    const descHead = String(job.description || '').slice(0, 600);
    if (US_ONLY_RE.test(loc)) return true;
    // "Remote" + US in location without worldwide signal
    if (/remote/i.test(loc) && US_LOCATION_RE.test(loc) && !/worldwide|global|anywhere/i.test(loc)) {
        return true;
    }
    // Explicit US-only language
    if (/\b(us citizens?|us residents?|must be (eligible to work in|authorized to work in) the us|work authorization in the u)/i.test(descHead)) {
        return true;
    }
    return false;
}

// ─── SCORING ───────────────────────────────────────────────────────────
function scoreJob(job) {
    const haystack = toLower(`${job.title} ${job.company} ${job.location} ${job.description} ${(job.tags || []).join(' ')}`);

    const matched = new Set();
    let score = 0;
    let mustMatches = 0;

    // Hard remote requirement
    const remote = isRemote(job);
    if (config.remoteRequired && !remote) {
        return { score: -999, matched_terms: ['!not-remote'], passes: false, remote: false };
    }

    // MUST keywords
    for (const k of config.mustKeywords) {
        if (haystack.includes(toLower(k))) {
            score += config.scoring.mustMatch;
            matched.add(k);
            mustMatches++;
        }
    }

    // NICE keywords
    for (const k of config.niceKeywords) {
        if (haystack.includes(toLower(k))) {
            score += config.scoring.niceMatch;
            matched.add(k);
        }
    }

    // ADJACENT-FIELD titles: count as a target signal (lower weight than a core
    // security match), matched against the title only.
    const titleLower = toLower(job.title);
    for (const k of (config.adjacentTitleKeywords || [])) {
        if (hasTerm(titleLower, k)) {
            score += (config.scoring.adjacentMatch || 6);
            matched.add(k);
            mustMatches++;
            break; // one adjacent title hit is enough; avoid stacking near-synonyms
        }
    }

    // EXCLUDE keywords — each one massively drops the score
    for (const k of config.excludeKeywords) {
        if (hasTerm(haystack, k)) {
            score += config.scoring.excludeMatch;
            matched.add(`!${k}`);
        }
    }

    // Remote signal bonus (already know it's remote at this point)
    score += config.scoring.remotePositive;
    matched.add('remote');

    // Friendly region bonus
    for (const k of config.friendlyRegions) {
        if (haystack.includes(toLower(k))) { score += config.scoring.friendlyRegion; matched.add(k); break; }
    }

    // Seniority in title
    if (/\b(senior|sr\.|staff|principal|lead)\b/i.test(job.title || '')) {
        score += config.scoring.seniorInTitle;
    }

    // US-only penalty (soft deprioritization, not rejection)
    if (isUSOnly(job)) {
        score += (config.usOnlyPenalty || -30);
        matched.add('us-only');
    }

    const hardExclude = [...matched].some(m => String(m).startsWith('!'));
    // pass/fail is decided on the STATIC score only — the learned layer is a
    // re-ranking nudge, never a veto (and never rescues an excluded job).
    const passes = !hardExclude
        && score >= 0
        && (!config.requireMustMatch || mustMatches > 0);

    // Learned adjustment: apply only to passing jobs, tag it into matched_terms
    // (~learn:+N) so any ranking change is explainable. Never throws.
    if (passes) {
        try {
            const bonus = learn.scoreBonus({ title: job.title, source: job.source, matched_terms: [...matched] });
            if (bonus) { score += bonus; matched.add(`~learn:${bonus > 0 ? '+' : ''}${bonus}`); }
        } catch { /* learned layer is best-effort */ }
    }

    return {
        score,
        matched_terms: [...matched],
        passes,
        remote: true,
    };
}

module.exports = { scoreJob, isRemote, isUSOnly };
