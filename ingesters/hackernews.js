// Hacker News "Ask HN: Who is hiring?" — the monthly thread. Top-level comments
// are job posts, many with DIRECT apply links (Greenhouse/Lever/Ashby/careers) or
// emails → auto-applyable. Public Algolia HN API, no key.
//   - find latest thread: search_by_date, author whoishiring
//   - one call returns the thread with all top-level comments (children)
const { http, stripHtml, looksRemote } = require('./_common');

function decode(s) {
    return String(s || '')
        .replace(/&#x2F;/gi, '/').replace(/&#x27;/gi, "'").replace(/&#x3D;/gi, '=')
        .replace(/&quot;/gi, '"').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
        .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n));
}

// Pick the best apply link in a comment: direct ATS first, then jobs/careers/apply.
function pickLink(html) {
    const links = [...String(html).matchAll(/href="([^"]+)"/gi)].map(m => decode(m[1]))
        .filter(u => /^https?:/i.test(u))
        .filter(u => !/news\.ycombinator|ycombinator\.com\/item|twitter\.com|\/\/x\.com|facebook\.com|linkedin\.com\/(company|in|posts)|forbes\.com|techcrunch|wikipedia|reddit\.com/i.test(u));
    return links.find(u => /greenhouse|lever\.co|ashbyhq|workable|recruitee|smartrecruiters/i.test(u))
        || links.find(u => /\/(jobs?|careers?|apply|join|hiring|positions?|work-with-us)\b/i.test(u))
        || links.find(u => /(jobs?|careers?|apply|greenhouse|lever|ashby|workable)/i.test(u))
        || links[0] || null;
}

async function findThreadId() {
    const r = await http.get('https://hn.algolia.com/api/v1/search_by_date?tags=story,author_whoishiring&hitsPerPage=25');
    const hits = ((r.data && r.data.hits) || []).filter(h => /who is hiring/i.test(h.title || '') && !/freelancer|wants to be hired/i.test(h.title || ''));
    hits.sort((a, b) => b.created_at_i - a.created_at_i);
    return hits.length ? hits[0].objectID : null;
}

async function fetch() {
    const id = await findThreadId();
    if (!id) return [];
    const r = await http.get('https://hn.algolia.com/api/v1/items/' + id);
    const kids = ((r.data && r.data.children) || []).filter(c => c && c.text && !c.deleted);
    const out = [];
    for (const c of kids) {
        const plain = stripHtml(decode(c.text));
        if (plain.length < 20 || !looksRemote(plain)) continue; // user is remote-only
        const url = pickLink(c.text);
        if (!url) continue;                                     // need an apply method
        const firstLine = (plain.split(/[|\n]/)[0] || '').trim();
        out.push({
            source: 'hackernews',
            external_id: String(c.id),
            url,
            title: plain.slice(0, 120),
            company: (firstLine || 'HN').slice(0, 60),
            location: 'Remote',
            remote: true,
            description: plain.slice(0, 4000),
            tags: [],
            posted_at: c.created_at || null,
        });
    }
    return out;
}

module.exports = { name: 'hackernews', fetch };
