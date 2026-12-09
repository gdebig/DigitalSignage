import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Manifest, ManifestItem } from '@signage/protocol';
import {
  Renderer,
  escapeHtmlAttr,
  isUrlAllowedByPolicy
} from '../src/renderer.js';
import { createHostServer } from '../../../apps/host/src/server.js';

function makeMockStorage() {
  return {
    getItem: async () => null,
    setItem: async () => {},
    removeItem: async () => {},
    saveAsset: async () => {},
    hasAsset: async () => false,
    getAssetUri: async () => null,
    deleteAsset: async () => {},
    listAssets: async () => []
  };
}

function makeManifest(allowlist: string[], contentProfile?: 'strict' | 'web-enabled'): Manifest {
  return {
    version: 'v1',
    screen: { name: 'Lobby', orientation: 'landscape', timezone: 'Asia/Jakarta' },
    root: 'root',
    items: {},
    assets: {},
    pin_verifier: { alg: 'pbkdf2-sha256', iter: 600000, salt: 's', hash: 'h' },
    policy: {
      domain_allowlist: allowlist,
      heartbeat_s: 30,
      download_parallel: 2,
      download_window: null,
      volume: 80,
      free_space_min: '10%',
      ...(contentProfile ? ({ content_profile: contentProfile } as any) : {})
    },
    keys: [],
    sig: { kid: 'k1', alg: 'ES256', value: 'sig' }
  };
}

describe('SN1-2 — CSP Host, Iframe Sandbox, Sanitasi & Profil Konten strict (ND-11 / ND-12)', () => {
  it('blocks web and youtube items by default under strict profile', async () => {
    const errors: string[] = [];
    const renderer = new Renderer(makeMockStorage(), {
      onRenderError: (_item, reason) => errors.push(reason)
    });
    renderer.setManifest(makeManifest(['dashboard.company.local']));

    const webItem: ManifestItem = {
      id: 'w1',
      type: 'web',
      url: 'https://dashboard.company.local/kpi',
      priority: 1,
      duration: 20
    };
    const ytItem: ManifestItem = {
      id: 'y1',
      type: 'youtube',
      url: 'https://www.youtube.com/embed/dQw4w9WgXcQ',
      priority: 1,
      duration: 20
    };

    const htmlWeb = await renderer.renderItem(webItem);
    const htmlYt = await renderer.renderItem(ytItem);

    expect(htmlWeb).toContain('data-signage-fallback="true"');
    expect(htmlYt).toContain('data-signage-fallback="true"');
    expect(errors).toEqual(['web_disabled_in_strict_profile', 'web_disabled_in_strict_profile']);
  });

  it('enforces https allowlist, HTML attribute escaping, and strict iframe sandbox in web-enabled profile', async () => {
    expect(escapeHtmlAttr('a"b<c>\'&')).toBe('a&quot;b&lt;c&gt;&#39;&amp;');
    expect(isUrlAllowedByPolicy('javascript:alert(1)', ['*'])).toBe(false);
    expect(isUrlAllowedByPolicy('file:///etc/passwd', ['*'])).toBe(false);
    expect(isUrlAllowedByPolicy('http://dashboard.company.local', ['dashboard.company.local'])).toBe(false);
    expect(isUrlAllowedByPolicy('https://evil.example', ['dashboard.company.local'])).toBe(false);
    expect(isUrlAllowedByPolicy('https://sub.company.local/view', ['*.company.local'])).toBe(true);

    const errors: string[] = [];
    const renderer = new Renderer(makeMockStorage(), {
      contentProfile: 'web-enabled',
      onRenderError: (_item, reason) => errors.push(reason)
    });
    renderer.setManifest(makeManifest(['dashboard.company.local']));

    // Domain di luar allowlist atau skema berbahaya -> ditolak ke fallback
    const badHtml = await renderer.renderItem({
      id: 'bad-web',
      type: 'web',
      url: 'https://evil.example/xss',
      priority: 1,
      duration: 10
    });
    expect(badHtml).toContain('data-signage-fallback="true"');
    expect(errors).toContain('url_not_allowed');

    // Domain valid -> iframe sandbox="allow-scripts" tanpa allow-same-origin/popups/forms/top-navigation + referrerpolicy + allow=""
    const okHtml = await renderer.renderItem({
      id: 'ok-web',
      type: 'web',
      url: 'https://dashboard.company.local/panel?a=1&b="x"',
      priority: 1,
      duration: 10
    });
    expect(okHtml).toContain('sandbox="allow-scripts"');
    expect(okHtml).not.toContain('allow-same-origin');
    expect(okHtml).not.toContain('allow-top-navigation');
    expect(okHtml).not.toContain('allow-popups');
    expect(okHtml).not.toContain('allow-forms');
    expect(okHtml).toContain('referrerpolicy="no-referrer"');
    expect(okHtml).toContain('allow=""');
    expect(okHtml).not.toContain('b="x"');
  });

  it('serves ND-11 CSP header (base-uri none, object-src none, frame-ancestors none, connect-src self) from host', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'signage-sn1-2-host-'));
    const webDir = join(dir, 'web');
    const stateDir = join(dir, 'state');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(webDir, { recursive: true });
    writeFileSync(join(webDir, 'index.html'), '<!doctype html><html><head></head><body>ok</body></html>');

    const srv = createHostServer({ stateDir, webDistDir: webDir, port: 0 });
    try {
      const { port } = await srv.start();
      const res = await fetch(`http://127.0.0.1:${port}/`);
      expect(res.status).toBe(200);
      const csp = res.headers.get('content-security-policy') || '';
      expect(csp).toContain("default-src 'self'");
      expect(csp).toContain("connect-src 'self'");
      expect(csp).toContain("object-src 'none'");
      expect(csp).toContain("base-uri 'none'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("frame-src 'self'");
    } finally {
      await srv.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
