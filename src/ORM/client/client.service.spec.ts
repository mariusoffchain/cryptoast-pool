import { ClientService } from './client.service';

const row = (sessionId: string, clientName: string, hashRate: number, ageSeconds: number, userAgent = 'bitaxe') => ({
    address: 'bc1qexample', clientName, sessionId, hashRate, userAgent, bestDifficulty: hashRate,
    updatedAt: new Date(Date.now() - ageSeconds * 1000),
}) as any;

function makeService(rows: any[]) {
    const dropped: string[][] = [];
    const wheres: string[] = [];
    const builder: any = {
        softDelete: () => builder,
        where: (sql: string, params?: any) => { wheres.push(sql); if (params?.drop) dropped.push(params.drop); return builder; },
        andWhere: (sql: string) => { wheres.push(sql); return builder; },
        execute: async () => ({ affected: 0 }),
    };
    const repository: any = { find: async () => rows, createQueryBuilder: () => builder };
    return { service: new ClientService(repository), dropped, wheres };
}

describe('ClientService with several machines on one address.worker', () => {
    it('lists the identifier once, with the hashrate and the count of all its machines', async () => {
        const { service } = makeService([row('aaaa0001', 'rig', 4e12, 5, 'LuckyMiner'), row('aaaa0002', 'rig', 15e12, 20, 'Zyber8G'), row('aaaa0003', 'solo', 1e12, 10)]);
        const workers = await service.getAllActive();
        const rig = workers.find(w => w.clientName === 'rig');
        expect(workers).toHaveLength(2);
        expect(rig.hashRate).toBe(19e12);
        expect(rig.sessionCount).toBe(2);
        expect(workers.find(w => w.clientName === 'solo').sessionCount).toBe(1);
    });

    it('keeps a second machine that still reports, and drops a session that stopped', async () => {
        const live = makeService([row('aaaa0001', 'rig', 4e12, 5), row('aaaa0002', 'rig', 15e12, 30)]);
        await live.service.pruneDuplicateSessions();
        expect(live.dropped).toEqual([]);

        const stale = makeService([row('aaaa0001', 'rig', 4e12, 5), row('aaaa0002', 'rig', 15e12, 600)]);
        await stale.service.pruneDuplicateSessions();
        expect(stale.dropped).toEqual([['aaaa0002']]);
    });

    it('only removes stale sessions when a machine connects', async () => {
        const { service, wheres } = makeService([]);
        await service.softDeleteOtherSessions('bc1qexample', 'rig', 'aaaa0001');
        expect(wheres).toContain('updatedAt < :cutoff');
    });
});
