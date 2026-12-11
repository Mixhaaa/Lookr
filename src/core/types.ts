// Shared types for the analysis and cleaning engine.

/** Formats Lookr can clean. Any other file can still be inspected (see `inspectOther`). */
export type Format = 'jpeg' | 'png' | 'webp' | 'gif' | 'svg' | 'heic' | 'avif' | 'mp4' | 'mov' | 'mp3' | 'flac' | 'wav' | 'docx' | 'xlsx' | 'pptx' | 'pdf' | 'odt' | 'ods' | 'odp';

/** What a file holds, for the words used about it: a picture, a video, a sound or a document. */
export type Media = 'image' | 'video' | 'audio' | 'document';

/**
 * What a piece of metadata is about. The cleaning options remove metadata by kind.
 * `technical` is never removed: it is needed to show the image exactly as before.
 */
export type Kind =
  | 'location'
  | 'device'
  | 'author'
  | 'dates'
  | 'software'
  | 'description'
  | 'camera'
  | 'thumbnail'
  | 'ai-params'
  | 'c2pa'
  | 'ai-label'
  | 'hidden'
  | 'other'
  | 'technical';

export const REMOVABLE_KINDS: Kind[] = [
  'location',
  'device',
  'author',
  'dates',
  'software',
  'description',
  'camera',
  'thumbnail',
  'ai-params',
  'c2pa',
  'ai-label',
  'hidden',
  'other',
];

export type SecretType =
  | 'google-api-key'
  | 'openai-key'
  | 'anthropic-key'
  | 'huggingface-token'
  | 'github-token'
  | 'replicate-token'
  | 'aws-key'
  | 'slack-token'
  | 'discord-webhook'
  | 'telegram-token'
  | 'jwt'
  | 'private-key'
  | 'generic-secret'
  | 'private-link'
  | 'home-path'
  | 'private-ip'
  | 'email';

export type Severity = 'high' | 'medium' | 'low';

export interface SecretMatch {
  type: SecretType;
  severity: Severity;
  /** The match with most characters hidden, safe to show on screen. */
  masked: string;
  /** For generic secrets: the name of the JSON key that held the value. */
  hint?: string;
}

/** Container a field lives in, for display ("where was this found?"). */
export type Group =
  | 'EXIF'
  | 'XMP'
  | 'IPTC'
  | 'Photoshop'
  | 'C2PA'
  | 'JPEG'
  | 'PNG'
  | 'WebP'
  | 'GIF'
  | 'SVG'
  | 'HEIF'
  | 'MP4'
  | 'QuickTime'
  | 'ICC'
  // Files that are only inspected:
  | 'PDF'
  | 'Office'
  | 'OpenDocument'
  | 'EPUB'
  | 'ZIP'
  | 'ID3'
  | 'Vorbis'
  | 'FLAC'
  | 'RIFF'
  | 'AIFF'
  | 'Matroska'
  | 'Email'
  | 'HTML'
  | 'GZIP'
  | 'TAR'
  | 'File';

export interface Preview {
  mime: string;
  bytes: Uint8Array;
}

export interface Field {
  /** Unique within one file. */
  id: string;
  kind: Kind;
  group: Group;
  /** Canonical name, e.g. `GPSLatitude`, `parameters`, `dc:creator`. */
  key: string;
  /** Human-readable value (may be long; the UI truncates it). */
  value: string;
  /** Extra location detail, e.g. `GPS`, `tEXt`, `APP13`. */
  where?: string;
  /** Sensitive data found inside the value. */
  secrets: SecretMatch[];
  /** Set when the field reveals that the file was made or edited with AI. */
  ai?: AiSignal;
  /** Size in bytes, for binary blobs (thumbnails, hidden data…). */
  size?: number;
  /** An embedded image that can be shown to the user (e.g. an EXIF thumbnail). */
  preview?: Preview;
  /**
   * For composite blocks (C2PA): kinds of personal data found inside. The block is removed
   * when any of these kinds is removed.
   */
  contains?: Kind[];
}

export interface AiSignal {
  source: 'xmp-label' | 'c2pa' | 'params' | 'software' | 'description';
  tool?: string;
  /** IPTC digital source type URI, when known. */
  digitalSourceType?: string;
}

export interface AiSummary {
  detected: boolean;
  tools: string[];
  /** IPTC digital source type to keep as the AI label, if any signal gives one. */
  labelValue?: string;
  /** True when C2PA says the image was captured by a camera. */
  cameraCapture: boolean;
}

export interface C2paAction {
  action: string;
  digitalSourceType?: string;
  softwareAgent?: string;
  when?: string;
}

export interface C2paManifest {
  label: string;
  generator?: string;
  title?: string;
  format?: string;
  signer?: string;
  issuer?: string;
  actions: C2paAction[];
  ingredients: string[];
  assertions: string[];
  hasThumbnail: boolean;
  hasIdentity: boolean;
  hasLocation: boolean;
  hasSoftBinding: boolean;
}

