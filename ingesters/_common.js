// Shared helpers for ingesters
const axios = require('axios');
const config = require('../config');

const http = axios.create({
    timeout: config.http.timeoutMs,
    headers: {
        'User-Agent': config.http.userAgent,
        'Accept': 'application/json, text/xml, text/html, */*',
    },
    validateStatus: (s) => s >= 200 && s < 500,
});

function stripHtml(html) {
    if (!html) return '';
    return String(html)
        .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&#39;/g, "'")
        .replace(/&quot;/g, '"')
        .replace(/\s+/g, ' ')
        .trim();
}

function looksRemote(text) {
    const t = String(text || '').toLowerCase();
    return /remote|worldwide|anywhere|distributed|work from home|wfh|global/.test(t);
}

module.exports = { http, stripHtml, looksRemote };
