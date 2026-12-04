import { Controller, Get, Query } from '@nestjs/common';

import { liveFeed } from '../../services/live-feed';

/**
 * GET /api/live: the template being mined, the coinbase sent to the miners, the jobs sent and
 * the latest accepted shares. Addresses are truncated unless REWARD_API_FULL_ADDRESSES=true.
 */
@Controller('live')
export class LiveController {

    private readonly full = String(process.env.REWARD_API_FULL_ADDRESSES).toLowerCase() === 'true';

    @Get()
    live(@Query('shares') shares?: string) {
        const n = Math.min(Math.max(parseInt(shares || '60') || 60, 1), 200);
        return liveFeed.snapshot({
            full: this.full,
            fallbackAddress: process.env.REWARD_FALLBACK_ADDRESS || null,
            shares: n,
        });
    }
}
