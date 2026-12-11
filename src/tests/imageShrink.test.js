'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const sharp = require('sharp');
const { shrinkImageFile, MAX_DIMENSION } = require('../shared/utils/imageShrink');

const makeTempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'winnie-shrink-'));

// A noisy image compresses poorly, like a real photo or rendered banner.
const noisyImage = (width, height) => {
    const channels = 3;
    const data = crypto.randomBytes(width * height * channels);
    return sharp(data, { raw: { width, height, channels } });
};

describe('shrinkImageFile', () => {
    let dir;
    beforeEach(() => { dir = makeTempDir(); });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    it('scales a large PNG down in place, keeping the same path and format', async () => {
        const file = path.join(dir, 'big.png');
        await noisyImage(1254, 1254).png().toFile(file);
        const before = fs.statSync(file).size;

        const result = await shrinkImageFile(file);

        expect(result.status).toBe('shrunk');
        const meta = await sharp(file).metadata();
        expect(meta.format).toBe('png');
        expect(Math.max(meta.width, meta.height)).toBe(MAX_DIMENSION);
        expect(fs.statSync(file).size).toBeLessThan(before);
        expect(fs.existsSync(`${file}.shrink-tmp`)).toBe(false);
    });

    it('keeps the aspect ratio of a tall JPEG', async () => {
        const file = path.join(dir, 'tall.jpg');
        await noisyImage(853, 1280).jpeg({ quality: 98 }).toFile(file);

        await shrinkImageFile(file);

        const meta = await sharp(file).metadata();
        expect(meta.format).toBe('jpeg');
        expect(meta.height).toBe(MAX_DIMENSION);
        expect(meta.width).toBe(533);
    });

    it('never enlarges and leaves an already small image untouched', async () => {
        const file = path.join(dir, 'small.png');
        await sharp({ create: { width: 120, height: 80, channels: 3, background: '#7c3aed' } }).png({ palette: true }).toFile(file);
        const original = fs.readFileSync(file);

        const result = await shrinkImageFile(file);

        expect(result.status).toBe('skipped');
        expect(fs.readFileSync(file).equals(original)).toBe(true);
    });

    it('does not touch GIFs or non-images, and never throws', async () => {
        const gif = path.join(dir, 'anim.gif');
        await sharp({ create: { width: 900, height: 900, channels: 3, background: '#000' } }).gif().toFile(gif);
        const gifBytes = fs.readFileSync(gif);
        const junk = path.join(dir, 'junk.png');
        fs.writeFileSync(junk, 'not an image');

        expect((await shrinkImageFile(gif)).status).toBe('skipped');
        expect(fs.readFileSync(gif).equals(gifBytes)).toBe(true);
        expect((await shrinkImageFile(junk)).status).toBe('skipped');
        expect(fs.readFileSync(junk, 'utf8')).toBe('not an image');
        expect((await shrinkImageFile(path.join(dir, 'missing.png'))).status).toBe('skipped');
    });

    it('dry run measures without writing', async () => {
        const file = path.join(dir, 'big.png');
        await noisyImage(1200, 1200).png().toFile(file);
        const original = fs.readFileSync(file);

        const result = await shrinkImageFile(file, { dryRun: true });

        expect(result.status).toBe('shrunk');
        expect(result.after).toBeLessThan(result.before);
        expect(fs.readFileSync(file).equals(original)).toBe(true);
    });
});

describe('scripts/shrink-existing-uploads.js', () => {
    const script = path.join(__dirname, '..', '..', 'scripts', 'shrink-existing-uploads.js');
    let dir;
    beforeEach(() => { dir = makeTempDir(); });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    const run = (...args) => execFileSync(process.execPath, [script, ...args], { encoding: 'utf8' });

    it('writes nothing without --apply, then backs up originals before shrinking', async () => {
        const uploads = path.join(dir, 'uploads');
        fs.mkdirSync(path.join(uploads, 'categories'), { recursive: true });
        fs.mkdirSync(path.join(uploads, 'avatars'), { recursive: true });
        const category = path.join(uploads, 'categories', 'cat.png');
        const avatar = path.join(uploads, 'avatars', 'me.png');
        await noisyImage(1254, 1254).png().toFile(category);
        await noisyImage(1254, 1254).png().toFile(avatar);
        const original = fs.readFileSync(category);
        const avatarOriginal = fs.readFileSync(avatar);

        const dry = run(`--uploads=${uploads}`);
        expect(dry).toContain('Would shrink 1 of 1 files');
        expect(fs.readFileSync(category).equals(original)).toBe(true);

        const backup = path.join(dir, 'backup');
        const applied = run(`--uploads=${uploads}`, '--apply', `--backup=${backup}`);
        expect(applied).toContain('Shrunk 1 of 1 files');
        expect(fs.readFileSync(path.join(backup, 'categories', 'cat.png')).equals(original)).toBe(true);
        expect(fs.statSync(category).size).toBeLessThan(original.length);
        expect(fs.readFileSync(avatar).equals(avatarOriginal)).toBe(true);
    });

    it('refuses --apply without a new backup folder', () => {
        const uploads = path.join(dir, 'uploads');
        fs.mkdirSync(uploads);
        expect(() => run(`--uploads=${uploads}`, '--apply')).toThrow();
        expect(() => run(`--uploads=${uploads}`, '--apply', `--backup=${dir}`)).toThrow();
    });
});
