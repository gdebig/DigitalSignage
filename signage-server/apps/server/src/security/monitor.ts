import { randomUUID } from 'node:crypto';
import { redactSecrets, type AuditChainVerificationResult } from './audit-chain.js';

export type SecurityEventKind =
  | 'auth_fail'
  | 'login_failed'
  | 'admin_new_ip'
  | 'replay_detected'
  | 'bad_signature'
  | 'clock_skew'
  | 'rate_limited'
  | 'device_revoked_use'
  | 'audit_chain_tampered';

export interface SecurityEvent {
  id: string;
  kind: SecurityEventKind;
  actor?: string;
  ip?: string;
  detail: Record<string, any>;
  ts: number;
}

export type SecurityAlertKind =
  | 'brute_force_login'
  | 'admin_new_ip'
  | 'replay_detected'
  | 'bad_signature_spike'
  | 'audit_chain_tampered';

export interface SecurityAlert {
  id: string;
  kind: SecurityAlertKind;
  severity: 'critical' | 'warning';
  message: string;
  triggered_at: number;
  detail: Record<string, any>;
}

/**
 * SV-21 / SC-21: Pemantau event & peringatan keamanan (tanpa rahasia, laju-terbatas).
 */
export class SecurityMonitor {
  private events: SecurityEvent[] = [];
  private knownAdminIps = new Map<string, Set<string>>();
  private readonly maxEvents = 2000;

  recordEvent(
    kind: SecurityEventKind,
    meta: { actor?: string; ip?: string; detail?: Record<string, any> } = {},
    ts = Date.now()
  ): SecurityEvent {
    const ev: SecurityEvent = {
      id: randomUUID(),
      kind,
      actor: meta.actor,
      ip: meta.ip,
      detail: redactSecrets(meta.detail ?? {}),
      ts
    };
    this.events.push(ev);
    if (this.events.length > this.maxEvents) {
      this.events.shift();
    }
    return ev;
  }

  /**
   * SV-21: Deteksi login Admin dari alamat IP yang belum pernah dilihat sebelumnya untuk akun tsb.
   */
  recordAdminLoginIp(userId: string, ip: string, ts = Date.now()): boolean {
    const normalized = (ip || 'unknown').trim() || 'unknown';
    let known = this.knownAdminIps.get(userId);
    if (!known) {
      known = new Set([normalized]);
      this.knownAdminIps.set(userId, known);
      return false;
    }
    if (!known.has(normalized)) {
      known.add(normalized);
      this.recordEvent('admin_new_ip', { actor: userId, ip: normalized, detail: { ip: normalized } }, ts);
      return true;
    }
    return false;
  }

  listRecentEvents(limit = 100): SecurityEvent[] {
    return this.events.slice(-limit);
  }

  evaluateAlerts(auditChain: AuditChainVerificationResult, now = Date.now()): SecurityAlert[] {
    const alerts: SecurityAlert[] = [];
    const fiveMinAgo = now - 5 * 60 * 1000;
    const oneMinAgo = now - 60 * 1000;
    const oneHourAgo = now - 60 * 60 * 1000;

    // 1. Audit chain tampered (SV-20 / SEC-T12)
    if (!auditChain.ok) {
      alerts.push({
        id: `sec-audit-tamper-${auditChain.brokenIndex ?? 0}`,
        kind: 'audit_chain_tampered',
        severity: 'critical',
        message: `Integritas rantai audit gagal pada baris #${auditChain.brokenIndex ?? '?'}: ${auditChain.reason || 'hash tidak cocok'}`,
        triggered_at: now,
        detail: { ...auditChain }
      });
    }

    // 2. >= 5 gagal login dalam 5 menit (SV-21)
    const loginFailsByIp = new Map<string, number>();
    for (const ev of this.events) {
      if (ev.kind === 'login_failed' && ev.ts >= fiveMinAgo) {
        const key = ev.ip || ev.actor || 'unknown';
        loginFailsByIp.set(key, (loginFailsByIp.get(key) ?? 0) + 1);
      }
    }
    for (const [source, count] of loginFailsByIp.entries()) {
      if (count >= 5) {
        alerts.push({
          id: `sec-bruteforce-${source}`,
          kind: 'brute_force_login',
          severity: 'warning',
          message: `${count} percobaan login gagal dalam 5 menit dari ${source}`,
          triggered_at: now,
          detail: { source, count }
        });
      }
    }

    // 3. Admin login dari IP baru (SV-21)
    for (const ev of this.events) {
      if (ev.kind === 'admin_new_ip' && ev.ts >= oneHourAgo) {
        alerts.push({
          id: `sec-admin-ip-${ev.id}`,
          kind: 'admin_new_ip',
          severity: 'warning',
          message: `Login Admin (${ev.actor || 'admin'}) dari alamat IP baru: ${ev.ip || 'unknown'}`,
          triggered_at: ev.ts,
          detail: ev.detail
        });
      }
    }

    // 4. Replay nonce terdeteksi >= 1 (SC-21)
    const replays = this.events.filter((e) => e.kind === 'replay_detected' && e.ts >= oneHourAgo);
    if (replays.length >= 1) {
      const latest = replays[replays.length - 1];
      alerts.push({
        id: `sec-replay-${latest.id}`,
        kind: 'replay_detected',
        severity: 'critical',
        message: `Percobaan replay permintaan bertanda tangan terdeteksi (${replays.length}x)`,
        triggered_at: latest.ts,
        detail: { count: replays.length, actor: latest.actor, ip: latest.ip }
      });
    }

    // 5. >= 5 bad_signature per menit (SC-21)
    const badSigs = this.events.filter((e) => e.kind === 'bad_signature' && e.ts >= oneMinAgo);
    if (badSigs.length >= 5) {
      alerts.push({
        id: `sec-badsig-${now}`,
        kind: 'bad_signature_spike',
        severity: 'warning',
        message: `Lonjakan tanda tangan tidak valid (${badSigs.length}x dalam 1 menit)`,
        triggered_at: now,
        detail: { count: badSigs.length }
      });
    }

    return alerts;
  }
}
