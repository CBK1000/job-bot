// Ashby boards — public per-company API
// Endpoint: https://api.ashbyhq.com/posting-api/job-board/{slug}?includeCompensation=true
const { http, stripHtml, looksRemote } = require('./_common');
const config = require('../config');

async function fetchCompany(slug) {
    const url = `https://api.ashbyhq.com/posting-api/job-board/${slug}?includeCompensation=true`;
    const r = await http.get(url);
    if (r.status !== 200 || !r.data || !Array.isArray(r.data.jobs)) return [];
    return r.data.jobs
        .filter(j => j && j.isListed !== false)
        .map(j => {
            const loc = j.location || (Array.isArray(j.secondaryLocations) ? j.secondaryLocations.map(s => s.location).filter(Boolean).join(', ') : '') || '';
            const desc = stripHtml(j.descriptionHtml || j.descriptionPlain || '');
            const remote = j.isRemote === true || (j.workplaceType || '').toLowerCase() === 'remote' || looksRemote(`${loc} ${j.title} ${desc.slice(0, 500)}`);
            return {
                source: 'ashby',
                external_id: `${slug}:${j.id}`,
                url: j.jobUrl || j.applyUrl,
                title: j.title || '',
                company: slug,
                location: loc,
                remote,
                description: desc,
                tags: [j.department, j.team, j.employmentType].filter(Boolean),
                posted_at: j.publishedAt || null,
            };
        });
}

async function fetch() {
    const out = [];
    const batchSize = config.http.concurrency || 4;
    const companies = (config.ashbyCompanies || []).slice();
    while (companies.length) {
        const batch = companies.splice(0, batchSize);
        const results = await Promise.all(batch.map(async (slug) => {
            try { return await fetchCompany(slug); } catch { return []; }
        }));
        for (const jobs of results) out.push(...jobs);
    }
    return out;
}

module.exports = { name: 'ashby', fetch };
