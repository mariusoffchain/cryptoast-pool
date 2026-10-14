import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';

import { RewardSplitService } from './reward-split.service';
import { RewardController } from './reward.controller';
import { ShareLedgerEntity } from './share-ledger.entity';

@Module({
    imports: [ConfigModule, TypeOrmModule.forFeature([ShareLedgerEntity])],
    controllers: [RewardController],
    providers: [RewardSplitService],
    exports: [RewardSplitService],
})
export class RewardModule { }
