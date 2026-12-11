require('./paths');
// Shared SMTP sender. nodemailer resolves hostnames with Node's c-ares resolver, which times out on
// this network ("queryA ETIMEOUT") even though the OS resolver works. So we resolve the host with the
// OS resolver (dns.lookup) and connect to the IP, keeping the hostname for TLS verification.
require('dotenv').config();
const dns = require('dns');

async function transport() {
    const nodemailer = require('nodemailer');
    const host = process.env.SMTP_HOST;
    const port = parseInt(process.env.SMTP_PORT || '587', 10);
    let ip = host;
    try { ip = (await dns.promises.lookup(host, { family: 4 })).address; } catch {}
    return nodemailer.createTransport({
        host: ip, port, secure: port === 465,
        tls: { servername: host },
        connectionTimeout: 20000, greetingTimeout: 20000, socketTimeout: 30000,
        auth: { user: process.env.SMTP_USER, pass: String(process.env.SMTP_PASS || '').replace(/\s+/g, '') },
    });
}

function configured() { return !!(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS); }

async function sendMail({ to, subject, text, replyTo, headers }) {
    if (!configured()) throw new Error('SMTP not configured');
    const tx = await transport();
    return tx.sendMail({ from: process.env.SMTP_FROM || process.env.SMTP_USER, to, subject, text, replyTo, headers });
}

module.exports = { sendMail, configured };
