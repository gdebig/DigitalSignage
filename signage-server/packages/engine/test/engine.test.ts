import { describe, it, expect } from 'vitest';
import {
  parseRRuleString,
  isRRuleActive,
  resolveManifestItems,
  getPlaybackState
} from '../src/index.js';
import type { Manifest } from '@signage/protocol';

describe('Signage Engine Suite', () => {
  describe('RRULE Parser and Evaluator', () => {
    it('parses RRULE string correctly', () => {
      const parsed = parseRRuleString('RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR;BYHOUR=9,10,11');
      expect(parsed.freq).toBe('WEEKLY');
      expect(parsed.byDay).toEqual(['MO', 'WE', 'FR']);
      expect(parsed.byHour).toEqual([9, 10, 11]);
    });

    it('evaluates active status according to weekday and timezone', () => {
      // 2026-11-23 was Monday
      const mondayTs = new Date('2026-11-23T10:00:00Z').getTime();
      const tuesdayTs = new Date('2026-11-24T10:00:00Z').getTime();

      const rule = 'FREQ=WEEKLY;BYDAY=MO;BYHOUR=10';
      expect(isRRuleActive(rule, mondayTs, 0, 'UTC')).toBe(true);
      expect(isRRuleActive(rule, tuesdayTs, 0, 'UTC')).toBe(false);
    });
  });

  describe('Manifest & Playlist Resolver', () => {
    const mockManifest: Manifest = {
      version: 'v1',
      screen: {
        name: 'Screen1',
        orientation: 'landscape',
        timezone: 'UTC'
      },
      root: 'root-playlist',
      items: {
        'root-playlist': {
          id: 'root-playlist',
          type: 'playlist',
          priority: 0,
          children: ['low-pri-image', 'high-pri-alert', 'scheduled-video']
        },
        'low-pri-image': {
          id: 'low-pri-image',
          type: 'image',
          priority: 10,
          duration: 10
        },
        'high-pri-alert': {
          id: 'high-pri-alert',
          type: 'image',
          priority: 100,
          duration: 5,
          schedule: {
            start: '2026-11-20T00:00:00Z',
            end: '2026-11-25T00:00:00Z'
          }
        },
        'scheduled-video': {
          id: 'scheduled-video',
          type: 'video',
          priority: 50,
          duration: 30,
          schedule: {
            start: '2026-12-01T00:00:00Z' // in the future
          }
        }
      },
      assets: {},
      pin_verifier: { alg: 'pbkdf2-sha256', iter: 600000, salt: 's', hash: 'h' },
      policy: {
        domain_allowlist: [],
        heartbeat_s: 30,
        download_parallel: 2,
        download_window: null,
        volume: 100,
        free_space_min: '5GB'
      },
      keys: [],
      sig: { kid: 'k1', alg: 'ES256', value: 's' }
    };

    it('resolves active items filtering out expired/future schedules and sorting by priority', () => {
      const currentTs = new Date('2026-11-24T12:00:00Z').getTime();
      const resolved = resolveManifestItems(mockManifest, { timestamp: currentTs });

      expect(resolved.length).toBe(2);
      expect(resolved[0].id).toBe('high-pri-alert'); // priority 100
      expect(resolved[1].id).toBe('low-pri-image'); // priority 10
    });

    it('cycles between equal priority items accurately', () => {
      const items = [
        { id: 'item1', type: 'image' as const, priority: 10, duration: 10 },
        { id: 'item2', type: 'image' as const, priority: 10, duration: 20 }
      ];

      // At 5 seconds: item1 playing, 5s remaining
      const state1 = getPlaybackState(items, 5);
      expect(state1.current?.id).toBe('item1');
      expect(state1.remainingSeconds).toBe(5);

      // At 15 seconds: item2 playing (10s in), 10s remaining
      const state2 = getPlaybackState(items, 15);
      expect(state2.current?.id).toBe('item2');
      expect(state2.remainingSeconds).toBe(15);
    });
  });
});
