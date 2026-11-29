'use strict';

/**
 * auth.service.js
 *
 * Authentication business logic:
 *   - register      : email+password registration with email verification
 *   - login         : credential check + status + verification gate
 *   - verifyEmail   : consume email token, mark verified
 *   - resendVerification : re-issue + re-send the verification email
 *   - loginWithGoogle   : called after successful passport OAuth callback
 *
 * Security design:
 *   - Email verification tokens are stored as SHA-256 hashes (never raw)
 *   - Tokens expire in 24 hours
 *   - Password is never stored in raw form (bcrypt via model pre-save hook)
 *   - JWT is only issued when account is ACTIVE
 */

const crypto = require('crypto');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const config = require('../../config/config');
const { User, ROLES, USER_STATUS } = require('../users/user.model');
const { needsGoogleProfileCompletion } = require('../users/googleOnboarding');
const { Currency } = require('../currency/currency.model');
const { WalletTransaction } = require('../wallet/walletTransaction.model');
const { Payment } = require('../payments/payment.model');
const { GoogleOAuthExchange } = require('./googleOAuthExchange.model');
const { PAYMENT_STATUSES } = require('../payments/payment.constants');
const { Order } = require('../orders/order.model');
const { DepositRequest, DEPOSIT_STATUS } = require('../deposits/deposit.model');
const { getHighestPercentageGroupOrNull } = require('../groups/group.service');
const referralService = require('../referrals/referral.service');
const emailService = require('../../services/email.service');
const {
    AuthenticationError,
    ConflictError,
    BusinessRuleError,
    NotFoundError,
    ValidationError,
    UserBlockedError,
} = require('../../shared/errors/AppError');
const { createAuditLog } = require('../audit/audit.service');
const { USER_ACTIONS, ENTITY_TYPES, ACTOR_ROLES } = require('../audit/audit.constants');
const { safeCreateAdminActorNotifications } = require('../notifications/notification.service');

// ─── Private Helpers ──────────────────────────────────────────────────────────

/** Sign JWT for a user. */
const signToken = (user) =>
    jwt.sign({
        id: user._id || user.id,
        role: user.role,
        v: Number(user.authVersion || 0),
    }, config.jwt.secret, {
        expiresIn: config.jwt.expiresIn,
    });

const GOOGLE_OAUTH_EXCHANGE_TTL_MS = 2 * 60 * 1000;

/**
 * Generate a cryptographically random token and its SHA-256 hash.
 *
 * @returns {{ rawToken: string, hashedToken: string }}
 */
const _generateVerificationToken = () => {
    const rawToken = crypto.randomBytes(32).toString('hex');
    const hashedToken = crypto
        .createHash('sha256')
        .update(rawToken)
        .digest('hex');
    return { rawToken, hashedToken };
};

/** Hash an incoming raw token for DB lookup. */
const _hashToken = (raw) =>
    crypto.createHash('sha256').update(raw).digest('hex');

const issueGoogleOAuthExchangeCode = async (userId) => {
    const code = crypto.randomBytes(32).toString('hex');
    await GoogleOAuthExchange.create({
        codeHash: _hashToken(code),
        userId,
        expiresAt: new Date(Date.now() + GOOGLE_OAUTH_EXCHANGE_TTL_MS),
    });
    return {
        code,
        expiresIn: Math.floor(GOOGLE_OAUTH_EXCHANGE_TTL_MS / 1000),
    };
};

