import { EventEmitter } from 'node:events';

/**
 * Tiny in-process event bus so that low-level services (RPC, reward split)
 * can report what happened without depending on the alerting layer.
 */
export interface RewardModeEvent {
    mode: 'split' | 'fallback';
    reason?: string;
    outputs: number;
    participants: number;
    previousMode: string | null;
    at: number;
}

export interface BlockSubmittedEvent {
    hash: string | null;
    height: number | null;
    response: string;
    file: string | null;
    /** decoded from the submitted block, null address = non-standard script (OP_RETURN commitment) */
    coinbaseOutputs: { address: string | null; value: number }[];
    at: number;
}

export const poolEvents = new EventEmitter();
poolEvents.setMaxListeners(50);
