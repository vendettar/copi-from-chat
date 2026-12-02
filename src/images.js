import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { normalizeCliPath } from './paths.js';

const execFileAsync = promisify(execFile);

export const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
export const MAX_IMAGES_PER_TURN = 4;

const EXT_TO_MIME = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.bmp', 'image/bmp']
]);

const MIME_TO_EXT = new Map([
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/webp', '.webp'],
  ['image/gif', '.gif'],
  ['image/bmp', '.bmp']
]);

export function imageMimeFromPath(filePath) {
  const ext = extname(String(filePath ?? '')).toLowerCase();
  return EXT_TO_MIME.get(ext) ?? null;
}

export function detectImageMimeFromBytes(buf) {
  if (!buf || buf.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return 'image/png';
  // JPEG: FF D8 FF
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'image/jpeg';
  // GIF: GIF87a / GIF89a
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return 'image/gif';
  // WEBP: RIFF....WEBP
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
    && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return 'image/webp';
  // BMP: BM
  if (buf[0] === 0x42 && buf[1] === 0x4D) return 'image/bmp';
  return null;
}

export function formatImageSize(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return `${n} B`;
}

export function formatImagePromptNote(images) {
  if (!Array.isArray(images) || !images.length) return '';
  const summary = images.map(img => `${img.name}${img.size ? ` (${formatImageSize(img.size)})` : ''}`).join(', ');
  return `[Attached image(s) uploaded to this web chat: ${summary} — inspect the attached image(s) directly]`;
}

function isInsideDir(dir, target) {
  const rel = relative(dir, target);
  if (!rel) return true;
  return rel !== '..' && !rel.startsWith('..\\') && !rel.startsWith('../') && !isAbsolute(rel);
}

export async function loadImageAttachment(rawPath, cwd, { allowAnyPath = false, allowedDirs = [] } = {}) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  const cleaned = normalizeCliPath(rawPath.trim().replace(/^@/, '').replace(/^['"]|['"]$/g, ''));
  const root = resolve(cwd || process.cwd());
  const target = resolve(root, cleaned);

  if (!allowAnyPath) {
    const tempRoot = resolve(tmpdir());
    const authorized = [root, tempRoot, ...(Array.isArray(allowedDirs) ? allowedDirs.map(d => resolve(root, normalizeCliPath(d))) : [])];
    if (!authorized.some(dir => isInsideDir(dir, target))) return null;
  }

  const extMime = imageMimeFromPath(target);
  const info = await stat(target).catch(() => null);
  if (!info || !info.isFile() || info.size <= 0) return null;
  if (info.size > MAX_IMAGE_BYTES) {
    throw new Error(`Image "${basename(target)}" is too large (${formatImageSize(info.size)}; max ${formatImageSize(MAX_IMAGE_BYTES)}).`);
  }

  const header = await readFile(target).then(buf => buf.subarray(0, 16)).catch(() => null);
  const magicMime = detectImageMimeFromBytes(header);
  const mimeType = magicMime ?? extMime;
  if (!mimeType) return null;

  return {
    path: target,
    name: basename(target),
    mimeType,
    size: info.size
  };
}

// Match quoted paths, @path/to/image.png, or plain paths ending in an image extension.
const IMAGE_MENTION_PATTERNS = [
  /"((?:[A-Za-z]:[\\/]|[\\/])?[^"\r\n]+\.(?:png|jpe?g|webp|gif|bmp))"/gi,
  /'((?:[A-Za-z]:[\\/]|[\\/])?[^'\r\n]+\.(?:png|jpe?g|webp|gif|bmp))'/gi,
  /(?:^|[\s([{"'`，。！？、；：（）《》【】])@((?:[A-Za-z]:[\\/]|[\\/])?[A-Za-z0-9_./\\-]+\.(?:png|jpe?g|webp|gif|bmp))(?=$|[\s)\]}"'`，。！？、；：（）《》【】])/gi,
  /(?<![A-Za-z0-9_@:/\\.-])((?:[A-Za-z]:[\\/]|\.[\\/]|\/)?(?:[A-Za-z0-9_.-]+[\\/])*[A-Za-z0-9_.-]+\.(?:png|jpe?g|webp|gif|bmp))(?![A-Za-z0-9_/.:-])/gi
];

export async function extractImageAttachmentsFromText(prompt, cwd, {
  allowedDirs = [],
  maxImages = MAX_IMAGES_PER_TURN
} = {}) {
  if (typeof prompt !== 'string' || !prompt.trim()) return [];
  if (!/\.(?:png|jpe?g|webp|gif|bmp)\b/i.test(prompt)) return [];

  const seen = new Set();
  const images = [];
  for (const pattern of IMAGE_MENTION_PATTERNS) {
    pattern.lastIndex = 0;
    for (const match of prompt.matchAll(pattern)) {
      if (images.length >= maxImages) return images;
      const candidate = match[1];
      if (!candidate || /^https?:\/\//i.test(candidate)) continue;
      // Allow explicit @ mentions or temp clipboard paths; plain paths must reside in cwd, temp, or allowedDirs.
      const isTempClipboard = /pi-clipboard-|copi-clipboard-/i.test(candidate);
      const loaded = await loadImageAttachment(candidate, cwd, {
        allowAnyPath: isTempClipboard,
        allowedDirs
      }).catch(() => null);
      if (!loaded || seen.has(loaded.path)) continue;
      seen.add(loaded.path);
      images.push(loaded);
    }
  }
  return images;
}

async function readWindowsClipboardImagePowerShell() {
  const outPath = join(tmpdir(), `copi-clipboard-${randomUUID().slice(0, 8)}.png`);
  const escaped = outPath.replaceAll("'", "''");
  const script = [
    'Add-Type -AssemblyName System.Windows.Forms',
    'Add-Type -AssemblyName System.Drawing',
    '$img = [System.Windows.Forms.Clipboard]::GetImage()',
    `if ($img) { $img.Save('${escaped}', [System.Drawing.Imaging.ImageFormat]::Png); $img.Dispose(); Write-Output 'IMAGE' }`,
    'else {',
    '  $files = [System.Windows.Forms.Clipboard]::GetFileDropList()',
    '  if ($files -and $files.Count -gt 0) { $files | ForEach-Object { Write-Output ("FILE:" + $_) } }',
    '  else { Write-Output "EMPTY" }',
    '}'
  ].join('; ');
  try {
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-STA', '-Command', script], {
      timeout: 6000,
      windowsHide: true
    });
    const lines = String(stdout ?? '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (lines[0] === 'IMAGE') {
      const info = await stat(outPath).catch(() => null);
      if (info && info.size > 0) {
        return {
          kind: 'images',
          images: [{ path: outPath, name: basename(outPath), mimeType: 'image/png', size: info.size }]
        };
      }
    }
    const filePaths = lines.filter(l => l.startsWith('FILE:')).map(l => l.slice(5).trim()).filter(Boolean);
    if (filePaths.length) {
      const imgs = [];
      for (const fp of filePaths) {
        const loaded = await loadImageAttachment(fp, process.cwd(), { allowAnyPath: true }).catch(() => null);
        if (loaded) imgs.push(loaded);
      }
      if (imgs.length) return { kind: 'images', images: imgs.slice(0, MAX_IMAGES_PER_TURN) };
    }
    return null;
  } catch {
    return null;
  }
}

export async function readClipboardImageAttachment({
  readNativeImage,
  platform = process.platform
} = {}) {
  // 1. Try Pi's native clipboard reader first (instant, cross-platform).
  let nativeReader = readNativeImage;
  if (!nativeReader) {
    try {
      const piTui = await import('@earendil-works/pi-tui');
      nativeReader = async () => {
        const bytes = await piTui.getNativeClipboard?.()?.getImage?.();
        return bytes?.length ? Buffer.from(bytes) : null;
      };
    } catch {
      nativeReader = null;
    }
  }

  if (nativeReader) {
    try {
      const raw = await nativeReader();
      const buf = raw instanceof Uint8Array ? Buffer.from(raw) : (raw?.bytes ? Buffer.from(raw.bytes) : null);
      if (buf && buf.length > 0) {
        const mimeType = detectImageMimeFromBytes(buf) ?? (typeof raw?.mimeType === 'string' && MIME_TO_EXT.has(raw.mimeType) ? raw.mimeType : null);
        // Only save directly when it is already a standard web image format (PNG/JPEG/WebP/GIF);
        // on Windows, native clipboard can return raw BMP/DIB, so fall through to PowerShell PNG export!
        if (mimeType && mimeType !== 'image/bmp') {
          const ext = MIME_TO_EXT.get(mimeType) ?? '.png';
          const outPath = join(tmpdir(), `copi-clipboard-${randomUUID().slice(0, 8)}${ext}`);
          await writeFile(outPath, buf, { mode: 0o600 });
          return {
            kind: 'images',
            images: [{ path: outPath, name: basename(outPath), mimeType, size: buf.length }]
          };
        }
      }
    } catch { /* fall through to OS fallback */ }
  }

  // 2. Windows PowerShell STA fallback: converts Win+Shift+S / Snipping Tool / WeChat DIB directly to clean PNG
  //    AND also picks up image files copied via Windows Explorer!
  if (platform === 'win32') {
    return readWindowsClipboardImagePowerShell();
  }

  return null;
}
