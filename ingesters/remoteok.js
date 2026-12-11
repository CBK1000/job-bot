// RemoteOK public JSON feed
// Docs: https://remoteok.com/api
const { http, stripHtml, looksRemote } = require('./_common');

const URL = 'https://remoteok.com/api';

async function fetch() {
    const r = await http.get(URL);
    if (r.status !== 200 || !Array.isArray(r.data)) {
        throw new Error(`RemoteOK returned ${r.status}`);
    }
    // First item is legal notice — skip
    const rows = r.data.filter(x => x && x.id && x.position);
    return rows.map(x => ({
        source: 'remoteok',
        external_id: String(x.id),
        url: x.url || `https://remoteok.com/remote-jobs/${x.id}`,
        title: x.position || '',
        company: x.company || '',
        location: x.location || 'Remote',
        remote: true,
        description: stripHtml(x.description || ''),
        tags: Array.isArray(x.tags) ? x.tags : [],
        posted_at: x.date || null,
    }));
}

module.exports = { name: 'remoteok', fetch };
