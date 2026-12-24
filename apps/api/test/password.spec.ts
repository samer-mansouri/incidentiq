import { hashPassword, verifyPassword } from '../src/auth/password';

describe('Password hashing (scrypt)', () => {
  it('hashes with a random salt and verifies the correct password', async () => {
    const hash1 = await hashPassword('CorrectHorseBatteryStaple!');
    const hash2 = await hashPassword('CorrectHorseBatteryStaple!');

    expect(hash1).toMatch(/^scrypt:[0-9a-f]{32}:[0-9a-f]{128}$/);
    expect(hash1).not.toEqual(hash2);
    await expect(
      verifyPassword('CorrectHorseBatteryStaple!', hash1),
    ).resolves.toBe(true);
    await expect(
      verifyPassword('CorrectHorseBatteryStaple!', hash2),
    ).resolves.toBe(true);
  });

  it('rejects wrong password and malformed hashes', async () => {
    const hash = await hashPassword('secret-pass');
    await expect(verifyPassword('wrong-pass', hash)).resolves.toBe(false);
    await expect(verifyPassword('secret-pass', 'invalid-hash')).resolves.toBe(
      false,
    );
    await expect(
      verifyPassword('secret-pass', 'scrypt:abc:def'),
    ).resolves.toBe(false);
  });
});
