'use strict';

const crypto = require('crypto');
const mongoose = require('mongoose');
const config = require('../../config/config');
const { User, USER_STATUS } = require('../users/user.model');
const mail = require('../../services/email.service');
const { BusinessRuleError } = require('../../shared/errors/AppError');

const ttlMinutes = 10;
const eligible = { deletedAt: null, blockedAt: null, status: { $ne: USER_STATUS.REJECTED }, password: { $type: 'string' } };
const invalidCode = () => new BusinessRuleError('Invalid or expired recovery code.', 'INVALID_RECOVERY_CODE');
const digest = (id, code) => crypto.createHmac('sha256', config.jwt.secret)
    .update(`password-reset:${id}:${code}`).digest('hex');

async function requestCode(email) {
    const now = Date.now();
    const code = crypto.randomInt(0, 1000000).toString().padStart(6, '0');
    const id = crypto.randomUUID();
    const user = await User.findOneAndUpdate({
        ...eligible, email,
        $or: [{ 'passwordReset.sentAt': null }, { 'passwordReset.sentAt': { $lte: new Date(now - 60000) } }],
    }, {
        $set: { passwordReset: { id, digest: digest(id, code), sentAt: new Date(now),
            expiresAt: new Date(now + ttlMinutes * 60000), attempts: 0 } },
    }).select('email');
    if (!user) return;

    // Keep the public response identical regardless of account eligibility or SMTP latency.
    void mail.sendEmail({
        to: user.email, subject: 'Winnie Hub | كود استعادة كلمة المرور',
        html: `<p dir="rtl">كود استعادة كلمة المرور في Winnie Hub هو <strong>${code}</strong>. صالح لمدة ${ttlMinutes} دقائق.</p><p>Your password reset code is <strong>${code}</strong>. It expires in ${ttlMinutes} minutes.</p>`,
    }).catch(() => console.warn('[PasswordReset] Email delivery failed.'));
}

async function resetPassword(email, code, password) {
    const account = { ...eligible, email };
    const user = await User.findOneAndUpdate({
        ...account, 'passwordReset.expiresAt': { $gt: new Date() }, 'passwordReset.attempts': { $lt: 5 },
    }, { $inc: { 'passwordReset.attempts': 1 } }).select('+passwordReset');
    const challenge = user?.passwordReset;
    if (!challenge || !crypto.timingSafeEqual(Buffer.from(challenge.digest, 'hex'), Buffer.from(digest(challenge.id, code), 'hex'))) {
        throw invalidCode();
    }

    await mongoose.connection.transaction(async session => {
        const current = await User.findOneAndUpdate({
            ...account, _id: user._id, 'passwordReset.id': challenge.id,
            'passwordReset.expiresAt': { $gt: new Date() },
        }, {
            $unset: { passwordReset: 1, twoFactorOtp: 1, twoFactorOtpExpires: 1, twoFactorTempToken: 1, twoFactorTempTokenExpires: 1 },
        }, { new: true, session });
        if (!current) throw invalidCode();
        current.password = password;
        await current.save({ session }); // Existing hooks hash the password and revoke previous sessions.
    });
}
module.exports = { requestCode, resetPassword };
