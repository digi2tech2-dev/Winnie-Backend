'use strict';

/**
 * imageShrink.js — Make uploaded catalog images lighter without changing them.
 *
 * Category and product images are shown as cards a few hundred pixels wide,
 * but admins often upload 1–2 MB, 1254px originals. This rewrites such a file
 * in place: same path, same format, scaled to fit within MAX_DIMENSION, and
 * only when the result is meaningfully smaller.
 *
 * Safety rules:
 *   - Never throws. Any problem (sharp missing, corrupt file, write error)
 *     leaves the original file untouched.
 *   - Only JPEG, PNG and WebP are touched. GIFs (possibly animated) and
 *     everything else are left as uploaded.
 *   - Images are never enlarged.
 */

const fs = require('fs');

let sharp = null;
try {
    // Optional: if the native module is not installed, uploads behave as before.
    // eslint-disable-next-line global-require
    sharp = require('sharp');
} catch {
    sharp = null;
}

const MAX_DIMENSION = 800;
/** Keep the new file only if it saves at least this fraction. */
const MIN_SAVING = 0.1;

const ENCODERS = {
    jpeg: (pipeline) => pipeline.jpeg({ quality: 82, mozjpeg: true, progressive: true }),
    png: (pipeline) => pipeline.png({ palette: true, quality: 90, effort: 10, compressionLevel: 9 }),
    webp: (pipeline) => pipeline.webp({ quality: 82, effort: 5 }),
};

const isAvailable = () => Boolean(sharp);

/**
 * Shrink one image file in place.
 * @param {string} filePath
 * @param {{ maxDimension?: number, dryRun?: boolean }} [options]
 * @returns {Promise<{ status: 'shrunk'|'skipped', reason?: string, before?: number, after?: number }>}
 */
const shrinkImageFile = async (filePath, options = {}) => {
    const maxDimension = options.maxDimension || MAX_DIMENSION;
    if (!sharp) return { status: 'skipped', reason: 'sharp-unavailable' };

    try {
        const original = await fs.promises.readFile(filePath);
        const metadata = await sharp(original).metadata();
        const encode = ENCODERS[metadata.format];
        if (!encode) return { status: 'skipped', reason: `format-${metadata.format || 'unknown'}` };
        if ((metadata.pages || 1) > 1) return { status: 'skipped', reason: 'animated' };

        const output = await encode(
            sharp(original)
                .rotate()
                .resize({ width: maxDimension, height: maxDimension, fit: 'inside', withoutEnlargement: true })
        ).toBuffer();

        if (output.length > original.length * (1 - MIN_SAVING)) {
            return { status: 'skipped', reason: 'not-smaller', before: original.length, after: output.length };
        }

        if (!options.dryRun) {
            const tempPath = `${filePath}.shrink-tmp`;
            await fs.promises.writeFile(tempPath, output);
            await fs.promises.rename(tempPath, filePath);
        }
        return { status: 'shrunk', before: original.length, after: output.length };
    } catch (error) {
        return { status: 'skipped', reason: `error: ${error.message}` };
    }
};

module.exports = { shrinkImageFile, isAvailable, MAX_DIMENSION };
