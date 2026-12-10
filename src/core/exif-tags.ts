// EXIF tag catalog: name and kind of each known tag, per IFD.

import type { Kind } from './types';

type TagDef = [name: string, kind: Kind];

const IFD0: Record<number, TagDef> = {
  0x000b: ['ProcessingSoftware', 'software'],
  0x00fe: ['SubfileType', 'other'],
  0x0100: ['ImageWidth', 'other'],
  0x0101: ['ImageHeight', 'other'],
  0x0102: ['BitsPerSample', 'other'],
  0x0103: ['Compression', 'other'],
  0x0106: ['PhotometricInterpretation', 'other'],
  0x010d: ['DocumentName', 'description'],
  0x010e: ['ImageDescription', 'description'],
  0x010f: ['Make', 'device'],
  0x0110: ['Model', 'device'],
  0x0112: ['Orientation', 'technical'],
  0x0115: ['SamplesPerPixel', 'other'],
  0x0116: ['RowsPerStrip', 'other'],
  0x011a: ['XResolution', 'technical'],
  0x011b: ['YResolution', 'technical'],
  0x011c: ['PlanarConfiguration', 'other'],
  0x0128: ['ResolutionUnit', 'technical'],
  0x012d: ['TransferFunction', 'other'],
  0x0131: ['Software', 'software'],
  0x0132: ['DateTime', 'dates'],
  0x013b: ['Artist', 'author'],
  0x013c: ['HostComputer', 'device'],
  0x013e: ['WhitePoint', 'other'],
  0x013f: ['PrimaryChromaticities', 'other'],
  0x0211: ['YCbCrCoefficients', 'other'],
  0x0213: ['YCbCrPositioning', 'technical'],
  0x0214: ['ReferenceBlackWhite', 'other'],
  0x02bc: ['ApplicationNotes', 'other'],
  0x4746: ['Rating', 'other'],
  0x4749: ['RatingPercent', 'other'],
  0x8298: ['Copyright', 'author'],
  0x83bb: ['IPTC-NAA', 'other'],
  0x8649: ['PhotoshopSettings', 'software'],
  0x8773: ['InterColorProfile', 'technical'],
  0x9c9b: ['XPTitle', 'description'],
  0x9c9c: ['XPComment', 'description'],
  0x9c9d: ['XPAuthor', 'author'],
  0x9c9e: ['XPKeywords', 'description'],
  0x9c9f: ['XPSubject', 'description'],
  0xc4a5: ['PrintIM', 'other'],
  0xea1c: ['Padding', 'other'],
  0xea1d: ['OffsetSchema', 'other'],
};

