'use strict';

require('dotenv').config();

const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const morgan = require('morgan');

const config = require('./config/config');
const globalErrorHandler = require('./shared/errors/errorHandler');
const { AppError } = require('./shared/errors/AppError');
const { apiLimiter } = require('./shared/middlewares/rateLimiter');

// ── Module Routers ────────────────────────────────────────────────────────────
const authRoutes = require('./modules/auth/auth.routes');
const userRoutes = require('./modules/users/user.routes');
const groupRoutes = require('./modules/groups/group.routes');
const productRoutes = require('./modules/products/product.routes');
const orderRoutes = require('./modules/orders/order.routes');
const walletRoutes = require('./modules/wallet/wallet.routes');
const auditRoutes = require('./modules/audit/audit.routes');
const depositRoutes = require('./modules/deposits/deposit.routes');
const paymentRoutes = require('./modules/payments/payment.routes');
const paymentWebhookRoutes = require('./modules/payments/payment.webhook.routes');
const fazerCardsWebhookRoutes = require('./modules/providers/fazercards/fazercards.webhook.routes');
const referralRoutes = require('./modules/referrals/referral.routes');
const groupRequestRoutes = require('./modules/groupRequests/groupRequest.routes');
const notificationRoutes = require('./modules/notifications/notification.routes');
const whatsappAdminRoutes = require('./modules/notifications/whatsapp/whatsappAdmin.routes');
const providerRoutes = require('./modules/providers/provider.routes');
const clientRoutes = require('./modules/client/client.routes');
const clientCompatRoutes = require('./modules/clientCompat/clientCompat.routes');
const { clientCompatLimiter } = require('./modules/clientCompat/clientCompat.rateLimiter');
const reviewRoutes = require('./modules/reviews/review.routes');
const announcementRoutes = require('./modules/announcements/announcement.routes');
const adminCatalogRoutes = require('./modules/admin/admin.catalog.routes');
const adminRoutes = require('./modules/admin/admin.routes');    // ← dashboard router
const meRoutes = require('./modules/me/me.routes');          // ← user panel
const currencyRoutes = require('./modules/currency/currency.routes');
const uploadRoutes = require('./shared/routes/upload.routes');
const secureUploadRoutes = require('./shared/routes/secureUpload.routes');
const path = require('path');
// Seed default settings on startup (idempotent, no-op if already seeded)
require('./modules/admin/setting.model').seedDefaultSettings().catch(() => { });


const app = express();
const API_PREFIX = '/api';

// ── Security Middlewares ──────────────────────────────────────────────────────
app.use(helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    crossOriginEmbedderPolicy: false,
}));
// ── CORS ──────────────────────────────────────────────────────────────────────
const getAllowedOrigins = () => {
    if (config.env === 'production') {
        const raw = process.env.ALLOWED_ORIGINS;
        if (!raw || !raw.trim()) {
            throw new Error(
                '[SECURITY] ALLOWED_ORIGINS env var is not set. ' +
                'Refusing to start in production with open CORS. ' +
                'Set ALLOWED_ORIGINS to a comma-separated list of allowed origins.'
            );
        }
        return raw.split(',').map((s) => s.trim()).filter(Boolean);
    }
    return '*'; // development / test — allow all
};

app.use(
    cors({
        origin: getAllowedOrigins(),
        methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'],
    })
);

// ── Request Parsing ───────────────────────────────────────────────────────────
const captureRawBody = (req, _res, buf) => {
    if (
        req.originalUrl?.startsWith(`${API_PREFIX}/webhooks/payments/paymento`) ||
        req.originalUrl?.startsWith(`${API_PREFIX}/webhooks/payments/ziina`) ||
        req.originalUrl?.startsWith(`${API_PREFIX}/webhooks/payments/tamara`) ||
        req.originalUrl?.startsWith(`${API_PREFIX}/webhooks/providers/fazercards`)
    ) {
        req.rawBody = Buffer.from(buf || Buffer.alloc(0));
    }
};

app.use(express.json({ limit: '10mb', verify: captureRawBody }));
app.use(express.urlencoded({ extended: true, limit: '10mb', verify: captureRawBody }));

// ── Logging ───────────────────────────────────────────────────────────────────
if (config.env !== 'test') {
    app.use(morgan(config.env === 'production' ? 'combined' : 'dev'));
}

