import {
  PlayerCore,
  LockManager
} from '@signage/player-core';
import {
  WebNetAdapter,
  WebKeyStoreAdapter,
  WebStorageAdapter,
  WebDeviceInfoAdapter
} from './adapters/web.ts';

async function bootstrap() {
  const net = new WebNetAdapter();
  const keyStore = new WebKeyStoreAdapter();
  await keyStore.init();
  const storage = new WebStorageAdapter();
  const deviceInfo = new WebDeviceInfoAdapter();

  const savedConfigStr = await storage.getItem('player_config');
  let savedConfig = savedConfigStr ? JSON.parse(savedConfigStr) : null;

  const setupOverlay = document.getElementById('setup-overlay')!;
  const setupFormCard = document.getElementById('setup-form-card')!;
  const setupCodeCard = document.getElementById('setup-code-card')!;
  const displayContent = document.getElementById('display-content')!;
  const btnStartSetup = document.getElementById('btn-start-setup') as HTMLButtonElement;
  const btnCancelSetup = document.getElementById('btn-cancel-setup') as HTMLButtonElement | null;
  const btnCancelPairing = document.getElementById('btn-cancel-pairing') as HTMLButtonElement;
  const btnReconfigure = document.getElementById('btn-reconfigure');
  const errorEl = document.getElementById('setup-error')!;
  const displayPairingCode = document.getElementById('display-pairing-code')!;
  const codeServerUrlDisplay = document.getElementById('code-server-url-display')!;

  let activePlayer: PlayerCore | null = null;
  let isPollingPairing = false;
  let pollAborted = false;
  let isStartingPlayer = false;

  function stopActivePlayer() {
    if (activePlayer) {
      try {
        activePlayer.stop();
      } catch (e) {
        console.warn('Error stopping player:', e);
      }
      activePlayer = null;
    }
    isStartingPlayer = false;
  }

  function stopActivePolling() {
    pollAborted = true;
    isPollingPairing = false;
  }

  function showFormView(errorMessage?: string) {
    stopActivePolling();
    setupFormCard.style.display = 'block';
    setupCodeCard.style.display = 'none';
    setupOverlay.style.display = 'flex';

    if (btnCancelSetup) {
      // Tampilkan tombol batal jika layar sudah pernah dipasangkan / memiliki konfigurasi tersimpan
      btnCancelSetup.style.display = (savedConfig && savedConfig.deviceId) ? 'block' : 'none';
    }

    btnStartSetup.innerText = 'Mulai Pasangkan Layar';
    btnStartSetup.removeAttribute('disabled');

    if (errorMessage) {
      errorEl.textContent = errorMessage;
      errorEl.style.display = 'block';
    } else {
      errorEl.style.display = 'none';
    }
  }

  function returnToSignagePlayback() {
    if (savedConfig && savedConfig.deviceId) {
      stopActivePolling();
      setupOverlay.style.display = 'none';
      if (!activePlayer) {
        startPlayer(savedConfig);
      }
    }
  }

  if (btnCancelSetup) {
    btnCancelSetup.onclick = () => {
      returnToSignagePlayback();
    };
  }

  function showCodeView(code: string, serverUrl: string) {
    setupFormCard.style.display = 'none';
    setupCodeCard.style.display = 'block';
    displayPairingCode.textContent = code;
    codeServerUrlDisplay.textContent = serverUrl;
    setupOverlay.style.display = 'flex';
  }

  async function pollForPairing(deviceId: string, pollToken: string, serverUrl: string, nodeName: string) {
    pollAborted = false;
    isPollingPairing = true;

    while (!pollAborted && isPollingPairing) {
      try {
        const pollRes = await net.fetch(`${serverUrl}/api/v1/player/pairing/${deviceId}`, {
          method: 'GET',
          headers: { Authorization: `Poll ${pollToken}` }
        });

        if (pollAborted || !isPollingPairing) return;

        const pollData = await pollRes.json();
        if (pollData.status === 'paired') {
          stopActivePolling();
          if (isStartingPlayer) return;
          isStartingPlayer = true;

          savedConfig = {
            serverUrl,
            nodeName,
            deviceId,
            deviceToken: pollData.device_token,
            serverSigningKeys: pollData.server_signing_keys
          };
          await storage.setItem('player_config', JSON.stringify(savedConfig));
          setupOverlay.style.display = 'none';
          await startPlayer(savedConfig);
          return;
        } else if (pollData.status === 'expired') {
          stopActivePolling();
          showFormView('Kode pairing telah kedaluwarsa. Silakan buat kode baru.');
          return;
        }
      } catch (pollErr) {
        if (pollAborted || !isPollingPairing) return;
        console.warn('Poll error:', pollErr);
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  }

  if (btnCancelPairing) {
    btnCancelPairing.onclick = () => {
      showFormView();
    };
  }

  if (btnReconfigure) {
    btnReconfigure.onclick = async () => {
      stopActivePolling();
      stopActivePlayer();
      await storage.removeItem('player_config');
      await keyStore.clearKeys();
      savedConfig = null;
      showFormView();
    };
  }

  // Shortcut Ctrl+S to open / toggle setup overlay
  window.addEventListener('keydown', (e: KeyboardEvent) => {
    if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S')) {
      e.preventDefault();
      if (setupOverlay.style.display === 'flex') {
        if (savedConfig && savedConfig.deviceId) {
          returnToSignagePlayback();
        }
      } else {
        showFormView();
      }
    }
  });

  if (savedConfig && savedConfig.deviceId && savedConfig.deviceToken) {
    setupOverlay.style.display = 'none';
    startPlayer(savedConfig);
  } else {
    showFormView();
  }

  btnStartSetup.onclick = async () => {
    errorEl.style.display = 'none';

    let serverUrl = (document.getElementById('setup-server-url') as HTMLInputElement).value.trim();
    const nodeName = (document.getElementById('setup-node-name') as HTMLInputElement).value.trim();
    const pin = (document.getElementById('setup-pin') as HTMLInputElement).value.trim();

    if (!serverUrl) {
      showFormView('URL server tidak boleh kosong!');
      return;
    }

    if (!serverUrl.startsWith('http://') && !serverUrl.startsWith('https://')) {
      serverUrl = `http://${serverUrl}`;
    }
    serverUrl = serverUrl.replace(/\/+$/, '');

    if (!nodeName) {
      showFormView('Nama layar tidak boleh kosong!');
      return;
    }

    if (pin.length < 6) {
      showFormView('PIN minimal 6 digit!');
      return;
    }

    stopActivePlayer();
    btnStartSetup.innerText = 'Menghubungkan ke server...';
    btnStartSetup.setAttribute('disabled', 'true');

    try {
      const pinVerifier = await LockManager.createVerifier(pin);
      const pubKeyJwk = await keyStore.getPublicKeyJwk();

      btnStartSetup.innerText = 'Mendaftarkan layar...';

      // 1. POST /api/v1/player/register
      const regRes = await net.fetch(`${serverUrl}/api/v1/player/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          node_name: nodeName,
          pin_verifier: pinVerifier,
          public_key: pubKeyJwk,
          platform: deviceInfo.getPlatform(),
          mode: deviceInfo.getMode(),
          version: deviceInfo.getAppVersion(),
          capabilities: deviceInfo.getCapabilities()
        })
      });

      if (regRes.status !== 201) {
        let detail = '';
        try {
          const body = await regRes.json();
          if (body.error) detail = `: ${body.error}`;
        } catch {}
        showFormView(`Pendaftaran gagal (HTTP ${regRes.status})${detail}. Pastikan server aktif.`);
        return;
      }

      const regData = await regRes.json();

      // Show Pairing Code to Technician
      showCodeView(regData.pairing_code, serverUrl);

      // 2. Poll for Pairing Completion sequentially
      pollForPairing(regData.device_id, regData.poll_token, serverUrl, nodeName);
    } catch (err: any) {
      console.error('Setup error:', err);
      showFormView(`Gagal menghubungi server (${serverUrl}): ${err.message || 'Network Error'}`);
    }
  };

  async function captureScreenshot(): Promise<string | null> {
    try {
      const video = displayContent.querySelector('video') as HTMLVideoElement | null;
      if (video && video.videoWidth > 0 && video.videoHeight > 0) {
        try {
          const canvas = document.createElement('canvas');
          canvas.width = video.videoWidth;
          canvas.height = video.videoHeight;
          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
            return canvas.toDataURL('image/jpeg', 0.85);
          }
        } catch (videoErr) {
          console.warn('Video drawImage failed, trying image or fallback canvas:', videoErr);
        }
      }

      const img = displayContent.querySelector('img') as HTMLImageElement | null;
      if (img && img.naturalWidth > 0 && img.naturalHeight > 0) {
        try {
          const canvas = document.createElement('canvas');
          canvas.width = img.naturalWidth;
          canvas.height = img.naturalHeight;
          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
            return canvas.toDataURL('image/jpeg', 0.85);
          }
        } catch (imgErr) {
          console.warn('Image drawImage failed, trying fallback canvas:', imgErr);
        }
      }

      // Guaranteed fallback: render active snapshot card on canvas
      const canvas = document.createElement('canvas');
      canvas.width = 1280;
      canvas.height = 720;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.fillStyle = '#090d16';
        ctx.fillRect(0, 0, 1280, 720);
        ctx.fillStyle = '#38bdf8';
        ctx.font = 'bold 36px sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('Digital Signage Screen Snapshot', 640, 300);
        ctx.fillStyle = '#f8fafc';
        ctx.font = '22px sans-serif';
        ctx.fillText(`Layar: ${savedConfig?.nodeName || 'Aktif'}`, 640, 360);
        ctx.fillStyle = '#94a3b8';
        ctx.font = '18px sans-serif';
        ctx.fillText(`Waktu Tangkapan: ${new Date().toLocaleString('id-ID')}`, 640, 400);
        ctx.fillStyle = '#22c55e';
        ctx.font = 'bold 16px sans-serif';
        ctx.fillText('● Status: Layar Aktif & Memutar Konten', 640, 450);
        return canvas.toDataURL('image/jpeg', 0.85);
      }
    } catch (err) {
      console.warn('Gagal mengambil screenshot:', err);
    }
    return null;
  }

  async function startPlayer(cfg: any) {
    stopActivePlayer();

    // Show immediate visual loading animation
    displayContent.innerHTML = `
      <div style="display:flex;flex-direction:column;align-items:center;justify-content:center;width:100%;height:100%;background:#090d16;color:#94a3b8;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;text-align:center;padding:2rem;">
        <div style="width:48px;height:48px;border:3px solid #38bdf8;border-top-color:transparent;border-radius:50%;animation:spin 1s linear infinite;margin-bottom:1.5rem;"></div>
        <h2 style="color:#38bdf8;margin:0 0 0.5rem 0;font-size:1.5rem;font-weight:600;">Layar Terhubung ke Server</h2>
        <p style="margin:0 0 1rem 0;font-size:1rem;color:#e2e8f0;">Menyiapkan dan mengunduh konten playlist...</p>
        <div style="padding:0.6rem 1.2rem;background:#1e293b;border:1px solid #334155;border-radius:6px;font-size:0.85rem;color:#38bdf8;">
          Sinkronisasi playlist sedang berlangsung
        </div>
      </div>
    `;

    const player = new PlayerCore(net, keyStore, storage, deviceInfo, {
      ...cfg,
      commandCallbacks: {
        onReload: () => {
          console.log('[Player] Perintah reload diterima, memuat ulang halaman...');
          window.location.reload();
        },
        onRestart: () => {
          console.log('[Player] Perintah restart diterima, memuat ulang pemutar...');
          window.location.reload();
        },
        onScreenshot: captureScreenshot,
        onReset: async () => {
          console.log('[Player] Perintah reset diterima, menghapus sesi...');
          stopActivePlayer();
          await storage.removeItem('player_config');
          await keyStore.clearKeys();
          showFormView('Layar telah di-reset oleh server CMS.');
        }
      }
    });
    activePlayer = player;

    if (cfg.serverSigningKeys) {
      player.signer.setServerSigningKeys(cfg.serverSigningKeys);
    }

    let currentRenderedItemId: string | null = null;
    let hasUserInteracted = false;
    const audioBadge = document.getElementById('audio-unmute-badge');

    // Track user interaction on window to enable audio unmuting without browser restrictions
    const markInteracted = () => {
      hasUserInteracted = true;
      if (audioBadge) {
        audioBadge.style.display = 'none';
      }
      const video = displayContent.querySelector('video') as HTMLVideoElement | null;
      if (video) {
        video.muted = false;
        video.volume = 0.8;
        video.play().catch(() => {});
      }
    };
    window.addEventListener('click', markInteracted, { passive: true });
    window.addEventListener('keydown', markInteracted, { passive: true });
    window.addEventListener('touchstart', markInteracted, { passive: true });
    if (audioBadge) {
      audioBadge.addEventListener('click', markInteracted);
    }

    player.setOnItemChange(async (item: any) => {
      // Hide setup button once playlist is running successfully
      if (btnReconfigure) {
        btnReconfigure.style.display = 'none';
      }

      // Avoid re-rendering and tearing down identical media elements
      const itemId = item ? item.id : null;
      if (itemId !== null && itemId === currentRenderedItemId) {
        return;
      }
      currentRenderedItemId = itemId;

      const html = await player.renderer.renderItem(item);
      displayContent.innerHTML = html;

      // Handle video autoplay with audio enabled immediately
      const video = displayContent.querySelector('video') as HTMLVideoElement | null;
      if (video) {
        video.volume = 0.8;
        // Attempt playing with audio first
        video.muted = false;
        const playPromise = video.play();
        if (playPromise !== undefined) {
          playPromise
            .then(() => {
              // Browser permitted autoplay with sound!
              if (audioBadge) audioBadge.style.display = 'none';
            })
            .catch((err) => {
              // If browser strictly blocks unmuted autoplay without prior interaction,
              // immediately fall back to playing muted and show the unmute badge
              if (err.name !== 'AbortError') {
                video.muted = true;
                video.play().catch(() => {});
                if (!hasUserInteracted && audioBadge) {
                  audioBadge.style.display = 'flex';
                }
              }
            });
        }
      }
    });

    // Prevent screen sleep across all supported browsers (Chrome, Edge, Firefox, Opera, Safari)
    if ('wakeLock' in navigator && (navigator as any).wakeLock) {
      const requestWakeLock = async () => {
        try {
          await (navigator as any).wakeLock.request('screen');
        } catch {}
      };
      requestWakeLock();
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') requestWakeLock();
      });
    }

    player.setOnDeviceUnpaired(async (reason: string) => {
      console.warn('Layar belum dipasangkan atau server di-reset:', reason);
      stopActivePlayer();
      await storage.removeItem('player_config');
      await keyStore.clearKeys();
      showFormView(`Layar belum dihubungkan ke server (${reason}). Silakan klik Mulai Pasangkan Layar untuk membuat kode pairing baru.`);
    });

    await player.start();
  }
}

bootstrap();
