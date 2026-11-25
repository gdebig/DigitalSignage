import type { Capabilities, Manifest, PinVerifier, Policy } from '../src/types.js';

export const TEST_KEYS = {
  node: {
    privateKeyPem: `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgdrD/5Xz1ELkN7ZrB
5HRCWVQJTlAJSa2xzyePzwEjdrKhRANCAATt8dK+Sple+Z1kz5UoSrk89CMeutqg
cy50mtkXOqD0ScIkP+2psL2FeVmeNx4Oq8Yx6g1zai09Eb2HuwzC0VXN
-----END PRIVATE KEY-----`,
    publicKeyPem: `-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE7fHSvkqZXvmdZM+VKEq5PPQjHrra
oHMudJrZFzqg9EnCJD/tqbC9hXlZnjceDqvGMeoNc2otPRG9h7sMwtFVzQ==
-----END PUBLIC KEY-----`
  },
  server: {
    kid: 'srv-key-2026',
    privateKeyPem: `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQghJWRt5wbQ9fxftxB
DbEiH86TJcFhR4JzVzR7LL3qr+ehRANCAASHCAQJe5us/9PI6R6fBzbkxMEdr6lY
bs4ek4k77nKsS7GFZicoEALxfTZzUoXRtsTdXEbeqmgB5oyUaZ6d56MJ
-----END PRIVATE KEY-----`,
    publicKeyPem: `-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEhwgECXubrP/TyOkenwc25MTBHa+p
WG7OHpOJO+5yrEuxhWYnKBAC8X02c1KF0bbE3VxG3qpoAeaMlGmeneejCQ==
-----END PUBLIC KEY-----`
  }
};

export const SAMPLE_CAPABILITIES: Capabilities = {
  codecs: ['h264', 'hevc'],
  max_resolution: [3840, 2160],
  audio_out: 'hdmi',
  hls: true,
  webrtc: false,
  service_worker: false,
  wake_lock: false,
  mediacaps: {
    h264_2160: 'smooth',
    hevc_2160: 'smooth'
  }
};

export const SAMPLE_PIN_VERIFIER: PinVerifier = {
  alg: 'pbkdf2-sha256',
  iter: 600000,
  salt: 'dGVzdC1zYWx0LTEyMzQ1Njc4',
  hash: 'dGVzdC1oYXNoLTEyMzQ1Njc4OTAxMjM0NTY3ODkwMTIzNA'
};

export const SAMPLE_POLICY: Policy = {
  domain_allowlist: ['organization.internal', 'youtube.com'],
  heartbeat_s: 30,
  download_parallel: 2,
  download_window: null,
  volume: 80,
  free_space_min: '10%'
};

export const SAMPLE_MANIFEST_UNIX: Omit<Manifest, 'sig'> = {
  version: 'manifest-v1-hash-abc12345',
  screen: {
    name: 'Lobby-Display-01',
    orientation: 'landscape',
    timezone: 'Asia/Jakarta'
  },
  root: 'item-playlist-root',
  items: {
    'item-playlist-root': {
      id: 'item-playlist-root',
      type: 'playlist',
      priority: 0,
      children: ['item-img-01', 'item-video-02']
    },
    'item-img-01': {
      id: 'item-img-01',
      type: 'image',
      priority: 0,
      duration: 10,
      asset_id: 'asset-img-01'
    },
    'item-video-02': {
      id: 'item-video-02',
      type: 'video',
      priority: 1,
      asset_id: 'asset-video-02'
    }
  },
  assets: {
    'asset-img-01': {
      url: '/api/v1/player/assets/asset-img-01',
      size: 1048576,
      sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      mime: 'image/jpeg'
    },
    'asset-video-02': {
      url: '/api/v1/player/assets/asset-video-02',
      size: 20971520,
      sha256: 'b5bb9d8014a0f9b1d61e21e796d78dccdf1352f23cd32812f4850b878ae4944c',
      mime: 'video/mp4'
    }
  },
  pin_verifier: SAMPLE_PIN_VERIFIER,
  policy: SAMPLE_POLICY,
  keys: [
    {
      kid: TEST_KEYS.server.kid,
      jwk: {
        kty: 'EC',
        crv: 'P-256',
        x: 'hwgECXubrP_TyOkenwc25MTBHa-pWG7OHpOJO-5yrEs',
        y: 'cUVmJygQAvF9NnNShdG2xN1cRt6qaAHmjJRpnp3nowk'
      }
    }
  ]
};
