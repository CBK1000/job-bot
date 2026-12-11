const test = require('node:test');
const assert = require('node:assert/strict');
const { scoreJob } = require('../filter');
const profile = require('../profile.json');
const { currentRole, yearsExperience } = require('../candidate');

test('accepts remote cybersecurity roles', () => {
    const result = scoreJob({
        title: 'Remote Application Security Engineer',
        company: 'Example Security',
        location: 'Remote worldwide',
        description: 'Own application security, threat modeling, and secure code review.',
        tags: []
    });

    assert.equal(result.passes, true);
    assert.ok(result.matched_terms.includes('application security engineer'));
});

test('rejects unrelated remote roles without a cybersecurity signal', () => {
    const result = scoreJob({
        title: 'Remote Customer Success Manager',
        company: 'Example SaaS',
        location: 'Remote worldwide',
        description: 'Support enterprise customers and manage renewals.',
        tags: []
    });

    assert.equal(result.passes, false);
});

test('uses the new candidate and current role from the structured profile', () => {
    assert.ok(profile.name);
    assert.deepEqual(currentRole(profile), {
        company: profile.experience[0].company,
        title: 'Co-Founder & CTO'
    });
    assert.equal(yearsExperience(profile), '6+ years');
});
