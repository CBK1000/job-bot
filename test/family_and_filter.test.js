const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyFamily, coreFactsOk } = require('../family');
const { scoreJob } = require('../filter');
const profile = require('../profile.json');

test('classifies titles into role families', () => {
    const cases = {
        'Senior Product Security Engineer': 'security',
        'Fraud Analyst': 'compliance',
        'Engineering Manager, Payments': 'leadership',
        'Solutions Engineer': 'solutions',
        'Senior Backend Engineer': 'engineering',
    };
    for (const [title, fam] of Object.entries(cases)) assert.equal(classifyFamily({ title }), fam, title);
});

test('adjacent-field titles pass; dead-end roles do not', () => {
    const job = t => ({ title: t, company: 'X', location: 'Remote worldwide', description: '', tags: [] });
    assert.equal(scoreJob(job('Senior Backend Engineer')).passes, true);
    assert.equal(scoreJob(job('Compliance Analyst')).passes, true);
    assert.equal(scoreJob(job('Account Executive')).passes, false);
    assert.equal(scoreJob(job('Software Engineering Intern')).passes, false);
});

test('"intern" no longer excludes jobs that merely contain "internal" or "international"', () => {
    const r = scoreJob({ title: 'Security Engineer', company: 'X', location: 'Remote worldwide',
        description: 'International team building internal tools.', tags: [] });
    assert.equal(r.passes, true);
});

test('a CV must keep core facts to be valid', () => {
    const good = `# ${profile.name}\n${profile.contact.email}\n${(profile.coreFacts||[])[1]||''} ${(profile.coreFacts||[])[2]||''} ` + 'x'.repeat(600);
    assert.equal(coreFactsOk(good), true);
    assert.equal(coreFactsOk('short cv with no facts'), false);
});
