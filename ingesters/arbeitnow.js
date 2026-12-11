// Arbeitnow — public job-board API, no key. https://www.arbeitnow.com/api/job-board-api
// Aggregator that redirects out to the real ATS / company page. Remote-only here
// (user is remote). The generic submitter follows the redirect; many → manual.
const { http, stripHtml, looksRemote } = require('./_common');

async function fetch() {
    const out = [];
    const seen = new Set();
    for (let page = 1; page <= 5; page++) {
        let r;
        try { r = await http.get(`https://www.arbeitnow.com/api/job-board-api?page=${page}`); } catch { break; }
        if (r.status !== 200 || !r.data || !Array.isArray(r.data.data)) break;
        for (const j of r.data.data) {
            if (!j.slug || seen.has(j.slug)) continue;
            seen.add(j.slug);
            const remote = j.remote === true || looksRemote(`${j.location || ''} ${j.title || ''} ${(j.tags || []).join(' ')}`);
            if (!remote) continue;
            out.push({
                source: 'arbeitnow',
                external_id: j.slug,
                url: j.url,
                title: j.title || '',
                company: j.company_name || '',
                location: j.location || '',
                remote: true,
                description: stripHtml(j.description || ''),
                tags: Array.isArray(j.tags) ? j.tags : [],
                posted_at: j.created_at ? new Date(j.created_at * 1000).toISOString() : null,
            });
        }
        if (r.data.meta && r.data.meta.current_page >= r.data.meta.last_page) break;
    }
    return out;
}

module.exports = { name: 'arbeitnow', fetch };
