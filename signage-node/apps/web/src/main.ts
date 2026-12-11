import {
  PlayerCore,
  LockManager,
  ClockManager,
  SetupGuard,
  validateSetupInput,
  attachMediaFailureGuard,
  DEFAULT_MEDIA_LOAD_TIMEOUT_MS,
  runFirstBootProvisioning,
  buildPairingQrPayload,
  renderPairingQrSvg,
  type DeviceInfoAdapter
} from '@signage/player-core';
import { computeDeviceKeyFingerprint, type PinVerifier } from '@signage/protocol';
import {
  WebNetAdapter,
  WebKeyStoreAdapter,
  WebStorageAdapter,
  WebDeviceInfoAdapter
} from './adapters/web.ts';
import {
  detectHostShell,
  HostNetAdapter,
  HostKeyStoreAdapter,
  HostStorageAdapter,
  HostDeviceInfoAdapter,
  migrateLegacyLocalStorageToHost,
  startHostAliveHeartbeat,
  fetchHostProvisioning
} from './adapters/host.ts';
import { attemptVideoAutoplay } from './autoplay.ts';
import { installKioskEscapeGuard } from './kiosk-guard.ts';

installKioskEscapeGuard(document);

declare const __SIGNAGE_ALLOW_INSECURE__: string | undefined;
declare const __SIGNAGE_SECURE_CONNECTION__: string | undefined;

// Filter noisy unhandled promise rejections from third-party browser extensions
window.addEventListener('unhandledrejection', (event) => {
  if (event.reason) {
    const msg = (event.reason as { message?: string }).message || String(event.reason);
    if (
      msg.includes('Could not establish connection') ||
      msg.includes('Receiving end does not exist') ||
      msg.includes('message channel closed') ||
      msg.includes('Slow network is detected')
    ) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }
});

window.addEventListener('error', (event) => {
  if (
    event.message &&
    (event.message.includes('Could not establish connection') ||
      event.message.includes('Receiving end does not exist') ||
      event.message.includes('message channel closed'))
  ) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
});

