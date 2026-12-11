const profile = require(require('./paths').profilePath);

function currentRole(candidate = profile) {
    const role = candidate.currentRole
        || (candidate.experience || []).find(item => !item.end)
        || {};
    return {
        company: String(role.company || ''),
        title: String(role.title || ''),
    };
}

function yearsExperience(candidate = profile) {
    const value = candidate.yearsExperience;
    return value ? `${value}+ years` : '';
}

module.exports = { profile, currentRole, yearsExperience };
