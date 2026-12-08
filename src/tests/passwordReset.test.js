'use strict';

const app = require('../app');
const mail = require('../services/email.service');
const { User } = require('../modules/users/user.model');
const { requestCode, resetPassword } = require('../modules/auth/passwordReset.service');
const { connectTestDB, disconnectTestDB, clearCollections, createCustomer } = require('./testHelpers');

let server;
beforeAll(async () => {
    await connectTestDB();
    server = await new Promise(resolve => {
        const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
});
afterAll(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    await disconnectTestDB();
});
async function post(path, body) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/${path}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
}
beforeEach(() => jest.spyOn(mail, 'sendEmail').mockResolvedValue(undefined));
afterEach(async () => {
    jest.restoreAllMocks();
    await clearCollections();
});
const sentCode = () => mail.sendEmail.mock.calls.at(-1)[0].html.match(/<strong>(\d{6})<\/strong>/)[1];

test('public recovery sends once, consumes the code once, revokes sessions and preserves 2FA', async () => {
    const { email } = await createCustomer({ isTwoFactorEnabled: true });
    const send = address => post('forgot-password', { email: address });
    const known = await send(email);
    expect(known.status).toBe(200);
    expect((await send('unknown@example.com')).body.message).toBe(known.body.message);
    await send(email);
    expect(mail.sendEmail).toHaveBeenCalledTimes(1);
    expect(mail.sendEmail.mock.calls[0][0].to).toBe(email);
    const code = sentCode();
    const complete = () => post('reset-password', {
        email, recoveryToken: code, password: 'MyNewPassword123',
    });
    const responses = await Promise.all([complete(), complete()]);
    expect(responses.filter(r => r.status === 200)).toHaveLength(1);
    const user = await User.findOne({ email }).select('+password +passwordReset');
    expect(await user.comparePassword('MyNewPassword123')).toBe(true);
    expect(user.authVersion).toBe(1);
    expect(user.isTwoFactorEnabled).toBe(true);
    expect(user.passwordReset).toBeUndefined();
});

test('expires codes, replaces them on resend, and limits failed attempts per code', async () => {
    const { email } = await createCustomer();
    await requestCode(email);
    const oldId = (await User.findOne({ email }).select('+passwordReset')).passwordReset.id;
    await User.updateOne({ email }, { $set: { 'passwordReset.expiresAt': new Date(0), 'passwordReset.sentAt': new Date(0) } });
    const check = code => resetPassword(email, code, 'MyNewPassword123');
    await expect(check(sentCode())).rejects.toMatchObject({ code: 'INVALID_RECOVERY_CODE' });
    await requestCode(email);
    const code = sentCode();
    expect((await User.findOne({ email }).select('+passwordReset')).passwordReset.id).not.toBe(oldId);
    const wrong = code === '000000' ? '000001' : '000000';
    for (let attempt = 0; attempt < 5; attempt++) {
        await expect(check(wrong)).rejects.toMatchObject({ code: 'INVALID_RECOVERY_CODE' });
    }
    await expect(check(code)).rejects.toMatchObject({ code: 'INVALID_RECOVERY_CODE' });
});