const exchangeGoogleOAuthCode = async (code) => {
    const rawCode = String(code || '').trim();
    if (!rawCode) {
        throw new AuthenticationError('Google login code is required.');
    }

    const exchange = await GoogleOAuthExchange.findOneAndUpdate(
        {
            codeHash: _hashToken(rawCode),
            consumedAt: null,
            expiresAt: { $gt: new Date() },
        },
        { $set: { consumedAt: new Date() } },
        { new: true }
    );

    if (!exchange) {
        throw new AuthenticationError('Google login code is invalid or expired.');
    }

    const user = await User.findById(exchange.userId);
    if (!user || user.deletedAt) {
        throw new AuthenticationError('This account is no longer available. Please contact support.');
    }
    if (user.blockedAt) {
        throw new UserBlockedError();
    }
    if (user.status !== USER_STATUS.ACTIVE) {
        throw new AuthenticationError('Your account is not active. Contact an administrator.');
    }

    if (requiresTwoFactor(user)) return startTwoFactorLogin(user);

    createAuditLog({
        actorId: user._id,
        actorRole: ACTOR_ROLES[user.role] ?? user.role,
        action: USER_ACTIONS.LOGIN_SUCCESS,
        entityType: ENTITY_TYPES.USER,
        entityId: user._id,
        metadata: { email: user.email, method: 'google-oauth' },
    });

    return { token: signToken(user), user: user.toSafeObject() };
};

const TWO_FACTOR_PURPOSE = '2fa-pending';
const TWO_FACTOR_TTL_MINUTES = 10;
const TWO_FACTOR_TTL_MS = TWO_FACTOR_TTL_MINUTES * 60 * 1000;

const signTwoFactorTempToken = (user) =>
    jwt.sign(
        { id: user._id, role: user.role, v: Number(user.authVersion || 0), purpose: TWO_FACTOR_PURPOSE },
        config.jwt.secret,
        { expiresIn: `${TWO_FACTOR_TTL_MINUTES}m`, jwtid: crypto.randomUUID() }
    );

const hashSecret = (secret) =>
    crypto.createHash('sha256').update(String(secret || '')).digest('hex');

const generateOtp = () =>
    String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');

const timingSafeCompareHex = (left, right) => {
    const leftValue = String(left || '');
    const rightValue = String(right || '');
    if (!leftValue || !rightValue || leftValue.length !== rightValue.length) {
        return false;
    }

    try {
        return crypto.timingSafeEqual(
            Buffer.from(leftValue, 'hex'),
            Buffer.from(rightValue, 'hex')
        );
    } catch {
        return false;
    }
};

const normalizeCurrencyCode = (currency) => String(currency || '').trim().toUpperCase();

const validateActiveCurrencyForOnboarding = async (currency) => {
    const code = normalizeCurrencyCode(currency);
    if (!code) {
        throw new ValidationError('Currency is required during onboarding.', [
            { field: 'currency', message: 'Currency is required during onboarding.' },
        ]);
    }

    if (!/^[A-Z]{3}$/.test(code)) {
        throw new ValidationError('Currency must be a 3-letter ISO 4217 code.', [
            { field: 'currency', message: 'Currency must be a 3-letter ISO 4217 code.' },
        ]);
    }

    const currencyDoc = await Currency.findOne({ code, isActive: true });
    if (!currencyDoc) {
        throw new ValidationError('Choose an active supported currency.', [
            { field: 'currency', message: 'Choose an active supported currency.' },
        ]);
    }

    return code;
};

const assertNoFinancialActivityForOnboardingCurrency = async (user) => {
    const userId = user._id;
    const walletBalance = Number(user.walletBalance || 0);
    if (walletBalance !== 0) {
        throw new BusinessRuleError(
            'Currency cannot be selected after wallet activity has started.',
            'GOOGLE_ONBOARDING_CURRENCY_LOCKED'
        );
    }

    const [walletTransactions, successfulPayments, orders, approvedDeposits] = await Promise.all([
        WalletTransaction.countDocuments({ userId }),
        Payment.countDocuments({ userId, status: PAYMENT_STATUSES.SUCCEEDED }),
        Order.countDocuments({ userId }),
        DepositRequest.countDocuments({ userId, status: DEPOSIT_STATUS.APPROVED }),
    ]);

    if (walletTransactions || successfulPayments || orders || approvedDeposits) {
        throw new BusinessRuleError(
            'Currency cannot be selected after financial activity has started.',
            'GOOGLE_ONBOARDING_CURRENCY_LOCKED'
        );
    }
};

const maskEmail = (email = '') => {
    const [name, domain] = String(email || '').split('@');
    if (!name || !domain) return email;
    if (name.length <= 2) return `${name.slice(0, 1)}***@${domain}`;
    return `${name.slice(0, 2)}***@${domain}`;
};

