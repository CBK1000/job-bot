// Greenhouse boards — public per-company API
// Endpoint: https://boards-api.greenhouse.io/v1/boards/{slug}/jobs?content=true
const { http, stripHtml, looksRemote } = require('./_common');
const config = require('../config');

async function fetchCompany(slug) {
    const url = `https://boards-api.greenhouse.io/v1/boards/${slug}/jobs?content=true`;
    const r = await http.get(url);
    if (r.status !== 200 || !r.data || !Array.isArray(r.data.jobs)) return [];
    return r.data.jobs.map(j => {
        const loc = (j.location && j.location.name) || '';
        return {
            source: 'greenhouse',
            external_id: `${slug}:${j.id}`,
            url: j.absolute_url,
            title: j.title || '',
            company: slug,
            location: loc,
            remote: looksRemote(`${loc} ${j.title} ${stripHtml(j.content || '').slice(0, 500)}`),
            description: stripHtml(j.content || ''),
            tags: (j.metadata || []).map(m => m && m.name).filter(Boolean),
            posted_at: j.updated_at || j.first_published || null,
        };
    });
}

async function fetch() {
    const out = [];
    // Run companies in small batches to keep the source well-behaved
    const batchSize = config.http.concurrency || 4;
    const companies = config.greenhouseCompanies.slice();
    while (companies.length) {
        const batch = companies.splice(0, batchSize);
        const results = await Promise.all(batch.map(async (slug) => {
            try { return await fetchCompany(slug); } catch { return []; }
        }));
        for (const jobs of results) out.push(...jobs);
    }
    return out;
}

module.exports = { name: 'greenhouse', fetch };
