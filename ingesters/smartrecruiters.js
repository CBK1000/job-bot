// SmartRecruiters boards — public per-company API
// Endpoint: https://api.smartrecruiters.com/v1/companies/{slug}/postings?limit=100&offset=N
// Listing returns shallow records (no description). We fetch description per job
// only if its title clearly matches our keywords, to avoid an N+1 storm.
const { http, stripHtml, looksRemote } = require('./_common');
const config = require('../config');

const PAGE_LIMIT = 100;
const MAX_PER_COMPANY = 500;     // hard cap per company per ingest run
const FETCH_DESC_MAX = 30;        // cap detail fetches per company per run

function buildUrl(slug, offset) {
    return `https://api.smartrecruiters.com/v1/companies/${slug}/postings?limit=${PAGE_LIMIT}&offset=${offset}`;
}

async function fetchDetail(slug, postingId) {
    try {
        const r = await http.get(`https://api.smartrecruiters.com/v1/companies/${slug}/postings/${postingId}`);
        if (r.status !== 200 || !r.data) return '';
        const sec = r.data.jobAd?.sections || {};
        const parts = [
            sec.companyDescription?.text,
            sec.jobDescription?.text,
            sec.qualifications?.text,
            sec.additionalInformation?.text,
        ].filter(Boolean).join(' ');
        return stripHtml(parts);
    } catch { return ''; }
}

function titleLooksRelevant(title) {
    if (!title) return false;
    const t = title.toLowerCase();
    const must = (config.mustKeywords || []).some(k => t.includes(String(k).toLowerCase()));
    return must;
}

async function fetchCompany(slug) {
    let offset = 0;
    let total = Infinity;
    const collected = [];
    while (offset < total && collected.length < MAX_PER_COMPANY) {
        const r = await http.get(buildUrl(slug, offset));
        if (r.status !== 200 || !r.data || !Array.isArray(r.data.content)) break;
        total = Number.isFinite(r.data.totalFound) ? r.data.totalFound : r.data.content.length;
        collected.push(...r.data.content);
        if (r.data.content.length < PAGE_LIMIT) break;
        offset += PAGE_LIMIT;
    }

    // Pre-filter by title to limit detail fetches
    const candidates = collected.filter(p => titleLooksRelevant(p.name));
    const detailLimit = Math.min(candidates.length, FETCH_DESC_MAX);
    const detailMap = new Map();
    for (let i = 0; i < detailLimit; i++) {
        const p = candidates[i];
        // eslint-disable-next-line no-await-in-loop
        const d = await fetchDetail(slug, p.id);
        if (d) detailMap.set(p.id, d);
    }

    return collected.map(p => {
        const loc = p.location?.fullLocation || [p.location?.city, p.location?.region, p.location?.country].filter(Boolean).join(', ') || '';
        const remoteFlag = p.location?.remote === true;
        const desc = detailMap.get(p.id) || '';
        const remote = remoteFlag || looksRemote(`${loc} ${p.name} ${desc.slice(0, 500)}`);
        const companyId = p.company?.identifier || slug;
        return {
            source: 'smartrecruiters',
            external_id: `${slug}:${p.id}`,
            url: `https://jobs.smartrecruiters.com/${companyId}/${p.id}`,
            title: p.name || '',
            company: companyId,
            location: loc,
            remote,
            description: desc,
            tags: [p.department?.label, p.function?.label, p.typeOfEmployment?.label, p.experienceLevel?.label].filter(Boolean),
            posted_at: p.releasedDate || null,
        };
    });
}

async function fetch() {
    const out = [];
    const batchSize = config.http.concurrency || 4;
    const companies = (config.smartrecruitersCompanies || []).slice();
    while (companies.length) {
        const batch = companies.splice(0, batchSize);
        const results = await Promise.all(batch.map(async (slug) => {
            try { return await fetchCompany(slug); } catch { return []; }
        }));
        for (const jobs of results) out.push(...jobs);
    }
    return out;
}

module.exports = { name: 'smartrecruiters', fetch };
