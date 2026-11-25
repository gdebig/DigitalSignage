import { z } from 'zod';
export declare const screenOrientationSchema: z.ZodEnum<["landscape", "portrait"]>;
export declare const nodeStateSchema: z.ZodEnum<["playing", "locked", "offline", "emergency", "frozen"]>;
export declare const commandKindSchema: z.ZodEnum<["cmd.reload", "cmd.restart", "cmd.screenshot", "cmd.freeze", "cmd.logs", "cmd.check", "cmd.rename", "cmd.reset", "cmd.migrate"]>;
export declare const eventKindSchema: z.ZodEnum<["fullscreen_exit", "pin_fail", "asset_fail", "crash", "net_change", "manifest_reject", "entry_skipped", "clock_skew", "update_fail"]>;
export declare const capabilitiesSchema: z.ZodObject<{
    codecs: z.ZodArray<z.ZodString, "many">;
    max_resolution: z.ZodTuple<[z.ZodNumber, z.ZodNumber], null>;
    audio_out: z.ZodEnum<["hdmi", "analog", "none"]>;
    hls: z.ZodBoolean;
    webrtc: z.ZodBoolean;
    service_worker: z.ZodBoolean;
    wake_lock: z.ZodBoolean;
    mediacaps: z.ZodRecord<z.ZodString, z.ZodString>;
}, "strip", z.ZodTypeAny, {
    hls: boolean;
    codecs: string[];
    max_resolution: [number, number];
    audio_out: "hdmi" | "analog" | "none";
    webrtc: boolean;
    service_worker: boolean;
    wake_lock: boolean;
    mediacaps: Record<string, string>;
}, {
    hls: boolean;
    codecs: string[];
    max_resolution: [number, number];
    audio_out: "hdmi" | "analog" | "none";
    webrtc: boolean;
    service_worker: boolean;
    wake_lock: boolean;
    mediacaps: Record<string, string>;
}>;
export declare const wsEnvelopeSchema: z.ZodObject<{
    v: z.ZodNumber;
    t: z.ZodString;
    id: z.ZodUnion<[z.ZodString, z.ZodString]>;
    ts: z.ZodNumber;
    p: z.ZodAny;
}, "strip", z.ZodTypeAny, {
    v: number;
    t: string;
    id: string;
    ts: number;
    p?: any;
}, {
    v: number;
    t: string;
    id: string;
    ts: number;
    p?: any;
}>;
export declare const helloPayloadSchema: z.ZodObject<{
    device_id: z.ZodString;
    ts: z.ZodNumber;
    nonce: z.ZodString;
    sig: z.ZodString;
    player_version: z.ZodString;
    platform: z.ZodString;
    mode: z.ZodString;
    capabilities: z.ZodObject<{
        codecs: z.ZodArray<z.ZodString, "many">;
        max_resolution: z.ZodTuple<[z.ZodNumber, z.ZodNumber], null>;
        audio_out: z.ZodEnum<["hdmi", "analog", "none"]>;
        hls: z.ZodBoolean;
        webrtc: z.ZodBoolean;
        service_worker: z.ZodBoolean;
        wake_lock: z.ZodBoolean;
        mediacaps: z.ZodRecord<z.ZodString, z.ZodString>;
    }, "strip", z.ZodTypeAny, {
        hls: boolean;
        codecs: string[];
        max_resolution: [number, number];
        audio_out: "hdmi" | "analog" | "none";
        webrtc: boolean;
        service_worker: boolean;
        wake_lock: boolean;
        mediacaps: Record<string, string>;
    }, {
        hls: boolean;
        codecs: string[];
        max_resolution: [number, number];
        audio_out: "hdmi" | "analog" | "none";
        webrtc: boolean;
        service_worker: boolean;
        wake_lock: boolean;
        mediacaps: Record<string, string>;
    }>;
}, "strip", z.ZodTypeAny, {
    sig: string;
    ts: number;
    device_id: string;
    nonce: string;
    player_version: string;
    platform: string;
    mode: string;
    capabilities: {
        hls: boolean;
        codecs: string[];
        max_resolution: [number, number];
        audio_out: "hdmi" | "analog" | "none";
        webrtc: boolean;
        service_worker: boolean;
        wake_lock: boolean;
        mediacaps: Record<string, string>;
    };
}, {
    sig: string;
    ts: number;
    device_id: string;
    nonce: string;
    player_version: string;
    platform: string;
    mode: string;
    capabilities: {
        hls: boolean;
        codecs: string[];
        max_resolution: [number, number];
        audio_out: "hdmi" | "analog" | "none";
        webrtc: boolean;
        service_worker: boolean;
        wake_lock: boolean;
        mediacaps: Record<string, string>;
    };
}>;
export declare const welcomePayloadSchema: z.ZodObject<{
    server_time: z.ZodNumber;
    heartbeat_s: z.ZodNumber;
    manifest_version: z.ZodString;
}, "strip", z.ZodTypeAny, {
    server_time: number;
    heartbeat_s: number;
    manifest_version: string;
}, {
    server_time: number;
    heartbeat_s: number;
    manifest_version: string;
}>;
export declare const statusPayloadSchema: z.ZodObject<{
    state: z.ZodEnum<["playing", "locked", "offline", "emergency", "frozen"]>;
    now_playing: z.ZodNullable<z.ZodString>;
    free_bytes: z.ZodNumber;
    failed_assets: z.ZodArray<z.ZodString, "many">;
}, "strip", z.ZodTypeAny, {
    state: "playing" | "locked" | "offline" | "emergency" | "frozen";
    now_playing: string | null;
    free_bytes: number;
    failed_assets: string[];
}, {
    state: "playing" | "locked" | "offline" | "emergency" | "frozen";
    now_playing: string | null;
    free_bytes: number;
    failed_assets: string[];
}>;
export declare const heartbeatPayloadSchema: z.ZodObject<{
    state: z.ZodEnum<["playing", "locked", "offline", "emergency", "frozen"]>;
    manifest_version: z.ZodString;
    app_version: z.ZodString;
    now_playing: z.ZodNullable<z.ZodString>;
    free_bytes: z.ZodNumber;
    cpu: z.ZodNumber;
    mem: z.ZodNumber;
    error_count: z.ZodNumber;
    mode: z.ZodString;
    uptime_s: z.ZodNumber;
}, "strip", z.ZodTypeAny, {
    mode: string;
    manifest_version: string;
    state: "playing" | "locked" | "offline" | "emergency" | "frozen";
    now_playing: string | null;
    free_bytes: number;
    app_version: string;
    cpu: number;
    mem: number;
    error_count: number;
    uptime_s: number;
}, {
    mode: string;
    manifest_version: string;
    state: "playing" | "locked" | "offline" | "emergency" | "frozen";
    now_playing: string | null;
    free_bytes: number;
    app_version: string;
    cpu: number;
    mem: number;
    error_count: number;
    uptime_s: number;
}>;
export declare const ackPayloadSchema: z.ZodObject<{
    server_time: z.ZodOptional<z.ZodNumber>;
    manifest_version: z.ZodOptional<z.ZodString>;
    cmd_pending: z.ZodOptional<z.ZodBoolean>;
}, "strip", z.ZodTypeAny, {
    server_time?: number | undefined;
    manifest_version?: string | undefined;
    cmd_pending?: boolean | undefined;
}, {
    server_time?: number | undefined;
    manifest_version?: string | undefined;
    cmd_pending?: boolean | undefined;
}>;
export declare const manifestChangedPayloadSchema: z.ZodObject<{
    version: z.ZodString;
}, "strip", z.ZodTypeAny, {
    version: string;
}, {
    version: string;
}>;
export declare const commandPayloadSchema: z.ZodObject<{
    cmd: z.ZodEnum<["cmd.reload", "cmd.restart", "cmd.screenshot", "cmd.freeze", "cmd.logs", "cmd.check", "cmd.rename", "cmd.reset", "cmd.migrate"]>;
    params: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodAny>>;
    sig: z.ZodObject<{
        kid: z.ZodString;
        alg: z.ZodLiteral<"ES256">;
        value: z.ZodString;
    }, "strip", z.ZodTypeAny, {
        value: string;
        kid: string;
        alg: "ES256";
    }, {
        value: string;
        kid: string;
        alg: "ES256";
    }>;
}, "strip", z.ZodTypeAny, {
    sig: {
        value: string;
        kid: string;
        alg: "ES256";
    };
    cmd: "cmd.reload" | "cmd.restart" | "cmd.screenshot" | "cmd.freeze" | "cmd.logs" | "cmd.check" | "cmd.rename" | "cmd.reset" | "cmd.migrate";
    params?: Record<string, any> | undefined;
}, {
    sig: {
        value: string;
        kid: string;
        alg: "ES256";
    };
    cmd: "cmd.reload" | "cmd.restart" | "cmd.screenshot" | "cmd.freeze" | "cmd.logs" | "cmd.check" | "cmd.rename" | "cmd.reset" | "cmd.migrate";
    params?: Record<string, any> | undefined;
}>;
export declare const eventPayloadSchema: z.ZodObject<{
    kind: z.ZodEnum<["fullscreen_exit", "pin_fail", "asset_fail", "crash", "net_change", "manifest_reject", "entry_skipped", "clock_skew", "update_fail"]>;
    detail: z.ZodRecord<z.ZodString, z.ZodAny>;
}, "strip", z.ZodTypeAny, {
    kind: "fullscreen_exit" | "pin_fail" | "asset_fail" | "crash" | "net_change" | "manifest_reject" | "entry_skipped" | "clock_skew" | "update_fail";
    detail: Record<string, any>;
}, {
    kind: "fullscreen_exit" | "pin_fail" | "asset_fail" | "crash" | "net_change" | "manifest_reject" | "entry_skipped" | "clock_skew" | "update_fail";
    detail: Record<string, any>;
}>;
export declare const byePayloadSchema: z.ZodObject<{
    reason: z.ZodEnum<["revoked", "frozen", "upgrade"]>;
}, "strip", z.ZodTypeAny, {
    reason: "frozen" | "revoked" | "upgrade";
}, {
    reason: "frozen" | "revoked" | "upgrade";
}>;
export declare const pinVerifierSchema: z.ZodObject<{
    alg: z.ZodLiteral<"pbkdf2-sha256">;
    iter: z.ZodNumber;
    salt: z.ZodString;
    hash: z.ZodString;
}, "strip", z.ZodTypeAny, {
    alg: "pbkdf2-sha256";
    iter: number;
    salt: string;
    hash: string;
}, {
    alg: "pbkdf2-sha256";
    iter: number;
    salt: string;
    hash: string;
}>;
export declare const policySchema: z.ZodObject<{
    domain_allowlist: z.ZodArray<z.ZodString, "many">;
    heartbeat_s: z.ZodNumber;
    download_parallel: z.ZodNumber;
    download_window: z.ZodNullable<z.ZodObject<{
        start: z.ZodString;
        end: z.ZodString;
    }, "strip", z.ZodTypeAny, {
        start: string;
        end: string;
    }, {
        start: string;
        end: string;
    }>>;
    volume: z.ZodNumber;
    free_space_min: z.ZodString;
}, "strip", z.ZodTypeAny, {
    heartbeat_s: number;
    domain_allowlist: string[];
    download_parallel: number;
    download_window: {
        start: string;
        end: string;
    } | null;
    volume: number;
    free_space_min: string;
}, {
    heartbeat_s: number;
    domain_allowlist: string[];
    download_parallel: number;
    download_window: {
        start: string;
        end: string;
    } | null;
    volume: number;
    free_space_min: string;
}>;
export declare const manifestAssetSchema: z.ZodObject<{
    url: z.ZodString;
    size: z.ZodNumber;
    sha256: z.ZodString;
    mime: z.ZodString;
}, "strip", z.ZodTypeAny, {
    sha256: string;
    url: string;
    size: number;
    mime: string;
}, {
    sha256: string;
    url: string;
    size: number;
    mime: string;
}>;
export declare const manifestItemScheduleSchema: z.ZodObject<{
    rrule: z.ZodOptional<z.ZodString>;
    start: z.ZodOptional<z.ZodString>;
    end: z.ZodOptional<z.ZodString>;
}, "strip", z.ZodTypeAny, {
    start?: string | undefined;
    end?: string | undefined;
    rrule?: string | undefined;
}, {
    start?: string | undefined;
    end?: string | undefined;
    rrule?: string | undefined;
}>;
export declare const manifestItemSchema: z.ZodObject<{
    id: z.ZodString;
    type: z.ZodEnum<["image", "video", "animation", "web", "youtube", "hls", "widget", "doc", "playlist"]>;
    duration: z.ZodOptional<z.ZodNumber>;
    asset_id: z.ZodOptional<z.ZodString>;
    url: z.ZodOptional<z.ZodString>;
    priority: z.ZodNumber;
    schedule: z.ZodOptional<z.ZodObject<{
        rrule: z.ZodOptional<z.ZodString>;
        start: z.ZodOptional<z.ZodString>;
        end: z.ZodOptional<z.ZodString>;
    }, "strip", z.ZodTypeAny, {
        start?: string | undefined;
        end?: string | undefined;
        rrule?: string | undefined;
    }, {
        start?: string | undefined;
        end?: string | undefined;
        rrule?: string | undefined;
    }>>;
    target: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodAny>>;
    children: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
    meta: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodAny>>;
}, "strip", z.ZodTypeAny, {
    type: "image" | "video" | "animation" | "web" | "youtube" | "hls" | "widget" | "doc" | "playlist";
    id: string;
    priority: number;
    url?: string | undefined;
    duration?: number | undefined;
    asset_id?: string | undefined;
    schedule?: {
        start?: string | undefined;
        end?: string | undefined;
        rrule?: string | undefined;
    } | undefined;
    target?: Record<string, any> | undefined;
    children?: string[] | undefined;
    meta?: Record<string, any> | undefined;
}, {
    type: "image" | "video" | "animation" | "web" | "youtube" | "hls" | "widget" | "doc" | "playlist";
    id: string;
    priority: number;
    url?: string | undefined;
    duration?: number | undefined;
    asset_id?: string | undefined;
    schedule?: {
        start?: string | undefined;
        end?: string | undefined;
        rrule?: string | undefined;
    } | undefined;
    target?: Record<string, any> | undefined;
    children?: string[] | undefined;
    meta?: Record<string, any> | undefined;
}>;
export declare const signingKeyInfoSchema: z.ZodObject<{
    kid: z.ZodString;
    jwk: z.ZodRecord<z.ZodString, z.ZodAny>;
}, "strip", z.ZodTypeAny, {
    kid: string;
    jwk: Record<string, any>;
}, {
    kid: string;
    jwk: Record<string, any>;
}>;
export declare const manifestSchema: z.ZodObject<{
    version: z.ZodString;
    screen: z.ZodObject<{
        name: z.ZodString;
        orientation: z.ZodEnum<["landscape", "portrait"]>;
        timezone: z.ZodString;
    }, "strip", z.ZodTypeAny, {
        name: string;
        orientation: "landscape" | "portrait";
        timezone: string;
    }, {
        name: string;
        orientation: "landscape" | "portrait";
        timezone: string;
    }>;
    root: z.ZodString;
    items: z.ZodRecord<z.ZodString, z.ZodObject<{
        id: z.ZodString;
        type: z.ZodEnum<["image", "video", "animation", "web", "youtube", "hls", "widget", "doc", "playlist"]>;
        duration: z.ZodOptional<z.ZodNumber>;
        asset_id: z.ZodOptional<z.ZodString>;
        url: z.ZodOptional<z.ZodString>;
        priority: z.ZodNumber;
        schedule: z.ZodOptional<z.ZodObject<{
            rrule: z.ZodOptional<z.ZodString>;
            start: z.ZodOptional<z.ZodString>;
            end: z.ZodOptional<z.ZodString>;
        }, "strip", z.ZodTypeAny, {
            start?: string | undefined;
            end?: string | undefined;
            rrule?: string | undefined;
        }, {
            start?: string | undefined;
            end?: string | undefined;
            rrule?: string | undefined;
        }>>;
        target: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodAny>>;
        children: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
        meta: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodAny>>;
    }, "strip", z.ZodTypeAny, {
        type: "image" | "video" | "animation" | "web" | "youtube" | "hls" | "widget" | "doc" | "playlist";
        id: string;
        priority: number;
        url?: string | undefined;
        duration?: number | undefined;
        asset_id?: string | undefined;
        schedule?: {
            start?: string | undefined;
            end?: string | undefined;
            rrule?: string | undefined;
        } | undefined;
        target?: Record<string, any> | undefined;
        children?: string[] | undefined;
        meta?: Record<string, any> | undefined;
    }, {
        type: "image" | "video" | "animation" | "web" | "youtube" | "hls" | "widget" | "doc" | "playlist";
        id: string;
        priority: number;
        url?: string | undefined;
        duration?: number | undefined;
        asset_id?: string | undefined;
        schedule?: {
            start?: string | undefined;
            end?: string | undefined;
            rrule?: string | undefined;
        } | undefined;
        target?: Record<string, any> | undefined;
        children?: string[] | undefined;
        meta?: Record<string, any> | undefined;
    }>>;
    assets: z.ZodRecord<z.ZodString, z.ZodObject<{
        url: z.ZodString;
        size: z.ZodNumber;
        sha256: z.ZodString;
        mime: z.ZodString;
    }, "strip", z.ZodTypeAny, {
        sha256: string;
        url: string;
        size: number;
        mime: string;
    }, {
        sha256: string;
        url: string;
        size: number;
        mime: string;
    }>>;
    pin_verifier: z.ZodObject<{
        alg: z.ZodLiteral<"pbkdf2-sha256">;
        iter: z.ZodNumber;
        salt: z.ZodString;
        hash: z.ZodString;
    }, "strip", z.ZodTypeAny, {
        alg: "pbkdf2-sha256";
        iter: number;
        salt: string;
        hash: string;
    }, {
        alg: "pbkdf2-sha256";
        iter: number;
        salt: string;
        hash: string;
    }>;
    policy: z.ZodObject<{
        domain_allowlist: z.ZodArray<z.ZodString, "many">;
        heartbeat_s: z.ZodNumber;
        download_parallel: z.ZodNumber;
        download_window: z.ZodNullable<z.ZodObject<{
            start: z.ZodString;
            end: z.ZodString;
        }, "strip", z.ZodTypeAny, {
            start: string;
            end: string;
        }, {
            start: string;
            end: string;
        }>>;
        volume: z.ZodNumber;
        free_space_min: z.ZodString;
    }, "strip", z.ZodTypeAny, {
        heartbeat_s: number;
        domain_allowlist: string[];
        download_parallel: number;
        download_window: {
            start: string;
            end: string;
        } | null;
        volume: number;
        free_space_min: string;
    }, {
        heartbeat_s: number;
        domain_allowlist: string[];
        download_parallel: number;
        download_window: {
            start: string;
            end: string;
        } | null;
        volume: number;
        free_space_min: string;
    }>;
    keys: z.ZodArray<z.ZodObject<{
        kid: z.ZodString;
        jwk: z.ZodRecord<z.ZodString, z.ZodAny>;
    }, "strip", z.ZodTypeAny, {
        kid: string;
        jwk: Record<string, any>;
    }, {
        kid: string;
        jwk: Record<string, any>;
    }>, "many">;
    sig: z.ZodObject<{
        kid: z.ZodString;
        alg: z.ZodLiteral<"ES256">;
        value: z.ZodString;
    }, "strip", z.ZodTypeAny, {
        value: string;
        kid: string;
        alg: "ES256";
    }, {
        value: string;
        kid: string;
        alg: "ES256";
    }>;
}, "strip", z.ZodTypeAny, {
    sig: {
        value: string;
        kid: string;
        alg: "ES256";
    };
    version: string;
    screen: {
        name: string;
        orientation: "landscape" | "portrait";
        timezone: string;
    };
    root: string;
    items: Record<string, {
        type: "image" | "video" | "animation" | "web" | "youtube" | "hls" | "widget" | "doc" | "playlist";
        id: string;
        priority: number;
        url?: string | undefined;
        duration?: number | undefined;
        asset_id?: string | undefined;
        schedule?: {
            start?: string | undefined;
            end?: string | undefined;
            rrule?: string | undefined;
        } | undefined;
        target?: Record<string, any> | undefined;
        children?: string[] | undefined;
        meta?: Record<string, any> | undefined;
    }>;
    assets: Record<string, {
        sha256: string;
        url: string;
        size: number;
        mime: string;
    }>;
    pin_verifier: {
        alg: "pbkdf2-sha256";
        iter: number;
        salt: string;
        hash: string;
    };
    policy: {
        heartbeat_s: number;
        domain_allowlist: string[];
        download_parallel: number;
        download_window: {
            start: string;
            end: string;
        } | null;
        volume: number;
        free_space_min: string;
    };
    keys: {
        kid: string;
        jwk: Record<string, any>;
    }[];
}, {
    sig: {
        value: string;
        kid: string;
        alg: "ES256";
    };
    version: string;
    screen: {
        name: string;
        orientation: "landscape" | "portrait";
        timezone: string;
    };
    root: string;
    items: Record<string, {
        type: "image" | "video" | "animation" | "web" | "youtube" | "hls" | "widget" | "doc" | "playlist";
        id: string;
        priority: number;
        url?: string | undefined;
        duration?: number | undefined;
        asset_id?: string | undefined;
        schedule?: {
            start?: string | undefined;
            end?: string | undefined;
            rrule?: string | undefined;
        } | undefined;
        target?: Record<string, any> | undefined;
        children?: string[] | undefined;
        meta?: Record<string, any> | undefined;
    }>;
    assets: Record<string, {
        sha256: string;
        url: string;
        size: number;
        mime: string;
    }>;
    pin_verifier: {
        alg: "pbkdf2-sha256";
        iter: number;
        salt: string;
        hash: string;
    };
    policy: {
        heartbeat_s: number;
        domain_allowlist: string[];
        download_parallel: number;
        download_window: {
            start: string;
            end: string;
        } | null;
        volume: number;
        free_space_min: string;
    };
    keys: {
        kid: string;
        jwk: Record<string, any>;
    }[];
}>;
export declare const updatesResponseSchema: z.ZodObject<{
    version: z.ZodString;
    notes: z.ZodString;
    pub_date: z.ZodString;
    url: z.ZodString;
    signature: z.ZodString;
}, "strip", z.ZodTypeAny, {
    version: string;
    url: string;
    notes: string;
    pub_date: string;
    signature: string;
}, {
    version: string;
    url: string;
    notes: string;
    pub_date: string;
    signature: string;
}>;
export declare const pairingRegisterRequestSchema: z.ZodObject<{
    node_name: z.ZodString;
    pin_verifier: z.ZodObject<{
        alg: z.ZodLiteral<"pbkdf2-sha256">;
        iter: z.ZodNumber;
        salt: z.ZodString;
        hash: z.ZodString;
    }, "strip", z.ZodTypeAny, {
        alg: "pbkdf2-sha256";
        iter: number;
        salt: string;
        hash: string;
    }, {
        alg: "pbkdf2-sha256";
        iter: number;
        salt: string;
        hash: string;
    }>;
    public_key: z.ZodRecord<z.ZodString, z.ZodAny>;
    platform: z.ZodString;
    mode: z.ZodString;
    version: z.ZodString;
    capabilities: z.ZodObject<{
        codecs: z.ZodArray<z.ZodString, "many">;
        max_resolution: z.ZodTuple<[z.ZodNumber, z.ZodNumber], null>;
        audio_out: z.ZodEnum<["hdmi", "analog", "none"]>;
        hls: z.ZodBoolean;
        webrtc: z.ZodBoolean;
        service_worker: z.ZodBoolean;
        wake_lock: z.ZodBoolean;
        mediacaps: z.ZodRecord<z.ZodString, z.ZodString>;
    }, "strip", z.ZodTypeAny, {
        hls: boolean;
        codecs: string[];
        max_resolution: [number, number];
        audio_out: "hdmi" | "analog" | "none";
        webrtc: boolean;
        service_worker: boolean;
        wake_lock: boolean;
        mediacaps: Record<string, string>;
    }, {
        hls: boolean;
        codecs: string[];
        max_resolution: [number, number];
        audio_out: "hdmi" | "analog" | "none";
        webrtc: boolean;
        service_worker: boolean;
        wake_lock: boolean;
        mediacaps: Record<string, string>;
    }>;
}, "strip", z.ZodTypeAny, {
    version: string;
    pin_verifier: {
        alg: "pbkdf2-sha256";
        iter: number;
        salt: string;
        hash: string;
    };
    platform: string;
    mode: string;
    capabilities: {
        hls: boolean;
        codecs: string[];
        max_resolution: [number, number];
        audio_out: "hdmi" | "analog" | "none";
        webrtc: boolean;
        service_worker: boolean;
        wake_lock: boolean;
        mediacaps: Record<string, string>;
    };
    node_name: string;
    public_key: Record<string, any>;
}, {
    version: string;
    pin_verifier: {
        alg: "pbkdf2-sha256";
        iter: number;
        salt: string;
        hash: string;
    };
    platform: string;
    mode: string;
    capabilities: {
        hls: boolean;
        codecs: string[];
        max_resolution: [number, number];
        audio_out: "hdmi" | "analog" | "none";
        webrtc: boolean;
        service_worker: boolean;
        wake_lock: boolean;
        mediacaps: Record<string, string>;
    };
    node_name: string;
    public_key: Record<string, any>;
}>;
export declare const pairingRegisterResponseSchema: z.ZodObject<{
    device_id: z.ZodUnion<[z.ZodString, z.ZodString]>;
    pairing_code: z.ZodString;
    qr_token: z.ZodString;
    poll_token: z.ZodString;
    expires_in: z.ZodNumber;
}, "strip", z.ZodTypeAny, {
    device_id: string;
    pairing_code: string;
    qr_token: string;
    poll_token: string;
    expires_in: number;
}, {
    device_id: string;
    pairing_code: string;
    qr_token: string;
    poll_token: string;
    expires_in: number;
}>;
//# sourceMappingURL=schemas.d.ts.map