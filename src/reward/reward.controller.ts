import { Controller, Get, Param, Query } from '@nestjs/common';

import { RewardSplitService } from './reward-split.service';

/**
 * Public, read-only view of the reward split. Addresses are truncated unless
 * REWARD_API_FULL_ADDRESSES=true (meant for the internal dashboard aggregator).
 */
@Controller('reward')
export class RewardController {

    private readonly full = String(process.env.REWARD_API_FULL_ADDRESSES).toLowerCase() === 'true';

    constructor(private readonly rewardSplitService: RewardSplitService) { }

    @Get()
    status() {
        return {
            ...this.rewardSplitService.getStatus(),
            outputs: this.rewardSplitService.getOutputs(!this.full),
        };
    }

    @Get('top')
    top(@Query('limit') limit?: string) {
        const n = Math.min(Math.max(parseInt(limit || '50') || 50, 1), 500);
        return this.rewardSplitService.getTopAddresses(n, !this.full);
    }

    @Get('address/:address')
    address(@Param('address') address: string) {
        return this.rewardSplitService.getAddressStatus(address);
    }
}