const emailErrorCode = (err) => {
    const code = err?.code || err?.responseCode || err?.command || err?.name || 'EMAIL_SEND_FAILED';
    return String(code).slice(0, 80);
};

const logVerificationEmailEvent = ({ status, user, flow, err = null }) => {
    const payload = {
        flow,
        messageType: 'email_verification',
        status,
        userId: user?._id ? user._id.toString() : null,
        email: maskEmail(user?.email),
    };

    if (err) {
        payload.errorCode = emailErrorCode(err);
        console.error('[Auth.email]', payload);
        return;
    }

    if (config.env === 'test') return;

    console.info('[Auth.email]', payload);
};

const sendVerificationEmailSafely = async (user, rawToken, flow) => {
    logVerificationEmailEvent({ status: 'start', user, flow });
    try {
        await emailService.sendVerificationEmail(user, rawToken);
        logVerificationEmailEvent({ status: 'sent', user, flow });
        return true;
    } catch (err) {
        logVerificationEmailEvent({ status: 'failed', user, flow, err });
        return false;
    }
};

const clearTwoFactorChallenge = async (user) => {
    user.twoFactorOtp = null;
    user.twoFactorOtpExpires = null;
    user.twoFactorTempToken = null;
    user.twoFactorTempTokenExpires = null;
    await user.save();
    return user;
};

const issueTwoFactorChallenge = async (user) => {
    const otp = generateOtp();
    const tempToken = signTwoFactorTempToken(user);
    const expiresAt = new Date(Date.now() + TWO_FACTOR_TTL_MS);

    user.twoFactorOtp = hashSecret(otp);
    user.twoFactorOtpExpires = expiresAt;
    user.twoFactorTempToken = hashSecret(tempToken);
    user.twoFactorTempTokenExpires = expiresAt;
    await user.save();

    await emailService.sendTwoFactorOtpEmail(user, otp, { expiresMinutes: TWO_FACTOR_TTL_MINUTES });

    createAuditLog({
        actorId: user._id,
        actorRole: ACTOR_ROLES[user.role] ?? user.role,
        action: USER_ACTIONS.TWO_FACTOR_CHALLENGE_ISSUED,
        entityType: ENTITY_TYPES.USER,
        entityId: user._id,
        metadata: { email: user.email },
    });

    return {
        tempToken,
        requestId: tempToken,
        email: user.email,
        maskedEmail: maskEmail(user.email),
        expiresIn: TWO_FACTOR_TTL_MS / 1000,
    };
};

const requiresTwoFactor = (user) => (
    user.isTwoFactorEnabled || [ROLES.ADMIN, ROLES.SUPERVISOR].includes(user.role)
);

const startTwoFactorLogin = async (user) => ({
    requires2FA: true,
    ...await issueTwoFactorChallenge(user),
});

const verifyTwoFactorChallenge = (user, { otp, tempToken }) => {
    if (!tempToken) {
        throw new AuthenticationError('Two-factor verification token is required.');
    }

    let decoded;
    try {
        decoded = jwt.verify(tempToken, config.jwt.secret);
    } catch {
        throw new AuthenticationError('Two-factor verification has expired. Please log in again.');
    }

    if (
        decoded.purpose !== TWO_FACTOR_PURPOSE ||
        String(decoded.id) !== String(user._id) ||
        decoded.role !== user.role ||
        decoded.v !== Number(user.authVersion || 0)
    ) {
        throw new AuthenticationError('Invalid two-factor verification token.');
    }

    const challengeExpired = (
        !user.twoFactorOtp ||
        !user.twoFactorOtpExpires ||
        user.twoFactorOtpExpires.getTime() <= Date.now() ||
        !user.twoFactorTempToken ||
        !user.twoFactorTempTokenExpires ||
        user.twoFactorTempTokenExpires.getTime() <= Date.now()
    );

    if (challengeExpired) {
        throw new BusinessRuleError('Two-factor code has expired. Request a new code.', 'OTP_EXPIRED');
    }

    if (!timingSafeCompareHex(user.twoFactorTempToken, hashSecret(tempToken))) {
        throw new AuthenticationError('Invalid two-factor verification token.');
    }

    if (!timingSafeCompareHex(user.twoFactorOtp, hashSecret(otp))) {
        throw new BusinessRuleError('Invalid two-factor code.', 'INVALID_OTP');
    }
};

