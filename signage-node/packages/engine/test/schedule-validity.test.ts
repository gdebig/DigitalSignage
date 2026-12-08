import { describe, it, expect } from 'vitest';
import type { Manifest, ManifestItem } from '@signage/protocol';
import { isItemActive, isRRuleActive, resolveManifestItems } from '../src/index.js';
import { ClockManager, Scheduler } from '../../player-core/src/index.js';

describe('N2-1 — Konsumsi Jadwal (schedule) & Masa Berlaku (valid_from/valid_to) via packages/engine', () => {
  it('enforces valid_from / valid_to independently and combined (AND) with schedule{rrule,start,end} in screen timezone', () => {
    const promoItem: ManifestItem = {
      id: 'item-promo',
      type: 'image',
      priority: 20,
      duration: 15,
      valid_from: '2026-06-01T00:00:00Z',
      valid_to: '2026-06-30T23:59:59Z',
      schedule: {
        // Senin-Jumat jam 08:00-10:59 WIB (UTC+7) -> 01:00-03:59 UTC
        rrule: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=8,9,10',
        start: '2026-01-01T00:00:00Z',
        end: '2026-12-31T23:59:59Z'
      }
    };

    // 1. Sebelum valid_from (Senin 2026-05-25 09:00 WIB = 02:00 UTC) -> TIDAK aktif walau rrule cocok
    expect(isItemActive(promoItem, Date.parse('2026-05-25T02:00:00Z'), 'Asia/Jakarta')).toBe(false);

    // 2. Dalam valid_from..valid_to DAN cocok rrule (Senin 2026-06-08 09:30 WIB = 02:30 UTC) -> AKTIF
    expect(isItemActive(promoItem, Date.parse('2026-06-08T02:30:00Z'), 'Asia/Jakarta')).toBe(true);

    // 3. Dalam valid_from..valid_to tapi di luar jam rrule (Senin 2026-06-08 15:00 WIB = 08:00 UTC) -> TIDAK aktif
    expect(isItemActive(promoItem, Date.parse('2026-06-08T08:00:00Z'), 'Asia/Jakarta')).toBe(false);

    // 4. Sesudah valid_to (Senin 2026-07-06 09:00 WIB = 02:00 UTC) -> TIDAK aktif walau rrule cocok
    expect(isItemActive(promoItem, Date.parse('2026-07-06T02:00:00Z'), 'Asia/Jakarta')).toBe(false);

    // 5. Item hanya dengan valid_from/valid_to (tanpa schedule)
    const validityOnly: ManifestItem = {
      id: 'item-valid-only',
      type: 'image',
      priority: 10,
      duration: 10,
      valid_from: '2026-06-10T00:00:00Z',
      valid_to: '2026-06-12T00:00:00Z'
    };
    expect(isItemActive(validityOnly, Date.parse('2026-06-09T23:59:59Z'), 'UTC')).toBe(false);
    expect(isItemActive(validityOnly, Date.parse('2026-06-11T12:00:00Z'), 'UTC')).toBe(true);
    expect(isItemActive(validityOnly, Date.parse('2026-06-12T00:00:01Z'), 'UTC')).toBe(false);

    // 6. Fail-closed bila valid_from/valid_to korup
    const badValid: ManifestItem = {
      id: 'item-bad',
      type: 'image',
      priority: 10,
      valid_from: 'not-a-valid-date'
    };
    expect(isItemActive(badValid, Date.parse('2026-06-11T12:00:00Z'), 'UTC')).toBe(false);

    // 7. Normalisasi jam tengah malam (00:xx UTC) pada BYHOUR=0
    expect(isRRuleActive('FREQ=DAILY;BYHOUR=0', Date.parse('2026-06-11T00:15:00Z'), 0, 'UTC')).toBe(true);
  });

  it('Scheduler switches live items automatically across valid_from/valid_to and schedule windows, falling back to null when none eligible', () => {
    let fakeNowMs = Date.parse('2026-06-08T02:30:00Z'); // Senin 09:30 WIB (promo aktif)
    const clock = new ClockManager(() => fakeNowMs);

    const manifest: Manifest = {
      version: 'golden-s21',
      screen: { name: 'Lobby-JKT', orientation: 'landscape', timezone: 'Asia/Jakarta' },
      root: 'root-playlist',
      items: {
        'root-playlist': {
          id: 'root-playlist',
          type: 'playlist',
          priority: 0,
          children: ['item-promo', 'item-regular']
        },
        'item-promo': {
          id: 'item-promo',
          type: 'image',
          priority: 20,
          duration: 15,
          valid_from: '2026-06-01T00:00:00Z',
          valid_to: '2026-06-30T23:59:59Z',
          schedule: {
            rrule: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=8,9,10'
          }
        },
        'item-regular': {
          id: 'item-regular',
          type: 'video',
          priority: 10,
          duration: 30,
          valid_from: '2026-06-01T00:00:00Z',
          valid_to: '2026-07-01T00:00:00Z'
        }
      },
      assets: {},
      pin_verifier: { alg: 'pbkdf2-sha256', iter: 600000, salt: 's', hash: 'h' },
      policy: {
        domain_allowlist: [],
        heartbeat_s: 30,
        download_parallel: 2,
        download_window: null,
        volume: 80,
        free_space_min: '10%'
      },
      keys: [],
      sig: { kid: 'k1', alg: 'ES256', value: 'sig' }
    };

    const transitions: Array<string | null> = [];
    const scheduler = new Scheduler(clock, {
      onItemChange: (item) => transitions.push(item ? item.id : null)
    });

    scheduler.setManifest(manifest);
    // 09:30 WIB -> item-promo (priority 20) menang
    expect(scheduler.getCurrentItem()?.id).toBe('item-promo');

    // Lompat ke 14:00 WIB (di luar BYHOUR promo) -> otomatis beralih ke item-regular
    fakeNowMs = Date.parse('2026-06-08T07:00:00Z');
    scheduler.evaluate();
    expect(scheduler.getCurrentItem()?.id).toBe('item-regular');

    // Lompat melewati valid_to kedua item (2026-07-05) -> resolveManifestItems kosong & scheduler beralih ke null (fallback)
    fakeNowMs = Date.parse('2026-07-05T02:30:00Z');
    expect(resolveManifestItems(manifest, { timestamp: fakeNowMs })).toEqual([]);
    scheduler.evaluate();
    expect(scheduler.getCurrentItem()).toBeNull();

    expect(transitions).toEqual(['item-promo', 'item-regular', null]);
  });
});
