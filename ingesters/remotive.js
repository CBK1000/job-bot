// Remotive public API
// Docs: https://remotive.com/api/remote-jobs
const { http, stripHtml } = require('./_common');

// Cybersecurity is primary; DevOps also surfaces DevSecOps and cloud-security roles.
const CATEGORIES = ['cybersecurity', 'devops'];

async function fetchCategory(category) {
    const r = await http.get(`https://remotive.com/api/remote-jobs?category=${category}`);
    if (r.status !== 200 || !r.data || !Array.isArray(r.data.jobs)) return [];
    return r.data.jobs.map(j => ({
        source: 'remotive',
        external_id: String(j.id),
        url: j.url,
        title: j.title || '',
        company: j.company_name || '',
        location: j.candidate_required_location || 'Remote',
        remote: true,
        description: stripHtml(j.description || ''),
        tags: Array.isArray(j.tags) ? j.tags : [],
        posted_at: j.publication_date || null,
    }));
}

async function fetch() {
    const out = [];
    for (const c of CATEGORIES) {
        try { out.push(...(await fetchCategory(c))); } catch (e) { /* ignore one-cat failure */ }
    }
    // Dedupe within this source on id
    const seen = new Set();
    return out.filter(j => {
        if (seen.has(j.external_id)) return false;
        seen.add(j.external_id);
        return true;
    });
}

module.exports = { name: 'remotive', fetch };
