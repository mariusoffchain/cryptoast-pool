import * as fs from 'node:fs';
import * as path from 'node:path';

// Every accepted share must reach the reward ledger. The standard and extended channels each
// have their own acceptance path: an extended-channel miner (Bitaxe in Stratum V2) once had its
// shares accepted and counted in the statistics but missing from the ledger.
describe('StratumV2Client share acceptance', () => {
    const source = fs.readFileSync(path.join(__dirname, 'StratumV2Client.ts'), 'utf8');

    it('records every accepted share in the reward ledger', () => {
        const accepted = source.match(/this\.statistics\.addShares\(/g) || [];
        const recorded = source.match(/this\.rewardSplitService\?\.recordShare\(/g) || [];
        expect(accepted.length).toBe(2);
        expect(recorded.length).toBe(accepted.length);
    });
});
