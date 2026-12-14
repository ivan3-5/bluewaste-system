import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, cp, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createGzip } from 'node:zlib';

const source = path.dirname(fileURLToPath(import.meta.url));
const output = process.argv[2] ? path.resolve(process.argv[2]) : path.join(source, 'dist');
const downloads = path.join(output, 'downloads');
const apkPath = path.join(source, 'downloads', 'BlueWaste.apk');
const pdfPath = path.join(source, 'downloads', 'BlueWaste_UserManual.pdf');

await mkdir(downloads, { recursive: true });
await cp(path.join(source, 'assets'), path.join(output, 'assets'), { recursive: true });
await cp(path.join(source, 'video-demonstration'), path.join(output, 'video-demonstration'), { recursive: true });
await copyFile(path.join(source, 'styles.css'), path.join(output, 'styles.css'));
await copyFile(path.join(source, 'navigation.js'), path.join(output, 'navigation.js'));
await copyFile(path.join(source, 'apk-download.js'), path.join(output, 'apk-download.js'));
await copyFile(pdfPath, path.join(downloads, 'BlueWaste_UserManual.pdf'));

const template = await readFile(path.join(source, 'index.html'), 'utf8');
const page = template.replace('</head>', '  <script src="apk-download.js" defer></script>\n</head>')
  .replaceAll(/<a class="([^"]+)" href="downloads\/BlueWaste\.apk" download>([^<]+)<\/a>/g,
    '<button class="$1" type="button" data-apk-download>$2</button><p class="download-status" role="status"></p>');
await writeFile(path.join(output, 'index.html'), page);

const file = 'BlueWaste.apk.gz';
const compressedApk = path.join(downloads, file);
const digest = createHash('sha256');
let size = 0;
const meter = new Transform({
  transform(chunk, _encoding, done) {
    size += chunk.length;
    digest.update(chunk);
    done(null, chunk);
  },
});

await pipeline(createReadStream(apkPath), meter, createGzip({ level: 9 }), createWriteStream(compressedApk));
const { size: transferSize } = await stat(compressedApk);
await writeFile(path.join(downloads, 'apk-download.json'), JSON.stringify({ file, size, transferSize, sha256: digest.digest('hex') }, null, 2));
console.log(`Packaged ${size}-byte APK as ${transferSize} bytes in ${output}`);
