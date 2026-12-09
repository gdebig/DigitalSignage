import { z } from 'zod';
import { PAIRING_CODE_LENGTH } from './constants.js';

export const screenOrientationSchema = z.enum(['landscape', 'portrait']);

export const nodeStateSchema = z.enum(['playing', 'locked', 'offline', 'emergency', 'frozen']);

export const commandKindSchema = z.enum([
  'cmd.reload',
  'cmd.restart',
  'cmd.screenshot',
  'cmd.freeze',
  'cmd.logs',
  'cmd.check',
  'cmd.rename',
  'cmd.reset',
  'cmd.migrate',
  'cmd.power',
  'cmd.token.rotate'
]);

export const eventKindSchema = z.enum([
  'fullscreen_exit',
  'pin_fail',
  'asset_fail',
  'crash',
  'net_change',
  'manifest_reject',
  'entry_skipped',
  'clock_skew',
  'update_fail',
  // Protocol v1.1 additions (§4)
  'identity_unknown',
  'identity_revoked',
  'asset_corrupt',
  'disk_low',
  'watchdog_restart',
  'update_rollback',
  'render_error'
]);

export const authErrorCodeSchema = z.enum([
  'bad_request_auth',
  'clock_skew',
  'device_not_found',
  'device_revoked',
  'invalid_token',
  'bad_signature',
  'nonce_reused',
  'device_not_paired'
]);

export const authErrorBodySchema = z.object({
  error: z.string().min(1),
  code: authErrorCodeSchema,
  server_time: z.number().int().positive()
});

export const healthzResponseSchema = z.object({
  status: z.enum(['pass', 'fail']),
  timestamp: z.number().int().positive(),
  database: z.enum(['connected', 'down']),
  uptime_s: z.number().int().nonnegative().optional(),
  sig_ver: z.array(z.number().int().positive()).optional()
});

export const capabilitiesSchema = z.object({
  codecs: z.array(z.string()),
  max_resolution: z.tuple([z.number(), z.number()]),
  audio_out: z.enum(['hdmi', 'analog', 'none']),
  hls: z.boolean(),
  webrtc: z.boolean(),
  service_worker: z.boolean(),
  wake_lock: z.boolean(),
  mediacaps: z.record(z.string())
});

export const wsEnvelopeSchema = z.object({
  v: z.number().int().min(1),
  t: z.string().min(1),
  id: z.string().uuid().or(z.string().min(1)),
  ts: z.number().int().positive(),
  seq: z.number().int().positive().optional(),
  p: z.any()
});

export const helloPayloadSchema = z.object({
  device_id: z.string().min(1),
  ts: z.number().int().positive(),
  nonce: z.string().min(1),
  sig: z.string().min(1),
  player_version: z.string().min(1),
  platform: z.string().min(1),
  mode: z.string().min(1),
  capabilities: capabilitiesSchema
});

export const welcomePayloadSchema = z.object({
  server_time: z.number().int().positive(),
  heartbeat_s: z.number().int().positive(),
  manifest_version: z.string().min(1),
  session_id: z.string().min(1).optional(),
  sig_ver: z.number().int().positive().optional()
});

export const displayPowerDesiredSchema = z.enum(['on', 'standby', 'unknown']);
export const displayPowerActualSchema = z.enum(['on', 'standby', 'absent', 'unknown']);
export const displayPowerStatusSchema = z.object({
  desired: displayPowerDesiredSchema,
  actual: displayPowerActualSchema
});

export const statusPayloadSchema = z.object({
  state: nodeStateSchema,
  now_playing: z.string().nullable(),
  free_bytes: z.number().int().nonnegative(),
  failed_assets: z.array(z.string()),
  display: displayPowerStatusSchema.optional()
});

export const heartbeatPayloadSchema = z.object({
  state: nodeStateSchema,
  manifest_version: z.string().min(1),
  app_version: z.string().min(1),
  now_playing: z.string().nullable(),
  free_bytes: z.number().int().nonnegative(),
  cpu: z.number().min(0).max(100),
  mem: z.number().min(0).max(100),
  error_count: z.number().int().nonnegative(),
  mode: z.string().min(1),
  uptime_s: z.number().int().nonnegative(),
  display: displayPowerStatusSchema.optional()
});

export const ackPayloadSchema = z.object({
  server_time: z.number().int().positive().optional(),
  manifest_version: z.string().optional(),
  cmd_pending: z.boolean().optional()
});

