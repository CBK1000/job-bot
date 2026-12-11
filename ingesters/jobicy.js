// Jobicy — public remote-jobs API, no key. https://jobicy.com/api/v2/remote-jobs
// Link-out aggregator (URLs are jobicy.com pages) — the generic submitter follows
// through to the company's apply page / email; many end as manual kits.
const { http, stripHtml } = require('./_common');

function mapJob(j) {
    return {
        source: 'jobicy',
        external_id: String(j.id),
        url: j.url,
        title: j.jobTitle || '',
        company: j.companyName || '',
        location: j.jobGeo || 'Remote',
        remote: true,
        description: stripHtml(j.jobDescription || j.jobExcerpt || ''),
        tags: Array.isArray(j.jobIndustry) ? j.jobIndustry : [],
        posted_at: j.pubDate || null,
    };
}

async function fetch() {
    const seen = new Set();
    const out = [];
    // General feed + a few profile-relevant tags to broaden coverage.
    const queries = ['', 'devops', 'engineering', 'support', 'python', 'cloud', 'data', 'sysadmin', 'technical-support'];
    for (const tag of queries) {
        const url = tag
            ? `https://jobicy.com/api/v2/remote-jobs?count=50&tag=${encodeURIComponent(tag)}`
            : 'https://jobicy.com/api/v2/remote-jobs?count=50';
        try {
            const r = await http.get(url);
            if (r.status === 200 && r.data && Array.isArray(r.data.jobs)) {
                for (const j of r.data.jobs) {
                    const id = String(j.id);
                    if (!id || seen.has(id)) continue;
                    seen.add(id);
                    out.push(mapJob(j));
                }
            }
        } catch {}
    }
    return out;
}

module.exports = { name: 'jobicy', fetch };