// ─── register ─────────────────────────────────────────────────────────────────

/**
 * Register a new customer account.
 *
 * Business rules:
 *  1. Email must be unique.
 *  2. Assigned to the group with the highest markup percentage.
 *  3. Status starts as PENDING until the email address is verified.
 *  4. verified = false — user must click email link before login is allowed.
 *  5. A verification email is dispatched (fire-and-forget safe).
 */
const register = async ({ name, email, password, currency, country, phone, username, inviteCode, referralCode }) => {
    const normalizedEmail = email.toLowerCase();
    const submittedInviteCode = inviteCode || referralCode || null;
    const inviter = submittedInviteCode
        ? await referralService.resolveInviteCodeOrThrow(submittedInviteCode, { email: normalizedEmail })
        : null;

    // ── 1. Prevent duplicate accounts ─────────────────────────────────────────
    const existing = await User.findOne({ email: normalizedEmail });
    if (existing) {
        throw new ConflictError('email already exists');
    }

    if (username) {
        const existingUsername = await User.findOne({ username: username.toLowerCase() });
        if (existingUsername) {
            throw new ConflictError('username already exists');
        }
    }

    // ── 2. Pricing group ──────────────────────────────────────────────────────
    const group = await getHighestPercentageGroupOrNull();

    // ── 3. Verification token ─────────────────────────────────────────────────
    const { rawToken, hashedToken } = _generateVerificationToken();
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);  // +24 h

    // ── 4. Create user ────────────────────────────────────────────────────────
    const userPayload = {
        name,
        email,
        password,
        role: ROLES.CUSTOMER,
        groupId: group?._id ?? null,
        status: USER_STATUS.PENDING,
        verified: false,
        emailVerificationToken: hashedToken,
        emailVerificationExpires: expiresAt,
        currency: currency || 'USD',
        ...(country ? { country } : {}),
        ...(phone ? { phone } : {}),
        ...(username ? { username } : {}),
    };

    let user;
    let referralRelationship = null;

    if (inviter) {
        const session = await mongoose.startSession();
        try {
            session.startTransaction();
            const [createdUser] = await User.create([userPayload], { session });
            const relationshipResult = await referralService.createReferralRelationship({
                inviterUserId: inviter._id,
                invitedUserId: createdUser._id,
                referralCode: submittedInviteCode,
                metadata: {
                    registrationEmail: createdUser.email,
                    source: 'auth-register',
                },
                session,
            });
            user = createdUser;
            referralRelationship = relationshipResult.relationship;
            await session.commitTransaction();
        } catch (err) {
            if (session.inTransaction()) await session.abortTransaction();
            throw err;
        } finally {
            try { session.endSession(); } catch (_) { /* noop */ }
        }
    } else {
        user = await User.create(userPayload);
    }

    if (referralRelationship) {
        referralService.auditRelationshipCreated(referralRelationship, {
            actorId: user._id,
            actorRole: ACTOR_ROLES.CUSTOMER,
        });
    }

    // ── 5. Audit (fire-and-forget) ────────────────────────────────────────────
    createAuditLog({
        actorId: user._id,
        actorRole: ACTOR_ROLES.CUSTOMER,
        action: USER_ACTIONS.REGISTERED,
        entityType: ENTITY_TYPES.USER,
        entityId: user._id,
        metadata: { email: user.email, name: user.name, groupId: user.groupId },
    });

    // Send verification email. The account stays created if SMTP fails.
    const verificationEmailSent = await sendVerificationEmailSafely(user, rawToken, 'registration');

    if (user.status === USER_STATUS.PENDING) {
        void safeCreateAdminActorNotifications({
            title: 'New user registration',
            message: 'A new user registered and is waiting for email verification.',
            type: 'account',
            priority: 'normal',
            route: `/admin/users?userId=${user._id.toString()}`,
            entityType: 'user',
            entityId: user._id,
            metadata: {
                userId: user._id.toString(),
                email: user.email,
                name: user.name,
                status: user.status,
            },
        });
    }

    return {
        user: user.toSafeObject(),
        emailDelivery: {
            verification: verificationEmailSent ? 'sent' : 'failed',
        },
        message: verificationEmailSent
            ? 'Registration successful! Please check your email to verify and activate your account.'
            : 'Registration successful, but we could not send the verification email. Please request a new verification link or contact support.',
    };
};