export interface C2paSummary {
  manifests: C2paManifest[];
  /** Label of the active (most recent) manifest. */
  active?: string;
  thumbnails: Preview[];
  size: number;
  error?: string;
}

export type WarningCode =
  | 'invisible-watermark'
  | 'durable-credentials'
  | 'camera-credentials'
  | 'thumbnail-may-differ'
  | 'hidden-video'
  | 'hidden-data'
  | 'unknown-critical-chunk'
  | 'damaged-metadata'
  | 'remote-credentials'
  /** The file ends early, inside its image or sound data: what is there is kept as it is. */
  | 'truncated'
  /** A document with macros: code that can run when it is opened. Cleaning does not remove it. */
  | 'macros'
  /** A PDF with JavaScript, which a reader can run when it is opened. Cleaning does not remove it. */
  | 'javascript'
  /** A PDF with files attached: they are kept as they are, with their own metadata. */
  | 'attachments';

/** Something sensitive found in the content of a file (not in its metadata). */
export interface ContentFinding {
  /** Where in the file: an entry of an archive, a part of a document, `text`… */
  where: string;
  secrets: SecretMatch[];
}

export interface Analysis {
  format: Format;
  media: Media;
  /** For formats with variants (a macro-enabled Word file…): its own type, extension and name. */
  mime?: string;
  ext?: string;
  label?: string;
  size: number;
  width?: number;
  height?: number;
  fields: Field[];
  /** Keys and personal paths in the content itself (a document's text): cleaning does not remove them. */
  content?: ContentFinding[];
  c2pa?: C2paSummary;
  ai: AiSummary;
  warnings: WarningCode[];
  /** GPS position found in EXIF, if any. */
  location?: { lat: number; lon: number };
  /** Format-specific parsed structure, used by `clean`. */
  internal: unknown;
  /** Original bytes (empty for a long video, which is read in parts: see `size`). */
  bytes: Uint8Array;
  /**
   * The file ends before its image (or sound) data, or in the middle of its metadata: there is
   * nothing that could be cleaned, only metadata to show. `clean` refuses it.
   */
  incomplete?: boolean;
}

export type PresetId = 'privacy' | 'location' | 'prompt' | 'everything' | 'custom';

export interface CleanOptions {
  /** Kinds to remove. `technical` is ignored. */
  remove: Kind[];
  /** Remove every field that contains sensitive data, whatever its kind. */
  removeSensitive: boolean;
}

export type NoteCode =
  | 'c2pa-invalidated'
  | 'ai-label-written'
  | 'makernote-dropped'
  | 'tiff-thumbnail-dropped'
  | 'apple-idot-dropped'
  | 'iptc-digest-dropped'
  | 'ai-label-skipped'
  /** The format has no standard place for an AI label (MP3, FLAC). */
  | 'ai-label-unsupported'
  | 'nothing-to-remove';

export interface CleanResult {
  /** The cleaned file. Empty for a video that is not in memory: see `parts`. */
  bytes: Uint8Array;
  /** The cleaned file as pieces: new bytes, or ranges of the original file. */
  parts: Array<Uint8Array | { from: number; to: number }>;
  size: number;
  changed: boolean;
  removed: Field[];
  kept: Field[];
  notes: NoteCode[];
  /** IPTC digital source type written into the cleaned file, if any. */
  aiLabel?: string;
}

/** Decision for each field id. */
export type Decisions = Map<string, 'remove' | 'keep'>;

/** What cleaning will do, computed before writing (the UI shows it). */
export interface Plan {
  decisions: Decisions;
  /** AI label that will be written into XMP because its original source is removed. */
  aiLabel?: string;
  /** C2PA has to go because the file changes (its signature would no longer be valid). */
  c2paInvalidated: boolean;
  /** True when the output would be identical to the input. */
  unchanged: boolean;
}

export interface WriteContext {
  decisions: Decisions;
  /** If set, the writer must make sure the output carries this AI label in XMP. */
  aiLabel?: string;
  notes: Set<NoteCode>;
}

export class UnsupportedFormatError extends Error {
  constructor(public readonly detected: string) {
    super(`Unsupported format: ${detected}`);
    this.name = 'UnsupportedFormatError';
  }
}

export class CorruptFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CorruptFileError';
  }
}

/**
 * A file that cannot be cleaned without breaking it: encrypted (the password would be needed) or
 * digitally signed (any change breaks the signature). It can still be inspected.
 */
export class ProtectedFileError extends Error {
  constructor(public readonly reason: 'encrypted' | 'signed') {
    super(reason === 'encrypted' ? 'The file is encrypted' : 'The file is signed');
    this.name = 'ProtectedFileError';
  }
}

/** The file was cut off before its image (or sound), or in the middle of its metadata. */
export class IncompleteFileError extends CorruptFileError {
  constructor() {
    super('The file is incomplete');
    this.name = 'IncompleteFileError';
  }
}
