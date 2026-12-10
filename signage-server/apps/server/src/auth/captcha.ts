import { randomUUID } from 'node:crypto';

interface CaptchaRecord {
  id: string;
  text: string;
  expiresAt: number;
}

export class CaptchaService {
  private store = new Map<string, CaptchaRecord>();
  private chars = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

  constructor() {
    // Periodic cleanup of expired captchas every minute
    const timer = setInterval(() => {
      const now = Date.now();
      for (const [id, record] of this.store.entries()) {
        if (record.expiresAt < now) {
          this.store.delete(id);
        }
      }
    }, 60000);
    timer.unref();
  }

  generate(): { id: string; svg: string } {
    let text = '';
    for (let i = 0; i < 5; i++) {
      const idx = Math.floor(Math.random() * this.chars.length);
      text += this.chars[idx];
    }

    const id = randomUUID();
    this.store.set(id, {
      id,
      text,
      expiresAt: Date.now() + 5 * 60 * 1000 // 5 minutes validity
    });

    const width = 220;
    const height = 68;
    const colors = ['#38bdf8', '#34d399', '#f472b6', '#facc15', '#a78bfa', '#fb923c', '#e2e8f0'];

    // Random noise lines
    let lines = '';
    for (let i = 0; i < 4; i++) {
      const x1 = Math.floor(Math.random() * width);
      const y1 = Math.floor(Math.random() * height);
      const x2 = Math.floor(Math.random() * width);
      const y2 = Math.floor(Math.random() * height);
      const col = colors[i % colors.length];
      lines += `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${col}" stroke-width="1.5" opacity="0.28"/>`;
    }

    // Random noise dots
    let dots = '';
    for (let i = 0; i < 24; i++) {
      const cx = Math.floor(Math.random() * width);
      const cy = Math.floor(Math.random() * height);
      const r = (Math.random() * 1.4 + 0.5).toFixed(1);
      const col = colors[i % colors.length];
      dots += `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${col}" opacity="0.32"/>`;
    }

    // Distorted character glyphs with generous safe margins (never clipped)
    let charElements = '';
    for (let i = 0; i < text.length; i++) {
      const char = text[i];
      const x = Number((28 + i * 41 + (Math.random() * 6 - 3)).toFixed(1));
      const y = Number((44 + (Math.random() * 6 - 3)).toFixed(1));
      const rot = Math.floor(Math.random() * 24 - 12);
      const col = colors[Math.floor(Math.random() * colors.length)];
      const fontSize = Math.floor(Math.random() * 5 + 26);
      charElements += `<text x="${x}" y="${y}" font-family="ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace" font-weight="900" font-size="${fontSize}" fill="${col}" transform="rotate(${rot} ${x} ${y})" text-anchor="middle">${char}</text>`;
    }

    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" preserveAspectRatio="xMidYMid meet" style="width:100%;height:auto;max-width:${width}px;background:#090d16;border-radius:4px;user-select:none;display:block;"><rect width="100%" height="100%" fill="#090d16" rx="4"/>${lines}${dots}${charElements}</svg>`;

    return { id, svg };
  }

  verify(id: string | undefined, answer: string | undefined): boolean {
    if (!id || !answer) return false;
    const record = this.store.get(id);
    if (!record) return false;
    // Delete immediately to prevent replay attack
    this.store.delete(id);
    if (record.expiresAt < Date.now()) return false;
    return record.text.toUpperCase() === answer.trim().toUpperCase();
  }
}
