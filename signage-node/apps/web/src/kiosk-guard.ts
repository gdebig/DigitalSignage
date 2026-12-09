/**
 * SN1-5 / ND-14 / SEC-T38: Blokir pintasan keluar kiosk, klik kanan, dan drag-drop berkas/URL.
 * Catatan: `Ctrl+S` tetap diteruskan agar gerbang PIN ND-08 dapat menanganinya.
 */
export interface KeyEventLike {
  key?: string;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  metaKey?: boolean;
}

const BLOCKED_CTRL_KEYS = new Set(['l', 't', 'n', 'w', 'u', 'p', 'o', 'h', 'j']);
const BLOCKED_CTRL_SHIFT_KEYS = new Set(['i', 'j', 'c', 'n', 'q', 'delete']);

export function shouldBlockKioskShortcut(ev: KeyEventLike): boolean {
  const key = String(ev.key || '');
  const lower = key.toLowerCase();

  if (key === 'F11' || key === 'F12' || key === 'F5') {
    return true;
  }
  if (ev.altKey && (key === 'F4' || lower === 'tab' || key === 'ArrowLeft' || key === 'ArrowRight')) {
    return true;
  }
  if (ev.ctrlKey && ev.altKey && (lower === 't' || lower === 'delete')) {
    return true;
  }
  if (ev.ctrlKey && ev.shiftKey && BLOCKED_CTRL_SHIFT_KEYS.has(lower)) {
    return true;
  }
  if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && BLOCKED_CTRL_KEYS.has(lower)) {
    return true;
  }
  return false;
}

export function installKioskEscapeGuard(doc: Document): () => void {
  const onKeyDown = (ev: KeyboardEvent) => {
    if (shouldBlockKioskShortcut(ev)) {
      ev.preventDefault();
      ev.stopPropagation();
    }
  };
  const onPrevent = (ev: Event) => {
    ev.preventDefault();
    ev.stopPropagation();
  };

  doc.addEventListener('keydown', onKeyDown, true);
  doc.addEventListener('contextmenu', onPrevent, true);
  doc.addEventListener('dragover', onPrevent, true);
  doc.addEventListener('drop', onPrevent, true);

  return () => {
    doc.removeEventListener('keydown', onKeyDown, true);
    doc.removeEventListener('contextmenu', onPrevent, true);
    doc.removeEventListener('dragover', onPrevent, true);
    doc.removeEventListener('drop', onPrevent, true);
  };
}
