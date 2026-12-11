'use strict';

/**
 * One-time shrink of category and product images that were uploaded before
 * upload-time shrinking existed.
 *
 * Every file keeps its name, path and format, so no database change is needed.
 * Nothing is written unless --apply is given, and --apply requires a backup
 * folder that does not exist yet; originals are copied there first.
 *
 * Usage:
 *   node scripts/shrink-existing-uploads.js --uploads=<uploads dir>
 *       (dry run: prints what would change, writes nothing)
 *   node scripts/shrink-existing-uploads.js --uploads=<uploads dir> \
 *       --apply --backup=<new empty backup dir>
 *
 * Restore: copy the backup folder's contents back over <uploads dir>.
 */

const fs = require('fs');
const path = require('path');
const { shrinkImageFile, isAvailable } = require('../src/shared/utils/imageShrink');

const FOLDERS = ['categories', 'products'];

const parseArgs = (argv) => Object.fromEntries(argv.map((arg) => {
    const [key, ...rest] = arg.replace(/^--/, '').split('=');
    return [key, rest.length ? rest.join('=') : true];
}));

const kb = (bytes) => `${Math.round(bytes / 1024)}KB`;

const main = async () => {
    const args = parseArgs(process.argv.slice(2));
    const uploadsDir = args.uploads ? path.resolve(String(args.uploads)) : null;
    const apply = args.apply === true;
    const backupDir = args.backup ? path.resolve(String(args.backup)) : null;

    if (!uploadsDir || !fs.existsSync(uploadsDir)) {
        throw new Error('Pass --uploads=<existing uploads directory>.');
    }
    if (!isAvailable()) throw new Error('The sharp module is not installed.');
    if (apply) {
        if (!backupDir) throw new Error('--apply requires --backup=<new directory>.');
        if (fs.existsSync(backupDir)) throw new Error(`Backup directory already exists: ${backupDir}`);
    }

    let filesSeen = 0;
    let filesShrunk = 0;
    let bytesBefore = 0;
    let bytesAfter = 0;

    for (const folder of FOLDERS) {
        const dir = path.join(uploadsDir, folder);
        if (!fs.existsSync(dir)) continue;

        for (const name of fs.readdirSync(dir)) {
            const filePath = path.join(dir, name);
            if (!fs.statSync(filePath).isFile()) continue;
            filesSeen += 1;

            // Always measure first without writing.
            const preview = await shrinkImageFile(filePath, { dryRun: true });
            if (preview.status !== 'shrunk') continue;

            if (apply) {
                const backupPath = path.join(backupDir, folder, name);
                fs.mkdirSync(path.dirname(backupPath), { recursive: true });
                fs.copyFileSync(filePath, backupPath, fs.constants.COPYFILE_EXCL);
                const result = await shrinkImageFile(filePath);
                if (result.status !== 'shrunk') continue;
            }

            filesShrunk += 1;
            bytesBefore += preview.before;
            bytesAfter += preview.after;
            console.log(`${folder}/${name}: ${kb(preview.before)} -> ${kb(preview.after)}`);
        }
    }

    console.log(
        `\n${apply ? 'Shrunk' : 'Would shrink'} ${filesShrunk} of ${filesSeen} files: `
        + `${kb(bytesBefore)} -> ${kb(bytesAfter)}`
        + (apply ? `\nOriginals saved in ${backupDir}` : '\nDry run: nothing was written.'),
    );
};

main().catch((error) => {
    console.error(error.message);
    process.exit(1);
});
