import { z } from 'zod';
import { displayPowerStatusSchema, nodeStateSchema } from '@signage/protocol';

export const MAX_JSON_DEPTH = 8;
export const MAX_EVENT_DETAIL_BYTES = 4096;
export const MAX_PLAYER_REST_BODY_BYTES = 256 * 1024; // 256 KiB (SC-09)
export const MAX_PLAYER_UPLOAD_BODY_BYTES = 3 * 1024 * 1024; // ~2 MiB image + base64/JSON wrapper (SC-09)

/**
 * SC-10: Menghitung kedalaman bersarang maksimum suatu nilai JSON (batas wajib ≤ 8).
 */
export function getJsonDepth(value: unknown, current = 0): number {
  if (current > MAX_JSON_DEPTH) {
    return current;
  }
  if (value === null || typeof value !== 'object') {
    return current;
  }
  if (Array.isArray(value)) {
    let max = current + 1;
    for (const item of value) {
      const d = getJsonDepth(item, current + 1);
      if (d > max) max = d;
      if (max > MAX_JSON_DEPTH) return max;
    }
    return max;
  }
  let max = current + 1;
  for (const val of Object.values(value as Record<string, unknown>)) {
    const d = getJsonDepth(val, current + 1);
    if (d > max) max = d;
    if (max > MAX_JSON_DEPTH) return max;
  }
  return max;
}

export function isJsonDepthAllowed(value: unknown, maxDepth = MAX_JSON_DEPTH): boolean {
  return getJsonDepth(value) <= maxDepth;
}

/**
 * SC-10: Skema ketat (.strict()) untuk POST /api/v1/player/status
 */
export const playerStatusBodySchema = z
  .object({
    state: nodeStateSchema.optional(),
    now_playing: z.string().max(256).nullable().optional(),
    manifest_version: z.string().max(128).nullable().optional(),
    uptime_s: z.number().nonnegative().nullable().optional(),
    cpu: z.number().min(0).max(100).nullable().optional(),
    mem: z.number().min(0).max(100).nullable().optional(),
    temp_c: z.number().min(-50).max(150).nullable().optional(),
    free_bytes: z.number().nonnegative().nullable().optional(),
    error_count: z.number().int().nonnegative().optional(),
    failed_assets: z.array(z.string().max(128)).max(100).optional(),
    app_version: z.string().max(64).nullable().optional(),
    version: z.string().max(64).nullable().optional(),
    mode: z.string().max(64).nullable().optional(),
    display: displayPowerStatusSchema.nullable().optional(),
    ts: z.number().optional()
  })
  .strict();

/**
 * SC-09 / SC-10: Skema ketat (.strict()) untuk POST /api/v1/player/events
 */
export const playerEventBodySchema = z
  .object({
    id: z.string().max(128).optional(),
    kind: z.string().min(1).max(64),
    detail: z.record(z.unknown()).optional().default({}),
    ts: z.number().optional()
  })
  .strict()
  .refine(
    (v) => Buffer.byteLength(JSON.stringify(v.detail ?? {}), 'utf8') <= MAX_EVENT_DETAIL_BYTES,
    { message: 'event.detail melebihi batas 4 KiB (SC-09)' }
  );

/**
 * SC-09 / SC-10: Skema ketat (.strict()) untuk POST /api/v1/player/uploads
 */
export const playerUploadBodySchema = z
  .object({
    type: z.enum(['screenshot', 'logs']),
    data: z.string().min(1).max(MAX_PLAYER_UPLOAD_BODY_BYTES),
    captured_at: z.number().optional(),
    mime: z.enum(['image/jpeg', 'image/png', 'text/plain']).optional()
  })
  .strict();

/**
 * SC-06 / SC-10: Skema ketat untuk amplop WebSocket node→server.
 */
export const wsInboundEnvelopeSchema = z
  .object({
    v: z.number().int().min(1).max(2),
    t: z.enum(['hello', 'heartbeat', 'status', 'event', 'ack', 'screenshot']),
    id: z.string().max(128).optional(),
    seq: z.number().int().nonnegative().optional(),
    ts: z.number().optional(),
    p: z.record(z.unknown()).optional()
  })
  .strict();