// ─── login ────────────────────────────────────────────────────────────────────

/**
 * Authenticate an existing user and issue a JWT.
 *
 * Gate order:
 *   1. User must exist
 *   2. Email must be verified
 *   3. Status must be ACTIVE (not PENDING / REJECTED)
 *   4. Password must match
 */
const login = async ({ email, password }) => {
    const user = await User.findOne({ email: email.toLowerCase() })
        .select('+password +verified +twoFactorOtp +twoFactorOtpExpires +twoFactorTempToken +twoFactorTempTokenExpires');

    if (!user) {
        throw new AuthenticationError('Invalid email or password.');
    }

    if (user.blockedAt) {
        createAuditLog({
            actorId: user._id,
            actorRole: ACTOR_ROLES[user.role] ?? user.role,
            action: USER_ACTIONS.LOGIN_BLOCKED,
            entityType: ENTITY_TYPES.USER,
            entityId: user._id,
            metadata: { reason: 'BLOCKED', email: user.email },
        });

        throw new UserBlockedError();
    }

    // ── Gate 1: Email verification ────────────────────────────────────────────
    if (!user.verified) {
        throw new AuthenticationError(
            'Please verify your email address before logging in. ' +
            'Check your inbox for the verification link.'
        );
    }

    // ── Gate 2: Admin approval status ─────────────────────────────────────────
    if (user.status === USER_STATUS.PENDING) {
        createAuditLog({
            actorId: user._id,
            actorRole: ACTOR_ROLES[user.role] ?? user.role,
            action: USER_ACTIONS.LOGIN_BLOCKED,
            entityType: ENTITY_TYPES.USER,
            entityId: user._id,
            metadata: { reason: 'PENDING', email: user.email },
        });

        throw new AuthenticationError(
            'Your account is awaiting admin approval. Please check back later.'
        );
    }

    if (user.status === USER_STATUS.REJECTED) {
        createAuditLog({
            actorId: user._id,
            actorRole: ACTOR_ROLES[user.role] ?? user.role,
            action: USER_ACTIONS.LOGIN_BLOCKED,
            entityType: ENTITY_TYPES.USER,
            entityId: user._id,
            metadata: { reason: 'REJECTED', email: user.email },
        });

        throw new AuthenticationError(
            'Your account was rejected by an administrator. Please contact support.'
        );
    }

    // ── Gate 3: Password match ────────────────────────────────────────────────
    // Google OAuth users have no password — block password login for them
    if (!user.password) {
        throw new AuthenticationError(
            'This account uses Google Sign-In. Please log in with Google.'
        );
    }

    const isMatch = await user.comparePassword(password);
    if (!isMatch) {
        throw new AuthenticationError('Invalid email or password.');
    }

    if (requiresTwoFactor(user)) return startTwoFactorLogin(user);

    const token = signToken(user);

    createAuditLog({
        actorId: user._id,
        actorRole: ACTOR_ROLES[user.role] ?? user.role,
        action: USER_ACTIONS.LOGIN_SUCCESS,
        entityType: ENTITY_TYPES.USER,
        entityId: user._id,
        metadata: { email: user.email },
    });

    return { token, user: user.toSafeObject() };
};

// ─── verifyEmail ──────────────────────────────────────────────────────────────

/**
 * Consume an email verification token.
 *
 * @param {string} rawToken  — token from query string (un-hashed)
 * @returns {{ redirectUrl: string }}
 */
