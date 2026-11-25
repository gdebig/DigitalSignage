/**
 * RFC 8785 JSON Canonicalization Scheme (JCS)
 * Canonicalizes JSON values into a deterministic byte-for-byte representation.
 */
export function canonicalizeJson(value) {
    if (value === null) {
        return 'null';
    }
    const type = typeof value;
    if (type === 'boolean') {
        return value ? 'true' : 'false';
    }
    if (type === 'number') {
        if (!Number.isFinite(value)) {
            throw new TypeError('Cannot canonicalize non-finite number');
        }
        // RFC 8785: -0 must be serialized as 0
        if (Object.is(value, -0)) {
            return '0';
        }
        return JSON.stringify(value);
    }
    if (type === 'string') {
        return JSON.stringify(value);
    }
    if (Array.isArray(value)) {
        const elements = [];
        for (let i = 0; i < value.length; i++) {
            const val = value[i];
            if (val === undefined || typeof val === 'symbol' || typeof val === 'function') {
                elements.push('null');
            }
            else {
                elements.push(canonicalizeJson(val));
            }
        }
        return `[${elements.join(',')}]`;
    }
    if (type === 'object') {
        // If the object has a toJSON method, use its result
        if (typeof value.toJSON === 'function') {
            return canonicalizeJson(value.toJSON());
        }
        // RFC 8785: Property keys are sorted by UTF-16 code units
        const keys = Object.keys(value).sort((a, b) => {
            return a < b ? -1 : a > b ? 1 : 0;
        });
        const pairs = [];
        for (const key of keys) {
            const val = value[key];
            // Skip undefined, functions, symbols
            if (val === undefined || typeof val === 'function' || typeof val === 'symbol') {
                continue;
            }
            pairs.push(`${JSON.stringify(key)}:${canonicalizeJson(val)}`);
        }
        return `{${pairs.join(',')}}`;
    }
    // Functions, symbols, undefined serialize as undefined (or throw in strict object context)
    return 'null';
}
//# sourceMappingURL=canonical.js.map