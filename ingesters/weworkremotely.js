// We Work Remotely — RSS feeds per category
const Parser = require('rss-parser');
const { stripHtml } = require('./_common');

const parser = new Parser({ timeout: 20000, headers: { 'User-Agent': 'job-bot/0.1 (personal use)' } });

const FEEDS = [
    { url: 'https://weworkremotely.com/categories/remote-devops-sysadmin-jobs.rss', cat: 'devops-sysadmin' },
    { url: 'https://weworkremotely.com/categories/remote-full-stack-programming-jobs.rss', cat: 'programming' },
    { url: 'https://weworkremotely.com/categories/remote-back-end-programming-jobs.rss', cat: 'backend' },
];

function parseIdFromUrl(url) {
    // WWR URLs look like https://weworkremotely.com/remote-jobs/company-job-title-slug
    const m = String(url).match(/\/remote-jobs\/([^/?#]+)/);
    return m ? m[1] : url;
}

async function fetchFeed(url, cat) {
    const feed = await parser.parseURL(url);
    return (feed.items || []).map(item => {
        // item.title often looks like "Company: Job Title"
        let company = '';
        let title = item.title || '';
        const colon = title.indexOf(':');
        if (colon > 0 && colon < 60) {
            company = title.slice(0, colon).trim();
            title = title.slice(colon + 1).trim();
        }
        return {
            source: 'wwr',
            external_id: parseIdFromUrl(item.link || item.guid || title),
            url: item.link,
            title,
            company,
            location: 'Remote',
            remote: true,
            description: stripHtml(item.contentSnippet || item.content || ''),
            tags: [cat],
            posted_at: item.isoDate || item.pubDate || null,
        };
    });
}

async function fetch() {
    const out = [];
    for (const f of FEEDS) {
        try { out.push(...(await fetchFeed(f.url, f.cat))); } catch (e) { /* ignore */ }
    }
    // Dedupe by external_id
    const seen = new Set();
    return out.filter(j => {
        if (seen.has(j.external_id)) return false;
        seen.add(j.external_id);
        return true;
    });
}

module.exports = { name: 'wwr', fetch };