const verifyEmail = async (rawToken) => {
    if (!rawToken) {
        throw new BusinessRuleError('Verification token is required.', 'MISSING_TOKEN');
    }

    const hashedToken = _hashToken(rawToken);

    const user = await User.findOneAndUpdate(
        {
            emailVerificationToken: hashedToken,
            emailVerificationExpires: { $gt: new Date() },
        },
        [
            {
                $set: {
                    verified: true,
                    status: {
                        $cond: [
                            {
                                $and: [
                                    { $eq: ['$status', USER_STATUS.PENDING] },
                                    { $eq: [{ $ifNull: ['$deletedAt', null] }, null] },
                                ],
                            },
                            USER_STATUS.ACTIVE,
                            '$status',
                        ],
                    },
                    emailVerificationToken: null,
                    emailVerificationExpires: null,
                },
            },
        ],
        { new: true }
    ).select('+emailVerificationToken +emailVerificationExpires');

    if (!user) {
        throw new BusinessRuleError(
            'Verification link is invalid or has expired. Please request a new one.',
            'INVALID_OR_EXPIRED_TOKEN'
        );
    }

    return { redirectUrl: config.frontend.verifyRedirectUrl };
};

// ─── resendVerification ───────────────────────────────────────────────────────

/**
 * Re-issue and re-send a verification email.
 * Rate-limit is applied at the route level (express-rate-limit).
 *
 * @param {string} email
 */
const resendVerification = async (email) => {
    const user = await User.findOne({ email: email.toLowerCase() })
        .select('+emailVerificationToken +emailVerificationExpires +verified');

    if (!user) {
        // Avoid user enumeration — return same message as success
        return { message: 'If that email exists, a verification link has been sent.' };
    }

    if (user.verified) {
        throw new BusinessRuleError(
            'This account is already verified.',
            'ALREADY_VERIFIED'
        );
    }

    const { rawToken, hashedToken } = _generateVerificationToken();
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

    user.emailVerificationToken = hashedToken;
    user.emailVerificationExpires = expiresAt;
    await user.save();

    await sendVerificationEmailSafely(user, rawToken, 'resend-verification');

    return { message: 'If that email exists, a verification link has been sent.' };
};

// ─── loginWithGoogle ──────────────────────────────────────────────────────────

/**
 * Called by the Google OAuth callback route after Passport succeeds.
 * Issues a JWT for the authenticated user.
 *
 * Note: Google OAuth users bypass the email verification gate
 * because Google has already verified the email. They still need
 * an active account before accessing the platform.
 *
 * @param {Object} user  — User document from Passport strategy
 * @returns {{ token: string, user: Object, message?: string }}
 */
const completeGoogleProfile = async (userId, updates = {}, auditContext = null) => {
    const user = await User.findById(userId);
    if (!user) throw new NotFoundError('User');

    if (user.deletedAt) {
        throw new AuthenticationError('This account is no longer available. Please contact support.');
    }

    if (!user.googleId) {
        throw new BusinessRuleError(
            'Google profile completion is only available for Google Sign-In accounts.',
            'GOOGLE_ONBOARDING_REQUIRED'
        );
    }

    if (!needsGoogleProfileCompletion(user)) {
        throw new BusinessRuleError(
            'This profile has already been completed.',
            'GOOGLE_PROFILE_ALREADY_COMPLETED'
        );
    }

    await assertNoFinancialActivityForOnboardingCurrency(user);

    const submittedCurrency = normalizeCurrencyCode(updates.currency);
    const fallbackCurrency = user.currency ? normalizeCurrencyCode(user.currency) : 'USD';
    const currency = await validateActiveCurrencyForOnboarding(submittedCurrency || fallbackCurrency);
    const country = String(updates.country || '').trim();
    const phone = String(updates.phone || '').trim();
    const inviteCode = String(updates.inviteCode || updates.referralCode || '').trim();

    if (!country) {
        throw new ValidationError('Country is required during onboarding.', [
            { field: 'country', message: 'Country is required during onboarding.' },
        ]);
    }

    const inviter = inviteCode
        ? await referralService.resolveInviteCodeOrThrow(inviteCode, { email: user.email, userId: user._id })
        : null;

    user.country = country;
    user.currency = currency;
    if (phone) user.phone = phone;
    user.profileCompletedAt = new Date();

    let referralRelationship = null;
    if (inviter) {
        const session = await mongoose.startSession();
        try {
            session.startTransaction();
            await user.save({ session });
            const relationshipResult = await referralService.createReferralRelationship({
                inviterUserId: inviter._id,
                invitedUserId: user._id,
                referralCode: inviteCode,
                metadata: {
                    registrationEmail: user.email,
                    source: 'google-complete-profile',
                },
                session,
            });
            referralRelationship = relationshipResult.relationship;
            await session.commitTransaction();
        } catch (err) {
            if (session.inTransaction()) await session.abortTransaction();
            throw err;
        } finally {
            try { session.endSession(); } catch (_) { /* noop */ }
        }
    } else {
        await user.save();
    }

    if (referralRelationship) {
        referralService.auditRelationshipCreated(referralRelationship, {
            actorId: auditContext?.actorId ?? user._id,
            actorRole: auditContext?.actorRole ?? ACTOR_ROLES.CUSTOMER,
            ipAddress: auditContext?.ipAddress ?? null,
            userAgent: auditContext?.userAgent ?? null,
        });
    }

    return {
        user: user.toSafeObject(),
        needsProfileCompletion: false,
    };
};

