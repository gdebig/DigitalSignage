import type { Manifest, ManifestItem } from '@signage/protocol';
import type { ClockManager } from './clock.js';
export interface SchedulerEvents {
    onItemChange?: (item: ManifestItem | null, remainingSec: number) => void;
}
export declare class Scheduler {
    private clock;
    private events;
    private activeManifest;
    private currentItem;
    private tickTimer?;
    private elapsedSecondsInCycle;
    constructor(clock: ClockManager, events?: SchedulerEvents);
    setManifest(manifest: Manifest | null): void;
    start(): void;
    stop(): void;
    evaluate(force?: boolean): void;
    getCurrentItem(): ManifestItem | null;
}
//# sourceMappingURL=scheduler.d.ts.map