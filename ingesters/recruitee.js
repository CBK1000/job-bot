// Recruitee boards — public per-subdomain API
// Endpoint: https://{slug}.recruitee.com/api/offers/
const { http, stripHtml, looksRemote } = require('./_common');
const config = require('../config');

async function fetchCompany(slug) {
    const url = `https://${slug}.recruitee.com/api/offers/`;
    const r = await http.get(url);
    if (r.status !== 200 || !r.data || !Array.isArray(r.data.offers)) return [];
    return r.data.offers.map(o => {
        const locs = Array.isArray(o.locations) ? o.locations : [];
        const loc = locs.length
            ? locs.map(l => [l.city, l.state, l.country].filter(Boolean).join(', ')).filter(Boolean).join(' | ')
            : [o.city, o.country].filter(Boolean).join(', ') || '';
        const desc = stripHtml([o.description, o.requirements].filter(Boolean).join(' '));
        const remote = o.remote === true || (!o.on_site && /remote/i.test(o.employment_type_code || '')) || looksRemote(`${loc} ${o.title} ${desc.slice(0, 500)}`);
        return {
            source: 'recruitee',
            external_id: `${slug}:${o.id}`,
            url: o.careers_url || o.careers_apply_url || `https://${slug}.recruitee.com/o/${o.slug}`,
            title: o.title || '',
            company: slug,
            location: loc,
            remote,
            description: desc,
            tags: [o.department, o.employment_type_code, ...(Array.isArray(o.tags) ? o.tags : [])].filter(Boolean),
            posted_at: o.published_at || o.updated_at || null,
        };
    });
}

async function fetch() {
    const out = [];
    const batchSize = config.http.concurrency || 4;
    const companies = (config.recruiteeCompanies || []).slice();
    while (companies.length) {
        const batch = companies.splice(0, batchSize);
        const results = await Promise.all(batch.map(async (slug) => {
            try { return await fetchCompany(slug); } catch { return []; }
        }));
        for (const jobs of results) out.push(...jobs);
    }
    return out;
}

module.exports = { name: 'recruitee', fetch };