// ── Static Files ──────────────────────────────────────────────────────────────
const uploadsRoot = path.join(__dirname, '..', 'uploads');
const publicUploadFolders = ['avatars', 'categories', 'payments', 'products'];

publicUploadFolders.forEach((folder) => {
    app.use(`/uploads/${folder}`, express.static(path.join(uploadsRoot, folder)));
});

// ── Passport (OAuth strategies) ───────────────────────────────────────────────
// Only initialize when Google credentials are configured.
// Tests and environments without GOOGLE_CLIENT_ID skip this safely.
if (config.google.clientId && config.google.clientSecret) {
    const passport = require('./config/google.strategy');
    app.use(passport.initialize());
}

// ── Health Check ──────────────────────────────────────────────────────────────
app.get('/health', (req, res) => {
    res.status(200).json({
        success: true,
        status: 'healthy',
        environment: config.env,
        timestamp: new Date().toISOString(),
    });
});

// ── API Routes ────────────────────────────────────────────────────────────────
app.use(API_PREFIX, (_req, res, next) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
    res.set('Surrogate-Control', 'no-store');
    next();
});

// Keep the legacy /api limiter unchanged. The canonical alias has its own
// documented 1000/IP response envelope and must not be consumed twice.
app.use(API_PREFIX, (req, res, next) => {
    if (req.path === '/client/api' || req.path.startsWith('/client/api/')) return next();
    return apiLimiter(req, res, next);
});

app.use('/client/api', clientCompatLimiter, clientCompatRoutes);

app.use(`${API_PREFIX}/auth`, authRoutes);
app.use(`${API_PREFIX}/users`, userRoutes);
app.use(`${API_PREFIX}/groups`, groupRoutes);
app.use(`${API_PREFIX}/products`, productRoutes);
app.use(`${API_PREFIX}/orders`, orderRoutes);
app.use(`${API_PREFIX}/wallet`, walletRoutes);
app.use(`${API_PREFIX}/audit`, auditRoutes);
app.use(`${API_PREFIX}/deposits`, depositRoutes);
app.use(`${API_PREFIX}/payments`, paymentRoutes);
app.use(`${API_PREFIX}/webhooks/payments`, paymentWebhookRoutes);
app.use(`${API_PREFIX}/webhooks/providers/fazercards`, fazerCardsWebhookRoutes);
app.use(`${API_PREFIX}/secure-uploads`, secureUploadRoutes);
app.use(`${API_PREFIX}`, referralRoutes);
app.use(`${API_PREFIX}`, groupRequestRoutes);
app.use(`${API_PREFIX}/notifications`, notificationRoutes);
app.use(`${API_PREFIX}/me/notifications`, notificationRoutes);
app.use(`${API_PREFIX}/providers`, providerRoutes);
app.use(`${API_PREFIX}/client/api`, clientCompatLimiter, clientCompatRoutes);
app.use(`${API_PREFIX}/client`, clientRoutes);
app.use(`${API_PREFIX}/public`, reviewRoutes.publicRouter);
app.use(`${API_PREFIX}/public`, announcementRoutes.publicRouter);
app.use(`${API_PREFIX}/reviews`, reviewRoutes.customerRouter);

// ── User Panel ─────────────────────────────────────────────────────────────────
app.use(`${API_PREFIX}/me`, meRoutes);

// ── Public Categories (no auth required — used by storefront/guest pages) ─────
app.get(`${API_PREFIX}/categories`, async (req, res) => {
    try {
        const categorySvc = require('./modules/categories/category.service');
        const hasSearch = Object.prototype.hasOwnProperty.call(req.query, 'search');
        const search = String(req.query.search ?? '').trim();
        if (hasSearch && (typeof req.query.search !== 'string' || search.length > 100)) {
            return res.status(400).json({ success: false, message: 'Search must be a string of up to 100 characters.' });
        }
        const categories = hasSearch
            ? await categorySvc.searchCategories(search)
            : await categorySvc.listCategories({ includeInactive: false });
        res.json({ success: true, message: 'Categories retrieved', data: { categories } });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Failed to load categories' });
    }
});

// ── Public Currencies (no auth required — used by registration page) ──────────
app.get(`${API_PREFIX}/currencies/active`, async (req, res) => {
    try {
        const { Currency } = require('./modules/currency/currency.model');
        const currencies = await Currency.find({ isActive: true })
            .select('code name symbol platformRate depositRate purchaseRate')
            .sort({ code: 1 });
        res.json({ success: true, message: 'Active currencies', data: { currencies } });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Failed to load currencies' });
    }
});

