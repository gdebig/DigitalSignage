import type { TelemetryManager } from './telemetry.js';
export interface CommandCallbacks {
    onReload?: () => void;
    onRestart?: () => void;
    onScreenshot?: () => Promise<string | null>;
    onFreeze?: (frozen: boolean) => void;
    onReset?: () => void;
    onMigrate?: (newServerUrl: string, newFingerprint: string) => void;
}
export declare class CommandHandler {
    private telemetry;
    private callbacks;
    constructor(telemetry: TelemetryManager, callbacks?: CommandCallbacks);
    executeCommand(payload: Record<string, any>): Promise<void>;
}
//# sourceMappingURL=command.d.ts.map