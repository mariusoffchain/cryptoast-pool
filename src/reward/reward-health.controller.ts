import { Controller, Get, Query } from '@nestjs/common';

import { RewardWatchdogService } from './reward-watchdog.service';

/**
 * GET /api/reward/health  — last periodic report (add ?now=1 to force a fresh one)
 * GET /api/reward/events  — recent pool events, newest first
 */
@Controller('reward')
export class RewardHealthController {

    constructor(private readonly watchdog: RewardWatchdogService) { }

    @Get('health')
    async health(@Query('now') now?: string) {
        if (now === '1' || now === 'true') {
            return this.watchdog.getHealthNow();
        }
        return this.watchdog.getHealth() ?? { overall: 'unknown', detail: 'first check pending' };
    }

    @Get('events')
    events(@Query('limit') limit?: string) {
        return this.watchdog.getEvents(parseInt(limit || '100') || 100);
    }
}
