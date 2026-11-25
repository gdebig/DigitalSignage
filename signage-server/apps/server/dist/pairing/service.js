import { randomBytes, randomUUID } from 'node:crypto';
import { PAIRING_CODE_LENGTH, PAIRING_CODE_EXPIRY_MINUTES, PAIRING_LONG_POLL_TIMEOUT_SECONDS } from '@signage/protocol';
export class PairingService {
    db;
    keyService;
    constructor(db, keyService) {
        this.db = db;
        this.keyService = keyService;
    }
    register(req) {
        const deviceId = randomUUID();
        // 6-character alphanumeric uppercase code
        const code = randomBytes(4)
            .toString('hex')
            .slice(0, PAIRING_CODE_LENGTH)
            .toUpperCase();
        const qrToken = randomBytes(24).toString('hex');
        const pollToken = randomBytes(24).toString('hex');
        const expiresIn = PAIRING_CODE_EXPIRY_MINUTES * 60;
        const device = {
            id: deviceId,
            public_key: req.public_key,
            platform: req.platform,
            mode: req.mode,
            version: req.version,
            capabilities: req.capabilities,
            created_at: Date.now()
        };
        this.db.saveDevice(device);
        const pairing = {
            id: randomUUID(),
            code,
            qr_token: qrToken,
            poll_token: pollToken,
            device_id: deviceId,
            expires_at: Date.now() + expiresIn * 1000,
            used: false
        };
        this.db.savePairing(pairing);
        return {
            device_id: deviceId,
            pairing_code: code,
            qr_token: qrToken,
            poll_token: pollToken,
            expires_in: expiresIn
        };
    }
    async pollPairing(deviceId, pollToken) {
        const pairing = this.db.getPairingByDeviceId(deviceId);
        if (!pairing || pairing.poll_token !== pollToken) {
            return { status: 'expired' };
        }
        if (pairing.used && pairing.device_token) {
            return {
                status: 'paired',
                device_token: pairing.device_token,
                server_signing_keys: [this.keyService.getKeyInfo()]
            };
        }
        if (pairing.expires_at < Date.now()) {
            return { status: 'expired' };
        }
        // Long poll wait loop (wait up to PAIRING_LONG_POLL_TIMEOUT_SECONDS)
        const startTime = Date.now();
        const maxWaitMs = PAIRING_LONG_POLL_TIMEOUT_SECONDS * 1000;
        while (Date.now() - startTime < maxWaitMs) {
            await new Promise((resolve) => setTimeout(resolve, 500));
            const current = this.db.getPairingByDeviceId(deviceId);
            if (current && current.used && current.device_token) {
                return {
                    status: 'paired',
                    device_token: current.device_token,
                    server_signing_keys: [this.keyService.getKeyInfo()]
                };
            }
        }
        return { status: 'pending' };
    }
    pairWithCodeOrToken(screenId, codeOrToken) {
        const cleanCode = (codeOrToken || '').trim().toUpperCase();
        let pairing = this.db.getPairingByCode(cleanCode);
        if (!pairing) {
            pairing = this.db.getPairingByQrToken((codeOrToken || '').trim());
        }
        if (!pairing) {
            return { success: false, error: 'Kode pairing atau QR token tidak ditemukan. Pastikan 6 karakter sesuai.' };
        }
        if (pairing.expires_at < Date.now() && !pairing.used) {
            return { success: false, error: 'Kode pairing sudah kedaluwarsa (berlaku 10 menit). Silakan buat kode baru pada layar.' };
        }
        const device = this.db.getDeviceById(pairing.device_id);
        if (!device) {
            return { success: false, error: 'Perangkat (node) tidak ditemukan' };
        }
        let screen = this.db.getScreenById(screenId);
        if (!screen) {
            screen = {
                id: screenId,
                name: `Screen ${screenId}`,
                orientation: 'landscape',
                timezone: 'Asia/Jakarta',
                critical: false,
                status: 'offline',
                created_at: Date.now()
            };
        }
        if (pairing.used) {
            const existingScreen = this.db.getScreenByDeviceId(pairing.device_id);
            if (existingScreen && existingScreen.id === screenId) {
                return { success: true };
            }
            if (!existingScreen) {
                // Device exists and token was issued, but not currently attached to any screen. Link it!
                screen.device_id = device.id;
                screen.capabilities = device.capabilities;
                this.db.saveScreen(screen);
                return { success: true };
            }
            return { success: false, error: `Kode pairing sudah terhubung ke layar "${existingScreen.name || existingScreen.id}".` };
        }
        const deviceToken = `dev_tok_${randomBytes(32).toString('hex')}`;
        device.raw_token = deviceToken;
        this.db.saveDevice(device);
        pairing.used = true;
        pairing.device_token = deviceToken;
        this.db.savePairing(pairing);
        // Link device to screen
        screen.device_id = device.id;
        screen.capabilities = device.capabilities;
        this.db.saveScreen(screen);
        return { success: true };
    }
    revokeDevice(deviceId) {
        const device = this.db.getDeviceById(deviceId);
        if (!device)
            return false;
        device.revoked_at = Date.now();
        this.db.saveDevice(device);
        const screen = this.db.getScreenByDeviceId(deviceId);
        if (screen) {
            screen.status = 'offline';
            screen.device_id = null;
            this.db.saveScreen(screen);
        }
        return true;
    }
}
//# sourceMappingURL=service.js.map