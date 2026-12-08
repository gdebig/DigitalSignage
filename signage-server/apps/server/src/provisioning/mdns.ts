export interface AvahiServiceOptions {
  name?: string;
  port?: number;
  caFingerprint?: string;
  protocolVersion?: string;
}

function escapeXml(raw: string): string {
  return String(raw)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * S2-4: Menghasilkan deskriptor layanan mDNS Avahi `_signage._tcp`
 * agar node baru (`N1-8`) dapat menemukan server secara otomatis di LAN.
 */
export function renderAvahiServiceXml(options: AvahiServiceOptions = {}): string {
  const name = escapeXml(options.name || 'Digital Signage Server (%h)');
  const port = Number.isFinite(options.port) && (options.port as number) > 0 ? Math.floor(options.port as number) : 443;
  const protoVer = escapeXml(options.protocolVersion || '1.2');
  const txtLines = [`    <txt-record>path=/</txt-record>`, `    <txt-record>version=${protoVer}</txt-record>`];
  if (options.caFingerprint && /^[0-9a-f]{64}$/i.test(options.caFingerprint.trim())) {
    txtLines.push(`    <txt-record>ca_fp=${options.caFingerprint.trim().toLowerCase()}</txt-record>`);
  }

  return `<?xml version="1.0" standalone='no'?>
<!DOCTYPE service-group SYSTEM "avahi-service.dtd">
<service-group>
  <name replace-wildcards="yes">${name}</name>
  <service>
    <type>_signage._tcp</type>
    <port>${port}</port>
${txtLines.join('\n')}
  </service>
</service-group>
`;
}