const EXIF: Record<number, TagDef> = {
  0x829a: ['ExposureTime', 'camera'],
  0x829d: ['FNumber', 'camera'],
  0x8822: ['ExposureProgram', 'camera'],
  0x8824: ['SpectralSensitivity', 'camera'],
  0x8827: ['ISO', 'camera'],
  0x8828: ['OECF', 'camera'],
  0x8830: ['SensitivityType', 'camera'],
  0x8831: ['StandardOutputSensitivity', 'camera'],
  0x8832: ['RecommendedExposureIndex', 'camera'],
  0x8833: ['ISOSpeed', 'camera'],
  0x8834: ['ISOSpeedLatitudeyyy', 'camera'],
  0x8835: ['ISOSpeedLatitudezzz', 'camera'],
  0x9000: ['ExifVersion', 'technical'],
  0x9003: ['DateTimeOriginal', 'dates'],
  0x9004: ['CreateDate', 'dates'],
  0x9009: ['GooglePlusUploadCode', 'other'],
  0x9010: ['OffsetTime', 'dates'],
  0x9011: ['OffsetTimeOriginal', 'dates'],
  0x9012: ['OffsetTimeDigitized', 'dates'],
  0x9101: ['ComponentsConfiguration', 'technical'],
  0x9102: ['CompressedBitsPerPixel', 'camera'],
  0x9201: ['ShutterSpeedValue', 'camera'],
  0x9202: ['ApertureValue', 'camera'],
  0x9203: ['BrightnessValue', 'camera'],
  0x9204: ['ExposureCompensation', 'camera'],
  0x9205: ['MaxApertureValue', 'camera'],
  0x9206: ['SubjectDistance', 'camera'],
  0x9207: ['MeteringMode', 'camera'],
  0x9208: ['LightSource', 'camera'],
  0x9209: ['Flash', 'camera'],
  0x920a: ['FocalLength', 'camera'],
  0x9214: ['SubjectArea', 'camera'],
  0x927c: ['MakerNote', 'device'],
  0x9286: ['UserComment', 'description'],
  0x9290: ['SubSecTime', 'dates'],
  0x9291: ['SubSecTimeOriginal', 'dates'],
  0x9292: ['SubSecTimeDigitized', 'dates'],
  0x9400: ['AmbientTemperature', 'camera'],
  0x9401: ['Humidity', 'camera'],
  0x9402: ['Pressure', 'camera'],
  0x9403: ['WaterDepth', 'camera'],
  0x9404: ['Acceleration', 'camera'],
  0x9405: ['CameraElevationAngle', 'camera'],
  0xa000: ['FlashpixVersion', 'technical'],
  0xa001: ['ColorSpace', 'technical'],
  0xa002: ['ExifImageWidth', 'technical'],
  0xa003: ['ExifImageHeight', 'technical'],
  0xa004: ['RelatedSoundFile', 'other'],
  0xa20b: ['FlashEnergy', 'camera'],
  0xa20c: ['SpatialFrequencyResponse', 'camera'],
  0xa20e: ['FocalPlaneXResolution', 'camera'],
  0xa20f: ['FocalPlaneYResolution', 'camera'],
  0xa210: ['FocalPlaneResolutionUnit', 'camera'],
  0xa214: ['SubjectLocation', 'camera'],
  0xa215: ['ExposureIndex', 'camera'],
  0xa217: ['SensingMethod', 'camera'],
  0xa300: ['FileSource', 'camera'],
  0xa301: ['SceneType', 'camera'],
  0xa302: ['CFAPattern', 'camera'],
  0xa401: ['CustomRendered', 'camera'],
  0xa402: ['ExposureMode', 'camera'],
  0xa403: ['WhiteBalance', 'camera'],
  0xa404: ['DigitalZoomRatio', 'camera'],
  0xa405: ['FocalLengthIn35mmFormat', 'camera'],
  0xa406: ['SceneCaptureType', 'camera'],
  0xa407: ['GainControl', 'camera'],
  0xa408: ['Contrast', 'camera'],
  0xa409: ['Saturation', 'camera'],
  0xa40a: ['Sharpness', 'camera'],
  0xa40b: ['DeviceSettingDescription', 'camera'],
  0xa40c: ['SubjectDistanceRange', 'camera'],
  0xa420: ['ImageUniqueID', 'device'],
  0xa430: ['OwnerName', 'author'],
  0xa431: ['SerialNumber', 'device'],
  0xa432: ['LensInfo', 'device'],
  0xa433: ['LensMake', 'device'],
  0xa434: ['LensModel', 'device'],
  0xa435: ['LensSerialNumber', 'device'],
  0xa436: ['ImageTitle', 'description'],
  0xa437: ['Photographer', 'author'],
  0xa438: ['ImageEditor', 'author'],
  0xa439: ['CameraFirmware', 'device'],
  0xa43a: ['RAWDevelopingSoftware', 'software'],
  0xa43b: ['ImageEditingSoftware', 'software'],
  0xa43c: ['MetadataEditingSoftware', 'software'],
  0xa460: ['CompositeImage', 'camera'],
  0xa461: ['CompositeImageCount', 'camera'],
  0xa462: ['CompositeImageExposureTimes', 'camera'],
  0xa500: ['Gamma', 'technical'],
  0xea1c: ['Padding', 'other'],
  0xea1d: ['OffsetSchema', 'other'],
};