// ── Public Payment Settings (no auth required — used by customer deposit pages) ─
app.get(`${API_PREFIX}/settings/payment`, async (req, res) => {
    try {
        const { Setting } = require('./modules/admin/setting.model');
        const keys = ['paymentGroups', 'paymentCountryAccounts', 'paymentInstructions', 'whatsappNumber'];
        const settings = await Setting.find({ key: { $in: keys } }).lean();
        const find = (key) => settings.find((s) => s.key === key)?.value;

        const paymentGroups = (find('paymentGroups') || [])
            .filter((g) => g.isActive !== false)
            .map((g) => ({
                ...g,
                methods: (g.methods || []).filter((m) => m.isActive !== false),
            }))
            .filter((g) => g.methods && g.methods.length > 0);

        res.json({
            success: true,
            message: 'Payment settings',
            data: {
                paymentGroups,
                countryAccounts: find('paymentCountryAccounts') || [],
                instructions: find('paymentInstructions') || '',
                whatsappNumber: find('whatsappNumber') || '',
            },
        });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Failed to load payment settings' });
    }
});

// ── Public Catalog (no auth — showcase only, ALL pricing stripped) ─────────────
app.get(`${API_PREFIX}/public/catalog`, async (req, res) => {
    try {
        const { Category } = require('./modules/categories/category.model');
        const { Product } = require('./modules/products/product.model');
        const search = String(req.query.search || '').trim();
        const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 100);
        const productFilter = {
            isActive: true,
            visibleInStore: { $ne: false },
            deletedAt: null,
            $or: [
                { providerCode: { $ne: 'FAZER_CARDS' } },
                { providerCode: 'FAZER_CARDS', customerPurchaseEnabled: true, status: 'available' },
            ],
        };
        if (search) {
            productFilter.name = { $regex: search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
        }
        const skip = (page - 1) * limit;

        const [categories, products, total] = await Promise.all([
            Category.find({ isActive: true })
                .select('name nameAr image slug sortOrder parentCategory compatCategoryId')
                .sort({ sortOrder: 1, name: 1, _id: 1 })
                .lean(),
            Product.find(productFilter)
                .select('name description image category displayOrder minQty maxQty orderFields')
                .sort({ displayOrder: 1, name: 1, _id: 1 })
                .skip(skip)
                .limit(limit)
                .lean(),
            Product.countDocuments(productFilter),
        ]);

        // Double-check: strip any financial field that might leak via virtuals or getters
        const safeProducts = products.map((p) => ({
            _id: p._id,
            name: p.name,
            description: p.description || null,
            image: p.image || null,
            category: p.category || null,
            displayOrder: p.displayOrder || 0,
            minQty: p.minQty || 1,
            maxQty: p.maxQty || 999,
        }));

        res.json({
            success: true,
            message: 'Public catalog',
            data: { categories, products: safeProducts },
            pagination: {
                page,
                limit,
                total,
                pages: Math.ceil(total / limit),
            },
        });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Failed to load public catalog' });
    }
});

// ── Admin Routes ──────────────────────────────────────────────────────────────
app.use(`${API_PREFIX}/admin/whatsapp`, whatsappAdminRoutes);
app.use(`${API_PREFIX}/admin`, reviewRoutes.adminRouter);
app.use(`${API_PREFIX}/admin`, announcementRoutes.adminRouter);
app.use(`${API_PREFIX}/admin`, adminRoutes);
app.use(`${API_PREFIX}/admin`, adminCatalogRoutes);
app.use(`${API_PREFIX}/admin/currencies`, currencyRoutes);

// ── Generic Upload ────────────────────────────────────────────────────────────
app.use(`${API_PREFIX}/upload`, uploadRoutes);


// ── 404 Handler ────────────────────────────────────────────────────────────────
// Express 5 uses path-to-regexp v8 – use middleware (not app.all) for catch-all
app.use((req, res, next) => {
    next(new AppError(`Route '${req.originalUrl}' not found on this server.`, 404, 'ROUTE_NOT_FOUND'));
});

// ── Global Error Handler (must be last) ───────────────────────────────────────
app.use(globalErrorHandler);

module.exports = app;
