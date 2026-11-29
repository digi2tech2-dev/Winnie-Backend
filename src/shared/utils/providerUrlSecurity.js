'use strict';

/**
 * Guard provider endpoints before credentials can be sent to them.
 *
 * Provider URLs are administrative configuration, but they are still an
 * outbound network boundary: a private or attacker-controlled endpoint could
 * otherwise be used to reach internal services or collect provider tokens.
 */

const dns = require('dns');
const net = require('net');
const { BusinessRuleError } = require('../errors/AppError');
const { hasSecretValue, isEncryptedSecret } = require('./secretEncryption');

const CREDENTIAL_FIELDS = Object.freeze(['apiToken', 'apiKey', 'username', 'password']);
const REDACTED_CREDENTIAL_VALUES = new Set(['[redacted]', 'redacted', '********', '*********', '••••••••']);

const fail = (message, code) => {
    throw new BusinessRuleError(message, code);
};

const ipv4ToNumber = (address) => address
    .split('.')
    .reduce((value, part) => (value * 256) + Number(part), 0);

const isPrivateIpv4 = (address) => {
    const value = ipv4ToNumber(address);
    const inRange = (start, prefixBits) => {
        const mask = prefixBits === 0 ? 0 : ((0xffffffff << (32 - prefixBits)) >>> 0);
        return ((value >>> 0) & mask) === ((start >>> 0) & mask);
    };

    return inRange(ipv4ToNumber('0.0.0.0'), 8)
        || inRange(ipv4ToNumber('10.0.0.0'), 8)
        || inRange(ipv4ToNumber('100.64.0.0'), 10)
        || inRange(ipv4ToNumber('127.0.0.0'), 8)
        || inRange(ipv4ToNumber('169.254.0.0'), 16)
        || inRange(ipv4ToNumber('172.16.0.0'), 12)
        || inRange(ipv4ToNumber('192.0.0.0'), 24)
        || inRange(ipv4ToNumber('192.0.2.0'), 24)
        || inRange(ipv4ToNumber('192.168.0.0'), 16)
        || inRange(ipv4ToNumber('198.18.0.0'), 15)
        || inRange(ipv4ToNumber('198.51.100.0'), 24)
        || inRange(ipv4ToNumber('203.0.113.0'), 24)
        || inRange(ipv4ToNumber('224.0.0.0'), 4);
};

const ipv6ToBigInt = (address) => {
    const [left, right] = address.toLowerCase().split('::');
    const leftParts = left ? left.split(':') : [];
    const rightParts = right ? right.split(':') : [];
    const expandIpv4 = (parts) => {
        const last = parts.at(-1);
        if (!last || !last.includes('.')) return parts;
        const number = ipv4ToNumber(last);
        return [...parts.slice(0, -1), (number >>> 16).toString(16), (number & 0xffff).toString(16)];
    };
    const start = expandIpv4(leftParts);
    const end = expandIpv4(rightParts);
    const parts = address.includes('::')
        ? [...start, ...Array(Math.max(0, 8 - start.length - end.length)).fill('0'), ...end]
        : start;

    return parts.reduce((value, part) => (value << 16n) + BigInt(`0x${part || '0'}`), 0n);
};

const isPrivateIpv6 = (address) => {
    const value = ipv6ToBigInt(address);
    const mappedIpv4Prefix = 0xffffn;
    const isIpv4Mapped = (value >> 32n) === mappedIpv4Prefix;
    if (isIpv4Mapped) {
        const ipv4 = Number(value & 0xffffffffn);
        return isPrivateIpv4([
            (ipv4 >>> 24) & 0xff,
            (ipv4 >>> 16) & 0xff,
            (ipv4 >>> 8) & 0xff,
            ipv4 & 0xff,
        ].join('.'));
    }

    return value === 0n
        || value === 1n
        || (value >> 121n) === 0x7en // fc00::/7
        || (value >> 118n) === 0x3fan; // fe80::/10
};

const isPrivateOrReservedAddress = (address) => {
    const family = net.isIP(address);
    if (family === 4) return isPrivateIpv4(address);
    if (family === 6) return isPrivateIpv6(address);
    return true;
};

const parseProviderUrl = (value) => {
    let url;
    try {
        url = new URL(String(value));
    } catch (_) {
        fail('Provider URL must be a valid HTTPS URL.', 'PROVIDER_URL_INVALID');
    }

    if (url.protocol !== 'https:') {
        fail('Provider URL must use HTTPS.', 'PROVIDER_URL_HTTPS_REQUIRED');
    }
    if (url.username || url.password) {
        fail('Provider URL must not contain credentials.', 'PROVIDER_URL_CREDENTIALS_FORBIDDEN');
    }
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    if (!hostname || hostname === 'localhost' || hostname.endsWith('.localhost')
        || hostname.endsWith('.local') || hostname.endsWith('.internal')) {
        fail('Provider URL must use a public hostname.', 'PROVIDER_URL_PRIVATE_HOST');
    }
    if (net.isIP(hostname) && isPrivateOrReservedAddress(hostname)) {
        fail('Provider URL must not target a private or reserved network address.', 'PROVIDER_URL_PRIVATE_ADDRESS');
    }

    return url;
};

/**
 * Validate a provider URL, including DNS resolution in non-test environments.
 * All resolved addresses must be public so a hostname cannot mix a public IP
 * with a private fallback address.
 */
const assertSafeProviderBaseUrl = async (value, { lookup } = {}) => {
    const url = parseProviderUrl(value);
    const resolve = lookup || dns.promises.lookup;
    const shouldResolve = Boolean(lookup) || process.env.NODE_ENV !== 'test';

    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    if (shouldResolve && !net.isIP(hostname)) {
        let records;
        try {
            records = await resolve(hostname, { all: true, verbatim: true });
        } catch (_) {
            fail('Provider hostname could not be resolved to a public address.', 'PROVIDER_URL_UNRESOLVABLE');
        }

        if (!Array.isArray(records) || records.length === 0
            || records.some((record) => isPrivateOrReservedAddress(record.address))) {
            fail('Provider hostname must resolve only to public addresses.', 'PROVIDER_URL_PRIVATE_ADDRESS');
        }
    }

    return url.toString().replace(/\/$/, '');
};

const isReenteredCredential = (value) => {
    if (!hasSecretValue(value) || isEncryptedSecret(String(value).trim())) return false;
    return !REDACTED_CREDENTIAL_VALUES.has(String(value).trim().toLowerCase());
};

/**
 * Existing encrypted credentials must never silently follow a changed endpoint.
 * Require the administrator to explicitly provide every credential currently
 * configured on the provider before accepting the URL change.
 */
const assertCredentialsReenteredForUrlChange = (provider, updates) => {
    const missingFields = CREDENTIAL_FIELDS.filter((field) => (
        hasSecretValue(provider[field]) && !isReenteredCredential(updates[field])
    ));

    if (missingFields.length > 0) {
        fail(
            'Changing a provider URL requires re-entering its configured credentials.',
            'PROVIDER_CREDENTIAL_REENTRY_REQUIRED'
        );
    }
};

module.exports = {
    assertSafeProviderBaseUrl,
    assertCredentialsReenteredForUrlChange,
    isPrivateOrReservedAddress,
};