const GPS_NAMES: Record<number, string> = {
  0x00: 'GPSVersionID',
  0x01: 'GPSLatitudeRef',
  0x02: 'GPSLatitude',
  0x03: 'GPSLongitudeRef',
  0x04: 'GPSLongitude',
  0x05: 'GPSAltitudeRef',
  0x06: 'GPSAltitude',
  0x07: 'GPSTimeStamp',
  0x08: 'GPSSatellites',
  0x09: 'GPSStatus',
  0x0a: 'GPSMeasureMode',
  0x0b: 'GPSDOP',
  0x0c: 'GPSSpeedRef',
  0x0d: 'GPSSpeed',
  0x0e: 'GPSTrackRef',
  0x0f: 'GPSTrack',
  0x10: 'GPSImgDirectionRef',
  0x11: 'GPSImgDirection',
  0x12: 'GPSMapDatum',
  0x13: 'GPSDestLatitudeRef',
  0x14: 'GPSDestLatitude',
  0x15: 'GPSDestLongitudeRef',
  0x16: 'GPSDestLongitude',
  0x17: 'GPSDestBearingRef',
  0x18: 'GPSDestBearing',
  0x19: 'GPSDestDistanceRef',
  0x1a: 'GPSDestDistance',
  0x1b: 'GPSProcessingMethod',
  0x1c: 'GPSAreaInformation',
  0x1d: 'GPSDateStamp',
  0x1e: 'GPSDifferential',
  0x1f: 'GPSHPositioningError',
};

const INTEROP_NAMES: Record<number, string> = {
  0x0001: 'InteropIndex',
  0x0002: 'InteropVersion',
  0x1000: 'RelatedImageFileFormat',
  0x1001: 'RelatedImageWidth',
  0x1002: 'RelatedImageHeight',
};

export type IfdName = 'ifd0' | 'exif' | 'gps' | 'interop' | 'ifd1';

export function tagInfo(ifd: IfdName, tag: number): TagDef {
  const hex = `Tag0x${tag.toString(16).padStart(4, '0')}`;
  switch (ifd) {
    case 'gps':
      return [GPS_NAMES[tag] ?? `GPS${hex}`, 'location'];
    case 'interop':
      return [INTEROP_NAMES[tag] ?? hex, 'technical'];
    case 'exif':
      return EXIF[tag] ?? IFD0[tag] ?? [hex, 'other'];
    default:
      return IFD0[tag] ?? EXIF[tag] ?? [hex, 'other'];
  }
}

let byName: Map<string, Kind> | undefined;

/** Kind of an EXIF tag given by name (e.g. `BodySerialNumber`), as ImageMagick writes them in PNG text. */
export function kindOfTagName(name: string): Kind | undefined {
  if (!byName) {
    byName = new Map();
    for (const table of [IFD0, EXIF]) for (const [n, kind] of Object.values(table)) byName.set(n.toLowerCase(), kind);
    for (const n of Object.values(GPS_NAMES)) byName.set(n.toLowerCase(), 'location');
    // Names ImageMagick uses that differ from the EXIF 2.3 names in the tables.
    byName.set('photographicsensitivity', 'camera');
    byName.set('lensspecification', 'device');
    byName.set('datetimedigitized', 'dates');
    byName.set('exifoffset', 'other');
  }
  if (/^gps/i.test(name)) return 'location';
  return byName.get(name.toLowerCase());
}

export const TAG_EXIF_IFD = 0x8769;
export const TAG_GPS_IFD = 0x8825;
export const TAG_INTEROP_IFD = 0xa005;
export const TAG_MAKERNOTE = 0x927c;
export const TAG_THUMB_OFFSET = 0x0201;
export const TAG_THUMB_LENGTH = 0x0202;
export const TAG_ORIENTATION = 0x0112;

/** Tags whose value is an offset into the TIFF block. They cannot be copied as-is. */
export const OFFSET_TAGS = new Set([
  0x0111, // StripOffsets
  0x0117, // StripByteCounts
  0x0144, // TileOffsets
  0x0145, // TileByteCounts
  0x014a, // SubIFDs
  0x0201,
  0x0202,
  0xc634, // DNGPrivateData
  TAG_EXIF_IFD,
  TAG_GPS_IFD,
  TAG_INTEROP_IFD,
]);
