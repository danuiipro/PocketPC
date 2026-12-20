import { extname } from 'node:path';

export const maxBytes = 25 * 1024 * 1024;
export const maxFileLabel = '25 MB';
export const fileCountLimit = 1000;
export const workspaceBytesLimit = 1024 * 1024 * 1024;
const types: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.zip': 'application/zip',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.heic': 'image/heic',
  '.7z': 'application/x-7z-compressed',
  '.rar': 'application/vnd.rar',
};

export function validFileName(name: string) {
  const ext = extname(name).toLowerCase();
  const stem = name.slice(0, -ext.length);
  return Object.hasOwn(types, ext) && /^[^\x00-\x1f<>:"/\\|?*]{1,120}$/.test(stem) &&
    !/^(con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])$/i.test(stem.split('.')[0].trim()) &&
    !name.startsWith('.');
}
export function declaredMime(name: string) {
  if (!validFileName(name)) throw new Error('Unsupported file type or name.');
  return types[extname(name).toLowerCase()];
}

export function fileMime(name: string, bytes: Buffer): string {
  if (!validFileName(name)) throw new Error('Unsupported file type or name.');
  const ext = extname(name).toLowerCase();
  if (ext === '.pdf' && bytes.subarray(0, 5).toString() !== '%PDF-') throw new Error('Invalid PDF');
  if (ext === '.png' && !bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) throw new Error('Invalid PNG');
  if (['.jpg', '.jpeg'].includes(ext) && !bytes.subarray(0, 3).equals(Buffer.from([255,216,255]))) throw new Error('Invalid JPEG');
  if (ext === '.webp' && (bytes.subarray(0, 4).toString() !== 'RIFF' || bytes.subarray(8, 12).toString() !== 'WEBP')) throw new Error('Invalid WebP');
  if (ext === '.gif' && !['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString())) throw new Error('Invalid GIF');
  if (ext === '.bmp' && bytes.subarray(0, 2).toString() !== 'BM') throw new Error('Invalid BMP');
  if (ext === '.wav' && (bytes.subarray(0, 4).toString() !== 'RIFF' || bytes.subarray(8, 12).toString() !== 'WAVE')) throw new Error('Invalid WAV');
  if (ext === '.mp3' && bytes.subarray(0, 3).toString() !== 'ID3' && !(bytes[0] === 255 && (bytes[1] & 224) === 224)) throw new Error('Invalid MP3');
  if (['.mp4', '.mov', '.heic'].includes(ext) && bytes.subarray(4, 8).toString() !== 'ftyp') throw new Error('Unsupported media container');
  if (ext === '.7z' && bytes.subarray(0, 6).toString('hex') !== '377abcaf271c') throw new Error('Invalid 7z');
  if (ext === '.rar' && bytes.subarray(0, 7).toString('hex') !== '526172211a0700' && bytes.subarray(0, 8).toString('hex') !== '526172211a070100') throw new Error('Invalid RAR');
  if (['.docx', '.xlsx', '.pptx', '.zip'].includes(ext) &&
      !['504b0304', '504b0506'].includes(bytes.subarray(0, 4).toString('hex'))) throw new Error('Invalid ZIP-based document');
  return types[ext];
}

// Only explicitly supported visual formats can be opened inline.
export function canPreview(mime: string) {
  return mime === 'application/pdf' || mime.startsWith('text/plain') ||
    ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/bmp', 'audio/mpeg', 'audio/wav', 'video/mp4'].includes(mime);
}