const loginWithGoogle = (user) => {
    if (user.blockedAt) {
        createAuditLog({
            actorId: user._id,
            actorRole: ACTOR_ROLES[user.role] ?? user.role,
            action: USER_ACTIONS.LOGIN_BLOCKED,
            entityType: ENTITY_TYPES.USER,
            entityId: user._id,
            metadata: { reason: 'BLOCKED', email: user.email, method: 'google-oauth' },
        });

        throw new UserBlockedError();
    }

    if (user.deletedAt) {
        createAuditLog({
            actorId: user._id,
            actorRole: ACTOR_ROLES[user.role] ?? user.role,
            action: USER_ACTIONS.LOGIN_BLOCKED,
            entityType: ENTITY_TYPES.USER,
            entityId: user._id,
            metadata: { reason: 'DELETED', email: user.email, method: 'google-oauth' },
        });

        throw new AuthenticationError(
            'This account is no longer available. Please contact support.'
        );
    }

    if (user.status === USER_STATUS.PENDING) {
        // Return a token-less response so the frontend can show the approval message.
        // Some frontends prefer a token even for pending users; adjust as needed.
        return {
            ready: false,
            user: user.toSafeObject(),
            message: 'Your account is awaiting admin approval. You will be notified once activated.',
        };
    }

    if (user.status === USER_STATUS.REJECTED) {
        throw new AuthenticationError(
            'Your account was rejected by an administrator. Please contact support.'
        );
    }

    return { ready: true };
};

const generate2FASecret = async (userId) => {
    const user = await User.findById(userId)
        .select('+twoFactorOtp +twoFactorOtpExpires +twoFactorTempToken +twoFactorTempTokenExpires');
    if (!user) throw new NotFoundError('User');

    return issueTwoFactorChallenge(user);
};

const enable2FA = async ({ userId, otp, tempToken, requestId }) => {
    const user = await User.findById(userId)
        .select('+twoFactorOtp +twoFactorOtpExpires +twoFactorTempToken +twoFactorTempTokenExpires');
    if (!user) throw new NotFoundError('User');

    verifyTwoFactorChallenge(user, { otp, tempToken: tempToken || requestId });

    user.isTwoFactorEnabled = true;
    await clearTwoFactorChallenge(user);

    createAuditLog({
        actorId: user._id,
        actorRole: ACTOR_ROLES[user.role] ?? user.role,
        action: USER_ACTIONS.TWO_FACTOR_ENABLED,
        entityType: ENTITY_TYPES.USER,
        entityId: user._id,
        metadata: { email: user.email },
    });

    return { user: user.toSafeObject(), twoFactorEnabled: true };
};

