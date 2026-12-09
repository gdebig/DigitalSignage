import type { TelemetryManager } from './telemetry.js';

export interface CommandCallbacks {
  onReload?: () => void;
  onRestart?: () => void;
  onScreenshot?: () => Promise<string | null>;
  onFreeze?: (frozen: boolean) => void;
  onReset?: () => void;
  onMigrate?: (newServerUrl: string, newFingerprint: string) => void;
  onPower?: (state: 'on' | 'standby') => Promise<void> | void;
  onTokenRotate?: (newToken: string, graceExpiresAt?: number) => Promise<void> | void;
}

export class CommandHandler {
  constructor(
    private telemetry: TelemetryManager,
    private callbacks: CommandCallbacks = {}
  ) {}

  async executeCommand(payload: Record<string, any>) {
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
          await this.telemetry.recordEvent('net_change', {
            action: b64 ? 'screenshot_taken' : 'screenshot_disabled'
          });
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

      case 'cmd.power': {
        const targetState = payload.state ?? params.state;
        if (targetState === 'on' || targetState === 'standby') {
          await this.callbacks.onPower?.(targetState);
        }
        break;
      }

      case 'cmd.token.rotate': {
        const newToken = payload.new_token ?? params.new_token;
        const graceExpiresAt = payload.grace_expires_at ?? params.grace_expires_at;
        if (typeof newToken === 'string' && newToken.length > 0) {
          await this.callbacks.onTokenRotate?.(
            newToken,
            typeof graceExpiresAt === 'number' ? graceExpiresAt : undefined
          );
        }
        break;
      }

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
