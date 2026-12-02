// Safely extracts the images of an uploaded ZIP into a content-addressed folder:
//   <destDir>/<sha256>.<ext>
// Entry names are NEVER used to build file paths (only to look images up by base name), so
// path traversal ("zip slip") is impossible by construction; suspicious names are rejected anyway.
// Limits protect against zip bombs: declared and real (streamed) sizes are both enforced.
const yauzl = require('yauzl');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const LIMITS = {
  maxEntries: parseInt(process.env.FILE_IMPORT_ZIP_MAX_ENTRIES, 10) || 2000,
  maxImageBytes: 20 * 1024 * 1024,                                                         // Shopify image limit
  maxTotalBytes: (parseInt(process.env.FILE_IMPORT_ZIP_MAX_MB, 10) || 1024) * 1024 * 1024, // uncompressed total
};
const ALLOWED_EXT = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp']);
const IGNORED_NAMES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini']);

/** Detects the real image type from the first bytes (not from the file name). */
function sniffImage(head) {
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'jpg';
  if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (head.length >= 6 && /^GIF8[79]a$/.test(head.subarray(0, 6).toString('latin1'))) return 'gif';
  if (head.length >= 12 && head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  return null;
}

const MIME = { jpg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp' };

/**
 * @returns {Promise<{ files: Map<string, {name, sha256, ext, size}>, errors: string[], warnings: string[] }>}
 *          files is keyed by lowercased base name. Never rejects for content problems (they are returned in `errors`).
 */
function extractImages(zipPath, destDir, limits = LIMITS) {
  fs.mkdirSync(destDir, { recursive: true });
  const files = new Map();
  const errors = [];
  const warnings = [];

  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true, autoClose: true, validateEntrySizes: true }, (openErr, zip) => {
      if (openErr) return resolve({ files, errors: ['No se pudo leer el ZIP (¿está dañado?).'], warnings });
      if (zip.entryCount > limits.maxEntries) {
        zip.close();
        return resolve({ files, errors: [`El ZIP tiene ${zip.entryCount} archivos; el máximo es ${limits.maxEntries}.`], warnings });
      }
      let total = 0;
      let aborted = false;
      const abort = (msg) => { if (!aborted) { aborted = true; errors.push(msg); zip.close(); resolve({ files, errors, warnings }); } };

      zip.on('error', (e) => abort(`ZIP inválido: ${e.message}`));
      zip.on('end', () => { if (!aborted) resolve({ files, errors, warnings }); });
      zip.on('entry', (entry) => {
        if (aborted) return;
        const name = entry.fileName;
        const isDir = /\/$/.test(name);
        const unixMode = (entry.externalFileAttributes >>> 16) & 0xffff;
        const isSymlink = (unixMode & 0o170000) === 0o120000;
        const base = name.replace(/\\/g, '/').split('/').pop();

        if (isDir || name.startsWith('__MACOSX/') || IGNORED_NAMES.has(base.toLowerCase()) || base.startsWith('._')) return zip.readEntry();
        if (name.includes('..') || path.isAbsolute(name) || /^[a-zA-Z]:/.test(name)) { errors.push(`Ruta no permitida en el ZIP: "${name}".`); return zip.readEntry(); }
        if (isSymlink) { warnings.push(`"${base}" es un enlace simbólico y se ignoró.`); return zip.readEntry(); }
        const ext = base.includes('.') ? base.split('.').pop().toLowerCase() : '';
        if (!ALLOWED_EXT.has(ext)) { warnings.push(`"${base}" se ignoró (solo se aceptan JPG, PNG, GIF o WEBP).`); return zip.readEntry(); }
        if (entry.uncompressedSize > limits.maxImageBytes) { errors.push(`"${base}" pesa más de ${limits.maxImageBytes / 1024 / 1024} MB.`); return zip.readEntry(); }
        if (total + entry.uncompressedSize > limits.maxTotalBytes) return abort('El contenido del ZIP descomprimido es demasiado grande.');

        zip.openReadStream(entry, (streamErr, stream) => {
          if (streamErr) { errors.push(`No se pudo leer "${base}" del ZIP.`); return zip.readEntry(); }
          const hash = crypto.createHash('sha256');
          const tmp = path.join(destDir, `.tmp-${crypto.randomBytes(6).toString('hex')}`);
          const out = fs.createWriteStream(tmp);
          let size = 0;
          let head = Buffer.alloc(0);
          let tooBig = false;
          stream.on('data', (chunk) => {
            size += chunk.length;
            total += chunk.length; // real bytes, not the (forgeable) declared size
            if (size > limits.maxImageBytes || total > limits.maxTotalBytes) { tooBig = true; stream.destroy(); return; }
            if (head.length < 16) head = Buffer.concat([head, chunk]).subarray(0, 16);
            hash.update(chunk);
            out.write(chunk);
          });
          let streamError = null;
          stream.on('error', (e) => { streamError = e; out.end(); }); // e.g. real size != declared size
          stream.on('close', () => out.end());
          out.on('close', () => {
            if (aborted) return fs.rmSync(tmp, { force: true });
            if (streamError && !tooBig) {
              fs.rmSync(tmp, { force: true });
              errors.push(`No se pudo leer "${base}" del ZIP (archivo dañado).`);
              return zip.readEntry();
            }
            if (tooBig) {
              fs.rmSync(tmp, { force: true });
              if (total > limits.maxTotalBytes) return abort('El contenido del ZIP descomprimido es demasiado grande.');
              errors.push(`"${base}" pesa más de ${limits.maxImageBytes / 1024 / 1024} MB.`);
              return zip.readEntry();
            }
            const real = sniffImage(head);
            if (!real) { fs.rmSync(tmp, { force: true }); errors.push(`"${base}" no es una imagen válida (el contenido no coincide con su extensión).`); return zip.readEntry(); }
            const sha256 = hash.digest('hex');
            const final = path.join(destDir, `${sha256}.${real}`);
            if (fs.existsSync(final)) fs.rmSync(tmp, { force: true }); else fs.renameSync(tmp, final);
            const key = base.toLowerCase();
            const prev = files.get(key);
            if (prev && prev.sha256 !== sha256) errors.push(`Hay dos imágenes distintas llamadas "${base}" en el ZIP.`);
            else files.set(key, { name: base, sha256, ext: real, size });
            zip.readEntry();
          });
        });
      });
      zip.readEntry();
    });
  });
}

module.exports = { extractImages, sniffImage, LIMITS, MIME };
