import { resolveManifestItems, getPlaybackState } from '@signage/engine';
export class Scheduler {
    clock;
    events;
    activeManifest = null;
    currentItem = null;
    tickTimer;
    elapsedSecondsInCycle = 0;
    constructor(clock, events = {}) {
        this.clock = clock;
        this.events = events;
    }
    setManifest(manifest) {
        this.activeManifest = manifest;
        this.elapsedSecondsInCycle = 0;
        this.currentItem = null;
        this.evaluate(true);
    }
    start() {
        this.tickTimer = setInterval(() => {
            this.elapsedSecondsInCycle++;
            this.evaluate();
        }, 1000);
    }
    stop() {
        if (this.tickTimer)
            clearInterval(this.tickTimer);
    }
    evaluate(force = false) {
        if (!this.activeManifest) {
            if (this.currentItem !== null) {
                this.currentItem = null;
                this.events.onItemChange?.(null, 0);
            }
            return;
        }
        const currentTimestamp = this.clock.getCorrectedTimeMs();
        const activeItems = resolveManifestItems(this.activeManifest, {
            timestamp: currentTimestamp,
            timezone: this.activeManifest.screen.timezone
        });
        const state = getPlaybackState(activeItems, this.elapsedSecondsInCycle);
        if (force || state.current?.id !== this.currentItem?.id) {
            this.currentItem = state.current;
            this.events.onItemChange?.(state.current, state.remainingSeconds);
        }
    }
    getCurrentItem() {
        return this.currentItem;
    }
}
//# sourceMappingURL=scheduler.js.map