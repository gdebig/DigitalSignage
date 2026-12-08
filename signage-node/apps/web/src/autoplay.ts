export interface AutoplayVideoLike {
  volume: number;
  muted: boolean;
  play(): Promise<void> | undefined;
}

export interface AutoplayBadgeLike {
  style: { display: string };
}

export type AutoplayOutcome = 'playing_with_audio' | 'playing_muted_fallback' | 'aborted';

/**
 * N0-7: Mencoba memutar video bersuara otomatis terlebih dahulu (berhasil otomatis di Chromium kiosk
 * dengan `--autoplay-policy=no-user-gesture-required`). Bila kebijakan browser menolak suara,
 * jatuh dengan aman ke pemutaran bisu + tampilkan lencana unmute (`#audio-unmute-badge`).
 */
export async function attemptVideoAutoplay(
  video: AutoplayVideoLike,
  audioBadge: AutoplayBadgeLike | null,
  hasUserInteracted: boolean,
  defaultVolume = 0.8
): Promise<AutoplayOutcome> {
  video.volume = defaultVolume;
  video.muted = false;

  const playPromise = video.play();
  if (playPromise === undefined) {
    if (audioBadge) audioBadge.style.display = 'none';
    return 'playing_with_audio';
  }

  try {
    await playPromise;
    if (audioBadge) {
      audioBadge.style.display = 'none';
    }
    return 'playing_with_audio';
  } catch (err: any) {
    if (err && err.name === 'AbortError') {
      return 'aborted';
    }
    video.muted = true;
    try {
      const mutedPlay = video.play();
      if (mutedPlay) {
        await mutedPlay;
      }
    } catch {
      // Abaikan kegagalan sekunder; scheduler/renderer menangani error elemen media
    }
    if (!hasUserInteracted && audioBadge) {
      audioBadge.style.display = 'flex';
    }
    return 'playing_muted_fallback';
  }
}
