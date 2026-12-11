// Job Bot configuration — remote cybersecurity roles first, then adjacent fields.
// Keep this candidate-specific file aligned with profile.json.

module.exports = {
    // A job must contain at least one of these target role or discipline
    // signals. Remote status by itself never makes a listing a match.
    mustKeywords: [
        'cybersecurity engineer', 'cyber security engineer', 'security engineer',
        'application security engineer', 'product security engineer', 'cloud security engineer',
        'information security engineer', 'security analyst', 'security architect',
        'penetration tester', 'penetration testing', 'pentester', 'offensive security',
        'red team', 'red teaming', 'security researcher', 'vulnerability researcher',
        'security consultant', 'security auditor', 'security assessment',
        'vulnerability management', 'incident response', 'threat detection',
        'security operations', 'soc analyst', 'devsecops', 'devsecops engineer',
        'application security', 'cloud security', 'information security'
    ],

    // Adjacent fields he can truthfully be considered for (engineering, leadership,
    // solutions/support, IT, risk/compliance/fraud). Matched as whole words against the
    // TITLE only, so a stray word in a description never qualifies a job. A hit counts
    // as a target signal (like mustKeywords) but scores lower, so security roles still
    // rank first. Seniority is deliberately NOT filtered: junior through executive.
    adjacentTitleKeywords: [
        'software engineer', 'software developer', 'backend engineer', 'back-end engineer', 'back end engineer',
        'backend developer', 'full stack engineer', 'full-stack engineer', 'fullstack engineer',
        'full stack developer', 'full-stack developer', 'node.js engineer', 'nodejs engineer', 'node engineer',
        'api engineer', 'integration engineer', 'implementation engineer', 'automation engineer',
        'platform engineer', 'devops engineer', 'devops', 'site reliability engineer', 'sre',
        'cloud engineer', 'infrastructure engineer', 'systems engineer', 'release engineer',
        'qa engineer', 'test engineer', 'sdet', 'network engineer', 'network administrator',
        'systems administrator', 'system administrator', 'sysadmin', 'it administrator', 'it support',
        'it manager', 'it specialist', 'it analyst', 'helpdesk', 'help desk',
        'engineering manager', 'head of engineering', 'vp of engineering', 'vp engineering',
        'director of engineering', 'technical lead', 'tech lead', 'cto', 'chief technology officer',
        'technical program manager', 'technical project manager', 'technical product manager',
        'product manager', 'program manager', 'project manager',
        'solutions engineer', 'solutions architect', 'sales engineer', 'pre-sales engineer', 'presales engineer',
        'technical account manager', 'customer success engineer', 'technical support engineer',
        'support engineer', 'developer advocate', 'developer relations', 'technical writer',
        'compliance analyst', 'compliance manager', 'compliance specialist', 'grc', 'risk analyst',
        'risk manager', 'risk specialist', 'fraud analyst', 'fraud investigator', 'fraud specialist',
        'fraud prevention', 'fraud operations', 'aml analyst', 'aml', 'kyc', 'know your customer',
        'financial crime', 'trust and safety', 'trust & safety', 'privacy analyst', 'privacy engineer',
        'data protection officer', 'it auditor', 'internal auditor', 'business analyst', 'data analyst',
        'operations analyst', 'technical operations', 'support specialist', 'customer support engineer'
    ],

    niceKeywords: [
        'oscp', 'oswe', 'oswp', 'web application security', 'api security',
        'mobile application security', 'network security', 'active directory',
        'secure code review', 'threat modeling', 'reverse engineering',
        'security architecture', 'aws security', 'iam', 'pki', 'tls', 'ssl',
        'mitre att&ck', 'cyber kill chain', 'incident handling', 'application hardening',
        'pci dss', 'pci-dss', 'isms', 'nist', 'ffiec', 'risk assessment',
        'data protection', 'dlp', 'siem', 'security onion', 'python', 'powershell',
        'bash', 'linux', 'ci/cd', 'node.js', 'nodejs', 'fintech', 'web3',
        'remote', 'fully remote', 'distributed', 'contract', 'contractor'
    ],

    excludeKeywords: [
        'ui/ux', 'react developer', 'mobile developer', 'data scientist',
        'machine learning engineer', 'ml engineer', 'game developer',
        '.net developer', 'salesforce', 'sharepoint', 'oracle dba',
        'gambling', 'casino', 'adult content', 'internship', 'intern', 'interns', 'apprentice', 'unpaid', 'volunteer',
        'commission only', 'commission-only', 'security clearance', 'ts/sci', 'top secret', 'secret clearance',
        'public trust clearance', 'must be a us citizen', 'u.s. citizenship required', 'us citizenship required',
        'account executive', 'sales representative', 'nurse', 'physician', 'truck driver'
    ],

    remotePositive: [
        'remote', 'work from anywhere', 'anywhere in the world', 'worldwide',
        'global', 'remote first', 'fully remote', 'distributed team',
        'remote worldwide', 'remote global', 'remote emea', 'remote africa',
        'remote anywhere'
    ],
    remoteHardNegative: [
        'on-site only', 'onsite only', 'must be located in', 'hybrid in',
        'relocate to', 'relocation required'
    ],
    friendlyRegions: [
        'worldwide', 'global', 'anywhere', 'emea', 'africa', 'europe',
        'nigeria', 'latam', 'apac'
    ],

    scoring: {
        mustMatch: 10,
        niceMatch: 2,
        excludeMatch: -100,
        remotePositive: 5,
        remoteNegative: -20,
        friendlyRegion: 3,
        seniorInTitle: 5,
        adjacentMatch: 8
    },
    minScore: 15,
    requireMustMatch: true,
    remoteRequired: true,
    usOnlyPenalty: -30,

    // Aggregators remain useful for discovery and manual review. The automatic
    // submission pipeline skips them because they commonly redirect elsewhere.
    linkOutAggregators: ['wwr', 'remoteok', 'remotive', 'jobicy', 'arbeitnow', 'hackernews', 'himalayas', 'themuse'],

    // Curated boards that regularly carry security, cloud-security, identity,
    // observability, and fintech-security work. Other sources remain enabled
    // so scoring can surface specialist openings outside these boards.
    greenhouseCompanies: [
        'cloudflare', 'datadog', 'elastic', 'grafanalabs', 'sentry', 'tailscale',
        'pagerduty', 'snyk', 'okta', 'auth0', '1password', 'bitwarden',
        'digitalocean', 'twilio', 'stripe', 'plaid', 'wise', 'coinbase',
        'chainalysis', 'kraken', 'revolut', 'flutterwave', 'paystack', 'kuda',
        'elastic', 'newrelic', 'honeycomb', 'brave', 'mozilla', 'gitlab',
        'scaleai', 'anthropic', 'databricks', 'fivetran', 'asana', 'robinhood',
        'affirm', 'brex', 'gusto', 'mongodb', 'zscaler', 'orcasecurity',
        'huntress', 'blumira', 'expel', 'tines', 'torq', 'island',
        'chainguard', 'jfrog', 'fastly', 'netlify', 'vercel', 'proton',
        'gemini', 'ripple', 'consensys', 'fireblocks', 'bitgo', 'chime',
        'mercury', 'adyen', 'monzo', 'n26', 'moniepoint', 'airtable',
        'figma', 'dropbox', 'cockroachlabs', 'samsara', 'planetscale', 'launchdarkly',
        'mixpanel', 'braze', 'klaviyo', 'intercom', 'salesloft', 'lattice',
        'remote', 'turing', 'upwork', 'wizinc', 'securityscorecard', 'recordedfuture',
        'bugcrowd', 'synack', 'bishopfox', 'praetorian'
    ],
    leverCompanies: [
        '1password', 'vanta', 'cloudflare', 'snyk', 'tailscale', 'bitwarden',
        'twilio', 'plaid', 'checkr', 'coinbase', 'chainalysis', 'andela',
        'immutable', 'anchorage', 'offchainlabs', 'celestia', 'sonatype', 'cloudinary',
        'neon', 'fly', 'outreach', 'toptal', 'sysdig', 'anomali',
        'coalfire'
    ],
    ashbyCompanies: [
        'vanta', 'posthog', 'supabase', 'railway', 'plaid', 'deel',
        'browserbase', 'replit', 'notion', 'cognition', 'harvey', 'clickhouse',
        'sierra', 'decagon', 'sophos', 'cribl', 'semgrep', 'zapier',
        'circle', 'consensys', 'alchemy', 'ledger', 'paxos', 'nubank',
        'webflow', 'snowflake', 'render', 'neon', 'temporal', 'amplitude',
        'iterable', 'velocity', 'andela', 'snyk', 'upguard', 'hackerone',
        'sentry'
    ],
    smartrecruitersCompanies: ['Continental', 'Experian', 'ServiceNow', 'Visa'],
    recruiteeCompanies: ['bunq', 'gorgias', 'atomic'],

    sources: {
        remoteok: true,
        remotive: true,
        wwr: true,
        greenhouse: true,
        lever: true,
        ashby: true,
        smartrecruiters: true,
        recruitee: true,
        jobicy: true,
        arbeitnow: true,
        hackernews: true
    },

    http: {
        userAgent: 'job-bot/0.1 (personal use)',
        timeoutMs: 20000,
        concurrency: 4
    }
};
