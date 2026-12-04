import * as fs from 'node:fs';
import * as path from 'node:path';

// Every accepted share must reach the reward ledger. The standard and extended channels each
// have their own acceptance path (a Bitaxe in Stratum V2 uses the extended one).
describe('StratumV2Client share acceptance', () => {
    const source = fs.readFileSync(path.join(__dirname, 'StratumV2Client.ts'), 'utf8');

    it('records every accepted share in the reward ledger', () => {
        const accepted = source.match(/this\.statistics\.addShares\(/g) || [];
        const recorded = source.match(/this\.rewardSplitService\?\.recordShare\(/g) || [];
        expect(accepted.length).toBe(2);
        expect(recorded.length).toBe(accepted.length);
    });
});

describe('StratumV2Client share identity and difficulty', () => {
    const source = fs.readFileSync(path.join(__dirname, 'StratumV2Client.ts'), 'utf8');

    it('validates and credits shares at the difficulty of their job', () => {
        expect(source.match(/difficultyToTarget\(jobState\.difficulty\)/g)).toHaveLength(2);
        expect(source).not.toMatch(/recordShare\([^)]*channel\.sessionDifficulty/);
        expect(source).not.toMatch(/addShares\([^)]*channel\.sessionDifficulty/);
    });

    it('identifies a share by its header and never trims the set of remembered shares', () => {
        expect(source.match(/const submissionKey = header\.toString\('hex'\);/g)).toHaveLength(2);
        // emptied when the connection resets and when the tip changes, nowhere else
        expect(source.match(/this\.submissionHashes\.clear\(\)/g)).toHaveLength(2);
        expect(source).not.toMatch(/this\.submissionHashes\.delete\(/);
        expect(source.match(/this\.forgetSubmissionsOnNewTip\(tipKey\)/g)).toHaveLength(2);
    });

    it('shows every accepted share on the live page, on both channels', () => {
        expect(source.match(/liveFeed\.noteShare\(\{\s*protocol: 'v2'/g)).toHaveLength(2);
        expect(source.match(/liveFeed\.noteJob\('v2', miningJob/g)).toHaveLength(2);
    });

    it('refuses a time outside the job window on both channels', () => {
        expect(source.match(/jobTime \+ MAX_NTIME_AHEAD_SECONDS/g)).toHaveLength(2);
    });
});