export const manifestChangedPayloadSchema = z.object({
  version: z.string().min(1)
});

export const commandPayloadSchema = z.object({
  cmd: commandKindSchema,
  params: z.record(z.any()).optional(),
  sig: z.object({
    kid: z.string().min(1),
    alg: z.literal('ES256'),
    value: z.string().min(1)
  })
});

export const eventPayloadSchema = z.object({
  kind: eventKindSchema,
  detail: z.record(z.any())
});

export const byePayloadSchema = z.object({
  reason: z.enum(['revoked', 'frozen', 'upgrade'])
});

export const pinVerifierSchema = z.object({
  alg: z.literal('pbkdf2-sha256'),
  iter: z.number().int().min(10000),
  salt: z.string().min(1),
  hash: z.string().min(1)
});

export const powerWindowSchema = z.object({
  days: z.array(z.enum(['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'])).optional(),
  on: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  off: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)
});

export const powerPolicySchema = z.object({
  windows: z.array(powerWindowSchema),
  tz: z.string().min(1)
});

export const policySchema = z.object({
  domain_allowlist: z.array(z.string()),
  heartbeat_s: z.number().int().positive(),
  download_parallel: z.number().int().positive(),
  download_window: z
    .object({
      start: z.string(),
      end: z.string()
    })
    .nullable(),
  volume: z.number().min(0).max(100),
  free_space_min: z.string().min(1),
  power: powerPolicySchema.optional(),
  screenshots: z.boolean().optional()
});

export const manifestAssetSchema = z.object({
  url: z.string().min(1),
  size: z.number().int().nonnegative(),
  sha256: z.string().length(64),
  mime: z.string().min(1)
});

export const manifestItemScheduleSchema = z.object({
  rrule: z.string().optional(),
  start: z.string().optional(),
  end: z.string().optional()
});

export const manifestItemSchema = z.object({
  id: z.string().min(1),
  type: z.enum([
    'image',
    'video',
    'animation',
    'web',
    'youtube',
    'hls',
    'widget',
    'doc',
    'playlist'
  ]),
  duration: z.number().positive().optional(),
  asset_id: z.string().optional(),
  url: z.string().optional(),
  priority: z.number().int(),
  schedule: manifestItemScheduleSchema.optional(),
  valid_from: z.string().optional(),
  valid_to: z.string().optional(),
  target: z.record(z.any()).optional(),
  children: z.array(z.string()).optional(),
  meta: z.record(z.any()).optional()
});

export const signingKeyInfoSchema = z.object({
  kid: z.string().min(1),
  jwk: z.record(z.any())
});

export const manifestSchema = z.object({
  version: z.string().min(1),
  screen_id: z.string().min(1).optional(),
  serial: z.number().int().positive().optional(),
  issued_at: z.number().int().positive().optional(),
  rollback_to: z.number().int().positive().optional(),
  screen: z.object({
    name: z.string(),
    orientation: screenOrientationSchema,
    timezone: z.string()
  }),
  root: z.string().min(1),
  items: z.record(manifestItemSchema),
  assets: z.record(manifestAssetSchema),
  pin_verifier: pinVerifierSchema,
  policy: policySchema,
  keys: z.array(signingKeyInfoSchema),
  sig: z.object({
    kid: z.string().min(1),
    alg: z.literal('ES256'),
    value: z.string().min(1)
  })
});

export const updatesResponseSchema = z.object({
  version: z.string().min(1),
  notes: z.string(),
  pub_date: z.string(),
  url: z.string().url(),
  signature: z.string().min(1)
});

export const pairingRegisterRequestSchema = z.object({
  node_name: z.string().min(1),
  pin_verifier: pinVerifierSchema,
  public_key: z.record(z.any()),
  platform: z.string().min(1),
  mode: z.string().min(1),
  version: z.string().min(1),
  capabilities: capabilitiesSchema,
  enrollment_token: z.string().min(1).optional()
});

export const pairingRegisterResponseSchema = z.object({
  device_id: z.string().uuid().or(z.string().min(1)),
  pairing_code: z.string().length(PAIRING_CODE_LENGTH),
  qr_token: z.string().min(1),
  poll_token: z.string().min(1),
  expires_in: z.number().int().positive(),
  key_fingerprint: z.string().min(1).optional()
});
