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

    it('identifies a share by its header and only forgets shares when the connection resets', () => {
        expect(source.match(/const submissionKey = header\.toString\('hex'\);/g)).toHaveLength(2);
        expect(source.match(/this\.submissionHashes\.clear\(\)/g)).toHaveLength(1);
    });
});