async function bootstrap() {
  const hostShell = await detectHostShell();
  const hostNetAdapter = hostShell.isHost
    ? new HostNetAdapter({ hostToken: hostShell.hostToken })
    : null;
  const net = hostNetAdapter ?? new WebNetAdapter();

  const keyStore = hostShell.isHost
    ? new HostKeyStoreAdapter({ hostToken: hostShell.hostToken })
    : new WebKeyStoreAdapter();
  await keyStore.init();

  const storage = hostShell.isHost
    ? new HostStorageAdapter({ hostToken: hostShell.hostToken })
    : new WebStorageAdapter();

  const deviceInfo: DeviceInfoAdapter = hostShell.isHost
    ? new HostDeviceInfoAdapter({ hostToken: hostShell.hostToken })
    : new WebDeviceInfoAdapter();

  if (hostShell.isHost) {
    await migrateLegacyLocalStorageToHost(storage);
    // N1-6: Kirim POST /__alive tiap 10 detik ke host agar systemd WatchdogSec=60 tetap terjaga
    startHostAliveHeartbeat({ hostToken: hostShell.hostToken, intervalMs: 10_000 });
  } else {
    console.warn(
      '[DEC-007] Berjalan dalam mode browser-only (WebKeyStoreAdapter/localStorage). Mode ini HANYA untuk pengembangan; produksi wajib memakai apps/host.'
    );
  }

  const savedConfigStr = await storage.getItem('player_config');
  let savedConfig: any = savedConfigStr ? JSON.parse(savedConfigStr) : null;
  if (hostNetAdapter && savedConfig?.caFingerprint) {
    hostNetAdapter.setCaFingerprint(savedConfig.caFingerprint);
  }

  const setupOverlay = document.getElementById('setup-overlay')!;
  const displayContent = document.getElementById('display-content')!;
  const btnReconfigure = document.getElementById('btn-reconfigure');

  // Clock & persistent LockManager + SetupGuard (ND-08 / NF-01 / SEC-T30 / SEC-T31 / N0-2)
  const guardClock = new ClockManager();
  await guardClock.loadAnchor(storage);
  if (savedConfig?.serverUrl) {
    await guardClock.bootstrapFromHealthz(savedConfig.serverUrl, net, storage);
  }
  guardClock.startPeriodicAnchorPersistence(storage, 60_000);
  const guardLock = new LockManager(
    {
      recordEvent: async (kind: string, detail: Record<string, any>) => {
        if (activePlayer) {
          await activePlayer.telemetry.recordEvent(kind, detail);
        }
      }
    } as any,
    storage,
    guardClock
  );
  await guardLock.loadState();

  const isInitiallyPaired = Boolean(savedConfig && savedConfig.deviceId && savedConfig.deviceToken);
  if (savedConfig?.pinVerifier) {
    guardLock.setPinVerifier(savedConfig.pinVerifier as PinVerifier);
  }
  guardLock.setRequirePin(isInitiallyPaired);

  const setupGuard = new SetupGuard(guardLock, isInitiallyPaired);

  let activePlayer: PlayerCore | null = null;
  let activeMediaCleanup: (() => void) | null = null;
  let isPollingPairing = false;
  let pollAborted = false;
  let isStartingPlayer = false;
  let waitingRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let deviceKeyFingerprint = '';

  function stopWaitingRetry() {
    if (waitingRetryTimer !== null) {
      clearTimeout(waitingRetryTimer);
      waitingRetryTimer = null;
    }
  }

  try {
    const pubJwk = await keyStore.getPublicKeyJwk();
    deviceKeyFingerprint = computeDeviceKeyFingerprint(pubJwk as Record<string, any>);
  } catch {
    deviceKeyFingerprint = 'N/A';
  }

  function stopActivePlayer() {
    if (activeMediaCleanup) {
      activeMediaCleanup();
      activeMediaCleanup = null;
    }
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

  /**
   * Bersihkan state manifest/kunci/perintah sesi lama saat pairing baru atau reset,
   * agar `last_manifest_serial` atau `pinned_server_signing_keys` dari server sebelumnya
   * tidak menolak manifest serial awal (`serial: 1`) dari server fresh install.
   */
  async function clearPairingSessionState() {
    for (const key of [
      'last_manifest_serial',
      'pinned_server_signing_keys',
      'active_manifest',
      'active_manifest_prev',
      'executed_command_ids'
    ]) {
      try {
        await storage.removeItem(key);
      } catch {}
    }
  }

  function returnToSignagePlayback() {
    if (savedConfig && savedConfig.deviceId && savedConfig.deviceToken) {
      stopActivePolling();
      setupGuard.cancelToPlayback();
      renderOverlay();
      if (!activePlayer) {
        startPlayer(savedConfig);
      }
    }
  }

  function createTextEl(tag: string, text: string, styles?: Record<string, string>): HTMLElement {
    const el = document.createElement(tag);
    el.textContent = text;
    if (styles) Object.assign(el.style, styles);
    return el;
  }

  function renderWaitingServer(attemptedUrls: string[], lastError: string) {
    setupOverlay.innerHTML = '';
    setupOverlay.style.display = 'flex';

    const card = document.createElement('div');
    card.id = 'waiting-server-card';
    card.className = 'card';

    card.appendChild(createTextEl('h2', 'Menunggu Server', { color: '#38bdf8', marginBottom: '0.5rem' }));
    card.appendChild(
      createTextEl('p', 'Server CMS belum terjangkau. Node akan mencoba menghubungkan ulang secara otomatis.', {
        color: '#94a3b8',
        fontSize: '0.9rem',
        marginBottom: '1rem'
      })
    );

    const list = document.createElement('ul');
    list.id = 'waiting-server-urls';
    Object.assign(list.style, {
      textAlign: 'left',
      background: '#0f172a',
      border: '1px solid #334155',
      borderRadius: '6px',
      padding: '0.75rem 1.25rem',
      margin: '0 0 1rem 0',
      fontSize: '0.85rem',
      color: '#e2e8f0',
      wordBreak: 'break-all'
    });
    for (const url of attemptedUrls) {
      const li = document.createElement('li');
      li.textContent = url;
      list.appendChild(li);
    }
    card.appendChild(list);

    if (lastError) {
      card.appendChild(
        createTextEl('div', `Status terakhir: ${lastError}`, {
          fontSize: '0.8rem',
          color: '#fbbf24',
          marginBottom: '1rem'
        })
      );
    }

    const btnManual = document.createElement('button');
    btnManual.id = 'btn-manual-setup';
    btnManual.type = 'button';
    btnManual.textContent = 'Konfigurasi Manual';
    Object.assign(btnManual.style, {
      background: '#334155',
      color: '#fff',
      fontSize: '0.85rem',
      padding: '0.6rem'
    });
    btnManual.onclick = () => {
      stopWaitingRetry();
      setupGuard.requestOpenSetup();
      renderOverlay();
    };
    card.appendChild(btnManual);

    setupOverlay.appendChild(card);
  }

  /**
   * Merender overlay secara dinamis sesuai status `SetupGuard`:
   * - `playback`: `#setup-overlay` kosong & tersembunyi (nol elemen formulir di DOM).
   * - `pin_prompt`: HANYA merender `#pin-prompt-card` (ND-08 / SEC-T30).
   * - `setup_form`: merender `#setup-form-card` (hanya untuk node belum PAIRED atau setelah PIN valid).
   * - `pairing_code`: merender `#setup-code-card` (kode + QR SVG).
   */
  function renderOverlay(
    errorMessage?: string,
    pairingInfo?: { code: string; serverUrl: string; qrPayload?: string; nodeName?: string }
  ) {
    setupOverlay.innerHTML = '';

    if (setupGuard.getMode() === 'playback') {
      setupOverlay.style.display = 'none';
      return;
    }

    setupOverlay.style.display = 'flex';

    // 1. PIN PROMPT VIEW (PAIRED node MUST pass this before setup form is rendered)
    if (setupGuard.shouldRenderPinPrompt()) {
      const card = document.createElement('div');
      card.id = 'pin-prompt-card';
      card.className = 'card';

      card.appendChild(createTextEl('h2', 'Verifikasi PIN Keamanan', { color: '#38bdf8', marginBottom: '0.75rem' }));
      card.appendChild(
        createTextEl('p', 'Masukkan PIN layar untuk membuka pengaturan atau keluar kiosk.', {
          color: '#94a3b8',
          fontSize: '0.85rem',
          marginBottom: '1.25rem'
        })
      );

      const pinInput = document.createElement('input');
      pinInput.type = 'password';
      pinInput.id = 'pin-prompt-input';
      pinInput.placeholder = 'Masukkan PIN (min 6 digit)';
      pinInput.autocomplete = 'off';
      card.appendChild(pinInput);

      const pinError = document.createElement('div');
      pinError.id = 'pin-prompt-error';
      pinError.className = 'error-box';
      if (guardLock.isLockedOut()) {
        const rem = guardLock.getLockoutRemainingSeconds();
        pinError.textContent = `Terlalu banyak percobaan PIN salah. Terkunci selama ${rem} detik.`;
        pinError.style.display = 'block';
      } else if (errorMessage) {
        pinError.textContent = errorMessage;
        pinError.style.display = 'block';
      }
      card.appendChild(pinError);

      const btnVerify = document.createElement('button');
      btnVerify.id = 'btn-verify-pin';
      btnVerify.type = 'button';
      btnVerify.textContent = 'Buka Pengaturan';
      if (guardLock.isLockedOut()) {
        btnVerify.disabled = true;
      }

      const handlePinSubmit = async () => {
        if (guardLock.isLockedOut()) {
          const rem = guardLock.getLockoutRemainingSeconds();
          pinError.textContent = `Terkunci. Coba lagi dalam ${rem} detik.`;
          pinError.style.display = 'block';
          btnVerify.disabled = true;
          return;
        }
        const val = pinInput.value.trim();
        if (!val) {
          pinError.textContent = 'PIN wajib diisi.';
          pinError.style.display = 'block';
          return;
        }
        btnVerify.disabled = true;
        btnVerify.textContent = 'Memverifikasi PIN...';
        const res = await setupGuard.submitPin(val);
        if (res.unlocked) {
          renderOverlay();
        } else if (res.lockedOut) {
          renderOverlay(`PIN salah. Layar terkunci selama ${res.remainingSeconds} detik.`);
        } else {
          renderOverlay(`PIN tidak valid (percobaan gagal: ${res.failedAttempts}/5).`);
        }
      };

      btnVerify.onclick = handlePinSubmit;
      pinInput.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          handlePinSubmit();
        }
      });
      card.appendChild(btnVerify);

      const btnCancelPin = document.createElement('button');
      btnCancelPin.id = 'btn-cancel-pin';
      btnCancelPin.type = 'button';
      btnCancelPin.textContent = '✕ Batal & Kembali ke Layar Signage';
      Object.assign(btnCancelPin.style, {
        background: '#334155',
        color: '#fff',
        fontSize: '0.9rem',
        padding: '0.65rem',
        marginTop: '0.25rem'
      });
      btnCancelPin.onclick = () => returnToSignagePlayback();
      card.appendChild(btnCancelPin);

      setupOverlay.appendChild(card);
      pinInput.focus();
      return;
    }

    // 2. PAIRING CODE VIEW
    if (setupGuard.shouldRenderPairingCode() && pairingInfo) {
      const card = document.createElement('div');
      card.id = 'setup-code-card';
      card.className = 'card';

      card.appendChild(createTextEl('h2', 'Kode Pairing Layar', { color: '#38bdf8' }));
      card.appendChild(
        createTextEl('p', `Masukkan kode ini pada CMS Admin (${pairingInfo.serverUrl}):`, {
          color: '#94a3b8',
          marginTop: '0.5rem',
          fontSize: '0.9rem'
        })
      );
      const codeEl = createTextEl('div', pairingInfo.code);
      codeEl.id = 'display-pairing-code';
      codeEl.className = 'code-display';
      card.appendChild(codeEl);

      // N1-8: Tampilkan QR pairing SVG otomatis di samping/bawah kode
      const qrPayload =
        pairingInfo.qrPayload ||
        buildPairingQrPayload({
          serverUrl: pairingInfo.serverUrl,
          pairingCode: pairingInfo.code,
          nodeName: pairingInfo.nodeName || 'Signage',
          deviceFingerprint: deviceKeyFingerprint
        });
      const qrWrap = document.createElement('div');
      qrWrap.id = 'pairing-qr-svg';
      Object.assign(qrWrap.style, {
        display: 'flex',
        justifyContent: 'center',
        margin: '0.75rem 0'
      });
      qrWrap.innerHTML = renderPairingQrSvg(qrPayload, 168);
      card.appendChild(qrWrap);

      const fpEl = createTextEl('div', `Sidik Jari Kunci Perangkat: ${deviceKeyFingerprint}`);
      fpEl.className = 'fp-box';
      card.appendChild(fpEl);

      card.appendChild(
        createTextEl('p', 'Menunggu konfirmasi admin di CMS...', {
          fontSize: '0.85rem',
          color: '#94a3b8',
          marginBottom: '1rem'
        })
      );

      const btnCancelPairing = document.createElement('button');
      btnCancelPairing.id = 'btn-cancel-pairing';
      btnCancelPairing.type = 'button';
      btnCancelPairing.textContent = 'Batal / Buat Kode Baru';
      Object.assign(btnCancelPairing.style, {
        background: '#334155',
        color: '#fff',
        padding: '0.6rem',
        fontSize: '0.85rem'
      });
      btnCancelPairing.onclick = () => {
        stopActivePolling();
        setupGuard.requestOpenSetup();
        if (setupGuard.getIsPaired()) {
          // Kembali ke form yang sudah terverifikasi PIN hanya jika tidak sedang dikunci
          returnToSignagePlayback();
        } else {
          renderOverlay();
        }
      };
      card.appendChild(btnCancelPairing);

      setupOverlay.appendChild(card);
      return;
    }

    // 3. SETUP FORM VIEW (ONLY mounted when unpaired OR after SetupGuard verified PIN)
    if (setupGuard.shouldRenderSetupForm()) {
      const card = document.createElement('div');
      card.id = 'setup-form-card';
      card.className = 'card';

      card.appendChild(createTextEl('h2', 'Setup Layar Signage', { color: '#38bdf8', marginBottom: '1rem' }));

      const fpBox = createTextEl('div', `Sidik Jari Kunci Perangkat: ${deviceKeyFingerprint}`);
      fpBox.className = 'fp-box';
      card.appendChild(fpBox);

      const isSecureMode = hostShell.isHost
        ? hostShell.secureConnection
        : typeof __SIGNAGE_SECURE_CONNECTION__ !== 'undefined' && __SIGNAGE_SECURE_CONNECTION__ === '1';

      const urlLabel = createTextEl(
        'label',
        isSecureMode ? 'URL Server CMS (wajib https://)' : 'URL Server CMS (http:// untuk LAN atau https://)',
        {
          display: 'block',
          textAlign: 'left',
          fontSize: '0.85rem',
          color: '#94a3b8',
          marginBottom: '0.35rem'
        }
      );
      card.appendChild(urlLabel);
      const urlInput = document.createElement('input');
      urlInput.type = 'text';
      urlInput.id = 'setup-server-url';
      urlInput.placeholder = isSecureMode ? 'https://signage.local' : 'http://192.168.1.10:3000 atau https://signage.local';
      urlInput.value = savedConfig?.serverUrl || '';
      card.appendChild(urlInput);

      const caFpLabel = createTextEl(
        'label',
        isSecureMode
          ? 'Sidik Jari Root CA (SHA-256, 64 hex — wajib)'
          : 'Sidik Jari Root CA (opsional untuk http://, wajib untuk https://)',
        {
          display: 'block',
          textAlign: 'left',
          fontSize: '0.85rem',
          color: '#94a3b8',
          marginBottom: '0.35rem'
        }
      );
      card.appendChild(caFpLabel);
      const caFpInput = document.createElement('input');
      caFpInput.type = 'text';
      caFpInput.id = 'setup-ca-fingerprint';
      caFpInput.placeholder = isSecureMode
        ? '64 karakter hex SHA-256 Root CA'
        : 'Kosongkan jika http://, atau isi 64 hex SHA-256 jika https://';
      caFpInput.value = savedConfig?.caFingerprint || '';
      card.appendChild(caFpInput);

      const nameLabel = createTextEl('label', 'Nama Layar Monitor', {
        display: 'block',
        textAlign: 'left',
        fontSize: '0.85rem',
        color: '#94a3b8',
        marginBottom: '0.35rem'
      });
      card.appendChild(nameLabel);
      const nameInput = document.createElement('input');
      nameInput.type = 'text';
      nameInput.id = 'setup-node-name';
      nameInput.placeholder = 'Nama Layar (misal: Lobby-01)';
      nameInput.value = savedConfig?.nodeName || 'Layar-01';
      card.appendChild(nameInput);

      const pinLabel = createTextEl('label', 'PIN Keamanan (Minimal 6 Digit)', {
        display: 'block',
        textAlign: 'left',
        fontSize: '0.85rem',
        color: '#94a3b8',
        marginBottom: '0.35rem'
      });
      card.appendChild(pinLabel);
      const pinInput = document.createElement('input');
      pinInput.type = 'password';
      pinInput.id = 'setup-pin';
      pinInput.placeholder = 'PIN Keluar (min 6 digit)';
      pinInput.autocomplete = 'new-password';
      card.appendChild(pinInput);

      let confirmCheckbox: HTMLInputElement | null = null;
      if (setupGuard.getIsPaired()) {
        const confirmWrap = document.createElement('label');
        Object.assign(confirmWrap.style, {
          display: 'flex',
          alignItems: 'center',
          gap: '0.5rem',
          textAlign: 'left',
          fontSize: '0.8rem',
          color: '#fbbf24',
          marginBottom: '1rem',
          cursor: 'pointer'
        });
        confirmCheckbox = document.createElement('input');
        confirmCheckbox.type = 'checkbox';
        confirmCheckbox.id = 'setup-confirm-reconfigure';
        confirmWrap.appendChild(confirmCheckbox);
        confirmWrap.appendChild(
          document.createTextNode('Konfirmasi ganda: saya yakin ingin mengganti server / memasangkan ulang layar ini')
        );
        card.appendChild(confirmWrap);
      }

      const errorEl = document.createElement('div');
      errorEl.id = 'setup-error';
      errorEl.className = 'error-box';
      if (errorMessage) {
        errorEl.textContent = errorMessage;
        errorEl.style.display = 'block';
      }
      card.appendChild(errorEl);

      const btnStartSetup = document.createElement('button');
      btnStartSetup.id = 'btn-start-setup';
      btnStartSetup.type = 'button';
      btnStartSetup.textContent = 'Mulai Pasangkan Layar';
      btnStartSetup.onclick = async () => {
        errorEl.style.display = 'none';

        if (!setupGuard.canApplyServerChange(Boolean(confirmCheckbox?.checked))) {
          renderOverlay('Centang konfirmasi ganda untuk mengganti server pada layar yang sudah terpasang.');
          return;
        }

        const isDevBuild = Boolean((import.meta as any).env?.DEV);
        const allowInsecure =
          typeof __SIGNAGE_ALLOW_INSECURE__ !== 'undefined' && __SIGNAGE_ALLOW_INSECURE__ === '1';

        // SN0-2 / DEC-008: default SECURE_CONNECTION=0 (http:// di LAN diizinkan, https:// tetap wajib CA pin)
        const validation = validateSetupInput(
          {
            serverUrl: urlInput.value,
            caFingerprint: caFpInput.value,
            nodeName: nameInput.value,
            pin: pinInput.value
          },
          { secureConnection: isSecureMode, isDevBuild, allowInsecure }
        );

        if (!validation.ok || !validation.value) {
          renderOverlay(validation.error || 'Input setup tidak valid.');
          return;
        }

        const { serverUrl, caFingerprint, nodeName, pin } = validation.value;
        if (hostNetAdapter && caFingerprint) {
          hostNetAdapter.setCaFingerprint(caFingerprint);
        }

        stopActivePlayer();
        btnStartSetup.textContent = 'Menghubungkan ke server...';
        btnStartSetup.disabled = true;

        try {
          const pinVerifier = await LockManager.createVerifier(pin);
          const pubKeyJwk = await keyStore.getPublicKeyJwk();

          btnStartSetup.textContent = 'Mendaftarkan layar...';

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
            renderOverlay(`Pendaftaran gagal (HTTP ${regRes.status})${detail}. Pastikan server aktif.`);
            return;
          }

          const regData = await regRes.json();
          setupGuard.enterPairingCodeView();
          renderOverlay(undefined, { code: regData.pairing_code, serverUrl, nodeName });

          pollForPairing(regData.device_id, regData.poll_token, serverUrl, caFingerprint, nodeName, pinVerifier);
        } catch (err: any) {
          console.error('Setup error:', err);
          renderOverlay(`Gagal menghubungi server (${serverUrl}): ${err.message || 'Network Error'}`);
        }
      };
      card.appendChild(btnStartSetup);

      if (savedConfig && savedConfig.deviceId && savedConfig.deviceToken) {
        const btnOperatorRepair = document.createElement('button');
        btnOperatorRepair.id = 'btn-operator-repair';
        btnOperatorRepair.type = 'button';
        btnOperatorRepair.textContent = 'Hapus Identitas & Pair Ulang';
        Object.assign(btnOperatorRepair.style, {
          background: '#7f1d1d',
          color: '#fecaca',
          fontSize: '0.85rem',
          padding: '0.6rem',
          marginTop: '0.5rem'
        });
        btnOperatorRepair.onclick = async () => {
          if (!setupGuard.canApplyServerChange(Boolean(confirmCheckbox?.checked))) {
            renderOverlay('Centang konfirmasi ganda terlebih dahulu untuk menghapus identitas & pair ulang.');
            return;
          }
          stopActivePlayer();
          await storage.removeItem('player_config');
          await clearPairingSessionState();
          await keyStore.clearKeys();
          savedConfig = null;
          guardLock.setPinVerifier(null);
          setupGuard.setPaired(false);
          setupGuard.requestOpenSetup();
          renderOverlay('Identitas lama telah dihapus oleh operator. Silakan pasangkan ulang perangkat.');
        };
        card.appendChild(btnOperatorRepair);

        const btnCancelSetup = document.createElement('button');
        btnCancelSetup.id = 'btn-cancel-setup';
        btnCancelSetup.type = 'button';
        btnCancelSetup.textContent = '✕ Batal & Kembali ke Layar Signage';
        Object.assign(btnCancelSetup.style, {
          background: '#334155',
          color: '#fff',
          fontSize: '0.9rem',
          padding: '0.65rem',
          marginTop: '0.25rem'
        });
        btnCancelSetup.onclick = () => returnToSignagePlayback();
        card.appendChild(btnCancelSetup);
      }

      setupOverlay.appendChild(card);
    }
  }

  async function pollForPairing(
    deviceId: string,
    pollToken: string,
    serverUrl: string,
    caFingerprint: string,
    nodeName: string,
    pinVerifier: PinVerifier
  ) {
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
            caFingerprint,
            nodeName,
            deviceId,
            deviceToken: pollData.device_token,
            serverSigningKeys: pollData.server_signing_keys,
            pinVerifier
          };
          await clearPairingSessionState();
          await storage.setItem('player_config', JSON.stringify(savedConfig));
          guardLock.setPinVerifier(pinVerifier);
          setupGuard.setPaired(true);
          renderOverlay();
          await startPlayer(savedConfig, true);
          return;
        } else if (pollData.status === 'expired') {
          stopActivePolling();
          setupGuard.cancelToPlayback();
          if (!setupGuard.getIsPaired()) {
            renderOverlay('Kode pairing telah kedaluwarsa. Silakan buat kode baru.');
          } else {
            renderOverlay();
          }
          return;
        }
      } catch (pollErr) {
        if (pollAborted || !isPollingPairing) return;
        console.warn('Poll error:', pollErr);
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  }

  // ND-08: Tombol Setup Layar wajib melewati SetupGuard (prompt PIN pada node PAIRED)
  if (btnReconfigure) {
    btnReconfigure.onclick = () => {
      setupGuard.requestOpenSetup();
      renderOverlay();
    };
  }

  // ND-08 / SEC-T30: Pintasan Ctrl+S membuka prompt PIN pada node PAIRED (tidak merender form setup)
  window.addEventListener('keydown', (e: KeyboardEvent) => {
    if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S')) {
      e.preventDefault();
      if (setupGuard.getMode() !== 'playback') {
        if (savedConfig && savedConfig.deviceId && savedConfig.deviceToken) {
          returnToSignagePlayback();
        }
      } else {
        setupGuard.requestOpenSetup();
        renderOverlay();
      }
    }
  });

  async function attemptAutoFirstBootProvisioning() {
    if (!hostShell.isHost || (savedConfig && savedConfig.deviceId && savedConfig.deviceToken)) {
      renderOverlay();
      return;
    }

    const provisioning = await fetchHostProvisioning({ hostToken: hostShell.hostToken });
    if (!provisioning || provisioning.server_urls.length === 0) {
      renderOverlay();
      return;
    }
    if (hostNetAdapter && provisioning.ca_fingerprint) {
      hostNetAdapter.setCaFingerprint(provisioning.ca_fingerprint);
    }

    const result = await runFirstBootProvisioning({
      provisioning,
      net,
      keyStore,
      deviceInfo
    });

    if (result.status === 'pairing') {
      stopWaitingRetry();
      setupGuard.enterPairingCodeView();
      renderOverlay(undefined, {
        code: result.pairingCode,
        serverUrl: result.serverUrl,
        qrPayload: result.qrPayload,
        nodeName: result.nodeName
      });
      pollForPairing(
        result.deviceId,
        result.pollToken,
        result.serverUrl,
        result.caFingerprint,
        result.nodeName,
        result.pinVerifier
      );
      return;
    }

    if (result.status === 'waiting_server') {
      renderWaitingServer(result.attemptedUrls, result.lastError);
      stopWaitingRetry();
      waitingRetryTimer = setTimeout(() => {
        void attemptAutoFirstBootProvisioning();
      }, 5000);
      return;
    }

    renderOverlay();
  }

  if (savedConfig && savedConfig.deviceId && savedConfig.deviceToken) {
    renderOverlay();
    startPlayer(savedConfig);
  } else if (hostShell.isHost) {
    void attemptAutoFirstBootProvisioning();
  } else {
    renderOverlay();
  }

  async function captureScreenshot(): Promise<string | null> {
    try {
      // N1-7 / NF-07: Prioritaskan tangkapan layar sistem nyata dari host (`POST /__screenshot` -> grim/scrot/import)
      if (typeof deviceInfo.captureScreenshot === 'function') {
        const hostShot = await deviceInfo.captureScreenshot();
        if (hostShot) {
          return hostShot;
        }
      }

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
          console.warn('Video drawImage failed, trying image:', videoErr);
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
          console.warn('Image drawImage failed:', imgErr);
        }
      }
    } catch (err) {
      console.warn('Gagal mengambil screenshot:', err);
    }
    // NF-07: Jangan pernah menggambar kanvas palsu saat tangkapan layar tidak tersedia
    return null;
  }

  async function startPlayer(cfg: any, immediateWsConnect = false) {
    stopActivePlayer();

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
      ...(immediateWsConnect ? { bootJitterMaxSeconds: 0 } : {}),
      commandCallbacks: {
        onReload: () => {
          window.location.reload();
        },
        onRestart: () => {
          window.location.reload();
        },
        onScreenshot: captureScreenshot,
        onReset: async () => {
          stopActivePlayer();
          await storage.removeItem('player_config');
          await clearPairingSessionState();
          await keyStore.clearKeys();
          savedConfig = null;
          guardLock.setPinVerifier(null);
          setupGuard.setPaired(false);
          setupGuard.requestOpenSetup();
          renderOverlay('Layar telah di-reset oleh server CMS.');
        }
      }
    });
    activePlayer = player;

    if (cfg.serverSigningKeys) {
      await player.signer.pinServerSigningKeys(cfg.serverSigningKeys, storage);
    }

    let currentRenderedItemId: string | null = null;
    let renderSequence = 0;
    let hasUserInteracted = false;
    const audioBadge = document.getElementById('audio-unmute-badge');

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
      if (btnReconfigure) {
        btnReconfigure.style.display = 'none';
      }

      // Sinkronkan verifier PIN terbaru dari manifest bila tersedia
      const activeManifest = player.sync.getActiveManifest();
      if (activeManifest?.pin_verifier) {
        guardLock.setPinVerifier(activeManifest.pin_verifier);
      }

      const itemId = item ? item.id : null;
      if (itemId !== null && itemId === currentRenderedItemId) {
        return;
      }
      if (itemId === null && currentRenderedItemId === null && displayContent.querySelector('iframe[data-signage-fallback="true"]')) {
        return;
      }

      if (activeMediaCleanup) {
        activeMediaCleanup();
        activeMediaCleanup = null;
      }

      currentRenderedItemId = itemId;
      const seq = ++renderSequence;

      const html = await player.renderer.renderItem(item);
      if (seq !== renderSequence) {
        return;
      }
      displayContent.innerHTML = html;

      if (item) {
        const mediaEl = displayContent.querySelector(
          'video, img, iframe:not([data-signage-fallback="true"])'
        ) as HTMLElement | null;
        if (mediaEl) {
          activeMediaCleanup = attachMediaFailureGuard(
            mediaEl as any,
            item,
            (failedItem, reason) => {
              console.warn(`[signage-node] Gagal memutar media ${failedItem.id} (${failedItem.type}): ${reason}`);
              void player.reportRenderError(failedItem, reason);
            },
            { loadTimeoutMs: DEFAULT_MEDIA_LOAD_TIMEOUT_MS }
          );
        }
      }

      const video = displayContent.querySelector('video') as HTMLVideoElement | null;
      if (video) {
        void attemptVideoAutoplay(video, audioBadge, hasUserInteracted);
      }
    });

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

    const renderIdentityUnknownBadge = (show: boolean, reason?: string) => {
      let badge = document.getElementById('identity-unknown-badge');
      if (!show) {
        if (badge) badge.remove();
        return;
      }
      if (!badge) {
        badge = document.createElement('div');
        badge.id = 'identity-unknown-badge';
        Object.assign(badge.style, {
          position: 'fixed',
          bottom: '16px',
          right: '16px',
          zIndex: '9000',
          padding: '0.6rem 1rem',
          borderRadius: '8px',
          background: 'rgba(120, 53, 15, 0.92)',
          border: '1px solid #f59e0b',
          color: '#fef3c7',
          fontSize: '0.85rem',
          fontFamily: 'system-ui, -apple-system, sans-serif',
          boxShadow: '0 4px 12px rgba(0,0,0,0.4)'
        });
        document.body.appendChild(badge);
      }
      badge.textContent = `Server tidak mengenal perangkat ini${reason ? ` (${reason})` : ''} — konten cache tetap tayang. Tekan Ctrl+S untuk pair ulang.`;
    };

    const renderRevokedScreen = (reason?: string) => {
      renderIdentityUnknownBadge(false);
      displayContent.innerHTML = '';
      const wrapper = document.createElement('div');
      wrapper.id = 'revoked-screen';
      Object.assign(wrapper.style, {
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        width: '100%',
        height: '100%',
        background: '#090d16',
        color: '#e2e8f0',
        fontFamily: 'system-ui, -apple-system, sans-serif',
        textAlign: 'center',
        padding: '2rem'
      });
      wrapper.appendChild(createTextEl('h2', 'Digital Signage', { color: '#38bdf8', marginBottom: '0.75rem' }));
      wrapper.appendChild(
        createTextEl('p', 'Akses perangkat ini telah dicabut oleh administrator.', {
          color: '#f8fafc',
          fontSize: '1.05rem',
          marginBottom: '0.5rem'
        })
      );
      if (reason) {
        wrapper.appendChild(createTextEl('p', `Detail: ${reason}`, { color: '#94a3b8', fontSize: '0.85rem' }));
      }
      wrapper.appendChild(
        createTextEl('p', 'Identitas perangkat tetap disimpan. Hubungi administrator atau tekan Ctrl+S untuk pair ulang.', {
          color: '#64748b',
          fontSize: '0.8rem',
          marginTop: '1rem'
        })
      );
      displayContent.appendChild(wrapper);
    };

    // N0-3 / Kontrak §10: JANGAN PERNAH menghapus player_config atau kunci perangkat pada gagal-auth!
    player.setOnAuthStatusChange((status, detail) => {
      if (status === 'OK') {
        renderIdentityUnknownBadge(false);
      } else if (status === 'IDENTITY_UNKNOWN') {
        // D-1: konten cache tetap tayang + tampilkan lencana non-destruktif
        renderIdentityUnknownBadge(true, detail.reason);
      } else if (status === 'REVOKED') {
        // D-2: hentikan tayangan, tampilkan layar netral berlogo, identitas tetap utuh
        renderRevokedScreen(detail.reason);
      }
    });

    await player.start();
  }
}

bootstrap();
