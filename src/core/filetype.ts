// What a file really is, from its first bytes, and whether its name says the same.

import { ascii, hasAscii, isValidUtf8, u16le, u32le } from './bytes';

export type FileFamily =
  | 'image'
  | 'raw'
  | 'video'
  | 'audio'
  | 'document'
  | 'spreadsheet'
  | 'presentation'
  | 'email'
  | 'ebook'
  | 'archive'
  | 'program'
  | 'text'
  | 'font'
  | 'data'
  | 'other';

export interface FileType {
  id: string;
  family: FileFamily;
  /** Display name (a format name, the same in every language). Empty when unknown. */
  name: string;
  /** Usual extensions, the most common first. */
  exts: string[];
}

const T = (id: string, family: FileFamily, name: string, exts: string[]): FileType => ({ id, family, name, exts });

export const FILE_TYPES: FileType[] = [
  T('jpeg', 'image', 'JPEG', ['jpg', 'jpeg', 'jpe', 'jfif']),
  T('png', 'image', 'PNG', ['png', 'apng']),
  T('webp', 'image', 'WebP', ['webp']),
  T('gif', 'image', 'GIF', ['gif']),
  T('svg', 'image', 'SVG', ['svg', 'svgz']),
  T('heic', 'image', 'HEIC', ['heic', 'heif', 'hif']),
  T('avif', 'image', 'AVIF', ['avif']),
  T('tiff', 'image', 'TIFF', ['tif', 'tiff']),
  T('bmp', 'image', 'BMP', ['bmp', 'dib']),
  T('ico', 'image', 'ICO', ['ico', 'cur']),
  T('psd', 'image', 'Photoshop', ['psd', 'psb']),
  T('jxl', 'image', 'JPEG XL', ['jxl']),
  T('jp2', 'image', 'JPEG 2000', ['jp2', 'j2k', 'jpf', 'jpx']),
  T('raw', 'raw', 'RAW', ['dng', 'cr2', 'nef', 'nrw', 'arw', 'srf', 'sr2', 'orf', 'rw2', 'pef', 'srw', '3fr', 'erf', 'kdc', 'mrw', 'iiq']),
  T('cr3', 'raw', 'Canon RAW', ['cr3']),
  T('raf', 'raw', 'Fujifilm RAW', ['raf']),
  T('mp4', 'video', 'MP4', ['mp4', 'm4v', 'm4a', 'm4b', 'm4p', '3gp', '3g2', 'f4v']),
  T('mov', 'video', 'QuickTime', ['mov', 'qt']),
  T('mkv', 'video', 'Matroska', ['mkv', 'mka', 'mks', 'mk3d']),
  T('webm', 'video', 'WebM', ['webm']),
  T('avi', 'video', 'AVI', ['avi']),
  T('asf', 'video', 'Windows Media', ['wmv', 'wma', 'asf']),
  T('flv', 'video', 'Flash Video', ['flv']),
  T('mpeg', 'video', 'MPEG', ['mpg', 'mpeg', 'm2v', 'vob', 'ts', 'mts', 'm2ts']),
  T('mp3', 'audio', 'MP3', ['mp3']),
  T('flac', 'audio', 'FLAC', ['flac']),
  T('ogg', 'audio', 'Ogg', ['ogg', 'oga', 'opus', 'ogv', 'spx']),
  T('wav', 'audio', 'WAV', ['wav', 'wave', 'bwf']),
  T('aiff', 'audio', 'AIFF', ['aif', 'aiff', 'aifc']),
  T('aac', 'audio', 'AAC', ['aac']),
  T('midi', 'audio', 'MIDI', ['mid', 'midi']),
  T('pdf', 'document', 'PDF', ['pdf']),
  T('docx', 'document', 'Word', ['docx', 'docm', 'dotx', 'dotm']),
  T('xlsx', 'spreadsheet', 'Excel', ['xlsx', 'xlsm', 'xltx', 'xltm', 'xlsb']),
  T('pptx', 'presentation', 'PowerPoint', ['pptx', 'pptm', 'potx', 'potm', 'ppsx', 'ppsm']),
  T('doc', 'document', 'Word 97–2003', ['doc', 'dot']),
  T('xls', 'spreadsheet', 'Excel 97–2003', ['xls', 'xlt']),
  T('ppt', 'presentation', 'PowerPoint 97–2003', ['ppt', 'pps', 'pot']),
  T('msg', 'email', 'Outlook', ['msg']),
  T('ole', 'document', 'Microsoft Office', []),
  T('odt', 'document', 'OpenDocument', ['odt', 'ott', 'fodt']),
  T('ods', 'spreadsheet', 'OpenDocument', ['ods', 'ots', 'fods']),
  T('odp', 'presentation', 'OpenDocument', ['odp', 'otp', 'fodp']),
  T('odg', 'document', 'OpenDocument', ['odg', 'otg']),
  T('epub', 'ebook', 'EPUB', ['epub']),
  T('rtf', 'document', 'RTF', ['rtf']),
  T('zip', 'archive', 'ZIP', ['zip', 'zipx']),
  T('gzip', 'archive', 'GZIP', ['gz', 'tgz']),
  T('bzip2', 'archive', 'BZIP2', ['bz2', 'tbz', 'tbz2']),
  T('xz', 'archive', 'XZ', ['xz', 'txz', 'lzma']),
  T('zstd', 'archive', 'Zstandard', ['zst']),
  T('7z', 'archive', '7-Zip', ['7z']),
  T('rar', 'archive', 'RAR', ['rar']),
  T('tar', 'archive', 'TAR', ['tar']),
  T('exe', 'program', 'Windows', ['exe', 'dll', 'scr', 'com', 'cpl', 'ocx', 'sys', 'efi', 'pif']),
  T('msi', 'program', 'Windows Installer', ['msi', 'msp']),
  T('elf', 'program', 'Linux', ['so', 'elf', 'run', 'appimage']),
  T('macho', 'program', 'macOS', ['dylib']),
  T('wasm', 'program', 'WebAssembly', ['wasm']),
  T('jar', 'program', 'Java', ['jar', 'war', 'ear']),
  T('apk', 'program', 'Android', ['apk', 'aab', 'xapk', 'apks']),
  T('ipa', 'program', 'iOS', ['ipa']),
  T('lnk', 'other', 'Windows shortcut', ['lnk']),
  T('sqlite', 'data', 'SQLite', ['sqlite', 'sqlite3', 'db', 'db3']),
  T('ttf', 'font', 'TrueType', ['ttf', 'ttc']),
  T('otf', 'font', 'OpenType', ['otf']),
  T('woff', 'font', 'WOFF', ['woff', 'woff2']),
  T('iso', 'data', 'ISO', ['iso']),
  T('pcap', 'data', 'pcap', ['pcap', 'pcapng', 'cap']),
  T('json', 'text', 'JSON', ['json', 'geojson', 'ipynb', 'jsonl', 'har', 'map']),
  T('xml', 'text', 'XML', ['xml', 'plist', 'kml', 'gpx', 'xmp', 'xsd', 'xsl', 'rss', 'atom', 'resx', 'csproj', 'config']),
  T('html', 'text', 'HTML', ['html', 'htm', 'xhtml', 'mhtml', 'mht']),
  T('eml', 'email', 'Email', ['eml', 'mbox', 'emlx']),
  T('ics', 'text', 'iCalendar', ['ics', 'ical']),
  T('vcf', 'text', 'vCard', ['vcf', 'vcard']),
  T('script', 'text', 'Script', ['js', 'mjs', 'cjs', 'ts', 'py', 'sh', 'bash', 'zsh', 'bat', 'cmd', 'ps1', 'psm1', 'vbs', 'rb', 'pl', 'php', 'lua', 'r']),
  T('text', 'text', 'Text', [
    'txt', 'md', 'markdown', 'csv', 'tsv', 'log', 'ini', 'cfg', 'conf', 'env', 'yaml', 'yml', 'toml', 'properties', 'srt', 'vtt', 'sql', 'tex', 'css',
    'scss', 'c', 'h', 'cpp', 'hpp', 'cs', 'java', 'kt', 'go', 'rs', 'swift', 'dart', 'diff', 'patch', 'pem', 'key', 'crt', 'pub', 'asc', 'gitconfig', 'npmrc',
  ]),
  T('unknown', 'other', '', []),
];

