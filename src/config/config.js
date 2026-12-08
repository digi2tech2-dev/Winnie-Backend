'use strict';

const { parseTamaraMarkets } = require('../modules/payments/tamara/tamara.market');

/**
 * Centralized application configuration.
 * All environment variable access should go through this file.
 */
const parseBoolean = (value, fallback = false) => {
    if (value === undefined || value === null || value === '') return fallback;
    return ['true', '1', 'yes', 'on'].includes(String(value).trim().toLowerCase());
};

const localApiUrl = `http://localhost:${process.env.PORT || 5000}`;
const configuredFrontendUrl = process.env.FRONTEND_URL;
const frontendUrl = configuredFrontendUrl || 'http://localhost:5173';

const config = {
    env: process.env.NODE_ENV || 'development',
    port: parseInt(process.env.PORT, 10) || 5000,

    db: {
        uri: process.env.MONGO_URI,
    },

    jwt: {
        secret: process.env.JWT_SECRET,
        expiresIn: process.env.JWT_EXPIRES_IN || '7d',
    },

    secureUploads: {
        signingSecret: process.env.SECURE_UPLOAD_SIGNING_SECRET || process.env.JWT_SECRET,
        urlTtlSeconds: parseInt(process.env.SECURE_UPLOAD_URL_TTL_SECONDS || '600', 10),
    },

    bcrypt: {
        rounds: parseInt(process.env.BCRYPT_ROUNDS, 10) || 12,
    },

    // ── Google OAuth ────────────────────────────────────────────────────────────
    google: {
        clientId: process.env.GOOGLE_CLIENT_ID,
        clientSecret: process.env.GOOGLE_CLIENT_SECRET,
        callbackUrl: process.env.GOOGLE_CALLBACK_URL ||
            `${localApiUrl}/api/auth/google/callback`,
    },

    // ── Email / SMTP ────────────────────────────────────────────────────────────
    email: {
        host: process.env.SMTP_HOST || 'smtp.mailtrap.io',
        port: parseInt(process.env.SMTP_PORT || '587', 10),
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS,
        from: process.env.EMAIL_FROM || 'noreply@example.com',
        secure: parseBoolean(process.env.SMTP_SECURE, parseInt(process.env.SMTP_PORT || '587', 10) === 465),
        requireTLS: parseBoolean(process.env.SMTP_REQUIRE_TLS, false),
        // Public base URL for account verification links.
        appUrl: process.env.APP_URL || configuredFrontendUrl || localApiUrl,
    },

    // ── Frontend ────────────────────────────────────────────────────────────────
    frontend: {
        url: frontendUrl,
        verifyRedirectUrl: process.env.FRONTEND_VERIFY_REDIRECT_URL ||
            `${frontendUrl}/email-verified`,
    },

    // ── CORS ────────────────────────────────────────────────────────────────────
    cors: {
        allowedOrigins: process.env.ALLOWED_ORIGINS || 'http://localhost:5173',
    },

    payments: {
        enabled: process.env.PAYMENTS_ENABLED !== 'false',
        defaultGateway: (process.env.PAYMENT_DEFAULT_GATEWAY || 'MOCK').toUpperCase(),
        allowedGateways: (process.env.PAYMENT_ALLOWED_GATEWAYS || 'MOCK')
            .split(',')
            .map((gateway) => gateway.trim().toUpperCase())
            .filter(Boolean),
        minAmount: parseFloat(process.env.PAYMENT_MIN_AMOUNT || '1'),
        maxAmount: parseFloat(process.env.PAYMENT_MAX_AMOUNT || '10000'),
        mockCheckoutBaseUrl: process.env.MOCK_PAYMENT_CHECKOUT_BASE_URL ||
            `${process.env.FRONTEND_URL || 'http://localhost:5173'}/mock-payment`,
        networkInternational: {
            enabled: process.env.NETWORK_INTERNATIONAL_ENABLED === 'true',
            env: (process.env.NETWORK_INTERNATIONAL_ENV || 'sandbox').toLowerCase(),
            baseUrl: process.env.NETWORK_INTERNATIONAL_BASE_URL,
            apiKey: process.env.NETWORK_INTERNATIONAL_API_KEY,
            outletRef: process.env.NETWORK_INTERNATIONAL_OUTLET_REF,
            currency: (process.env.NETWORK_INTERNATIONAL_CURRENCY || 'AED').toUpperCase(),
            returnUrl: process.env.NETWORK_INTERNATIONAL_RETURN_URL ||
                `${process.env.FRONTEND_URL || 'http://localhost:5173'}/payment/success`,
            cancelUrl: process.env.NETWORK_INTERNATIONAL_CANCEL_URL ||
                `${process.env.FRONTEND_URL || 'http://localhost:5173'}/payment/cancel`,
            webhookSecret: process.env.NETWORK_INTERNATIONAL_WEBHOOK_SECRET,
            webhookSecretHeader: process.env.NETWORK_INTERNATIONAL_WEBHOOK_SECRET_HEADER ||
                'x-network-webhook-secret',
        },
        paymento: {
            enabled: process.env.PAYMENTO_ENABLED === 'true',
            apiBaseUrl: process.env.PAYMENTO_API_BASE_URL || 'https://api.paymento.io',
            apiKey: process.env.PAYMENTO_API_KEY,
            ipnSecret: process.env.PAYMENTO_IPN_SECRET,
            returnUrl: process.env.PAYMENTO_RETURN_URL ||
                `${process.env.FRONTEND_URL || 'http://localhost:5173'}/payment/success`,
            cancelUrl: process.env.PAYMENTO_CANCEL_URL ||
                `${process.env.FRONTEND_URL || 'http://localhost:5173'}/payment/cancel`,
            pendingUrl: process.env.PAYMENTO_PENDING_URL ||
                `${process.env.FRONTEND_URL || 'http://localhost:5173'}/payment/pending`,
            ipnUrl: process.env.PAYMENTO_IPN_URL ||
                `${process.env.APP_URL || `http://localhost:${process.env.PORT || 5000}`}/api/webhooks/payments/paymento`,
            fiatCurrency: (process.env.PAYMENTO_FIAT_CURRENCY || 'USD').toUpperCase(),
            allowedCrypto: (process.env.PAYMENTO_ALLOWED_CRYPTO || 'USDT').toUpperCase(),
            riskSpeed: parseFloat(process.env.PAYMENTO_RISK_SPEED || '1'),
            createPath: process.env.PAYMENTO_CREATE_PATH || '/v1/payment/request',
            verifyPath: process.env.PAYMENTO_VERIFY_PATH || '/v1/payment/verify',
        },
        ziina: {
            enabled: process.env.ZIINA_ENABLED === 'true',
            apiBaseUrl: process.env.ZIINA_API_BASE_URL || 'https://api-v2.ziina.com/api',
            accessToken: process.env.ZIINA_ACCESS_TOKEN,
            currency: (process.env.ZIINA_CURRENCY || 'AED').toUpperCase(),
            testMode: process.env.ZIINA_TEST_MODE === 'true',
            successUrl: process.env.ZIINA_SUCCESS_URL ||
                `${process.env.FRONTEND_URL || 'http://localhost:5173'}/payment/success?provider=ziina&payment_intent_id={PAYMENT_INTENT_ID}`,
            cancelUrl: process.env.ZIINA_CANCEL_URL ||
                `${process.env.FRONTEND_URL || 'http://localhost:5173'}/payment/cancel?provider=ziina&payment_intent_id={PAYMENT_INTENT_ID}`,
            failureUrl: process.env.ZIINA_FAILURE_URL ||
                `${process.env.FRONTEND_URL || 'http://localhost:5173'}/payment/cancel?provider=ziina&payment_intent_id={PAYMENT_INTENT_ID}`,
            webhookUrl: process.env.ZIINA_WEBHOOK_URL ||
                `${process.env.APP_URL || `http://localhost:${process.env.PORT || 5000}`}/api/webhooks/payments/ziina`,
            webhookSecret: process.env.ZIINA_WEBHOOK_SECRET,
        },
        // Direct order payments only. This remains deliberately disabled until
        // sandbox validation, webhook verification, and release approval pass.
        // No Tamara value is ever exposed to the browser.
        tamara: {
            enabled: process.env.TAMARA_ENABLED === 'true',
            env: (process.env.TAMARA_ENV || 'sandbox').toLowerCase(),
            // One exact settlement currency per enabled checkout country.
            // Current merchant approval is UAE only; add a market only after
            // Tamara has enabled it for the production merchant account.
            markets: parseTamaraMarkets(process.env.TAMARA_MARKETS),
            apiBaseUrl: process.env.TAMARA_API_BASE_URL,
            apiTokens: { AE: process.env.TAMARA_API_TOKEN_AE, SA: process.env.TAMARA_API_TOKEN_SA },
            notificationTokens: {
                AE: process.env.TAMARA_NOTIFICATION_TOKEN_AE,
                SA: process.env.TAMARA_NOTIFICATION_TOKEN_SA,
            },
            returnUrl: process.env.TAMARA_RETURN_URL ||
                `${process.env.FRONTEND_URL || 'http://localhost:5173'}/payment/tamara/return`,
            cancelUrl: process.env.TAMARA_CANCEL_URL ||
                `${process.env.FRONTEND_URL || 'http://localhost:5173'}/payment/tamara/cancel`,
            webhookUrl: process.env.TAMARA_WEBHOOK_URL ||
                `${process.env.APP_URL || `http://localhost:${process.env.PORT || 5000}`}/api/webhooks/payments/tamara`,
            timeoutMs: parseInt(process.env.TAMARA_TIMEOUT_MS || '10000', 10) || 10000,
        },
    },

    providerCredentials: {
        key: process.env.PROVIDER_CREDENTIALS_KEY,
    },

    providers: {
        fazerCards: {
            enabled: process.env.FAZERCARDS_ENABLED === 'true',
            apiBaseUrl: process.env.FAZERCARDS_API_BASE_URL || 'https://api.fzr.cards/api/v2',
            apiKey: process.env.FAZERCARDS_API_KEY,
            timeoutMs: parseInt(process.env.FAZERCARDS_TIMEOUT_MS || '20000', 10),
            topupOrderStatusPath: process.env.FAZERCARDS_TOPUP_ORDER_STATUS_PATH || null,
            realOrdersEnabled: process.env.FAZERCARDS_REAL_ORDERS_ENABLED === 'true',
            customerPurchaseEnabled: process.env.FAZERCARDS_CUSTOMER_PURCHASE_ENABLED !== 'false',
            maxOrderUsd: process.env.FAZERCARDS_MAX_ORDER_USD === undefined
                ? 1.00
                : parseFloat(process.env.FAZERCARDS_MAX_ORDER_USD),
            codeDeliveryEnabled: process.env.FAZERCARDS_CODE_DELIVERY_ENABLED === 'true',
            codeDeliveryMaxOrderUsd: process.env.FAZERCARDS_CODE_DELIVERY_MAX_ORDER_USD === undefined
                ? 3.00
                : parseFloat(process.env.FAZERCARDS_CODE_DELIVERY_MAX_ORDER_USD),
            webhookEnabled: process.env.FAZERCARDS_WEBHOOK_ENABLED === 'true',
            webhookSecret: process.env.FAZERCARDS_WEBHOOK_SECRET || '',
            // Explicit opt-in: recovery never runs merely because the provider
            // is enabled. Operations must deliberately enable it after review.
            recoveryEnabled: process.env.FAZERCARDS_RECOVERY_ENABLED === 'true',
            recoveryBatchSize: Math.min(200, Math.max(1, parseInt(process.env.FAZERCARDS_RECOVERY_BATCH_SIZE || '25', 10) || 25)),
            recoveryLeaseMs: Math.min(30 * 60 * 1000, Math.max(30 * 1000, parseInt(process.env.FAZERCARDS_RECOVERY_LEASE_MS || '300000', 10) || 300000)),
            steamGiftsIndexMaxResults: process.env.FAZERCARDS_STEAM_GIFTS_INDEX_MAX_RESULTS === undefined
                ? null
                : parseInt(process.env.FAZERCARDS_STEAM_GIFTS_INDEX_MAX_RESULTS, 10),
            blockedRegions: (process.env.FAZERCARDS_BLOCKED_REGIONS || 'RU,RUSSIA,CIS')
                .split(',')
                .map((region) => region.trim().toUpperCase())
                .filter(Boolean),
        },
        xenaRecharge: {
            enabled: process.env.XENA_RECHARGE_ENABLED === 'true',
            apiBaseUrl: process.env.XENA_API_BASE_URL || 'https://api.digiteech.me',
            timeoutMs: parseInt(process.env.XENA_TIMEOUT_MS || '20000', 10),
        },
    },

};

// Guard: fail fast if critical configs are missing
const required = ['MONGO_URI', 'JWT_SECRET'];
const missing = required.filter((key) => !process.env[key]);
if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
}

module.exports = config;
