// Lever boards — public per-company API
// Endpoint: https://api.lever.co/v0/postings/{slug}?mode=json
const { http, stripHtml, looksRemote } = require('./_common');
const config = require('../config');

async function fetchCompany(slug) {
    const url = `https://api.lever.co/v0/postings/${slug}?mode=json`;
    const r = await http.get(url);
    if (r.status !== 200 || !Array.isArray(r.data)) return [];
    return r.data.map(j => {
        const cat = j.categories || {};
        const loc = cat.location
            || (Array.isArray(cat.allLocations) ? cat.allLocations.join(', ') : '')
            || '';
        const team = cat.team || '';
        const commitment = cat.commitment || '';
        const desc = stripHtml(j.descriptionPlain || j.description || '');
        return {
            source: 'lever',
            external_id: `${slug}:${j.id}`,
            url: j.hostedUrl || j.applyUrl,
            title: j.text || '',
            company: slug,
            location: loc,
            remote: looksRemote(`${loc} ${j.text} ${desc.slice(0, 500)}`),
            description: desc,
            tags: [team, commitment].filter(Boolean),
            posted_at: j.createdAt ? new Date(j.createdAt).toISOString() : null,
        };
    });
}

async function fetch() {
    const out = [];
    const batchSize = config.http.concurrency || 4;
    const companies = config.leverCompanies.slice();
    while (companies.length) {
        const batch = companies.splice(0, batchSize);
        const results = await Promise.all(batch.map(async (slug) => {
            try { return await fetchCompany(slug); } catch { return []; }
        }));
        for (const jobs of results) out.push(...jobs);
    }
    return out;
}

module.exports = { name: 'lever', fetch };
