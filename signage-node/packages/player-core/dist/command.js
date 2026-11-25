export class CommandHandler {
    telemetry;
    callbacks;
    constructor(telemetry, callbacks = {}) {
        this.telemetry = telemetry;
        this.callbacks = callbacks;
    }
    async executeCommand(payload) {
        const cmd = payload.cmd;
        const params = payload.params || {};
        switch (cmd) {
            case 'cmd.reload':
                this.callbacks.onReload?.();
                break;
            case 'cmd.restart':
                this.callbacks.onRestart?.();
                break;
            case 'cmd.screenshot':
                if (this.callbacks.onScreenshot) {
                    const b64 = await this.callbacks.onScreenshot();
                    await this.telemetry.recordEvent('net_change', { action: 'screenshot_taken' });
                }
                break;
            case 'cmd.freeze':
                this.callbacks.onFreeze?.(!!params.frozen);
                break;
            case 'cmd.reset':
                this.callbacks.onReset?.();
                break;
            case 'cmd.migrate':
                if (params.server_url && params.ca_fingerprint) {
                    this.callbacks.onMigrate?.(params.server_url, params.ca_fingerprint);
                }
                break;
            case 'cmd.check':
            case 'cmd.logs':
            case 'cmd.rename':
                // Informational commands
                break;
            default:
                console.warn(`Unknown command: ${cmd}`);
        }
    }
}
//# sourceMappingURL=command.js.map