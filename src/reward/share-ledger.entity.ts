import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

/**
 * Durable record of accepted work per address, aggregated in 5-minute buckets.
 * Unlike client_statistics this table is never pruned: it is the source of
 * truth for the reward split and for any manual redistribution.
 */
@Entity({ name: 'share_ledger', withoutRowid: true })
@Index(['address'])
@Index(['bucket'])
export class ShareLedgerEntity {

    @PrimaryColumn({ length: 128, type: 'varchar' })
    address: string;

    @PrimaryColumn({ length: 128, type: 'varchar' })
    clientName: string;

    /** bucket start, epoch ms, 5-minute granularity */
    @PrimaryColumn({ type: 'integer' })
    bucket: number;

    @Column({ length: 2, type: 'varchar', default: 'v1' })
    protocol: string;

    /** sum of accepted share difficulty */
    @Column({ type: 'real', default: 0 })
    weight: number;

    @Column({ type: 'integer', default: 0 })
    count: number;

    @Column({ type: 'integer' })
    firstSeen: number;

    @Column({ type: 'integer' })
    lastSeen: number;
}
