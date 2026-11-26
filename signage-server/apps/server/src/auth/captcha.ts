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

    const colors = ['#38bdf8', '#34d399', '#f472b6', '#facc15', '#a78bfa', '#fb923c', '#e2e8f0'];

    // Random noise lines
    let lines = '';
    for (let i = 0; i < 4; i++) {
      const x1 = Math.floor(Math.random() * 160);
      const y1 = Math.floor(Math.random() * 50);
      const x2 = Math.floor(Math.random() * 160);
      const y2 = Math.floor(Math.random() * 50);
      const col = colors[i % colors.length];
      lines += `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${col}" stroke-width="1.5" opacity="0.35"/>`;
    }

    // Random noise dots
    let dots = '';
    for (let i = 0; i < 25; i++) {
      const cx = Math.floor(Math.random() * 160);
      const cy = Math.floor(Math.random() * 50);
      const r = (Math.random() * 1.5 + 0.5).toFixed(1);
      const col = colors[i % colors.length];
      dots += `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${col}" opacity="0.4"/>`;
    }

    // Distorted character glyphs
    let charElements = '';
    for (let i = 0; i < text.length; i++) {
      const char = text[i];
      const x = 22 + i * 26 + (Math.random() * 4 - 2);
      const y = 33 + (Math.random() * 4 - 2);
      const rot = Math.floor(Math.random() * 36 - 18);
      const col = colors[Math.floor(Math.random() * colors.length)];
      const fontSize = Math.floor(Math.random() * 6 + 24);
      charElements += `<text x="${x}" y="${y}" font-family="monospace, sans-serif" font-weight="900" font-size="${fontSize}" fill="${col}" transform="rotate(${rot}, ${x}, ${y})" text-anchor="middle" letter-spacing="2">${char}</text>`;
    }

    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="50" viewBox="0 0 160 50" style="background:#090d16;border-radius:4px;user-select:none;display:block;"><rect width="100%" height="100%" fill="#090d16" rx="4"/>${lines}${dots}${charElements}</svg>`;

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