const BY_ID = new Map(FILE_TYPES.map((t) => [t.id, t]));
const BY_EXT = new Map<string, FileType>();
for (const t of FILE_TYPES) for (const e of t.exts) if (!BY_EXT.has(e)) BY_EXT.set(e, t);

export function fileType(id: string): FileType {
  return BY_ID.get(id) ?? BY_ID.get('unknown')!;
}

/** The type a file name claims, from its extension. */
export function typeOfExtension(ext: string): FileType | undefined {
  return BY_EXT.get(ext.toLowerCase());
}

/** `Foto.JPG` → `jpg`; no extension → ''. */
export function extensionOf(name: string): string {
  const base = name.slice(Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\')) + 1);
  const dot = base.lastIndexOf('.');
  return dot > 0 && dot < base.length - 1 ? base.slice(dot + 1).toLowerCase() : '';
}

/** Types that are really another one inside (an Office file is a ZIP, a RAW photo a TIFF…). */
const CONTAINER: Record<string, string> = {
  docx: 'zip', xlsx: 'zip', pptx: 'zip', odt: 'zip', ods: 'zip', odp: 'zip', odg: 'zip', epub: 'zip', jar: 'zip', apk: 'zip', ipa: 'zip',
  doc: 'ole', xls: 'ole', ppt: 'ole', msg: 'ole', msi: 'ole',
  mov: 'mp4', heic: 'mp4', avif: 'mp4', cr3: 'mp4',
  raw: 'tiff',
  webm: 'mkv',
};

function base(id: string): string {
  return CONTAINER[id] ?? id;
}

/**
 * True when the extension names a different kind of file than the content: `foto.jpg` that is a
 * program, `factura.pdf` that is a ZIP. Text files are not compared with each other (a `.csv` is text).
 */
export function extensionMismatch(ext: string, actual: FileType): boolean {
  const claimed = typeOfExtension(ext);
  if (!claimed || actual.id === 'unknown' || claimed.id === actual.id) return false;
  if (claimed.family === 'text' && actual.family === 'text') return false;
  if (claimed.family === 'email' && actual.family === 'text') return false;
  // An SVG is XML text; some files with a known extension are only recognized by their container.
  if ((claimed.id === 'svg' && actual.family === 'text') || (actual.id === 'svg' && claimed.family === 'text')) return false;
  if (base(claimed.id) === base(actual.id)) return false;
  if (claimed.id === 'xlsx' && ext === 'xlsb' && actual.id === 'zip') return false;
  return true;
}

const DANGEROUS = new Set([
  'exe', 'scr', 'com', 'pif', 'cpl', 'msi', 'bat', 'cmd', 'ps1', 'vbs', 'vbe', 'js', 'jse', 'wsf', 'wsh', 'hta', 'lnk', 'jar', 'apk', 'app', 'dmg', 'pkg',
  'command', 'sh', 'reg', 'iso', 'img', 'chm',
]);

/** Names made to look like something else: `factura.pdf.exe`, or a right-to-left mark that reverses the end of the name. */
export function misleadingName(name: string): boolean {
  if (/[‪-‮⁦-⁩‎‏]/.test(name)) return true;
  const parts = name.toLowerCase().split('.');
  if (parts.length < 3) return false;
  const last = parts[parts.length - 1];
  const before = parts[parts.length - 2];
  const claimed = typeOfExtension(before);
  return DANGEROUS.has(last) && !!claimed && claimed.family !== 'program' && !DANGEROUS.has(before);
}

/** Can a program run when the file is opened? */
export function isRunnable(ext: string, actual: FileType): boolean {
  return actual.family === 'program' || DANGEROUS.has(ext);
}

// ---------- detection ----------

function textType(b: Uint8Array): FileType | undefined {
  let s: string;
  if (b[0] === 0xff && b[1] === 0xfe) s = new TextDecoder('utf-16le').decode(b.subarray(2, 8192));
  else if (b[0] === 0xfe && b[1] === 0xff) s = new TextDecoder('utf-16be').decode(b.subarray(2, 8192));
  else {
    const head = b.subarray(0, 64 * 1024);
    // A multi-byte character may be cut at the end of the sample.
    let end = head.length;
    while (end > 0 && end > head.length - 4 && (head[end - 1] & 0xc0) === 0x80) end--;
    if (end > 0 && head[end - 1] >= 0xc0) end--;
    if (head.includes(0) || !isValidUtf8(head.subarray(0, end))) return undefined;
    s = new TextDecoder().decode(head.subarray(0, Math.min(end, 8192)));
  }
  let printable = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (c >= 0x20 || c === 9 || c === 10 || c === 13) printable++;
  }
  if (!s.length || printable / s.length < 0.95) return undefined;
  const t = s.replace(/^﻿/, '').trimStart();
  if (/^\{\\rtf/.test(t)) return fileType('rtf');
  if (/^(<!doctype html|<html[\s>])/i.test(t)) return fileType('html');
  if (/^<\?xml|^<[A-Za-z][\w:.-]*[\s>/]/.test(t)) return /<html[\s>]/i.test(t.slice(0, 2000)) ? fileType('html') : fileType('xml');
  if (/^[[{]/.test(t) && /^[[{]\s*("|\[|\{|\]|\}|-?\d|true|false|null)/.test(t)) return fileType('json');
  if (/^BEGIN:VCALENDAR/i.test(t)) return fileType('ics');
  if (/^BEGIN:VCARD/i.test(t)) return fileType('vcf');
  if (/^(From |Return-Path:|Received:|Delivered-To:|MIME-Version:|Message-ID:|X-[\w-]+:)/i.test(t) && /^(From|To|Subject|Date):/im.test(t.slice(0, 8000))) {
    return fileType('eml');
  }
  if (/^#!/.test(t)) return fileType('script');
  return fileType('text');
}

/** Detects the type from the first bytes (at least 4 KB when the file is that big). */
export function detectFileType(b: Uint8Array): FileType {
  const id = (x: string) => fileType(x);
  if (b.length < 2) return id('unknown');
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return id('jpeg');
  if (b[0] === 0x89 && hasAscii(b, 'PNG', 1)) return id('png');
  if (hasAscii(b, 'GIF8')) return id('gif');
  if (hasAscii(b, 'RIFF') && b.length >= 12) {
    const form = ascii(b, 8, 12);
    if (form === 'WEBP') return id('webp');
    if (form === 'WAVE') return id('wav');
    if (form === 'AVI ') return id('avi');
    return id('unknown');
  }
  if (hasAscii(b, 'FORM') && /^AIF[FC]$/.test(ascii(b, 8, 12))) return id('aiff');
  if (hasAscii(b, 'ftyp', 4)) {
    const major = ascii(b, 8, 12);
    if (major === 'crx ') return id('cr3');
    if (/^(heic|heix|hevc|hevx|heim|heis|hevm|hevs|mif1|msf1|miaf)$/.test(major)) return id('heic');
    if (/^(avif|avis)$/.test(major)) return id('avif');
    if (major === 'qt  ') return id('mov');
    return id('mp4');
  }
  if ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2a && b[3] === 0) || (b[0] === 0x4d && b[1] === 0x4d && b[2] === 0 && b[3] === 0x2a)) {
    if (hasAscii(b, 'CR', 8)) return id('raw');
    return id('tiff');
  }
  // Olympus, Panasonic: TIFF with another magic number.
  if (hasAscii(b, 'IIRO') || hasAscii(b, 'IIRS') || hasAscii(b, 'MMOR') || (hasAscii(b, 'IIU') && b[3] === 0)) return id('raw');
  if (hasAscii(b, 'FUJIFILMCCD-RAW')) return id('raf');
  if (hasAscii(b, '%PDF') || (b.length > 1024 && new TextDecoder('latin1').decode(b.subarray(0, 1024)).includes('%PDF-'))) return id('pdf');
  if (b[0] === 0x50 && b[1] === 0x4b && (b[2] === 3 || b[2] === 5 || b[2] === 7) && (b[3] === 4 || b[3] === 6 || b[3] === 8)) return id('zip');
  if (b[0] === 0xd0 && b[1] === 0xcf && b[2] === 0x11 && b[3] === 0xe0 && b[4] === 0xa1 && b[5] === 0xb1) return id('ole');
  if (b[0] === 0x1f && b[1] === 0x8b) return id('gzip');
  if (hasAscii(b, 'BZh') && b[3] >= 0x31 && b[3] <= 0x39) return id('bzip2');
  if (b[0] === 0xfd && hasAscii(b, '7zXZ', 1)) return id('xz');
  if (b[0] === 0x28 && b[1] === 0xb5 && b[2] === 0x2f && b[3] === 0xfd) return id('zstd');
  if (hasAscii(b, '7z') && b[2] === 0xbc && b[3] === 0xaf) return id('7z');
  if (hasAscii(b, 'Rar!')) return id('rar');
  if (b.length > 262 && hasAscii(b, 'ustar', 257)) return id('tar');
  if (hasAscii(b, 'MZ') && b.length >= 64) return id('exe');
  if (b[0] === 0x7f && hasAscii(b, 'ELF', 1)) return id('elf');
  const m32 = b.length >= 4 ? u32le(b, 0) : 0;
  if (m32 === 0xfeedface || m32 === 0xfeedfacf || m32 === 0xcefaedfe || m32 === 0xcffaedfe) return id('macho');
  if (b[0] === 0 && hasAscii(b, 'asm', 1)) return id('wasm');
  if (m32 === 0x0000004c && b[4] === 0x01 && b[5] === 0x14 && b[6] === 0x02) return id('lnk');
  if (hasAscii(b, 'SQLite format 3\0')) return id('sqlite');
  if (hasAscii(b, 'ID3')) return id('mp3');
  if (b[0] === 0xff && (b[1] & 0xf6) === 0xf0) return id('aac');
  if (b[0] === 0xff && (b[1] & 0xe0) === 0xe0 && (b[1] & 0x06) !== 0 && (b[2] & 0xf0) !== 0xf0) return id('mp3');
  if (hasAscii(b, 'fLaC')) return id('flac');
  if (hasAscii(b, 'OggS')) return id('ogg');
  if (hasAscii(b, 'MThd')) return id('midi');
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) {
    return new TextDecoder('latin1').decode(b.subarray(0, 64)).includes('webm') ? id('webm') : id('mkv');
  }
  if (b[0] === 0x30 && b[1] === 0x26 && b[2] === 0xb2 && b[3] === 0x75) return id('asf');
  if (hasAscii(b, 'FLV') && b[3] === 1) return id('flv');
  if (b[0] === 0 && b[1] === 0 && b[2] === 1 && (b[3] === 0xba || b[3] === 0xb3)) return id('mpeg');
  if (b[0] === 0x47 && b.length > 376 && b[188] === 0x47 && b[376] === 0x47) return id('mpeg');
  if (hasAscii(b, 'BM') && b.length > 26 && [12, 40, 52, 56, 64, 108, 124].includes(u32le(b, 14))) return id('bmp');
  if (b[0] === 0 && b[1] === 0 && (b[2] === 1 || b[2] === 2) && b[3] === 0 && u16le(b, 4) > 0 && u16le(b, 4) < 256 && b.length > 22 && b[9] === 0) return id('ico');
  if (hasAscii(b, '8BPS')) return id('psd');
  if ((b[0] === 0xff && b[1] === 0x0a) || (b.length >= 12 && hasAscii(b, 'JXL ', 4) && b[3] === 0x0c)) return id('jxl');
  if (b.length >= 12 && hasAscii(b, 'jP  ', 4)) return id('jp2');
  if (hasAscii(b, 'wOFF') || hasAscii(b, 'wOF2')) return id('woff');
  if (hasAscii(b, 'OTTO')) return id('otf');
  // A font starts with its table count: never text.
  if ((u32le(b, 0) === 0x100 || hasAscii(b, 'true')) && b.length > 12 && b[4] === 0 && b[5] > 0 && b[5] < 64) return id('ttf');
  if (hasAscii(b, 'ttcf') && b[4] === 0) return id('ttf');
  if (m32 === 0xa1b2c3d4 || m32 === 0xd4c3b2a1 || m32 === 0x0a0d0d0a) return id('pcap');
  if (b.length > 0x8006 && hasAscii(b, 'CD001', 0x8001)) return id('iso');
  return textType(b) ?? id('unknown');
}