const disable2FA = async ({ userId, currentPassword }) => {
    const user = await User.findById(userId)
        .select('+password +twoFactorOtp +twoFactorOtpExpires +twoFactorTempToken +twoFactorTempTokenExpires');
    if (!user) throw new NotFoundError('User');

    if (!user.password) {
        throw new BusinessRuleError('Password confirmation is not available for this account.', 'PASSWORD_NOT_AVAILABLE');
    }

    const isMatch = await user.comparePassword(currentPassword);
    if (!isMatch) {
        throw new AuthenticationError('Current password is incorrect.');
    }

    user.isTwoFactorEnabled = false;
    await clearTwoFactorChallenge(user);

    createAuditLog({
        actorId: user._id,
        actorRole: ACTOR_ROLES[user.role] ?? user.role,
        action: USER_ACTIONS.TWO_FACTOR_DISABLED,
        entityType: ENTITY_TYPES.USER,
        entityId: user._id,
        metadata: { email: user.email },
    });

    return { user: user.toSafeObject(), twoFactorEnabled: false };
};

const verify2FA = async ({ otp, tempToken, requestId }) => {
    const tokenToVerify = tempToken || requestId;
    if (!tokenToVerify) {
        throw new AuthenticationError('Two-factor verification token is required.');
    }

    let decoded;
    try {
        decoded = jwt.verify(tokenToVerify, config.jwt.secret);
    } catch {
        throw new AuthenticationError('Two-factor verification has expired. Please log in again.');
    }

    if (decoded.purpose !== TWO_FACTOR_PURPOSE) {
        throw new AuthenticationError('Invalid two-factor verification token.');
    }

    const user = await User.findById(decoded.id)
        .select('+twoFactorOtp +twoFactorOtpExpires +twoFactorTempToken +twoFactorTempTokenExpires');
    if (!user || user.deletedAt) throw new AuthenticationError('This account is no longer available.');
    if (user.blockedAt) throw new UserBlockedError();

    if (user.status !== USER_STATUS.ACTIVE) {
        throw new AuthenticationError('Your account is not active. Contact an administrator.');
    }

    verifyTwoFactorChallenge(user, { otp, tempToken: tokenToVerify });
    const consumed = await User.updateOne({
        _id: user._id,
        twoFactorTempToken: user.twoFactorTempToken,
        twoFactorTempTokenExpires: { $gt: new Date() },
        role: user.role,
        status: USER_STATUS.ACTIVE,
        deletedAt: null,
        blockedAt: null,
        ...(decoded.v === 0 ? { authVersion: { $in: [0, null] } } : { authVersion: decoded.v }),
    }, {
        $set: {
            twoFactorOtp: null,
            twoFactorOtpExpires: null,
            twoFactorTempToken: null,
            twoFactorTempTokenExpires: null,
        },
    });
    if (!consumed.modifiedCount) {
        throw new AuthenticationError('Two-factor verification has expired. Please log in again.');
    }

    const token = signToken(user);

    createAuditLog({
        actorId: user._id,
        actorRole: ACTOR_ROLES[user.role] ?? user.role,
        action: USER_ACTIONS.TWO_FACTOR_VERIFIED,
        entityType: ENTITY_TYPES.USER,
        entityId: user._id,
        metadata: { email: user.email },
    });

    createAuditLog({
        actorId: user._id,
        actorRole: ACTOR_ROLES[user.role] ?? user.role,
        action: USER_ACTIONS.LOGIN_SUCCESS,
        entityType: ENTITY_TYPES.USER,
        entityId: user._id,
        metadata: { email: user.email, twoFactor: true },
    });

    return { token, user: user.toSafeObject() };
};

module.exports = {
    register,
    login,
    verifyEmail,
    resendVerification,
    completeGoogleProfile,
    loginWithGoogle,
    issueGoogleOAuthExchangeCode,
    exchangeGoogleOAuthCode,
    generate2FASecret,
    enable2FA,
    disable2FA,
    verify2FA,
    signTwoFactorTempToken,
    hashSecret,
    generateOtp,
    timingSafeCompareHex,
    clearTwoFactorChallenge,
    issueTwoFactorChallenge,
};
